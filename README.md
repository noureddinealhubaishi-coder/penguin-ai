# PENGUIN AI

PENGUIN AI is a local-first AI agent and software development platform. It runs on your
computer. No paid service is required to build or test it.

This repository is the **approval gate stage (S5.3a)**. It contains the desktop shell, a
browser build of the same UI, a local engine host, engine contracts, the agent loop, the local
SQLite store for sessions, messages and settings, a provider registry with an OpenAI chat
completions adapter, an OS keychain store for provider API keys, an authenticated SSE run
bridge, the conversation, provider settings and workspace screens in Arabic and English, the
read-only workspace tools `fs_list`, `fs_read` and `fs_search` for sessions linked to a
workspace, and an in-memory approval gate for explicit sensitive-file reads. The Node host is
still run manually; it is not embedded in the Tauri installer. Write, edit and delete tools,
text diffs, commands, streaming tokens, Markdown and attachments are deferred to S5.3b or
later stages.

No S5.3a test calls OpenAI or any paid service. Provider tests use a fake transport and dummy keys.

## Status

| Area                               | State                                                                                                                                                                                                                                                                  |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop shell (Tauri 2 + React 19) | Code present. CSP allows only the local host at `http://127.0.0.1:8787`. Windows installer builds in CI.                                                                                                                                                               |
| Browser shell (Vite)               | Builds and serves the same UI.                                                                                                                                                                                                                                         |
| Local engine host (Fastify)        | `GET /health`, session, message, settings, provider key and workspace routes, authenticated run bridge, cancel route and the two approval routes. Binds `127.0.0.1` only.                                                                                              |
| Core contracts                     | Types, event types, event guard, session model, workspace and tool contracts, approval gate contracts, tool registry, `Provider`, `Tool`, `SessionStore`, `WorkspaceStore` and `SecretStore` ports.                                                                    |
| Agent loop                         | Implemented in `packages/core`: emits the events, drives provider and tools, keeps assistant `toolCalls` before tool results, reports the stored transcript through `onTranscript`, pauses tool calls for approval when a resolver is wired, handles abort and errors. |
| Approvals                          | In-memory broker with `pending`, `approved`, `denied`, `expired` (120 s) and `cancelled` states. One atomic decision per request, 409 on reuse, run cancel and disconnect cancel pending requests. No approval table.                                                  |
| Provider layer                     | `packages/providers`: registry, unified `ProviderError` codes, key redaction, OpenAI adapter over an injectable HTTP transport. No default model.                                                                                                                      |
| Provider keys                      | Saved only in the OS keychain (`@napi-rs/keyring@2.1.3`). Linux is pinned to Secret Service; there is no file fallback.                                                                                                                                                |
| Storage                            | SQLite file in the application data directory, numbered migrations 1 to 4 (S5.2 adds tool call columns to `messages`; S5.3a adds no migration), restart-safe. Settings hold `provider.id` and `provider.model`.                                                        |
| UI to engine wiring                | Typed host client over `http://127.0.0.1:8787` with a local auth token. Chat, workspace and provider settings screens work; no provider call starts without Send. Chat shows tool activity events and approval cards with approve and deny buttons.                    |
| Languages and theme                | Arabic RTL default and English LTR, with a switch. Black and white light/dark design tokens.                                                                                                                                                                           |
| Tools                              | Read-only workspace tools `fs_list`, `fs_read` and `fs_search`, offered only to sessions linked to a workspace. `fs_read` asks for one explicit approval per approvable sensitive file. No write, delete or command tool.                                              |
| CI workflow                        | Runs on every push and pull request: check, Playwright e2e, Windows path guard (real NTFS junctions) and Windows installer with a Credential Manager smoke test.                                                                                                       |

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
`GET/PUT/DELETE /providers` routes.

### Local auth token for the UI

Every host data route requires a local token. Set the same value for the host and enter it once
in the UI connection form. The token stays in memory only and is not put in HTML, JavaScript
bundles, browser storage or any host response.

```bash
export PENGUIN_ENGINE_TOKEN="$(node -p "require('node:crypto').randomBytes(32).toString('base64url')")"
pnpm dev:server
# in another terminal: pnpm dev:web (or pnpm dev:desktop)
# paste the same token into the connection form
```

When `PENGUIN_ENGINE_TOKEN` is not set, the host generates a CSPRNG token and fails closed for the
UI because the generated value is not printed or written anywhere. The host always binds
`127.0.0.1`; `PENGUIN_ENGINE_HOST` is not read. CORS allows only the local Vite and Tauri origins.
See [ADR 0015](docs/decisions/0015-run-bridge-protocol.md) and
[ADR 0016](docs/decisions/0016-ui-host-access.md).

### Conversation and provider settings

1. Open **Provider settings**. Choose OpenAI, enter a model name and save the non-secret settings.
2. Enter the API key and press **Save key**. It goes to the OS keychain route only; the input is
   cleared and the key is never shown again. This screen does not test or call the provider.
3. Open **Chat**, choose or create a session, type a message and press **Send**. One send starts
   one provider request through the SSE run bridge. The user message and assistant answer are
   saved in SQLite. **Cancel run** stops the active run; a second run for the same session gets
   409 while the first is active.
4. Switch language and theme from the app bar. Arabic is the default and sets `dir="rtl"`;
   English sets `dir="ltr"`.

There is no automatic retry and no word-by-word streaming. A provider error is shown once with a
clear message and no key or token.

### Workspace read tools

1. Open **Workspace**, type the absolute path of a local project folder and register it. Then
   link a session to that workspace.
2. In **Chat**, send a message in the linked session. The agent can now call `fs_list`,
   `fs_read` and `fs_search` on files inside that workspace. An unlinked session gets no tools
   and keeps the S4 behaviour.
3. Tool calls and results appear in the conversation tool activity section and are stored in
   SQLite, so the next run and a server restart keep the full history.

All reads use the S5.1 path guard. Paths that leave the workspace, links, binary files and files
above 256 KiB are rejected. Sensitive names are split in two groups:

- **Always blocked without approval:** any path with a `.git` segment (including
  `.git/config`), `*.pem`, `*.key`, `id_rsa*` and `.npmrc`.
- **One explicit approval per read:** `.env`, `.env.*`, `credentials*`, `secrets*` and
  `wp-config.php`. The chat shows an approval card with the tool, action, path, reason and a
  120 second countdown. Approve lets that one read continue under the same read controls;
  deny, expiry or cancel keeps it blocked. A host without the approval broker keeps the
  direct block.

The approval event payload is unchanged (`approval.requested` has only `approvalId`, `runId`,
`kind` and `summary`); details come from a separate local route and never include file content.
S5.3a has no write, edit, delete or command tool and adds no migration. See ADR 0017, 0018,
0019 and 0020.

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
apps/server    Fastify local engine host, auth, run bridge, routes, SQLite store and OS keychain adapter
packages/core  engine contracts, secret port, provider/tool interfaces, and the agent loop
packages/providers  provider registry, unified errors and the OpenAI adapter
packages/ui    design tokens, primitives, host client, i18n and the chat/settings screens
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
