# Architecture

## Layers

```
+---------------------------- apps ----------------------------+
| apps/desktop (Tauri 2 + Vite) | apps/web (Vite)             |
|                    both render @penguin/ui/AppShell         |
+------------------------------+-------------------------------+
                               |
                     local HTTP (not wired in S1)
                               |
+----------------------- apps/server -------------------------+
| Fastify engine host. GET /health only.                      |
+------------------------------+-------------------------------+
                               |
+----------------------- packages/core ------------------------+
| Engine contracts: events, Session, ToolRegistry interface.  |
+-------------------------------------------------------------+
        later phases add providers, tools, sandbox, preview
```

- **UI layer** (`packages/ui`, `apps/desktop`, `apps/web`) renders one screen. It takes no
  engine decisions and imports no provider code.
- **Engine layer** (`packages/core`) owns sessions and events. It has no DOM code and no React
  import.
- **Host layer** (`apps/server`) runs the engine locally and exposes local HTTP routes. In S1
  there is one route, `GET /health`.
- **Provider and tool layers** do not exist in S1. They are interfaces in `packages/core` only.

## The rules

1. The engine never knows the UI. `packages/core` does not import React, the DOM or any app.
2. The UI never calls a provider. Provider code will sit behind the engine. The UI will speak to
   the local engine only.
3. No package imports an app. Dependencies point inward: apps → ui/core, server → core.
4. A later phase adds provider calls inside the engine. The event contract below is the boundary.

## Event contract

`packages/core/src/types.ts` defines `EngineEvent` as a discriminated union on `type`:

| Type               | Payload                                     | Meaning                         |
| ------------------ | ------------------------------------------- | ------------------------------- |
| `session.created`  | `{ session }`                               | A session record exists.        |
| `session.closed`   | `{ reason: 'user' \| 'engine' \| 'error' }` | A session ended.                |
| `message.received` | `{ messageId, role, text }`                 | A message arrived in a session. |
| `engine.error`     | `{ code, message }`                         | The engine reports an error.    |

Every event has `id`, `sessionId`, `timestamp` (ISO 8601 UTC) and `payload`. The guard
`isEngineEvent` checks the shared shape and the allowed `type`. Payload fields are checked by the
consumer that handles that type.

In S1 this contract is data and a type guard. No transport, store or agent loop uses it yet.

## Sessions

`createSession` returns a frozen `{ id, title, createdAt }`. It rejects an empty id, an empty
title or an invalid date. `serializeSession` writes the record as JSON and `parseSession`
validates and restores it. There is no session persistence or storage in S1.

## Tool registry

`ToolRegistry` is an interface. `createToolRegistry` returns a working in-memory registry: it
registers, lists and looks up tool definitions, rejects duplicate or empty names, and copies the
list. It does not execute tools. Execution belongs to a later phase.

See `docs/decisions/0011-in-memory-tool-registry.md`.

## Folder map

| Path                            | Role                                               |
| ------------------------------- | -------------------------------------------------- |
| `apps/desktop/src-tauri`        | Rust crate, window config, capabilities, icons     |
| `apps/desktop/src`              | React entry that renders `AppShell`                |
| `apps/web/src`                  | Same entry for the browser                         |
| `apps/server/src/app.ts`        | Fastify app builder and health route               |
| `apps/server/src/index.ts`      | Listen, signals, graceful close                    |
| `packages/core/src`             | Types, event guard, session model, tool registry   |
| `packages/ui/src/tokens.ts`     | Source of truth for spacing, colour and type scale |
| `packages/ui/src/tokens.css`    | CSS custom properties for light and dark           |
| `packages/ui/src/primitives`    | Button, Panel, AppBar                              |
| `packages/ui/src/app-shell.tsx` | The one screen both apps render                    |
| `config`                        | ESLint flat config                                 |
| `tests/unit`                    | Core, tokens and rendered shell tests              |
| `tests/integration`             | Fastify route tests through `inject`               |
| `tests/e2e`                     | Playwright browser test                            |
| `scripts`                       | Environment check, icon generator                  |

## Desktop window

Tauri 2 owns the window and loads the Vite build. The Rust side has no command handlers and no
plugins beyond `core:default`. The shell does not call the engine in S1, so the health route is
tested through HTTP injection instead of the UI.
