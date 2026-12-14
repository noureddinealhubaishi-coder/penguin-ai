# Architecture

## Layers

```
+---------------------------- apps ----------------------------+
| apps/desktop (Tauri 2 + Vite) | apps/web (Vite)             |
|                    both render @penguin/ui/AppShell         |
+------------------------------+-------------------------------+
                               |
                     local HTTP (not wired yet)
                               |
+----------------------- apps/server -------------------------+
| Fastify engine host: GET /health, sessions, messages,       |
| settings. Local SQLite store (node:sqlite).                 |
+------------------------------+-------------------------------+
                               |
+----------------------- packages/core ------------------------+
| Engine contracts and the agent loop: events, Session,       |
| Provider, Tool, SessionStore port, createAgentLoop.         |
+-------------------------------------------------------------+
        later phases add provider and tool implementations
```

- **UI layer** (`packages/ui`, `apps/desktop`, `apps/web`) renders one screen. It takes no
  engine decisions and imports no provider code.
- **Engine layer** (`packages/core`) owns sessions, events and the agent loop. It has no DOM code,
  no React import and no Node import.
- **Host layer** (`apps/server`) runs the engine locally, exposes local HTTP routes and implements
  the `SessionStore` port with a SQLite file.
- **Provider and tool layers** are interfaces in `packages/core`. S2 has no implementation and no
  network call.

## The rules

1. The engine never knows the UI. `packages/core` does not import React, the DOM or any app.
2. The UI never calls a provider. Provider code will sit behind the engine. The UI will speak to
   the local engine only.
3. No package imports an app. Dependencies point inward: apps → ui/core, server → core.
4. The event contract below is the boundary between the engine and the host.

`apps/server` imports `@penguin/core` for **types only**. The core package ships TypeScript source
(ADR 0003), so Node cannot load it at runtime; the host keeps its runnable code and depends on the
engine contracts for shapes. This is a type import, erased at build time.

## Event contract

`packages/core/src/types.ts` defines `EngineEvent` as a discriminated union on `type`:

| Type                  | Payload                                           | Meaning                         |
| --------------------- | ------------------------------------------------- | ------------------------------- |
| `session.created`     | `{ session }`                                     | A session record exists.        |
| `session.closed`      | `{ reason: 'user' \| 'engine' \| 'error' }`       | A session ended.                |
| `message.received`    | `{ messageId, role, text }`                       | A message arrived in a session. |
| `engine.error`        | `{ code, message }`                               | The engine reports an error.    |
| `run.started`         | `{ runId, userMessageId }`                        | One agent loop call started.    |
| `run.completed`       | `{ runId, turns }`                                | The assistant answered.         |
| `run.aborted`         | `{ runId, reason: 'user' }`                       | The user stopped the run.       |
| `run.failed`          | `{ runId, code, message }`                        | The run failed.                 |
| `turn.started`        | `{ runId, turnId, index }`                        | One provider call started.      |
| `turn.completed`      | `{ runId, turnId, index, stopReason }`            | The provider call ended.        |
| `tool.call.started`   | `{ runId, turnId, callId, toolName }`             | A tool call started.            |
| `tool.call.completed` | `{ runId, turnId, callId, toolName, ok, output }` | A tool call ended.              |

`stopReason` is `text`, `tool-calls`, `aborted` or `error`.

Every event has `id`, `sessionId`, `timestamp` (ISO 8601 UTC) and `payload`. The guard
`isEngineEvent` checks the shared shape and the allowed `type`. Payload fields are checked by the
consumer that handles that type.

The four first types are unchanged since S1. S2 adds the run and turn types.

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
run.

The loop performs no network call. The provider and the tools are injected interfaces.

## Storage

`packages/core/src/storage.ts` declares the port: `SessionStore` with `createSession`,
`listSessions`, `getSession`, `appendMessage`, `listMessages`, `getSetting` and `setSetting`, and
the `ChatMessage` shape.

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
- Settings are key/value rows with an upsert.
- SQLite runs inside the host through the built-in `node:sqlite` module. See
  `docs/decisions/0012-sqlite-local-store.md`.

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

Errors use `{ error: { code, message } }`.

## Sessions

`createSession` returns a frozen `{ id, title, createdAt }`. It rejects an empty id, an empty title
or an invalid date. `serializeSession` writes the record as JSON and `parseSession` validates and
restores it. The host stores the same shape in the `sessions` table.

## Tool registry

`ToolRegistry` is an interface. `createToolRegistry` returns a working in-memory registry: it
registers, lists and looks up tool definitions, rejects duplicate or empty names, and copies the
list. It does not execute tools.

`Tool` in `packages/core/src/tools.ts` adds the run function the agent loop calls. No tool exists
in the repository, so the registry and the loop are exercised with test doubles.

See `docs/decisions/0011-in-memory-tool-registry.md`.

## Folder map

| Path                            | Role                                                    |
| ------------------------------- | ------------------------------------------------------- |
| `apps/desktop/src-tauri`        | Rust crate, window config, capabilities, icons          |
| `apps/desktop/src`              | React entry that renders `AppShell`                     |
| `apps/web/src`                  | Same entry for the browser                              |
| `apps/server/src/app.ts`        | Fastify app builder and health route                    |
| `apps/server/src/routes.ts`     | Session, message and settings routes                    |
| `apps/server/src/storage`       | SQLite store, migrations, database and path helpers     |
| `apps/server/src/index.ts`      | Open the store, listen, signals, graceful close         |
| `packages/core/src`             | Types, events, session, tool registry, provider, tools, |
|                                 | store port and the agent loop                           |
| `packages/ui/src/tokens.ts`     | Source of truth for spacing, colour and type scale      |
| `packages/ui/src/tokens.css`    | CSS custom properties for light and dark                |
| `packages/ui/src/primitives`    | Button, Panel, AppBar                                   |
| `packages/ui/src/app-shell.tsx` | The one screen both apps render                         |
| `config`                        | ESLint flat config                                      |
| `tests/unit`                    | Core, loop, tokens and rendered shell tests             |
| `tests/integration`             | Host routes and the SQLite store through real files     |
| `tests/e2e`                     | Playwright browser test                                 |
| `scripts`                       | Environment check, icon generator                       |

## Desktop window

Tauri 2 owns the window and loads the Vite build. The Rust side has no command handlers and no
plugins beyond `core:default`. The UI does not call the engine yet, so the routes are tested
through HTTP injection instead of the UI. Hosting the Node host inside the Tauri app is a later
decision; `node:sqlite` keeps that step free of native addons (ADR 0012).
