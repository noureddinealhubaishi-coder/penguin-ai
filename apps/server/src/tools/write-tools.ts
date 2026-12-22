import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import nodePath from 'node:path';
import type {
  ChangePlan,
  ChangePlanAction,
  Tool,
  ToolContext,
  ToolResult,
  WorkspaceId,
} from '@penguin/core';
import type { ChangeService } from '../changes/change-service.js';
import { sha256Hex } from '../changes/hash.js';
import { planHash as computePlanHash } from '../changes/plan-hash.js';
import type { PathGuardOptions, ResolvedWorkspacePath } from '../workspaces/path-guard.js';
import { buildTextDiff } from './diff.js';
import {
  MAX_PATH_INPUT_CHARS,
  cancelled,
  errorCode,
  fail,
  readObject,
  readTextFile,
  resolveTarget,
  type TextToolErrorCode,
} from './shared.js';

/** Largest content, base file or snapshot one write tool may handle, in bytes. */
export const MAX_WRITE_BYTES = 256 * 1024;
/** Largest number of edits one `fs_edit` call may carry. */
export const MAX_EDIT_OPS = 20;
const TEMP_PREFIX = '.penguin-tmp-';

export type WorkspaceWriteToolErrorCode =
  | TextToolErrorCode
  | 'file.exists'
  | 'file.edit_conflict'
  | 'file.changed_conflict'
  | 'file.write_failed'
  | 'approval.denied'
  | 'approval.expired'
  | 'approval.cancelled'
  | 'approval.unavailable'
  | 'change.record_failed';

export interface WorkspaceWriteToolsOptions {
  /** Canonical workspace root from the workspace registry. */
  readonly root: string;
  /** Workspace id recorded with every change. */
  readonly workspaceId: WorkspaceId;
  /** Change recording service from S5.3b-1. */
  readonly changes: ChangeService;
  /** Injectable only for tests; defaults to the real platform and file system. */
  readonly pathGuard?: PathGuardOptions;
}

type WriteToolName = 'fs_create' | 'fs_edit' | 'fs_delete';
type WriteAction = ChangePlanAction;

interface PlannedWrite {
  readonly toolName: WriteToolName;
  readonly action: WriteAction;
  readonly resolved: ResolvedWorkspacePath;
  readonly plan: ChangePlan;
  readonly beforeText: string | null;
  readonly afterText: string | null;
  readonly additions: number;
  readonly deletions: number;
  readonly diff: string;
  readonly diffTruncated: boolean;
  readonly mode: number;
}

type PathInputResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly result: ToolResult };

function readPathInput(record: Record<string, unknown>): PathInputResult {
  const raw = record['path'];
  if (
    typeof raw !== 'string' ||
    raw.trim().length === 0 ||
    raw.length > MAX_PATH_INPUT_CHARS
  ) {
    return {
      ok: false,
      result: fail('file.invalid_input', 'Tool input path must be a non-empty string'),
    };
  }
  return { ok: true, value: raw };
}

/** True for a well-formed UTF-8 text string with no NUL byte. */
function isValidText(value: string): boolean {
  if (value.includes('\0')) {
    return false;
  }
  return Buffer.from(value, 'utf8').toString('utf8') === value;
}

function invalidText(field: string): ToolResult {
  return fail('file.invalid_input', `${field} must be valid UTF-8 text without NUL bytes`);
}

function tooLarge(what: string): ToolResult {
  return fail('file.too_large', `${what} is larger than ${MAX_WRITE_BYTES} bytes`);
}

function symlinkFailure(): ToolResult {
  return process.platform === 'win32'
    ? fail('path.junction', 'Symbolic links and junctions are not allowed in a workspace')
    : fail('path.symlink', 'Symbolic links are not allowed in a workspace');
}

function changedConflict(): ToolResult {
  return fail('file.changed_conflict', 'The file changed after the change was planned');
}

type ExistsCheck =
  | { readonly ok: true; readonly exists: boolean }
  | { readonly ok: false; readonly result: ToolResult };

/** Checks the parent folder: it must exist as a real folder inside the root without a link. */
function checkParent(resolved: ResolvedWorkspacePath): ToolResult | undefined {
  const parent = nodePath.dirname(resolved.absolutePath);
  try {
    const stat = lstatSync(parent);
    if (stat.isSymbolicLink()) {
      return symlinkFailure();
    }
    if (!stat.isDirectory()) {
      return fail('file.not_directory', 'The parent path is not a directory');
    }
    return undefined;
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return fail('file.not_found', 'The parent folder does not exist in the workspace');
    }
    return fail('file.unreadable', 'The parent folder could not be inspected');
  }
}

function lstatTarget(resolved: ResolvedWorkspacePath): ExistsCheck {
  try {
    const stat = lstatSync(resolved.absolutePath);
    if (stat.isSymbolicLink()) {
      return { ok: false, result: symlinkFailure() };
    }
    return { ok: true, exists: true };
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: true, exists: false };
    }
    return { ok: false, result: fail('file.unreadable', 'The path could not be inspected') };
  }
}

type ExistingFile =
  | { readonly ok: true; readonly text: string; readonly mode: number }
  | { readonly ok: false; readonly result: ToolResult };

function readExistingFile(resolved: ResolvedWorkspacePath): ExistingFile {
  let stat;
  try {
    stat = lstatSync(resolved.absolutePath);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return {
        ok: false,
        result: fail('file.not_found', 'The path does not exist in the workspace'),
      };
    }
    return { ok: false, result: fail('file.unreadable', 'The path could not be inspected') };
  }
  if (stat.isSymbolicLink()) {
    return { ok: false, result: symlinkFailure() };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      result: fail(
        'file.not_file',
        stat.isDirectory() ? 'The path is a directory, not a file' : 'The path is not a file',
      ),
    };
  }
  if (stat.size > MAX_WRITE_BYTES) {
    return { ok: false, result: tooLarge('The file') };
  }
  const read = readTextFile(resolved.absolutePath);
  if (!read.ok) {
    return { ok: false, result: fail(read.code, read.message) };
  }
  return { ok: true, text: read.text, mode: stat.mode & 0o777 };
}

function makePlan(
  context: ToolContext,
  toolName: WriteToolName,
  action: WriteAction,
  path: string,
  baseHash: string | null,
  newHash: string | null,
  newText: string,
): ChangePlan {
  return {
    sessionId: context.sessionId,
    runId: context.runId,
    callId: context.callId,
    toolName,
    action,
    path,
    baseHash,
    newHash,
    newText,
  };
}

type StateResult =
  | { readonly ok: true; readonly mode: number }
  | { readonly ok: false; readonly result: ToolResult };

/**
 * Re-checks the guard, the sensitive block, the parent folder, the target state and the base
 * hash. Any difference after approval is a conflict and blocks the write.
 */
function checkPlannedState(
  root: string,
  guardOptions: PathGuardOptions,
  planned: PlannedWrite,
): StateResult {
  const target = resolveTarget(root, planned.resolved.relativePath, guardOptions);
  if (!target.ok) {
    return target;
  }
  if (
    target.resolved.absolutePath !== planned.resolved.absolutePath ||
    target.resolved.relativePath !== planned.resolved.relativePath
  ) {
    return { ok: false, result: changedConflict() };
  }
  const parent = nodePath.dirname(target.resolved.absolutePath);
  try {
    const parentStat = lstatSync(parent);
    if (parentStat.isSymbolicLink()) {
      return { ok: false, result: symlinkFailure() };
    }
    if (!parentStat.isDirectory()) {
      return { ok: false, result: changedConflict() };
    }
  } catch {
    return { ok: false, result: changedConflict() };
  }

  if (planned.action === 'create') {
    const exists = lstatTarget(target.resolved);
    if (!exists.ok) {
      return { ok: false, result: exists.result };
    }
    if (exists.exists) {
      return { ok: false, result: changedConflict() };
    }
    return { ok: true, mode: 0o600 };
  }

  let stat;
  try {
    stat = lstatSync(target.resolved.absolutePath);
  } catch {
    return { ok: false, result: changedConflict() };
  }
  if (stat.isSymbolicLink()) {
    return { ok: false, result: symlinkFailure() };
  }
  if (!stat.isFile() || stat.size > MAX_WRITE_BYTES) {
    return { ok: false, result: changedConflict() };
  }
  const read = readTextFile(target.resolved.absolutePath);
  if (!read.ok) {
    return { ok: false, result: changedConflict() };
  }
  if (sha256Hex(read.text) !== planned.plan.baseHash) {
    return { ok: false, result: changedConflict() };
  }
  return { ok: true, mode: stat.mode & 0o777 };
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // The temporary file is already gone or cannot be removed; nothing else to clean.
  }
}

function fsyncDirectoryBestEffort(dir: string): void {
  if (process.platform === 'win32') {
    return;
  }
  let fd: number | undefined;
  try {
    fd = openSync(dir, constants.O_RDONLY);
    fsyncSync(fd);
  } catch {
    // Directory fsync is best-effort and not supported on every file system.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure on the directory handle.
      }
    }
  }
}

/**
 * Writes the full content to a fresh `.penguin-tmp-<hex>` file in the target folder with
 * `O_CREAT|O_EXCL|O_NOFOLLOW|O_WRONLY` and mode `0600`, fsyncs, closes and returns its path.
 * On failure the temporary file is removed before the error is rethrown.
 */
function writeTempFile(dir: string, content: Buffer, mode: number | undefined): string {
  const tempPath = nodePath.join(dir, `${TEMP_PREFIX}${randomBytes(16).toString('hex')}`);
  const flags =
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0) |
    constants.O_WRONLY;
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, flags, 0o600);
    let offset = 0;
    while (offset < content.length) {
      const written = writeSync(fd, content, offset, content.length - offset, offset);
      if (written <= 0) {
        throw new Error('Short write');
      }
      offset += written;
    }
    if (mode !== undefined) {
      try {
        fchmodSync(fd, mode);
      } catch {
        // POSIX modes are best-effort on file systems that do not support them.
      }
    }
    fsyncSync(fd);
    return tempPath;
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
        fd = undefined;
      } catch {
        // Ignore close failure before cleanup.
      }
    }
    safeUnlink(tempPath);
    throw error;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The descriptor is already closed or unusable.
      }
    }
  }
}

function mapWriteError(error: unknown): ToolResult {
  if (errorCode(error) === 'EEXIST') {
    return fail('file.changed_conflict', 'The file changed before it was written');
  }
  return fail('file.write_failed', 'The file could not be written');
}

async function askApproval(
  context: ToolContext,
  planned: PlannedWrite,
): Promise<ToolResult | undefined> {
  const requestApproval = context.requestApproval;
  if (!requestApproval) {
    return fail(
      'approval.unavailable',
      'Approval is not available, so the workspace file was not changed',
    );
  }
  const planHash = computePlanHash(planned.plan);
  const relativePath = planned.resolved.relativePath;
  const summary =
    planned.action === 'create'
      ? `Create workspace file: ${relativePath}`
      : planned.action === 'edit'
        ? `Edit workspace file: ${relativePath} (+${planned.additions} -${planned.deletions})`
        : `Delete workspace file: ${relativePath}`;
  const outcome = await requestApproval({
    kind: 'tool',
    summary,
    details: {
      toolName: planned.toolName,
      action: planned.action,
      path: relativePath,
      reason: 'The agent wants to change a workspace file',
      reasonCode: 'workspace_write',
      planHash,
      baseHash: planned.plan.baseHash,
      newHash: planned.plan.newHash,
      additions: planned.additions,
      deletions: planned.deletions,
      diff: planned.diff,
      diffTruncated: planned.diffTruncated,
      newFile: planned.action === 'create',
    },
  });
  if (outcome !== 'approved') {
    return fail(
      `approval.${outcome}`,
      `The workspace file change was not approved (${outcome})`,
    );
  }
  if (context.signal?.aborted === true) {
    return fail('approval.cancelled', 'The approval was cancelled before the write');
  }
  return undefined;
}

function recordChange(
  options: WorkspaceWriteToolsOptions,
  context: ToolContext,
  planned: PlannedWrite,
): ToolResult {
  let changeId: string;
  try {
    const record = options.changes.record({
      sessionId: context.sessionId,
      workspaceId: options.workspaceId,
      runId: context.runId,
      toolCallId: context.callId,
      toolName: planned.toolName,
      path: planned.resolved.relativePath,
      action: planned.action,
      beforeText: planned.beforeText,
      afterText: planned.afterText,
      additions: planned.additions,
      deletions: planned.deletions,
    });
    changeId = record.id;
  } catch {
    return fail(
      'change.record_failed',
      'The file was changed, but the change record could not be saved',
    );
  }
  const relativePath = planned.resolved.relativePath;
  const payload =
    planned.action === 'create'
      ? {
          path: relativePath,
          action: 'create',
          changeId,
          additions: planned.additions,
        }
      : planned.action === 'edit'
        ? {
            path: relativePath,
            action: 'edit',
            changeId,
            additions: planned.additions,
            deletions: planned.deletions,
          }
        : {
            path: relativePath,
            action: 'delete',
            changeId,
            deletions: planned.deletions,
          };
  return { ok: true, content: JSON.stringify(payload) };
}

async function runWrite(
  options: WorkspaceWriteToolsOptions,
  planned: PlannedWrite,
  context: ToolContext,
): Promise<ToolResult> {
  const root = options.root;
  const guardOptions = options.pathGuard ?? {};
  const stopBefore = cancelled(context);
  if (stopBefore) {
    return stopBefore;
  }
  const denied = await askApproval(context, planned);
  if (denied) {
    return denied;
  }
  const checkedAfterApproval = checkPlannedState(root, guardOptions, planned);
  if (!checkedAfterApproval.ok) {
    return checkedAfterApproval.result;
  }

  const relativePath = planned.resolved.relativePath;
  const target = resolveTarget(root, relativePath, guardOptions);
  if (!target.ok) {
    return target.result;
  }
  const targetPath = target.resolved.absolutePath;
  const parentDir = nodePath.dirname(targetPath);
  let tempPath: string | undefined;

  try {
    if (planned.action === 'create') {
      const content = Buffer.from(planned.afterText ?? '', 'utf8');
      try {
        tempPath = writeTempFile(parentDir, content, undefined);
      } catch (error) {
        return mapWriteError(error);
      }
      const beforeCommit = checkPlannedState(root, guardOptions, planned);
      if (!beforeCommit.ok) {
        return beforeCommit.result;
      }
      if (context.signal?.aborted === true) {
        return fail('approval.cancelled', 'The approval was cancelled before the write');
      }
      try {
        linkSync(tempPath, targetPath);
      } catch (error) {
        return mapWriteError(error);
      }
      safeUnlink(tempPath);
      tempPath = undefined;
      fsyncDirectoryBestEffort(parentDir);
      let afterStat;
      try {
        afterStat = lstatSync(targetPath);
      } catch {
        return fail('file.write_failed', 'The file could not be written');
      }
      if (afterStat.isSymbolicLink() || !afterStat.isFile()) {
        return fail('file.write_failed', 'The file could not be written');
      }
    } else if (planned.action === 'edit') {
      const content = Buffer.from(planned.plan.newText, 'utf8');
      try {
        tempPath = writeTempFile(parentDir, content, checkedAfterApproval.mode);
      } catch (error) {
        return mapWriteError(error);
      }
      const beforeCommit = checkPlannedState(root, guardOptions, planned);
      if (!beforeCommit.ok) {
        return beforeCommit.result;
      }
      if (context.signal?.aborted === true) {
        return fail('approval.cancelled', 'The approval was cancelled before the write');
      }
      try {
        renameSync(tempPath, targetPath);
      } catch {
        return fail('file.write_failed', 'The file could not be written');
      }
      tempPath = undefined;
      fsyncDirectoryBestEffort(parentDir);
      let afterStat;
      try {
        afterStat = lstatSync(targetPath);
      } catch {
        return fail('file.write_failed', 'The file could not be written');
      }
      if (afterStat.isSymbolicLink() || !afterStat.isFile()) {
        return fail('file.write_failed', 'The file could not be written');
      }
    } else {
      const beforeCommit = checkPlannedState(root, guardOptions, planned);
      if (!beforeCommit.ok) {
        return beforeCommit.result;
      }
      if (context.signal?.aborted === true) {
        return fail('approval.cancelled', 'The approval was cancelled before the write');
      }
      try {
        unlinkSync(targetPath);
      } catch {
        return fail('file.write_failed', 'The file could not be deleted');
      }
      fsyncDirectoryBestEffort(parentDir);
      const after = lstatTarget(target.resolved);
      if (!after.ok || after.exists) {
        return fail('file.write_failed', 'The file could not be deleted');
      }
    }
  } finally {
    if (tempPath !== undefined) {
      safeUnlink(tempPath);
    }
  }

  return recordChange(options, context, planned);
}

async function runCreate(
  options: WorkspaceWriteToolsOptions,
  input: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  const root = options.root;
  const guardOptions = options.pathGuard ?? {};
  const object = readObject(input, ['path', 'content']);
  if (!object.ok) {
    return object.result;
  }
  const pathInput = readPathInput(object.value);
  if (!pathInput.ok) {
    return pathInput.result;
  }
  const content = object.value['content'];
  if (typeof content !== 'string') {
    return fail('file.invalid_input', 'Tool input content must be a string');
  }
  if (!isValidText(content)) {
    return invalidText('content');
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) {
    return tooLarge('The content');
  }
  const stop = cancelled(context);
  if (stop) {
    return stop;
  }
  const target = resolveTarget(root, pathInput.value, guardOptions);
  if (!target.ok) {
    return target.result;
  }
  if (target.resolved.relativePath.length === 0) {
    return fail('file.invalid_input', 'Tool input path must point to a file');
  }
  const parentProblem = checkParent(target.resolved);
  if (parentProblem) {
    return parentProblem;
  }
  const exists = lstatTarget(target.resolved);
  if (!exists.ok) {
    return exists.result;
  }
  if (exists.exists) {
    return fail('file.exists', 'The path already exists in the workspace');
  }
  const newHash = sha256Hex(content);
  const diff = buildTextDiff({
    action: 'create',
    path: target.resolved.relativePath,
    beforeText: null,
    afterText: content,
  });
  const planned: PlannedWrite = {
    toolName: 'fs_create',
    action: 'create',
    resolved: target.resolved,
    plan: makePlan(
      context,
      'fs_create',
      'create',
      target.resolved.relativePath,
      null,
      newHash,
      content,
    ),
    beforeText: null,
    afterText: content,
    additions: diff.additions,
    deletions: diff.deletions,
    diff: diff.diff,
    diffTruncated: diff.diffTruncated,
    mode: 0o600,
  };
  return runWrite(options, planned, context);
}

type ParsedEdit =
  | { readonly ok: true; readonly edits: readonly { oldText: string; newText: string }[] }
  | { readonly ok: false; readonly result: ToolResult };

function parseEdits(raw: unknown): ParsedEdit {
  if (!Array.isArray(raw)) {
    return { ok: false, result: fail('file.invalid_input', 'Tool input edits must be an array') };
  }
  if (raw.length === 0) {
    return {
      ok: false,
      result: fail('file.invalid_input', 'Tool input edits must contain at least one edit'),
    };
  }
  if (raw.length > MAX_EDIT_OPS) {
    return {
      ok: false,
      result: fail(
        'file.invalid_input',
        `Tool input edits must contain at most ${MAX_EDIT_OPS} edits`,
      ),
    };
  }
  const edits: Array<{ oldText: string; newText: string }> = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return {
        ok: false,
        result: fail('file.invalid_input', `Edit ${index + 1} must be an object`),
      };
    }
    const record = entry as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== 'oldText' && key !== 'newText') {
        return {
          ok: false,
          result: fail('file.invalid_input', `Unknown edit field: ${key}`),
        };
      }
    }
    const oldText = record['oldText'];
    const newText = record['newText'];
    if (typeof oldText !== 'string' || typeof newText !== 'string') {
      return {
        ok: false,
        result: fail('file.invalid_input', 'Edit oldText and newText must be strings'),
      };
    }
    if (oldText.length === 0) {
      return {
        ok: false,
        result: fail('file.invalid_input', 'Edit oldText must not be empty'),
      };
    }
    if (!isValidText(oldText)) {
      return { ok: false, result: invalidText('oldText') };
    }
    if (!isValidText(newText)) {
      return { ok: false, result: invalidText('newText') };
    }
    edits.push({ oldText, newText });
  }
  return { ok: true, edits };
}

type AppliedEdits =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly result: ToolResult };

function applyEdits(baseText: string, edits: readonly { oldText: string; newText: string }[]): AppliedEdits {
  let text = baseText;
  for (const edit of edits) {
    const first = text.indexOf(edit.oldText);
    if (first === -1) {
      return {
        ok: false,
        result: fail('file.edit_conflict', 'The edit oldText was not found in the file'),
      };
    }
    if (text.indexOf(edit.oldText, first + 1) !== -1) {
      return {
        ok: false,
        result: fail('file.edit_conflict', 'The edit oldText matches more than once in the file'),
      };
    }
    text =
      text.slice(0, first) + edit.newText + text.slice(first + edit.oldText.length);
    if (Buffer.byteLength(text, 'utf8') > MAX_WRITE_BYTES) {
      return { ok: false, result: tooLarge('The edited file') };
    }
  }
  return { ok: true, text };
}

async function runEdit(
  options: WorkspaceWriteToolsOptions,
  input: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  const root = options.root;
  const guardOptions = options.pathGuard ?? {};
  const object = readObject(input, ['path', 'edits']);
  if (!object.ok) {
    return object.result;
  }
  const pathInput = readPathInput(object.value);
  if (!pathInput.ok) {
    return pathInput.result;
  }
  const parsed = parseEdits(object.value['edits']);
  if (!parsed.ok) {
    return parsed.result;
  }
  const stop = cancelled(context);
  if (stop) {
    return stop;
  }
  const target = resolveTarget(root, pathInput.value, guardOptions);
  if (!target.ok) {
    return target.result;
  }
  if (target.resolved.relativePath.length === 0) {
    return fail('file.invalid_input', 'Tool input path must point to a file');
  }
  const parentProblem = checkParent(target.resolved);
  if (parentProblem) {
    return parentProblem;
  }
  const existing = readExistingFile(target.resolved);
  if (!existing.ok) {
    return existing.result;
  }
  const applied = applyEdits(existing.text, parsed.edits);
  if (!applied.ok) {
    return applied.result;
  }
  const diff = buildTextDiff({
    action: 'edit',
    path: target.resolved.relativePath,
    beforeText: existing.text,
    afterText: applied.text,
  });
  const planned: PlannedWrite = {
    toolName: 'fs_edit',
    action: 'edit',
    resolved: target.resolved,
    plan: makePlan(
      context,
      'fs_edit',
      'edit',
      target.resolved.relativePath,
      sha256Hex(existing.text),
      sha256Hex(applied.text),
      applied.text,
    ),
    beforeText: existing.text,
    afterText: applied.text,
    additions: diff.additions,
    deletions: diff.deletions,
    diff: diff.diff,
    diffTruncated: diff.diffTruncated,
    mode: existing.mode,
  };
  return runWrite(options, planned, context);
}

async function runDelete(
  options: WorkspaceWriteToolsOptions,
  input: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  const root = options.root;
  const guardOptions = options.pathGuard ?? {};
  const object = readObject(input, ['path']);
  if (!object.ok) {
    return object.result;
  }
  const pathInput = readPathInput(object.value);
  if (!pathInput.ok) {
    return pathInput.result;
  }
  const stop = cancelled(context);
  if (stop) {
    return stop;
  }
  const target = resolveTarget(root, pathInput.value, guardOptions);
  if (!target.ok) {
    return target.result;
  }
  if (target.resolved.relativePath.length === 0) {
    return fail('file.invalid_input', 'Tool input path must point to a file');
  }
  const parentProblem = checkParent(target.resolved);
  if (parentProblem) {
    return parentProblem;
  }
  const existing = readExistingFile(target.resolved);
  if (!existing.ok) {
    return existing.result;
  }
  const diff = buildTextDiff({
    action: 'delete',
    path: target.resolved.relativePath,
    beforeText: existing.text,
    afterText: null,
  });
  const planned: PlannedWrite = {
    toolName: 'fs_delete',
    action: 'delete',
    resolved: target.resolved,
    plan: makePlan(
      context,
      'fs_delete',
      'delete',
      target.resolved.relativePath,
      sha256Hex(existing.text),
      null,
      '',
    ),
    beforeText: existing.text,
    afterText: null,
    additions: diff.additions,
    deletions: diff.deletions,
    diff: diff.diff,
    diffTruncated: diff.diffTruncated,
    mode: existing.mode,
  };
  return runWrite(options, planned, context);
}

async function safeRun(action: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await action();
  } catch {
    return fail('file.failed', 'The tool failed');
  }
}

/**
 * Creates the three workspace write tools. Each call validates its input and builds a change
 * plan before asking the owner for one explicit approval. The file is never touched before the
 * approval is granted, and it is re-checked twice before the atomic write.
 */
export function createWorkspaceWriteTools(options: WorkspaceWriteToolsOptions): readonly Tool[] {
  const createTool: Tool = {
    name: 'fs_create',
    description:
      'Create one text file inside the linked workspace. Requires one explicit owner approval. The parent folder must exist. Files above 256 KiB, binary content and sensitive or .git paths are rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative path of the new file inside the workspace.',
        },
        content: {
          type: 'string',
          description: 'Full UTF-8 text content of the new file.',
        },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    run: (input, context) => safeRun(() => runCreate(options, input, context)),
  };

  const editTool: Tool = {
    name: 'fs_edit',
    description:
      'Edit one text file inside the linked workspace with exact text replacements. Requires one explicit owner approval. Each oldText must match exactly once; at most 20 edits per call and 256 KiB per file.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative path of the file inside the workspace.',
        },
        edits: {
          type: 'array',
          description: 'Text replacements applied in order.',
          items: {
            type: 'object',
            properties: {
              oldText: { type: 'string', description: 'Exact text to replace once.' },
              newText: { type: 'string', description: 'Replacement text.' },
            },
            required: ['oldText', 'newText'],
            additionalProperties: false,
          },
          minItems: 1,
          maxItems: MAX_EDIT_OPS,
        },
      },
      required: ['path', 'edits'],
      additionalProperties: false,
    },
    run: (input, context) => safeRun(() => runEdit(options, input, context)),
  };

  const deleteTool: Tool = {
    name: 'fs_delete',
    description:
      'Delete one text file inside the linked workspace. Requires one explicit owner approval. Sensitive files, .git paths and links are rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative path of the file to delete inside the workspace.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    run: (input, context) => safeRun(() => runDelete(options, input, context)),
  };

  return [createTool, editTool, deleteTool];
}

/** Names of the write tools in the order they are offered to the agent loop. */
export const WORKSPACE_WRITE_TOOL_NAMES = ['fs_create', 'fs_edit', 'fs_delete'] as const;
