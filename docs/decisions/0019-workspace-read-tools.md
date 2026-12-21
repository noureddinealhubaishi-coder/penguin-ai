# 0019 — Workspace read tools and tool transcript storage

**Status:** proposed (S5.2, pending owner review)

## Decision

S5.2 adds three read-only workspace tools in `apps/server/src/tools/` and connects them to the
agent loop for sessions that are linked to a workspace. It adds no write tool, no delete tool,
no `cmd_run`, no shell and no approval flow; approvals stay for S5.3.

### Tools

`createWorkspaceReadTools({ root, pathGuard? })` returns three `Tool` objects:

| Tool | Input schema (strict, `additionalProperties: false`) | Result on success |
| --- | --- | --- |
| `fs_list` | `{ path?: string }` (default `''` = workspace root) | JSON `{ path, entries: [{ name, type, size? }], truncated }` |
| `fs_read` | `{ path: string }` (required, non-empty) | The file text as UTF-8 |
| `fs_search` | `{ query: string, path?: string }` | JSON `{ query, path, matches: [{ path, line, text }], truncated }` |

A tool failure is `{ ok: false, content: 'Error [<code>]: <message>' }`. Success output never
contains an absolute path; it uses workspace-relative forward-slash paths only. A failing file
tool returns `ok: false` to the loop instead of throwing, so one bad tool call does not end the
run.

Unknown fields, wrong types, empty or oversized values fail with `file.invalid_input`. Every
path is resolved by `resolveWorkspacePath` from ADR 0017 before any file-system call, including
the paths of entries found while listing or searching. All path guard codes (`path.traversal`,
`path.absolute`, `path.unc`, `path.nul`, `path.invalid`, `path.symlink`, `path.junction`,
`path.unstable`, `workspace.root_missing`) pass through unchanged.

### Sensitive paths

`isSensitiveWorkspacePath` in `apps/server/src/tools/sensitive.ts` blocks every access to a path
whose segments match, case-insensitively, the S5 list: `.env`, `.env.*`, `*.pem`, `*.key`,
`id_rsa*`, `credentials*`, `secrets*`, `.npmrc`, `.git/config` and `wp-config.php`. The check
runs on the normalised relative path after the path guard and before any file call. A blocked
access fails with `file.sensitive_blocked`, needs no approval, and its output never contains
file content. Listings and search results also hide sensitive entries instead of showing their
names.

### Limits

| Limit | Value | Behaviour |
| --- | --- | --- |
| `MAX_READ_BYTES` | 256 KiB | A larger file fails with `file.too_large` on read; search skips it |
| `MAX_OUTPUT_CHARS` | 64 KiB | Text output is cut once with a truncation note; list/search drop entries and set `truncated: true` |
| `MAX_LIST_ENTRIES` | 500 | Extra entries are dropped and `truncated` becomes `true` |
| `MAX_SEARCH_RESULTS` | 100 | Extra matches are dropped and `truncated` becomes `true` |
| `MAX_SEARCH_FILES` | 500 | Extra files are not scanned and `truncated` becomes `true` |
| `MAX_SEARCH_QUERY_LENGTH` | 200 | Longer queries fail with `file.invalid_input` |
| `MAX_SEARCH_DEPTH` | 10 | Deeper folders are not entered |
| Path input length | 1024 | Longer inputs fail with `file.invalid_input` |

### File reads

`fs_read` and the search scanner open the guarded file with `O_RDONLY | O_NOFOLLOW` (where the
platform defines it), check `fstat` for a regular file, and read at most 256 KiB plus one byte to
detect a file that grew after the initial size check. A NUL byte, invalid UTF-8 or a high share
of control characters fails with `file.binary`; search skips such files. After a read, the path
guard runs again on the same relative path and any change fails with `path.unstable`. An absent
target fails with `file.not_found`; a folder passed to `fs_read` fails with `file.not_file`; a
file passed to `fs_list` fails with `file.not_directory`; a cancelled tool context fails with
`file.cancelled`.

### Agent loop and transcript

`createAgentLoop` gains an optional `onTranscript` callback. It receives the intermediate
messages that must be stored: the assistant message that carries `toolCalls` and one `tool`
message per result with `toolCallId` and `toolName`. The final assistant answer still arrives
through `message.received` and `AgentRunResult.message`. Events and their payloads do not
change.

`apps/server/src/routes-runs.ts` creates the tools only when the session has a registered
workspace, through the `WorkspaceService` passed from `app.ts`. An unbound session gets
`tools: []`, the same request shape and event sequence as S4. The route stores transcript
messages in SQLite. `toHistory` rebuilds `ProviderMessage[]`: user rows as user messages,
assistant rows with `toolCalls` as assistant messages with tool calls, tool rows with
`toolCallId` as tool messages, and old rows without the new columns as plain messages. A tool
row without `toolCallId` is skipped safely.

### Migration 4 and message columns

`apps/server/src/storage/migrations.ts` adds migration `4` named `message-tool-calls`:

```sql
ALTER TABLE messages ADD COLUMN tool_calls_json TEXT;
ALTER TABLE messages ADD COLUMN tool_call_id TEXT;
ALTER TABLE messages ADD COLUMN tool_name TEXT;
```

`ChatMessage` adds optional `toolCalls`, `toolCallId` and `toolName`. Old rows read back with
only the original five fields. `tool_calls_json` holds the JSON array of `{ id, name, input }`;
the store validates it on read and fails clearly if a stored row is corrupt.

### UI

The chat screen shows a **Tool activity** section (Arabic RTL and English LTR labels in
`i18n.ts`) with one row per tool call: the tool name, a running/finished/failed status, and the
tool output with `dir="auto"` so Arabic and code text both read correctly.

## Why

- Reusing the single S5.1 path guard for every call keeps the boundary in one tested function.
- Blocking sensitive names before opening a file is simple to prove and does not depend on an
  approval that S5.2 does not have yet.
- Storing tool calls and tool results as normal `messages` rows keeps one ordered transcript,
  so history survives a restart and old sessions keep working.
- Returning structured safe errors lets the model recover while the host never leaks absolute
  paths, file content of blocked files or secret values.

## Alternatives rejected

- **Add a dedicated tool route:** the agent loop calls tools in-process; a separate HTTP route
  would widen the local attack surface without a consumer. Rejected.
- **Add input or tool result fields to `tool.call.started` / `tool.call.completed`:** S5.1
  fixed the event contract and it already carries `toolName`, `ok` and `output`. The stored
  transcript uses a direct callback instead. Rejected.
- **Trust the provider's `toolCalls` without an input schema:** the model can send anything; the
  tools validate strictly and fail closed. Rejected.
- **Skip the second path guard check after reading:** a link or rename during a read would go
  unnoticed. Rejected.
- **Write a separate `tool_messages` table:** it would duplicate ordering with `ordinal` and
  complicate history replay. Rejected.

## Consequences

- No file is created, edited or deleted and no process starts. S5.3 adds approvals and write
  tools; S5.2 has no approval route or event emission.
- No file tool HTTP route is added; `/files`, `/commands` and `/changes` stay 404. CSP, CORS,
  `127.0.0.1` and the local token are unchanged.
- Search ignores `.git` and never follows links; a file inside a linked folder cannot be
  searched or read.
- The limit values are constants in `apps/server/src/tools/file-tools.ts` and are covered by
  tests with temporary folders and a fake provider only.
