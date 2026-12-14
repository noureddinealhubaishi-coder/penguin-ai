# PENGUIN AI

PENGUIN AI is a local-first AI agent and software development platform. It runs on your
computer. No paid service is required.

This repository is the **core intelligence stage (S2)**. It contains a working desktop shell, a
browser build of the same UI, a local engine host, engine contracts, the agent loop, the provider
and tool interfaces, and a local SQLite store for sessions, messages and settings. There is no
provider implementation and no tool implementation yet, so nothing in the UI or the host calls a
model or the network. Nothing in the UI pretends to be one of those features.

## Status

| Area                               | State                                                                                                                        |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Desktop shell (Tauri 2 + React 19) | Code present. Windows installer builds in CI. Linux build needs system libraries, see below.                                 |
| Browser shell (Vite)               | Builds and serves.                                                                                                           |
| Local engine host (Fastify)        | `GET /health` and the session, message and settings routes.                                                                  |
| Core contracts                     | Types, twelve event types, event guard, session model, tool registry, `Provider` and `Tool` interfaces, `SessionStore` port. |
| Agent loop                         | Implemented in `packages/core`: emits the events, drives provider and tools, handles abort, errors and the turn limit.       |
| Storage                            | SQLite file in the application data directory, numbered migrations, restart-safe.                                            |
| Providers, tools                   | Interfaces only. No implementation and no network call.                                                                      |
| UI to engine wiring                | Not implemented. The UI does not call the engine.                                                                            |
| CI workflow                        | Runs on every push and pull request. All three jobs pass: check, Playwright e2e, Windows installer.                          |

The repository uses the SHA-256 object format. Standard actions/checkout cannot read it, so each
job checks out with plain `git init --object-format=sha256` instead.

## Prerequisites

- **Node.js 22.13.0 or newer in the 22.x line** (tested with 22.24.0). The store uses the built-in
  `node:sqlite` module, which needs no flag from 22.13.0. Node 24 is not the target for this stage.
- **pnpm 12.x** through Corepack: `corepack enable`.
- **Windows desktop builds:** Windows 10/11, WebView2 (included in current Windows), Microsoft
  C++ Build Tools with the C++ workload, and the Rust MSVC toolchain. Exact steps are in
  [Desktop build](docs/build-desktop.md).
- **Linux desktop builds:** Rust stable plus the GTK, WebKitGTK 4.1 and librsvg development
  packages. The exact `apt-get` command is in [Desktop build](docs/build-desktop.md).
- No API key is needed. `.env.example` has empty values only.

## Install

```bash
corepack enable
pnpm install
```

## Develop

```bash
pnpm dev            # browser shell, desktop frontend and engine host
pnpm dev:web        # browser shell only, http://127.0.0.1:5173
pnpm dev:server     # engine host only, http://127.0.0.1:8787
pnpm dev:desktop    # Tauri window, needs the system libraries above
```

The engine host creates its database in the application data directory on first start. Set
`PENGUIN_DATA_DIR` to use another folder; the file is never written inside the repository.

## Check and build

```bash
pnpm check:tauri-config  # validate the Tauri config against its vendored schema
pnpm typecheck      # tsc, all packages plus tests
pnpm lint           # ESLint flat config
pnpm test           # Vitest unit and integration tests
pnpm build          # production build: web, desktop frontend, engine host
pnpm test:e2e       # Playwright against the browser shell (needs browser binaries)
pnpm desktop:build  # Tauri installer; needs system libraries and Rust
pnpm format:check   # Prettier
pnpm doctor         # Node and pnpm versions
```

## Platform notes

- **Windows** is the first desktop target. The Tauri window is configured in
  `apps/desktop/src-tauri/tauri.conf.json` with the identifier `ai.penguin.desktop`.
- **Linux:** `pnpm tauri build` fails in a container without `glib-2.0` and `webkit2gtk-4.1`.
  Install the distribution packages listed above before you build the desktop app.
- **macOS** is untested. Tauri supports it, but no macOS job exists.
- Browser shell, engine host and tests do not need system GUI libraries.

## Repository layout

```
apps/desktop   Tauri 2 window and its Vite frontend
apps/web       browser build of the shared shell
apps/server    Fastify local engine host, routes and the SQLite store
packages/core  engine contracts, provider and tool interfaces, and the agent loop
packages/ui    design tokens, primitives and the shared AppShell
config         ESLint flat config
docs           architecture, development, dependency licences and ADRs
tests          unit, integration and e2e tests
scripts        environment check and icon generator
.github        CI workflow
```

Reserved packages (`providers`, `tools`, `sandbox`, `preview`, `github`) do not exist. The store
lives inside `packages/core` (port) and `apps/server` (adapter), so there is no `packages/store`.
See `docs/decisions/0005-no-reserved-packages.md`.

## Documentation

- [Architecture](docs/architecture.md)
- [Development](docs/development.md)
- [Testing](docs/testing.md)
- [Desktop build](docs/build-desktop.md)
- [Dependencies and licences](docs/dependencies.md)
- [Decisions](docs/decisions/)
