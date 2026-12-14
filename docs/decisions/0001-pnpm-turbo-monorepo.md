# 0001 — pnpm workspaces with Turborepo

**Status:** accepted (S1)

## Decision

Use pnpm workspaces (`pnpm-workspace.yaml`) for the monorepo and Turborepo for task running and
caching. Packages are `apps/*` and `packages/*`, all private.

## Why

- pnpm links workspace packages and gives a strict, reproducible lockfile.
- Turborepo runs `build` and `typecheck` per package and caches results; its config is small.
- Both are free and MIT licensed.

## Alternatives rejected

- **npm workspaces alone:** slower installs, weaker workspace protocol and filtering.
- **Nx:** powerful but adds a large plugin surface that S1 does not need.
- **Single package with folders:** the owner requires real workspace boundaries so the engine and
  UI cannot quietly import each other.
