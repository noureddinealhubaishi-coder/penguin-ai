# 0015 — Conversation run bridge and local authentication

**Status:** accepted (S4)

## Decision

S4 connects the local UI to the engine host through one run bridge. The bridge lives in
`apps/server`; `packages/core` keeps the agent loop and the event contract unchanged.

- **Start a run:** `POST /sessions/:id/runs` with `{ "text": "..." }`. The session must exist
  (404 `session.not_found`) and the text must not be empty (400 `message.text_required`).
- **One run per session:** the host keeps a `Map` of active runs by session id. A second
  `POST /sessions/:id/runs` for the same session while a run is active returns 409
  `run.in_progress` and starts no provider call. The lock is released when the run finishes,
  fails, is cancelled or the client disconnects.
- **Server-Sent Events (SSE):** a valid run answers `200` with
  `content-type: text/event-stream; charset=utf-8` and `cache-control: no-store`. Every engine
  event from `AgentLoop` is sent as `event: <engine event type>` with the full `EngineEvent` JSON
  in `data:`. The stream closes after the terminal event. No word-by-word streaming is added:
  the model answer is one `message.received` event.
- **Bridge errors:** a failure before the agent loop starts (missing provider settings, missing
  key, secret store failure or an unexpected host error) is sent as `event: error` with
  `data: {"error":{"code":"...","message":"..."}}`. Messages come from the typed provider and
  secret-store errors or from a generic fallback. Stacks, keys, tokens and raw upstream bodies
  are never sent. A provider failure inside the loop is sent as the core `run.failed` event and
  as an `error` event with the same safe code and message, so the UI has one error event type.
- **Persistence:** before a run, the host reads the session history from `SessionStore` (user
  and assistant messages, oldest first) and passes it as `ProviderMessage[]` to `AgentLoop`.
  The assistant message with `toolCalls` is not stored in S4 because no tool exists yet. The
  user message is stored from the loop's `message.received` event using that event's message id
  and timestamp. On a completed run, the assistant message is stored from `result.message`,
  using its id and timestamp. A failed or aborted run keeps the user message and stores no
  partial assistant message. No schema migration is needed.
- **Cancel:** `POST /sessions/:id/runs/cancel` aborts the active run for the session and returns
  `200 { "cancelled": true }`. An unknown session returns 404 and a session with no active run
  returns 409 `run.not_running`. The aborted loop emits `run.aborted` and the SSE stream closes.
- **Client disconnect:** closing the run request or response stream aborts the same
  `AbortController` as the cancel route. A normal end of the stream does not trigger an abort.
- **Provider creation:** the active provider is built only inside `POST /sessions/:id/runs`,
  after validation and lock acquisition, through the existing `ProviderService`. The API key is
  read from the OS keychain at that moment only. No provider call happens on page load, session
  list, key save or settings load. There is no automatic retry and no hidden paid request: one
  user send starts one run, and the agent loop calls the provider at most once per turn.

## Local authentication

The host protects its routes with a random local token between the UI and the host. CORS is an
extra browser rule, not the authentication.

- **Token source:** `PENGUIN_ENGINE_TOKEN` wins when it is set and non-empty. When it is absent,
  the host generates 32 random bytes from Node's CSPRNG (`crypto.randomBytes`) and encodes them
  as base64url. The generated token is not printed or written anywhere, so a host started
  without a shared token fails closed for a UI until a shared value is configured.
- **Header:** clients send `Authorization: Bearer <token>`. The token is not accepted in a query
  string, cookie or request body, so it does not reach access logs or stored routes.
- **Check:** the host hashes the expected and supplied token with SHA-256 and compares the two
  fixed-length digests with `crypto.timingSafeEqual`. Missing, malformed or wrong tokens get
  `401 { "error": { "code": "auth.required", "message": "Missing or invalid local auth token" } }`.
  The response never says whether the token was missing or wrong and never echoes it.
- **Every route:** when authentication is enabled, `GET /health`, session, settings, provider
  and run routes all need a valid token. The only request without a token is a CORS preflight
  `OPTIONS` from an allow-listed origin, which carries no application data. `buildServer` enables
  authentication whenever `authToken` is supplied; `apps/server/src/index.ts` always supplies
  one. Existing S1–S3 route tests that call `buildServer` without a token keep their old test
  setup and do not represent the production host.
- **No leaks:** the token is never logged, written to SQLite, settings, a file or a response
  body, and never appears in an error, SSE event, stack trace or provider watermark. The run
  route does not forward raw error objects. The UI keeps the token in memory only and sends it
  only in the `Authorization` header.

## Why

- One HTTP bridge and the existing core agent loop avoid a second engine or a second event
  contract.
- SSE maps the core `EngineEvent` stream without polling and without a new dependency.
- A per-session lock protects the single local database and stops double sends from creating
  two paid provider calls.
- Keeping authentication in the host protects every route even if a browser ignores CORS.
- Hashing both tokens before `timingSafeEqual` avoids leaking the token length through timing.

## Alternatives rejected

- **CORS only:** a local process or a non-browser client ignores CORS. Rejected; the token is
  required on every data route.
- **WebSocket:** adds a second protocol and connection lifecycle for one client. SSE plus
  `fetch` covers one-way events and cancel through a normal POST. Rejected.
- **Polling:** adds latency and repeated requests. Rejected.
- **Token in the URL or a cookie:** puts the token in access logs or exposes it to browser
  storage. Rejected.
- **Storing the token in `localStorage`:** another persistent secret in the browser. Rejected;
  the UI keeps it in memory and asks for it on a new page load.
- **Automatic retry in the bridge:** can send a paid request twice. Rejected; the user sends
  again explicitly.
- **Database migration for run state:** the lock is in memory because S4 has one host process.
  A durable job queue is a later decision.

## Consequences

- The UI must know the local token before it can list or send. For manual S4 runs, set the same
  `PENGUIN_ENGINE_TOKEN` for the host and enter it in the UI connection form. The form is memory
  only; a reload asks again.
- A host crash drops active run locks. No partial assistant message is stored.
- S4 stores text messages only. Tool history, word-by-word streaming, attachments and provider
  validation calls are deferred to later stages.
- The seven S4 security rules are tested with fake providers, a fake secret store and dummy
  values: no real API key, no external network call and no paid request.
- S4 compiles `packages/core` to `dist` and points its default export there because the server
  imports the agent loop at runtime. TypeScript still reads source types and Vitest aliases
  source; the agent loop and its event contract do not change.
