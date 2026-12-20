import { lstatSync, realpathSync, statSync } from 'node:fs';
import nodePath from 'node:path';

export type WorkspacePathErrorCode =
  | 'workspace.root_invalid'
  | 'workspace.root_missing'
  | 'path.nul'
  | 'path.unc'
  | 'path.absolute'
  | 'path.traversal'
  | 'path.invalid'
  | 'path.symlink'
  | 'path.junction'
  | 'path.unstable';

/** A clear path guard failure. It never contains the full input path or an OS error message. */
export class WorkspacePathError extends Error {
  readonly code: WorkspacePathErrorCode;

  constructor(code: WorkspacePathErrorCode, message: string) {
    super(message);
    this.name = 'WorkspacePathError';
    this.code = code;
  }
}

export interface PathGuardStat {
  readonly isSymbolicLink: () => boolean;
  readonly isDirectory: () => boolean;
}

/** Injectable file system calls. Production uses the real Node functions below. */
export interface PathGuardFs {
  readonly lstatSync: (path: string) => PathGuardStat;
  readonly realpathSync: (path: string) => string;
  readonly statSync: (path: string) => PathGuardStat;
}

export interface PathGuardOptions {
  /** Injectable only for tests; defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Injectable only for tests; defaults to the real file system. */
  readonly fs?: PathGuardFs;
}

export interface ResolvedWorkspacePath {
  /** Canonical workspace root. */
  readonly root: string;
  /** Canonical absolute target path inside the root. */
  readonly absolutePath: string;
  /** Normalised forward-slash path relative to the root. Empty for the root itself. */
  readonly relativePath: string;
}

const defaultFs: PathGuardFs = {
  lstatSync: (path) => lstatSync(path),
  realpathSync: (path) => realpathSync(path),
  statSync: (path) => statSync(path),
};

const WINDOWS_DEVICE_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const DRIVE_PREFIX = /^[A-Za-z]:/;

function pathModuleFor(platform: NodeJS.Platform): typeof nodePath.posix | typeof nodePath.win32 {
  return platform === 'win32' ? nodePath.win32 : nodePath.posix;
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function comparisonKey(platform: NodeJS.Platform, value: string): string {
  return platform === 'win32' || platform === 'darwin' ? value.toLowerCase() : value;
}

function relativeKey(
  platform: NodeJS.Platform,
  paths: typeof nodePath.posix | typeof nodePath.win32,
  from: string,
  to: string,
): string {
  return comparisonKey(platform, paths.relative(from, to));
}

function escapesRoot(
  platform: NodeJS.Platform,
  paths: typeof nodePath.posix | typeof nodePath.win32,
  root: string,
  candidate: string,
): boolean {
  const relative = relativeKey(platform, paths, root, candidate);
  if (relative === '') {
    return false;
  }
  return relative === '..' || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative);
}

/**
 * Validates a workspace root typed by the user. The root must be an absolute, existing
 * directory. The returned path is canonical, so a symlinked system folder such as `/tmp` is
 * resolved once and every later check compares against the same canonical root.
 */
export function resolveWorkspaceRoot(rootPath: string, options: PathGuardOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const fs = options.fs ?? defaultFs;
  const paths = pathModuleFor(platform);

  if (typeof rootPath !== 'string' || rootPath.length === 0) {
    throw new WorkspacePathError('workspace.root_invalid', 'Workspace root must not be empty');
  }
  if (rootPath.includes('\0')) {
    throw new WorkspacePathError('path.nul', 'Path must not contain a NUL character');
  }
  if (rootPath.startsWith('\\\\') || rootPath.startsWith('//')) {
    throw new WorkspacePathError('path.unc', 'UNC paths are not allowed');
  }
  if (!paths.isAbsolute(rootPath)) {
    throw new WorkspacePathError(
      'workspace.root_invalid',
      'Workspace root must be an absolute path',
    );
  }

  let rootStat: PathGuardStat;
  try {
    rootStat = fs.statSync(rootPath);
  } catch (error) {
    if (isNotFound(error)) {
      throw new WorkspacePathError('workspace.root_missing', 'Workspace root does not exist');
    }
    throw new WorkspacePathError('workspace.root_invalid', 'Workspace root could not be read');
  }
  if (!rootStat.isDirectory()) {
    throw new WorkspacePathError('workspace.root_invalid', 'Workspace root must be a directory');
  }

  let canonical: string;
  try {
    canonical = fs.realpathSync(rootPath);
  } catch (error) {
    if (isNotFound(error)) {
      throw new WorkspacePathError('workspace.root_missing', 'Workspace root does not exist');
    }
    throw new WorkspacePathError('workspace.root_invalid', 'Workspace root could not be resolved');
  }
  if (canonical.length === 0 || canonical.includes('\0')) {
    throw new WorkspacePathError('workspace.root_invalid', 'Workspace root could not be resolved');
  }
  return paths.normalize(canonical);
}

/**
 * Resolves one user or tool supplied relative path inside a workspace root.
 *
 * The guard rejects absolute paths, drive prefixes, UNC paths, NUL bytes, `..` segments,
 * backslashes, colons, Windows device names, symbolic links and Windows junctions. It never
 * follows a link: every existing segment is checked with `lstat`, then the deepest existing
 * ancestor and the target itself are checked with `realpath` against the canonical root.
 * When a check cannot prove that the target is stable inside the root (`realpath` escaping,
 * aliasing or changing between two reads), it fails with `path.unstable` instead of guessing.
 */
export function resolveWorkspacePath(
  root: string,
  relativePath: string,
  options: PathGuardOptions = {},
): ResolvedWorkspacePath {
  const platform = options.platform ?? process.platform;
  const fs = options.fs ?? defaultFs;
  const paths = pathModuleFor(platform);
  const canonicalRoot = resolveWorkspaceRoot(root, options);

  if (typeof relativePath !== 'string') {
    throw new WorkspacePathError('path.invalid', 'Path must be a string');
  }
  if (relativePath.includes('\0')) {
    throw new WorkspacePathError('path.nul', 'Path must not contain a NUL character');
  }
  if (relativePath.startsWith('\\\\') || relativePath.startsWith('//')) {
    throw new WorkspacePathError('path.unc', 'UNC paths are not allowed');
  }
  if (
    DRIVE_PREFIX.test(relativePath) ||
    relativePath.startsWith('/') ||
    relativePath.startsWith('\\')
  ) {
    throw new WorkspacePathError('path.absolute', 'Absolute paths are not allowed');
  }
  if (relativePath.includes('\\')) {
    throw new WorkspacePathError('path.invalid', 'Path must use forward slashes only');
  }
  if (relativePath.includes(':')) {
    throw new WorkspacePathError('path.invalid', 'Path must not contain a colon');
  }

  const segments: string[] = [];
  if (relativePath.length > 0) {
    for (const segment of relativePath.split('/')) {
      if (segment.length === 0) {
        throw new WorkspacePathError('path.invalid', 'Path must not contain an empty segment');
      }
      if (segment === '.') {
        continue;
      }
      if (segment === '..') {
        throw new WorkspacePathError('path.traversal', 'Path traversal with .. is not allowed');
      }
      if (platform === 'win32') {
        if (WINDOWS_DEVICE_NAMES.test(segment) || /[. ]$/.test(segment)) {
          throw new WorkspacePathError('path.invalid', 'Path contains a reserved Windows name');
        }
      }
      segments.push(segment);
    }
  }

  if (segments.length === 0) {
    return { root: canonicalRoot, absolutePath: canonicalRoot, relativePath: '' };
  }

  let current = canonicalRoot;
  let deepestExisting = canonicalRoot;
  let existingSegments = 0;
  let targetExists = false;

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] as string;
    current = paths.join(current, segment);
    let stat: PathGuardStat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (isNotFound(error)) {
        break;
      }
      throw new WorkspacePathError('path.invalid', 'Path could not be inspected');
    }
    if (stat.isSymbolicLink()) {
      if (platform === 'win32') {
        throw new WorkspacePathError(
          'path.junction',
          'Symbolic links and junctions are not allowed in a workspace',
        );
      }
      throw new WorkspacePathError('path.symlink', 'Symbolic links are not allowed in a workspace');
    }
    deepestExisting = current;
    existingSegments = index + 1;
    if (index === segments.length - 1) {
      targetExists = true;
    }
  }

  const candidate = paths.join(canonicalRoot, ...segments);
  if (escapesRoot(platform, paths, canonicalRoot, candidate)) {
    throw new WorkspacePathError('path.traversal', 'Path escapes the workspace root');
  }

  // Check the deepest existing ancestor and the target with realpath. No link can hide here
  // because every existing segment above was already checked with lstat.
  let ancestorReal: string;
  try {
    ancestorReal = fs.realpathSync(deepestExisting);
  } catch {
    throw new WorkspacePathError('path.unstable', 'Path could not be resolved safely');
  }
  if (escapesRoot(platform, paths, canonicalRoot, ancestorReal)) {
    throw new WorkspacePathError('path.traversal', 'Path escapes the workspace root');
  }
  if (comparisonKey(platform, ancestorReal) !== comparisonKey(platform, deepestExisting)) {
    throw new WorkspacePathError('path.unstable', 'Path does not resolve to a stable location');
  }
  if (
    existingSegments === 0 &&
    comparisonKey(platform, deepestExisting) !== comparisonKey(platform, canonicalRoot)
  ) {
    throw new WorkspacePathError('path.unstable', 'Path does not resolve to a stable location');
  }

  if (targetExists) {
    let first: string;
    let second: string;
    try {
      first = fs.realpathSync(candidate);
      second = fs.realpathSync(candidate);
    } catch {
      throw new WorkspacePathError('path.unstable', 'Path could not be resolved safely');
    }
    if (escapesRoot(platform, paths, canonicalRoot, first)) {
      throw new WorkspacePathError('path.traversal', 'Path escapes the workspace root');
    }
    if (comparisonKey(platform, first) !== comparisonKey(platform, candidate)) {
      throw new WorkspacePathError('path.unstable', 'Path does not resolve to the same location');
    }
    if (first !== second) {
      throw new WorkspacePathError('path.unstable', 'Path changed while it was being checked');
    }
  }

  return { root: canonicalRoot, absolutePath: candidate, relativePath: segments.join('/') };
}
