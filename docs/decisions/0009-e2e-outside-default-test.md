# 0009 — Playwright e2e is a separate command

**Status:** accepted (S1)

## Decision

`pnpm test` runs Vitest unit and integration tests only. The Playwright test lives in
`tests/e2e` and runs with `pnpm test:e2e`.

## Why

- Playwright needs a browser binary that is not an npm dependency and not needed for the server,
  core or token tests.
- `pnpm test` must work after `pnpm install` alone, including in CI without a browser download.
- The browser test covers layout and the theme switch in a real engine.

## Alternatives rejected

- **Include Playwright in `pnpm test`:** makes the default test command fail on a clean machine
  without browsers.
- **No e2e test at all:** loses the only real-browser check of the shell.

## Consequences

CI does not run e2e in S1. The browser test is documented and can be added to CI later with a
Chromium install step. In the container used to build S1, Chromium could not start because 20 GUI
shared libraries are missing, starting with `libglib-2.0.so.0`; that is an environment limit, not
a test result. The exact list and the commands for a normal machine are in
`docs/testing.md`.
