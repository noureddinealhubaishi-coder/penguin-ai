# 0020 — Approval gate and sensitive reads (S5.3a)

**Status:** proposed (S5.3a, pending owner review)

## Decision

S5.3 is split into two stages. S5.3a adds the approval gate and explicit per-read approval for
approvable sensitive workspace files. S5.3b adds write, edit and delete tools with their own
approval details, text diffs, the `changes` table, migration 5 and revert. S5.3b starts only
after the owner reviews and accepts S5.3a.

S5.3a adds no write tool, no delete tool, no `cmd_run`, no shell, no subprocess, no `changes`
table, no migration 5, no `/changes` route and no revert. Migration 4 stays the latest
migration. CSP, CORS, `127.0.0.1`, the local token and `apps/server/src/auth.ts` do not change.

### Core contracts

`packages/core/src/tools.ts` adds:

- `ApprovalStatus = 'approved' | 'denied' | 'expired' | 'cancelled'`.
- `ApprovalRequest { kind, summary, details? }`. Only `summary` may reach the event stream;
  `details` stays host-side.
- `ApprovalRequestContext { sessionId, runId, callId, signal? }`.
- `ApprovalTicket { approvalId, result }`.
- `ApprovalResolver = (request, context) => ApprovalTicket`.
- `RequestApproval = (request) => Promise<ApprovalStatus>`.
- `ToolContext.callId` and the optional `ToolContext.requestApproval`. The loop always sets
  `callId`. It sets `requestApproval` only when the host wired an `ApprovalResolver`.

`createAgentLoop` gains the optional `resolveApproval` option. For a tool call it passes the
`callId` to the resolver, emits `approval.requested` with the exact S5.1 payload
`{ approvalId, runId, kind, summary }` (no new fields, no details), waits for the ticket, then
emits `approval.resolved` with `{ approvalId, runId, decision }` where `approved` maps to
`approved` and `denied`, `expired` and `cancelled` map to `denied`. The tool result tells the
agent the exact status. When the run signal aborts while a request waits, the wait settles as
`cancelled`, the resolution event is still emitted and the run ends with `run.aborted`. Without
a resolver, no approval event is emitted and no tool gets `requestApproval`.

### Approval broker

`apps/server/src/approvals/approval-broker.ts` is an in-memory broker; no approval row is
stored in SQLite. One request records `approvalId`, `sessionId`, `runId`, `callId`, `toolName`,
`kind`, `action`, optional `path`, `reason`, `reasonCode`, `summary`, `createdAt`, `expiresAt`
and a private SHA-256 request fingerprint. The public view never includes the fingerprint or
file content. The request id is `apr_<uuid>`.

States:

```text
pending -> approved | denied   (one owner decision)
pending -> expired             (120 s lifetime, automatic deny)
pending -> cancelled           (run cancel, client disconnect, server close)
```

- The lifetime is `APPROVAL_TTL_MS = 120_000` and the timer is `unref`ed so it cannot hold
  the process open. A late decision on an expired request returns 409
  `approval.already_resolved`.
- Every state change is one synchronous check-and-set. A request leaves `pending` exactly once,
  so a second decision returns 409 `approval.already_resolved` with the final record.
- The request is bound to one session. Another session gets `approval.not_found` (404) and
  cannot view or decide it. An invalid decision body returns 400 `approval.decision_invalid`.
- Cancelling or disconnecting a run aborts its signal. The broker moves watching requests to
  `cancelled`; the pending tool call returns `approval.cancelled` and the loop ends the run with
  `run.aborted`.
- `cancelAll` runs on server close. No broker method locks the event loop and no async queue is
  involved.

### Approval routes

`apps/server/src/routes-approvals.ts` adds only:

| Method | Path                                           | Result                                                                                                                                 |
| ------ | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/sessions/:id/approvals/:approvalId`          | 200 `{ approval }` with `cache-control: no-store`, 404 `session.not_found`, 404 `approval.not_found`                                   |
| POST   | `/sessions/:id/approvals/:approvalId/decision` | body `{ decision: 'approved' \| 'denied' }`; 200 `{ approval }`, 400 `approval.decision_invalid`, 404, 409 `approval.already_resolved` |

Details are served out of band so the `approval.requested` payload keeps its exact four fields.
There is no PATCH route. The existing local token, CORS allow-list and `127.0.0.1` binding apply
unchanged. The routes return no file content, no fingerprint and no path outside the workspace.

### Sensitive reads

`apps/server/src/tools/sensitive.ts` splits sensitive names into two groups, matched
case-insensitively on every path segment:

- **Always blocked** (no approval can open them): any path with a `.git` segment, including
  `.git/config`; `*.pem`; `*.key`; `id_rsa*`; `.npmrc`.
- **Approval required**: `.env`, `.env.*`, `credentials*`, `secrets*`, `wp-config.php`. Only
  `fs_read` may ask the owner for one explicit approval per read. `fs_list` keeps hiding these
  entries and `fs_search` keeps skipping them, with no approval prompt.

In `fs_read`, the path guard runs first. An always-blocked path fails with
`file.sensitive_blocked` without an approval request. An approval-required path:

1. fails with the old `file.sensitive_blocked` when the tool context has no `requestApproval`
   (this keeps the S5.2 behaviour for any host without a broker);
2. otherwise asks once with `kind: 'tool'`, `summary: 'Read sensitive workspace file: <path>'`
   and host-only details `{ toolName: 'fs_read', action: 'read', path, reason, reasonCode:
'sensitive_file' }`; the summary and details never include file content;
3. only on `approved` continues to the unchanged S5.2 read controls: `O_NOFOLLOW`, `fstat`
   regular-file check, 256 KiB limit, strict UTF-8 and binary detection, the second path-guard
   check after the read, and the 64 KiB output cap. Any other outcome fails with
   `approval.denied`, `approval.expired` or `approval.cancelled` and no content.

### UI approval card

`packages/ui/src/screens/approval-card.tsx` renders one `ApprovalCard` per
`approval.requested`. `chat-screen.tsx` folds `approval.requested` and `approval.resolved` into
entries through `applyApprovalEvent` and renders the cards above the tool activity. The card
loads `GET /sessions/:id/approvals/:approvalId`, shows the tool name, the action, the path with
`dir="auto"`, the reason, the summary, a countdown to `expiresAt` and the status. It sends at
most one `POST .../decision`; both buttons are disabled while the request is in flight and after
a decision, expiry or cancellation. A 409 `approval.already_resolved` refreshes the details and
disables the buttons. A details load failure shows a safe localized error and does not expose
content. There is no diff view in S5.3a. `host-client.ts` adds the typed `getApproval` and
`decideApproval` calls and validates the response. Arabic and English keys are in `i18n.ts`.

## Why

- An in-memory broker keeps approvals out of SQLite and leaves no stale pending rows after a
  restart; a restart cancels every pending request.
- The S5.1 event payload stays exactly four fields, so S4 clients keep working and content never
  enters the event stream.
- Splitting approvable names from always-blocked names lets the owner approve a `.env` read
  while keys, `.npmrc` and `.git` stay impossible to open even with approval.
- Doing the path guard before the prompt avoids asking about traversal or absolute paths.

## Alternatives rejected

- **Add fields such as `path`, `tool` or `expiresAt` to `approval.requested`:** it breaks the
  fixed S5.1 contract and widens what enters SSE. The out-of-band details route is used instead.
  Rejected.
- **Persist approvals in SQLite:** it adds a migration that S5.3a does not need and leaves
  pending rows after a restart. Rejected.
- **One approval for a whole run or session:** decisions require explicit approval for each
  sensitive read. Rejected.
- **Let `fs_list` or `fs_search` ask for approval:** listing and search can keep hiding the
  files without prompting; only `fs_read` needs content. Rejected.
- **Start S5.3b together with S5.3a:** the owner asked for a review gate between S5.3a and
  S5.3b. Rejected.

## Consequences

- No file is created, edited or deleted and no process starts. `fs_create`, `fs_edit`,
  `fs_delete` and `cmd_run` do not exist; `/files`, `/commands` and `/changes` stay 404.
- Sessions not linked to a workspace keep the S4 request shape, no tools and no approvals.
- Every sensitive read needs one approval and one decision; a denial, expiry or cancellation
  leaves the file blocked with a stable error code and no content in SSE, the stored transcript
  or the provider request.
- S5.3b later adds the write tools, the text diff display, the `changes` table, migration 5 and
  the revert flow under the same approval gate, with its own decision record.
