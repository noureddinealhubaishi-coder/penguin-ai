import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ApprovalRequest,
  ApprovalStatus,
  ChangeListQuery,
  ChangePage,
  ChangeRecord,
  ChangeStore,
  Tool,
  ToolContext,
  ToolResult,
} from '@penguin/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createChangeService } from '../../apps/server/src/changes/index';
import { createWorkspaceWriteTools } from '../../apps/server/src/tools/index';

function createMemoryChangeStore(): ChangeStore {
  const changes = new Map<string, ChangeRecord>();
  function page(rows: ChangeRecord[], query?: ChangeListQuery): ChangePage {
    const sorted = [...rows].sort((left, right) =>
      left.createdAt === right.createdAt
        ? left.id < right.id
          ? 1
          : -1
        : left.createdAt < right.createdAt
          ? 1
          : -1,
    );
    const kept = sorted.slice(0, query?.limit ?? 20);
    return { changes: kept, nextCursor: null };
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
    listWorkspaceChanges(workspaceId, query) {
      return page(
        [...changes.values()].filter((change) => change.workspaceId === workspaceId),
        query,
      );
    },
    listSessionChanges(sessionId, query) {
      return page(
        [...changes.values()].filter((change) => change.sessionId === sessionId),
        query,
      );
    },
  };
}

let directory: string;
let projectDir: string;
let outsideDir: string;
let junctionPath: string;
let tools: readonly Tool[];
let store: ChangeStore;

interface RunResult {
  readonly result: ToolResult;
  readonly approvals: ApprovalRequest[];
}

async function runTool(name: string, input: unknown): Promise<RunResult> {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) {
    throw new Error(`Missing tool: ${name}`);
  }
  const approvals: ApprovalRequest[] = [];
  const context: ToolContext = {
    sessionId: 'ses_win',
    runId: 'run_win',
    turnId: 'turn_win',
    callId: 'call_win',
    requestApproval: async (request: ApprovalRequest): Promise<ApprovalStatus> => {
      approvals.push(request);
      return 'approved';
    },
  };
  const result = await tool.run(input, context);
  return { result, approvals };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'penguin-s5-3b-2-win-'));
  projectDir = join(directory, 'project');
  outsideDir = join(directory, 'outside');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'existing.txt'), 'OUTSIDE-CONTENT');
  junctionPath = join(projectDir, 'junction');
  // A real NTFS junction created by the Windows system tool, only inside this test.
  execFileSync('cmd.exe', ['/c', 'mklink', '/J', junctionPath, outsideDir], {
    stdio: 'ignore',
  });
  store = createMemoryChangeStore();
  tools = createWorkspaceWriteTools({
    root: realpathSync(projectDir),
    workspaceId: 'ws_win',
    changes: createChangeService({ store }),
  });
});

afterEach(() => {
  try {
    rmdirSync(junctionPath);
  } catch {
    // The junction may already be gone.
  }
  rmSync(directory, { recursive: true, force: true });
});

describe.skipIf(process.platform !== 'win32')('workspace write tools on real NTFS junctions', () => {
  it('rejects create, edit and delete through a junction with path.junction and never writes outside', async () => {
    const create = await runTool('fs_create', {
      path: 'junction/new.txt',
      content: 'SHOULD-NOT-EXIST',
    });
    expect(create.result.ok).toBe(false);
    expect(create.result.content).toContain('Error [path.junction]');
    expect(create.approvals).toHaveLength(0);

    const edit = await runTool('fs_edit', {
      path: 'junction/existing.txt',
      edits: [{ oldText: 'OUTSIDE-CONTENT', newText: 'CHANGED' }],
    });
    expect(edit.result.ok).toBe(false);
    expect(edit.result.content).toContain('Error [path.junction]');
    expect(edit.approvals).toHaveLength(0);

    const remove = await runTool('fs_delete', { path: 'junction/existing.txt' });
    expect(remove.result.ok).toBe(false);
    expect(remove.result.content).toContain('Error [path.junction]');
    expect(remove.approvals).toHaveLength(0);

    expect(existsSync(join(outsideDir, 'new.txt'))).toBe(false);
    expect(readFileSync(join(outsideDir, 'existing.txt'), 'utf8')).toBe('OUTSIDE-CONTENT');
    expect(store.listWorkspaceChanges('ws_win').changes).toHaveLength(0);
  });

  it('creates and edits a file in a normal folder on Windows', async () => {
    mkdirSync(join(projectDir, 'normal'));
    const create = await runTool('fs_create', {
      path: 'normal/created.txt',
      content: 'created\n',
    });
    expect(create.result.ok).toBe(true);
    expect(create.approvals).toHaveLength(1);
    expect(readFileSync(join(projectDir, 'normal', 'created.txt'), 'utf8')).toBe('created\n');

    const edit = await runTool('fs_edit', {
      path: 'normal/created.txt',
      edits: [{ oldText: 'created', newText: 'edited' }],
    });
    expect(edit.result.ok).toBe(true);
    expect(edit.approvals).toHaveLength(1);
    expect(readFileSync(join(projectDir, 'normal', 'created.txt'), 'utf8')).toBe('edited\n');

    const remove = await runTool('fs_delete', { path: 'normal/created.txt' });
    expect(remove.result.ok).toBe(true);
    expect(existsSync(join(projectDir, 'normal', 'created.txt'))).toBe(false);
    expect(store.listWorkspaceChanges('ws_win').changes).toHaveLength(3);
  });
});
