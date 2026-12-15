# Dependencies and licences

All direct dependencies are free for commercial use. None has a commercial restriction. The
project uses MIT, Apache-2.0, ISC or a dual MIT/Apache-2.0 licence for direct dependencies.

## Runtime and toolchain

| Tool          | Version | Licence           | Why                            |
| ------------- | ------- | ----------------- | ------------------------------ |
| Node.js       | 22.24.0 | MIT               | JavaScript runtime             |
| pnpm          | 12.29.0 | MIT               | Workspace package manager      |
| Rust (stable) | 1.100.1 | MIT OR Apache-2.0 | Tauri desktop build            |
| TypeScript    | 5.9.3   | Apache-2.0        | Type checking and server build |

TypeScript 7.0.2 is the newest major release at the time of writing. S1 requires TypeScript 5.x,
so the repository pins 5.9.3. See `docs/decisions/0007-typescript-5x.md`.

## Node.js direct dependencies

| Package                     | Version | Licence           | Needed for                            |
| --------------------------- | ------- | ----------------- | ------------------------------------- |
| `react`                     | 19.3.1  | MIT               | UI runtime                            |
| `react-dom`                 | 19.3.1  | MIT               | Browser and desktop renderer          |
| `@types/react`              | 19.3.3  | MIT               | React types                           |
| `@types/react-dom`          | 19.3.0  | MIT               | React DOM types                       |
| `@radix-ui/react-separator` | 1.2.3   | MIT               | Accessible separators in `Panel`      |
| `tailwindcss`               | 4.3.5   | MIT               | Utility CSS and design tokens         |
| `@tailwindcss/vite`         | 4.3.5   | MIT               | Tailwind Vite plugin                  |
| `vite`                      | 8.4.2   | MIT               | Dev server and production bundling    |
| `@vitejs/plugin-react`      | 6.3.1   | MIT               | React transform for Vite              |
| `fastify`                   | 5.12.9  | MIT               | Local engine HTTP host                |
| `@napi-rs/keyring`          | 2.1.3   | MIT (main)        | OS keychain for provider API keys     |
| `tsx`                       | 4.23.16 | MIT               | Run the server from TypeScript in dev |
| `@types/node`               | 22.20.8 | MIT               | Node types                            |
| `vitest`                    | 5.1.2   | MIT               | Unit and integration test runner      |
| `jsdom`                     | 31.3.0  | MIT               | DOM environment for the shell test    |
| `@testing-library/react`    | 16.3.3  | MIT               | Render and query the shell in tests   |
| `@playwright/test`          | 1.66.0  | Apache-2.0        | Browser end-to-end test               |
| `eslint`                    | 10.17.0 | MIT               | Linter                                |
| `@eslint/js`                | 10.0.1  | MIT               | ESLint recommended rules              |
| `typescript-eslint`         | 8.75.0  | MIT               | TypeScript rules                      |
| `eslint-plugin-react-hooks` | 7.1.1   | MIT               | Hooks rules                           |
| `globals`                   | 17.15.0 | MIT               | Browser and Node globals              |
| `prettier`                  | 3.10.3  | MIT               | Formatter                             |
| `turbo`                     | 2.11.14 | MIT               | Task runner and cache                 |
| `@tauri-apps/cli`           | 2.13.1  | Apache-2.0 OR MIT | Tauri build and dev commands          |
| `ajv`                       | 8.20.0  | MIT               | Validate the Tauri config schema      |
| `yaml`                      | 2.9.1   | ISC               | Parse the CI workflow in a test       |

S4 adds no npm dependency. The run bridge uses Fastify and Node built-ins, the UI uses the
existing React, Tailwind and Radix packages, and the SSE client uses the built-in `fetch` and
`ReadableStream`. OpenAI calls still go only through the S3 provider adapter and its injectable
transport.

## Local storage

The local database adds **no npm package**. It uses the `node:sqlite` module that ships inside
Node.js (`DatabaseSync`). Node.js is MIT licensed and its bundled SQLite library is in the public
domain, so there is no new commercial restriction and no new notice to add to this list. The
minimum Node.js version is 22.13.0, the first 22.x release where `node:sqlite` needs no flag.

The alternatives were checked before the choice, with their prebuilt binaries:

| Option                  | Licence       | Windows and Linux artefacts                                                                                                                                        | Why it was not chosen                                             |
| ----------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `node:sqlite`           | MIT (Node.js) | None: part of the runtime.                                                                                                                                         | Chosen. No native addon in the Windows installer.                 |
| `better-sqlite3@13.2.0` | MIT           | N-API prebuilds in the npm tarball for `win32-x64`, `win32-arm64`, `linux-x64`, `linux-arm64`, `linuxmusl-*`, `darwin-*`. The latest GitHub release has no assets. | Adds a native binary and a per-platform file to ship and audit.   |
| `sql.js` (wasm)         | MIT           | None.                                                                                                                                                              | Keeps the database in memory and needs a manual export to a file. |
| `sqlite3`               | BSD-3-Clause  | Native addon.                                                                                                                                                      | Its own README marks it deprecated and unmaintained.              |

See `docs/decisions/0012-sqlite-local-store.md` for the evidence.

## OS keychain (`@napi-rs/keyring@2.1.3`)

The provider layer adds one native package, and only to `apps/server`. Its main package is MIT
and ships a `LICENSE`. Each platform package carries a generated `LICENSE.third-party.md` for
the statically linked Rust crates. MIT alone is not the full notice set:

- Windows packages add ISC (`libloading`), Unlicense OR MIT (`aho-corasick`, `byteorder`,
  `memchr`), and Unicode-3.0 with MIT/Apache-2.0 (`unicode-ident`), across 54 Rust crates.
- macOS packages add ISC (`libloading`), Unlicense OR MIT (`memchr`), and Unicode-3.0 with
  MIT/Apache-2.0 (`unicode-ident`), across 38 Rust crates.
- Linux packages add ISC (`libloading`), BSD-3-Clause (`subtle`), Unlicense OR MIT (`memchr`),
  Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT (`rustix`, `linux-raw-sys`), and
  Unicode-3.0 with MIT/Apache-2.0 (`unicode-ident`). They also embed libdbus 1.14.4, licensed
  `AFL-2.1 OR GPL-2.0-or-later`; the project uses the permissive AFL-2.1 option and keeps the
  libdbus copyright notices and licence text.

The package `LICENSE` and every Windows, Linux and macOS platform `LICENSE.third-party.md` are
kept under `docs/licenses/napi-rs-keyring/`. The summary is
[`docs/licenses/napi-rs-keyring.md`](licenses/napi-rs-keyring.md). When a platform installer is
shipped, it must carry the notices for the platform binary inside it. The OpenAI adapter adds no
SDK dependency: it uses the `fetch` built into Node 22.

Runtime requirements: Windows uses system libraries including `advapi32` and needs the Visual
C++ 2015-2022 runtime (`VCRUNTIME140.dll` and UCRT); Linux needs glibc/libdl/libgcc_s/libpthread/
librt plus a running D-Bus session and Secret Service and does not need `libsecret` or `libdbus`
as system libraries; macOS uses the Security and CoreFoundation frameworks.

See `docs/decisions/0014-os-secret-store.md`.

## Rust direct dependencies

| Crate         | Version | Licence           | Needed for                          |
| ------------- | ------- | ----------------- | ----------------------------------- |
| `tauri`       | 2.13.1  | Apache-2.0 OR MIT | Desktop window                      |
| `tauri-build` | 2.8.1   | Apache-2.0 OR MIT | Build script and context generation |

`config/tauri.schema.json` is the published Tauri 2 config schema, vendored for offline
validation. It comes from the Tauri project under Apache-2.0 OR MIT.

## Licence audit of the resolved Rust tree

`cargo metadata` resolves 378 crates (`penguin-desktop` itself has no licence field). Most are
plain MIT, Apache-2.0 or a dual MIT/Apache-2.0 choice. The following licences are not in the plain
MIT/Apache-2.0/BSD/ISC/Zlib set:

| Licence                                                                                                                                                                 | Crates                                                                                                                                                                          | What it allows                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unicode-3.0                                                                                                                                                             | `icu_*` 2.4.0 (7), `litemap`, `potential_utf`, `tinystr`, `writeable`, `yoke`, `yoke-derive`, `zerofrom`, `zerofrom-derive`, `zerotrie`, `zerovec`, `zerovec-derive` (18 total) | Permissive Unicode licence. Allows commercial use and modification; keep the copyright and licence notice.                                                                 |
| MPL-2.0                                                                                                                                                                 | `cssparser` 0.38.0, `cssparser-macros` 0.7.1, `dtoa-short` 0.3.5, `option-ext` 0.2.0, `selectors` 0.41.0                                                                        | File-level copyleft. Commercial use is allowed. If you modify those files, you must publish the modified files under MPL-2.0. Linking with the rest of the app is allowed. |
| Unlicense OR MIT                                                                                                                                                        | `aho-corasick`, `byteorder`, `memchr`, `winapi-util`                                                                                                                            | Public domain (Unlicense) or MIT. Choose either.                                                                                                                           |
| Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT                                                                                                                     | `wasi`, `wasip2`, `wit-bindgen`                                                                                                                                                 | Permissive; the LLVM exception removes the patent-termination concern for LLVM-derived code.                                                                               |
| Apache-2.0 WITH LLVM-exception                                                                                                                                          | `target-lexicon` 0.13.5                                                                                                                                                         | Permissive with the LLVM exception.                                                                                                                                        |
| CC0-1.0 OR MIT-0 OR Apache-2.0                                                                                                                                          | `dunce` 1.0.5                                                                                                                                                                   | Public-domain dedication or a zero-condition MIT variant.                                                                                                                  |
| MIT OR Apache-2.0 OR LGPL-2.1-or-later                                                                                                                                  | `r-efi` 5.3.0, 7.2.0                                                                                                                                                            | Choose MIT or Apache-2.0; the LGPL option is not needed.                                                                                                                   |
| (MIT OR Apache-2.0) AND Unicode-3.0                                                                                                                                     | `unicode-ident` 1.0.27                                                                                                                                                          | Both apply; both are permissive with notices.                                                                                                                              |
| BSD-3-Clause AND MIT, BSD-3-Clause/MIT, Apache-2.0 AND MIT, Apache-2.0/MIT, BSD-3-Clause OR MIT OR Apache-2.0, MIT/Apache-2.0, Unlicense/MIT, 0BSD OR MIT OR Apache-2.0 | assorted crates (see below)                                                                                                                                                     | All permissive; comply with every licence listed in the conjunction.                                                                                                       |

Full groups from `cargo metadata`:

- BSD-3-Clause (2), Zlib (2), Apache-2.0 (2), ISC (1) — plain permissive.
- `brotli` (BSD-3-Clause AND MIT), `brotli-decompressor` (BSD-3-Clause/MIT), `dpi`
  (Apache-2.0 AND MIT), `fnv` (Apache-2.0/MIT), `adler2` (0BSD OR MIT OR Apache-2.0).
- `num_enum` and `num_enum_derive` (BSD-3-Clause OR MIT OR Apache-2.0), `miniz_oxide` 0.8.9 and
  0.9.1 (MIT OR Zlib OR Apache-2.0), `raw-window-handle` and `static_vcruntime`
  (MIT OR Apache-2.0 OR Zlib), `same-file` and `walkdir` (Unlicense/MIT), `cesu8`, `dbus` and
  `libdbus-sys` (Apache-2.0/MIT), `foreign-types*`, `ident_case`, `jni`, `json-patch`,
  `version_check`, `winapi*` (MIT/Apache-2.0), `objc2-*` 0.3.2 (Zlib OR Apache-2.0 OR MIT),
  `dispatch2` (Zlib OR Apache-2.0 OR MIT).

No GPL-only, AGPL, SSPL, BUSL or Commons Clause crate is in the lockfile. MPL-2.0 is commercially
usable and applies per file.

The pnpm lockfile holds the full Node.js tree. Every direct Node.js package above is MIT,
Apache-2.0 or ISC. No package in the tree is marked with a commercial restriction.

## Licence decisions for the owner

1. **The project licence is not chosen.** There is no `LICENSE` file. All code is private and
   "all rights reserved" by default. Choose a licence before publication.
2. **MPL-2.0 is in the desktop dependency tree** through five CSS parser crates. Decide whether
   file-level copyleft is acceptable. If not, the Tauri/WebKit stack must change, which is a large
   change. If accepted, keep the licence notices and publish any modification to those files.
3. **Playwright is Apache-2.0.** Apache-2.0 requires keeping the `NOTICE` file from the package
   and stating changes. The package is a development dependency and is not shipped in the app.
   Decide whether to add the notice to the repository when Playwright becomes a CI dependency.
4. **Unicode-3.0 notices** must stay with the ICU crates in any binary distribution. Check the
   generated installer notices before release.

## Supply chain

- `pnpm-workspace.yaml` allows build scripts only for `esbuild` (needed by the Vite/Vitest
  toolchain). All other install scripts stay blocked.
- pnpm's minimum release age policy is active; fresh releases are listed in
  `minimumReleaseAgeExclude`.
- No dependency sends telemetry. Turborepo telemetry is disabled in CI with
  `TURBO_TELEMETRY_DISABLED=1`.
- `@napi-rs/keyring` ships prebuilt N-API binaries and has no install or postinstall script, so
  no new entry is needed in `allowBuilds`.
