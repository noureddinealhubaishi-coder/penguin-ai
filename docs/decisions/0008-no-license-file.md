# 0008 — No LICENSE file in S1

**Status:** accepted (S1)

## Decision

Do not add a `LICENSE` file. Keep the repository private and all packages `"private": true`.

## Why

The owner has not chosen a licence for PENGUIN AI. Adding one now would make a legal decision
that belongs to the owner. The S1 brief says not to add a licence file.

## Alternatives rejected

- **MIT now:** the most likely choice, but still a decision the owner has not made.
- **A placeholder licence text:** legally meaningless and easy to misread as a real grant.

## Consequences

The code is "all rights reserved" by default. Every dependency licence is documented in
`docs/dependencies.md`. The owner should choose the project licence before any publication.
