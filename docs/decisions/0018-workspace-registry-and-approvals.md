# 0018 — Workspace registry, session binding and approval events

**Status:** accepted (S5.1)

## Decision

S5.1 adds local workspaces as data only. It stores registered folders and links each session to
at most one workspace. It adds nothing that reads, writes or deletes a user file and nothing
that starts a process.

### Contracts in `packages/core`

- `Workspace` is `{ id, name, rootPath, createdAt }`. `id` is `ws_<uuid>`. `rootPath` is the
  canonical path returned by the path guard.
- `SessionWorkspaceBinding` is `{ sessionId, workspaceId, boundAt }`.
- `WorkspaceStore` in `packages/core/src/workspace.ts` is the persistence port:
  `createWorkspace`, `listWorkspaces`, `getWorkspace`, `deleteWorkspace`,
  `bindSessionWorkspace`, `getSessionWorkspace` and `unbindSessionWorkspace`. The SQLite store in
  `apps/server` implements it. `SessionStore` is unchanged, so S1–S4 stores and tests keep
  their old shape.

### Approval event contracts

`packages/core/src/types.ts` and `events.ts` add two event types to `EngineEvent`. The event
guard checks the shared shape and the allowed type, as for the other event types.

| Type                  | Payload                                            | Meaning                                      |
| --------------------- | -------------------------------------------------- | -------------------------------------------- |
| `approval.requested`  | `{ approvalId, runId, kind, summary }`             | A run asks the owner to approve an action.   |
| `approval.resolved`   | `{ approvalId, runId, decision }`                  | The owner approved or denied the request.    |

`kind` is `'tool'` or `'command'`. `decision` is `'approved'` or `'denied'`. S5.1 defines the
contract only: the agent loop does not emit these events yet and no approval route exists. A
later phase adds the storage, the wait in the run loop and the UI. Adding the types now keeps
the event contract stable without changing S0–S4 behaviour.

### Migration 3 and tables

`apps/server/src/storage/migrations.ts` adds migration `3` named `workspaces`:

```sql
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE session_workspaces (
  session_id TEXT PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  bound_at TEXT NOT NULL
);
CREATE INDEX session_workspaces_workspace_idx ON session_workspaces (workspace_id);
CREATE INDEX workspaces_created_at_idx ON workspaces (created_at);
```

- A session has at most one workspace because `session_id` is the primary key.
- Removing a session removes its binding. Removing a workspace removes its bindings.
- A root path is unique, so the same folder is registered once. The canonical path from the
  path guard is stored.
- Migrations 1 and 2 are unchanged. Existing databases apply only migration 3 on the next start.

### Host routes

`apps/server/src/routes-workspaces.ts` registers routes when the store also implements
`WorkspaceStore`:

| Method | Path                         | Result                                                         |
| ------ | ---------------------------- | -------------------------------------------------------------- |
| POST   | `/workspaces`                | 201 `{ workspace }`, 400 or 409 `workspace.already_registered` |
| GET    | `/workspaces`                | 200 `{ workspaces }`                                           |
| GET    | `/workspaces/:id`            | 200 `{ workspace }`, 404 `workspace.not_found`                  |
| DELETE | `/workspaces/:id`            | 200 `{ deleted: true }`, 404                                   |
| GET    | `/sessions/:id/workspace`    | 200 `{ binding, workspace }`, 404 `session.not_found`          |
| PUT    | `/sessions/:id/workspace`    | 200 `{ binding, workspace }`, 400, 404                         |
| DELETE | `/sessions/:id/workspace`    | 200 `{ unbound: true \| false }`, 404                          |

`POST /workspaces` takes `{ name?, path }`. `PUT /sessions/:id/workspace` takes
`{ workspaceId }`. Path guard failures return 400 with the stable path code and a safe message.
Errors use the existing `{ error: { code, message } }` shape. Every route uses the existing
local auth token, CORS allow-list and `127.0.0.1` binding. CSP and CORS do not change. No route
adds `PATCH`; the CORS allowed methods stay `GET, POST, PUT, DELETE, OPTIONS`.

### UI

`packages/ui` adds the typed host client methods and a **Workspace** screen. The screen registers
a folder by typing its absolute path (no folder picker), lists and removes workspaces, and links
the selected session to the selected workspace. Arabic RTL and English LTR labels are in
`i18n.ts`. The screen stores metadata only and never calls a provider or starts a run.

## Why

- A separate `WorkspaceStore` port adds the new data without changing the S1–S4 `SessionStore`
  port or its tests.
- A separate join table keeps one binding per session and cascades cleanly when a session or a
  workspace is removed.
- Defining the approval events in S5.1 keeps the event contract complete for S5.2 while no run
  emits them yet.
- Typing the path by hand avoids a native dialog dependency and keeps the host as the only
  component that validates the folder.

## Alternatives rejected

- **Store the workspace as a `sessions.workspace_path` column:** a column would duplicate the
  name and creation time, and cascading a shared workspace would need extra work. Rejected.
- **Add `tauri-plugin-dialog` for a folder picker in S5.1:** adds a native plugin, capability
  and platform behaviour before any file feature exists. Deferred.
- **Emit approval events from the agent loop now:** no tool or command can request approval in
  S5.1, so the events would be test-only noise. Rejected; the contract is shared now.
- **Allow `PATCH` in CORS for a partial update:** the existing allowed methods cover `PUT`.
  Rejected.

## Consequences

- S5.1 has no file read, file write, search, edit, delete or command route. The test
  `tests/integration/workspace-routes.test.ts` checks that `/files`, `/commands` and `/changes`
  return 404.
- A workspace must exist as a real folder when it is registered. If the folder is deleted later,
  the registered row stays until the user removes it; S5.1 does not watch the file system.
- There is no S5.1 acceptance record until the owner reviews the branch.
