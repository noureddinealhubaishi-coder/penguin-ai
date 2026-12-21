import { readFileSync } from 'node:fs';
import {
  DEFAULT_ENGINE_BASE_URL,
  HostClientError,
  createHostClient,
  type HostRunEvent,
  type HostRunError,
} from '@penguin/ui';
import { describe, expect, it, vi } from 'vitest';

const TOKEN = 'host-client-test-token-0123456789';
const KEY = 'sk-dummy-host-client-test-not-a-real-key';

interface RecordedRequest {
  readonly url: string;
  readonly init: RequestInit;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function requestHeaders(request: RecordedRequest): Record<string, string> {
  return request.init.headers as Record<string, string>;
}

describe('host client', () => {
  it('validates the base URL and token without exposing the token', () => {
    expect(() => createHostClient({ token: '   ' })).toThrow('Local auth token must not be empty');
    expect(() => createHostClient({ token: TOKEN, baseUrl: 'not a url' })).toThrow(
      'Engine base URL is not valid',
    );
    const client = createHostClient({ token: TOKEN, fetchImpl: async () => jsonResponse({}) });
    expect(client.baseUrl).toBe(DEFAULT_ENGINE_BASE_URL);
    expect(Object.keys(client)).not.toContain('token');
    expect(JSON.stringify(client)).not.toContain(TOKEN);
  });

  it('sends the Authorization header and parses sessions and messages', async () => {
    const requests: RecordedRequest[] = [];
    const client = createHostClient({
      token: TOKEN,
      fetchImpl: async (url, init) => {
        requests.push({ url, init: init ?? {} });
        if (url.endsWith('/sessions') && init?.method === 'POST') {
          return jsonResponse({
            session: { id: 'ses_1', title: 'First', createdAt: '2026-12-15T00:00:00.000Z' },
          });
        }
        if (url.endsWith('/sessions')) {
          return jsonResponse({
            sessions: [{ id: 'ses_1', title: 'First', createdAt: '2026-12-15T00:00:00.000Z' }],
          });
        }
        if (url.endsWith('/sessions/ses_1')) {
          return jsonResponse({
            session: { id: 'ses_1', title: 'First', createdAt: '2026-12-15T00:00:00.000Z' },
            messages: [
              {
                id: 'msg_1',
                sessionId: 'ses_1',
                role: 'user',
                text: 'Hi',
                createdAt: '2026-12-15T00:00:01.000Z',
              },
            ],
          });
        }
        return jsonResponse({
          messages: [
            {
              id: 'msg_1',
              sessionId: 'ses_1',
              role: 'assistant',
              text: 'Hello',
              createdAt: '2026-12-15T00:00:02.000Z',
            },
          ],
        });
      },
    });

    const sessions = await client.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.title).toBe('First');

    const created = await client.createSession('First');
    expect(created.id).toBe('ses_1');

    const detail = await client.getSession('ses_1');
    expect(detail.messages[0]?.text).toBe('Hi');

    const messages = await client.listMessages('ses_1');
    expect(messages[0]?.role).toBe('assistant');

    expect(requests).toHaveLength(4);
    for (const request of requests) {
      expect(requestHeaders(request)['authorization']).toBe(`Bearer ${TOKEN}`);
    }
    expect(requests[1]?.url).toBe(`${DEFAULT_ENGINE_BASE_URL}/sessions`);
    expect(requests[1]?.init.method).toBe('POST');
    expect(JSON.parse(String(requests[1]?.init.body))).toEqual({ title: 'First' });
  });

  it('turns host and network failures into typed safe errors without retrying', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error(`network down with ${TOKEN}`);
    });
    const unreachable = createHostClient({ token: TOKEN, fetchImpl });
    await expect(unreachable.listSessions()).rejects.toMatchObject({
      name: 'HostClientError',
      code: 'host.unreachable',
      message: 'Local engine host is not reachable',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const unauthorized = createHostClient({
      token: TOKEN,
      fetchImpl: async () =>
        jsonResponse({ error: { code: 'auth.required', message: `invalid token ${TOKEN}` } }, 401),
    });
    try {
      await unauthorized.listSessions();
      throw new Error('expected an error');
    } catch (error) {
      expect(error).toBeInstanceOf(HostClientError);
      expect(error).toMatchObject({
        code: 'auth.required',
        status: 401,
        message: 'invalid token [redacted]',
      });
      expect(String(error)).not.toContain(TOKEN);
    }

    const invalid = createHostClient({
      token: TOKEN,
      fetchImpl: async () => new Response('not json', { status: 200 }),
    });
    await expect(invalid.listSessions()).rejects.toMatchObject({
      code: 'host.invalid_response',
      status: 200,
    });
  });

  it('parses SSE events split across chunks and reports an error event', async () => {
    const events: HostRunEvent[] = [];
    const errors: HostRunError[] = [];
    const requests: RecordedRequest[] = [];
    const eventOne = {
      id: 'evt_1',
      sessionId: 'ses_1',
      timestamp: '2026-12-15T00:00:00.000Z',
      type: 'message.received',
      payload: { messageId: 'msg_1', role: 'user', text: 'Hi' },
    };
    const eventTwo = {
      id: 'evt_2',
      sessionId: 'ses_1',
      timestamp: '2026-12-15T00:00:01.000Z',
      type: 'run.completed',
      payload: { runId: 'run_1', turns: 1 },
    };
    const errorEvent = {
      error: { code: 'provider.invalid_key', message: `invalid token ${TOKEN}` },
    };
    const client = createHostClient({
      token: TOKEN,
      fetchImpl: async (url, init) => {
        requests.push({ url, init: init ?? {} });
        return sseResponse([
          `event: message.received\ndata: ${JSON.stringify(eventOne)}\n\n`,
          `event: run.completed\ndata: ${JSON.stringify(eventTwo).slice(0, 30)}`,
          `${JSON.stringify(eventTwo).slice(30)}\n\nevent: error\ndata: ${JSON.stringify(errorEvent)}\n\n`,
        ]);
      },
    });

    await client.run('ses_1', 'Hi', {
      onEvent: (event) => events.push(event),
      onError: (error) => errors.push(error),
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(`${DEFAULT_ENGINE_BASE_URL}/sessions/ses_1/runs`);
    expect(requests[0]?.init.method).toBe('POST');
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({ text: 'Hi' });
    expect(requestHeaders(requests[0] as RecordedRequest)['accept']).toBe('text/event-stream');
    expect(events.map((event) => event.type)).toEqual(['message.received', 'run.completed']);
    expect(errors).toEqual([{ code: 'provider.invalid_key', message: 'invalid token [redacted]' }]);
  });

  it('rejects an HTTP error before the stream starts and does not retry', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: { code: 'run.in_progress', message: 'busy' } }, 409),
    );
    const client = createHostClient({ token: TOKEN, fetchImpl });

    await expect(client.run('ses_1', 'Hi')).rejects.toMatchObject({
      code: 'run.in_progress',
      status: 409,
      message: 'busy',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('sends cancel, provider key and setting requests with the token', async () => {
    const requests: RecordedRequest[] = [];
    const client = createHostClient({
      token: TOKEN,
      fetchImpl: async (url, init) => {
        requests.push({ url, init: init ?? {} });
        if (url.endsWith('/runs/cancel')) {
          return jsonResponse({ cancelled: true });
        }
        if (url.endsWith('/providers/openai/key')) {
          return jsonResponse({ provider: { id: 'openai', configured: init?.method === 'PUT' } });
        }
        if (url.endsWith('/providers')) {
          return jsonResponse({
            providers: [{ id: 'openai', configured: true }],
            active: { providerId: 'openai', model: 'fake-model' },
          });
        }
        return jsonResponse({ key: 'provider.model', value: 'fake-model' });
      },
    });

    expect(await client.cancelRun('ses_1')).toEqual({ cancelled: true });
    expect(await client.listProviders()).toEqual({
      providers: [{ id: 'openai', configured: true }],
      active: { providerId: 'openai', model: 'fake-model' },
    });
    expect(await client.setProviderKey('openai', KEY)).toEqual({ id: 'openai', configured: true });
    expect(await client.deleteProviderKey('openai')).toEqual({
      id: 'openai',
      configured: false,
    });
    await client.setSetting('provider.model', 'fake-model');

    expect(requests.map((request) => `${request.init.method ?? 'GET'} ${request.url}`)).toEqual([
      `POST ${DEFAULT_ENGINE_BASE_URL}/sessions/ses_1/runs/cancel`,
      `GET ${DEFAULT_ENGINE_BASE_URL}/providers`,
      `PUT ${DEFAULT_ENGINE_BASE_URL}/providers/openai/key`,
      `DELETE ${DEFAULT_ENGINE_BASE_URL}/providers/openai/key`,
      `PUT ${DEFAULT_ENGINE_BASE_URL}/settings/provider.model`,
    ]);
    expect(JSON.parse(String(requests[2]?.init.body))).toEqual({ key: KEY });
    expect(JSON.parse(String(requests[4]?.init.body))).toEqual({ value: 'fake-model' });
    for (const request of requests) {
      expect(requestHeaders(request)['authorization']).toBe(`Bearer ${TOKEN}`);
    }
  });

  it('fetches approval details and sends one decision with the token', async () => {
    const requests: RecordedRequest[] = [];
    const approval = {
      approvalId: 'apr_1',
      sessionId: 'ses_1',
      runId: 'run_1',
      callId: 'call_1',
      kind: 'tool',
      toolName: 'fs_read',
      action: 'read',
      path: '.env',
      reason: 'The file may contain secrets or credentials',
      reasonCode: 'sensitive_file',
      summary: 'Read sensitive workspace file: .env',
      status: 'pending',
      createdAt: '2026-12-21T00:00:00.000Z',
      expiresAt: '2026-12-21T00:02:00.000Z',
    };
    const client = createHostClient({
      token: TOKEN,
      fetchImpl: async (url, init) => {
        requests.push({ url, init: init ?? {} });
        if (url.endsWith('/decision')) {
          return jsonResponse({
            approval: {
              ...approval,
              status: init?.method === 'POST' ? 'approved' : 'pending',
              decision: 'approved',
              resolvedAt: '2026-12-21T00:00:10.000Z',
            },
          });
        }
        return jsonResponse({ approval });
      },
    });

    const details = await client.getApproval('ses_1', 'apr_1');
    expect(details).toEqual(approval);
    const decided = await client.decideApproval('ses_1', 'apr_1', 'approved');
    expect(decided).toMatchObject({ status: 'approved', decision: 'approved' });

    expect(requests.map((request) => `${request.init.method ?? 'GET'} ${request.url}`)).toEqual([
      `GET ${DEFAULT_ENGINE_BASE_URL}/sessions/ses_1/approvals/apr_1`,
      `POST ${DEFAULT_ENGINE_BASE_URL}/sessions/ses_1/approvals/apr_1/decision`,
    ]);
    expect(JSON.parse(String(requests[1]?.init.body))).toEqual({ decision: 'approved' });
    for (const request of requests) {
      expect(requestHeaders(request)['authorization']).toBe(`Bearer ${TOKEN}`);
    }

    const invalid = createHostClient({
      token: TOKEN,
      fetchImpl: async () => jsonResponse({ approval: { approvalId: 'apr_1' } }),
    });
    await expect(invalid.getApproval('ses_1', 'apr_1')).rejects.toMatchObject({
      code: 'host.invalid_response',
    });

    const alreadyResolved = createHostClient({
      token: TOKEN,
      fetchImpl: async () =>
        jsonResponse(
          {
            error: {
              code: 'approval.already_resolved',
              message: 'The approval request was already resolved',
            },
          },
          409,
        ),
    });
    await expect(alreadyResolved.decideApproval('ses_1', 'apr_1', 'denied')).rejects.toMatchObject({
      code: 'approval.already_resolved',
      status: 409,
    });
  });

  it('does not use browser storage or log the token', () => {
    const source = readFileSync(
      new URL('../../packages/ui/src/host-client.ts', import.meta.url),
      'utf8',
    );
    expect(source).not.toContain('localStorage');
    expect(source).not.toContain('sessionStorage');
    expect(source).not.toContain('console.');
    expect(source).not.toContain('document.cookie');
  });
});
