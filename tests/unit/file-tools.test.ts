import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Tool, ToolResult } from '@penguin/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createWorkspaceReadTools,
  isSensitiveWorkspacePath,
  MAX_LIST_ENTRIES,
  MAX_OUTPUT_CHARS,
  MAX_READ_BYTES,
  MAX_SEARCH_QUERY_LENGTH,
  MAX_SEARCH_RESULTS,
  WORKSPACE_READ_TOOL_NAMES,
} from '../../apps/server/src/tools/index';

let directory: string;
let root: string;
let outside: string;
let tools: readonly Tool[];

function runTool(name: string, input: unknown, signal?: AbortSignal): Promise<ToolResult> {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) {
    throw new Error(`Missing tool: ${name}`);
  }
  return tool.run(input, {
    sessionId: 'ses_1',
    runId: 'run_1',
    turnId: 'turn_1',
    callId: 'call_1',
    ...(signal ? { signal } : {}),
  });
}

function jsonResult(result: ToolResult): Record<string, unknown> {
  expect(result.ok).toBe(true);
  return JSON.parse(result.content) as Record<string, unknown>;
}

function runToolWithApproval(
  name: string,
  input: unknown,
  requestApproval: (
    request: Record<string, unknown>,
  ) => Promise<'approved' | 'denied' | 'expired' | 'cancelled'>,
): Promise<ToolResult> {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) {
    throw new Error(`Missing tool: ${name}`);
  }
  return tool.run(input, {
    sessionId: 'ses_1',
    runId: 'run_1',
    turnId: 'turn_1',
    callId: 'call_1',
    requestApproval: (request) => requestApproval(request as unknown as Record<string, unknown>),
  });
}

const SENSITIVE_PATHS = [
  '.env',
  '.env.local',
  'certs/private.pem',
  'certs/server.key',
  'keys/id_rsa',
  'keys/id_rsa.pub',
  'config/credentials.json',
  'config/secrets.yaml',
  '.npmrc',
  '.git/config',
  'wordpress/wp-config.php',
  'secrets/token.txt',
  '.git/HEAD',
] as const;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'penguin-s5-tools-'));
  root = join(directory, 'project');
  outside = join(directory, 'outside');
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  tools = createWorkspaceReadTools({ root: realpathSync(root) });
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('workspace read tool set', () => {
  it('offers only the three read tools and no write or command tool', () => {
    expect(tools.map((tool) => tool.name)).toEqual([...WORKSPACE_READ_TOOL_NAMES]);
    expect(tools.map((tool) => tool.name)).toEqual(['fs_list', 'fs_read', 'fs_search']);
    for (const tool of tools) {
      expect(tool.inputSchema['type']).toBe('object');
      expect(tool.inputSchema['additionalProperties']).toBe(false);
    }
    for (const forbidden of ['fs_create', 'fs_edit', 'fs_delete', 'cmd_run']) {
      expect(tools.some((tool) => tool.name === forbidden)).toBe(false);
    }
  });

  it('matches the sensitive path list case-insensitively on every segment', () => {
    for (const path of SENSITIVE_PATHS) {
      expect(isSensitiveWorkspacePath(path), path).toBe(true);
    }
    expect(isSensitiveWorkspacePath('.ENV.PRODUCTION')).toBe(true);
    expect(isSensitiveWorkspacePath('nested/.env')).toBe(true);
    expect(isSensitiveWorkspacePath('nested/.git/config')).toBe(true);
    expect(isSensitiveWorkspacePath('.git/HEAD')).toBe(true);
    expect(isSensitiveWorkspacePath('.git/objects/ab')).toBe(true);
    expect(isSensitiveWorkspacePath('secrets/file.txt')).toBe(true);
    expect(isSensitiveWorkspacePath('my-secrets/file.txt')).toBe(false);
    expect(isSensitiveWorkspacePath('src/env.ts')).toBe(false);
    expect(isSensitiveWorkspacePath('src/keys.ts')).toBe(false);
    expect(isSensitiveWorkspacePath('docs/credentials.md')).toBe(true);
    expect(isSensitiveWorkspacePath('')).toBe(false);
  });
});

describe('fs_list', () => {
  it('lists files and folders in sorted order at the root and in a subfolder', async () => {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'README.md'), 'hello');
    writeFileSync(join(root, 'src', 'index.ts'), 'export {};');

    const atRoot = jsonResult(await runTool('fs_list', {}));
    expect(atRoot).toEqual({
      path: '',
      entries: [
        { name: 'README.md', type: 'file', size: 5 },
        { name: 'src', type: 'dir' },
      ],
      truncated: false,
    });

    const dot = jsonResult(await runTool('fs_list', { path: '.' }));
    expect(dot).toEqual(atRoot);

    const inFolder = jsonResult(await runTool('fs_list', { path: 'src' }));
    expect(inFolder).toEqual({
      path: 'src',
      entries: [{ name: 'index.ts', type: 'file', size: 10 }],
      truncated: false,
    });
  });

  it('hides sensitive entries from the listing', async () => {
    writeFileSync(join(root, 'safe.txt'), 'ok');
    for (const path of ['.env', '.env.local', 'credentials.json', 'secrets.txt', '.npmrc']) {
      writeFileSync(join(root, path), 'hidden');
    }
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git', 'config'), 'hidden');
    writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main');

    const listing = jsonResult(await runTool('fs_list', {}));
    const names = (listing['entries'] as Array<{ name: string }>).map((entry) => entry.name);
    expect(names).toEqual(['safe.txt']);

    for (const path of ['.git', '.git/HEAD', '.git/config']) {
      const blocked = await runTool('fs_list', { path });
      expect(blocked.ok, path).toBe(false);
      expect(blocked.content, path).toContain('file.sensitive_blocked');
    }
  });

  it.skipIf(process.platform === 'win32')('hides symbolic links from the listing', async () => {
    writeFileSync(join(outside, 'secret.txt'), 'outside');
    writeFileSync(join(root, 'real.txt'), 'real');
    symlinkSync(outside, join(root, 'linked-dir'), 'dir');
    symlinkSync(join(outside, 'secret.txt'), join(root, 'linked-file.txt'));

    const listing = jsonResult(await runTool('fs_list', {}));
    const names = (listing['entries'] as Array<{ name: string }>).map((entry) => entry.name);
    expect(names).toEqual(['real.txt']);
  });

  it('rejects invalid input with file.invalid_input', async () => {
    for (const input of [
      null,
      'src',
      42,
      ['src'],
      { path: 7 },
      { extra: true },
      { path: 'a', x: 1 },
    ]) {
      const result = await runTool('fs_list', input);
      expect(result.ok, JSON.stringify(input)).toBe(false);
      expect(result.content).toContain('file.invalid_input');
    }
    const tooLong = await runTool('fs_list', { path: 'a'.repeat(2000) });
    expect(tooLong.ok).toBe(false);
    expect(tooLong.content).toContain('file.invalid_input');
  });

  it('rejects unsafe paths through the S5.1 path guard', async () => {
    const cases: Array<{ path: string; code: string }> = [
      { path: '../outside', code: 'path.traversal' },
      { path: '/etc', code: 'path.absolute' },
      { path: 'C:/Windows', code: 'path.absolute' },
      { path: '//server/share', code: 'path.unc' },
      { path: 'src\\index.ts', code: 'path.invalid' },
      { path: 'src//next', code: 'path.invalid' },
      { path: '.env', code: 'file.sensitive_blocked' },
    ];
    for (const entry of cases) {
      const result = await runTool('fs_list', { path: entry.path });
      expect(result.ok, entry.path).toBe(false);
      expect(result.content, entry.path).toContain(entry.code);
    }
  });

  it('returns file.not_found, file.not_directory and file.cancelled', async () => {
    writeFileSync(join(root, 'file.txt'), 'text');
    const missing = await runTool('fs_list', { path: 'missing' });
    expect(missing.ok).toBe(false);
    expect(missing.content).toContain('file.not_found');

    const file = await runTool('fs_list', { path: 'file.txt' });
    expect(file.ok).toBe(false);
    expect(file.content).toContain('file.not_directory');

    const controller = new AbortController();
    controller.abort();
    const cancelled = await runTool('fs_list', {}, controller.signal);
    expect(cancelled.ok).toBe(false);
    expect(cancelled.content).toContain('file.cancelled');
  });

  it('caps the number of listed entries and marks the result truncated', async () => {
    const total = MAX_LIST_ENTRIES + 5;
    for (let index = 0; index < total; index += 1) {
      writeFileSync(join(root, `file-${String(index).padStart(4, '0')}.txt`), 'x');
    }
    const listing = jsonResult(await runTool('fs_list', {}));
    expect((listing['entries'] as unknown[]).length).toBe(MAX_LIST_ENTRIES);
    expect(listing['truncated']).toBe(true);
  });
});

describe('fs_read', () => {
  it('reads a UTF-8 text file and caps very long output', async () => {
    writeFileSync(join(root, 'note.txt'), 'مرحبا\nsecond line\n');
    const result = await runTool('fs_read', { path: 'note.txt' });
    expect(result).toEqual({ ok: true, content: 'مرحبا\nsecond line\n' });

    const large = 'a'.repeat(100_000);
    writeFileSync(join(root, 'large.txt'), large);
    const capped = await runTool('fs_read', { path: 'large.txt' });
    expect(capped.ok).toBe(true);
    expect(capped.content.startsWith('a'.repeat(MAX_OUTPUT_CHARS))).toBe(true);
    expect(capped.content).toContain('[truncated: showing');
    expect(capped.content.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS + 80);
  });

  it('rejects every sensitive path without leaking its content', async () => {
    for (const [index, path] of SENSITIVE_PATHS.entries()) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), `SECRET-VALUE-${index}-DO-NOT-LEAK`);
      const result = await runTool('fs_read', { path });
      expect(result.ok, path).toBe(false);
      expect(result.content, path).toContain('file.sensitive_blocked');
      expect(result.content, path).not.toContain(`SECRET-VALUE-${index}`);
    }
  });

  it('asks for explicit approval for approvable sensitive files and reads only after approval', async () => {
    const approvable = [
      '.env',
      '.ENV.PRODUCTION',
      'nested/.env.local',
      'credentials.json',
      'Secrets/token.txt',
      'wordpress/WP-Config.php',
    ];
    for (const [index, path] of approvable.entries()) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      const content = `APPROVED-VALUE-${index}`;
      writeFileSync(join(root, path), content);
      const requests: Array<Record<string, unknown>> = [];
      const result = await runToolWithApproval('fs_read', { path }, async (request) => {
        requests.push(request);
        return 'approved';
      });
      expect(result.ok, path).toBe(true);
      expect(result.content, path).toBe(content);
      expect(requests, path).toHaveLength(1);
      expect(requests[0]?.['kind']).toBe('tool');
      const summary = String(requests[0]?.['summary']);
      expect(summary).toContain(path);
      expect(summary).not.toContain(content);
      expect(JSON.stringify(requests[0])).not.toContain(content);
      const details = requests[0]?.['details'] as Record<string, unknown>;
      expect(details['toolName']).toBe('fs_read');
      expect(details['action']).toBe('read');
      expect(details['path']).toBe(path);
      expect(details['reasonCode']).toBe('sensitive_file');
      expect(JSON.stringify(requests[0])).not.toContain('APPROVED-VALUE');
    }
  });

  it('keeps the block for approvable files when approval is denied, expired, cancelled or absent', async () => {
    writeFileSync(join(root, '.env'), 'ENV-SECRET-DO-NOT-LEAK');
    for (const status of ['denied', 'expired', 'cancelled'] as const) {
      const result = await runToolWithApproval('fs_read', { path: '.env' }, async () => status);
      expect(result.ok, status).toBe(false);
      expect(result.content, status).toContain(`approval.${status}`);
      expect(result.content, status).not.toContain('ENV-SECRET-DO-NOT-LEAK');
    }
    const withoutCoordinator = await runTool('fs_read', { path: '.env' });
    expect(withoutCoordinator.ok).toBe(false);
    expect(withoutCoordinator.content).toContain('file.sensitive_blocked');
    expect(withoutCoordinator.content).not.toContain('ENV-SECRET-DO-NOT-LEAK');
  });

  it('never asks for approval for keys, .npmrc or any .git path', async () => {
    const blocked = [
      'certs/private.pem',
      'certs/server.key',
      'keys/id_rsa',
      '.npmrc',
      '.git/config',
      '.git/HEAD',
    ];
    for (const path of blocked) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), `HARD-BLOCKED-${path}`);
      let asked = 0;
      const result = await runToolWithApproval('fs_read', { path }, async () => {
        asked += 1;
        return 'approved';
      });
      expect(asked, path).toBe(0);
      expect(result.ok, path).toBe(false);
      expect(result.content, path).toContain('file.sensitive_blocked');
      expect(result.content, path).not.toContain('HARD-BLOCKED');
    }
  });

  it('does not ask for approval from fs_list or fs_search for approvable sensitive files', async () => {
    writeFileSync(join(root, '.env'), 'needle in env');
    writeFileSync(join(root, 'credentials.json'), 'needle in credentials');
    let asked = 0;
    const list = await runToolWithApproval('fs_list', {}, async () => {
      asked += 1;
      return 'approved';
    });
    expect(list.ok).toBe(true);
    expect(list.content).not.toContain('.env');
    expect(list.content).not.toContain('credentials.json');
    const search = await runToolWithApproval(
      'fs_search',
      { query: 'needle', path: '.env' },
      async () => {
        asked += 1;
        return 'approved';
      },
    );
    expect(search.ok).toBe(false);
    expect(search.content).toContain('file.sensitive_blocked');
    const recursive = await runToolWithApproval('fs_search', { query: 'needle' }, async () => {
      asked += 1;
      return 'approved';
    });
    expect(recursive.ok).toBe(true);
    expect(recursive.content).not.toContain('needle in env');
    expect(asked).toBe(0);
  });

  it('rejects binary files by NUL byte, invalid UTF-8 and control characters', async () => {
    writeFileSync(join(root, 'nul.bin'), Buffer.from([0x41, 0x00, 0x42]));
    writeFileSync(join(root, 'utf8.bin'), Buffer.from([0xff, 0xfe, 0x41]));
    writeFileSync(join(root, 'control.bin'), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    for (const path of ['nul.bin', 'utf8.bin', 'control.bin']) {
      const result = await runTool('fs_read', { path });
      expect(result.ok, path).toBe(false);
      expect(result.content, path).toContain('file.binary');
    }
  });

  it('enforces the 256 KiB read limit', async () => {
    writeFileSync(join(root, 'too-big.txt'), 'a'.repeat(MAX_READ_BYTES + 1));
    const tooBig = await runTool('fs_read', { path: 'too-big.txt' });
    expect(tooBig.ok).toBe(false);
    expect(tooBig.content).toContain('file.too_large');

    writeFileSync(join(root, 'at-limit.txt'), 'b'.repeat(MAX_READ_BYTES));
    const atLimit = await runTool('fs_read', { path: 'at-limit.txt' });
    expect(atLimit.ok).toBe(true);
    expect(atLimit.content.startsWith('b')).toBe(true);
  });

  it('rejects traversal, absolute paths, UNC paths and symlinks', async () => {
    writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE-CONTENT');
    writeFileSync(join(root, 'file.txt'), 'inside');
    const cases: Array<{ path: string; code: string }> = [
      { path: '../outside/secret.txt', code: 'path.traversal' },
      { path: outside + '/secret.txt', code: 'path.absolute' },
      { path: '//server/share/file.txt', code: 'path.unc' },
      { path: 'sub/../../outside/secret.txt', code: 'path.traversal' },
      { path: 'file.txt\u0000.png', code: 'path.nul' },
    ];
    for (const entry of cases) {
      const result = await runTool('fs_read', { path: entry.path });
      expect(result.ok, entry.path).toBe(false);
      expect(result.content, entry.path).toContain(entry.code);
      expect(result.content).not.toContain('OUTSIDE-CONTENT');
      expect(result.content).not.toContain('outside');
    }
    if (process.platform !== 'win32') {
      symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
      const linked = await runTool('fs_read', { path: 'link.txt' });
      expect(linked.ok).toBe(false);
      expect(linked.content).toContain('path.symlink');
      expect(linked.content).not.toContain('OUTSIDE-CONTENT');
    }
  });

  it('rejects strict schema violations and non-file targets', async () => {
    mkdirSync(join(root, 'folder'));
    const cases: unknown[] = [
      null,
      {},
      { path: '' },
      { path: '   ' },
      { path: 42 },
      { path: 'file.txt', extra: 'no' },
      { path: 'a'.repeat(2000) },
    ];
    for (const input of cases) {
      const result = await runTool('fs_read', input);
      expect(result.ok, JSON.stringify(input)).toBe(false);
      expect(result.content).toContain('file.invalid_input');
    }
    writeFileSync(join(root, 'file.txt'), 'text');
    const folder = await runTool('fs_read', { path: 'folder' });
    expect(folder.ok).toBe(false);
    expect(folder.content).toContain('file.not_file');
    const missing = await runTool('fs_read', { path: 'missing.txt' });
    expect(missing.ok).toBe(false);
    expect(missing.content).toContain('file.not_found');
  });

  it('fails with path.unstable when the guard cannot prove a stable file', async () => {
    writeFileSync(join(root, 'note.txt'), 'stable');
    const canonicalRoot = realpathSync(root);
    const target = join(canonicalRoot, 'note.txt');
    let targetCalls = 0;
    const unstable = createWorkspaceReadTools({
      root: canonicalRoot,
      pathGuard: {
        fs: {
          lstatSync: (path) => lstatSync(path),
          statSync: (path) => statSync(path),
          realpathSync: (path) => {
            if (path === target) {
              targetCalls += 1;
              if (targetCalls === 2) {
                return `${target}-changed`;
              }
            }
            return realpathSync(path);
          },
        },
      },
    });
    const tool = unstable.find((entry) => entry.name === 'fs_read');
    const result = await tool?.run(
      { path: 'note.txt' },
      { sessionId: 'ses_1', runId: 'run_1', turnId: 'turn_1', callId: 'call_1' },
    );
    expect(result?.ok).toBe(false);
    expect(result?.content).toContain('path.unstable');
  });
});

describe('fs_search', () => {
  it('finds case-insensitive matches with path and line number', async () => {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'README.md'), 'First line\nThe NEEDLE is here\nlast');
    writeFileSync(join(root, 'src', 'app.ts'), 'const needle = 1;\nconst other = 2;\n');

    const result = jsonResult(await runTool('fs_search', { query: 'needle' }));
    expect(result['truncated']).toBe(false);
    expect(result['matches']).toEqual([
      { path: 'README.md', line: 2, text: 'The NEEDLE is here' },
      { path: 'src/app.ts', line: 1, text: 'const needle = 1;' },
    ]);

    const limited = jsonResult(await runTool('fs_search', { query: 'needle', path: 'src' }));
    expect(limited['path']).toBe('src');
    expect(limited['matches']).toEqual([
      { path: 'src/app.ts', line: 1, text: 'const needle = 1;' },
    ]);

    const single = jsonResult(await runTool('fs_search', { query: 'needle', path: 'README.md' }));
    expect(single['matches']).toEqual([{ path: 'README.md', line: 2, text: 'The NEEDLE is here' }]);
  });

  it('skips sensitive, binary, oversized files, .git and links', async () => {
    writeFileSync(join(root, 'safe.txt'), 'needle in safe file');
    writeFileSync(join(root, '.env'), 'needle in env');
    writeFileSync(join(root, 'secrets.json'), 'needle in secrets');
    writeFileSync(
      join(root, 'binary.bin'),
      Buffer.concat([Buffer.from('needle'), Buffer.from([0])]),
    );
    writeFileSync(join(root, 'big.txt'), `needle ${'x'.repeat(MAX_READ_BYTES)}`);
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git', 'config'), 'needle in git config');
    writeFileSync(join(root, '.git', 'description'), 'needle in git description');
    if (process.platform !== 'win32') {
      writeFileSync(join(outside, 'linked.txt'), 'needle in linked file');
      symlinkSync(join(outside, 'linked.txt'), join(root, 'linked.txt'));
    }

    const result = jsonResult(await runTool('fs_search', { query: 'needle' }));
    expect(result['matches']).toEqual([{ path: 'safe.txt', line: 1, text: 'needle in safe file' }]);
  });

  it('caps the number of search results and marks them truncated', async () => {
    const lines = Array.from({ length: MAX_SEARCH_RESULTS + 20 }, (_, index) => `needle ${index}`);
    writeFileSync(join(root, 'many.txt'), lines.join('\n'));

    const result = jsonResult(await runTool('fs_search', { query: 'needle' }));
    expect((result['matches'] as unknown[]).length).toBe(MAX_SEARCH_RESULTS);
    expect(result['truncated']).toBe(true);
    expect((await runTool('fs_search', { query: 'needle' })).content.length).toBeLessThanOrEqual(
      MAX_OUTPUT_CHARS,
    );
  });

  it('rejects invalid input, unsafe paths and explicit binary or large files', async () => {
    const invalidInputs: unknown[] = [
      null,
      {},
      { query: '' },
      { query: '   ' },
      { query: 5 },
      { query: 'needle', path: 5 },
      { query: 'needle', extra: true },
      { query: 'a'.repeat(MAX_SEARCH_QUERY_LENGTH + 1) },
    ];
    for (const input of invalidInputs) {
      const result = await runTool('fs_search', input);
      expect(result.ok, JSON.stringify(input)).toBe(false);
      expect(result.content).toContain('file.invalid_input');
    }

    writeFileSync(join(root, '.env'), 'needle');
    const sensitive = await runTool('fs_search', { query: 'needle', path: '.env' });
    expect(sensitive.ok).toBe(false);
    expect(sensitive.content).toContain('file.sensitive_blocked');

    const traversal = await runTool('fs_search', { query: 'needle', path: '../outside' });
    expect(traversal.ok).toBe(false);
    expect(traversal.content).toContain('path.traversal');

    const absolute = await runTool('fs_search', { query: 'needle', path: outside });
    expect(absolute.ok).toBe(false);
    expect(absolute.content).toContain('path.absolute');

    writeFileSync(join(root, 'binary.bin'), Buffer.from([0x41, 0x00]));
    const binary = await runTool('fs_search', { query: 'needle', path: 'binary.bin' });
    expect(binary.ok).toBe(false);
    expect(binary.content).toContain('file.binary');

    writeFileSync(join(root, 'big.txt'), 'a'.repeat(MAX_READ_BYTES + 1));
    const tooLarge = await runTool('fs_search', { query: 'needle', path: 'big.txt' });
    expect(tooLarge.ok).toBe(false);
    expect(tooLarge.content).toContain('file.too_large');

    const missing = await runTool('fs_search', { query: 'needle', path: 'missing' });
    expect(missing.ok).toBe(false);
    expect(missing.content).toContain('file.not_found');
  });

  it('stops when the call is cancelled', async () => {
    writeFileSync(join(root, 'safe.txt'), 'needle');
    const controller = new AbortController();
    controller.abort();
    const result = await runTool('fs_search', { query: 'needle' }, controller.signal);
    expect(result.ok).toBe(false);
    expect(result.content).toContain('file.cancelled');
  });
});
