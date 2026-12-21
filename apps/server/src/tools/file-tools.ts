import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { TextDecoder } from 'node:util';
import type { Tool, ToolContext, ToolResult } from '@penguin/core';
import {
  WorkspacePathError,
  resolveWorkspacePath,
  type PathGuardOptions,
  type ResolvedWorkspacePath,
} from '../workspaces/path-guard.js';
import {
  isAlwaysBlockedWorkspacePath,
  isApprovalSensitiveWorkspacePath,
  isSensitiveWorkspacePath,
} from './sensitive.js';

/** Largest file the read and search tools may read, in bytes. */
export const MAX_READ_BYTES = 256 * 1024;
/** Largest text one tool call may return to the agent loop, in characters. */
export const MAX_OUTPUT_CHARS = 64 * 1024;
export const MAX_LIST_ENTRIES = 500;
export const MAX_SEARCH_RESULTS = 100;
export const MAX_SEARCH_FILES = 500;
export const MAX_SEARCH_QUERY_LENGTH = 200;
export const MAX_SEARCH_DEPTH = 10;
const MAX_PATH_INPUT_CHARS = 1024;
const MAX_MATCH_LINE_CHARS = 500;
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set(['.git']);

export type WorkspaceToolErrorCode =
  | 'file.invalid_input'
  | 'file.sensitive_blocked'
  | 'file.not_found'
  | 'file.not_file'
  | 'file.not_directory'
  | 'file.binary'
  | 'file.too_large'
  | 'file.unreadable'
  | 'file.cancelled'
  | 'file.failed';

function fail(code: string, message: string): ToolResult {
  return { ok: false, content: `Error [${code}]: ${message}` };
}

function guardFailure(error: unknown): ToolResult {
  if (error instanceof WorkspacePathError) {
    return fail(error.code, error.message);
  }
  return fail('path.unstable', 'Path could not be resolved safely');
}

function cancelled(context: ToolContext): ToolResult | undefined {
  return context.signal?.aborted === true
    ? fail('file.cancelled', 'The tool call was cancelled')
    : undefined;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

type InputObjectResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly result: ToolResult };

function readObject(input: unknown, allowed: readonly string[]): InputObjectResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, result: fail('file.invalid_input', 'Tool input must be a JSON object') };
  }
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      return {
        ok: false,
        result: fail('file.invalid_input', `Unknown tool input field: ${key}`),
      };
    }
  }
  return { ok: true, value: record };
}

type OptionalPathResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly result: ToolResult };

function readOptionalPath(record: Record<string, unknown>): OptionalPathResult {
  const raw = record['path'];
  if (raw === undefined || raw === null) {
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, result: fail('file.invalid_input', 'Tool input path must be a string') };
  }
  if (raw.length > MAX_PATH_INPUT_CHARS) {
    return { ok: false, result: fail('file.invalid_input', 'Tool input path is not valid') };
  }
  return { ok: true, value: raw };
}

type ResolvedTarget =
  | { readonly ok: true; readonly resolved: ResolvedWorkspacePath }
  | { readonly ok: false; readonly result: ToolResult };

function resolveGuarded(
  root: string,
  relativePath: string,
  guardOptions: PathGuardOptions,
): ResolvedTarget {
  try {
    return { ok: true, resolved: resolveWorkspacePath(root, relativePath, guardOptions) };
  } catch (error) {
    return { ok: false, result: guardFailure(error) };
  }
}

function resolveTarget(
  root: string,
  relativePath: string,
  guardOptions: PathGuardOptions,
): ResolvedTarget {
  const guarded = resolveGuarded(root, relativePath, guardOptions);
  if (!guarded.ok) {
    return guarded;
  }
  if (isSensitiveWorkspacePath(guarded.resolved.relativePath)) {
    return {
      ok: false,
      result: fail(
        'file.sensitive_blocked',
        'This path is blocked because it may contain secrets or credentials',
      ),
    };
  }
  return guarded;
}

type TargetStat =
  { readonly ok: true; readonly stat: Stats } | { readonly ok: false; readonly result: ToolResult };

function statTarget(resolved: ResolvedWorkspacePath): TargetStat {
  try {
    const stat = lstatSync(resolved.absolutePath);
    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        result:
          process.platform === 'win32'
            ? fail('path.junction', 'Symbolic links and junctions are not allowed in a workspace')
            : fail('path.symlink', 'Symbolic links are not allowed in a workspace'),
      };
    }
    return { ok: true, stat };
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
}

type ReadTextResult =
  | { readonly ok: true; readonly text: string; readonly size: number }
  | {
      readonly ok: false;
      readonly code: WorkspaceToolErrorCode;
      readonly message: string;
    };

/**
 * Opens the file without following a link, checks that it is a regular file inside the size
 * limit, then reads at most the limit plus one byte. Text is decoded as strict UTF-8; a NUL
 * byte, invalid UTF-8 or a high share of control characters marks the file as binary.
 */
function readTextFile(absolutePath: string): ReadTextResult {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(absolutePath, flags);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return {
        ok: false,
        code: 'file.not_found',
        message: 'The path does not exist in the workspace',
      };
    }
    if (code === 'EISDIR') {
      return { ok: false, code: 'file.not_file', message: 'The path is not a file' };
    }
    return { ok: false, code: 'file.unreadable', message: 'The file could not be opened' };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, code: 'file.not_file', message: 'The path is not a file' };
    }
    if (stat.size > MAX_READ_BYTES) {
      return {
        ok: false,
        code: 'file.too_large',
        message: `The file is larger than ${MAX_READ_BYTES} bytes`,
      };
    }
    const buffer = Buffer.alloc(MAX_READ_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (read <= 0) {
        break;
      }
      total += read;
    }
    if (total > MAX_READ_BYTES) {
      return {
        ok: false,
        code: 'file.too_large',
        message: `The file is larger than ${MAX_READ_BYTES} bytes`,
      };
    }
    const slice = buffer.subarray(0, total);
    if (slice.includes(0)) {
      return {
        ok: false,
        code: 'file.binary',
        message: 'The file is binary and cannot be read as text',
      };
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(slice);
    } catch {
      return {
        ok: false,
        code: 'file.binary',
        message: 'The file is binary and cannot be read as text',
      };
    }
    let controlCount = 0;
    for (const char of text) {
      const codePoint = char.codePointAt(0) ?? 0;
      if (codePoint < 32 && codePoint !== 9 && codePoint !== 10 && codePoint !== 13) {
        controlCount += 1;
      }
    }
    if (controlCount > 0 && controlCount > Math.max(4, Math.floor(text.length * 0.01))) {
      return {
        ok: false,
        code: 'file.binary',
        message: 'The file is binary and cannot be read as text',
      };
    }
    return { ok: true, text, size: total };
  } catch {
    return { ok: false, code: 'file.unreadable', message: 'The file could not be read' };
  } finally {
    closeSync(fd);
  }
}

function capReadOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) {
    return text;
  }
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n[truncated: showing ${MAX_OUTPUT_CHARS} of ${text.length} characters]`;
}

interface ListEntry {
  readonly name: string;
  readonly type: 'file' | 'dir';
  readonly size?: number;
}

function serializeList(
  relativePath: string,
  entries: readonly ListEntry[],
  truncated: boolean,
): string {
  let kept = [...entries];
  let isTruncated = truncated;
  while (true) {
    const text = JSON.stringify(
      { path: relativePath, entries: kept, truncated: isTruncated },
      null,
      2,
    );
    if (text.length <= MAX_OUTPUT_CHARS || kept.length === 0) {
      return text.length <= MAX_OUTPUT_CHARS ? text : text.slice(0, MAX_OUTPUT_CHARS);
    }
    kept = kept.slice(0, Math.max(0, kept.length - Math.max(1, Math.ceil(kept.length / 10))));
    isTruncated = true;
  }
}

async function runList(
  root: string,
  guardOptions: PathGuardOptions,
  input: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  const object = readObject(input, ['path']);
  if (!object.ok) {
    return object.result;
  }
  const pathInput = readOptionalPath(object.value);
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
  const targetStat = statTarget(target.resolved);
  if (!targetStat.ok) {
    return targetStat.result;
  }
  if (!targetStat.stat.isDirectory()) {
    return fail('file.not_directory', 'The path is not a directory');
  }
  let names: string[];
  try {
    names = readdirSync(target.resolved.absolutePath);
  } catch {
    return fail('file.unreadable', 'The directory could not be read');
  }
  names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

  const baseRelative = target.resolved.relativePath;
  const entries: ListEntry[] = [];
  let truncated = false;
  for (const name of names) {
    const stopLoop = cancelled(context);
    if (stopLoop) {
      return stopLoop;
    }
    const relative = baseRelative.length > 0 ? `${baseRelative}/${name}` : name;
    if (isSensitiveWorkspacePath(relative)) {
      continue;
    }
    let entry: ResolvedWorkspacePath;
    try {
      entry = resolveWorkspacePath(root, relative, guardOptions);
    } catch {
      continue;
    }
    let entryStat: Stats;
    try {
      entryStat = lstatSync(entry.absolutePath);
    } catch {
      continue;
    }
    if (entryStat.isSymbolicLink()) {
      continue;
    }
    if (entries.length >= MAX_LIST_ENTRIES) {
      truncated = true;
      break;
    }
    if (entryStat.isDirectory()) {
      entries.push({ name, type: 'dir' });
    } else if (entryStat.isFile()) {
      entries.push({ name, type: 'file', size: entryStat.size });
    }
  }
  return { ok: true, content: serializeList(baseRelative, entries, truncated) };
}

async function runRead(
  root: string,
  guardOptions: PathGuardOptions,
  input: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  const object = readObject(input, ['path']);
  if (!object.ok) {
    return object.result;
  }
  const rawPath = object.value['path'];
  if (
    typeof rawPath !== 'string' ||
    rawPath.trim().length === 0 ||
    rawPath.length > MAX_PATH_INPUT_CHARS
  ) {
    return fail('file.invalid_input', 'Tool input path must be a non-empty string');
  }
  const stop = cancelled(context);
  if (stop) {
    return stop;
  }
  const guarded = resolveGuarded(root, rawPath, guardOptions);
  if (!guarded.ok) {
    return guarded.result;
  }
  const target = guarded;
  if (isAlwaysBlockedWorkspacePath(target.resolved.relativePath)) {
    return fail(
      'file.sensitive_blocked',
      'This path is blocked because it may contain secrets or credentials',
    );
  }
  if (isApprovalSensitiveWorkspacePath(target.resolved.relativePath)) {
    if (!context.requestApproval) {
      return fail(
        'file.sensitive_blocked',
        'This path is blocked because it may contain secrets or credentials',
      );
    }
    const relativePath = target.resolved.relativePath;
    const outcome = await context.requestApproval({
      kind: 'tool',
      summary: `Read sensitive workspace file: ${relativePath}`,
      details: {
        toolName: 'fs_read',
        action: 'read',
        path: relativePath,
        reason: 'The file may contain secrets or credentials',
        reasonCode: 'sensitive_file',
      },
    });
    if (outcome !== 'approved') {
      return fail(`approval.${outcome}`, `The sensitive file read was not approved (${outcome})`);
    }
    const stopAfterApproval = cancelled(context);
    if (stopAfterApproval) {
      return stopAfterApproval;
    }
  }
  const targetStat = statTarget(target.resolved);
  if (!targetStat.ok) {
    return targetStat.result;
  }
  if (!targetStat.stat.isFile()) {
    return fail(
      'file.not_file',
      targetStat.stat.isDirectory()
        ? 'The path is a directory, not a file'
        : 'The path is not a file',
    );
  }
  if (targetStat.stat.size > MAX_READ_BYTES) {
    return fail('file.too_large', `The file is larger than ${MAX_READ_BYTES} bytes`);
  }
  const read = readTextFile(target.resolved.absolutePath);
  if (!read.ok) {
    return fail(read.code, read.message);
  }
  let after: ResolvedWorkspacePath;
  try {
    after = resolveWorkspacePath(root, target.resolved.relativePath, guardOptions);
  } catch (error) {
    return guardFailure(error);
  }
  if (after.absolutePath !== target.resolved.absolutePath) {
    return fail('path.unstable', 'Path changed while it was being read');
  }
  const stopAfter = cancelled(context);
  if (stopAfter) {
    return stopAfter;
  }
  return { ok: true, content: capReadOutput(read.text) };
}

interface SearchMatch {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

function serializeSearch(
  query: string,
  path: string,
  matches: readonly SearchMatch[],
  truncated: boolean,
): string {
  let kept = [...matches];
  let isTruncated = truncated;
  while (true) {
    const text = JSON.stringify({ query, path, matches: kept, truncated: isTruncated }, null, 2);
    if (text.length <= MAX_OUTPUT_CHARS || kept.length === 0) {
      return text.length <= MAX_OUTPUT_CHARS ? text : text.slice(0, MAX_OUTPUT_CHARS);
    }
    kept = kept.slice(0, Math.max(0, kept.length - Math.max(1, Math.ceil(kept.length / 10))));
    isTruncated = true;
  }
}

function collectMatches(
  text: string,
  relativePath: string,
  queryLower: string,
  matches: SearchMatch[],
): boolean {
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (!line.toLowerCase().includes(queryLower)) {
      continue;
    }
    const clipped =
      line.length > MAX_MATCH_LINE_CHARS ? `${line.slice(0, MAX_MATCH_LINE_CHARS)}...` : line;
    matches.push({ path: relativePath, line: index + 1, text: clipped });
    if (matches.length >= MAX_SEARCH_RESULTS) {
      return true;
    }
  }
  return false;
}

async function runSearch(
  root: string,
  guardOptions: PathGuardOptions,
  input: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  const object = readObject(input, ['query', 'path']);
  if (!object.ok) {
    return object.result;
  }
  const rawQuery = object.value['query'];
  if (typeof rawQuery !== 'string') {
    return fail('file.invalid_input', 'Tool input query must be a string');
  }
  const query = rawQuery.trim();
  if (query.length === 0 || query.length > MAX_SEARCH_QUERY_LENGTH) {
    return fail(
      'file.invalid_input',
      `Tool input query must be 1 to ${MAX_SEARCH_QUERY_LENGTH} characters`,
    );
  }
  const pathInput = readOptionalPath(object.value);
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
  const targetStat = statTarget(target.resolved);
  if (!targetStat.ok) {
    return targetStat.result;
  }
  const queryLower = query.toLowerCase();
  const matches: SearchMatch[] = [];

  if (targetStat.stat.isFile()) {
    if (targetStat.stat.size > MAX_READ_BYTES) {
      return fail('file.too_large', `The file is larger than ${MAX_READ_BYTES} bytes`);
    }
    const read = readTextFile(target.resolved.absolutePath);
    if (!read.ok) {
      return fail(read.code, read.message);
    }
    const truncated = collectMatches(read.text, target.resolved.relativePath, queryLower, matches);
    return {
      ok: true,
      content: serializeSearch(query, target.resolved.relativePath, matches, truncated),
    };
  }
  if (!targetStat.stat.isDirectory()) {
    return fail('file.not_directory', 'The path is not a directory');
  }

  const stack: Array<{
    readonly relative: string;
    readonly absolutePath: string;
    readonly depth: number;
  }> = [
    {
      relative: target.resolved.relativePath,
      absolutePath: target.resolved.absolutePath,
      depth: 0,
    },
  ];
  let scanned = 0;
  let truncated = false;
  let fileLimitHit = false;

  while (stack.length > 0 && matches.length < MAX_SEARCH_RESULTS && !fileLimitHit) {
    const stopLoop = cancelled(context);
    if (stopLoop) {
      return stopLoop;
    }
    const current = stack.pop();
    if (!current) {
      break;
    }
    let names: string[];
    try {
      names = readdirSync(current.absolutePath);
    } catch {
      continue;
    }
    names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    const childDirectories: Array<{
      readonly relative: string;
      readonly absolutePath: string;
      readonly depth: number;
    }> = [];

    for (const name of names) {
      if (matches.length >= MAX_SEARCH_RESULTS || fileLimitHit) {
        truncated = true;
        break;
      }
      const childRelative = current.relative.length > 0 ? `${current.relative}/${name}` : name;
      if (isSensitiveWorkspacePath(childRelative) || SKIPPED_DIRECTORIES.has(name)) {
        continue;
      }
      let child: ResolvedWorkspacePath;
      try {
        child = resolveWorkspacePath(root, childRelative, guardOptions);
      } catch {
        continue;
      }
      let childStat: Stats;
      try {
        childStat = lstatSync(child.absolutePath);
      } catch {
        continue;
      }
      if (childStat.isSymbolicLink()) {
        continue;
      }
      if (childStat.isDirectory()) {
        if (current.depth >= MAX_SEARCH_DEPTH) {
          truncated = true;
          continue;
        }
        childDirectories.push({
          relative: childRelative,
          absolutePath: child.absolutePath,
          depth: current.depth + 1,
        });
        continue;
      }
      if (!childStat.isFile()) {
        continue;
      }
      if (scanned >= MAX_SEARCH_FILES) {
        truncated = true;
        fileLimitHit = true;
        break;
      }
      scanned += 1;
      if (childStat.size > MAX_READ_BYTES) {
        continue;
      }
      const read = readTextFile(child.absolutePath);
      if (!read.ok) {
        continue;
      }
      if (collectMatches(read.text, childRelative, queryLower, matches)) {
        truncated = true;
        break;
      }
    }

    for (let index = childDirectories.length - 1; index >= 0; index -= 1) {
      const directory = childDirectories[index];
      if (directory) {
        stack.push(directory);
      }
    }
  }

  return {
    ok: true,
    content: serializeSearch(query, target.resolved.relativePath, matches, truncated),
  };
}

async function safeRun(action: () => Promise<ToolResult> | ToolResult): Promise<ToolResult> {
  try {
    return await action();
  } catch {
    return fail('file.failed', 'The tool failed');
  }
}

export interface WorkspaceReadToolsOptions {
  /** Canonical workspace root from the workspace registry. */
  readonly root: string;
  /** Injectable only for tests; defaults to the real platform and file system. */
  readonly pathGuard?: PathGuardOptions;
}

/**
 * Creates the read-only workspace tools: `fs_list`, `fs_read` and `fs_search`. Every path
 * goes through `resolveWorkspacePath`, sensitive paths are blocked before any file call, and
 * no tool creates, edits or deletes a file or starts a process.
 */
export function createWorkspaceReadTools(options: WorkspaceReadToolsOptions): readonly Tool[] {
  const root = options.root;
  const guardOptions = options.pathGuard ?? {};

  const listTool: Tool = {
    name: 'fs_list',
    description:
      'List files and folders inside the linked workspace. Read-only. Use relative paths with forward slashes. Sensitive files and links are hidden.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            'Relative folder path inside the workspace. Omit or use an empty string for the root.',
        },
      },
      additionalProperties: false,
    },
    run: (input, context) => safeRun(() => runList(root, guardOptions, input, context)),
  };

  const readTool: Tool = {
    name: 'fs_read',
    description:
      'Read one text file inside the linked workspace. Read-only. Use a relative path with forward slashes. Files above 256 KiB, binary files and sensitive files are rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative path of the file inside the workspace.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    run: (input, context) => safeRun(() => runRead(root, guardOptions, input, context)),
  };

  const searchTool: Tool = {
    name: 'fs_search',
    description:
      'Search text in files inside the linked workspace, case-insensitive. Read-only. Skips sensitive files, binary files, files above 256 KiB, links and the .git folder. Results are bounded.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Text to find, case-insensitive.',
        },
        path: {
          type: 'string',
          description:
            'Relative folder or file path inside the workspace. Omit or use an empty string for the root.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    run: (input, context) => safeRun(() => runSearch(root, guardOptions, input, context)),
  };

  return [listTool, readTool, searchTool];
}

/** Names of the read tools in the order they are offered to the agent loop. */
export const WORKSPACE_READ_TOOL_NAMES = ['fs_list', 'fs_read', 'fs_search'] as const;
