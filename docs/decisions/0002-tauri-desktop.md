# 0002 — Tauri 2 for the desktop shell

**Status:** accepted (S1)

## Decision

Use Tauri 2 with a React 19 + TypeScript + Vite frontend for `apps/desktop`. The window loads
the same `AppShell` as the browser build.

## Why

- Tauri uses the operating system webview, so the installer and runtime stay small.
- It ships a real window, tray-free by default, and closes cleanly without custom Rust code.
- Apache-2.0 OR MIT. No account and no paid service.
- Windows is supported first, with MSI and NSIS bundle targets available.

## Alternatives rejected

- **Electron:** large bundled Chromium runtime and larger installers. Not needed for S1.
- **A plain browser-only app:** the owner asked for a desktop application with a window.
- **Native Windows UI (WinUI):** would duplicate the UI work and break the shared React UI rule.

## Consequences

Linux development needs system libraries (`webkit2gtk-4.1`, GTK 3, librsvg). A container without
them cannot complete `pnpm tauri build`. The repo documents this instead of pretending the build
works.
