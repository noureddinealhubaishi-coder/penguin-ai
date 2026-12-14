# 0012 — SQLite through the built-in `node:sqlite` module

**Status:** accepted (S2)

## Decision

S2 stores sessions, messages and settings in a local SQLite file. The storage driver is the
built-in `node:sqlite` module (`DatabaseSync`). No npm package is added for it.

The file lives in the application data directory, never in the repository:

| Platform | Default path                                                             |
| -------- | ------------------------------------------------------------------------ |
| Windows  | `%APPDATA%\ai.penguin.desktop\penguin.db`                                |
| macOS    | `~/Library/Application Support/ai.penguin.desktop/penguin.db`            |
| Linux    | `$XDG_DATA_HOME/ai.penguin.desktop/penguin.db` (or `~/.local/share/...`) |

`PENGUIN_DATA_DIR` overrides the folder. The host resolves the path, opens the file, applies the
migrations and closes it on shutdown. The engine layer (`packages/core`) declares the
`SessionStore` port; the host layer (`apps/server`) implements it. That keeps `packages/core` free
of Node code.

The engine minimum is raised to Node 22.13.0, because `node:sqlite` needs no flag from that
version. `engines.node` in the root `package.json` and the README now say `>=22.13.0 <23`.

## Why `node:sqlite` and not a package

Checked on 2026-12-14:

1. **It works on the target runtime.** The repository targets Node 22. A downloaded Node 22.24.0
   binary opened a file database, created a table, inserted a row, closed the database, reopened it
   and read the row back. The full test suite (53 tests, including the migration and restart tests)
   also passes under Node 22.24.0. Node 24.22.1, the version on the build machine, runs the same
   tests.
2. **There is nothing to ship.** The module is part of the Node runtime, so the Windows installer
   carries no native addon and no per-platform binary. There is no ABI to match, no `node-gyp`
   step, no install script and no change to `allowBuilds` in `pnpm-workspace.yaml`. This is the
   strongest option for packaging the host inside the Tauri app.
3. **No new licence obligation.** The dependency list does not grow.

Prebuilt binaries were checked for the alternatives, as the brief asks:

- `better-sqlite3@13.2.0` (MIT) does ship N-API prebuilds inside the npm tarball for `win32-x64`,
  `win32-arm64`, `linux-x64`, `linux-arm64`, `linuxmusl-*` and `darwin-*`. Its latest GitHub
  release has no assets, so the prebuilds come from the package itself. It would work, but it adds
  a native binary to the Windows installer and a per-platform file to audit.
- `sql.js` (wasm) keeps the database in memory and needs an explicit export to a file, which is
  weaker for durability.
- `sqlite3` is marked deprecated and unmaintained by its own README.

`node:sqlite` wins on the packaging rule: it removes the platform matrix instead of managing it.

## Trade-offs accepted

- **The module is not stable yet.** Node 22 labels it Stability 1.1 (active development) and prints
  one `ExperimentalWarning` on first use; the warning is informational. Node 24.15 and later label
  it a release candidate. The repository pins the Node major, so an upgrade is a deliberate step.
- **The API changed once and will slightly change again.** Node 26.11 renamed `DatabaseSync` to
  `Database`. The code uses `DatabaseSync` and targets Node 22, so the rename is a planned change
  in the phase that moves to a newer Node.
- **Synchronous calls.** Every query blocks the event loop. Session and message writes are small
  and local; a later phase that imports large transcripts must batch them.

## Alternatives rejected

- **`better-sqlite3`:** good library with a transaction helper, but it adds a native binary to the
  Windows installer and an install path to verify per platform. Rejected for now. The store is
  behind the `SessionStore` port, so changing the driver later does not touch the routes.
- **No database, JSON files:** no ordering, no transactions and no migrations. Rejected.
- **A hosted database:** violates local-first and needs a key. Rejected.

## Consequences

- `packages/core/src/storage.ts` holds the port. `apps/server/src/storage/` holds the adapter, the
  numbered migrations, the path rules and the routes.
- Migrations are numbered from 1 and recorded in `schema_migrations`. A migration is never edited
  after it ships; add the next number instead. `applyMigrations` is idempotent and is called on
  every start.
- Tests cover the migration order, a second run that changes nothing, a failed migration that
  rolls back, and a write, close, reopen and read of the same values.
