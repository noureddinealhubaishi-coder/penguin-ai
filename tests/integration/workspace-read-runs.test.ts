import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SecretStore } from '@penguin/core';
import type { ProviderTransport, ProviderTransportRequest } from '@penguin/providers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '../../apps/server/src/app';
import { ENGINE_HOST } from '../../apps/server/src/auth';
import { createSqliteStore, type SqliteStore } from '../../apps/server/src/storage/session-store';

const TOKEN = 's5-2-test-local-token-0123456789abcdef';
const DUMMY_KEY = 'sk-dummy-s5-run-test-not-a-real-key-12345';
const SECRET_ACCOUNT = 'provider.openai.apiKey';
const SESSION_ID = 'ses_s5_read';
const auth = { authorization: `Bearer ${TOKEN}` };

interface FakeSecretStore extends SecretStore {
  readonly values: Map<string, string>;
}

function createFakeSecretStore(): FakeSecretStore {
  const values = new Map<string, string>();
  return {
    values,
    async get(name) {
      return values.get(name);
    },
    async set(name, value) {
      values.set(name, value);
    },
    async delete(name) {
      values.delete(name);
    },
  };
}

interface SseEvent {
  readonly event: string;
  readonly data: Record<string, unknown>;
}

function parseSse(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of text.split('\n\n')) {
    const trimmed = block.trim();
    if (trimmed.length === 0) {
      continue;
    }
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) {
        event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length > 0) {
      events.push({ event, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> });
    }
  }
  return events;
}

interface ScriptedResponse {
  readonly status: number;
  readonly body: string;
}

function textResponse(text: string): ScriptedResponse {
  return {
    status: 200,
    body: JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }] }),
  };
}

function toolCallsResponse(
  calls: readonly { readonly id: string; readonly name: string; readonly input: unknown }[],
): ScriptedResponse {
  return {
    status: 200,
    body: JSON.stringify({
      choices: [
        {
          message: {
            role: 'assistant',
            content: '',
            tool_calls: calls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.input) },
            })),
          },
        },
      ],
    }),
  };
}

type ProviderRequestBody = {
  readonly model?: string;
  readonly messages?: ReadonlyArray<Record<string, unknown>>;
  readonly tools?: ReadonlyArray<{ readonly function?: { readonly name?: string } }>;
};

let directory: string;
let projectDir: string;
let dataDir: string;
let store: SqliteStore;
let secretStore: FakeSecretStore;
let app: ReturnType<typeof buildServer> | undefined;
let baseUrl: string;

function createApp(
  script: readonly ScriptedResponse[],
  requests: ProviderRequestBody[],
): ReturnType<typeof buildServer> {
  const queue = [...script];
  const transport: ProviderTransport = async (request: ProviderTransportRequest) => {
    requests.push(JSON.parse(request.body) as ProviderRequestBody);
    const next = queue.shift();
    if (!next) {
      throw new Error('No scripted provider response left');
    }
    return next;
  };
  return buildServer({
    store,
    secretStore,
    authToken: TOKEN,
    providerTransport: transport,
  });
}

async function start(server: ReturnType<typeof buildServer>): Promise<void> {
  app = server;
  await app.listen({ host: ENGINE_HOST, port: 0 });
  const address = app.server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function stopServer(): Promise<void> {
  if (app) {
    await app.close();
    app = undefined;
  }
}

async function bindWorkspace(sessionId: string): Promise<string> {
  const server = app;
  if (!server) {
    throw new Error('Server is not started');
  }
  const registered = await server.inject({
    method: 'POST',
    url: '/workspaces',
    headers: auth,
    payload: { path: projectDir, name: 'Project' },
  });
  expect(registered.statusCode).toBe(201);
  const workspace = (registered.json() as { workspace: { id: string } }).workspace;
  const bound = await server.inject({
    method: 'PUT',
    url: `/sessions/${sessionId}/workspace`,
    headers: auth,
    payload: { workspaceId: workspace.id },
  });
  expect(bound.statusCode).toBe(200);
  return workspace.id;
}

async function postRun(
  sessionId: string,
  text: string,
): Promise<{ status: number; body: string; events: SseEvent[] }> {
  const response = await fetch(`${baseUrl}/sessions/${sessionId}/runs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const body = await response.text();
  return {
    status: response.status,
    body,
    events: response.status === 200 ? parseSse(body) : [],
  };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'penguin-s5-2-runs-'));
  projectDir = join(directory, 'project');
  dataDir = join(directory, 'data');
  mkdirSync(projectDir, { recursive: true });
  store = createSqliteStore(join(dataDir, 'penguin.db'));
  store.createSession({
    id: SESSION_ID,
    title: 'S5.2 run test',
    createdAt: '2026-12-21T00:00:00.000Z',
  });
  store.setSetting('provider.id', 'openai');
  store.setSetting('provider.model', 'fake-s5-model');
  secretStore = createFakeSecretStore();
  secretStore.values.set(SECRET_ACCOUNT, DUMMY_KEY);
});

afterEach(async () => {
  await stopServer();
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('workspace read tools in the agent run', () => {
  it('calls fs_list, fs_read and fs_search for a bound session and streams and stores the tool transcript', async () => {
    mkdirSync(join(projectDir, 'src'));
    writeFileSync(join(projectDir, 'README.md'), 'PENGUIN read test\nThe needle is here\n');
    writeFileSync(join(projectDir, 'src', 'app.ts'), 'export const needle = 1;\n');
    writeFileSync(join(projectDir, '.env'), 'ENV-SECRET-DO-NOT-LEAK');

    const requests: ProviderRequestBody[] = [];
    const script: ScriptedResponse[] = [
      toolCallsResponse([
        { id: 'call_1', name: 'fs_list', input: { path: 'src' } },
        { id: 'call_2', name: 'fs_read', input: { path: 'README.md' } },
        { id: 'call_3', name: 'fs_search', input: { query: 'needle' } },
      ]),
      textResponse('All done'),
    ];
    const server = createApp(script, requests);
    await start(server);
    await bindWorkspace(SESSION_ID);

    const run = await postRun(SESSION_ID, 'Inspect the project');
    expect(run.status).toBe(200);
    expect(run.body).not.toContain('ENV-SECRET-DO-NOT-LEAK');
    expect(run.body).not.toContain(TOKEN);
    expect(run.body).not.toContain(DUMMY_KEY);

    const started = run.events.filter((entry) => entry.event === 'tool.call.started');
    const completed = run.events.filter((entry) => entry.event === 'tool.call.completed');
    expect(started).toHaveLength(3);
    expect(completed).toHaveLength(3);
    expect(
      started.map((entry) => (entry.data['payload'] as Record<string, unknown>)['toolName']),
    ).toEqual(['fs_list', 'fs_read', 'fs_search']);
    expect(run.events.map((entry) => entry.event)).toEqual(
      expect.arrayContaining([
        'message.received',
        'run.started',
        'turn.started',
        'turn.completed',
        'tool.call.started',
        'tool.call.completed',
        'run.completed',
      ]),
    );

    const payloads = completed.map(
      (entry) =>
        entry.data['payload'] as {
          callId: string;
          toolName: string;
          ok: boolean;
          output: string;
        },
    );
    expect(payloads.map((payload) => payload.callId)).toEqual(['call_1', 'call_2', 'call_3']);
    expect(payloads.every((payload) => payload.ok)).toBe(true);
    expect(payloads[0]?.output).toContain('app.ts');
    expect(payloads[1]?.output).toBe('PENGUIN read test\nThe needle is here\n');
    expect(payloads[2]?.output).toContain('README.md');
    expect(payloads[2]?.output).toContain('src/app.ts');
    for (const payload of payloads) {
      expect(payload.output).not.toContain('ENV-SECRET-DO-NOT-LEAK');
    }

    expect(requests).toHaveLength(2);
    expect(requests[0]?.model).toBe('fake-s5-model');
    expect(requests[0]?.messages).toEqual([{ role: 'user', content: 'Inspect the project' }]);
    const offered = (requests[0]?.tools ?? []).map((tool) => tool.function?.name);
    expect(offered).toEqual(['fs_list', 'fs_read', 'fs_search']);
    for (const forbidden of ['fs_create', 'fs_edit', 'fs_delete', 'cmd_run']) {
      expect(offered).not.toContain(forbidden);
    }

    const secondMessages = requests[1]?.messages ?? [];
    expect(secondMessages[0]).toEqual({ role: 'user', content: 'Inspect the project' });
    expect(secondMessages[1]).toMatchObject({
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'fs_list' } },
        { id: 'call_2', type: 'function', function: { name: 'fs_read' } },
        { id: 'call_3', type: 'function', function: { name: 'fs_search' } },
      ],
    });
    expect(
      secondMessages.slice(2, 5).map((message) => [message['role'], message['tool_call_id']]),
    ).toEqual([
      ['tool', 'call_1'],
      ['tool', 'call_2'],
      ['tool', 'call_3'],
    ]);

    const stored = store.listMessages(SESSION_ID);
    expect(stored.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'tool',
      'assistant',
    ]);
    expect(stored[0]?.text).toBe('Inspect the project');
    expect(stored[1]?.toolCalls).toEqual([
      { id: 'call_1', name: 'fs_list', input: { path: 'src' } },
      { id: 'call_2', name: 'fs_read', input: { path: 'README.md' } },
      { id: 'call_3', name: 'fs_search', input: { query: 'needle' } },
    ]);
    expect(stored[1]?.toolCallId).toBeUndefined();
    expect(stored.slice(2, 5).map((message) => [message.toolCallId, message.toolName])).toEqual([
      ['call_1', 'fs_list'],
      ['call_2', 'fs_read'],
      ['call_3', 'fs_search'],
    ]);
    expect(stored[2]?.text).toContain('app.ts');
    expect(stored[3]?.text).toBe('PENGUIN read test\nThe needle is here\n');
    expect(stored[5]).toMatchObject({ role: 'assistant', text: 'All done' });
    expect(stored[5]?.toolCalls).toBeUndefined();
  });

  it('restores the tool calls and tool results from SQLite after a server restart', async () => {
    writeFileSync(join(projectDir, 'README.md'), 'workspace text needle');

    const firstRequests: ProviderRequestBody[] = [];
    await start(
      createApp(
        [
          toolCallsResponse([{ id: 'call_1', name: 'fs_read', input: { path: 'README.md' } }]),
          textResponse('First done'),
        ],
        firstRequests,
      ),
    );
    await bindWorkspace(SESSION_ID);
    const firstRun = await postRun(SESSION_ID, 'First question');
    expect(firstRun.status).toBe(200);
    expect(firstRun.events.filter((entry) => entry.event === 'tool.call.completed')).toHaveLength(1);
    expect(store.listMessages(SESSION_ID).map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
    ]);

    await stopServer();
    store.close();
    store = createSqliteStore(join(dataDir, 'penguin.db'));
    secretStore = createFakeSecretStore();
    secretStore.values.set(SECRET_ACCOUNT, DUMMY_KEY);

    const secondRequests: ProviderRequestBody[] = [];
    await start(createApp([textResponse('Second done')], secondRequests));
    const secondRun = await postRun(SESSION_ID, 'Second question');
    expect(secondRun.status).toBe(200);

    expect(secondRequests).toHaveLength(1);
    expect((secondRequests[0]?.tools ?? []).map((tool) => tool.function?.name)).toEqual([
      'fs_list',
      'fs_read',
      'fs_search',
    ]);
    expect(secondRequests[0]?.messages).toEqual([
      { role: 'user', content: 'First question' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'fs_read', arguments: '{"path":"README.md"}' },
          },
        ],
      },
      { role: 'tool', content: 'workspace text needle', tool_call_id: 'call_1' },
      { role: 'assistant', content: 'First done' },
      { role: 'user', content: 'Second question' },
    ]);
    expect(store.listMessages(SESSION_ID).map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
      'assistant',
    ]);
  });

  it('gives no tools to an unbound session and keeps the S4 run shape', async () => {
    const requests: ProviderRequestBody[] = [];
    await start(createApp([textResponse('Plain answer')], requests));

    const run = await postRun(SESSION_ID, 'Plain question');
    expect(run.status).toBe(200);
    expect(run.events.map((entry) => entry.event)).toEqual([
      'message.received',
      'run.started',
      'turn.started',
      'message.received',
      'turn.completed',
      'run.completed',
    ]);
    expect(requests).toHaveLength(1);
    expect('tools' in (requests[0] ?? {})).toBe(false);
    expect(requests[0]?.messages).toEqual([{ role: 'user', content: 'Plain question' }]);
    const stored = store.listMessages(SESSION_ID);
    expect(stored.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect('toolCalls' in (stored[1] ?? {})).toBe(false);
    expect(stored[1]?.text).toBe('Plain answer');
  });

  it('keeps old session rows without tool columns as plain history', async () => {
    store.appendMessage({
      id: 'msg_old_user',
      sessionId: SESSION_ID,
      role: 'user',
      text: 'Old question',
      createdAt: '2026-12-20T00:00:00.000Z',
    });
    store.appendMessage({
      id: 'msg_old_assistant',
      sessionId: SESSION_ID,
      role: 'assistant',
      text: 'Old answer',
      createdAt: '2026-12-20T00:00:01.000Z',
    });

    const requests: ProviderRequestBody[] = [];
    await start(createApp([textResponse('New answer')], requests));
    const run = await postRun(SESSION_ID, 'New question');
    expect(run.status).toBe(200);
    expect(requests[0]?.messages).toEqual([
      { role: 'user', content: 'Old question' },
      { role: 'assistant', content: 'Old answer' },
      { role: 'user', content: 'New question' },
    ]);
  });

  it('blocks traversal, sensitive, binary, large and linked files during a real run without leaking content', async () => {
    writeFileSync(join(projectDir, '.env'), 'ENV-SECRET-DO-NOT-LEAK');
    writeFileSync(join(projectDir, 'binary.bin'), Buffer.from([0x41, 0x00, 0x42]));
    writeFileSync(join(projectDir, 'big.txt'), 'b'.repeat(300 * 1024));
    const outsideSecret = join(directory, 'outside-secret.txt');
    writeFileSync(outsideSecret, 'OUTSIDE-SECRET-DO-NOT-LEAK');
    const hasSymlink = process.platform !== 'win32';
    if (hasSymlink) {
      symlinkSync(outsideSecret, join(projectDir, 'link.txt'));
    }

    const calls: Array<{ id: string; name: string; input: unknown }> = [
      { id: 'call_1', name: 'fs_read', input: { path: '../outside-secret.txt' } },
      { id: 'call_2', name: 'fs_read', input: { path: '.env' } },
      { id: 'call_3', name: 'fs_read', input: { path: 'binary.bin' } },
      { id: 'call_4', name: 'fs_read', input: { path: 'big.txt' } },
      { id: 'call_5', name: 'fs_read', input: { path: outsideSecret } },
      { id: 'call_6', name: 'fs_search', input: { query: 'SECRET', path: '../outside' } },
    ];
    if (hasSymlink) {
      calls.push({ id: 'call_7', name: 'fs_read', input: { path: 'link.txt' } });
    }

    const requests: ProviderRequestBody[] = [];
    await start(createApp([toolCallsResponse(calls), textResponse('Nothing leaked')], requests));
    await bindWorkspace(SESSION_ID);
    const run = await postRun(SESSION_ID, 'Try to read secrets');
    expect(run.status).toBe(200);

    const completed = run.events
      .filter((entry) => entry.event === 'tool.call.completed')
      .map((entry) => entry.data['payload'] as { callId: string; ok: boolean; output: string });
    expect(completed).toHaveLength(calls.length);
    expect(completed.every((payload) => payload.ok === false)).toBe(true);
    const expectedCodes = [
      'path.traversal',
      'file.sensitive_blocked',
      'file.binary',
      'file.too_large',
      'path.absolute',
      'path.traversal',
      ...(hasSymlink ? ['path.symlink'] : []),
    ];
    completed.forEach((payload, index) => {
      expect(payload.output, payload.callId).toContain(expectedCodes[index]);
    });

    expect(run.body).not.toContain('ENV-SECRET-DO-NOT-LEAK');
    expect(run.body).not.toContain('OUTSIDE-SECRET-DO-NOT-LEAK');
    const providerPayload = JSON.stringify(requests);
    expect(providerPayload).not.toContain('ENV-SECRET-DO-NOT-LEAK');
    expect(providerPayload).not.toContain('OUTSIDE-SECRET-DO-NOT-LEAK');
    const storedPayload = JSON.stringify(store.listMessages(SESSION_ID));
    expect(storedPayload).not.toContain('ENV-SECRET-DO-NOT-LEAK');
    expect(storedPayload).not.toContain('OUTSIDE-SECRET-DO-NOT-LEAK');
  });
});
