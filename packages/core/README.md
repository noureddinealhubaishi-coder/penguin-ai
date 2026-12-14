# @penguin/core

Engine contracts for PENGUIN AI (S1 foundation).

It contains:

- `EngineEvent` and its payload types, plus the `isEngineEvent` type guard.
- The `Session` model with `createSession`, `serializeSession` and `parseSession`.
- The `ToolRegistry` interface and a real in-memory registry: `createToolRegistry` can register,
  list and look up tool definitions. It does not execute tools.

It contains no agent loop and no provider call. Tool execution belongs to a later phase. See
`docs/decisions/0003-source-first-packages.md` for why this package ships TypeScript source
instead of a build output.
