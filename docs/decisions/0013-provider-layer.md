# 0013 — Provider layer with an OpenAI adapter

**Status:** accepted (S3)

## Decision

S3 adds `packages/providers` with the first real provider code. `packages/core` stays free of
vendor names, network code and Node imports.

- **Core contract:** `ProviderMessage` gets one optional field, `toolCalls`, for an assistant
  message that asked for tools. The agent loop now adds that assistant message before the tool
  result messages. The field is optional, so old messages stay valid. `EngineEvent` does not
  change.
- **Registry:** `createProviderRegistry` maps a provider id to a `ProviderAdapter`. The default
  registry `createDefaultProviderRegistry` registers `openai` only. A new vendor adds a folder
  under `packages/providers/src/`, implements one adapter and registers it; the core engine and
  the agent loop do not change. Unknown ids throw a `ProviderError` with code `configuration`
  and the message `Unknown provider: <id>`.
- **Config:** `ProviderConfig` holds only non-secret values: provider id, model and optional
  timeout. The active provider id and model live in the existing SQLite `settings` table under
  `provider.id` and `provider.model`.
- **Errors:** one `ProviderError` type with codes `invalid_key`, `rate_limit`, `timeout`,
  `network`, `invalid_response`, `cancelled`, `http_error` and `configuration`. HTTP 401/403 map
  to `invalid_key`, 429 to `rate_limit`, other HTTP failures to `http_error`. Every provider or
  proxy message passes through `redactSecret`, which replaces the API key with `[redacted]`.
  Errors are built from a status code and a generic code, never from request headers or a raw
  response body, and they keep no raw body or secret in a cause.
- **OpenAI adapter:** `packages/providers/src/openai/` calls the official HTTPS endpoint
  `https://api.openai.com/v1/chat/completions` with the built-in `fetch` of Node 22. No SDK is
  added. The HTTP layer is `ProviderTransport`; production uses `createFetchTransport` and
  tests inject a fake transport, so provider tests never touch the network.
- **Mapping:** neutral messages map to OpenAI `messages`, including assistant `tool_calls` and
  `role: 'tool'` with `tool_call_id`. Tool definitions map to `tools` with `type: 'function'`.
  The first choice maps back to `{ text, toolCalls? }`; tool arguments are parsed from their
  JSON string and invalid JSON is `invalid_response`.
- **Abort, timeout and retry:** every call honours the request `AbortSignal` and an optional
  timeout (default 60000 ms). Abort and timeout are mapped to `cancelled` and `timeout`. There
  is no automatic retry, so a paid request is never sent twice by accident.
- **No default model:** the model comes from configuration. The adapter has no hardcoded paid
  model.
- **No real calls in S3:** every test uses a fake transport or fake adapter with dummy values.
  A real OpenAI call needs a real key and paid balance and is a separate owner decision.

## Why

- The engine receives a `Provider` interface, so it never knows a vendor name or URL. Gemini
  and Claude can be added later as new adapters and registry entries.
- The package contains real behaviour only. `packages/providers` exists because S3 has the first
  provider implementation, as ADR 0005 requires.
- Using the built-in `fetch` avoids an SDK dependency and keeps the key and the request under
  our control.

## Alternatives rejected

- **OpenAI SDK package:** adds a large dependency with its own retry and header behaviour.
  Rejected; the HTTP shape we need is small and tested through an injected transport.
- **Provider code in `packages/core`:** breaks the provider-neutral engine and puts network code
  in the core layer. Rejected.
- **Automatic retries:** can send a paid request twice. Rejected; a caller can decide to retry.
- **A default paid model:** could charge a user without a choice. Rejected; the model is required
  from settings.
- **Testing against the real service:** needs a real key and balance. Rejected; the contract is
  checked against the documented request and response shape with a fake transport.

## Consequences

- `packages/providers` is compiled to `dist` by `tsc` because `apps/server` imports it at
  runtime. Its `exports` give TypeScript the source types and Node the built JavaScript. Vitest
  aliases the package to its source so unit tests do not need a build step.
- The two S2 agent-loop assertions that expected only the user message and the tool result were
  updated to the new message order: assistant `toolCalls` first, then the tool results. All
  other S2 tests stay unchanged.
- Keys never appear in provider errors, logs or events. The key is sent only in the
  `Authorization` header of the official HTTPS request.
- See `docs/decisions/0014-os-secret-store.md` for where the key lives.
