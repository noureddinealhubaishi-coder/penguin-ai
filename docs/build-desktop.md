# Desktop build

The desktop app is a Tauri 2 window. Its frontend is built by Vite, then Rust compiles the window
and bundles it.

`apps/desktop/src-tauri/tauri.conf.json` uses `"targets": "all"`. On Windows that produces both an
MSI and an NSIS setup program. The `beforeBuildCommand` (`pnpm build`) builds the frontend first.

S4 keeps the Node host as a manual local process; the installer does not embed it. The Tauri
CSP allows `connect-src 'self' http://127.0.0.1:8787` so the window can reach the local host
and its SSE stream. Other remote network destinations stay blocked by `default-src 'self'`.

## Linux

The build needs development headers for GLib, GTK 3, WebKitGTK 4.1 and librsvg. A normal desktop
Ubuntu 24.04 installation does not include the development packages.

Run this as a user with root access:

```bash
sudo apt-get update
sudo apt-get install -y \
  build-essential \
  pkg-config \
  curl wget file \
  libglib2.0-dev \
  libgtk-3-dev \
  libwebkit2gtk-4.1-dev \
  librsvg2-dev \
  libayatana-appindicator3-dev \
  libsoup-3.0-dev \
  libssl-dev \
  libxdo-dev
```

Then:

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm check:tauri-config
pnpm desktop:build
```

Output directories:

- `apps/desktop/src-tauri/target/release/bundle/deb/*.deb`
- `apps/desktop/src-tauri/target/release/bundle/rpm/*.rpm`
- `apps/desktop/src-tauri/target/release/bundle/appimage/*.AppImage`

### The exact Linux failure in the S1 container

The container has no root access and no GUI development libraries. `pnpm desktop:build` stops
while compiling `glib-sys v0.22.11`:

```
error: failed to run custom build command for `glib-sys v0.22.11`
Package 'glib-2.0', required by 'virtual:world', not found
The system library `glib-2.0` required by crate `glib-sys` was not found.
The file `glib-2.0.pc` needs to be installed and the PKG_CONFIG_PATH environment variable must contain its parent directory.
```

`pnpm --filter @penguin/desktop exec tauri info` also reports:

```
✘ webkit2gtk-4.1: not installed
✘ rsvg2: not installed
```

No installer exists in `target/release/bundle` after this failure.

## Windows (first target)

### Prerequisites

1. Windows 10/11 x64.
2. **Visual Studio 2022 Build Tools** with the **Desktop development with C++** workload. Include
   the MSVC v143 compiler and a Windows 10 or 11 SDK.
3. **Rust** from [rustup](https://rustup.rs): install the
   `stable-x86_64-pc-windows-msvc` toolchain. Do not use the GNU toolchain.
4. **WebView2 Runtime** (Evergreen). Current Windows 10 and 11 include it. Install it from
   Microsoft if it is missing.
5. **Node.js 22.24.0** and **pnpm 12.29.0** through Corepack.
6. No API key and no account.

Check Rust:

```powershell
rustup show
cargo -V
```

The default host must be `x86_64-pc-windows-msvc`.

### Build commands

Run in PowerShell from the repository root:

```powershell
corepack enable
pnpm install --frozen-lockfile
pnpm check:tauri-config
pnpm desktop:build
```

`pnpm desktop:build` runs the frontend build, compiles Rust in release mode and bundles the app.
The first build takes several minutes and downloads the WiX and NSIS tools.

### Outputs

- MSI: `apps/desktop/src-tauri/target/release/bundle/msi/*.msi`
- NSIS: `apps/desktop/src-tauri/target/release/bundle/nsis/*.exe`

The GitHub Actions job `desktop-windows` runs these steps on `windows-latest` and uploads both
files as the artifact `penguin-ai-windows-installers`.

The Windows build is **unverified**: no Windows machine or GitHub Actions run was available for
this phase. Run the job once on GitHub, or run the commands above on Windows, before calling the
installer tested.

### Signing

The build is unsigned. Windows SmartScreen will warn about an unknown publisher. Code signing
needs a certificate and is an owner decision.
