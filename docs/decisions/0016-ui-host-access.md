# 0016 — UI access to the local host: CSP, CORS and a local token

**Status:** accepted (S4)

## Decision

The desktop and browser UIs reach the local engine host only at `http://127.0.0.1:8787`.
Three separate controls apply: the host listens on loopback only, CORS allows a fixed list of
local origins, and every data route requires the local token from ADR 0015.

### Loopback binding

- `apps/server/src/index.ts` listens on the constant `127.0.0.1`. `PENGUIN_ENGINE_HOST` is no
  longer read and cannot change the bind address; `PENGUIN_ENGINE_PORT` still selects the port.
- No `0.0.0.0`, `::` or LAN address is used. An integration test listens on an ephemeral port
  and reads `server.address()` to prove the bound address is `127.0.0.1`.

### CORS

`apps/server/src/auth.ts` holds the exact allow-list of UI origins:

| Origin                    | Use                                      |
| ------------------------- | ---------------------------------------- |
| `http://127.0.0.1:5173`   | browser development server               |
| `http://127.0.0.1:5174`   | desktop frontend development server      |
| `http://127.0.0.1:4173`   | browser preview and Playwright test      |
| `tauri://localhost`       | Tauri window on Linux and macOS          |
| `http://tauri.localhost`  | Tauri window on Windows                  |
| `https://tauri.localhost` | Tauri window when the HTTPS scheme is on |

- No wildcard, no regular expression and no reflection of arbitrary origins. An `Origin` that
  is not in the list gets `403 origin.not_allowed` with no CORS headers.
- A request with an allowed `Origin` gets that exact origin in
  `Access-Control-Allow-Origin`, `Vary: Origin`, the allowed methods
  (`GET, POST, PUT, DELETE, OPTIONS`) and `Access-Control-Allow-Headers: authorization, content-type`.
  `Access-Control-Allow-Credentials` is not used because no cookie is involved.
- A preflight `OPTIONS` from an allowed origin answers `204` without a token, because browsers
  do not send `Authorization` on preflight. It carries no data. All other routes require the
  token. Requests without an `Origin` header (command-line tools and route tests) still require
  the token when authentication is enabled.

### Tauri CSP

`apps/desktop/src-tauri/tauri.conf.json` sets:

```text
default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' http://127.0.0.1:8787
```

- `connect-src` allows the local host for `fetch`, including the SSE response, and keeps all
  other network destinations blocked by `default-src 'self'`.
- Scripts, fonts and images stay local; no remote script or analytics origin is added.
- The Node host is not embedded in the Tauri installer in S4. The user starts it manually with
  `pnpm dev:server`, as in S3.

### Token delivery in the UI

- The token is never put into HTML, JavaScript bundles, a response header or a URL. The apps do
  not read a build-time token.
- The UI shows a small connection form when it has no host client. The user enters the local
  token; it lives in the client closure and React state in memory only. It is not written to
  `localStorage`, `sessionStorage`, IndexedDB, cookies or a file.
- The settings screen accepts the provider API key separately. That key goes only to the
  existing `PUT /providers/:id/key` route, which stores it in the OS keychain. The UI clears the
  key input after save and never displays, logs or stores it.
- Saving a key or loading settings never builds a provider and never calls an AI vendor. The
  first and only provider call starts after the user presses the send button in a conversation.

## Why

- Loopback binding, CORS and a timing-safe token each stop a different attack. None relies on
  the others by itself.
- An explicit origin list works for the local Vite servers and the Tauri custom origins without
  opening the host to arbitrary web pages.
- Keeping the token out of built assets avoids shipping a local secret in every browser or
  installer copy and keeps the token out of HTTP responses.
- A memory-only token leaves no persistent browser secret; a reload asks again.

## Alternatives rejected

- **Wildcard CORS:** any page in the browser could send requests to the local host. Rejected.
- **CORS as the only check:** non-browser clients ignore it. Rejected; see ADR 0015.
- **`connect-src *`:** lets injected content contact any server. Rejected.
- **Token in `VITE_*` build output:** embeds the token in JavaScript served as a response and
  makes it permanent. Rejected.
- **Token in `localStorage`:** persistent browser storage and readable by any script in the
  window. Rejected.
- **Embedding the Node host in the Tauri binary:** explicitly out of scope for S4. The host
  stays a manual local process.

## Consequences

- On first load, the UI has no host data until the user enters the local token. The connection
  form explains where to set it (`PENGUIN_ENGINE_TOKEN`).
- The browser E2E test runs without a host; it checks the rendered shell, language direction,
  theme and settings navigation, and does not call any provider.
- Unit and integration tests inject a fake host client or use Fastify injection with a dummy
  token. No test uses a real API key or an external network connection.
