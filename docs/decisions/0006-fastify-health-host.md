# 0006 — Fastify for the local engine host

**Status:** accepted (S1)

## Decision

Use Fastify 5 in `apps/server`. It exposes exactly one route, `GET /health`, on `127.0.0.1:8787`.
The app builder is separate from the listen entry so tests use `app.inject` with no open port.

## Why

- Fastify has a small API, JSON serialisation and a built-in test injector.
- It runs on Node 22 with no native build step.
- MIT licensed, no hosted component.

## Alternatives rejected

- **Express:** older API, no built-in injection, more manual middleware.
- **`node:http` only:** fewer dependencies but hand-written routing and JSON handling.
- **A hosted backend:** S1 must run locally with no service and no key. Rejected.

## Consequences

The UI does not call the route in S1. The route is verified through HTTP injection and a real
`curl` run, so the engine works before the UI is wired to it.
