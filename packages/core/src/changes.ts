import type { IsoTimestamp, SessionId, WorkspaceId } from './types.js';

/** Kind of workspace change recorded in the change log. */
export type ChangeAction = 'create' | 'edit' | 'delete' | 'revert';

/** Lifecycle state of one recorded change. Revert transitions belong to a later stage. */
export type ChangeStatus = 'applied' | 'reverted';

/**
 * One recorded workspace file change. Text snapshots are nullable so a create has no before
 * text and a delete has no after text. Hashes are nullable for the same reason.
 */
export interface ChangeRecord {
  readonly id: string;
  readonly sessionId: SessionId;
  readonly workspaceId: WorkspaceId;
  readonly runId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly path: string;
  readonly action: ChangeAction;
  readonly beforeText: string | null;
  readonly afterText: string | null;
  readonly beforeHash: string | null;
  readonly afterHash: string | null;
  readonly additions: number;
  readonly deletions: number;
  readonly status: ChangeStatus;
  readonly revertsChangeId: string | null;
  readonly createdAt: IsoTimestamp;
  readonly revertedAt: IsoTimestamp | null;
}

/** Default page size of a change list when the caller sets no limit. */
export const DEFAULT_CHANGE_LIST_LIMIT = 50;
/** Largest page size a change list accepts. */
export const MAX_CHANGE_LIST_LIMIT = 200;

/**
 * Cursor query for a change list. `before` is the id of the last change of the previous page;
 * the next page holds only older changes. Ordering is `createdAt DESC, id DESC`.
 */
export interface ChangeListQuery {
  readonly limit?: number;
  readonly before?: string;
}

/** One page of changes plus the cursor to fetch the next page, or null on the last page. */
export interface ChangePage {
  readonly changes: readonly ChangeRecord[];
  readonly nextCursor: string | null;
}

/**
 * Persistence port for recorded changes. It is separate from `SessionStore`. Revert state
 * transitions are added in a later stage; this port records and reads changes only.
 */
export interface ChangeStore {
  readonly insertChange: (change: ChangeRecord) => ChangeRecord;
  readonly getChange: (id: string) => ChangeRecord | undefined;
  readonly listWorkspaceChanges: (workspaceId: WorkspaceId, query?: ChangeListQuery) => ChangePage;
  readonly listSessionChanges: (sessionId: SessionId, query?: ChangeListQuery) => ChangePage;
}

/** Actions a write tool plan can request. `revert` is not a plan action. */
export type ChangePlanAction = Exclude<ChangeAction, 'revert'>;

/**
 * One planned workspace change. `path` must be relative to the workspace root. `baseHash` is
 * the hash of the current file text (`null` for create), `newHash` the hash of the new text
 * (`null` for delete) and `newText` the real new content (`''` for delete).
 */
export interface ChangePlan {
  readonly sessionId: SessionId;
  readonly runId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly action: ChangePlanAction;
  readonly path: string;
  readonly baseHash: string | null;
  readonly newHash: string | null;
  readonly newText: string;
}

/** Pure SHA-256 hex function supplied by the host layer, so core stays free of Node code. */
export type Sha256Hex = (text: string) => string;

/** Version tag of the canonical change plan representation. */
export const CHANGE_PLAN_CANONICAL_VERSION = 'penguin.change-plan.v1';

/**
 * Fixed field order of the canonical change plan text. The canonical text is a JSON array in
 * exactly this order, so object key order can never change the hash.
 */
export const CHANGE_PLAN_CANONICAL_FIELDS = [
  'sessionId',
  'runId',
  'callId',
  'toolName',
  'action',
  'path',
  'baseHash',
  'newHash',
  'newTextHash',
] as const;

/**
 * Builds the canonical text of a change plan. The text is a JSON array: the version tag, then
 * the nine fields in `CHANGE_PLAN_CANONICAL_FIELDS` order. Nullable fields stay `null`.
 */
export function canonicalChangePlanText(plan: ChangePlan, newTextHash: string): string {
  return JSON.stringify([
    CHANGE_PLAN_CANONICAL_VERSION,
    plan.sessionId,
    plan.runId,
    plan.callId,
    plan.toolName,
    plan.action,
    plan.path,
    plan.baseHash,
    plan.newHash,
    newTextHash,
  ]);
}

/**
 * Plan fingerprint: SHA-256 of the canonical plan text with the SHA-256 of the real new content
 * appended as the `newTextHash` field. The hasher is injected so core keeps no Node import.
 */
export function computePlanHash(plan: ChangePlan, sha256: Sha256Hex): string {
  const newTextHash = sha256(plan.newText);
  return sha256(canonicalChangePlanText(plan, newTextHash));
}
