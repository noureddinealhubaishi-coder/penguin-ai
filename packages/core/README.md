# @penguin/core

Engine contracts for PENGUIN AI. S2 added the agent loop and the provider, tool and store
interfaces; S3 adds the optional assistant `toolCalls` message field and the `SecretStore` port.

It contains:

- `EngineEvent` and its payload types, plus the `isEngineEvent` type guard. The contract has
  the run and turn lifecycle: `run.started`, `run.completed`, `run.aborted`, `run.failed`,
  `turn.started`, `turn.completed`, `tool.call.started` and `tool.call.completed`.
- The `Session` model with `createSession`, `serializeSession` and `parseSession`.
- `createAgentLoop`: it receives a user message, emits the events, calls the injected provider and
  tools, and handles abort, provider failure, tool failure and the turn limit. An assistant
  message that asks for tools is kept in the history before the tool results.
- The `Provider` interface and its request and response types. `ProviderMessage` has an optional
  `toolCalls` field for assistant messages. No provider implementation and no network call live
  in core; the OpenAI adapter is in `packages/providers`.
- The `Tool` interface, `ToolContext` and `ToolResult`. The in-memory `ToolRegistry` still holds
  definitions only.
- `SessionStore` and `ChatMessage`: the persistence port. The host layer implements it.
- `SecretStore`: the secret port with `get`, `set` and `delete`. The host layer implements it
  with the OS keychain; core knows no keychain, file or Node module.

No React import and no DOM code. S4's server imports the agent loop at runtime, so the package
compiles to `dist` for Node like `packages/providers`; its exports give TypeScript the source
types and Node the built JavaScript. Vitest aliases the package to its source. See
`docs/decisions/0003-source-first-packages.md`, `docs/decisions/0012-sqlite-local-store.md`,
`docs/decisions/0013-provider-layer.md`, `docs/decisions/0014-os-secret-store.md` and
`docs/decisions/0015-run-bridge-protocol.md`.
