# 0011 — A real in-memory tool registry

**Status:** accepted (S1 quality review)

## Decision

`createToolRegistry` returns a working in-memory registry. It normalises and freezes tool
definitions, rejects empty names or descriptions and duplicate names, lists tools in insertion
order and looks a tool up by name.

It still does not execute a tool. Execution needs a sandbox, permissions and an agent loop, which
belong to later phases.

## Why

The S1 brief allows a stub that throws, but the quality review rejected a stub that pretends.
A working registry has real behaviour, a real test and no false claim. It also gives the later
tool phase a tested contract instead of an empty shell.

## Alternatives rejected

- **Keep the throwing stub:** rejected because it is a placeholder with no behaviour.
- **Remove the registry entirely:** rejected because the S1 brief asks for a tool registry
  interface and the UI reports it as present.
- **Register and execute tools:** out of scope. S1 has no sandbox and must not run generated code.

## Consequences

The registry holds definitions only. It is a plain `Map` and is not persisted. A later phase
adds execution, validation against `inputSchema` and permission checks, and records a new ADR.
