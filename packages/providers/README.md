# @penguin/providers

Provider layer for PENGUIN AI. It turns a provider-neutral request from `@penguin/core` into a
vendor request and maps the answer back.

S3 contains:

- `ProviderConfig`, `ProviderAdapter` and `createProviderRegistry`: a registry maps a provider id
  to its adapter. `openai` is registered by default. A new vendor adds a folder under `src/` and
  registers its adapter; `@penguin/core` and the agent loop do not change.
- `ProviderError` with stable codes: `invalid_key`, `rate_limit`, `timeout`, `network`,
  `invalid_response`, `cancelled`, `http_error` and `configuration`. Messages never contain the
  API key; vendor text passes through `redactSecret`.
- `src/openai/`: the OpenAI chat completions adapter (`/v1/chat/completions`). It uses the Node
  22 built-in `fetch` through an injectable `ProviderTransport`. It sends no retry, sets no
  default model, and supports an `AbortSignal` and an optional timeout.

The adapter never logs the key, never puts it in an error and sends it only in the
`Authorization` header to `https://api.openai.com/v1/chat/completions`.

Tests inject a fake transport. No test calls the network or uses a real key.

See `docs/decisions/0013-provider-layer.md` and `docs/decisions/0014-os-secret-store.md`.
