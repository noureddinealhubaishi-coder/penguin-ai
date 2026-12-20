import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  WorkspacePathError,
  resolveWorkspacePath,
  resolveWorkspaceRoot,
  type PathGuardFs,
  type PathGuardStat,
} from '../../apps/server/src/workspaces/path-guard';

let base: string;
let root: string;
let outside: string;

function expectPathError(fn: () => unknown, code: string): void {
  try {
    fn();
    throw new Error(`expected WorkspacePathError ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(WorkspacePathError);
    expect((error as WorkspacePathError).code).toBe(code);
  }
}

function dirStat(): PathGuardStat {
  return { isSymbolicLink: () => false, isDirectory: () => true };
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'penguin-path-guard-'));
  root = join(base, 'workspace');
  outside = join(base, 'outside');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(root, 'src', 'a.txt'), 'inside');
  writeFileSync(join(outside, 'secret.txt'), 'outside secret');
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('resolveWorkspaceRoot', () => {
  it('accepts an absolute existing directory and returns its canonical path', () => {
    expect(resolveWorkspaceRoot(root)).toBe(realpathSync(root));
    expect(resolveWorkspaceRoot(`${root}/`)).toBe(realpathSync(root));
  });

  it('rejects relative, missing, file, UNC and NUL roots', () => {
    expectPathError(() => resolveWorkspaceRoot('relative/folder'), 'workspace.root_invalid');
    expectPathError(() => resolveWorkspaceRoot(''), 'workspace.root_invalid');
    expectPathError(() => resolveWorkspaceRoot(join(base, 'missing')), 'workspace.root_missing');
    expectPathError(
      () => resolveWorkspaceRoot(join(root, 'src', 'a.txt')),
      'workspace.root_invalid',
    );
    expectPathError(() => resolveWorkspaceRoot('//server/share'), 'path.unc');
    expectPathError(() => resolveWorkspaceRoot('\\\\server\\share'), 'path.unc');
    expectPathError(() => resolveWorkspaceRoot(`${root}\0x`), 'path.nul');
  });
});

describe('resolveWorkspacePath: allowed paths', () => {
  it('resolves the root, dot, existing files and new files inside the workspace', () => {
    const canonicalRoot = realpathSync(root);
    expect(resolveWorkspacePath(root, '')).toEqual({
      root: canonicalRoot,
      absolutePath: canonicalRoot,
      relativePath: '',
    });
    expect(resolveWorkspacePath(root, '.')).toEqual({
      root: canonicalRoot,
      absolutePath: canonicalRoot,
      relativePath: '',
    });
    expect(resolveWorkspacePath(root, 'src/a.txt')).toEqual({
      root: canonicalRoot,
      absolutePath: join(canonicalRoot, 'src', 'a.txt'),
      relativePath: 'src/a.txt',
    });
    expect(resolveWorkspacePath(root, 'src/./a.txt').relativePath).toBe('src/a.txt');
    expect(resolveWorkspacePath(root, 'src/new-file.txt')).toEqual({
      root: canonicalRoot,
      absolutePath: join(canonicalRoot, 'src', 'new-file.txt'),
      relativePath: 'src/new-file.txt',
    });
  });
});

describe('resolveWorkspacePath: forbidden inputs', () => {
  it('rejects absolute paths, drive paths, UNC paths and NUL bytes', () => {
    expectPathError(() => resolveWorkspacePath(root, '/etc/passwd'), 'path.absolute');
    expectPathError(() => resolveWorkspacePath(root, 'C:\\Windows\\win.ini'), 'path.absolute');
    expectPathError(() => resolveWorkspacePath(root, 'C:/Windows/win.ini'), 'path.absolute');
    expectPathError(() => resolveWorkspacePath(root, 'C:relative'), 'path.absolute');
    expectPathError(() => resolveWorkspacePath(root, '\\\\server\\share\\file'), 'path.unc');
    expectPathError(() => resolveWorkspacePath(root, '//server/share/file'), 'path.unc');
    expectPathError(() => resolveWorkspacePath(root, 'src/a\0.txt'), 'path.nul');
  });

  it('rejects traversal with .. and escaping mixed separators', () => {
    expectPathError(() => resolveWorkspacePath(root, '..'), 'path.traversal');
    expectPathError(
      () => resolveWorkspacePath(root, 'src/../../outside/secret.txt'),
      'path.traversal',
    );
    expectPathError(() => resolveWorkspacePath(root, '../outside/secret.txt'), 'path.traversal');
    expectPathError(() => resolveWorkspacePath(root, 'src/..'), 'path.traversal');
    expectPathError(() => resolveWorkspacePath(root, 'src//a.txt'), 'path.invalid');
    expectPathError(() => resolveWorkspacePath(root, 'src\\a.txt'), 'path.invalid');
    expectPathError(() => resolveWorkspacePath(root, 'src/a.txt:stream'), 'path.invalid');
  });
});

// On Windows, Node reports both symlinks and NTFS junctions as symbolic links, so the guard
// rejects every link with `path.junction`. On POSIX it rejects links with `path.symlink`.
const linkErrorCode = process.platform === 'win32' ? 'path.junction' : 'path.symlink';

describe('resolveWorkspacePath: symbolic links', () => {
  it('rejects a file symlink that points outside the workspace', () => {
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
    expectPathError(() => resolveWorkspacePath(root, 'link.txt'), linkErrorCode);
    expectPathError(() => resolveWorkspacePath(root, 'link.txt/child'), linkErrorCode);
  });

  it('rejects a directory symlink that points outside or inside the workspace', () => {
    symlinkSync(outside, join(root, 'outside-link'));
    symlinkSync(join(root, 'src'), join(root, 'inside-link'));
    expectPathError(() => resolveWorkspacePath(root, 'outside-link/secret.txt'), linkErrorCode);
    expectPathError(() => resolveWorkspacePath(root, 'outside-link'), linkErrorCode);
    expectPathError(() => resolveWorkspacePath(root, 'inside-link/a.txt'), linkErrorCode);
  });

  it('rejects a nested symlink even when the final target does not exist', () => {
    symlinkSync(outside, join(root, 'src', 'nested-link'));
    expectPathError(
      () => resolveWorkspacePath(root, 'src/nested-link/new-file.txt'),
      linkErrorCode,
    );
  });
});

describe('resolveWorkspacePath: Windows junction and device rules', () => {
  const fakeFs = (): {
    fs: PathGuardFs;
    setLink: (path: string) => void;
    setReal: (path: string, value: string) => void;
  } => {
    const links = new Set<string>();
    const realOverrides = new Map<string, string>();
    const fs: PathGuardFs = {
      statSync: () => dirStat(),
      realpathSync: (path) => realOverrides.get(path) ?? path,
      lstatSync: (path) => {
        if (links.has(path)) {
          return { isSymbolicLink: () => true, isDirectory: () => false };
        }
        if (path.toLowerCase().endsWith('\\ws') || path.toLowerCase().endsWith('\\ws\\src')) {
          return dirStat();
        }
        const error = new Error('missing') as Error & { code?: string };
        error.code = 'ENOENT';
        throw error;
      },
    };
    return {
      fs,
      setLink: (path) => links.add(path),
      setReal: (path, value) => realOverrides.set(path, value),
    };
  };

  it('classifies symlinks and junctions on Windows as path.junction', () => {
    const { fs, setLink } = fakeFs();
    setLink('C:\\ws\\link');
    expectPathError(
      () => resolveWorkspacePath('C:\\ws', 'link/file.txt', { platform: 'win32', fs }),
      'path.junction',
    );
  });

  it('rejects Windows device names, trailing dots and backslashes', () => {
    const { fs } = fakeFs();
    for (const relative of ['con', 'CON.txt', 'nul', 'com1', 'lpt9.log', 'src./file', 'src ']) {
      expectPathError(
        () => resolveWorkspacePath('C:\\ws', relative, { platform: 'win32', fs }),
        'path.invalid',
      );
    }
    expectPathError(
      () => resolveWorkspacePath('C:\\ws', 'src\\file.txt', { platform: 'win32', fs }),
      'path.invalid',
    );
  });

  it('rejects a junction pointing outside on Windows as path.junction', () => {
    const { fs, setLink } = fakeFs();
    setLink('C:\\ws\\junction');
    expectPathError(
      () => resolveWorkspacePath('C:\\ws', 'junction', { platform: 'win32', fs }),
      'path.junction',
    );
  });

  it.runIf(process.platform === 'win32')('rejects a real NTFS junction on Windows', () => {
    const junction = join(root, 'junction');
    symlinkSync(outside, junction, 'junction');
    expectPathError(() => resolveWorkspacePath(root, 'junction'), 'path.junction');
    expectPathError(() => resolveWorkspacePath(root, 'junction/secret.txt'), 'path.junction');
  });
});

describe('resolveWorkspacePath: unstable paths', () => {
  it('rejects when realpath returns an escaped location', () => {
    const real = realpathSync(root);
    const target = join(real, 'src', 'a.txt');
    const fs: PathGuardFs = {
      statSync: () => dirStat(),
      lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
      realpathSync: (path) => {
        if (path === target) {
          return join(realpathSync(outside), 'secret.txt');
        }
        return realpathSync(path);
      },
    };
    expectPathError(() => resolveWorkspacePath(root, 'src/a.txt', { fs }), 'path.traversal');
  });

  it('rejects when realpath changes between two checks', () => {
    let reads = 0;
    const fs: PathGuardFs = {
      statSync: () => dirStat(),
      lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
      realpathSync: (path) => {
        const resolved = realpathSync(path);
        if (path.endsWith('a.txt')) {
          reads += 1;
          return reads === 1 ? resolved : `${resolved}.moved`;
        }
        return resolved;
      },
    };
    expectPathError(() => resolveWorkspacePath(root, 'src/a.txt', { fs }), 'path.unstable');
  });

  it('rejects when an existing ancestor resolves to a different location', () => {
    const real = realpathSync(root);
    const fs: PathGuardFs = {
      statSync: () => dirStat(),
      lstatSync: (path) => {
        if (path.endsWith('a.txt')) {
          const error = new Error('missing') as Error & { code?: string };
          error.code = 'ENOENT';
          throw error;
        }
        return { isSymbolicLink: () => false, isDirectory: () => true };
      },
      realpathSync: (path) => {
        if (path === join(real, 'src')) {
          return realpathSync(outside);
        }
        return realpathSync(path);
      },
    };
    expectPathError(() => resolveWorkspacePath(root, 'src/a.txt', { fs }), 'path.traversal');
  });

  it('rejects when an existing ancestor resolves to a different path inside the root', () => {
    const real = realpathSync(root);
    const fs: PathGuardFs = {
      statSync: () => dirStat(),
      lstatSync: (path) => {
        if (path.endsWith('a.txt')) {
          const error = new Error('missing') as Error & { code?: string };
          error.code = 'ENOENT';
          throw error;
        }
        return { isSymbolicLink: () => false, isDirectory: () => true };
      },
      realpathSync: (path) => {
        if (path === join(real, 'src')) {
          return join(real, 'workspace');
        }
        return realpathSync(path);
      },
    };
    expectPathError(() => resolveWorkspacePath(root, 'src/a.txt', { fs }), 'path.unstable');
  });
});
