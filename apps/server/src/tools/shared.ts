import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { TextDecoder } from 'node:util';
import type { ToolContext, ToolResult } from '@penguin/core';
import {
  WorkspacePathError,
  resolveWorkspacePath,
  type PathGuardOptions,
  type ResolvedWorkspacePath,
} from '../workspaces/path-guard.js';
import { isSensitiveWorkspacePath } from './sensitive.js';

/** Largest file the read, search and write tools may handle, in bytes. */
export const MAX_READ_BYTES = 256 * 1024;
/** Largest path string a tool input may carry, in characters. */
export const MAX_PATH_INPUT_CHARS = 1024;

export type TextToolErrorCode =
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

export function fail(code: string, message: string): ToolResult {
  return { ok: false, content: `Error [${code}]: ${message}` };
}

export function guardFailure(error: unknown): ToolResult {
  if (error instanceof WorkspacePathError) {
    return fail(error.code, error.message);
  }
  return fail('path.unstable', 'Path could not be resolved safely');
}

export function cancelled(context: ToolContext): ToolResult | undefined {
  return context.signal?.aborted === true
    ? fail('file.cancelled', 'The tool call was cancelled')
    : undefined;
}

export function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

export type InputObjectResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly result: ToolResult };

export function readObject(input: unknown, allowed: readonly string[]): InputObjectResult {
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

export type ResolvedTarget =
  | { readonly ok: true; readonly resolved: ResolvedWorkspacePath }
  | { readonly ok: false; readonly result: ToolResult };

export function resolveGuarded(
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

/** Resolves a target and blocks every sensitive path, not only the always-blocked ones. */
export function resolveTarget(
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

export type TargetStat =
  | { readonly ok: true; readonly stat: Stats }
  | { readonly ok: false; readonly result: ToolResult };

/** Inspects the target with `lstat`; a symbolic link or junction is rejected, never followed. */
export function statTarget(resolved: ResolvedWorkspacePath): TargetStat {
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

export type ReadTextResult =
  | { readonly ok: true; readonly text: string; readonly size: number }
  | {
      readonly ok: false;
      readonly code: TextToolErrorCode;
      readonly message: string;
    };

/**
 * Opens the file without following a link, checks that it is a regular file inside the size
 * limit, then reads at most the limit plus one byte. Text is decoded as strict UTF-8; a NUL
 * byte, invalid UTF-8 or a high share of control characters marks the file as binary.
 */
export function readTextFile(absolutePath: string): ReadTextResult {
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
