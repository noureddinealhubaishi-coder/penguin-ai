import type { SessionId, SessionWorkspaceBinding, Workspace, WorkspaceId } from './types.js';

/**
 * Persistence port for registered workspaces and session bindings. The host layer implements it
 * with the local SQLite file. `packages/core` stays free of Node code.
 */
export interface WorkspaceStore {
  readonly createWorkspace: (workspace: Workspace) => Workspace;
  readonly listWorkspaces: () => readonly Workspace[];
  readonly getWorkspace: (id: WorkspaceId) => Workspace | undefined;
  readonly deleteWorkspace: (id: WorkspaceId) => boolean;
  readonly bindSessionWorkspace: (binding: SessionWorkspaceBinding) => SessionWorkspaceBinding;
  readonly getSessionWorkspace: (sessionId: SessionId) => SessionWorkspaceBinding | undefined;
  readonly unbindSessionWorkspace: (sessionId: SessionId) => boolean;
}
