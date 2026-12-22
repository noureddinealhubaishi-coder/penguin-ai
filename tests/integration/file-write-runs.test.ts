import type { AddressInfo } from 'node:net';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SecretStore, SessionStore } from '@penguin/core';
import type { ProviderTransport, ProviderTransportRequest } from '@penguin/providers';
import Fastify from '../../apps/server/node_modules/fastify/fastify.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createApprovalBroker,
  type ApprovalBroker,
} from '../../apps/server/src/approvals/approval-broker';
import { buildServer } from '../../apps/server/src/app';
import { ENGINE_HOST } from '../../apps/server/src/auth';
import { sha256Hex } from '../../apps/server/src/changes/index';
import { createProviderService } from '../../apps/server/src/providers/provider-service';
import { registerRunRoutes } from '../../apps/server/src/routes-runs';
import { createSqliteStore, type SqliteStore } from '../../apps/server/src/storage/session-store';
import { createWorkspaceService } from '../../apps/server/src/workspaces/workspace-service';

const TOKEN = 's5-3b-2-test-local-token-0123456789abcdef';
const DUMMY_KEY = 'sk-dummy-s5-3b-2-run-test-not-a-real-key-12345';
const SECRET_ACCOUNT = 'provider.openai.apiKey';
const SESSION_ID = 'ses_s5_write';
const OTHER_SESSION_ID = 'ses_s5_write_other';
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
  options: { readonly broker?: ApprovalBroker; readonly storeOverride?: SessionStore } = {},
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
    store: options.storeOverride ?? store,
    secretStore,
    authToken: TOKEN,
    providerTransport: transport,
    ...(options.broker ? { approvalBroker: options.broker } : {}),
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

async function postRunWithApproval(
  sessionId: string,
  text: string,
  onApproval: (
    approvalId: string,
    payload: Record<string, unknown>,
    index: number,
  ) => Promise<void> | void,
): Promise<{ status: number; body: string; events: SseEvent[] }> {
  const response = await fetch(`${baseUrl}/sessions/${sessionId}/runs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (response.status !== 200 || !response.body) {
    const body = await response.text();
    return { status: response.status, body, events: [] };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events: SseEvent[] = [];
  let body = '';
  let buffer = '';
  let approvalIndex = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    const chunk = decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    body += chunk;
    buffer += chunk;
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const block = `${buffer.slice(0, boundary)}\n\n`;
      buffer = buffer.slice(boundary + 2);
      for (const event of parseSse(block)) {
        events.push(event);
        if (event.event === 'approval.requested') {
          const payload = event.data['payload'] as Record<string, unknown>;
          approvalIndex += 1;
          await onApproval(String(payload['approvalId']), payload, approvalIndex);
        }
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
  return { status: response.status, body, events };
}

async function approve(approvalId: string): Promise<void> {
  const decision = await app!.inject({
    method: 'POST',
    url: `/sessions/${SESSION_ID}/approvals/${approvalId}/decision`,
    headers: auth,
    payload: { decision: 'approved' },
  });
  expect(decision.statusCode).toBe(200);
}

function completedPayloads(
  events: readonly SseEvent[],
): Array<{ callId: string; toolName: string; ok: boolean; output: string }> {
  return events
    .filter((entry) => entry.event === 'tool.call.completed')
    .map(
      (entry) =>
        entry.data['payload'] as {
          callId: string;
          toolName: string;
          ok: boolean;
          output: string;
        },
    );
}

function allFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      files.push(`${entry}/`, ...allFiles(path));
    } else {
      files.push(entry);
    }
  }
  return files;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'penguin-s5-3b-2-runs-'));
  projectDir = join(directory, 'project');
  dataDir = join(directory, 'data');
  mkdirSync(projectDir, { recursive: true });
  store = createSqliteStore(join(dataDir, 'penguin.db'));
  store.createSession({
    id: SESSION_ID,
    title: 'S5.3b-2 run test',
    createdAt: '2026-12-22T00:00:00.000Z',
  });
  store.createSession({
    id: OTHER_SESSION_ID,
    title: 'Other session',
    createdAt: '2026-12-22T00:00:00.000Z',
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

describe('workspace write tools in a real run', () => {
  it('creates, edits and deletes after approval over HTTP, streams no diff or content and records changes', async () => {
    mkdirSync(join(projectDir, 'src'));
    mkdirSync(join(projectDir, 'notes'));
    const editBefore = 'line one FILE-SECRET-MARKER\nline two\n';
    const editAfter = 'line one FILE-SECRET-MARKER\nline TERM\n';
    writeFileSync(join(projectDir, 'src', 'note.txt'), editBefore);
    writeFileSync(join(projectDir, 'old.txt'), 'OLD-FILE-SECRET-MARKER\n');

    const requests: ProviderRequestBody[] = [];
    await start(
      createApp(
        [
          toolCallsResponse([
            {
              id: 'call_edit',
              name: 'fs_edit',
              input: {
                path: 'src/note.txt',
                edits: [{ oldText: 'line two', newText: 'line TERM' }],
              },
            },
            {
              id: 'call_create',
              name: 'fs_create',
              input: { path: 'notes/new.txt', content: 'created\n' },
            },
            { id: 'call_delete', name: 'fs_delete', input: { path: 'old.txt' } },
          ]),
          textResponse('All changes done'),
        ],
        requests,
      ),
    );
    const workspaceId = await bindWorkspace(SESSION_ID);

    const detailsSeen: Record<string, unknown>[] = [];
    let approvalEventsChecked = 0;
    const run = await postRunWithApproval(
      SESSION_ID,
      'Change the files',
      async (approvalId, payload) => {
        expect(Object.keys(payload).sort()).toEqual(['approvalId', 'kind', 'runId', 'summary']);
        expect(payload['kind']).toBe('tool');
        const detailResponse = await app!.inject({
          method: 'GET',
          url: `/sessions/${SESSION_ID}/approvals/${approvalId}`,
          headers: auth,
        });
        expect(detailResponse.statusCode).toBe(200);
        const approval = (detailResponse.json() as { approval: Record<string, unknown> }).approval;
        expect(approval['status']).toBe('pending');
        expect(approval).not.toHaveProperty('planHash');
        expect(approval).not.toHaveProperty('fingerprint');
        expect(detailResponse.body).not.toContain(projectDir);
        detailsSeen.push(approval);
        approvalEventsChecked += 1;
        await approve(approvalId);
      },
    );
    expect(run.status).toBe(200);
    expect(approvalEventsChecked).toBe(3);

    const requested = run.events.filter((entry) => entry.event === 'approval.requested');
    const resolved = run.events.filter((entry) => entry.event === 'approval.resolved');
    expect(requested).toHaveLength(3);
    expect(resolved).toHaveLength(3);
    expect(
      requested.map((entry) => (entry.data['payload'] as Record<string, unknown>)['summary']),
    ).toEqual([
      'Edit workspace file: src/note.txt (+1 -1)',
      'Create workspace file: notes/new.txt',
      'Delete workspace file: old.txt',
    ]);
    for (const entry of requested) {
      expect(Object.keys(entry.data['payload'] as object).sort()).toEqual([
        'approvalId',
        'kind',
        'runId',
        'summary',
      ]);
    }
    for (const entry of resolved) {
      expect(Object.keys(entry.data['payload'] as object).sort()).toEqual([
        'approvalId',
        'decision',
        'runId',
      ]);
      expect((entry.data['payload'] as Record<string, unknown>)['decision']).toBe('approved');
    }

    const [editDetail, createDetail, deleteDetail] = detailsSeen;
    expect(editDetail).toMatchObject({
      toolName: 'fs_edit',
      action: 'edit',
      path: 'src/note.txt',
      baseHash: sha256Hex(editBefore),
      newHash: sha256Hex(editAfter),
      additions: 1,
      deletions: 1,
      diffTruncated: false,
      newFile: false,
      status: 'pending',
    });
    expect(String(editDetail?.['diff'])).toContain('-line two');
    expect(String(editDetail?.['diff'])).toContain('+line TERM');
    expect(String(editDetail?.['diff'])).not.toContain(projectDir);
    expect(createDetail).toMatchObject({
      toolName: 'fs_create',
      action: 'create',
      path: 'notes/new.txt',
      baseHash: null,
      newHash: sha256Hex('created\n'),
      additions: 1,
      deletions: 0,
      diffTruncated: false,
      newFile: true,
      status: 'pending',
    });
    expect(String(createDetail?.['diff'])).toContain('--- /dev/null');
    expect(deleteDetail).toMatchObject({
      toolName: 'fs_delete',
      action: 'delete',
      path: 'old.txt',
      baseHash: sha256Hex('OLD-FILE-SECRET-MARKER\n'),
      newHash: null,
      additions: 0,
      deletions: 1,
      diffTruncated: false,
      newFile: false,
      status: 'pending',
    });

    expect(readFileSync(join(projectDir, 'src', 'note.txt'), 'utf8')).toBe(editAfter);
    expect(readFileSync(join(projectDir, 'notes', 'new.txt'), 'utf8')).toBe('created\n');
    expect(existsSync(join(projectDir, 'old.txt'))).toBe(false);
    expect(allFiles(projectDir).filter((name) => name.includes('.penguin-tmp-'))).toEqual([]);

    const completed = completedPayloads(run.events);
    expect(completed.map((payload) => payload.callId)).toEqual([
      'call_edit',
      'call_create',
      'call_delete',
    ]);
    expect(completed.every((payload) => payload.ok)).toBe(true);
    const outputs = completed.map((payload) => JSON.parse(payload.output) as Record<string, unknown>);
    expect(outputs[0]).toMatchObject({ path: 'src/note.txt', action: 'edit', additions: 1, deletions: 1 });
    expect(outputs[1]).toMatchObject({ path: 'notes/new.txt', action: 'create', additions: 1 });
    expect(outputs[2]).toMatchObject({ path: 'old.txt', action: 'delete', deletions: 1 });
    for (const payload of completed) {
      expect(payload.output).not.toContain(projectDir);
      expect(payload.output).not.toContain('FILE-SECRET-MARKER');
      expect(payload.output).not.toContain('created');
    }

    const page = store.listWorkspaceChanges(workspaceId);
    expect(page.changes).toHaveLength(3);
    const byCall = new Map(page.changes.map((change) => [change.toolCallId, change]));
    const editChange = byCall.get('call_edit');
    expect(editChange).toMatchObject({
      id: outputs[0]?.['changeId'],
      sessionId: SESSION_ID,
      workspaceId,
      toolName: 'fs_edit',
      path: 'src/note.txt',
      action: 'edit',
      beforeText: editBefore,
      afterText: editAfter,
      beforeHash: sha256Hex(editBefore),
      afterHash: sha256Hex(editAfter),
      additions: 1,
      deletions: 1,
      status: 'applied',
    });
    const createChange = byCall.get('call_create');
    expect(createChange).toMatchObject({
      id: outputs[1]?.['changeId'],
      toolName: 'fs_create',
      path: 'notes/new.txt',
      action: 'create',
      beforeText: null,
      afterText: 'created\n',
      beforeHash: null,
      afterHash: sha256Hex('created\n'),
      additions: 1,
      deletions: 0,
    });
    const deleteChange = byCall.get('call_delete');
    expect(deleteChange).toMatchObject({
      id: outputs[2]?.['changeId'],
      toolName: 'fs_delete',
      path: 'old.txt',
      action: 'delete',
      beforeText: 'OLD-FILE-SECRET-MARKER\n',
      afterText: null,
      beforeHash: sha256Hex('OLD-FILE-SECRET-MARKER\n'),
      afterHash: null,
      additions: 0,
      deletions: 1,
    });
    const runId = (run.events.find((entry) => entry.event === 'run.started')?.data[
      'payload'
    ] as Record<string, unknown>)['runId'];
    for (const change of page.changes) {
      expect(change.runId).toBe(runId);
    }

    // Neither the diff nor the disk content of the edited and deleted files leaves the
    // token-protected approval details.
    expect(run.body).not.toContain('FILE-SECRET-MARKER');
    expect(run.body).not.toContain('OLD-FILE-SECRET-MARKER');
    expect(run.body).not.toContain('--- a/');
    expect(run.body).not.toContain('+line TERM');
    const providerPayload = JSON.stringify(requests);
    expect(providerPayload).not.toContain('FILE-SECRET-MARKER');
    expect(providerPayload).not.toContain('OLD-FILE-SECRET-MARKER');
    expect(providerPayload).not.toContain('+line TERM');
    const messagePayload = JSON.stringify(store.listMessages(SESSION_ID));
    expect(messagePayload).not.toContain('FILE-SECRET-MARKER');
    expect(messagePayload).not.toContain('OLD-FILE-SECRET-MARKER');
    expect(messagePayload).not.toContain('+line TERM');
    expect(JSON.stringify(requests)).not.toContain(TOKEN);
    expect(run.body).not.toContain(TOKEN);

    const offered = (requests[0]?.tools ?? []).map((tool) => tool.function?.name);
    expect(offered).toEqual([
      'fs_list',
      'fs_read',
      'fs_search',
      'fs_create',
      'fs_edit',
      'fs_delete',
    ]);
    expect(offered).not.toContain('cmd_run');
    expect(store.listMessages(SESSION_ID).map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'tool',
      'assistant',
    ]);
  });

  it('keeps every recorded change after a server restart and keeps recording new changes', async () => {
    const requests: ProviderRequestBody[] = [];
    await start(
      createApp(
        [
          toolCallsResponse([
            { id: 'call_1', name: 'fs_create', input: { path: 'first.txt', content: 'first\n' } },
          ]),
          textResponse('Created'),
        ],
        requests,
      ),
    );
    const workspaceId = await bindWorkspace(SESSION_ID);
    const firstRun = await postRunWithApproval(SESSION_ID, 'Create first', async (approvalId) => {
      await approve(approvalId);
    });
    expect(firstRun.status).toBe(200);
    const firstPayload = JSON.parse(completedPayloads(firstRun.events)[0]?.output ?? '{}') as {
      changeId?: string;
    };
    const firstId = String(firstPayload.changeId);
    expect(store.getChange(firstId)).toBeDefined();
    expect(store.getChange(firstId)?.afterText).toBe('first\n');

    await stopServer();
    store.close();
    store = createSqliteStore(join(dataDir, 'penguin.db'));
    secretStore = createFakeSecretStore();
    secretStore.values.set(SECRET_ACCOUNT, DUMMY_KEY);

    expect(store.getChange(firstId)).toMatchObject({
      path: 'first.txt',
      afterText: 'first\n',
      status: 'applied',
    });

    const secondRequests: ProviderRequestBody[] = [];
    await start(
      createApp(
        [
          toolCallsResponse([
            {
              id: 'call_2',
              name: 'fs_edit',
              input: { path: 'first.txt', edits: [{ oldText: 'first', newText: 'second' }] },
            },
          ]),
          textResponse('Edited'),
        ],
        secondRequests,
      ),
    );
    const secondRun = await postRunWithApproval(SESSION_ID, 'Edit first', async (approvalId) => {
      await approve(approvalId);
    });
    expect(secondRun.status).toBe(200);
    const secondPayload = JSON.parse(completedPayloads(secondRun.events)[0]?.output ?? '{}') as {
      changeId?: string;
    };
    expect(store.getChange(String(secondPayload.changeId))).toMatchObject({
      path: 'first.txt',
      beforeText: 'first\n',
      afterText: 'second\n',
    });
    expect(store.getChange(firstId)?.afterText).toBe('first\n');
    expect(store.listWorkspaceChanges(workspaceId).changes).toHaveLength(2);
  });

  it('leaves the disk unchanged on denial, expiry and cancellation', async () => {
    writeFileSync(join(projectDir, 'keep.txt'), 'keep me\n');

    const denyRequests: ProviderRequestBody[] = [];
    await start(
      createApp(
        [
          toolCallsResponse([
            { id: 'call_1', name: 'fs_delete', input: { path: 'keep.txt' } },
          ]),
          textResponse('Denied done'),
        ],
        denyRequests,
      ),
    );
    const workspaceId = await bindWorkspace(SESSION_ID);
    const denied = await postRunWithApproval(SESSION_ID, 'Delete it', async (approvalId) => {
      const decision = await app!.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/approvals/${approvalId}/decision`,
        headers: auth,
        payload: { decision: 'denied' },
      });
      expect(decision.statusCode).toBe(200);
    });
    expect(denied.status).toBe(200);
    expect(completedPayloads(denied.events)[0]?.output).toContain('approval.denied');
    expect(readFileSync(join(projectDir, 'keep.txt'), 'utf8')).toBe('keep me\n');
    expect(store.listWorkspaceChanges(workspaceId).changes).toHaveLength(0);

    await stopServer();
    const expireRequests: ProviderRequestBody[] = [];
    await start(
      createApp(
        [
          toolCallsResponse([
            { id: 'call_1', name: 'fs_create', input: { path: 'never.txt', content: 'never\n' } },
          ]),
          textResponse('Expired done'),
        ],
        expireRequests,
        { broker: createApprovalBroker({ expiryMs: 25 }) },
      ),
    );
    const expired = await postRun(SESSION_ID, 'Create it');
    expect(expired.status).toBe(200);
    expect(expired.events.filter((entry) => entry.event === 'approval.requested')).toHaveLength(1);
    expect(completedPayloads(expired.events)[0]?.output).toContain('approval.expired');
    expect(existsSync(join(projectDir, 'never.txt'))).toBe(false);
    expect(store.listWorkspaceChanges(workspaceId).changes).toHaveLength(0);

    await stopServer();
    writeFileSync(join(projectDir, 'keep.txt'), 'keep me\n');
    const cancelRequests: ProviderRequestBody[] = [];
    await start(
      createApp(
        [
          toolCallsResponse([
            {
              id: 'call_1',
              name: 'fs_edit',
              input: { path: 'keep.txt', edits: [{ oldText: 'keep', newText: 'changed' }] },
            },
          ]),
          textResponse('Never reached'),
        ],
        cancelRequests,
      ),
    );
    let cancelStatus = 0;
    const cancelled = await postRunWithApproval(SESSION_ID, 'Edit it', async () => {
      const cancel = await app!.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/runs/cancel`,
        headers: auth,
      });
      cancelStatus = cancel.statusCode;
      expect(cancel.json()).toEqual({ cancelled: true });
    });
    expect(cancelled.status).toBe(200);
    expect(cancelStatus).toBe(200);
    expect(completedPayloads(cancelled.events)[0]?.output).toContain('approval.cancelled');
    expect(cancelled.events.at(-1)?.event).toBe('run.aborted');
    expect(readFileSync(join(projectDir, 'keep.txt'), 'utf8')).toBe('keep me\n');
    expect(store.listWorkspaceChanges(workspaceId).changes).toHaveLength(0);
    expect(allFiles(projectDir).filter((name) => name.includes('.penguin-tmp-'))).toEqual([]);
  });

  it('returns file.changed_conflict when the file changes while approval is pending', async () => {
    const path = join(projectDir, 'race.txt');
    writeFileSync(path, 'original\n');
    const requests: ProviderRequestBody[] = [];
    await start(
      createApp(
        [
          toolCallsResponse([
            {
              id: 'call_1',
              name: 'fs_edit',
              input: { path: 'race.txt', edits: [{ oldText: 'original', newText: 'mine' }] },
            },
          ]),
          textResponse('Conflict handled'),
        ],
        requests,
      ),
    );
    const workspaceId = await bindWorkspace(SESSION_ID);
    const run = await postRunWithApproval(SESSION_ID, 'Edit race', async (approvalId) => {
      writeFileSync(path, 'external change\n');
      await approve(approvalId);
    });
    expect(run.status).toBe(200);
    const output = completedPayloads(run.events)[0];
    expect(output?.ok).toBe(false);
    expect(output?.output).toContain('file.changed_conflict');
    expect(readFileSync(path, 'utf8')).toBe('external change\n');
    expect(store.listWorkspaceChanges(workspaceId).changes).toHaveLength(0);
    expect(allFiles(projectDir).filter((name) => name.includes('.penguin-tmp-'))).toEqual([]);
    expect(run.body).not.toContain('external change');
  });

  it('blocks .git, sensitive files and links without asking for approval', async () => {
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    writeFileSync(join(projectDir, '.git', 'config'), 'GIT-CONFIG-SECRET');
    writeFileSync(join(projectDir, '.env'), 'ENV-WRITE-SECRET');
    writeFileSync(join(projectDir, 'private.pem'), 'PEM-WRITE-SECRET');
    const outsideFile = join(directory, 'outside.txt');
    writeFileSync(outsideFile, 'OUTSIDE-WRITE-SECRET');
    const hasSymlink = process.platform !== 'win32';
    if (hasSymlink) {
      symlinkSync(outsideFile, join(projectDir, 'link.txt'));
    }

    const calls: Array<{ id: string; name: string; input: unknown }> = [
      { id: 'call_1', name: 'fs_delete', input: { path: '.git/config' } },
      { id: 'call_2', name: 'fs_create', input: { path: '.git/new.txt', content: 'x' } },
      { id: 'call_3', name: 'fs_edit', input: { path: '.env', edits: [{ oldText: 'ENV', newText: 'X' }] } },
      { id: 'call_4', name: 'fs_delete', input: { path: 'private.pem' } },
    ];
    if (hasSymlink) {
      calls.push({ id: 'call_5', name: 'fs_delete', input: { path: 'link.txt' } });
    }
    const requests: ProviderRequestBody[] = [];
    await start(createApp([toolCallsResponse(calls), textResponse('Blocked')], requests));
    const workspaceId = await bindWorkspace(SESSION_ID);
    let approvalRequests = 0;
    const run = await postRunWithApproval(SESSION_ID, 'Try blocked writes', async () => {
      approvalRequests += 1;
    });
    expect(run.status).toBe(200);
    expect(approvalRequests).toBe(0);
    expect(run.events.filter((entry) => entry.event === 'approval.requested')).toHaveLength(0);
    const completed = completedPayloads(run.events);
    expect(completed).toHaveLength(calls.length);
    expect(completed.every((payload) => payload.ok === false)).toBe(true);
    const expectedCodes = [
      'file.sensitive_blocked',
      'file.sensitive_blocked',
      'file.sensitive_blocked',
      'file.sensitive_blocked',
      ...(hasSymlink ? ['path.symlink'] : []),
    ];
    completed.forEach((payload, index) => {
      expect(payload.output, payload.callId).toContain(expectedCodes[index] ?? 'missing');
    });
    expect(readFileSync(join(projectDir, '.git', 'config'), 'utf8')).toBe('GIT-CONFIG-SECRET');
    expect(readFileSync(join(projectDir, '.env'), 'utf8')).toBe('ENV-WRITE-SECRET');
    expect(readFileSync(join(projectDir, 'private.pem'), 'utf8')).toBe('PEM-WRITE-SECRET');
    expect(existsSync(join(projectDir, '.git', 'new.txt'))).toBe(false);
    if (hasSymlink) {
      expect(readFileSync(outsideFile, 'utf8')).toBe('OUTSIDE-WRITE-SECRET');
    }
    const everywhere = `${run.body}\n${JSON.stringify(requests)}\n${JSON.stringify(store.listMessages(SESSION_ID))}`;
    for (const secret of [
      'GIT-CONFIG-SECRET',
      'ENV-WRITE-SECRET',
      'PEM-WRITE-SECRET',
      'OUTSIDE-WRITE-SECRET',
    ]) {
      expect(everywhere).not.toContain(secret);
    }
    expect(store.listWorkspaceChanges(workspaceId).changes).toHaveLength(0);
  });

  it('offers write tools only for a bound session with a broker and a change service, never cmd_run', async () => {
    const unboundRequests: ProviderRequestBody[] = [];
    await start(createApp([textResponse('Unbound answer')], unboundRequests));
    const unbound = await postRun(SESSION_ID, 'No tools');
    expect(unbound.status).toBe(200);
    expect('tools' in (unboundRequests[0] ?? {})).toBe(false);
    await stopServer();

    const boundRequests: ProviderRequestBody[] = [];
    await start(createApp([textResponse('Bound answer')], boundRequests));
    await bindWorkspace(SESSION_ID);
    const bound = await postRun(SESSION_ID, 'All tools');
    expect(bound.status).toBe(200);
    const offered = (boundRequests[0]?.tools ?? []).map((tool) => tool.function?.name);
    expect(offered).toEqual([
      'fs_list',
      'fs_read',
      'fs_search',
      'fs_create',
      'fs_edit',
      'fs_delete',
    ]);
    expect(offered).not.toContain('cmd_run');
    for (const url of ['/changes', '/workspaces/ws_1/changes', '/sessions/ses/changes']) {
      const response = await app!.inject({ method: 'GET', url, headers: auth });
      expect(response.statusCode, url).toBe(404);
    }
    await stopServer();

    // A store without the change store methods keeps the bound session read-only.
    const changeStoreKeys: ReadonlySet<string> = new Set([
      'insertChange',
      'getChange',
      'listWorkspaceChanges',
      'listSessionChanges',
      'appliedMigrations',
      'file',
    ]);
    const sessionAndWorkspaceStore = Object.fromEntries(
      Object.entries(store).filter(([key]) => !changeStoreKeys.has(key)),
    );
    const readOnlyRequests: ProviderRequestBody[] = [];
    await start(
      createApp([textResponse('Read only answer')], readOnlyRequests, {
        storeOverride: sessionAndWorkspaceStore as unknown as SessionStore,
      }),
    );
    const readOnly = await postRun(SESSION_ID, 'Read only');
    expect(readOnly.status).toBe(200);
    expect((readOnlyRequests[0]?.tools ?? []).map((tool) => tool.function?.name)).toEqual([
      'fs_list',
      'fs_read',
      'fs_search',
    ]);
    await stopServer();

    // Without an approval broker the bound session also stays read-only.
    const directApp = Fastify({ logger: false });
    const directRequests: ProviderRequestBody[] = [];
    const queue: ScriptedResponse[] = [textResponse('No broker answer')];
    const transport: ProviderTransport = async (request: ProviderTransportRequest) => {
      directRequests.push(JSON.parse(request.body) as ProviderRequestBody);
      const next = queue.shift();
      if (!next) {
        throw new Error('No scripted provider response left');
      }
      return next;
    };
    const providerService = createProviderService({ store, secretStore });
    const workspaceService = createWorkspaceService({ store });
    registerRunRoutes(directApp, {
      store,
      providerService,
      workspaceService,
      providerTransport: transport,
    });
    await directApp.listen({ host: '127.0.0.1', port: 0 });
    const directAddress = directApp.server.address() as AddressInfo;
    const directResponse = await fetch(
      `http://127.0.0.1:${directAddress.port}/sessions/${SESSION_ID}/runs`,
      {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'No broker' }),
      },
    );
    expect(directResponse.status).toBe(200);
    await directResponse.text();
    expect((directRequests[0]?.tools ?? []).map((tool) => tool.function?.name)).toEqual([
      'fs_list',
      'fs_read',
      'fs_search',
    ]);
    await directApp.close();

    const noCommandRequests: ProviderRequestBody[] = [];
    await start(
      createApp(
        [
          toolCallsResponse([{ id: 'call_1', name: 'cmd_run', input: { command: 'echo hi' } }]),
          textResponse('No command'),
        ],
        noCommandRequests,
      ),
    );
    const noCommand = await postRun(SESSION_ID, 'Run a command');
    expect(noCommand.status).toBe(200);
    const commandResult = completedPayloads(noCommand.events)[0];
    expect(commandResult?.ok).toBe(false);
    expect(commandResult?.output).toContain('Unknown tool: cmd_run');
    expect((noCommandRequests[0]?.tools ?? []).map((tool) => tool.function?.name)).not.toContain(
      'cmd_run',
    );
  });

  it('reports change.record_failed without rewriting or rolling back the changed file', async () => {
    const failingStore = {
      ...store,
      insertChange() {
        throw new Error('Simulated storage failure');
      },
    } as unknown as SessionStore;
    const requests: ProviderRequestBody[] = [];
    await start(
      createApp(
        [
          toolCallsResponse([
            { id: 'call_1', name: 'fs_create', input: { path: 'saved.txt', content: 'SAVED-CONTENT' } },
          ]),
          textResponse('Record failed handled'),
        ],
        requests,
        { storeOverride: failingStore },
      ),
    );
    const workspaceId = await bindWorkspace(SESSION_ID);
    const run = await postRunWithApproval(SESSION_ID, 'Create saved', async (approvalId) => {
      await approve(approvalId);
    });
    expect(run.status).toBe(200);
    const output = completedPayloads(run.events)[0];
    expect(output?.ok).toBe(false);
    expect(output?.output).toContain('change.record_failed');
    expect(output?.output).toContain('file was changed');
    expect(output?.output).toContain('change record could not be saved');
    expect(output?.output).not.toContain('SAVED-CONTENT');
    expect(readFileSync(join(projectDir, 'saved.txt'), 'utf8')).toBe('SAVED-CONTENT');
    expect(store.listWorkspaceChanges(workspaceId).changes).toHaveLength(0);
    expect(allFiles(projectDir).filter((name) => name.includes('.penguin-tmp-'))).toEqual([]);
  });
});
