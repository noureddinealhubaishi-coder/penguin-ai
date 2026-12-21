# Architecture

## Layers

```
+---------------------------- apps ----------------------------+
| apps/desktop (Tauri 2 + Vite) | apps/web (Vite)             |
|                    both render @penguin/ui/AppShell         |
+------------------------------+-------------------------------+
                               |
        local HTTP + SSE: local token, CORS, 127.0.0.1:8787
                               |
+----------------------- apps/server -------------------------+
| Fastify engine host: GET /health, sessions, messages,       |
| settings, provider key routes, workspace routes, approval   |
| routes, SSE run bridge and cancel. Read-only tools in tools/.|
| Token auth and exact-origin CORS. SQLite store (node:sqlite),|
| OS keychain adapter (@napi-rs/keyring, lazy).               |
+------------------+-----------------------------+-----------+
                   |                             |
+------ packages/providers ------+   +---- packages/core ----+
| Registry, ProviderError,       |   | Engine contracts and  |
| OpenAI adapter over injectable |-->| the agent loop:       |
| HTTP transport. No network in  |   | events, Session,      |
| tests.                         |   | Provider, Tool,       |
+--------------------------------+   | SessionStore,         |
                                     | SecretStore, loop.    |
                                     +-----------------------+
        the host layer adds workspace read tools
```

- **UI layer** (`packages/ui`, `apps/desktop`, `apps/web`) renders the chat, workspace and
  provider settings screens. It takes no engine decisions and imports no provider code. Its
  typed host client talks only to the local engine with the local token.
- **Engine layer** (`packages/core`) owns sessions, events and the agent loop. It has no DOM code,
  no React import and no Node import.
- **Host layer** (`apps/server`) runs the engine locally, exposes authenticated local HTTP and
  SSE routes, implements the `SessionStore` port with a SQLite file and the `SecretStore` port
  with the OS keychain. S5.2 adds the read-only workspace tools in `apps/server/src/tools/`
  and the `WorkspaceStore` SQLite adapter. S5.3a adds the in-memory approval broker in
  `apps/server/src/approvals/` and the approval routes.
- **Provider layer** (`packages/providers`) implements the `Provider` interface from core. S3
  registers only `openai`. Provider tests use an injected transport, so no network call happens
  in tests.
- **Tool layer:** `packages/core` defines the `Tool` interface. S5.2 implements the read-only
  workspace tools `fs_list`, `fs_read` and `fs_search` in `apps/server/src/tools/`. They run
  only for sessions linked to a workspace; see ADR 0019.

## The rules

1. The engine never knows the UI. `packages/core` does not import React, the DOM or any app.
2. The UI never calls a provider. Provider code will sit behind the engine. The UI will speak to
   the local engine only.
3. No package imports an app. Dependencies point inward: apps → ui/core, server → core.
4. The event contract below is the boundary between the engine and the host.

`apps/server` now imports `createAgentLoop` from `@penguin/core` at runtime, so S4 compiles
`packages/core` to `dist` like `packages/providers` (ADR 0015). Its exports give TypeScript the
source types and Node the built JavaScript; Vitest aliases both packages to their source. The
build order is core, providers, then server.

## Event contract

`packages/core/src/types.ts` defines `EngineEvent` as a discriminated union on `type`:

| Type                  | Payload                                           | Meaning                                                                    |
| --------------------- | ------------------------------------------------- | -------------------------------------------------------------------------- |
| `session.created`     | `{ session }`                                     | A session record exists.                                                   |
| `session.closed`      | `{ reason: 'user' \| 'engine' \| 'error' }`       | A session ended.                                                           |
| `message.received`    | `{ messageId, role, text }`                       | A message arrived in a session.                                            |
| `engine.error`        | `{ code, message }`                               | The engine reports an error.                                               |
| `run.started`         | `{ runId, userMessageId }`                        | One agent loop call started.                                               |
| `run.completed`       | `{ runId, turns }`                                | The assistant answered.                                                    |
| `run.aborted`         | `{ runId, reason: 'user' }`                       | The user stopped the run.                                                  |
| `run.failed`          | `{ runId, code, message }`                        | The run failed.                                                            |
| `turn.started`        | `{ runId, turnId, index }`                        | One provider call started.                                                 |
| `turn.completed`      | `{ runId, turnId, index, stopReason }`            | The provider call ended.                                                   |
| `tool.call.started`   | `{ runId, turnId, callId, toolName }`             | A tool call started.                                                       |
| `tool.call.completed` | `{ runId, turnId, callId, toolName, ok, output }` | A tool call ended.                                                         |
| `approval.requested`  | `{ approvalId, runId, kind, summary }`            | A run asks the owner to approve an action (S5.1 contract; S5.3a emits it). |
| `approval.resolved`   | `{ approvalId, runId, decision }`                 | The owner answered an approval request (S5.1 contract; S5.3a emits it).    |

`stopReason` is `text`, `tool-calls`, `aborted` or `error`.

Every event has `id`, `sessionId`, `timestamp` (ISO 8601 UTC) and `payload`. The guard
`isEngineEvent` checks the shared shape and the allowed `type`. Payload fields are checked by the
consumer that handles that type.

The four first types are unchanged since S1. S2 adds the run and turn types. S5.1 adds the two
approval contracts; S5.2 does not emit them and S5.3a emits them with the same payload fields.

## Agent loop

`createAgentLoop` in `packages/core/src/agent-loop.ts` receives `{ sessionId, text, history?,
signal? }` and returns a result with status `completed`, `aborted` or `failed`.

One run does this:

1. emits `message.received` for the user text, then `run.started`;
2. stops at once with `run.aborted` when the signal is already set;
3. for each turn: emits `turn.started`, calls `provider.complete`, then
   - no tool calls: emits `message.received` for the answer, `turn.completed` with `text` and
     `run.completed`;
   - tool calls: emits `turn.completed` with `tool-calls`, then `tool.call.started` and
     `tool.call.completed` for each call, and starts the next turn;
4. on a provider error: `turn.completed` with `error` and `run.failed` with code
   `provider.error`;
5. on an abort: `turn.completed` with `aborted` and `run.aborted`, never `run.failed`;
6. after `maxTurns` (default 8) provider calls: `run.failed` with code `run.turn-limit`.

A tool that throws, or a tool name the loop does not know, becomes a tool result with `ok: false`.
The loop sends that text back to the provider and continues, so one broken tool does not end the
run. An optional `onTranscript` callback receives the intermediate assistant `toolCalls` message
and each `tool` result message, so the host can store them; the final text answer stays in
`AgentRunResult.message` and the `message.received` event.

The loop performs no network call. The provider and the tools are injected interfaces. When a
provider returns tool calls, the loop adds an assistant message with `toolCalls` before the tool
result messages, because OpenAI needs that order. `toolCalls` is optional on `ProviderMessage`,
so old messages stay valid.

Every tool context carries `callId`. When the host passes `resolveApproval` to the loop, the
context also carries `requestApproval`: the loop opens one ticket, emits `approval.requested`
with the exact four-field payload, waits for the result and emits `approval.resolved`
(`approved` or `denied`). A denied, expired or cancelled result returns that exact status to
the tool. On abort the wait settles as `cancelled` and the run ends with `run.aborted`. Without
a resolver, tools get no `requestApproval` and no approval event.

## Storage

`packages/core/src/storage.ts` declares the port: `SessionStore` with `createSession`,
`listSessions`, `getSession`, `appendMessage`, `listMessages`, `getSetting` and `setSetting`, and
the `ChatMessage` shape. `ChatMessage` has optional `toolCalls`, `toolCallId` and `toolName`
fields; old rows without them read back exactly as before.

`apps/server/src/storage/` implements it:

| File               | Role                                                                 |
| ------------------ | -------------------------------------------------------------------- |
| `session-store.ts` | `createSqliteStore`: opens the file, migrates, runs the queries.     |
| `migrations.ts`    | Numbered migration list and `applyMigrations`.                       |
| `database.ts`      | `openDatabase`: creates the folder, sets WAL, foreign keys, timeout. |
| `paths.ts`         | App data folder per platform, `PENGUIN_DATA_DIR` override.           |

Rules:

- The database file is `penguin.db` in the application data directory. It is never in the
  repository, and `PENGUIN_DATA_DIR` points it elsewhere for tests or a portable install.
- Migrations are numbered from 1, applied in order, each in its own transaction, and recorded in
  `schema_migrations`. `applyMigrations` runs at every start and applies nothing when the database
  is current. A recorded migration this build does not know stops the start with a clear error.
- Messages keep an `ordinal` per session, so they read back in the order they arrived.
- Migration `4` (`message-tool-calls`) adds nullable `tool_calls_json`, `tool_call_id` and
  `tool_name` columns to `messages`. Assistant rows with tool calls and `tool` result rows are
  stored in the same ordered transcript; migration `4` leaves old rows valid.
- Settings are key/value rows with an upsert.
- SQLite runs inside the host through the built-in `node:sqlite` module. See
  `docs/decisions/0012-sqlite-local-store.md`.

## Provider layer

`packages/providers` contains `createProviderRegistry`, `createDefaultProviderRegistry`,
`ProviderError`, `redactSecret` and the OpenAI adapter.

- `ProviderConfig` has only non-secret values: `id`, `model` and optional `timeoutMs`.
- `ProviderAdapter` maps one provider id to a `Provider`. `openai` is registered by default.
- The OpenAI adapter uses `https://api.openai.com/v1/chat/completions` through an injectable
  `ProviderTransport`; production uses Node 22 `fetch`. Messages, tool definitions, assistant
  `toolCalls` and tool results are mapped both ways. Responses and errors are validated.
- Errors use stable codes: `invalid_key`, `rate_limit`, `timeout`, `network`,
  `invalid_response`, `cancelled`, `http_error` and `configuration`. The API key is replaced
  with `[redacted]` in any vendor text before it appears in an error. There is no automatic
  retry. The model comes from settings; there is no default paid model.

## Secret store

`packages/core/src/secrets.ts` declares `SecretStore` with `get`, `set` and `delete`.
`apps/server/src/secrets/os-keychain.ts` implements it with `@napi-rs/keyring@2.1.3`:
Windows Credential Manager, macOS Keychain, and Linux Secret Service only. Every `Entry` is
created by one function that passes `{ linux: { store: 'secret-service' } }`; there is no
keyutils or file fallback. The native module loads lazily on the first key operation. The
service name is `ai.penguin.desktop` and entries are `provider.<id>.apiKey`. See
`docs/decisions/0014-os-secret-store.md`.

## Host routes

`apps/server/src/app.ts` builds the host. `GET /health` is unchanged. When a store is given,
`apps/server/src/routes.ts` adds:

| Method | Path                     | Result                                      |
| ------ | ------------------------ | ------------------------------------------- |
| POST   | `/sessions`              | 201 `{ session }`, 400 without a title      |
| GET    | `/sessions`              | 200 `{ sessions }`                          |
| GET    | `/sessions/:id`          | 200 `{ session, messages }`, 404 if unknown |
| POST   | `/sessions/:id/messages` | 201 `{ message }`, 400 or 404               |
| GET    | `/sessions/:id/messages` | 200 `{ messages }`, 404 if unknown          |
| GET    | `/settings/:key`         | 200 `{ key, value }`, 404 if unset          |
| PUT    | `/settings/:key`         | 200 `{ key, value }`, 400 without a string  |

When the store also implements `WorkspaceStore`, `apps/server/src/routes-workspaces.ts` adds the
workspace and session-workspace routes from ADR 0018. When both a store and a secret store are
given, `apps/server/src/routes-providers.ts` adds:

| Method | Path                 | Result                                                |
| ------ | -------------------- | ----------------------------------------------------- |
| GET    | `/providers`         | 200 `{ providers: [{ id, configured }], active }`     |
| PUT    | `/providers/:id/key` | 200 `{ provider: { id, configured: true } }`, 400/404 |
| DELETE | `/providers/:id/key` | 200 `{ provider: { id, configured: false } }`, 404    |

When a run bridge is present, `apps/server/src/routes-runs.ts` adds:

| Method | Path                        | Result                                                    |
| ------ | --------------------------- | --------------------------------------------------------- |
| POST   | `/sessions/:id/runs`        | 200 SSE engine events, 400, 404, or 409 `run.in_progress` |
| POST   | `/sessions/:id/runs/cancel` | 200 `{ cancelled: true }`, 404, or 409 `run.not_running`  |

The approval broker in `apps/server/src/approvals/approval-broker.ts` is in memory and stores no
row. `apps/server/src/routes-approvals.ts` adds:

| Method | Path                                           | Result                                                                                    |
| ------ | ---------------------------------------------- | ----------------------------------------------------------------------------------------- |
| GET    | `/sessions/:id/approvals/:approvalId`          | 200 `{ approval }` with `no-store`, 404 `session.not_found`, 404 `approval.not_found`     |
| POST   | `/sessions/:id/approvals/:approvalId/decision` | 200 `{ approval }`, 400 `approval.decision_invalid`, 404, 409 `approval.already_resolved` |

Pending requests expire after 120 seconds and become `expired` (denied). Run cancel, client
disconnect and server close move pending requests to `cancelled`. There is no PATCH route. The
approval view has no fingerprint and no file content.

The active settings are `provider.id` and `provider.model`. No route ever returns a key.
Store failure returns 503 with a clear code and no file fallback. Errors use
`{ error: { code, message } }`.

## Run bridge and local access

`POST /sessions/:id/runs` takes `{ text }`. One active run is allowed per session. The route
reads the history from `SessionStore`, builds the active provider only at that moment, runs
`AgentLoop` and sends each engine event as SSE `event: <type>` with the full event JSON. When
the session is linked to a workspace, the route gives the loop the read-only tools `fs_list`,
`fs_read` and `fs_search`; an unbound session gets no tools and keeps the S4 request and event
shape. Bridge failures use `event: error` with a safe code and message. The route stores the
user message from the `message.received` event, the assistant answer from the completed
`message.received` event, and the intermediate `toolCalls` and `tool` messages from the loop's
`onTranscript` callback, so stored ids match the streamed event ids. `toHistory` rebuilds the
provider history, including tool calls and tool results. A failed or aborted run keeps only
the messages saved before it stopped. Closing the client connection aborts the run.
`POST /sessions/:id/runs/cancel` aborts the same controller. There is no retry and no
word-by-word streaming.

Local access has three layers:

1. The host binds `ENGINE_HOST = '127.0.0.1'` in `apps/server/src/index.ts`; no environment
   variable overrides it.
2. `apps/server/src/auth.ts` allows only the exact local Vite and Tauri origins. Unknown origins
   get 403 with no CORS headers. A preflight from an allowed origin gets 204 without a token.
3. Every data route requires `Authorization: Bearer <token>` when `authToken` is set. The token
   comes from the CSPRNG or `PENGUIN_ENGINE_TOKEN`; comparison hashes both values and uses
   `timingSafeEqual`. It never appears in logs, errors, SSE events or responses. The production
   entry always enables auth; old S1-S3 route tests that omit it keep their test setup.

The UI keeps the local token in memory only. Provider keys go only to the provider key routes
and the OS keychain. See ADRs 0015 and 0016.

## Sessions

`createSession` returns a frozen `{ id, title, createdAt }`. It rejects an empty id, an empty title
or an invalid date. `serializeSession` writes the record as JSON and `parseSession` validates and
restores it. The host stores the same shape in the `sessions` table.

## Tool registry

`ToolRegistry` is an interface. `createToolRegistry` returns a working in-memory registry: it
registers, lists and looks up tool definitions, rejects duplicate or empty names, and copies the
list. It does not execute tools.

`Tool` in `packages/core/src/tools.ts` adds the run function the agent loop calls. S5.2 adds the
read-only workspace tools in `apps/server/src/tools/`:

- `fs_list`: lists a folder inside the linked workspace and hides sensitive entries and links.
- `fs_read`: reads one UTF-8 text file up to 256 KiB; binary and oversized files fail with
  `file.binary` and `file.too_large`. Always-blocked names (any `.git` segment, `*.pem`,
  `*.key`, `id_rsa*`, `.npmrc`) fail with `file.sensitive_blocked`. Approvable names (`.env`,
  `.env.*`, `credentials*`, `secrets*`, `wp-config.php`) ask for one explicit approval per
  read when `requestApproval` exists; deny, expiry or cancel fail with `approval.*`. A tool
  context without `requestApproval` keeps the direct `file.sensitive_blocked`.
- `fs_search`: case-insensitive text search with bounded files, matches, depth and output.

Every path goes through `resolveWorkspacePath` (ADR 0017). Inputs are validated against strict
schemas. The tools create, edit and delete nothing and start no process. They are offered only
when the session is bound to a workspace. S5.3a adds no write, edit, delete or command tool and
no migration. See ADR 0019, ADR 0020 and `docs/decisions/0011-in-memory-tool-registry.md`.

## Folder map

| Path                                   | Role                                                                                                                    |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `apps/desktop/src-tauri`               | Rust crate, window config, capabilities, icons                                                                          |
| `apps/desktop/src`                     | React entry that renders `AppShell`                                                                                     |
| `apps/web/src`                         | Same entry for the browser                                                                                              |
| `apps/server/src/app.ts`               | Fastify app builder, guards and health route                                                                            |
| `apps/server/src/auth.ts`              | Local token check, loopback host and CORS allow-list                                                                    |
| `apps/server/src/routes.ts`            | Session, message and settings routes                                                                                    |
| `apps/server/src/routes-providers.ts`  | Provider key and status routes                                                                                          |
| `apps/server/src/routes-runs.ts`       | SSE run bridge, run lock, cancel, approval resolver wiring and message storage                                          |
| `apps/server/src/routes-approvals.ts`  | Approval detail and decision routes                                                                                     |
| `apps/server/src/approvals`            | In-memory approval broker and state machine                                                                             |
| `apps/server/src/routes-workspaces.ts` | Workspace and session-workspace routes                                                                                  |
| `apps/server/src/providers`            | Provider service: settings + key -> `Provider`                                                                          |
| `apps/server/src/secrets`              | OS keychain `SecretStore` adapter, lazy load, Linux pin                                                                 |
| `apps/server/src/storage`              | SQLite store, migrations, database and path helpers                                                                     |
| `apps/server/src/workspaces`           | Path guard and workspace registry service                                                                               |
| `apps/server/src/tools`                | Read-only workspace tools and sensitive path matcher                                                                    |
| `apps/server/src/index.ts`             | Open the store, listen, signals, graceful close                                                                         |
| `packages/core/src`                    | Types, events, session, tool registry, provider, tools, store and secret ports, workspace contracts, and the agent loop |
| `packages/providers/src`               | Registry, errors, redaction, OpenAI adapter and mapping                                                                 |
| `packages/providers/src/openai`        | Transport, request/response mapping and the adapter                                                                     |
| `packages/ui/src/tokens.ts`            | Source of truth for spacing, colour and type scale                                                                      |
| `packages/ui/src/tokens.css`           | CSS custom properties for light and dark                                                                                |
| `packages/ui/src/primitives`           | Button, Panel, AppBar                                                                                                   |
| `packages/ui/src/host-client.ts`       | Typed host client, auth header, SSE parser and cancel                                                                   |
| `packages/ui/src/i18n.ts`              | Arabic and English messages, RTL/LTR direction                                                                          |
| `packages/ui/src/screens`              | Chat, approval card, workspace and provider settings screens                                                            |
| `packages/ui/src/app-shell.tsx`        | Navigation, language, theme and connection form                                                                         |
| `config`                               | ESLint flat config                                                                                                      |
| `tests/unit`                           | Core, loop, tools, auth, client, tokens and rendered UI tests                                                           |
| `tests/integration`                    | Host routes, run bridge and the SQLite store through real files                                                         |
| `tests/e2e`                            | Playwright browser test                                                                                                 |
| `scripts`                              | Environment check, icon generator                                                                                       |

## Desktop window

Tauri 2 owns the window and loads the Vite build. The Rust side has no command handlers and no
plugins beyond `core:default`. The Tauri CSP keeps `default-src 'self'` and sets
`connect-src 'self' http://127.0.0.1:8787` so the UI can fetch the local host, including SSE,
without allowing any other remote destination. The Node host is still a manual separate
process and is not embedded in the installer in S4. Hosting the Node host inside the Tauri app
is a later decision; `node:sqlite` keeps that step free of native addons (ADR 0012).
