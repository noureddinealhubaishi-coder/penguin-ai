import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyMigrations,
  listAppliedMigrations,
  MIGRATIONS,
} from '../../apps/server/src/storage/migrations';
import { openDatabase } from '../../apps/server/src/storage/database';
import { createSqliteStore } from '../../apps/server/src/storage/session-store';

let directory: string;
let databaseFile: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'penguin-store-'));
  databaseFile = join(directory, 'nested', 'penguin.db');
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const session = {
  id: 'ses_1',
  title: 'First session',
  createdAt: '2026-01-01T00:00:00.000Z',
} as const;

const message = {
  id: 'msg_1',
  sessionId: 'ses_1',
  role: 'user',
  text: 'Hello',
  createdAt: '2026-01-01T00:00:01.000Z',
} as const;

describe('migrations', () => {
  it('applies the numbered migrations in order and records each one once', () => {
    const database = openDatabase(':memory:');

    const applied = applyMigrations(database);

    expect(applied.map((entry) => entry.id)).toEqual(MIGRATIONS.map((entry) => entry.id));
    expect(applied[0]).toEqual({ id: 1, name: 'initial-schema' });
    expect(applied[1]).toEqual({ id: 2, name: 'message-order-index' });
    expect(listAppliedMigrations(database)).toEqual(applied);
    database.close();
  });

  it('is safe to run twice on the same database', () => {
    const database = openDatabase(':memory:');
    applyMigrations(database);

    const second = applyMigrations(database);

    expect(second).toEqual([]);
    expect(listAppliedMigrations(database).map((entry) => entry.id)).toEqual([1, 2]);
    database.close();
  });

  it('rolls back a migration that fails and records nothing for it', () => {
    const database = openDatabase(':memory:');

    expect(() =>
      applyMigrations(database, [
        { id: 1, name: 'broken', statements: ['CREATE TABLE t (id TEXT)', 'THIS IS NOT SQL'] },
      ]),
    ).toThrow();
    expect(listAppliedMigrations(database)).toEqual([]);

    const tables = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as unknown as Array<{ name: string }>;
    expect(tables.map((table) => table.name)).toEqual(['schema_migrations']);
    database.close();
  });

  it('refuses a database whose recorded migration is unknown to this build', () => {
    const database = openDatabase(':memory:');
    applyMigrations(database);
    database
      .prepare('INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)')
      .run(99, 'from-the-future', '2026-01-01T00:00:00.000Z');

    expect(() => applyMigrations(database)).toThrow(
      'Database has a migration this build does not know: 99',
    );
    database.close();
  });

  it('rejects a migration list that is out of order', () => {
    const database = openDatabase(':memory:');

    expect(() =>
      applyMigrations(database, [
        { id: 2, name: 'second', statements: ['CREATE TABLE b (id TEXT)'] },
        { id: 1, name: 'first', statements: ['CREATE TABLE a (id TEXT)'] },
      ]),
    ).toThrow('Migrations must have increasing integer ids');
    database.close();
  });
});

describe('sqlite store', () => {
  it('creates the database file outside the repository and applies the migrations', () => {
    const store = createSqliteStore(databaseFile);

    expect(store.file).toBe(databaseFile);
    expect(store.appliedMigrations().map((entry) => entry.id)).toEqual([1, 2]);
    store.close();
  });

  it('keeps sessions, messages and settings after a restart', () => {
    const first = createSqliteStore(databaseFile);
    first.createSession(session);
    first.appendMessage(message);
    first.appendMessage({ ...message, id: 'msg_2', role: 'assistant', text: 'Hello back' });
    first.setSetting('theme', 'dark');
    first.close();

    const second = createSqliteStore(databaseFile);

    expect(second.getSession('ses_1')).toEqual(session);
    expect(second.listSessions()).toEqual([session]);
    expect(second.listMessages('ses_1')).toEqual([
      message,
      { ...message, id: 'msg_2', role: 'assistant', text: 'Hello back' },
    ]);
    expect(second.getSetting('theme')).toBe('dark');
    expect(second.appliedMigrations().map((entry) => entry.id)).toEqual([1, 2]);
    second.close();
  });

  it('lists sessions oldest first and returns nothing for an unknown session', () => {
    const store = createSqliteStore(databaseFile);
    store.createSession({ ...session, id: 'ses_late', createdAt: '2026-02-01T00:00:00.000Z' });
    store.createSession(session);

    expect(store.listSessions().map((entry) => entry.id)).toEqual(['ses_1', 'ses_late']);
    expect(store.getSession('ses_missing')).toBeUndefined();
    expect(store.listMessages('ses_missing')).toEqual([]);
    store.close();
  });

  it('rejects a duplicate session and a message for an unknown session', () => {
    const store = createSqliteStore(databaseFile);
    store.createSession(session);

    expect(() => store.createSession(session)).toThrow('Session already exists: ses_1');
    expect(() => store.appendMessage({ ...message, sessionId: 'ses_missing' })).toThrow(
      'FOREIGN KEY constraint failed',
    );
    expect(store.listMessages('ses_1')).toEqual([]);
    store.close();
  });

  it('updates a setting in place and reads an empty value back', () => {
    const store = createSqliteStore(databaseFile);

    expect(store.getSetting('model')).toBeUndefined();
    store.setSetting('model', 'local');
    store.setSetting('model', '');
    expect(store.getSetting('model')).toBe('');
    expect(() => store.setSetting('  ', 'value')).toThrow('Setting key must not be empty');
    store.close();
  });
});
