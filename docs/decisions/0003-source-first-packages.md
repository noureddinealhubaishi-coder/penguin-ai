# 0003 — Source-first internal packages

**Status:** accepted (S1)

## Decision

`@penguin/core` and `@penguin/ui` expose TypeScript source through `exports` (`./src/index.ts`).
They have no build step. Only `apps/server` compiles to `dist`, because Node runs it.

## Why

- Vite and Vitest transform TypeScript directly, so a prebuild adds steps and stale output.
- One typecheck per package still runs `tsc --noEmit`, so errors are caught.
- A new developer can edit a package and see the app update with no watch build.

## Alternatives rejected

- **Prebuilt packages with project references:** correct for published libraries, but adds build
  ordering and `dist` imports for private S1 code.
- **One tsconfig at the root:** loses per-package boundaries and slows incremental checks.

## Consequences

Internal packages cannot be consumed by plain `node` without a bundler. The server does not import
them in S1, so this is not a problem. If a later phase needs the engine in Node, add a build step
then and record a new ADR.
