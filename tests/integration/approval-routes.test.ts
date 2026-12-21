import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SecretStore } from '@penguin/core';
import type { ProviderTransport, ProviderTransportRequest } from '@penguin/providers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createApprovalBroker,
  type ApprovalBroker,
} from '../../apps/server/src/approvals/approval-broker';
import { buildServer } from '../../apps/server/src/app';
import { ENGINE_HOST } from '../../apps/server/src/auth';
import { createSqliteStore, type SqliteStore } from '../../apps/server/src/storage/session-store';

const TOKEN = 's5-3a-test-local-token-0123456789abcdef';
const DUMMY_KEY = 'sk-dummy-s5-3a-run-test-not-a-real-key-12345';
const SECRET_ACCOUNT = 'provider.openai.apiKey';
const SESSION_ID = 'ses_s5_approval';
const OTHER_SESSION_ID = 'ses_s5_other';
const SECRET_TEXT = 'ENV-SECRET-DO-NOT-LEAK';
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

function parseBlocks(text: string): SseEvent[] {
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
  approvalBroker?: ApprovalBroker,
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
    ...(approvalBroker ? { approvalBroker } : {}),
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

async function bindWorkspace(sessionId: string): Promise<void> {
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
    events: response.status === 200 ? parseBlocks(body) : [],
  };
}

async function postRunWithApproval(
  sessionId: string,
  text: string,
  onApproval: (approvalId: string, payload: Record<string, unknown>) => Promise<void> | void,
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
      for (const event of parseBlocks(block)) {
        events.push(event);
        if (event.event === 'approval.requested') {
          const payload = event.data['payload'] as Record<string, unknown>;
          await onApproval(String(payload['approvalId']), payload);
        }
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
  return { status: response.status, body, events };
}

function approvalEvents(events: readonly SseEvent[]): SseEvent[] {
  return events.filter(
    (entry) => entry.event === 'approval.requested' || entry.event === 'approval.resolved',
  );
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'penguin-s5-3a-routes-'));
  projectDir = join(directory, 'project');
  dataDir = join(directory, 'data');
  mkdirSync(projectDir, { recursive: true });
  store = createSqliteStore(join(dataDir, 'penguin.db'));
  store.createSession({
    id: SESSION_ID,
    title: 'S5.3a approval test',
    createdAt: '2026-12-21T00:00:00.000Z',
  });
  store.createSession({
    id: OTHER_SESSION_ID,
    title: 'Other session',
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

describe('approval routes: guards, methods and errors', () => {
  it('uses the local token and CORS allow-list, adds no PATCH route and returns clear not-found codes', async () => {
    await start(createApp([], []));

    const noTokenGet = await app!.inject({
      method: 'GET',
      url: `/sessions/${SESSION_ID}/approvals/apr_1`,
    });
    expect(noTokenGet.statusCode).toBe(401);
    expect(noTokenGet.json()).toMatchObject({ error: { code: 'auth.required' } });

    const noTokenDecision = await app!.inject({
      method: 'POST',
      url: `/sessions/${SESSION_ID}/approvals/apr_1/decision`,
      payload: { decision: 'approved' },
    });
    expect(noTokenDecision.statusCode).toBe(401);

    const preflight = await app!.inject({
      method: 'OPTIONS',
      url: `/sessions/${SESSION_ID}/approvals/apr_1/decision`,
      headers: {
        origin: 'http://127.0.0.1:5173',
        'access-control-request-method': 'POST',
      },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-methods']).toBe(
      'GET, POST, PUT, DELETE, OPTIONS',
    );
    expect(String(preflight.headers['access-control-allow-methods'])).not.toContain('PATCH');

    const patch = await app!.inject({
      method: 'PATCH',
      url: `/sessions/${SESSION_ID}/approvals/apr_1`,
      headers: auth,
    });
    expect(patch.statusCode).toBe(404);

    const unknownSession = await app!.inject({
      method: 'GET',
      url: '/sessions/ses_missing/approvals/apr_1',
      headers: auth,
    });
    expect(unknownSession.statusCode).toBe(404);
    expect(unknownSession.json()).toMatchObject({ error: { code: 'session.not_found' } });

    const unknownApproval = await app!.inject({
      method: 'GET',
      url: `/sessions/${SESSION_ID}/approvals/apr_1`,
      headers: auth,
    });
    expect(unknownApproval.statusCode).toBe(404);
    expect(unknownApproval.json()).toMatchObject({ error: { code: 'approval.not_found' } });

    const invalidDecision = await app!.inject({
      method: 'POST',
      url: `/sessions/${SESSION_ID}/approvals/apr_1/decision`,
      headers: auth,
      payload: { decision: 'maybe' },
    });
    expect(invalidDecision.statusCode).toBe(400);
    expect(invalidDecision.json()).toMatchObject({ error: { code: 'approval.decision_invalid' } });
  });
});

describe('approval gate in a real run', () => {
  it('pauses a sensitive read, shows details without content, accepts one approval and resumes', async () => {
    writeFileSync(join(projectDir, '.env'), SECRET_TEXT);

    const requests: ProviderRequestBody[] = [];
    await start(
      createApp(
        [
          toolCallsResponse([{ id: 'call_1', name: 'fs_read', input: { path: '.env' } }]),
          textResponse('Read done'),
        ],
        requests,
      ),
    );
    await bindWorkspace(SESSION_ID);

    let approvalIdSeen = '';
    let pendingDetails: Record<string, unknown> | undefined;
    let decided: Record<string, unknown> | undefined;
    let secondDecisionStatus = 0;

    const run = await postRunWithApproval(SESSION_ID, 'Read .env', async (approvalId, payload) => {
      approvalIdSeen = approvalId;
      expect(approvalId).toMatch(/^apr_/);
      expect(Object.keys(payload).sort()).toEqual(['approvalId', 'kind', 'runId', 'summary']);
      expect(payload['kind']).toBe('tool');
      expect(String(payload['summary'])).toContain('.env');
      expect(JSON.stringify(payload)).not.toContain(SECRET_TEXT);

      const get = await app!.inject({
        method: 'GET',
        url: `/sessions/${SESSION_ID}/approvals/${approvalId}`,
        headers: auth,
      });
      expect(get.statusCode).toBe(200);
      expect(get.headers['cache-control']).toBe('no-store');
      pendingDetails = (get.json() as { approval: Record<string, unknown> }).approval;
      expect(pendingDetails).toMatchObject({
        approvalId,
        sessionId: SESSION_ID,
        runId: payload['runId'],
        callId: 'call_1',
        kind: 'tool',
        toolName: 'fs_read',
        action: 'read',
        path: '.env',
        reasonCode: 'sensitive_file',
        status: 'pending',
      });
      expect(
        Date.parse(String(pendingDetails['expiresAt'])) -
          Date.parse(String(pendingDetails['createdAt'])),
      ).toBe(120_000);
      expect(JSON.stringify(pendingDetails)).not.toContain(SECRET_TEXT);
      expect(Object.keys(pendingDetails)).not.toContain('fingerprint');

      const decision = await app!.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/approvals/${approvalId}/decision`,
        headers: auth,
        payload: { decision: 'approved' },
      });
      expect(decision.statusCode).toBe(200);
      decided = (decision.json() as { approval: Record<string, unknown> }).approval;
      expect(decided).toMatchObject({ status: 'approved', decision: 'approved' });
      expect(typeof decided['resolvedAt']).toBe('string');

      const again = await app!.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/approvals/${approvalId}/decision`,
        headers: auth,
        payload: { decision: 'denied' },
      });
      secondDecisionStatus = again.statusCode;
      expect(again.json()).toMatchObject({ error: { code: 'approval.already_resolved' } });
    });

    expect(run.status).toBe(200);
    expect(approvalIdSeen).not.toBe('');
    expect(pendingDetails).toBeDefined();
    expect(decided).toBeDefined();
    expect(secondDecisionStatus).toBe(409);

    const eventTypes = run.events.map((entry) => entry.event);
    expect(eventTypes).toEqual(
      expect.arrayContaining([
        'tool.call.started',
        'approval.requested',
        'approval.resolved',
        'tool.call.completed',
        'run.completed',
      ]),
    );
    expect(eventTypes.indexOf('approval.requested')).toBeLessThan(
      eventTypes.indexOf('approval.resolved'),
    );
    expect(eventTypes.indexOf('approval.resolved')).toBeLessThan(
      eventTypes.indexOf('tool.call.completed'),
    );

    const resolved = run.events.find((entry) => entry.event === 'approval.resolved');
    expect(Object.keys((resolved?.data['payload'] ?? {}) as object).sort()).toEqual([
      'approvalId',
      'decision',
      'runId',
    ]);
    expect(resolved?.data['payload']).toMatchObject({
      approvalId: approvalIdSeen,
      decision: 'approved',
    });

    for (const event of approvalEvents(run.events)) {
      expect(JSON.stringify(event)).not.toContain(SECRET_TEXT);
    }

    const completed = run.events
      .filter((entry) => entry.event === 'tool.call.completed')
      .map((entry) => entry.data['payload'] as { ok: boolean; output: string });
    expect(completed).toHaveLength(1);
    expect(completed[0]?.ok).toBe(true);
    expect(completed[0]?.output).toBe(SECRET_TEXT);

    const after = await app!.inject({
      method: 'GET',
      url: `/sessions/${SESSION_ID}/approvals/${approvalIdSeen}`,
      headers: auth,
    });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toMatchObject({
      approval: { status: 'approved', decision: 'approved' },
    });

    expect(requests).toHaveLength(2);
    expect((requests[0]?.tools ?? []).map((tool) => tool.function?.name)).toEqual([
      'fs_list',
      'fs_read',
      'fs_search',
    ]);
    for (const forbidden of ['fs_create', 'fs_edit', 'fs_delete', 'cmd_run']) {
      expect((requests[0]?.tools ?? []).map((tool) => tool.function?.name)).not.toContain(
        forbidden,
      );
    }
  });

  it('keeps the block and leaks nothing when the owner denies the request', async () => {
    writeFileSync(join(projectDir, '.env'), SECRET_TEXT);
    const requests: ProviderRequestBody[] = [];
    await start(
      createApp(
        [
          toolCallsResponse([{ id: 'call_1', name: 'fs_read', input: { path: '.env' } }]),
          textResponse('Denied path'),
        ],
        requests,
      ),
    );
    await bindWorkspace(SESSION_ID);

    let approvalIdSeen = '';
    const run = await postRunWithApproval(SESSION_ID, 'Read .env', async (approvalId) => {
      approvalIdSeen = approvalId;
      const decision = await app!.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/approvals/${approvalId}/decision`,
        headers: auth,
        payload: { decision: 'denied' },
      });
      expect(decision.statusCode).toBe(200);
      expect(decision.json()).toMatchObject({
        approval: { status: 'denied', decision: 'denied' },
      });
    });

    expect(run.status).toBe(200);
    const resolved = run.events.find((entry) => entry.event === 'approval.resolved');
    expect(resolved?.data['payload']).toMatchObject({
      approvalId: approvalIdSeen,
      decision: 'denied',
    });
    const completed = run.events
      .filter((entry) => entry.event === 'tool.call.completed')
      .map((entry) => entry.data['payload'] as { ok: boolean; output: string });
    expect(completed[0]?.ok).toBe(false);
    expect(completed[0]?.output).toContain('approval.denied');
    expect(completed[0]?.output).not.toContain(SECRET_TEXT);
    expect(run.body).not.toContain(SECRET_TEXT);
    expect(run.body).not.toContain(TOKEN);
    expect(run.events.map((entry) => entry.event)).toContain('run.completed');

    const detail = await app!.inject({
      method: 'GET',
      url: `/sessions/${SESSION_ID}/approvals/${approvalIdSeen}`,
      headers: auth,
    });
    expect(detail.json()).toMatchObject({
      approval: { status: 'denied', decision: 'denied' },
    });
    expect(detail.body).not.toContain(SECRET_TEXT);

    const stored = JSON.stringify(store.listMessages(SESSION_ID));
    expect(stored).toContain('approval.denied');
    expect(stored).not.toContain(SECRET_TEXT);
    const providerPayload = JSON.stringify(requests);
    expect(providerPayload).toContain('approval.denied');
    expect(providerPayload).not.toContain(SECRET_TEXT);
  });

  it('binds the approval to its session and keeps it pending after a wrong-session or invalid decision', async () => {
    writeFileSync(join(projectDir, '.env'), SECRET_TEXT);
    const requests: ProviderRequestBody[] = [];
    await start(
      createApp(
        [
          toolCallsResponse([{ id: 'call_1', name: 'fs_read', input: { path: '.env' } }]),
          textResponse('Handled'),
        ],
        requests,
      ),
    );
    await bindWorkspace(SESSION_ID);

    let statusBeforeFinal: string | undefined;
    const run = await postRunWithApproval(SESSION_ID, 'Read .env', async (approvalId) => {
      const wrongSession = await app!.inject({
        method: 'POST',
        url: `/sessions/${OTHER_SESSION_ID}/approvals/${approvalId}/decision`,
        headers: auth,
        payload: { decision: 'approved' },
      });
      expect(wrongSession.statusCode).toBe(404);
      expect(wrongSession.json()).toMatchObject({ error: { code: 'approval.not_found' } });

      const wrongSessionGet = await app!.inject({
        method: 'GET',
        url: `/sessions/${OTHER_SESSION_ID}/approvals/${approvalId}`,
        headers: auth,
      });
      expect(wrongSessionGet.statusCode).toBe(404);

      const invalid = await app!.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/approvals/${approvalId}/decision`,
        headers: auth,
        payload: { decision: 'yes' },
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json()).toMatchObject({ error: { code: 'approval.decision_invalid' } });

      const still = await app!.inject({
        method: 'GET',
        url: `/sessions/${SESSION_ID}/approvals/${approvalId}`,
        headers: auth,
      });
      statusBeforeFinal = (still.json() as { approval: { status: string } }).approval.status;
      expect(statusBeforeFinal).toBe('pending');

      const denied = await app!.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/approvals/${approvalId}/decision`,
        headers: auth,
        payload: { decision: 'denied' },
      });
      expect(denied.statusCode).toBe(200);
    });

    expect(run.status).toBe(200);
    expect(statusBeforeFinal).toBe('pending');
    expect(run.body).not.toContain(SECRET_TEXT);
  });

  it('auto-denies after expiry and keeps the expired path blocked', async () => {
    writeFileSync(join(projectDir, '.env'), SECRET_TEXT);
    const requests: ProviderRequestBody[] = [];
    const broker = createApprovalBroker({ expiryMs: 25 });
    await start(
      createApp(
        [
          toolCallsResponse([{ id: 'call_1', name: 'fs_read', input: { path: '.env' } }]),
          textResponse('Expired path'),
        ],
        requests,
        broker,
      ),
    );
    await bindWorkspace(SESSION_ID);

    const run = await postRun(SESSION_ID, 'Read .env');
    expect(run.status).toBe(200);
    const requested = run.events.find((entry) => entry.event === 'approval.requested');
    const approvalId = String(
      ((requested?.data['payload'] ?? {}) as Record<string, unknown>)['approvalId'],
    );
    const resolved = run.events.find((entry) => entry.event === 'approval.resolved');
    expect(resolved?.data['payload']).toMatchObject({
      approvalId,
      decision: 'denied',
    });
    const completed = run.events
      .filter((entry) => entry.event === 'tool.call.completed')
      .map((entry) => entry.data['payload'] as { ok: boolean; output: string });
    expect(completed[0]?.ok).toBe(false);
    expect(completed[0]?.output).toContain('approval.expired');
    expect(run.body).not.toContain(SECRET_TEXT);
    expect(JSON.stringify(store.listMessages(SESSION_ID))).not.toContain(SECRET_TEXT);
    expect(JSON.stringify(requests)).not.toContain(SECRET_TEXT);

    const detail = await app!.inject({
      method: 'GET',
      url: `/sessions/${SESSION_ID}/approvals/${approvalId}`,
      headers: auth,
    });
    expect(detail.json()).toMatchObject({ approval: { status: 'expired' } });
    const late = await app!.inject({
      method: 'POST',
      url: `/sessions/${SESSION_ID}/approvals/${approvalId}/decision`,
      headers: auth,
      payload: { decision: 'approved' },
    });
    expect(late.statusCode).toBe(409);
    expect(late.json()).toMatchObject({ error: { code: 'approval.already_resolved' } });
  });

  it('cancels a pending approval when the run is cancelled and ends with run.aborted', async () => {
    writeFileSync(join(projectDir, '.env'), SECRET_TEXT);
    const requests: ProviderRequestBody[] = [];
    await start(
      createApp(
        [
          toolCallsResponse([{ id: 'call_1', name: 'fs_read', input: { path: '.env' } }]),
          textResponse('Never reached'),
        ],
        requests,
      ),
    );
    await bindWorkspace(SESSION_ID);

    let approvalIdSeen = '';
    let cancelStatus = 0;
    const run = await postRunWithApproval(SESSION_ID, 'Read .env', async (approvalId) => {
      approvalIdSeen = approvalId;
      const cancel = await app!.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/runs/cancel`,
        headers: auth,
      });
      cancelStatus = cancel.statusCode;
      expect(cancel.json()).toEqual({ cancelled: true });
    });

    expect(run.status).toBe(200);
    expect(cancelStatus).toBe(200);
    const eventTypes = run.events.map((entry) => entry.event);
    expect(eventTypes).toContain('approval.requested');
    expect(eventTypes).toContain('approval.resolved');
    expect(eventTypes).toContain('tool.call.completed');
    expect(eventTypes.at(-1)).toBe('run.aborted');
    expect(eventTypes).not.toContain('run.completed');
    const resolved = run.events.find((entry) => entry.event === 'approval.resolved');
    expect(resolved?.data['payload']).toMatchObject({
      approvalId: approvalIdSeen,
      decision: 'denied',
    });
    const completed = run.events
      .filter((entry) => entry.event === 'tool.call.completed')
      .map((entry) => entry.data['payload'] as { ok: boolean; output: string });
    expect(completed[0]?.ok).toBe(false);
    expect(completed[0]?.output).toContain('approval.cancelled');
    expect(run.body).not.toContain(SECRET_TEXT);
    expect(JSON.stringify(store.listMessages(SESSION_ID))).not.toContain(SECRET_TEXT);

    const detail = await app!.inject({
      method: 'GET',
      url: `/sessions/${SESSION_ID}/approvals/${approvalIdSeen}`,
      headers: auth,
    });
    expect(detail.json()).toMatchObject({ approval: { status: 'cancelled' } });
  });

  it('never asks for approval for keys, .npmrc or any .git path, even when a coordinator exists', async () => {
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    writeFileSync(join(projectDir, '.git', 'config'), 'GIT-CONFIG-SECRET');
    writeFileSync(join(projectDir, '.git', 'HEAD'), 'GIT-HEAD-SECRET');
    writeFileSync(join(projectDir, 'private.pem'), 'PEM-SECRET');
    writeFileSync(join(projectDir, 'private.key'), 'KEY-SECRET');
    writeFileSync(join(projectDir, 'id_rsa'), 'ID-RSA-SECRET');
    writeFileSync(join(projectDir, '.npmrc'), 'NPMRC-SECRET');

    const paths = ['private.pem', 'private.key', 'id_rsa', '.npmrc', '.git/config', '.git/HEAD'];
    const requests: ProviderRequestBody[] = [];
    await start(
      createApp(
        [
          toolCallsResponse(
            paths.map((path, index) => ({
              id: `call_${index + 1}`,
              name: 'fs_read',
              input: { path },
            })),
          ),
          textResponse('All blocked'),
        ],
        requests,
      ),
    );
    await bindWorkspace(SESSION_ID);

    let approvalRequested = 0;
    const run = await postRunWithApproval(SESSION_ID, 'Try keys and git', async () => {
      approvalRequested += 1;
    });

    expect(run.status).toBe(200);
    expect(approvalRequested).toBe(0);
    expect(run.events.filter((entry) => entry.event === 'approval.requested')).toHaveLength(0);
    expect(run.events.filter((entry) => entry.event === 'approval.resolved')).toHaveLength(0);
    const completed = run.events
      .filter((entry) => entry.event === 'tool.call.completed')
      .map((entry) => entry.data['payload'] as { ok: boolean; output: string });
    expect(completed).toHaveLength(paths.length);
    for (const payload of completed) {
      expect(payload.ok).toBe(false);
      expect(payload.output).toContain('file.sensitive_blocked');
    }
    for (const secret of [
      'GIT-CONFIG-SECRET',
      'GIT-HEAD-SECRET',
      'PEM-SECRET',
      'KEY-SECRET',
      'ID-RSA-SECRET',
      'NPMRC-SECRET',
    ]) {
      expect(run.body).not.toContain(secret);
      expect(JSON.stringify(store.listMessages(SESSION_ID))).not.toContain(secret);
      expect(JSON.stringify(requests)).not.toContain(secret);
    }
  });

  it('keeps an unbound session on the S4 shape and offers no write or command tools', async () => {
    const unboundRequests: ProviderRequestBody[] = [];
    await start(createApp([textResponse('Plain answer')], unboundRequests));
    const unbound = await postRun(SESSION_ID, 'Plain question');
    expect(unbound.status).toBe(200);
    expect(unbound.events.map((entry) => entry.event)).toEqual([
      'message.received',
      'run.started',
      'turn.started',
      'message.received',
      'turn.completed',
      'run.completed',
    ]);
    expect('tools' in (unboundRequests[0] ?? {})).toBe(false);
    expect(store.listMessages(SESSION_ID).map((message) => message.role)).toEqual([
      'user',
      'assistant',
    ]);

    await stopServer();
    store.close();
    store = createSqliteStore(join(dataDir, 'penguin.db'));
    secretStore = createFakeSecretStore();
    secretStore.values.set(SECRET_ACCOUNT, DUMMY_KEY);

    const boundRequests: ProviderRequestBody[] = [];
    await start(createApp([textResponse('Bound answer')], boundRequests));
    await bindWorkspace(SESSION_ID);
    const bound = await postRun(SESSION_ID, 'Bound question');
    expect(bound.status).toBe(200);
    const offered = (boundRequests[0]?.tools ?? []).map((tool) => tool.function?.name);
    expect(offered).toEqual(['fs_list', 'fs_read', 'fs_search']);
    for (const forbidden of ['fs_create', 'fs_edit', 'fs_delete', 'cmd_run']) {
      expect(offered).not.toContain(forbidden);
    }
    for (const url of [
      '/workspaces/ws_1/changes',
      '/workspaces/ws_1/files',
      '/workspaces/ws_1/commands',
    ]) {
      const response = await app!.inject({ method: 'GET', url, headers: auth });
      expect(response.statusCode, url).toBe(404);
    }
  });
});
