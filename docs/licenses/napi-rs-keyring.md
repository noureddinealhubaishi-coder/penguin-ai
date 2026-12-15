# `@napi-rs/keyring@2.1.3` licence review

`@napi-rs/keyring` is the only native dependency added in S3. It is a dependency of
`apps/server` only, not of the Vite builds or the Tauri shell. The main package and every
Windows, Linux and macOS platform package were checked from the published 2.1.3 npm tarballs.

## Main package

| Package                  | Licence | Licence file                         |
| ------------------------ | ------- | ------------------------------------ |
| `@napi-rs/keyring@2.1.3` | MIT     | [`LICENSE`](napi-rs-keyring/LICENSE) |

The main package ships `index.js`, `index.d.ts`, `keytar.js`, `keytar.d.ts` and `LICENSE`. It has
no install script or postinstall script; the native binding is a prebuilt N-API `.node` file in a
platform package.

## Platform packages and third-party notices

Each platform package carries a generated `LICENSE.third-party.md` with the Rust crate table,
the licence texts and the copyright notices. The files are copied unchanged from the 2.1.3
tarballs:

| Platform package                       | File                                                                                                       |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `@napi-rs/keyring-win32-x64-msvc`      | [`win32-x64-msvc/LICENSE.third-party.md`](napi-rs-keyring/win32-x64-msvc/LICENSE.third-party.md)           |
| `@napi-rs/keyring-win32-arm64-msvc`    | [`win32-arm64-msvc/LICENSE.third-party.md`](napi-rs-keyring/win32-arm64-msvc/LICENSE.third-party.md)       |
| `@napi-rs/keyring-win32-ia32-msvc`     | [`win32-ia32-msvc/LICENSE.third-party.md`](napi-rs-keyring/win32-ia32-msvc/LICENSE.third-party.md)         |
| `@napi-rs/keyring-darwin-x64`          | [`darwin-x64/LICENSE.third-party.md`](napi-rs-keyring/darwin-x64/LICENSE.third-party.md)                   |
| `@napi-rs/keyring-darwin-arm64`        | [`darwin-arm64/LICENSE.third-party.md`](napi-rs-keyring/darwin-arm64/LICENSE.third-party.md)               |
| `@napi-rs/keyring-linux-x64-gnu`       | [`linux-x64-gnu/LICENSE.third-party.md`](napi-rs-keyring/linux-x64-gnu/LICENSE.third-party.md)             |
| `@napi-rs/keyring-linux-x64-musl`      | [`linux-x64-musl/LICENSE.third-party.md`](napi-rs-keyring/linux-x64-musl/LICENSE.third-party.md)           |
| `@napi-rs/keyring-linux-arm64-gnu`     | [`linux-arm64-gnu/LICENSE.third-party.md`](napi-rs-keyring/linux-arm64-gnu/LICENSE.third-party.md)         |
| `@napi-rs/keyring-linux-arm64-musl`    | [`linux-arm64-musl/LICENSE.third-party.md`](napi-rs-keyring/linux-arm64-musl/LICENSE.third-party.md)       |
| `@napi-rs/keyring-linux-arm-gnueabihf` | [`linux-arm-gnueabihf/LICENSE.third-party.md`](napi-rs-keyring/linux-arm-gnueabihf/LICENSE.third-party.md) |
| `@napi-rs/keyring-linux-riscv64-gnu`   | [`linux-riscv64-gnu/LICENSE.third-party.md`](napi-rs-keyring/linux-riscv64-gnu/LICENSE.third-party.md)     |

MIT alone does not cover the statically linked Rust crates. The platform notices include these
additional licences:

- **Windows:** 54 Rust crates. Extra licences: ISC (`libloading`), Unlicense OR MIT
  (`aho-corasick`, `byteorder`, `memchr`), and Unicode-3.0 with MIT/Apache-2.0
  (`unicode-ident`).
- **macOS:** 38 Rust crates. Extra licences: ISC (`libloading`), Unlicense OR MIT (`memchr`), and
  Unicode-3.0 with MIT/Apache-2.0 (`unicode-ident`).
- **Linux:** 105 Rust crates for x64 and arm64, 103 for arm and riscv64. Extra licences: ISC
  (`libloading`), BSD-3-Clause (`subtle`), Unlicense OR MIT (`memchr`),
  Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT (`rustix`, `linux-raw-sys`), and
  Unicode-3.0 with MIT/Apache-2.0 (`unicode-ident`).

### Linux libdbus notices

The Linux binaries embed **libdbus 1.14.4**, a C library built statically by `libdbus-sys`. Its
licence is `AFL-2.1 OR GPL-2.0-or-later`. The project uses the permissive AFL-2.1 option and
keeps the copyright notices and the full licence texts in each Linux
`LICENSE.third-party.md` file, including the libdbus section and its notices. Do not remove or
rewrite those notices.

## Runtime requirements

- **Windows:** uses Windows system libraries including `advapi32` (Credential Manager). The
  Node host needs the Visual C++ 2015-2022 runtime (`VCRUNTIME140.dll` and UCRT). CI checks
  both DLLs before the Windows credential store smoke test.
- **Linux:** the binary does not need `libsecret` or `libdbus` installed as system libraries. It
  needs glibc/libdl/libgcc_s/libpthread/librt, plus a running D-Bus session and a Secret Service
  provider (`gnome-keyring`, KWallet or equivalent). The adapter pins Secret Service and fails
  when it is absent.
- **macOS:** uses the system Security and CoreFoundation frameworks.

## Shipping rule

When a platform installer is distributed, ship the licence texts that match the platform binary
that is actually present. The repository keeps all Windows, Linux and macOS texts under
`docs/licenses/napi-rs-keyring/`; `tests/unit/license-files.test.ts` checks that the files exist
and that the installed platform package has its notice.
