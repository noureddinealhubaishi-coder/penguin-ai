# 0017 — Workspace folder boundary and path guard

**Status:** accepted (S5.1)

## Decision

A workspace is one local folder that the owner registers by typing its absolute path by hand.
S5.1 stores the workspace root and checks paths only. It adds no file tool and no command
runner. Every later phase that touches a file inside a workspace must resolve the target
through one function: `resolveWorkspacePath` in
`apps/server/src/workspaces/path-guard.ts`.

The path guard has two entry points:

- `resolveWorkspaceRoot(rootPath, options?)` validates a root typed by the user and returns its
  canonical path. It rejects an empty value, a NUL byte (`path.nul`), a UNC path (`path.unc`), a
  relative path (`workspace.root_invalid`), a missing folder (`workspace.root_missing`) and a
  non-directory (`workspace.root_invalid`). A root reached through a system symbolic link such
  as `/tmp` is resolved once with `realpath`; the canonical path is what is stored.
- `resolveWorkspacePath(root, relativePath, options?)` resolves one relative path inside the
  canonical root and returns `{ root, absolutePath, relativePath }`. The root itself is allowed
  with an empty string or `.`.

### Rejected inputs

| Input                                                         | Code               |
| ------------------------------------------------------------- | ------------------ |
| NUL byte                                                      | `path.nul`         |
| UNC path (`\\server\share`, `//server/share`)                 | `path.unc`         |
| Absolute path, drive path (`C:\x`, `C:/x`, `C:relative`)      | `path.absolute`    |
| `..` segment, or a result outside the root                    | `path.traversal`   |
| Empty segment, backslash, colon (drive and ADS), device name  | `path.invalid`     |
| Symbolic link on Linux and macOS                              | `path.symlink`     |
| Symbolic link or NTFS junction on Windows                     | `path.junction`    |
| `realpath` escapes, aliases or changes between two checks     | `path.unstable`    |

Relative paths must use forward slashes only. On Windows the guard also rejects reserved device
names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, with or without an extension)
and segments ending in a dot or a space.

### Symbolic link and junction protection

The guard never follows a link:

1. It walks each segment of the relative path under the canonical root and calls `lstatSync`.
   An existing segment that is a symbolic link is rejected before it is opened. On Windows,
   NTFS junctions and symbolic links both report `isSymbolicLink()`; both fail with
   `path.junction`.
2. It computes `path.relative(root, candidate)` with the platform path rules and rejects a
   result that is `..`, starts with `../`, or is absolute.
3. It resolves the deepest existing ancestor and the target itself with `realpathSync` and
   checks that both stay inside the canonical root. When the target exists, `realpathSync` runs
   twice: different results fail with `path.unstable`. When `realpath` returns a different path
   than the checked candidate (case-insensitive compare on Windows and macOS), the guard fails
   with `path.unstable` instead of guessing.
4. Any check that cannot prove the target is inside the root and stable fails closed.

The guard uses the platform path module (`path.win32` or `path.posix`) and accepts an
injectable file system and platform for tests only. Production uses `process.platform` and the
real Node file system functions.

## Why

- One central guard is small enough to test against every input class and keeps later file
  tools from inventing their own path checks.
- Rejecting all symbolic links and junctions is simpler to prove than allowing links whose
  target is currently inside the folder. A link target can change after the check.
- Treating an unprovable state as an error (`path.unstable`) is safer than returning a path
  that only looked correct once.
- Canonicalising the root once makes every later comparison use the same string, including on
  systems where `/tmp` is a link.

## Alternatives rejected

- **Normalise with `path.resolve` only:** does not detect links or a changed `realpath`.
  Rejected.
- **Allow symlinks whose current target is inside the root:** a link can change later and the
  check is no longer true. Rejected.
- **Block links only at the final path segment:** a linked parent folder can redirect the
  target. Rejected; every existing segment is checked.
- **Resolve workspace paths in the UI:** the UI is not trusted and the host must enforce the
  boundary itself. Rejected.

## Consequences

- A workspace right click or folder picker dialog is deferred. S5.1 accepts a typed absolute
  path only.
- A file inside a linked folder cannot be used in a workspace. The user can register the real
  folder instead.
- S5.1 exposes no route that passes a relative path to the guard yet. The guard is tested
  directly and the workspace routes use `resolveWorkspaceRoot`.
- Tests cover forbidden paths, real symbolic links, an injected Windows junction and an
  injected NTFS junction test that runs on Windows CI.
