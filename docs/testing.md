# Testing

## Default tests

`pnpm test` runs Vitest against `tests/unit` and `tests/integration`. It needs no browser and no
network.

```bash
pnpm test
pnpm vitest run tests/unit/core.test.ts
pnpm vitest run tests/unit/app-shell.test.tsx
pnpm vitest run -t "switches the language"
```

What the tests cover:

- core: session creation and JSON round-trip, the event type guard over every event type, the in-memory
  tool registry (register, list, look up, duplicate rejection), approval gate contracts and
  event payloads, and workspace data contracts.
- approval gate (`tests/unit/approval-broker.test.ts`, `tests/unit/agent-approvals.test.ts`):
  broker states `pending`, `approved`, `denied`, `expired` (120 s) and `cancelled`; one atomic
  decision per request; 409 on reuse; session/run/call/tool binding; request fingerprint hidden
  from the view; run cancel and signal abort; the loop emits the exact four-field
  `approval.requested` and three-field `approval.resolved`, maps non-approved statuses to
  `denied`, hides details from events and aborts the run on signal abort.
- agent loop: every state transition. A text answer, a tool call and a second turn, an unknown
  tool, a throwing tool, abort before the first turn, abort during the provider call, abort after
  a tool turn, a provider error, the turn limit, empty input, and the event contract.
- agent loop tool calls: the assistant `toolCalls` message is added before tool results, events
  stay unchanged, text-only answers do not get the field, and `onTranscript` reports the
  assistant toolCalls message and each tool result but not the final answer.
- workspace read tools (`tests/unit/file-tools.test.ts`): `fs_list`, `fs_read` and `fs_search`
  with real temporary folders. Checks strict input schemas, sorted listings, hidden sensitive
  entries and links, the 256 KiB read limit, 64 KiB output cap, list and search caps, UTF-8
  text, binary detection, every sensitive path pattern, traversal, absolute, UNC, NUL and
  symlink rejection, an injected `path.unstable` guard result, cancellation, explicit approval
  for approvable sensitive reads, direct block without a coordinator, and that only the three
  read tools exist.
- workspace tool runs (`tests/integration/workspace-read-runs.test.ts`): a real SSE run with a
  fake provider where the agent calls `fs_list`, `fs_read` and `fs_search`; tool call events,
  stored tool transcript, history restored after a server restart, an unbound session with no
  tools and the S4 event shape, old session rows as plain history, and a real run where
  traversal, denied sensitive, binary, large, absolute and linked reads are all blocked without
  leaking file content in the stream, the provider request or SQLite. It also checks an
  approved sensitive read, expiry after the lifetime, and that keys, `.npmrc` and `.git` never
  ask for approval and never leak content.
- approval routes (`tests/integration/approval-routes.test.ts`): the local token, CORS
  allow-list, no PATCH route, 404 codes, wrong-session isolation, one decision then 409,
  expiry, cancel with `run.aborted`, hard-blocked keys and `.git`, no content in SSE, the
  approval details, the transcript or the provider request, the unbound S4 shape and the
  absence of write and command tools and `/files`, `/commands`, `/changes` routes.
- chat approval card (`tests/unit/chat-approval-card.test.tsx`): `applyApprovalEvent` folds
  requested and resolved events; the card shows the tool, action, path with `dir="auto"`,
  reason, summary and countdown; approve and deny disable while sending and after a decision,
  expiry or streamed denial; 409 refreshes the details; a details failure shows a safe error.
- chat tool activity (`tests/unit/chat-tool-activity.test.tsx`): the chat screen shows
  `tool.call.started` and `tool.call.completed` events with Arabic RTL and English LTR labels,
  output direction `auto`, and success and failure states.
- providers: registry (default `openai`, unknown id, second fake adapter, duplicate id) and the
  OpenAI adapter through a fake transport only. Message, tool, assistant `toolCalls` and tool
  result mapping; plain text, one and several tool calls; 401/403/429/5xx, timeout, network,
  invalid response and abort; no retry; key redaction in errors and console output.
- OS keychain: the Linux Secret Service option is passed on every `Entry`; no file module, no
  static keyring import and no other store value in the adapter; lazy loader; clear failure
  errors with the secret removed.
- provider routes: GET/PUT/DELETE with a fake in-memory secret store; no key in any response,
  SQLite file or log; settings active state; unknown provider and empty key; store failure
  returns 503 and creates no file in `PENGUIN_DATA_DIR`; provider service reads the key only
  when building a provider.
- storage: the migration order (now 1 to 4), a second migration run that changes nothing, a
  failing migration that rolls back, an unknown recorded migration, a write, close, reopen and
  read of sessions, messages and settings, workspace tables and bindings, stored assistant
  tool calls and tool result rows, old rows without tool columns, a duplicate session and a
  message for an unknown session.
- workspace routes: auth on every route, register/list/get/remove, unsafe roots, a root through
  a symbolic link, bind/rebind/unbind, cascade removal, restart persistence, an unbound session
  kept on the S4 routes, and 404 for `/files`, `/commands` and `/changes`.
- local auth: every data route rejects a missing, malformed or wrong token; the token is compared
  through SHA-256 digests with `timingSafeEqual`; responses and SSE errors never echo the token;
  generated tokens use a CSPRNG and are long enough; the production entry binds the constant
  `127.0.0.1`; exact-origin CORS allows only the local Vite and Tauri origins; preflight from an
  allowed origin needs no token; an unknown origin gets 403 without CORS headers.
- run bridge: authenticated SSE events from the agent loop, user and assistant messages saved in
  SQLite, a second active run gets 409, cancel returns 409 when nothing runs, client disconnect
  aborts the run, provider failures send one safe error with no retry and no dummy key, session,
  settings, provider list and key routes make zero provider calls, and a scan of the data folder
  finds no dummy key.
- host client: typed requests, bearer token header, SSE parsing of engine and error events,
  cancel, approval details and decision calls, validation of an invalid approval response,
  error mapping, no retry on failure, and no browser storage writes.
- i18n: Arabic and English keys match, Arabic is the default RTL direction, English is LTR,
  `document.documentElement.lang` and `dir` update, and the choice persists in `penguin.lang`.
- tokens: black and white light/dark values, contrast and CSS custom property parity; the old
  blue accent is gone.
- shell: rendered with jsdom; Arabic RTL default, language and theme switches, `data-theme`,
  theme and language in `localStorage`; connection form; chat sessions, explicit send, cancel,
  errors and no token streaming; provider settings save model and key through the fake host
  client, clear the key input, keep the key out of DOM and browser storage, and never start a
  run; workspace registration and session linking without a run.
- desktop CSP: `default-src 'self'`, no unsafe script, and `connect-src` limited to `'self'` and
  `http://127.0.0.1:8787`.
- server: `GET /health` through Fastify injection; unknown routes return 404.
- server routes: sessions, messages and settings through a real temporary database file.
- licence files: the package `LICENSE`, all eleven platform `LICENSE.third-party.md` files
  (including libdbus notices), the installed platform package notice and the lockfile pins.
- CI workflow: parsed as YAML and checked for the jobs, required commands and the Windows
  installer artifact.

S5.3a has **237 passing tests, 2 skipped and 0 failed in 29 test files** (28 passed files, 1
skipped file). S5.2 had 203 passing and 2 skipped in 25 files; S5.1 had 173 passing and 2 skipped
in 22 files; S4 had 140 passing and 1 skipped in 20 files; S3 had 107 passing and 1 skipped in
15 files; S2 had 53 tests in 8 files; S1 had 23 tests in 5 files. The two skipped tests are Windows-only and skipped on Linux: the real NTFS
junction test in `tests/unit/path-guard.test.ts` and
`tests/integration/os-keychain.windows.test.ts`. Both pass in the Windows CI jobs, and a skipped
test is not counted as a pass.

### Linux without Secret Service

A manual check on Node 22.24.0 in a container with no D-Bus and no Secret Service called the
built `createOsKeychainSecretStore().set`. It failed with `SecretStoreError` code
`secret_store.unavailable` (`Platform failure: DBus error: ...`), did not fall back, and created
no file. The unit tests run with a fake keyring module; no test needs a real Secret Service.

A manual S4 runtime check started `node apps/server/dist/index.js` on `127.0.0.1:8899` with a
temporary data folder and a dummy `PENGUIN_ENGINE_TOKEN`. `GET /health` without a token returned
401, with the token returned 200, and `POST /sessions` with the token returned 201. The log
contained no token.

The S5.3a container result matches S4 and S5.2: `pnpm test:e2e` cannot start Chromium because
`libglib-2.0.so.0` is missing. The `e2e` CI job runs the Playwright test on Ubuntu. The new
workspace tool tests use temporary folders and a fake provider only; no network call, real key
or paid service is involved.

The Playwright browser test is separate. It is not part of `pnpm test` (see
`docs/decisions/0009-e2e-outside-default-test.md`).

## Browser end-to-end test

`tests/e2e/shell.spec.ts` starts the Vite dev server on port 4173 and checks, without a running
host:

1. the page opens in Arabic with `lang="ar"` and `dir="rtl"`, with the Conversation, Sessions and
   local host connection headings visible;
2. switching language sets `lang="en"`, `dir="ltr"` and the English headings;
3. the theme button changes `data-theme` on the page root;
4. the Provider settings navigation shows the settings screen and the connection prompt.

### Normal Ubuntu or Windows machine

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm test:e2e
```

On a normal Ubuntu machine, or in CI, install the system libraries too:

```bash
sudo pnpm exec playwright install --with-deps chromium
```

On Windows, `pnpm exec playwright install chromium` is enough. WebView2 is not used by Playwright.

### S1 and S3 container results

The browser cannot start in these containers because there are no GUI shared libraries and no
root access. The S1 results were:

| Command                                             | Exit code | Result                                         |
| --------------------------------------------------- | --------- | ---------------------------------------------- |
| `pnpm exec playwright install chromium`             | 0         | Chromium downloaded                            |
| `pnpm exec playwright install --with-deps chromium` | 1         | `sudo: The "no new privileges" flag is set...` |
| `pnpm test:e2e`                                     | 1         | Chromium launch failed                         |

`ldd` on the Chromium headless shell reports 20 missing libraries:

```
libglib-2.0.so.0, libgobject-2.0.so.0, libnspr4.so, libnss3.so, libnssutil3.so,
libgio-2.0.so.0, libatk-1.0.so.0, libatk-bridge-2.0.so.0, libdbus-1.so.3, libX11.so.6,
libXcomposite.so.1, libXdamage.so.1, libXext.so.6, libXfixes.so.3, libXrandr.so.2,
libgbm.so.1, libxcb.so.1, libxkbcommon.so.0, libasound.so.2, libatspi.so.0
```

The S3 container had the same limit: `pnpm test:e2e` exited 1 because Chromium could not load
`libglib-2.0.so.0`.

### S4 container result

In the S4 container, `pnpm exec playwright install chromium` exited 0 and downloaded Chrome for
Testing and the headless shell. `pnpm test:e2e` exited 1: the web server started, then the
browser failed to launch with `error while loading shared libraries: libglib-2.0.so.0: cannot
open shared object file`. `pnpm exec playwright install --with-deps chromium` cannot install
system packages here because sudo has the `no new privileges` flag. The updated S4 spec is
therefore **unexecuted here** and is not counted as a pass; the `e2e` CI job runs it on Ubuntu.

## Rules

- Tests never execute generated code.
- No test downloads a model.
- No test calls a paid service, OpenAI or any external API. Provider tests and S4 run-bridge
  tests inject a fake transport or fake provider and use dummy keys.
- No real API key or local auth token is in the repository, CI, a test, HTML, a browser bundle or
  an environment file.
- The only real OS keychain test runs on Windows CI and uses a test-only account and dummy value.
