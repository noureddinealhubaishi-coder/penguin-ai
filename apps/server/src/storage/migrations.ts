import type { DatabaseSync } from 'node:sqlite';

const MIGRATIONS_TABLE = 'schema_migrations';

export interface Migration {
  readonly id: number;
  readonly name: string;
  readonly statements: readonly string[];
}

export interface AppliedMigration {
  readonly id: number;
  readonly name: string;
}

/**
 * The migration list. Ids are numbered from 1, applied in order, and a migration is never edited
 * after it ships: add a new one instead.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    id: 1,
    name: 'initial-schema',
    statements: [
      `CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        ordinal INTEGER NOT NULL
      )`,
      `CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    id: 2,
    name: 'message-order-index',
    statements: [
      `CREATE INDEX messages_session_ordinal_idx ON messages (session_id, ordinal)`,
      `CREATE INDEX sessions_created_at_idx ON sessions (created_at)`,
    ],
  },
  {
    id: 3,
    name: 'workspaces',
    statements: [
      `CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE session_workspaces (
        session_id TEXT PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
        bound_at TEXT NOT NULL
      )`,
      `CREATE INDEX session_workspaces_workspace_idx ON session_workspaces (workspace_id)`,
      `CREATE INDEX workspaces_created_at_idx ON workspaces (created_at)`,
    ],
  },
  {
    id: 4,
    name: 'message-tool-calls',
    statements: [
      `ALTER TABLE messages ADD COLUMN tool_calls_json TEXT`,
      `ALTER TABLE messages ADD COLUMN tool_call_id TEXT`,
      `ALTER TABLE messages ADD COLUMN tool_name TEXT`,
    ],
  },
  {
    id: 5,
    name: 'changes',
    statements: [
      `CREATE TABLE changes (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        path TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('create', 'edit', 'delete', 'revert')),
        before_text TEXT NULL,
        after_text TEXT NULL,
        before_hash TEXT NULL,
        after_hash TEXT NULL,
        additions INTEGER NOT NULL,
        deletions INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('applied', 'reverted')),
        reverts_change_id TEXT NULL,
        created_at TEXT NOT NULL,
        reverted_at TEXT NULL
      )`,
      `CREATE INDEX changes_ws_created_idx ON changes (workspace_id, created_at DESC)`,
      `CREATE INDEX changes_session_created_idx ON changes (session_id, created_at DESC)`,
    ],
  },
];

function validateMigrations(migrations: readonly Migration[]): void {
  let previousId = 0;
  const names = new Set<string>();
  for (const migration of migrations) {
    if (!Number.isInteger(migration.id) || migration.id <= previousId) {
      throw new Error('Migrations must have increasing integer ids');
    }
    if (names.has(migration.name)) {
      throw new Error(`Duplicate migration name: ${migration.name}`);
    }
    if (migration.statements.length === 0) {
      throw new Error(`Migration ${migration.id} has no statements`);
    }
    previousId = migration.id;
    names.add(migration.name);
  }
}

function ensureMigrationsTable(database: DatabaseSync): void {
  database.exec(
    `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      applied_at TEXT NOT NULL
    )`,
  );
}

/** Reads the recorded migrations, oldest first. */
export function listAppliedMigrations(database: DatabaseSync): readonly AppliedMigration[] {
  ensureMigrationsTable(database);
  const rows = database
    .prepare(`SELECT id, name FROM ${MIGRATIONS_TABLE} ORDER BY id ASC`)
    .all() as Array<{ id: number; name: string }>;
  return rows.map((row) => ({ id: row.id, name: row.name }));
}

/**
 * Applies every migration that is not recorded yet, in id order, each one in its own transaction.
 * Running it again applies nothing and changes nothing, so it is safe at every startup.
 * Returns the migrations applied in this call.
 */
export function applyMigrations(
  database: DatabaseSync,
  migrations: readonly Migration[] = MIGRATIONS,
): readonly AppliedMigration[] {
  validateMigrations(migrations);
  ensureMigrationsTable(database);

  const recorded = listAppliedMigrations(database);
  for (const entry of recorded) {
    const known = migrations.find((migration) => migration.id === entry.id);
    if (!known) {
      throw new Error(`Database has a migration this build does not know: ${entry.id}`);
    }
    if (known.name !== entry.name) {
      throw new Error(`Migration ${entry.id} is recorded as ${entry.name}, expected ${known.name}`);
    }
  }

  const appliedIds = new Set(recorded.map((entry) => entry.id));
  const applied: AppliedMigration[] = [];
  for (const migration of migrations) {
    if (appliedIds.has(migration.id)) {
      continue;
    }
    database.exec('BEGIN');
    try {
      for (const statement of migration.statements) {
        database.exec(statement);
      }
      database
        .prepare(`INSERT INTO ${MIGRATIONS_TABLE} (id, name, applied_at) VALUES (?, ?, ?)`)
        .run(migration.id, migration.name, new Date().toISOString());
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    applied.push({ id: migration.id, name: migration.name });
  }
  return applied;
}
