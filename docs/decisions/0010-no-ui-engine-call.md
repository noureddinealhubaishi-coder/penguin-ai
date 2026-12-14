# 0010 — The S1 shell does not call the engine

**Status:** accepted (S1)

## Decision

The shell displays engine facts but makes no HTTP request to `apps/server`. The engine host is
tested through Fastify injection and a real `curl` call.

## Why

- S1 defines the engine host and the UI shell; it does not define a client protocol.
- Adding a fetch now would create a second contract before the event contract is exercised.
- A status light that says "offline" in every normal run would look like a broken feature.

## Alternatives rejected

- **Poll `GET /health` from the shell:** a real call, but it introduces CORS, retry and lifecycle
  decisions that belong to the phase that connects UI and engine.
- **A fake "Connected" badge:** forbidden by the brief. Rejected.

## Consequences

The layout contains a factual engine panel with the address and route. The wiring is a later,
explicit decision.
