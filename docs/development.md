# Development

## First run

```bash
corepack enable
pnpm install
pnpm doctor
pnpm typecheck && pnpm lint && pnpm test && pnpm build
```

Node.js 22.x is required. `pnpm doctor` fails on another major version.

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
  uses NodeNext, so its relative imports end in `.js`.
- Packages that only ship source expose `./src/index.ts` in `exports`. Apps bundle them with Vite.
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

`.env.example` lists the variable names. All are optional in S1:

- `PENGUIN_ENGINE_HOST` default `127.0.0.1`
- `PENGUIN_ENGINE_PORT` default `8787`
- `VITE_ENGINE_URL` reserved, not read by the S1 UI

## Desktop notes

The Tauri frontend is a normal Vite app. `pnpm --filter @penguin/desktop build` builds the web
assets only. `pnpm desktop:build` additionally compiles Rust. Linux package names, the Windows
prerequisites and the installer output paths are in [Desktop build](build-desktop.md).
