import type { ChatMessage, Session, SessionId, SessionStore } from '@penguin/core';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from './database.js';
import { applyMigrations, listAppliedMigrations, type AppliedMigration } from './migrations.js';

export interface SqliteStore extends SessionStore {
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
    close() {
      database.close();
    },
  };
}
