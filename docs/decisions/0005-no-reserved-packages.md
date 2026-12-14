# 0005 — No reserved packages for later phases

**Status:** accepted (S1)

## Decision

Do not create `packages/store`, `providers`, `tools`, `sandbox`, `preview` or `github` in S1.
Only `packages/core` and `packages/ui` exist.

## Why

The S1 brief allows these packages only if they can be empty packages with a README, and prefers
creating none over fake code. A package that only holds a "reserved" README is a promise, not
behaviour. It also creates the false impression that a layer exists.

## Alternatives rejected

- **Empty packages with READMEs:** rejected as placeholder structure with no measurable value.
- **Packages with stub functions for each layer:** rejected as fake code, and the brief forbids it.

## Consequences

A later phase creates each package with its first real code, an ADR and a test. The folder map in
`docs/architecture.md` names the future layers so the shape is still clear.
