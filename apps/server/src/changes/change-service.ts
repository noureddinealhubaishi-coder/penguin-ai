import {
  DEFAULT_CHANGE_LIST_LIMIT,
  MAX_CHANGE_LIST_LIMIT,
  type ChangeListQuery,
  type ChangePage,
  type ChangePlanAction,
  type ChangeRecord,
  type ChangeStore,
  type IsoTimestamp,
  type SessionId,
  type WorkspaceId,
} from '@penguin/core';
import { randomUUID } from 'node:crypto';
import { sha256Hex } from './hash.js';

export type ChangeServiceErrorCode =
  'change.not_found' | 'change.invalid_input' | 'change.invalid_cursor';

/** A clear change service failure with a stable code and a safe message. */
export class ChangeServiceError extends Error {
  readonly code: ChangeServiceErrorCode;

  constructor(code: ChangeServiceErrorCode, message: string) {
    super(message);
    this.name = 'ChangeServiceError';
    this.code = code;
  }
}

/** Actions a recording call accepts. Revert rows are written by a later stage. */
export type RecordChangeAction = ChangePlanAction;

export interface RecordChangeInput {
  readonly sessionId: SessionId;
  readonly workspaceId: WorkspaceId;
  readonly runId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly path: string;
  readonly action: RecordChangeAction;
  readonly beforeText: string | null;
  readonly afterText: string | null;
  readonly additions: number;
  readonly deletions: number;
}

export interface ChangeServiceOptions {
  readonly store: ChangeStore;
  readonly now?: () => Date;
  readonly createId?: () => string;
}

export interface ChangeService {
  readonly record: (input: RecordChangeInput) => ChangeRecord;
  readonly get: (id: string) => ChangeRecord;
  readonly listWorkspace: (workspaceId: WorkspaceId, query?: ChangeListQuery) => ChangePage;
  readonly listSession: (sessionId: SessionId, query?: ChangeListQuery) => ChangePage;
}

/** True when a value carries the change store methods. */
export function isChangeStore(value: unknown): value is ChangeStore {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<ChangeStore>;
  return (
    typeof candidate.insertChange === 'function' &&
    typeof candidate.getChange === 'function' &&
    typeof candidate.listWorkspaceChanges === 'function' &&
    typeof candidate.listSessionChanges === 'function'
  );
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ChangeServiceError('change.invalid_input', `${field} must not be empty`);
  }
  return value;
}

function requireNullableText(value: unknown, field: string): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new ChangeServiceError('change.invalid_input', `${field} must be a string or null`);
  }
  return value;
}

function requireCount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new ChangeServiceError('change.invalid_input', `${field} must be a non-negative integer`);
  }
  return value;
}

function requireAction(value: unknown): RecordChangeAction {
  if (value !== 'create' && value !== 'edit' && value !== 'delete') {
    throw new ChangeServiceError('change.invalid_input', 'Change action is not valid');
  }
  return value;
}

function validateQuery(query: ChangeListQuery | undefined): {
  readonly limit: number;
  readonly before?: string;
} {
  const limit = query?.limit ?? DEFAULT_CHANGE_LIST_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CHANGE_LIST_LIMIT) {
    throw new ChangeServiceError(
      'change.invalid_input',
      `Change list limit must be between 1 and ${MAX_CHANGE_LIST_LIMIT}`,
    );
  }
  if (query?.before === undefined) {
    return { limit };
  }
  if (typeof query.before !== 'string' || query.before.trim().length === 0) {
    throw new ChangeServiceError('change.invalid_input', 'Change list cursor must not be empty');
  }
  return { limit, before: query.before };
}

/**
 * Records and reads workspace file changes. It never touches the file system and has no revert
 * logic: recording runs the injected store only, and revert transitions come in a later stage.
 */
export function createChangeService(options: ChangeServiceOptions): ChangeService {
  const store = options.store;
  const now = options.now ?? (() => new Date());
  const createId = options.createId ?? (() => randomUUID());

  function checkQuery(query: ChangeListQuery | undefined) {
    const normalized = validateQuery(query);
    if (normalized.before !== undefined && !store.getChange(normalized.before)) {
      throw new ChangeServiceError(
        'change.invalid_cursor',
        `Change cursor not found: ${normalized.before}`,
      );
    }
    return normalized;
  }

  return {
    record(input) {
      const sessionId = requireText(input.sessionId, 'sessionId');
      const workspaceId = requireText(input.workspaceId, 'workspaceId');
      const runId = requireText(input.runId, 'runId');
      const toolCallId = requireText(input.toolCallId, 'toolCallId');
      const toolName = requireText(input.toolName, 'toolName');
      const path = requireText(input.path, 'path');
      const action = requireAction(input.action);
      const beforeText = requireNullableText(input.beforeText, 'beforeText');
      const afterText = requireNullableText(input.afterText, 'afterText');
      const additions = requireCount(input.additions, 'additions');
      const deletions = requireCount(input.deletions, 'deletions');
      const createdAt: IsoTimestamp = now().toISOString();
      const change: ChangeRecord = Object.freeze({
        id: `chg_${createId()}`,
        sessionId,
        workspaceId,
        runId,
        toolCallId,
        toolName,
        path,
        action,
        beforeText,
        afterText,
        beforeHash: beforeText === null ? null : sha256Hex(beforeText),
        afterHash: afterText === null ? null : sha256Hex(afterText),
        additions,
        deletions,
        status: 'applied',
        revertsChangeId: null,
        createdAt,
        revertedAt: null,
      });
      return store.insertChange(change);
    },
    get(id) {
      const changeId = requireText(id, 'id');
      const change = store.getChange(changeId);
      if (!change) {
        throw new ChangeServiceError('change.not_found', `Change not found: ${changeId}`);
      }
      return change;
    },
    listWorkspace(workspaceId, query) {
      requireText(workspaceId, 'workspaceId');
      return store.listWorkspaceChanges(workspaceId, checkQuery(query));
    },
    listSession(sessionId, query) {
      requireText(sessionId, 'sessionId');
      return store.listSessionChanges(sessionId, checkQuery(query));
    },
  };
}
