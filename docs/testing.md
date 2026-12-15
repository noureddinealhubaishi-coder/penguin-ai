# Testing

## Default tests

`pnpm test` runs Vitest against `tests/unit` and `tests/integration`. It needs no browser and no
network.

```bash
pnpm test
pnpm vitest run tests/unit/core.test.ts
pnpm vitest run -t "switches theme"
```

What the tests cover:

- core: session creation and JSON round-trip, the event type guard over all twelve event types,
  and the in-memory tool registry (register, list, look up, duplicate rejection).
- agent loop: every state transition. A text answer, a tool call and a second turn, an unknown
  tool, a throwing tool, abort before the first turn, abort during the provider call, abort after
  a tool turn, a provider error, the turn limit, empty input, and the event contract.
- agent loop tool calls: the assistant `toolCalls` message is added before tool results, events
  stay unchanged, and text-only answers do not get the field.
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
- storage: the migration order, a second migration run that changes nothing, a failing migration
  that rolls back, an unknown recorded migration, a write, close, reopen and read of sessions,
  messages and settings, a duplicate session and a message for an unknown session.
- tokens: colour, spacing and typography values exist and match `tokens.css`.
- shell: rendered with jsdom; panels, empty state, theme switch, `data-theme`, `localStorage`.
- server: `GET /health` through Fastify injection; unknown routes return 404.
- server routes: sessions, messages and settings through a real temporary database file.
- licence files: the package `LICENSE`, all eleven platform `LICENSE.third-party.md` files
  (including libdbus notices), the installed platform package notice and the lockfile pins.
- CI workflow: parsed as YAML and checked for the jobs, required commands and the Windows
  installer artifact.

S3 has 107 passing tests and 1 skipped Windows-only test in 15 files. S2 had 53 tests in 8 files.
S1 had 23 tests in 5 files. The skipped test is `tests/integration/os-keychain.windows.test.ts`;
it runs on Windows CI with a dummy value and is skipped clearly on Linux, not counted as a pass.

### Linux without Secret Service

A manual check on Node 22.24.0 in a container with no D-Bus and no Secret Service called the
built `createOsKeychainSecretStore().set`. It failed with `SecretStoreError` code
`secret_store.unavailable` (`Platform failure: DBus error: ...`), did not fall back, and created
no file. The unit tests run with a fake keyring module; no test needs a real Secret Service.

The Playwright browser test is separate. It is not part of `pnpm test` (see
`docs/decisions/0009-e2e-outside-default-test.md`).

## Browser end-to-end test

`tests/e2e/shell.spec.ts` starts the Vite dev server on port 4173 and checks:

1. the app bar, Sessions heading and "No sessions yet" are visible;
2. clicking the theme button changes `data-theme` on the page root.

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

### S1 container result

The browser cannot start here because the container has no GUI shared libraries and no root
access. Exact results:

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

The spec is therefore **unexecuted**. The same checks were run by hand in a cloud browser at
1280×800, 1440×900 and 1920×1080 in light and dark. In those views the app footer stayed at the
bottom, the document had no scrollbar, and the theme choice survived a reload. At 900×600 the main
area scrolled and the footer stayed fixed. These manual checks are not the Playwright test and are
not counted as a pass for it.

### S3 container result

The S3 container has the same limit: `pnpm exec playwright install chromium` exits 0,
`pnpm exec playwright install --with-deps chromium` exits 1 (`sudo: The "no new privileges"
flag is set`), and `pnpm test:e2e` exits 1 because Chromium cannot load `libglib-2.0.so.0`.
This is not counted as a pass; the `e2e` CI job runs the test on Ubuntu.

## Rules

- Tests never execute generated code.
- No test downloads a model.
- No test calls a paid service, OpenAI or any external API. Provider tests inject a fake
  transport and use dummy keys.
- No real API key is in the repository, CI, a test or an environment file.
- The only real OS keychain test runs on Windows CI and uses a test-only account and dummy value.
