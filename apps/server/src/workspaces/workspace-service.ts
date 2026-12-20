import type {
  IsoTimestamp,
  SessionId,
  SessionStore,
  SessionWorkspaceBinding,
  Workspace,
  WorkspaceId,
  WorkspaceStore,
} from '@penguin/core';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { WorkspacePathError, resolveWorkspaceRoot, type PathGuardOptions } from './path-guard.js';

const MAX_NAME_LENGTH = 120;

export type WorkspaceServiceErrorCode =
  | 'workspace.not_found'
  | 'workspace.path_required'
  | 'workspace.already_registered'
  | 'workspace.workspace_id_required'
  | 'session.not_found';

/** A clear workspace service failure with a stable code and a safe message. */
export class WorkspaceServiceError extends Error {
  readonly code: WorkspaceServiceErrorCode;

  constructor(code: WorkspaceServiceErrorCode, message: string) {
    super(message);
    this.name = 'WorkspaceServiceError';
    this.code = code;
  }
}

export type WorkspaceSessionStore = SessionStore & WorkspaceStore;

export interface WorkspaceServiceOptions {
  readonly store: WorkspaceSessionStore;
  /** Injectable only for tests; defaults to the real platform and file system. */
  readonly pathGuard?: PathGuardOptions;
  readonly now?: () => Date;
  readonly createId?: () => string;
}

export interface RegisterWorkspaceInput {
  readonly name?: unknown;
  readonly path?: unknown;
}

export interface WorkspaceService {
  readonly register: (input: RegisterWorkspaceInput) => Workspace;
  readonly list: () => readonly Workspace[];
  readonly get: (id: WorkspaceId) => Workspace;
  readonly remove: (id: WorkspaceId) => void;
  readonly getSessionWorkspace: (sessionId: SessionId) => {
    readonly binding: SessionWorkspaceBinding | null;
    readonly workspace: Workspace | null;
  };
  readonly bindSession: (
    sessionId: SessionId,
    workspaceId: unknown,
  ) => { readonly binding: SessionWorkspaceBinding; readonly workspace: Workspace };
  readonly unbindSession: (sessionId: SessionId) => boolean;
}

function cleanName(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  return trimmed.slice(0, MAX_NAME_LENGTH);
}

/**
 * Registers local workspace folders and links sessions to them. The path guard canonicalises
 * every root and rejects relative paths, missing folders and files. Unlink: this service stores
 * metadata only; it never lists, reads or writes files inside a workspace.
 */
export function createWorkspaceService(options: WorkspaceServiceOptions): WorkspaceService {
  const store = options.store;
  const pathGuard = options.pathGuard ?? {};
  const now = options.now ?? (() => new Date());
  const createId = options.createId ?? (() => randomUUID());

  function requireWorkspace(id: WorkspaceId): Workspace {
    const workspace = store.getWorkspace(id);
    if (!workspace) {
      throw new WorkspaceServiceError('workspace.not_found', `Workspace not found: ${id}`);
    }
    return workspace;
  }

  function requireSession(sessionId: SessionId): void {
    if (!store.getSession(sessionId)) {
      throw new WorkspaceServiceError('session.not_found', `Session not found: ${sessionId}`);
    }
  }

  return {
    register(input) {
      const rawPath = typeof input.path === 'string' ? input.path.trim() : '';
      if (rawPath.length === 0) {
        throw new WorkspaceServiceError(
          'workspace.path_required',
          'Workspace path must not be empty',
        );
      }
      const rootPath = resolveWorkspaceRoot(rawPath, pathGuard);
      const duplicate = store.listWorkspaces().find((entry) => entry.rootPath === rootPath);
      if (duplicate) {
        throw new WorkspaceServiceError(
          'workspace.already_registered',
          `Workspace path is already registered: ${duplicate.id}`,
        );
      }
      const name = cleanName(input.name) ?? (basename(rootPath) || 'Workspace');
      const createdAt: IsoTimestamp = now().toISOString();
      const workspace: Workspace = Object.freeze({
        id: `ws_${createId()}`,
        name,
        rootPath,
        createdAt,
      });
      return store.createWorkspace(workspace);
    },
    list() {
      return store.listWorkspaces();
    },
    get(id) {
      return requireWorkspace(id);
    },
    remove(id) {
      const deleted = store.deleteWorkspace(id);
      if (!deleted) {
        throw new WorkspaceServiceError('workspace.not_found', `Workspace not found: ${id}`);
      }
    },
    getSessionWorkspace(sessionId) {
      requireSession(sessionId);
      const binding = store.getSessionWorkspace(sessionId) ?? null;
      const workspace = binding ? (store.getWorkspace(binding.workspaceId) ?? null) : null;
      return { binding, workspace };
    },
    bindSession(sessionId, workspaceId) {
      requireSession(sessionId);
      const id = typeof workspaceId === 'string' ? workspaceId.trim() : '';
      if (id.length === 0) {
        throw new WorkspaceServiceError(
          'workspace.workspace_id_required',
          'Workspace id must not be empty',
        );
      }
      const workspace = requireWorkspace(id);
      const binding = store.bindSessionWorkspace({
        sessionId,
        workspaceId: workspace.id,
        boundAt: now().toISOString(),
      });
      return { binding, workspace };
    },
    unbindSession(sessionId) {
      requireSession(sessionId);
      return store.unbindSessionWorkspace(sessionId);
    },
  };
}

/** True when a value carries the workspace store methods. */
export function isWorkspaceStore(value: unknown): value is WorkspaceStore {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<WorkspaceStore>;
  return (
    typeof candidate.createWorkspace === 'function' &&
    typeof candidate.listWorkspaces === 'function' &&
    typeof candidate.getWorkspace === 'function' &&
    typeof candidate.deleteWorkspace === 'function' &&
    typeof candidate.bindSessionWorkspace === 'function' &&
    typeof candidate.getSessionWorkspace === 'function' &&
    typeof candidate.unbindSessionWorkspace === 'function'
  );
}

export { WorkspacePathError };
