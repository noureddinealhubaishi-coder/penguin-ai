# Development

## First run

```bash
corepack enable
pnpm install
pnpm doctor
pnpm typecheck && pnpm lint && pnpm test && pnpm build
```

Node.js 22.13.0 or newer in the 22.x line is required, because the local store uses the built-in
`node:sqlite` module, which needs no flag from that version. `pnpm doctor` fails on another major
version.

## Commands

| Command                             | What it does                                                   |
| ----------------------------------- | -------------------------------------------------------------- |
| `pnpm dev`                          | Runs all package `dev` scripts through Turborepo               |
| `pnpm dev:web`                      | Browser shell on port 5173                                     |
| `pnpm dev:server`                   | Engine host on port 8787                                       |
| `pnpm dev:desktop`                  | Tauri window (uses port 5174 for the frontend)                 |
| `pnpm check:tauri-config`           | Validate the Tauri config against the vendored JSON schema     |
| `pnpm typecheck`                    | `tsc --noEmit` in every package, then the tests config         |
| `pnpm lint`                         | ESLint flat config over the repository                         |
| `pnpm test`                         | Vitest unit and integration tests                              |
| `pnpm test:e2e`                     | Playwright browser test; install browsers first                |
| `pnpm build`                        | Vite builds for web and desktop frontend, `tsc` for the server |
| `pnpm desktop:build`                | Tauri bundle; requires Rust and system GUI libraries           |
| `pnpm format` / `pnpm format:check` | Prettier                                                       |
| `pnpm icons`                        | Regenerates desktop icons from `scripts/make-icons.mjs`        |

## Run one test

```bash
pnpm vitest run tests/unit/core.test.ts
pnpm vitest run tests/integration/server-health.test.ts
pnpm vitest run -t "switches theme"
```

Playwright needs a browser once per machine. The full procedure, including the system libraries,
is in [Testing](testing.md).

```bash
pnpm exec playwright install chromium
pnpm test:e2e
```

## Conventions

- TypeScript strict mode. No `any`. Use `import type` for types.
- Relative imports inside `packages/ui` and `packages/core` use no file extension. The server
  and `packages/providers` use NodeNext, so their relative imports end in `.js`.
- Packages that only ship source expose `./src/index.ts` in `exports`. Apps bundle them with Vite.
  `packages/providers` exposes source types and compiled `dist/index.js` because the server
  imports it at runtime; `pnpm build` builds providers before the server and Vitest aliases the
  package to its source.
- No UI control without behaviour. An empty state is fine; a dead button is not.
- No secret in code or config. Use `.env.example` with empty values.
- Keep the engine free of React and DOM imports.
- One decision per ADR in `docs/decisions/`.

## Add a package

1. Create `packages/<name>/package.json` with `"private": true`, `"type": "module"`, a
   `typecheck` script and `exports` pointing at `./src/index.ts`.
2. Add `tsconfig.json` that extends `../../tsconfig.base.json` and includes `src`.
3. Add the package to the workspace dependency that needs it with `workspace:*`.
4. Add source, a README and, if it is a real layer, an ADR.
5. Run `pnpm install`, then `pnpm typecheck && pnpm lint && pnpm test`.

Do not create a package with only a README to reserve a future phase. Add it when it has real
code.

## Formatting and lint

ESLint configuration lives in `config/eslint.config.js`; the root `eslint.config.js` re-exports
it. `pnpm lint` must report zero errors. Prettier owns formatting only.

## Environment

`.env.example` lists the variable names. All are optional:

- `PENGUIN_ENGINE_HOST` default `127.0.0.1`
- `PENGUIN_ENGINE_PORT` default `8787`
- `PENGUIN_DATA_DIR` overrides the folder of the local database
- `VITE_ENGINE_URL` reserved, not read by the UI

Never put an API key in `.env` or any file. Provider keys live only in the OS keychain.

## Provider keys

The local engine exposes key routes on `127.0.0.1`:

- `GET /providers`: supported providers, `configured: true|false`, and `provider.id` /
  `provider.model`. It never returns a key.
- `PUT /providers/:id/key` with `{ "key": "..." }`: saves the key in the OS keychain.
- `DELETE /providers/:id/key`: deletes the key.

Key entry names are `provider.openai.apiKey` under service `ai.penguin.desktop`. The native
module `@napi-rs/keyring@2.1.3` loads lazily on the first key operation. On Linux the adapter
always passes `{ linux: { store: 'secret-service' } }`; without a working Secret Service the
operation fails clearly and writes no file. Windows needs the Visual C++ runtime; see
[Testing](testing.md) for the Windows credential store smoke test. Only the server package
depends on `@napi-rs/keyring`.

To build a provider, set `provider.id` and `provider.model` through `/settings/:key` and store
the key. The model is required; the adapter has no default paid model. S3 registers `openai`
only. Never log a key or put it in an error, event, setting or test fixture; use dummy values.

## Local database

`pnpm dev:server` opens `penguin.db` in the application data directory and applies the migrations
at every start:

- Windows: `%APPDATA%\ai.penguin.desktop\penguin.db`
- macOS: `~/Library/Application Support/ai.penguin.desktop/penguin.db`
- Linux: `$XDG_DATA_HOME/ai.penguin.desktop/penguin.db`, or `~/.local/share/...`

Set `PENGUIN_DATA_DIR` to use another folder, for example to keep a scratch database. The file is
never written inside the repository. Provider keys are never written to this database or folder.

## Migrations

Migrations live in `apps/server/src/storage/migrations.ts`. They are numbered from 1 and applied in
order, each in its own transaction, and recorded in `schema_migrations`. Running them again applies
nothing.

To change the schema:

1. Add a new entry with the next number. Never edit a migration that has shipped.
2. Add the statements to its `statements` array.
3. Run `pnpm test`. `tests/integration/sqlite-store.test.ts` checks the order, a second run and a
   rollback of a failing migration.

## Desktop notes

The Tauri frontend is a normal Vite app. `pnpm --filter @penguin/desktop build` builds the web
assets only. `pnpm desktop:build` additionally compiles Rust. Linux package names, the Windows
prerequisites and the installer output paths are in [Desktop build](build-desktop.md).
