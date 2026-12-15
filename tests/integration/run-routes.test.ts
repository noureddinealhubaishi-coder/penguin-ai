import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SecretStore } from '@penguin/core';
import type { ProviderTransport, ProviderTransportRequest } from '@penguin/providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildServer } from '../../apps/server/src/app';
import { ENGINE_HOST } from '../../apps/server/src/auth';
import { createSqliteStore, type SqliteStore } from '../../apps/server/src/storage/session-store';

const TOKEN = 's4-test-local-token-0123456789abcdef';
const DUMMY_KEY = 'sk-dummy-s4-run-test-not-a-real-key-12345';
const SECRET_ACCOUNT = 'provider.openai.apiKey';
const SESSION_ID = 'ses_s4_run';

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

function jsonResponse(content: string): { status: number; body: string } {
  return {
    status: 200,
    body: JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }),
  };
}

function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function filesContain(root: string, value: string): boolean {
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    if (statSync(path).isFile() && readFileSync(path).includes(value)) {
      return true;
    }
  }
  return false;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Condition was not met before the timeout');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

let directory: string;
let store: SqliteStore;
let secretStore: FakeSecretStore;
let app: ReturnType<typeof buildServer>;
let baseUrl: string;

function buildApp(transport: ProviderTransport): ReturnType<typeof buildServer> {
  return buildServer({
    store,
    secretStore,
    authToken: TOKEN,
    providerTransport: transport,
  });
}

async function start(): Promise<void> {
  await app.listen({ host: ENGINE_HOST, port: 0 });
  const address = app.server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
}

function seedProvider(apiKey = DUMMY_KEY): void {
  store.setSetting('provider.id', 'openai');
  store.setSetting('provider.model', 'fake-s4-model');
  if (apiKey.length > 0) {
    secretStore.values.set(SECRET_ACCOUNT, apiKey);
  }
}

function postRun(
  sessionId: string,
  text: string,
  options: {
    readonly token?: string | null;
    readonly signal?: AbortSignal;
    readonly origin?: string;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.token !== null) {
    headers['authorization'] = `Bearer ${options.token ?? TOKEN}`;
  }
  if (options.origin) {
    headers['origin'] = options.origin;
  }
  return fetch(`${baseUrl}/sessions/${sessionId}/runs`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'penguin-s4-runs-'));
  store = createSqliteStore(join(directory, 'penguin.db'));
  secretStore = createFakeSecretStore();
  store.createSession({
    id: SESSION_ID,
    title: 'S4 run test',
    createdAt: '2026-12-15T00:00:00.000Z',
  });
  seedProvider();
});

afterEach(async () => {
  if (app) {
    await app.close();
  }
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('local host auth and CORS', () => {
  it('rejects every data route without a valid token and never echoes the token', async () => {
    app = buildApp(async () => jsonResponse('not used'));
    await start();

    for (const request of [
      { method: 'GET', path: '/health' },
      { method: 'GET', path: '/sessions' },
      { method: 'GET', path: '/providers' },
      { method: 'GET', path: `/sessions/${SESSION_ID}` },
    ]) {
      const response = await fetch(`${baseUrl}${request.path}`, { method: request.method });
      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = await response.text();
      expect(body).toContain('auth.required');
      expect(body).not.toContain(TOKEN);
    }

    const wrong = await fetch(`${baseUrl}/sessions`, {
      headers: { authorization: 'Bearer wrong-token-value' },
    });
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).not.toContain(TOKEN);

    const valid = await fetch(`${baseUrl}/sessions`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(valid.status).toBe(200);
    expect(await valid.text()).not.toContain(TOKEN);
  });

  it('requires auth before the run route touches the provider', async () => {
    let calls = 0;
    app = buildApp(async () => {
      calls += 1;
      return jsonResponse('never');
    });
    await start();

    const response = await postRun(SESSION_ID, 'Hi', { token: null });
    expect(response.status).toBe(401);
    expect((await response.text()).length).toBeGreaterThan(0);
    expect(calls).toBe(0);
    expect(store.listMessages(SESSION_ID)).toEqual([]);
  });

  it('allows preflight and responses only for exact local UI origins', async () => {
    app = buildApp(async () => jsonResponse('ok'));
    await start();

    const preflight = await fetch(`${baseUrl}/sessions`, {
      method: 'OPTIONS',
      headers: {
        origin: 'http://127.0.0.1:5173',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5173');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('authorization');
    expect(preflight.headers.get('access-control-allow-methods')).toContain('POST');
    expect(preflight.headers.get('vary')).toContain('Origin');

    const allowed = await fetch(`${baseUrl}/sessions`, {
      headers: { origin: 'tauri://localhost', authorization: `Bearer ${TOKEN}` },
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('tauri://localhost');

    for (const origin of ['https://evil.example', 'http://127.0.0.1:9999']) {
      const rejected = await fetch(`${baseUrl}/sessions`, {
        headers: { origin, authorization: `Bearer ${TOKEN}` },
      });
      expect(rejected.status).toBe(403);
      expect(rejected.headers.get('access-control-allow-origin')).toBeNull();
      expect(await rejected.text()).toContain('origin.not_allowed');

      const rejectedPreflight = await fetch(`${baseUrl}/sessions`, {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'GET' },
      });
      expect(rejectedPreflight.status).toBe(403);
      expect(rejectedPreflight.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  it('binds the real server to 127.0.0.1 only', async () => {
    app = buildApp(async () => jsonResponse('ok'));
    await start();

    const address = app.server.address() as AddressInfo;
    expect(address.address).toBe('127.0.0.1');
    expect(address.family).toBe('IPv4');
  });
});

describe('conversation run bridge', () => {
  it('streams engine events, saves both messages and sends history on the next run', async () => {
    const requests: ProviderTransportRequest[] = [];
    const transport: ProviderTransport = async (request) => {
      requests.push(request);
      return jsonResponse(`Fake answer ${requests.length}`);
    };
    app = buildApp(transport);
    await start();

    const first = await postRun(SESSION_ID, '  Hello bridge  ');
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toContain('text/event-stream');
    expect(first.headers.get('cache-control')).toContain('no-store');
    const firstBody = await first.text();

    expect(firstBody).not.toContain(TOKEN);
    expect(firstBody).not.toContain(DUMMY_KEY);
    const firstEvents = parseSse(firstBody);
    expect(firstEvents.map((entry) => entry.event)).toEqual([
      'message.received',
      'run.started',
      'turn.started',
      'message.received',
      'turn.completed',
      'run.completed',
    ]);
    expect(firstEvents[0]?.data['payload']).toMatchObject({
      role: 'user',
      text: 'Hello bridge',
    });
    expect(firstEvents[3]?.data['payload']).toMatchObject({
      role: 'assistant',
      text: 'Fake answer 1',
    });

    const stored = store.listMessages(SESSION_ID);
    expect(stored.map((message) => [message.role, message.text])).toEqual([
      ['user', 'Hello bridge'],
      ['assistant', 'Fake answer 1'],
    ]);
    const userEventPayload = firstEvents[0]?.data['payload'] as { messageId: string };
    const assistantEventPayload = firstEvents[3]?.data['payload'] as { messageId: string };
    expect(stored[0]?.id).toBe(userEventPayload.messageId);
    expect(stored[1]?.id).toBe(assistantEventPayload.messageId);
    expect(store.getSetting(SECRET_ACCOUNT)).toBeUndefined();
    expect(filesContain(directory, DUMMY_KEY)).toBe(false);
    expect(filesContain(directory, TOKEN)).toBe(false);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers['authorization']).toBe(`Bearer ${DUMMY_KEY}`);
    expect(JSON.parse(requests[0]?.body ?? '{}')).toMatchObject({
      model: 'fake-s4-model',
      messages: [{ role: 'user', content: 'Hello bridge' }],
    });

    const second = await postRun(SESSION_ID, 'Follow up');
    expect(second.status).toBe(200);
    await second.text();
    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[1]?.body ?? '{}')).toMatchObject({
      messages: [
        { role: 'user', content: 'Hello bridge' },
        { role: 'assistant', content: 'Fake answer 1' },
        { role: 'user', content: 'Follow up' },
      ],
    });
  });

  it('does not call the provider on session, setting or provider key routes', async () => {
    let calls = 0;
    app = buildApp(async () => {
      calls += 1;
      return jsonResponse('called');
    });
    await start();
    const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

    const listed = await fetch(`${baseUrl}/sessions`, { headers });
    expect(listed.status).toBe(200);
    const providers = await fetch(`${baseUrl}/providers`, { headers });
    expect(providers.status).toBe(200);
    const model = await fetch(`${baseUrl}/settings/provider.model`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ value: 'fake-s4-model' }),
    });
    expect(model.status).toBe(200);
    const key = await fetch(`${baseUrl}/providers/openai/key`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ key: DUMMY_KEY }),
    });
    expect(key.status).toBe(200);
    expect(calls).toBe(0);

    const run = await postRun(SESSION_ID, 'Now send');
    expect(run.status).toBe(200);
    await run.text();
    expect(calls).toBe(1);
  });

  it('returns 400 and 404 before starting a run', async () => {
    app = buildApp(async () => jsonResponse('ok'));
    await start();

    const empty = await postRun(SESSION_ID, '   ');
    expect(empty.status).toBe(400);
    expect(await empty.json()).toEqual({
      error: { code: 'message.text_required', message: 'Message text must not be empty' },
    });

    const missing = await postRun('ses_missing', 'Hi');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      error: { code: 'session.not_found', message: 'Session not found: ses_missing' },
    });
  });

  it('locks one run per session and releases the lock when it ends', async () => {
    let releaseFirst: (() => void) | undefined;
    let calls = 0;
    const transport: ProviderTransport = async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return jsonResponse(`answer ${calls}`);
    };
    app = buildApp(transport);
    await start();

    const firstPromise = postRun(SESSION_ID, 'First');
    await waitFor(() => releaseFirst !== undefined);

    const second = await postRun(SESSION_ID, 'Second');
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({
      error: {
        code: 'run.in_progress',
        message: 'A run is already active for this session',
      },
    });
    expect(calls).toBe(1);

    releaseFirst?.();
    const first = await firstPromise;
    expect(first.status).toBe(200);
    await first.text();

    const third = await postRun(SESSION_ID, 'Third');
    expect(third.status).toBe(200);
    await third.text();
    expect(calls).toBe(2);
  });

  it('cancels an active run through the cancel route', async () => {
    let providerStarted = false;
    const transport: ProviderTransport = (request) =>
      new Promise((_resolve, reject) => {
        providerStarted = true;
        if (request.signal.aborted) {
          reject(abortError());
          return;
        }
        request.signal.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    app = buildApp(transport);
    await start();

    const runPromise = postRun(SESSION_ID, 'Please stop');
    await waitFor(() => providerStarted);

    const cancel = await fetch(`${baseUrl}/sessions/${SESSION_ID}/runs/cancel`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(cancel.status).toBe(200);
    expect(await cancel.json()).toEqual({ cancelled: true });

    const run = await runPromise;
    const body = await run.text();
    const events = parseSse(body);
    expect(events.map((entry) => entry.event)).toContain('run.aborted');
    expect(events.map((entry) => entry.event)).not.toContain('run.failed');
    expect(body).not.toContain(TOKEN);
    expect(body).not.toContain(DUMMY_KEY);
    expect(store.listMessages(SESSION_ID).map((message) => message.role)).toEqual(['user']);

    const again = await fetch(`${baseUrl}/sessions/${SESSION_ID}/runs/cancel`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({
      error: { code: 'run.not_running', message: 'No active run for this session' },
    });
  });

  it('aborts the run when the client disconnects', async () => {
    let providerStarted = false;
    let providerAborted = false;
    const transport: ProviderTransport = (request) =>
      new Promise((_resolve, reject) => {
        providerStarted = true;
        if (request.signal.aborted) {
          providerAborted = true;
          reject(abortError());
          return;
        }
        request.signal.addEventListener(
          'abort',
          () => {
            providerAborted = true;
            reject(abortError());
          },
          { once: true },
        );
      });
    app = buildApp(transport);
    await start();

    const controller = new AbortController();
    const runPromise = postRun(SESSION_ID, 'Disconnect me', { signal: controller.signal });
    const response = await runPromise;
    await waitFor(() => providerStarted);
    controller.abort();
    await expect(response.text()).rejects.toThrow();
    await waitFor(() => providerAborted);

    let cancelStatus = 0;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const cancel = await fetch(`${baseUrl}/sessions/${SESSION_ID}/runs/cancel`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      await cancel.text();
      cancelStatus = cancel.status;
      if (cancelStatus === 409) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(cancelStatus).toBe(409);
    expect(store.listMessages(SESSION_ID).map((message) => message.role)).toEqual(['user']);
  });

  it('rejects provider setup errors as one safe SSE error and makes no provider call', async () => {
    secretStore.values.delete(SECRET_ACCOUNT);
    let calls = 0;
    app = buildApp(async () => {
      calls += 1;
      return jsonResponse('never');
    });
    await start();

    const response = await postRun(SESSION_ID, 'Hi');
    expect(response.status).toBe(200);
    const body = await response.text();
    const events = parseSse(body);
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe('error');
    expect(events[0]?.data).toEqual({
      error: {
        code: 'provider.invalid_key',
        message: 'API key is not stored for provider: openai',
      },
    });
    expect(body).not.toContain(TOKEN);
    expect(calls).toBe(0);
    expect(store.listMessages(SESSION_ID)).toEqual([]);
  });

  it('reports a provider HTTP error once, redacts the key, and does not retry', async () => {
    let calls = 0;
    const transport: ProviderTransport = async () => {
      calls += 1;
      return {
        status: 401,
        body: JSON.stringify({
          error: { message: `invalid key ${DUMMY_KEY} for request` },
        }),
      };
    };
    const spies = [
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'info').mockImplementation(() => undefined),
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
      vi.spyOn(console, 'debug').mockImplementation(() => undefined),
    ];
    app = buildApp(transport);
    await start();

    const response = await postRun(SESSION_ID, 'Trigger error');
    expect(response.status).toBe(200);
    const body = await response.text();
    const events = parseSse(body);
    expect(events.map((entry) => entry.event)).toContain('run.failed');
    expect(events.map((entry) => entry.event)).toContain('error');
    expect(body).not.toContain(DUMMY_KEY);
    expect(body).not.toContain(TOKEN);
    expect(calls).toBe(1);
    expect(store.listMessages(SESSION_ID).map((message) => message.role)).toEqual(['user']);
    for (const spy of spies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(DUMMY_KEY);
      expect(JSON.stringify(spy.mock.calls)).not.toContain(TOKEN);
    }
  });
});
