# 0007 — TypeScript 5.9 instead of the newest major

**Status:** accepted (S1)

## Decision

Pin TypeScript `5.9.3` across all packages. At the time of writing, npm `latest` is `7.0.2`.

## Why

The S1 brief explicitly requires TypeScript 5.x. 5.9.3 is the newest 5.x release and supports
`verbatimModuleSyntax`, `satisfies` and the React 19 types used here. `typescript-eslint` 8.75
declares support for TypeScript `<6.1`, so 5.9.3 is in its supported range.

## Alternatives rejected

- **TypeScript 7.0.2:** newest, but violates the stated S1 stack. Revisit when the owner updates
  the stack requirement.
- **TypeScript 4.x:** old module resolution and no React 19 type support.

## Consequences

The repository is one major version behind the newest compiler. The upgrade is a small, separate
change once the stack requirement allows it.
