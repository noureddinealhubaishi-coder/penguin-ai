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
    expect(MIGRATIONS.map((entry) => entry.id)).toEqual([1, 2, 3, 4]);
    expect(applied[0]).toEqual({ id: 1, name: 'initial-schema' });
    expect(applied[1]).toEqual({ id: 2, name: 'message-order-index' });
    expect(applied[2]).toEqual({ id: 3, name: 'workspaces' });
    expect(applied[3]).toEqual({ id: 4, name: 'message-tool-calls' });
    expect(listAppliedMigrations(database)).toEqual(applied);
    database.close();
  });

  it('is safe to run twice on the same database', () => {
    const database = openDatabase(':memory:');
    applyMigrations(database);

    const second = applyMigrations(database);

    expect(second).toEqual([]);
    expect(listAppliedMigrations(database).map((entry) => entry.id)).toEqual([1, 2, 3, 4]);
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
    expect(store.appliedMigrations().map((entry) => entry.id)).toEqual([1, 2, 3, 4]);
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
    expect(second.appliedMigrations().map((entry) => entry.id)).toEqual([1, 2, 3, 4]);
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

  it('creates the workspace tables and links sessions in migration 3', () => {
    const store = createSqliteStore(databaseFile);
    const database = openDatabase(databaseFile);
    const columns = (table: string): string[] =>
      (
        database.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{
          name: string;
        }>
      ).map((column) => column.name);

    expect(columns('workspaces')).toEqual(['id', 'name', 'root_path', 'created_at']);
    expect(columns('session_workspaces')).toEqual(['session_id', 'workspace_id', 'bound_at']);
    expect(columns('messages')).toEqual([
      'id',
      'session_id',
      'role',
      'text',
      'created_at',
      'ordinal',
      'tool_calls_json',
      'tool_call_id',
      'tool_name',
    ]);
    const indexes = (
      database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%workspace%' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as unknown as Array<{ name: string }>
    ).map((row) => row.name);
    expect(indexes).toEqual(['session_workspaces_workspace_idx', 'workspaces_created_at_idx']);
    database.close();
    store.close();
  });

  it('keeps workspaces and session bindings after a restart and removes bindings with the workspace', () => {
    const first = createSqliteStore(databaseFile);
    first.createSession(session);
    const workspace = {
      id: 'ws_1',
      name: 'Project',
      rootPath: '/tmp/project',
      createdAt: '2026-12-20T00:00:00.000Z',
    } as const;
    expect(first.createWorkspace(workspace)).toEqual(workspace);
    expect(() => first.createWorkspace(workspace)).toThrow('Workspace already exists: ws_1');
    const binding = {
      sessionId: 'ses_1',
      workspaceId: 'ws_1',
      boundAt: '2026-12-20T00:00:01.000Z',
    } as const;
    expect(first.bindSessionWorkspace(binding)).toEqual(binding);
    expect(() => first.bindSessionWorkspace({ ...binding, sessionId: 'ses_missing' })).toThrow(
      'FOREIGN KEY constraint failed',
    );
    first.close();

    const second = createSqliteStore(databaseFile);
    expect(second.listWorkspaces()).toEqual([workspace]);
    expect(second.getWorkspace('ws_1')).toEqual(workspace);
    expect(second.getWorkspace('ws_missing')).toBeUndefined();
    expect(second.getSessionWorkspace('ses_1')).toEqual(binding);

    const rebinding = { ...binding, boundAt: '2026-12-20T00:00:02.000Z' };
    expect(second.bindSessionWorkspace(rebinding)).toEqual(rebinding);
    expect(second.unbindSessionWorkspace('ses_1')).toBe(true);
    expect(second.unbindSessionWorkspace('ses_1')).toBe(false);
    second.bindSessionWorkspace(rebinding);
    expect(second.deleteWorkspace('ws_1')).toBe(true);
    expect(second.deleteWorkspace('ws_1')).toBe(false);
    expect(second.getSessionWorkspace('ses_1')).toBeUndefined();
    second.close();
  });

  it('stores assistant tool calls and tool result messages and keeps old rows plain', () => {
    const first = createSqliteStore(databaseFile);
    first.createSession(session);
    first.appendMessage(message);
    first.appendMessage({
      id: 'msg_tool_calls',
      sessionId: 'ses_1',
      role: 'assistant',
      text: '',
      createdAt: '2026-01-01T00:00:02.000Z',
      toolCalls: [{ id: 'call_1', name: 'fs_read', input: { path: 'README.md' } }],
    });
    first.appendMessage({
      id: 'msg_tool_result',
      sessionId: 'ses_1',
      role: 'tool',
      text: 'file text',
      createdAt: '2026-01-01T00:00:03.000Z',
      toolCallId: 'call_1',
      toolName: 'fs_read',
    });
    first.close();

    const second = createSqliteStore(databaseFile);
    const stored = second.listMessages('ses_1');
    expect(stored).toEqual([
      message,
      {
        id: 'msg_tool_calls',
        sessionId: 'ses_1',
        role: 'assistant',
        text: '',
        createdAt: '2026-01-01T00:00:02.000Z',
        toolCalls: [{ id: 'call_1', name: 'fs_read', input: { path: 'README.md' } }],
      },
      {
        id: 'msg_tool_result',
        sessionId: 'ses_1',
        role: 'tool',
        text: 'file text',
        createdAt: '2026-01-01T00:00:03.000Z',
        toolCallId: 'call_1',
        toolName: 'fs_read',
      },
    ]);
    expect(Object.keys(stored[0] ?? {})).toEqual(['id', 'sessionId', 'role', 'text', 'createdAt']);
    expect(Object.keys(stored[1] ?? {})).not.toContain('toolCallId');
    expect(Object.keys(stored[1] ?? {})).not.toContain('toolName');
    expect(Object.keys(stored[2] ?? {})).not.toContain('toolCalls');

    const database = openDatabase(databaseFile);
    const rows = database
      .prepare(
        'SELECT id, tool_calls_json, tool_call_id, tool_name FROM messages ORDER BY ordinal ASC',
      )
      .all() as unknown as Array<{
      id: string;
      tool_calls_json: string | null;
      tool_call_id: string | null;
      tool_name: string | null;
    }>;
    expect(rows).toEqual([
      { id: 'msg_1', tool_calls_json: null, tool_call_id: null, tool_name: null },
      {
        id: 'msg_tool_calls',
        tool_calls_json: JSON.stringify([
          { id: 'call_1', name: 'fs_read', input: { path: 'README.md' } },
        ]),
        tool_call_id: null,
        tool_name: null,
      },
      {
        id: 'msg_tool_result',
        tool_calls_json: null,
        tool_call_id: 'call_1',
        tool_name: 'fs_read',
      },
    ]);
    database.close();
    second.close();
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
