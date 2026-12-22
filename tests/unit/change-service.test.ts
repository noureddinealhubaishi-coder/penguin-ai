import {
  DEFAULT_CHANGE_LIST_LIMIT,
  MAX_CHANGE_LIST_LIMIT,
  type ChangeListQuery,
  type ChangePage,
  type ChangeRecord,
  type ChangeStore,
  type WorkspaceId,
} from '@penguin/core';
import { describe, expect, it } from 'vitest';
import {
  ChangeServiceError,
  createChangeService,
  planHash,
  sha256Hex,
} from '../../apps/server/src/changes/index';

function createFakeStore(): ChangeStore {
  const changes = new Map<string, ChangeRecord>();

  function page(rows: ChangeRecord[], query: ChangeListQuery | undefined): ChangePage {
    const limit = query?.limit ?? DEFAULT_CHANGE_LIST_LIMIT;
    const filtered = rows
      .filter((row) => {
        if (query?.before === undefined) {
          return true;
        }
        const before = changes.get(query.before);
        if (!before) {
          throw new Error(`Change cursor not found: ${query.before}`);
        }
        if (row.createdAt < before.createdAt) {
          return true;
        }
        return row.createdAt === before.createdAt && row.id < before.id;
      })
      .sort((left, right) => {
        if (left.createdAt !== right.createdAt) {
          return left.createdAt < right.createdAt ? 1 : -1;
        }
        return left.id < right.id ? 1 : left.id > right.id ? -1 : 0;
      });
    const kept = filtered.slice(0, limit);
    const hasMore = filtered.length > limit;
    const last = kept[kept.length - 1];
    return {
      changes: kept,
      nextCursor: hasMore && last ? last.id : null,
    };
  }

  return {
    insertChange(change) {
      if (changes.has(change.id)) {
        throw new Error(`Change already exists: ${change.id}`);
      }
      changes.set(change.id, change);
      return change;
    },
    getChange(id) {
      return changes.get(id);
    },
    listWorkspaceChanges(workspaceId: WorkspaceId, query?: ChangeListQuery) {
      return page(
        [...changes.values()].filter((change) => change.workspaceId === workspaceId),
        query,
      );
    },
    listSessionChanges(sessionId, query?: ChangeListQuery) {
      return page(
        [...changes.values()].filter((change) => change.sessionId === sessionId),
        query,
      );
    },
  };
}

const input = {
  sessionId: 'ses_1',
  workspaceId: 'ws_1',
  runId: 'run_1',
  toolCallId: 'call_1',
  toolName: 'fs_edit',
  path: 'src/a.txt',
  action: 'edit' as const,
  beforeText: 'old\n',
  afterText: 'new\n',
  additions: 1,
  deletions: 1,
};

describe('change service', () => {
  it('records a change with generated id, time and text hashes', () => {
    const store = createFakeStore();
    const service = createChangeService({
      store,
      now: () => new Date('2026-12-22T00:00:00.000Z'),
      createId: () => 'fixed-uuid',
    });

    const change = service.record(input);

    expect(change).toEqual({
      id: 'chg_fixed-uuid',
      sessionId: 'ses_1',
      workspaceId: 'ws_1',
      runId: 'run_1',
      toolCallId: 'call_1',
      toolName: 'fs_edit',
      path: 'src/a.txt',
      action: 'edit',
      beforeText: 'old\n',
      afterText: 'new\n',
      beforeHash: sha256Hex('old\n'),
      afterHash: sha256Hex('new\n'),
      additions: 1,
      deletions: 1,
      status: 'applied',
      revertsChangeId: null,
      createdAt: '2026-12-22T00:00:00.000Z',
      revertedAt: null,
    });
    expect(service.get('chg_fixed-uuid')).toEqual(change);
    expect(store.getChange('chg_fixed-uuid')).toEqual(change);
  });

  it('keeps null snapshots and hashes for create and delete records', () => {
    const store = createFakeStore();
    let counter = 0;
    const service = createChangeService({
      store,
      now: () => new Date('2026-12-22T00:00:00.000Z'),
      createId: () => `id_${(counter += 1)}`,
    });

    const created = service.record({
      ...input,
      action: 'create',
      beforeText: null,
      afterText: 'hello',
      additions: 1,
      deletions: 0,
    });
    const deleted = service.record({
      ...input,
      action: 'delete',
      beforeText: 'hello',
      afterText: null,
      additions: 0,
      deletions: 1,
    });

    expect(created.beforeText).toBeNull();
    expect(created.beforeHash).toBeNull();
    expect(created.afterHash).toBe(sha256Hex('hello'));
    expect(deleted.afterText).toBeNull();
    expect(deleted.afterHash).toBeNull();
    expect(deleted.beforeHash).toBe(sha256Hex('hello'));
  });

  it('lists by workspace and session with a limit and cursor', () => {
    const store = createFakeStore();
    const service = createChangeService({ store });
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
    store.insertChange({ ...base, id: 'chg_1', createdAt: '2026-12-22T00:00:01.000Z' });
    store.insertChange({ ...base, id: 'chg_2', createdAt: '2026-12-22T00:00:03.000Z' });
    store.insertChange({
      ...base,
      id: 'chg_3',
      workspaceId: 'ws_2',
      sessionId: 'ses_2',
      createdAt: '2026-12-22T00:00:02.000Z',
    });

    const first = service.listWorkspace('ws_1', { limit: 1 });
    expect(first.changes.map((change) => change.id)).toEqual(['chg_2']);
    expect(first.nextCursor).toBe('chg_2');
    const second = service.listWorkspace('ws_1', { limit: 1, before: first.nextCursor ?? '' });
    expect(second.changes.map((change) => change.id)).toEqual(['chg_1']);
    expect(second.nextCursor).toBeNull();
    expect(service.listSession('ses_2').changes.map((change) => change.id)).toEqual(['chg_3']);
  });

  it('reports a missing change, an unknown cursor and invalid input', () => {
    const store = createFakeStore();
    const service = createChangeService({ store });

    expect(() => service.get('chg_missing')).toThrow(ChangeServiceError);
    expect(() => service.get('chg_missing')).toThrow('Change not found: chg_missing');
    expect(() => service.listWorkspace('ws_1', { before: 'chg_missing' })).toThrow(
      'Change cursor not found: chg_missing',
    );
    expect(() => service.record({ ...input, path: '   ' })).toThrow(ChangeServiceError);
    expect(() => service.record({ ...input, additions: -1 })).toThrow(ChangeServiceError);
    expect(() => service.listWorkspace('ws_1', { limit: 0 })).toThrow(ChangeServiceError);
  });

  it('uses a default limit of 20 when the caller sets no limit', () => {
    const store = createFakeStore();
    const service = createChangeService({ store });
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
    for (let index = 1; index <= 25; index += 1) {
      const seconds = String(index).padStart(2, '0');
      store.insertChange({
        ...base,
        id: `chg_${seconds}`,
        createdAt: `2026-12-22T00:00:${seconds}.000Z`,
      });
    }

    expect(DEFAULT_CHANGE_LIST_LIMIT).toBe(20);
    const first = service.listWorkspace('ws_1');
    expect(first.changes).toHaveLength(20);
    expect(first.changes[0]?.id).toBe('chg_25');
    expect(first.changes[19]?.id).toBe('chg_06');
    expect(first.nextCursor).toBe('chg_06');
    const second = service.listWorkspace('ws_1', { before: first.nextCursor ?? '' });
    expect(second.changes.map((change) => change.id)).toEqual([
      'chg_05',
      'chg_04',
      'chg_03',
      'chg_02',
      'chg_01',
    ]);
    expect(second.nextCursor).toBeNull();
  });

  it('accepts a limit of 50 and rejects a limit above the maximum', () => {
    const store = createFakeStore();
    const service = createChangeService({ store });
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
    for (let index = 1; index <= 60; index += 1) {
      const seconds = String(index).padStart(2, '0');
      store.insertChange({
        ...base,
        id: `chg_${seconds}`,
        createdAt: `2026-12-22T00:00:${seconds}.000Z`,
      });
    }

    expect(MAX_CHANGE_LIST_LIMIT).toBe(50);
    const page = service.listWorkspace('ws_1', { limit: 50 });
    expect(page.changes).toHaveLength(50);
    expect(page.changes[0]?.id).toBe('chg_60');
    expect(page.changes[49]?.id).toBe('chg_11');
    expect(page.nextCursor).toBe('chg_11');
    const rest = service.listWorkspace('ws_1', { limit: 50, before: page.nextCursor ?? '' });
    expect(rest.changes.map((change) => change.id)).toEqual([
      'chg_10',
      'chg_09',
      'chg_08',
      'chg_07',
      'chg_06',
      'chg_05',
      'chg_04',
      'chg_03',
      'chg_02',
      'chg_01',
    ]);
    expect(rest.nextCursor).toBeNull();
    expect(() => service.listWorkspace('ws_1', { limit: 51 })).toThrow(ChangeServiceError);
    expect(() => service.listWorkspace('ws_1', { limit: 51 })).toThrow(/between 1 and 50/);
  });

  it('rejects zero, negative, non-integer and non-numeric limits', () => {
    const store = createFakeStore();
    const service = createChangeService({ store });

    for (const limit of [0, -1, -50, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => service.listWorkspace('ws_1', { limit })).toThrow(ChangeServiceError);
      expect(() => service.listSession('ses_1', { limit })).toThrow(ChangeServiceError);
    }
    const textLimit = '10' as unknown as number;
    expect(() => service.listWorkspace('ws_1', { limit: textLimit })).toThrow(ChangeServiceError);
  });
});

describe('plan hash', () => {
  const plan = {
    sessionId: 'ses_1',
    runId: 'run_1',
    callId: 'call_1',
    toolName: 'fs_edit',
    action: 'edit' as const,
    path: 'src/a.txt',
    baseHash: sha256Hex('old\n'),
    newHash: sha256Hex('new\n'),
    newText: 'new\n',
  };

  it('is stable for the same inputs', () => {
    expect(planHash(plan)).toBe(planHash({ ...plan }));
    expect(planHash(plan)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes when the path, content or a hash changes', () => {
    const base = planHash(plan);
    expect(planHash({ ...plan, path: 'src/b.txt' })).not.toBe(base);
    expect(planHash({ ...plan, newText: 'newer\n' })).not.toBe(base);
    expect(planHash({ ...plan, newHash: sha256Hex('newer\n') })).not.toBe(base);
    expect(planHash({ ...plan, baseHash: null })).not.toBe(base);
    expect(planHash({ ...plan, callId: 'call_2' })).not.toBe(base);
    expect(planHash({ ...plan, toolName: 'fs_create' })).not.toBe(base);
  });
});
