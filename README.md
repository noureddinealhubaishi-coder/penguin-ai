# PENGUIN AI

PENGUIN AI is a local-first AI agent and software development platform. It runs on your
computer. No paid service is required to build or test it.

This repository is the **provider layer stage (S3)**. It contains the desktop shell, a browser
build of the same UI, a local engine host, engine contracts, the agent loop, the local SQLite
store for sessions, messages and settings, a provider registry with an OpenAI chat completions
adapter, and an OS keychain store for provider API keys. The UI is still not wired to the
engine, and there are no tool implementations yet. No S3 test calls OpenAI or any paid service;
provider tests use a fake transport and dummy keys.

## Status

| Area                               | State                                                                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop shell (Tauri 2 + React 19) | Code present. Windows installer builds in CI. Linux build needs system libraries, see below.                                                            |
| Browser shell (Vite)               | Builds and serves.                                                                                                                                      |
| Local engine host (Fastify)        | `GET /health`, the session, message and settings routes, and the provider key routes.                                                                   |
| Core contracts                     | Types, twelve event types, event guard, session model, tool registry, `Provider`, `Tool`, `SessionStore` and `SecretStore` ports.                       |
| Agent loop                         | Implemented in `packages/core`: emits the events, drives provider and tools, keeps assistant `toolCalls` before tool results, handles abort and errors. |
| Provider layer                     | `packages/providers`: registry, unified `ProviderError` codes, key redaction, OpenAI adapter over an injectable HTTP transport. No default model.       |
| Provider keys                      | Saved only in the OS keychain (`@napi-rs/keyring@2.1.3`). Linux is pinned to Secret Service; there is no file fallback.                                 |
| Storage                            | SQLite file in the application data directory, numbered migrations, restart-safe. Settings hold `provider.id` and `provider.model`.                     |
| Tools                              | Interface only. No implementation.                                                                                                                      |
| UI to engine wiring                | Not implemented. The UI does not call the engine.                                                                                                       |
| CI workflow                        | Runs on every push and pull request: check, Playwright e2e, Windows installer with a Credential Manager smoke test.                                     |

The repository uses the SHA-256 object format. Standard actions/checkout cannot read it, so each
job checks out with plain `git init --object-format=sha256` instead.

## Prerequisites

- **Node.js 22.13.0 or newer in the 22.x line** (tested with 22.24.0). The store uses the built-in
  `node:sqlite` module, which needs no flag from 22.13.0. Node 24 is not the target for this stage.
- **pnpm 12.x** through Corepack: `corepack enable`.
- **Windows desktop builds:** Windows 10/11, WebView2 (included in current Windows), Microsoft
  C++ Build Tools with the C++ workload, and the Rust MSVC toolchain. The Node host with the
  keychain binding also needs the Visual C++ 2015-2022 runtime (`VCRUNTIME140.dll` and UCRT).
  Exact steps are in [Desktop build](docs/build-desktop.md).
- **Linux desktop builds:** Rust stable plus the GTK, WebKitGTK 4.1 and librsvg development
  packages. The exact `apt-get` command is in [Desktop build](docs/build-desktop.md).
- **Linux provider keys:** a running D-Bus session and a Secret Service provider such as
  gnome-keyring. Without them key operations fail clearly; no file or kernel-keyring fallback is
  used.
- No API key is needed to build or test. `.env.example` has empty values only. Never put an API
  key in `.env` or any file.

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
Provider keys are not stored there. They are stored in the OS keychain through
`GET/PUT/DELETE /providers` routes. Setting `provider.id` and `provider.model` through the
existing settings route selects the active provider; S3 registers `openai` only.

## Check and build

```bash
pnpm check:tauri-config  # validate the Tauri config against its vendored schema
pnpm typecheck      # tsc, all packages plus tests
pnpm lint           # ESLint flat config
pnpm test           # Vitest unit and integration tests
pnpm build          # production build: web, desktop frontend, providers and engine host
pnpm test:e2e       # Playwright against the browser shell (needs browser binaries)
pnpm desktop:build  # Tauri installer; needs system libraries and Rust
pnpm format:check   # Prettier
pnpm doctor         # Node and pnpm versions
```

## Platform notes

- **Windows** is the first desktop target. The Tauri window is configured in
  `apps/desktop/src-tauri/tauri.conf.json` with the identifier `ai.penguin.desktop`. The Windows
  CI job checks the lockfile platform package, the Visual C++ runtime DLLs, and then loads the
  real keyring binding to set, read and delete a dummy value in Windows Credential Manager.
- **Linux:** `pnpm tauri build` fails in a container without `glib-2.0` and `webkit2gtk-4.1`.
  Install the distribution packages listed above before you build the desktop app. Provider
  keys need a working Secret Service; the adapter pins `{ linux: { store: 'secret-service' } }`
  on every entry.
- **macOS** is untested. Tauri supports it, but no macOS job exists. The keychain adapter uses
  the macOS Keychain through the same package.
- Browser shell, engine host and tests do not need system GUI libraries.

## Repository layout

```
apps/desktop   Tauri 2 window and its Vite frontend
apps/web       browser build of the shared shell
apps/server    Fastify local engine host, routes, SQLite store and OS keychain adapter
packages/core  engine contracts, secret port, provider/tool interfaces, and the agent loop
packages/providers  provider registry, unified errors and the OpenAI adapter
packages/ui    design tokens, primitives and the shared AppShell
config         ESLint flat config
docs           architecture, development, dependency licences, licence texts and ADRs
tests          unit, integration and e2e tests
scripts        environment check and icon generator
.github        CI workflow
```

Reserved packages (`tools`, `sandbox`, `preview`, `github`) do not exist. The store lives inside
`packages/core` (port) and `apps/server` (adapter), so there is no `packages/store`. See
`docs/decisions/0005-no-reserved-packages.md`.

## Documentation

- [Architecture](docs/architecture.md)
- [Development](docs/development.md)
- [Testing](docs/testing.md)
- [Desktop build](docs/build-desktop.md)
- [Dependencies and licences](docs/dependencies.md)
- [`@napi-rs/keyring` licence review](docs/licenses/napi-rs-keyring.md)
- [Decisions](docs/decisions/)
