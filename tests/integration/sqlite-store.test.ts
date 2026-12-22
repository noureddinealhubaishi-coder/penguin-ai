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
    expect(MIGRATIONS.map((entry) => entry.id)).toEqual([1, 2, 3, 4, 5]);
    expect(applied[0]).toEqual({ id: 1, name: 'initial-schema' });
    expect(applied[1]).toEqual({ id: 2, name: 'message-order-index' });
    expect(applied[2]).toEqual({ id: 3, name: 'workspaces' });
    expect(applied[3]).toEqual({ id: 4, name: 'message-tool-calls' });
    expect(applied[4]).toEqual({ id: 5, name: 'changes' });
    expect(listAppliedMigrations(database)).toEqual(applied);
    database.close();
  });

  it('is safe to run twice on the same database', () => {
    const database = openDatabase(':memory:');
    applyMigrations(database);

    const second = applyMigrations(database);

    expect(second).toEqual([]);
    expect(listAppliedMigrations(database).map((entry) => entry.id)).toEqual([1, 2, 3, 4, 5]);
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
    expect(store.appliedMigrations().map((entry) => entry.id)).toEqual([1, 2, 3, 4, 5]);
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
    expect(second.appliedMigrations().map((entry) => entry.id)).toEqual([1, 2, 3, 4, 5]);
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

  it('creates the changes table and its indexes in migration 5', () => {
    const store = createSqliteStore(databaseFile);
    const database = openDatabase(databaseFile);
    const columns = (
      database.prepare('PRAGMA table_info(changes)').all() as unknown as Array<{ name: string }>
    ).map((column) => column.name);
    expect(columns).toEqual([
      'id',
      'session_id',
      'workspace_id',
      'run_id',
      'tool_call_id',
      'tool_name',
      'path',
      'action',
      'before_text',
      'after_text',
      'before_hash',
      'after_hash',
      'additions',
      'deletions',
      'status',
      'reverts_change_id',
      'created_at',
      'reverted_at',
    ]);
    const indexes = (
      database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'changes' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as unknown as Array<{ name: string }>
    ).map((row) => row.name);
    expect(indexes).toEqual(['changes_session_created_idx', 'changes_ws_created_idx']);
    expect(() =>
      database
        .prepare(
          `INSERT INTO changes (id, session_id, workspace_id, run_id, tool_call_id, tool_name, path, action, additions, deletions, status, created_at) VALUES ('chg_bad', 'ses_1', 'ws_1', 'run_1', 'call_1', 'fs_edit', 'a.txt', 'move', 0, 0, 'applied', '2026-01-01T00:00:00.000Z')`,
        )
        .run(),
    ).toThrow();
    expect(() =>
      database
        .prepare(
          `INSERT INTO changes (id, session_id, workspace_id, run_id, tool_call_id, tool_name, path, action, additions, deletions, status, created_at) VALUES ('chg_bad', 'ses_1', 'ws_1', 'run_1', 'call_1', 'fs_edit', 'a.txt', 'edit', 0, 0, 'pending', '2026-01-01T00:00:00.000Z')`,
        )
        .run(),
    ).toThrow();
    database.close();
    store.close();
  });

  it('stores, reads and lists changes with ordering and cursor pagination', () => {
    const store = createSqliteStore(databaseFile);
    const base = {
      sessionId: 'ses_1',
      workspaceId: 'ws_1',
      runId: 'run_1',
      toolCallId: 'call_1',
      toolName: 'fs_edit',
      path: 'src/a.txt',
      action: 'edit' as const,
      beforeText: 'old\n',
      afterText: 'new\n',
      beforeHash: 'hash-old',
      afterHash: 'hash-new',
      additions: 1,
      deletions: 1,
      status: 'applied' as const,
      revertsChangeId: null,
      revertedAt: null,
    };
    const records = [
      { ...base, id: 'chg_1', createdAt: '2026-01-01T00:00:01.000Z' },
      { ...base, id: 'chg_2', createdAt: '2026-01-01T00:00:03.000Z' },
      { ...base, id: 'chg_3', createdAt: '2026-01-01T00:00:02.000Z' },
      {
        ...base,
        id: 'chg_4',
        createdAt: '2026-01-01T00:00:04.000Z',
        workspaceId: 'ws_2',
        sessionId: 'ses_2',
      },
      {
        ...base,
        id: 'chg_5',
        createdAt: '2026-01-01T00:00:05.000Z',
        sessionId: 'ses_2',
        workspaceId: 'ws_2',
        action: 'create' as const,
        beforeText: null,
        beforeHash: null,
        additions: 1,
        deletions: 0,
      },
      {
        ...base,
        id: 'chg_6',
        createdAt: '2026-01-01T00:00:03.000Z',
        action: 'revert' as const,
        status: 'reverted' as const,
        revertsChangeId: 'chg_2',
        revertedAt: '2026-01-01T00:00:06.000Z',
      },
    ];
    for (const record of records) {
      expect(store.insertChange(record)).toEqual(record);
    }
    expect(() => store.insertChange(records[0] as (typeof records)[number])).toThrow(
      'Change already exists: chg_1',
    );

    expect(store.getChange('chg_5')).toEqual(records[4]);
    expect(store.getChange('chg_missing')).toBeUndefined();

    const first = store.listWorkspaceChanges('ws_1', { limit: 2 });
    expect(first.changes.map((change) => change.id)).toEqual(['chg_6', 'chg_2']);
    expect(first.nextCursor).toBe('chg_2');
    const second = store.listWorkspaceChanges('ws_1', { limit: 2, before: 'chg_2' });
    expect(second.changes.map((change) => change.id)).toEqual(['chg_3', 'chg_1']);
    expect(second.nextCursor).toBeNull();
    expect(store.listWorkspaceChanges('ws_missing').changes).toEqual([]);

    const sessionPage = store.listSessionChanges('ses_1', { limit: 1 });
    expect(sessionPage.changes.map((change) => change.id)).toEqual(['chg_6']);
    expect(sessionPage.nextCursor).toBe('chg_6');
    const sessionNext = store.listSessionChanges('ses_1', {
      limit: 10,
      before: sessionPage.nextCursor ?? '',
    });
    expect(sessionNext.changes.map((change) => change.id)).toEqual(['chg_2', 'chg_3', 'chg_1']);
    expect(() => store.listWorkspaceChanges('ws_1', { before: 'chg_missing' })).toThrow(
      'Change cursor not found: chg_missing',
    );
    store.close();
  });

  it('lists changes with a default limit of 20 and a maximum of 50', () => {
    const store = createSqliteStore(databaseFile);
    const base = {
      sessionId: 'ses_bulk',
      workspaceId: 'ws_bulk',
      runId: 'run_1',
      toolCallId: 'call_1',
      toolName: 'fs_edit',
      path: 'src/a.txt',
      action: 'edit' as const,
      beforeText: 'old\n',
      afterText: 'new\n',
      beforeHash: 'hash-old',
      afterHash: 'hash-new',
      additions: 1,
      deletions: 1,
      status: 'applied' as const,
      revertsChangeId: null,
      revertedAt: null,
    };
    for (let index = 1; index <= 60; index += 1) {
      const seconds = String(index).padStart(2, '0');
      store.insertChange({
        ...base,
        id: `chg_${seconds}`,
        createdAt: `2026-01-01T00:00:${seconds}.000Z`,
      });
    }

    const defaultPage = store.listWorkspaceChanges('ws_bulk');
    expect(defaultPage.changes).toHaveLength(20);
    expect(defaultPage.changes[0]?.id).toBe('chg_60');
    expect(defaultPage.changes[19]?.id).toBe('chg_41');
    expect(defaultPage.nextCursor).toBe('chg_41');
    const defaultNext = store.listWorkspaceChanges('ws_bulk', {
      before: defaultPage.nextCursor ?? '',
    });
    expect(defaultNext.changes).toHaveLength(20);
    expect(defaultNext.changes[0]?.id).toBe('chg_40');
    expect(defaultNext.changes[19]?.id).toBe('chg_21');
    expect(defaultNext.nextCursor).toBe('chg_21');

    const sessionDefault = store.listSessionChanges('ses_bulk');
    expect(sessionDefault.changes).toHaveLength(20);
    expect(sessionDefault.nextCursor).toBe('chg_41');

    const maxPage = store.listWorkspaceChanges('ws_bulk', { limit: 50 });
    expect(maxPage.changes).toHaveLength(50);
    expect(maxPage.changes[0]?.id).toBe('chg_60');
    expect(maxPage.changes[49]?.id).toBe('chg_11');
    expect(maxPage.nextCursor).toBe('chg_11');
    const clamped = store.listWorkspaceChanges('ws_bulk', { limit: 51 });
    expect(clamped.changes.map((change) => change.id)).toEqual(
      maxPage.changes.map((change) => change.id),
    );
    expect(clamped.nextCursor).toBe('chg_11');
    const clampedHigh = store.listSessionChanges('ses_bulk', { limit: 1000 });
    expect(clampedHigh.changes).toHaveLength(50);
    expect(clampedHigh.nextCursor).toBe('chg_11');

    for (const limit of [0, -1, 1.5, Number.NaN, '10' as unknown as number]) {
      expect(() => store.listWorkspaceChanges('ws_bulk', { limit })).toThrow(
        'Change list limit must be a positive integer',
      );
    }
    store.close();
  });

  it('keeps change rows after a restart and keeps old rows through migration 5', () => {
    const legacy = openDatabase(databaseFile);
    applyMigrations(
      legacy,
      MIGRATIONS.filter((migration) => migration.id <= 4),
    );
    legacy
      .prepare('INSERT INTO sessions (id, title, created_at) VALUES (?, ?, ?)')
      .run('ses_old', 'Old session', '2026-01-01T00:00:00.000Z');
    legacy
      .prepare(
        'INSERT INTO messages (id, session_id, role, text, created_at, ordinal) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('msg_old', 'ses_old', 'user', 'Hello', '2026-01-01T00:00:01.000Z', 1);
    legacy
      .prepare('INSERT INTO workspaces (id, name, root_path, created_at) VALUES (?, ?, ?, ?)')
      .run('ws_old', 'Old workspace', '/tmp/old-workspace', '2026-01-01T00:00:00.000Z');
    legacy.close();

    const first = createSqliteStore(databaseFile);
    expect(first.appliedMigrations().map((entry) => entry.id)).toEqual([1, 2, 3, 4, 5]);
    expect(first.getSession('ses_old')).toEqual({
      id: 'ses_old',
      title: 'Old session',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(first.listMessages('ses_old').map((entry) => entry.id)).toEqual(['msg_old']);
    expect(first.getWorkspace('ws_old')?.name).toBe('Old workspace');

    const storedChange = {
      id: 'chg_restart',
      sessionId: 'ses_old',
      workspaceId: 'ws_old',
      runId: 'run_1',
      toolCallId: 'call_1',
      toolName: 'fs_create',
      path: 'new.txt',
      action: 'create' as const,
      beforeText: null,
      afterText: 'body\n',
      beforeHash: null,
      afterHash: 'hash-body',
      additions: 1,
      deletions: 0,
      status: 'applied' as const,
      revertsChangeId: null,
      createdAt: '2026-01-01T00:00:10.000Z',
      revertedAt: null,
    };
    first.insertChange(storedChange);
    first.close();

    const second = createSqliteStore(databaseFile);
    expect(second.getChange('chg_restart')).toEqual(storedChange);
    expect(second.listWorkspaceChanges('ws_old').changes).toEqual([storedChange]);
    expect(second.listSessionChanges('ses_old').changes).toEqual([storedChange]);
    second.close();
  });
});
