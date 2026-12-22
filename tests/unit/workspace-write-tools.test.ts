import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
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
import { sha256Hex } from '../../apps/server/src/changes/index';
import {
  createWorkspaceWriteTools,
  MAX_EDIT_OPS,
  MAX_WRITE_BYTES,
  WORKSPACE_WRITE_TOOL_NAMES,
} from '../../apps/server/src/tools/index';

interface FakeChangeStore extends ChangeStore {
  readonly inserted: ChangeRecord[];
  failInsert: boolean;
}

function createFakeChangeStore(): FakeChangeStore {
  const changes = new Map<string, ChangeRecord>();
  const inserted: ChangeRecord[] = [];
  const store: FakeChangeStore = {
    inserted,
    failInsert: false,
    insertChange(change) {
      if (store.failInsert) {
        throw new Error('Simulated storage failure');
      }
      if (changes.has(change.id)) {
        throw new Error(`Change already exists: ${change.id}`);
      }
      changes.set(change.id, change);
      inserted.push(change);
      return change;
    },
    getChange(id) {
      return changes.get(id);
    },
    listWorkspaceChanges(workspaceId, query?: ChangeListQuery): ChangePage {
      const rows = [...changes.values()]
        .filter((change) => change.workspaceId === workspaceId)
        .sort((left, right) =>
          left.createdAt === right.createdAt
            ? left.id < right.id
              ? 1
              : -1
            : left.createdAt < right.createdAt
              ? 1
              : -1,
        )
        .slice(0, query?.limit ?? 20);
      return { changes: rows, nextCursor: null };
    },
    listSessionChanges(sessionId, query?: ChangeListQuery): ChangePage {
      const rows = [...changes.values()]
        .filter((change) => change.sessionId === sessionId)
        .sort((left, right) =>
          left.createdAt === right.createdAt
            ? left.id < right.id
              ? 1
              : -1
            : left.createdAt < right.createdAt
              ? 1
              : -1,
        )
        .slice(0, query?.limit ?? 20);
      return { changes: rows, nextCursor: null };
    },
  };
  return store;
}

let directory: string;
let root: string;
let outside: string;
let changeStore: FakeChangeStore;
let tools: readonly Tool[];

function allFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(`${entry.name}/`, ...allFiles(path));
    } else {
      files.push(entry.name);
    }
  }
  return files;
}

function tempFiles(): string[] {
  return [...allFiles(root), ...allFiles(outside)].filter((name) =>
    name.includes('.penguin-tmp-'),
  );
}

interface RunOptions {
  readonly outcome?: ApprovalStatus | 'none';
  readonly signal?: AbortSignal;
  readonly onRequest?: (request: ApprovalRequest) => Promise<void> | void;
  readonly context?: Partial<ToolContext>;
}

interface RunResult {
  readonly result: ToolResult;
  readonly requests: ApprovalRequest[];
}

async function run(
  name: string,
  input: unknown,
  options: RunOptions = {},
): Promise<RunResult> {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) {
    throw new Error(`Missing tool: ${name}`);
  }
  const requests: ApprovalRequest[] = [];
  let requestApproval: ((request: ApprovalRequest) => Promise<ApprovalStatus>) | undefined;
  if (options.outcome !== 'none') {
    const outcome: ApprovalStatus = options.outcome ?? 'approved';
    requestApproval = async (request: ApprovalRequest): Promise<ApprovalStatus> => {
      requests.push(request);
      await options.onRequest?.(request);
      return outcome;
    };
  }
  const context: ToolContext = {
    sessionId: 'ses_1',
    runId: 'run_1',
    turnId: 'turn_1',
    callId: 'call_1',
    ...(options.signal ? { signal: options.signal } : {}),
    ...(requestApproval ? { requestApproval } : {}),
    ...options.context,
  };
  const result = await tool.run(input, context);
  return { result, requests };
}

function jsonResult(result: ToolResult): Record<string, unknown> {
  expect(result.ok).toBe(true);
  return JSON.parse(result.content) as Record<string, unknown>;
}

function expectFailure(result: ToolResult, code: string): void {
  expect(result.ok).toBe(false);
  expect(result.content).toContain(`Error [${code}]`);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'penguin-s5-3b-write-'));
  root = join(directory, 'project');
  outside = join(directory, 'outside');
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  changeStore = createFakeChangeStore();
  const changes = createChangeService({ store: changeStore });
  tools = createWorkspaceWriteTools({
    root: realpathSync(root),
    workspaceId: 'ws_1',
    changes,
  });
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('workspace write tool set', () => {
  it('offers the three strict write tools and no command tool', () => {
    expect(tools.map((tool) => tool.name)).toEqual([...WORKSPACE_WRITE_TOOL_NAMES]);
    expect(tools.map((tool) => tool.name)).toEqual(['fs_create', 'fs_edit', 'fs_delete']);
    for (const tool of tools) {
      expect(tool.inputSchema['type']).toBe('object');
      expect(tool.inputSchema['additionalProperties']).toBe(false);
    }
    const create = tools.find((tool) => tool.name === 'fs_create');
    expect(create?.inputSchema['required']).toEqual(['path', 'content']);
    const edit = tools.find((tool) => tool.name === 'fs_edit');
    expect(edit?.inputSchema['required']).toEqual(['path', 'edits']);
    const deleteTool = tools.find((tool) => tool.name === 'fs_delete');
    expect(deleteTool?.inputSchema['required']).toEqual(['path']);
    const editsSchema = (edit?.inputSchema['properties'] as Record<string, Record<string, unknown>>)[
      'edits'
    ];
    expect(editsSchema?.['maxItems']).toBe(MAX_EDIT_OPS);
    expect(editsSchema?.['minItems']).toBe(1);
    expect(editsSchema?.['items']).toMatchObject({ additionalProperties: false });
    expect(MAX_EDIT_OPS).toBe(20);
    expect(MAX_WRITE_BYTES).toBe(256 * 1024);
    expect(tools.some((tool) => tool.name === 'cmd_run')).toBe(false);
    expect(tools.some((tool) => tool.name === 'fs_read')).toBe(false);
  });
});

describe('fs_create', () => {
  it('creates a file after approval, records the change and hides content and absolute paths', async () => {
    mkdirSync(join(root, 'notes'));
    const content = 'hello\nworld\n';
    const { result, requests } = await run('fs_create', {
      path: 'notes/a.txt',
      content,
    });
    const payload = jsonResult(result);
    expect(payload).toMatchObject({ path: 'notes/a.txt', action: 'create', additions: 2 });
    expect(Object.keys(payload).sort()).toEqual(['action', 'additions', 'changeId', 'path']);
    expect(String(payload['changeId'])).toMatch(/^chg_/);
    expect(result.content).not.toContain(root);
    expect(result.content).not.toContain('hello');
    expect(readFileSync(join(root, 'notes', 'a.txt'), 'utf8')).toBe(content);
    if (process.platform !== 'win32') {
      expect(statSync(join(root, 'notes', 'a.txt')).mode & 0o777).toBe(0o600);
    }
    expect(tempFiles()).toEqual([]);

    expect(requests).toHaveLength(1);
    const request = requests[0];
    expect(request?.kind).toBe('tool');
    expect(request?.summary).toBe('Create workspace file: notes/a.txt');
    const details = request?.details ?? {};
    expect(details).toMatchObject({
      toolName: 'fs_create',
      action: 'create',
      path: 'notes/a.txt',
      baseHash: null,
      newHash: sha256Hex(content),
      additions: 2,
      deletions: 0,
      diffTruncated: false,
      newFile: true,
      reasonCode: 'workspace_write',
    });
    expect(String(details['planHash'])).toMatch(/^[0-9a-f]{64}$/);
    expect(String(details['diff'])).toContain('--- /dev/null');
    expect(String(details['diff'])).toContain('+++ b/notes/a.txt');
    expect(String(details['diff'])).toContain('+hello');
    expect(JSON.stringify(details)).not.toContain(root);

    expect(changeStore.inserted).toHaveLength(1);
    const record = changeStore.inserted[0];
    expect(record).toMatchObject({
      id: payload['changeId'],
      sessionId: 'ses_1',
      workspaceId: 'ws_1',
      runId: 'run_1',
      toolCallId: 'call_1',
      toolName: 'fs_create',
      path: 'notes/a.txt',
      action: 'create',
      beforeText: null,
      afterText: content,
      beforeHash: null,
      afterHash: sha256Hex(content),
      additions: 2,
      deletions: 0,
      status: 'applied',
      revertsChangeId: null,
    });
  });

  it('rejects an existing target and a missing or non-folder parent without asking approval', async () => {
    writeFileSync(join(root, 'old.txt'), 'old');
    const existing = await run('fs_create', { path: 'old.txt', content: 'new' });
    expectFailure(existing.result, 'file.exists');
    expect(existing.requests).toHaveLength(0);
    expect(readFileSync(join(root, 'old.txt'), 'utf8')).toBe('old');

    const missingParent = await run('fs_create', { path: 'missing/a.txt', content: 'new' });
    expectFailure(missingParent.result, 'file.not_found');
    expect(missingParent.requests).toHaveLength(0);
    expect(existsSync(join(root, 'missing'))).toBe(false);

    const fileParent = await run('fs_create', { path: 'old.txt/a.txt', content: 'new' });
    expectFailure(fileParent.result, 'file.not_directory');
    expect(fileParent.requests).toHaveLength(0);
  });

  it('enforces the 256 KiB content limit and rejects NUL or invalid UTF-8 text', async () => {
    const exact = 'a'.repeat(MAX_WRITE_BYTES);
    const exactResult = await run('fs_create', { path: 'exact.txt', content: exact });
    expect(exactResult.result.ok).toBe(true);
    expect(statSync(join(root, 'exact.txt')).size).toBe(MAX_WRITE_BYTES);

    const tooLarge = await run('fs_create', {
      path: 'big.txt',
      content: 'a'.repeat(MAX_WRITE_BYTES + 1),
    });
    expectFailure(tooLarge.result, 'file.too_large');
    expect(tooLarge.requests).toHaveLength(0);
    expect(existsSync(join(root, 'big.txt'))).toBe(false);

    const withNul = await run('fs_create', { path: 'nul.txt', content: 'a\0b' });
    expectFailure(withNul.result, 'file.invalid_input');
    expect(withNul.requests).toHaveLength(0);

    const loneSurrogate = await run('fs_create', { path: 'bad.txt', content: 'a\uD800b' });
    expectFailure(loneSurrogate.result, 'file.invalid_input');
    expect(loneSurrogate.requests).toHaveLength(0);
  });

  it('rejects unknown fields and invalid input shapes', async () => {
    const unknown = await run('fs_create', {
      path: 'a.txt',
      content: 'x',
      mode: 0o777,
    });
    expectFailure(unknown.result, 'file.invalid_input');
    expect(unknown.requests).toHaveLength(0);

    const noContent = await run('fs_create', { path: 'a.txt' });
    expectFailure(noContent.result, 'file.invalid_input');
    const nonString = await run('fs_create', { path: 'a.txt', content: 42 });
    expectFailure(nonString.result, 'file.invalid_input');
    const notObject = await run('fs_create', 'text');
    expectFailure(notObject.result, 'file.invalid_input');
    const emptyPath = await run('fs_create', { path: '', content: 'x' });
    expectFailure(emptyPath.result, 'file.invalid_input');
    const rootPath = await run('fs_create', { path: '.', content: 'x' });
    expectFailure(rootPath.result, 'file.invalid_input');
    expect(existsSync(join(root, 'a.txt'))).toBe(false);
  });
});

describe('fs_edit', () => {
  it('applies edits in sequence, preserves the file mode and records before and after text', async () => {
    mkdirSync(join(root, 'src'));
    const path = join(root, 'src', 'app.ts');
    writeFileSync(path, 'one\ntwo\nthree\n', { mode: 0o755 });
    const { result, requests } = await run('fs_edit', {
      path: 'src/app.ts',
      edits: [
        { oldText: 'one', newText: 'ONE' },
        { oldText: 'ONE\ntwo', newText: 'ONE\nTWO' },
      ],
    });
    const payload = jsonResult(result);
    expect(payload).toMatchObject({
      path: 'src/app.ts',
      action: 'edit',
      additions: 2,
      deletions: 2,
    });
    expect(Object.keys(payload).sort()).toEqual([
      'action',
      'additions',
      'changeId',
      'deletions',
      'path',
    ]);
    expect(result.content).not.toContain(root);
    expect(result.content).not.toContain('ONE');
    expect(readFileSync(path, 'utf8')).toBe('ONE\nTWO\nthree\n');
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o755);
    }
    expect(tempFiles()).toEqual([]);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.summary).toBe('Edit workspace file: src/app.ts (+2 -2)');
    const details = requests[0]?.details ?? {};
    expect(details).toMatchObject({
      toolName: 'fs_edit',
      action: 'edit',
      path: 'src/app.ts',
      baseHash: sha256Hex('one\ntwo\nthree\n'),
      newHash: sha256Hex('ONE\nTWO\nthree\n'),
      additions: 2,
      deletions: 2,
      diffTruncated: false,
      newFile: false,
    });
    expect(String(details['diff'])).toContain('-one');
    expect(String(details['diff'])).toContain('+ONE');

    const record = changeStore.inserted[0];
    expect(record).toMatchObject({
      id: payload['changeId'],
      toolName: 'fs_edit',
      action: 'edit',
      beforeText: 'one\ntwo\nthree\n',
      afterText: 'ONE\nTWO\nthree\n',
      beforeHash: sha256Hex('one\ntwo\nthree\n'),
      afterHash: sha256Hex('ONE\nTWO\nthree\n'),
      additions: 2,
      deletions: 2,
    });
  });

  it('rejects an oldText that matches zero or more than once without asking approval', async () => {
    writeFileSync(join(root, 'a.txt'), 'alpha beta\nalpha\n');
    const zero = await run('fs_edit', {
      path: 'a.txt',
      edits: [{ oldText: 'gamma', newText: 'x' }],
    });
    expectFailure(zero.result, 'file.edit_conflict');
    expect(zero.requests).toHaveLength(0);

    const twice = await run('fs_edit', {
      path: 'a.txt',
      edits: [{ oldText: 'alpha', newText: 'x' }],
    });
    expectFailure(twice.result, 'file.edit_conflict');
    expect(twice.requests).toHaveLength(0);

    writeFileSync(join(root, 'aaa.txt'), 'aaa');
    const overlapping = await run('fs_edit', {
      path: 'aaa.txt',
      edits: [{ oldText: 'aa', newText: 'x' }],
    });
    expectFailure(overlapping.result, 'file.edit_conflict');
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('alpha beta\nalpha\n');
    expect(readFileSync(join(root, 'aaa.txt'), 'utf8')).toBe('aaa');
  });

  it('accepts 20 edits and rejects 21, and enforces the final size limit', async () => {
    const tokens = Array.from({ length: MAX_EDIT_OPS }, (_, index) => `[[${index}]]`).join(' ');
    writeFileSync(join(root, 'many.txt'), tokens);
    const edits = Array.from({ length: MAX_EDIT_OPS }, (_, index) => ({
      oldText: `[[${index}]]`,
      newText: `X${index}`,
    }));
    const twenty = await run('fs_edit', { path: 'many.txt', edits });
    expect(twenty.result.ok).toBe(true);
    expect(twenty.requests).toHaveLength(1);
    expect(readFileSync(join(root, 'many.txt'), 'utf8')).toBe(
      Array.from({ length: MAX_EDIT_OPS }, (_, index) => `X${index}`).join(' '),
    );

    writeFileSync(join(root, 'tokens.txt'), tokens);
    const twentyOne = await run('fs_edit', {
      path: 'tokens.txt',
      edits: [...edits, { oldText: 'missing', newText: 'X' }],
    });
    expectFailure(twentyOne.result, 'file.invalid_input');
    expect(twentyOne.requests).toHaveLength(0);
    expect(readFileSync(join(root, 'tokens.txt'), 'utf8')).toBe(tokens);

    writeFileSync(join(root, 'small.txt'), 'small');
    const growsTooLarge = await run('fs_edit', {
      path: 'small.txt',
      edits: [{ oldText: 'small', newText: 'b'.repeat(MAX_WRITE_BYTES + 1) }],
    });
    expectFailure(growsTooLarge.result, 'file.too_large');
    expect(growsTooLarge.requests).toHaveLength(0);
    expect(readFileSync(join(root, 'small.txt'), 'utf8')).toBe('small');

    writeFileSync(join(root, 'base-big.txt'), 'a'.repeat(MAX_WRITE_BYTES + 1));
    const baseTooLarge = await run('fs_edit', {
      path: 'base-big.txt',
      edits: [{ oldText: 'a', newText: 'b' }],
    });
    expectFailure(baseTooLarge.result, 'file.too_large');
    expect(baseTooLarge.requests).toHaveLength(0);
  });

  it('rejects invalid edit lists, NUL and invalid UTF-8 text, missing files, folders and binary files', async () => {
    writeFileSync(join(root, 'a.txt'), 'abc');
    mkdirSync(join(root, 'folder'));
    writeFileSync(join(root, 'binary.bin'), Buffer.from([0x41, 0x00, 0x42]));

    for (const edits of [
      [],
      'not-an-array',
      [{ oldText: '', newText: 'x' }],
      [{ oldText: 'abc' }],
      [{ oldText: 'abc', newText: 'x', extra: true }],
      [{ oldText: 'abc', newText: 'a\0b' }],
      [{ oldText: 'abc', newText: 'a\uD800b' }],
      [null],
    ]) {
      const attempt = await run('fs_edit', { path: 'a.txt', edits });
      expectFailure(attempt.result, 'file.invalid_input');
      expect(attempt.requests).toHaveLength(0);
    }

    const missing = await run('fs_edit', {
      path: 'missing.txt',
      edits: [{ oldText: 'a', newText: 'b' }],
    });
    expectFailure(missing.result, 'file.not_found');
    expect(missing.requests).toHaveLength(0);

    const folder = await run('fs_edit', {
      path: 'folder',
      edits: [{ oldText: 'a', newText: 'b' }],
    });
    expectFailure(folder.result, 'file.not_file');
    expect(folder.requests).toHaveLength(0);

    const binary = await run('fs_edit', {
      path: 'binary.bin',
      edits: [{ oldText: 'A', newText: 'B' }],
    });
    expectFailure(binary.result, 'file.binary');
    expect(binary.requests).toHaveLength(0);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('abc');
  });

  it('rejects the edit with file.changed_conflict when the file changes during approval', async () => {
    const path = join(root, 'race.txt');
    writeFileSync(path, 'original');
    const { result, requests } = await run(
      'fs_edit',
      { path: 'race.txt', edits: [{ oldText: 'original', newText: 'mine' }] },
      {
        outcome: 'approved',
        onRequest: () => {
          writeFileSync(path, 'external change');
        },
      },
    );
    expectFailure(result, 'file.changed_conflict');
    expect(requests).toHaveLength(1);
    expect(readFileSync(path, 'utf8')).toBe('external change');
    expect(changeStore.inserted).toHaveLength(0);
    expect(tempFiles()).toEqual([]);
  });
});

describe('fs_delete', () => {
  it('deletes a text file after approval and records the snapshot', async () => {
    writeFileSync(join(root, 'old.txt'), 'first\nsecond\n');
    const { result, requests } = await run('fs_delete', { path: 'old.txt' });
    const payload = jsonResult(result);
    expect(payload).toMatchObject({ path: 'old.txt', action: 'delete', deletions: 2 });
    expect(Object.keys(payload).sort()).toEqual(['action', 'changeId', 'deletions', 'path']);
    expect(String(payload['changeId'])).toMatch(/^chg_/);
    expect(result.content).not.toContain(root);
    expect(result.content).not.toContain('first');
    expect(existsSync(join(root, 'old.txt'))).toBe(false);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.summary).toBe('Delete workspace file: old.txt');
    const details = requests[0]?.details ?? {};
    expect(details).toMatchObject({
      toolName: 'fs_delete',
      action: 'delete',
      path: 'old.txt',
      baseHash: sha256Hex('first\nsecond\n'),
      newHash: null,
      additions: 0,
      deletions: 2,
      diffTruncated: false,
      newFile: false,
    });
    expect(String(details['diff'])).toContain('--- a/old.txt');
    expect(String(details['diff'])).toContain('+++ /dev/null');

    const record = changeStore.inserted[0];
    expect(record).toMatchObject({
      id: payload['changeId'],
      toolName: 'fs_delete',
      action: 'delete',
      beforeText: 'first\nsecond\n',
      afterText: null,
      beforeHash: sha256Hex('first\nsecond\n'),
      afterHash: null,
      additions: 0,
      deletions: 2,
    });
  });

  it('rejects missing files, folders, binary files and large files without asking approval', async () => {
    mkdirSync(join(root, 'folder'));
    writeFileSync(join(root, 'binary.bin'), Buffer.from([0x41, 0x00, 0x42]));
    writeFileSync(join(root, 'big.txt'), 'a'.repeat(MAX_WRITE_BYTES + 1));

    const missing = await run('fs_delete', { path: 'missing.txt' });
    expectFailure(missing.result, 'file.not_found');
    expect(missing.requests).toHaveLength(0);

    const folder = await run('fs_delete', { path: 'folder' });
    expectFailure(folder.result, 'file.not_file');
    expect(folder.requests).toHaveLength(0);

    const binary = await run('fs_delete', { path: 'binary.bin' });
    expectFailure(binary.result, 'file.binary');
    expect(binary.requests).toHaveLength(0);

    const big = await run('fs_delete', { path: 'big.txt' });
    expectFailure(big.result, 'file.too_large');
    expect(big.requests).toHaveLength(0);
    expect(existsSync(join(root, 'binary.bin'))).toBe(true);
    expect(existsSync(join(root, 'big.txt'))).toBe(true);
  });

  it('rejects the delete with file.changed_conflict when the file changes during approval', async () => {
    const path = join(root, 'race.txt');
    writeFileSync(path, 'original');
    const { result, requests } = await run(
      'fs_delete',
      { path: 'race.txt' },
      {
        onRequest: () => {
          writeFileSync(path, 'external change');
        },
      },
    );
    expectFailure(result, 'file.changed_conflict');
    expect(requests).toHaveLength(1);
    expect(readFileSync(path, 'utf8')).toBe('external change');
    expect(changeStore.inserted).toHaveLength(0);
  });
});

describe('write path guards and sensitive blocks', () => {
  it('blocks every sensitive path for create, edit and delete without asking approval', async () => {
    const sensitivePaths = [
      '.git/config',
      '.git/hooks/pre-commit',
      'keys/private.pem',
      'private.key',
      'id_rsa',
      'id_rsa.pub',
      '.npmrc',
      '.env',
      '.env.production',
      'config/credentials.json',
      'secrets/token.txt',
      'wordpress/wp-config.php',
    ];
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    mkdirSync(join(root, 'keys'), { recursive: true });
    mkdirSync(join(root, 'config'), { recursive: true });
    mkdirSync(join(root, 'secrets'), { recursive: true });
    mkdirSync(join(root, 'wordpress'), { recursive: true });
    for (const path of sensitivePaths) {
      writeFileSync(join(root, path), 'ORIGINAL-SECRET');
    }
    for (const path of sensitivePaths) {
      const create = await run('fs_create', { path, content: 'NEW-SECRET' });
      expectFailure(create.result, 'file.sensitive_blocked');
      expect(create.requests).toHaveLength(0);
      const edit = await run('fs_edit', {
        path,
        edits: [{ oldText: 'ORIGINAL-SECRET', newText: 'NEW-SECRET' }],
      });
      expectFailure(edit.result, 'file.sensitive_blocked');
      expect(edit.requests).toHaveLength(0);
      const remove = await run('fs_delete', { path });
      expectFailure(remove.result, 'file.sensitive_blocked');
      expect(remove.requests).toHaveLength(0);
      expect(readFileSync(join(root, path), 'utf8')).toBe('ORIGINAL-SECRET');
    }
    expect(changeStore.inserted).toHaveLength(0);

    const gitignore = await run('fs_create', { path: '.gitignore', content: 'node_modules\n' });
    expect(gitignore.result.ok).toBe(true);
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('node_modules\n');
  });

  it('rejects traversal, absolute, UNC, backslash, colon, NUL and overlong paths without approval', async () => {
    writeFileSync(join(outside, 'keep.txt'), 'outside');
    const cases: Array<[unknown, string]> = [
      [{ path: '../outside/keep.txt', content: 'x' }, 'path.traversal'],
      [{ path: 'a/../../outside/keep.txt', content: 'x' }, 'path.traversal'],
      [{ path: '/etc/passwd', content: 'x' }, 'path.absolute'],
      [{ path: 'C:/Windows/x.txt', content: 'x' }, 'path.absolute'],
      [{ path: '\\\\server\\share\\x.txt', content: 'x' }, 'path.unc'],
      [{ path: '//server/share/x.txt', content: 'x' }, 'path.unc'],
      [{ path: 'dir\\file.txt', content: 'x' }, 'path.invalid'],
      [{ path: 'dir/file:name.txt', content: 'x' }, 'path.invalid'],
      [{ path: 'bad\0name.txt', content: 'x' }, 'path.nul'],
      [{ path: 'a'.repeat(1025), content: 'x' }, 'file.invalid_input'],
    ];
    for (const [input, code] of cases) {
      const create = await run('fs_create', input);
      expectFailure(create.result, code);
      expect(create.requests).toHaveLength(0);
      const rawPath = (input as Record<string, unknown>)['path'];
      const edit = await run('fs_edit', {
        path: rawPath,
        edits: [{ oldText: 'a', newText: 'b' }],
      });
      expectFailure(edit.result, code);
      expect(edit.requests).toHaveLength(0);
      const remove = await run('fs_delete', { path: rawPath });
      expectFailure(remove.result, code);
      expect(remove.requests).toHaveLength(0);
    }
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('outside');
    expect(changeStore.inserted).toHaveLength(0);
  });

  it('rejects symlink targets and symlinked parent folders without touching the outside file', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const outsideFile = join(outside, 'target.txt');
    writeFileSync(outsideFile, 'OUTSIDE');
    symlinkSync(outsideFile, join(root, 'link.txt'));
    symlinkSync(outside, join(root, 'linkdir'));

    const linkCodes = ['path.symlink', 'path.junction'];
    for (const call of [
      run('fs_create', { path: 'link.txt', content: 'x' }),
      run('fs_edit', { path: 'link.txt', edits: [{ oldText: 'OUTSIDE', newText: 'x' }] }),
      run('fs_delete', { path: 'link.txt' }),
      run('fs_create', { path: 'linkdir/new.txt', content: 'x' }),
      run('fs_edit', { path: 'linkdir/target.txt', edits: [{ oldText: 'OUTSIDE', newText: 'x' }] }),
      run('fs_delete', { path: 'linkdir/target.txt' }),
    ]) {
      const { result, requests } = await call;
      expect(result.ok).toBe(false);
      expect(linkCodes.some((code) => result.content.includes(`[${code}]`))).toBe(true);
      expect(requests).toHaveLength(0);
    }
    expect(readFileSync(outsideFile, 'utf8')).toBe('OUTSIDE');
    expect(existsSync(join(outside, 'new.txt'))).toBe(false);
    expect(changeStore.inserted).toHaveLength(0);
  });
});

describe('approval gate for writes', () => {
  it('denies, expires and cancels without writing, deleting or recording anything', async () => {
    writeFileSync(join(root, 'keep.txt'), 'keep');
    for (const outcome of ['denied', 'expired', 'cancelled'] as const) {
      const create = await run('fs_create', { path: 'new.txt', content: 'new' }, { outcome });
      expectFailure(create.result, `approval.${outcome}`);
      expect(create.requests).toHaveLength(1);
      expect(existsSync(join(root, 'new.txt'))).toBe(false);

      const edit = await run(
        'fs_edit',
        { path: 'keep.txt', edits: [{ oldText: 'keep', newText: 'changed' }] },
        { outcome },
      );
      expectFailure(edit.result, `approval.${outcome}`);
      expect(readFileSync(join(root, 'keep.txt'), 'utf8')).toBe('keep');

      const remove = await run('fs_delete', { path: 'keep.txt' }, { outcome });
      expectFailure(remove.result, `approval.${outcome}`);
      expect(readFileSync(join(root, 'keep.txt'), 'utf8')).toBe('keep');
    }
    expect(changeStore.inserted).toHaveLength(0);
    expect(tempFiles()).toEqual([]);
  });

  it('fails with approval.unavailable when no approval coordinator exists and never touches the disk', async () => {
    const create = await run(
      'fs_create',
      { path: 'new.txt', content: 'new' },
      { outcome: 'none' },
    );
    expectFailure(create.result, 'approval.unavailable');
    expect(existsSync(join(root, 'new.txt'))).toBe(false);
    expect(tempFiles()).toEqual([]);

    writeFileSync(join(root, 'keep.txt'), 'keep');
    const edit = await run(
      'fs_edit',
      { path: 'keep.txt', edits: [{ oldText: 'keep', newText: 'changed' }] },
      { outcome: 'none' },
    );
    expectFailure(edit.result, 'approval.unavailable');
    expect(readFileSync(join(root, 'keep.txt'), 'utf8')).toBe('keep');

    const remove = await run('fs_delete', { path: 'keep.txt' }, { outcome: 'none' });
    expectFailure(remove.result, 'approval.unavailable');
    expect(readFileSync(join(root, 'keep.txt'), 'utf8')).toBe('keep');

    const invalid = await run('fs_create', { path: '../x.txt', content: 'x' }, { outcome: 'none' });
    expectFailure(invalid.result, 'path.traversal');
    const sensitive = await run('fs_delete', { path: '.env' }, { outcome: 'none' });
    expectFailure(sensitive.result, 'file.sensitive_blocked');
    const missing = await run('fs_delete', { path: 'missing.txt' }, { outcome: 'none' });
    expectFailure(missing.result, 'file.not_found');
    expect(changeStore.inserted).toHaveLength(0);
  });

  it('asks one approval per call after validation and leaves no temp file at approval time', async () => {
    let filesDuringApproval: string[] = [];
    const { result, requests } = await run(
      'fs_create',
      { path: 'later.txt', content: 'later' },
      {
        onRequest: () => {
          filesDuringApproval = allFiles(root);
        },
      },
    );
    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(1);
    expect(filesDuringApproval).toEqual([]);
    expect(tempFiles()).toEqual([]);
  });

  it('fails with file.cancelled before planning or approval when the call is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const aborted = await run(
      'fs_create',
      { path: 'new.txt', content: 'new' },
      { signal: controller.signal },
    );
    expectFailure(aborted.result, 'file.cancelled');
    expect(aborted.requests).toHaveLength(0);
    expect(existsSync(join(root, 'new.txt'))).toBe(false);
  });

  it('does not write when the call is aborted while the approval is pending', async () => {
    writeFileSync(join(root, 'keep.txt'), 'keep');
    const controller = new AbortController();
    const { result, requests } = await run(
      'fs_edit',
      { path: 'keep.txt', edits: [{ oldText: 'keep', newText: 'changed' }] },
      {
        outcome: 'approved',
        signal: controller.signal,
        onRequest: () => {
          controller.abort();
        },
      },
    );
    expectFailure(result, 'approval.cancelled');
    expect(requests).toHaveLength(1);
    expect(readFileSync(join(root, 'keep.txt'), 'utf8')).toBe('keep');
    expect(changeStore.inserted).toHaveLength(0);
    expect(tempFiles()).toEqual([]);
  });
});

describe('change recording and cleanup', () => {
  it('reports change.record_failed, keeps the file changed and never writes twice on record failure', async () => {
    changeStore.failInsert = true;
    const { result } = await run('fs_create', { path: 'new.txt', content: 'new content' });
    expectFailure(result, 'change.record_failed');
    expect(result.content).toContain('file was changed');
    expect(result.content).toContain('change record could not be saved');
    expect(result.content).not.toContain('new content');
    expect(readFileSync(join(root, 'new.txt'), 'utf8')).toBe('new content');
    expect(changeStore.inserted).toHaveLength(0);
    expect(tempFiles()).toEqual([]);
  });

  it('leaves no temporary file behind when a write fails', async () => {
    writeFileSync(join(root, 'keep.txt'), 'keep');
    const { result } = await run('fs_delete', { path: 'keep.txt' });
    expect(result.ok).toBe(true);
    expect(existsSync(join(root, 'keep.txt'))).toBe(false);
    expect(existsSync(join(root, 'new.txt'))).toBe(false);
    expect(tempFiles()).toEqual([]);
    const linkStat = lstatSync(join(root, '.'));
    expect(linkStat.isDirectory()).toBe(true);
  });
});
