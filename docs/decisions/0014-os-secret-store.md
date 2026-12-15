# 0014 — OS secret store only, with Linux Secret Service pinned

**Status:** accepted (S3)

## Decision

Provider API keys live only in the operating system keychain through
`@napi-rs/keyring@2.1.3` (MIT), a dependency of `apps/server` only:

- **Windows:** Windows Credential Manager.
- **macOS:** Keychain.
- **Linux:** Secret Service only (gnome-keyring, KWallet or equivalent).

The service name is `ai.penguin.desktop`. Secret entry names are `provider.<id>.apiKey`, starting
with `provider.openai.apiKey`.

### Ports and adapters

- `packages/core/src/secrets.ts` declares the `SecretStore` port with `get`, `set` and `delete`.
  The core package knows no keychain, no file and no Node module.
- `apps/server/src/secrets/os-keychain.ts` implements it. It imports no file module and has no
  fallback. When the store fails, the operation fails with a clear `SecretStoreError` whose
  code is `secret_store.unavailable` or `secret_store.failed`.
- `apps/server/src/providers/provider-service.ts` connects settings and the key. The key is read
  only when a provider is actually built. No global variable, temporary file or setting keeps
  it.
- `apps/server/src/routes-providers.ts` exposes the local routes:
  `GET /providers` (supported ids, `configured: true|false`, active `provider.id` and
  `provider.model`, never a key), `PUT /providers/:id/key` and `DELETE /providers/:id/key`.

### Linux Secret Service is mandatory

`@napi-rs/keyring` selects Secret Service by default on Linux and silently falls back to the
kernel `keyutils` store when Secret Service is missing. The kernel store loses entries on reboot,
so S3 does not allow that fallback.

- Every `Entry` is created by one function, `createKeyringEntry`, which always passes the
  explicit option `{ linux: { store: 'secret-service' } }`.
- `createKeyringEntryOptions()` is the only option builder and returns only that option.
- No code in the adapter names or selects another store.
- If Secret Service is missing, D-Bus is unavailable or the store is locked, the operation fails
  with a clear error. The key is not written anywhere else.
- A unit test checks that every `Entry` construction receives exactly the pinned option and that
  the adapter source has no file module, no static keyring import and no other store value.

Verified on 2026-12-15 with Node 22.24.0 on a Linux container with no D-Bus session and no
Secret Service: `set` failed with `secret_store.unavailable` and the message
`OS secret store is unavailable: Error: Platform failure: DBus error: ...`; no fallback store
was used and no file was created.

### Lazy loading and CI

- The native binding loads through a dynamic import on the first key operation. It is not loaded
  at app start or when the service module is imported. A load failure gives a clear error and
  does not stop the window from starting.
- Windows CI checks that `pnpm-lock.yaml` pins `@napi-rs/keyring-win32-x64-msvc@2.1.3`, checks
  that `VCRUNTIME140.dll` and `ucrtbase.dll` exist, and runs
  `tests/integration/os-keychain.windows.test.ts`. That test loads the real binding and sets,
  reads and deletes a dummy non-secret value under a test-only account in Windows Credential
  Manager. On Linux the test is skipped, not counted as a pass.
- The Tauri installer does not bundle the Node host or the native package in S3, so installing
  the desktop app is unaffected.

## Security rules

- No key in SQLite, settings, `.env`, logs, errors or events. Tests read the SQLite files and
  check that the dummy key is absent.
- No API response returns a key. `GET /providers` returns only `configured`.
- A store failure writes no file. A route test sets `PENGUIN_DATA_DIR` to an empty folder, makes
  the fake store fail, and checks that the folder stays empty.
- Store errors are wrapped and messages are redacted. The route error response never echoes the
  request body or the key.
- Tests use a fake in-memory store and dummy values. No test calls a paid service or uses a real
  key.

## Licences

`@napi-rs/keyring@2.1.3` is MIT, but its platform binaries include statically linked Rust crates
and, on Linux, libdbus 1.14.4 (`AFL-2.1 OR GPL-2.0-or-later`, used under AFL-2.1). The project
keeps the package `LICENSE` and every Windows, Linux and macOS `LICENSE.third-party.md` under
`docs/licenses/napi-rs-keyring/` and summarises them in `docs/licenses/napi-rs-keyring.md`. The
licence test checks the repository files, the installed platform package and the lockfile.

## Alternatives rejected

- **A plain file in the data directory:** another file to protect and easy to copy or leak.
  Rejected by the brief and not implemented.
- **Environment variables or settings:** they leak through process state, logs and databases and
  are not a secret store. Rejected.
- **Linux `keyutils`:** entries are lost on reboot. Rejected; Secret Service is pinned.
- **A silent fallback to a file when the store fails:** defeats the OS store rule. Rejected.

## Consequences

- Linux needs a working Secret Service and D-Bus session. Without them the engine works but key
  operations fail clearly.
- Windows needs the Visual C++ runtime for the Node host; the Windows CI job checks it and the
  credential store smoke test before the installer build.
- The settings table holds only `provider.id` and `provider.model`. No database migration is
  needed.
