# @penguin/core

Engine contracts for PENGUIN AI. Stage S2 adds the agent loop and the provider, tool and store
interfaces.

It contains:

- `EngineEvent` and its payload types, plus the `isEngineEvent` type guard. The contract now has
  the run and turn lifecycle: `run.started`, `run.completed`, `run.aborted`, `run.failed`,
  `turn.started`, `turn.completed`, `tool.call.started` and `tool.call.completed`.
- The `Session` model with `createSession`, `serializeSession` and `parseSession`.
- `createAgentLoop`: it receives a user message, emits the events, calls the injected provider and
  tools, and handles abort, provider failure, tool failure and the turn limit.
- The `Provider` interface and its request and response types. There is no provider implementation
  and no network call.
- The `Tool` interface, `ToolContext` and `ToolResult`. The in-memory `ToolRegistry` still holds
  definitions only.
- `SessionStore` and `ChatMessage`: the persistence port. The host layer implements it.

No React import and no DOM code. The package stays source-first; see
`docs/decisions/0003-source-first-packages.md` and `docs/decisions/0012-sqlite-local-store.md`.
