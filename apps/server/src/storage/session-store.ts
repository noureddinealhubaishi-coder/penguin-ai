import type {
  ChatMessage,
  Session,
  SessionId,
  SessionStore,
  SessionWorkspaceBinding,
  Workspace,
  WorkspaceId,
  WorkspaceStore,
} from '@penguin/core';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from './database.js';
import { applyMigrations, listAppliedMigrations, type AppliedMigration } from './migrations.js';

export interface SqliteStore extends SessionStore, WorkspaceStore {
  readonly file: string;
  readonly appliedMigrations: () => readonly AppliedMigration[];
  readonly close: () => void;
}

interface SessionRow {
  readonly id: string;
  readonly title: string;
  readonly created_at: string;
}

interface MessageRow {
  readonly id: string;
  readonly session_id: string;
  readonly role: string;
  readonly text: string;
  readonly created_at: string;
}

interface SettingRow {
  readonly value: string;
}

interface WorkspaceRow {
  readonly id: string;
  readonly name: string;
  readonly root_path: string;
  readonly created_at: string;
}

interface SessionWorkspaceRow {
  readonly session_id: string;
  readonly workspace_id: string;
  readonly bound_at: string;
}

function toSession(row: SessionRow): Session {
  return Object.freeze({ id: row.id, title: row.title, createdAt: row.created_at });
}

function toMessage(row: MessageRow): ChatMessage {
  if (row.role !== 'user' && row.role !== 'assistant' && row.role !== 'tool') {
    throw new Error(`Stored message has an unknown role: ${row.role}`);
  }
  return Object.freeze({
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    text: row.text,
    createdAt: row.created_at,
  });
}

function toWorkspace(row: WorkspaceRow): Workspace {
  return Object.freeze({
    id: row.id,
    name: row.name,
    rootPath: row.root_path,
    createdAt: row.created_at,
  });
}

function toSessionWorkspace(row: SessionWorkspaceRow): SessionWorkspaceBinding {
  return Object.freeze({
    sessionId: row.session_id,
    workspaceId: row.workspace_id,
    boundAt: row.bound_at,
  });
}

function isUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('UNIQUE constraint failed');
}

/**
 * Opens the store at `file`, creates the parent folder, applies the migrations and returns the
 * working store. The database file is the only state: nothing is held in memory between calls.
 */
export function createSqliteStore(file: string): SqliteStore {
  const database: DatabaseSync = openDatabase(file);
  applyMigrations(database);

  const selectSession = database.prepare(
    'SELECT id, title, created_at FROM sessions WHERE id = ? LIMIT 1',
  );
  const selectSessions = database.prepare(
    'SELECT id, title, created_at FROM sessions ORDER BY created_at ASC, id ASC',
  );
  const insertSession = database.prepare(
    'INSERT INTO sessions (id, title, created_at) VALUES (?, ?, ?)',
  );
  const selectMessage = database.prepare(
    'SELECT id, session_id, role, text, created_at FROM messages WHERE id = ? LIMIT 1',
  );
  const selectMessages = database.prepare(
    'SELECT id, session_id, role, text, created_at FROM messages WHERE session_id = ? ORDER BY ordinal ASC',
  );
  const selectNextOrdinal = database.prepare(
    'SELECT COALESCE(MAX(ordinal), 0) + 1 AS next FROM messages WHERE session_id = ?',
  );
  const insertMessage = database.prepare(
    'INSERT INTO messages (id, session_id, role, text, created_at, ordinal) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const selectSetting = database.prepare('SELECT value FROM settings WHERE key = ? LIMIT 1');
  const upsertSetting = database.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  const selectWorkspace = database.prepare(
    'SELECT id, name, root_path, created_at FROM workspaces WHERE id = ? LIMIT 1',
  );
  const selectWorkspaces = database.prepare(
    'SELECT id, name, root_path, created_at FROM workspaces ORDER BY created_at ASC, id ASC',
  );
  const insertWorkspace = database.prepare(
    'INSERT INTO workspaces (id, name, root_path, created_at) VALUES (?, ?, ?, ?)',
  );
  const deleteWorkspace = database.prepare('DELETE FROM workspaces WHERE id = ?');
  const selectSessionWorkspace = database.prepare(
    'SELECT session_id, workspace_id, bound_at FROM session_workspaces WHERE session_id = ? LIMIT 1',
  );
  const upsertSessionWorkspace = database.prepare(
    `INSERT INTO session_workspaces (session_id, workspace_id, bound_at) VALUES (?, ?, ?)
     ON CONFLICT (session_id) DO UPDATE SET workspace_id = excluded.workspace_id, bound_at = excluded.bound_at`,
  );
  const deleteSessionWorkspace = database.prepare(
    'DELETE FROM session_workspaces WHERE session_id = ?',
  );

  return {
    file,
    appliedMigrations() {
      return listAppliedMigrations(database);
    },
    createSession(session: Session) {
      try {
        insertSession.run(session.id, session.title, session.createdAt);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new Error(`Session already exists: ${session.id}`, { cause: error });
        }
        throw error;
      }
      return Object.freeze({ id: session.id, title: session.title, createdAt: session.createdAt });
    },
    listSessions() {
      const rows = selectSessions.all() as unknown as SessionRow[];
      return Object.freeze(rows.map(toSession));
    },
    getSession(id: SessionId) {
      const row = selectSession.get(id) as unknown as SessionRow | undefined;
      return row ? toSession(row) : undefined;
    },
    appendMessage(message: ChatMessage) {
      database.exec('BEGIN');
      try {
        const next = selectNextOrdinal.get(message.sessionId) as unknown as { next: number };
        insertMessage.run(
          message.id,
          message.sessionId,
          message.role,
          message.text,
          message.createdAt,
          next.next,
        );
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        if (isUniqueViolation(error)) {
          throw new Error(`Message already exists: ${message.id}`, { cause: error });
        }
        throw error;
      }
      const row = selectMessage.get(message.id) as unknown as MessageRow | undefined;
      if (!row) {
        throw new Error(`Message was not stored: ${message.id}`);
      }
      return toMessage(row);
    },
    listMessages(sessionId: SessionId) {
      const rows = selectMessages.all(sessionId) as unknown as MessageRow[];
      return Object.freeze(rows.map(toMessage));
    },
    getSetting(key: string) {
      const row = selectSetting.get(key) as unknown as SettingRow | undefined;
      return row?.value;
    },
    setSetting(key: string, value: string) {
      if (key.trim().length === 0) {
        throw new Error('Setting key must not be empty');
      }
      upsertSetting.run(key, value, new Date().toISOString());
    },
    createWorkspace(workspace: Workspace) {
      try {
        insertWorkspace.run(workspace.id, workspace.name, workspace.rootPath, workspace.createdAt);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new Error(`Workspace already exists: ${workspace.id}`, { cause: error });
        }
        throw error;
      }
      return Object.freeze({
        id: workspace.id,
        name: workspace.name,
        rootPath: workspace.rootPath,
        createdAt: workspace.createdAt,
      });
    },
    listWorkspaces() {
      const rows = selectWorkspaces.all() as unknown as WorkspaceRow[];
      return Object.freeze(rows.map(toWorkspace));
    },
    getWorkspace(id: WorkspaceId) {
      const row = selectWorkspace.get(id) as unknown as WorkspaceRow | undefined;
      return row ? toWorkspace(row) : undefined;
    },
    deleteWorkspace(id: WorkspaceId) {
      const result = deleteWorkspace.run(id);
      return Number(result.changes) > 0;
    },
    bindSessionWorkspace(binding: SessionWorkspaceBinding) {
      try {
        upsertSessionWorkspace.run(binding.sessionId, binding.workspaceId, binding.boundAt);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new Error(`Session workspace binding failed: ${binding.sessionId}`, {
            cause: error,
          });
        }
        throw error;
      }
      const row = selectSessionWorkspace.get(binding.sessionId) as unknown as
        | SessionWorkspaceRow
        | undefined;
      if (!row) {
        throw new Error(`Session workspace binding was not stored: ${binding.sessionId}`);
      }
      return toSessionWorkspace(row);
    },
    getSessionWorkspace(sessionId: SessionId) {
      const row = selectSessionWorkspace.get(sessionId) as unknown as
        | SessionWorkspaceRow
        | undefined;
      return row ? toSessionWorkspace(row) : undefined;
    },
    unbindSessionWorkspace(sessionId: SessionId) {
      const result = deleteSessionWorkspace.run(sessionId);
      return Number(result.changes) > 0;
    },
    close() {
      database.close();
    },
  };
}
