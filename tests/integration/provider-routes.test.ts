import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildServer } from '../../apps/server/src/app';
import { createProviderService } from '../../apps/server/src/providers/provider-service';
import { createSqliteStore, type SqliteStore } from '../../apps/server/src/storage/session-store';
import { ProviderError, type ProviderTransport } from '@penguin/providers';
import type { SecretStore } from '@penguin/core';

const DUMMY_KEY = 'sk-dummy-route-test-not-a-real-key-98765';
const SECRET_ACCOUNT = 'provider.openai.apiKey';

interface FakeSecretStore extends SecretStore {
  readonly values: Map<string, string>;
  readonly calls: Array<{ op: 'get' | 'set' | 'delete'; name: string }>;
  failure: { op: 'get' | 'set' | 'delete'; message: string } | undefined;
}

function createFakeSecretStore(): FakeSecretStore {
  const values = new Map<string, string>();
  const calls: Array<{ op: 'get' | 'set' | 'delete'; name: string }> = [];
  const store: FakeSecretStore = {
    values,
    calls,
    failure: undefined,
    async get(name) {
      calls.push({ op: 'get', name });
      if (store.failure?.op === 'get') {
        throw new Error(store.failure.message);
      }
      return values.get(name);
    },
    async set(name, value) {
      calls.push({ op: 'set', name });
      if (store.failure?.op === 'set') {
        throw new Error(store.failure.message);
      }
      values.set(name, value);
    },
    async delete(name) {
      calls.push({ op: 'delete', name });
      if (store.failure?.op === 'delete') {
        throw new Error(store.failure.message);
      }
      values.delete(name);
    },
  };
  return store;
}

let directory: string;
let store: SqliteStore;
let secretStore: FakeSecretStore;
let app: ReturnType<typeof buildServer>;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'penguin-provider-routes-'));
  store = createSqliteStore(join(directory, 'penguin.db'));
  secretStore = createFakeSecretStore();
  app = buildServer({ store, secretStore });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

function filesContain(root: string, value: string): boolean {
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    if (statSync(path).isFile() && readFileSync(path).includes(value)) {
      return true;
    }
  }
  return false;
}

describe('provider routes', () => {
  it('lists supported providers and active settings without any key', async () => {
    const response = await app.inject({ method: 'GET', url: '/providers' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      providers: [{ id: 'openai', configured: false }],
      active: { providerId: null, model: null },
    });
    expect(response.body).not.toContain(DUMMY_KEY);
  });

  it('saves a key in the secret store only, never in the response or files', async () => {
    const response = await app.inject({
      method: 'PUT',
      url: '/providers/openai/key',
      payload: { key: `  ${DUMMY_KEY}  ` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ provider: { id: 'openai', configured: true } });
    expect(response.body).not.toContain(DUMMY_KEY);
    expect(secretStore.values.get(SECRET_ACCOUNT)).toBe(DUMMY_KEY);
    expect(secretStore.calls).toContainEqual({ op: 'set', name: SECRET_ACCOUNT });
    expect(store.getSetting(SECRET_ACCOUNT)).toBeUndefined();
    expect(store.getSetting('provider.openai.apiKey')).toBeUndefined();
    expect(filesContain(directory, DUMMY_KEY)).toBe(false);
  });

  it('reports configured true, reads active settings and never returns the key', async () => {
    await app.inject({
      method: 'PUT',
      url: '/providers/openai/key',
      payload: { key: DUMMY_KEY },
    });
    await app.inject({
      method: 'PUT',
      url: '/settings/provider.id',
      payload: { value: 'openai' },
    });
    await app.inject({
      method: 'PUT',
      url: '/settings/provider.model',
      payload: { value: 'test-model' },
    });

    const response = await app.inject({ method: 'GET', url: '/providers' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      providers: [{ id: 'openai', configured: true }],
      active: { providerId: 'openai', model: 'test-model' },
    });
    expect(response.body).not.toContain(DUMMY_KEY);
  });

  it('deletes the key and stays idempotent', async () => {
    await app.inject({
      method: 'PUT',
      url: '/providers/openai/key',
      payload: { key: DUMMY_KEY },
    });

    const first = await app.inject({ method: 'DELETE', url: '/providers/openai/key' });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ provider: { id: 'openai', configured: false } });
    expect(first.body).not.toContain(DUMMY_KEY);
    expect(secretStore.values.has(SECRET_ACCOUNT)).toBe(false);

    const second = await app.inject({ method: 'DELETE', url: '/providers/openai/key' });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ provider: { id: 'openai', configured: false } });

    const list = await app.inject({ method: 'GET', url: '/providers' });
    expect(list.json()).toMatchObject({ providers: [{ id: 'openai', configured: false }] });
  });

  it('rejects an unknown provider and an empty key without storing anything', async () => {
    const unknownPut = await app.inject({
      method: 'PUT',
      url: '/providers/gemini/key',
      payload: { key: DUMMY_KEY },
    });
    expect(unknownPut.statusCode).toBe(404);
    expect(unknownPut.json()).toEqual({
      error: { code: 'provider.not_found', message: 'Provider not found: gemini' },
    });
    expect(unknownPut.body).not.toContain(DUMMY_KEY);

    const unknownDelete = await app.inject({
      method: 'DELETE',
      url: '/providers/gemini/key',
    });
    expect(unknownDelete.statusCode).toBe(404);

    for (const payload of [{ key: '   ' }, {}, undefined]) {
      const response = await app.inject({
        method: 'PUT',
        url: '/providers/openai/key',
        ...(payload ? { payload } : {}),
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        error: { code: 'provider.key_required', message: 'Provider API key must not be empty' },
      });
    }
    expect(secretStore.values.size).toBe(0);
  });

  it('fails clearly when the secret store fails and writes no file', async () => {
    const dataDirectory = mkdtempSync(join(tmpdir(), 'penguin-data-dir-'));
    const previous = process.env['PENGUIN_DATA_DIR'];
    process.env['PENGUIN_DATA_DIR'] = dataDirectory;
    try {
      secretStore.failure = { op: 'set', message: `store exploded with ${DUMMY_KEY}` };
      const save = await app.inject({
        method: 'PUT',
        url: '/providers/openai/key',
        payload: { key: DUMMY_KEY },
      });
      expect(save.statusCode).toBe(503);
      expect(save.json()).toEqual({
        error: {
          code: 'secret_store.failed',
          message: 'OS secret store could not save the API key',
        },
      });
      expect(save.body).not.toContain(DUMMY_KEY);
      expect(secretStore.values.size).toBe(0);
      expect(readdirSync(dataDirectory)).toEqual([]);

      secretStore.failure = { op: 'get', message: `read ${DUMMY_KEY}` };
      const list = await app.inject({ method: 'GET', url: '/providers' });
      expect(list.statusCode).toBe(503);
      expect(list.body).not.toContain(DUMMY_KEY);
      expect(readdirSync(dataDirectory)).toEqual([]);

      secretStore.failure = { op: 'delete', message: `delete ${DUMMY_KEY}` };
      const remove = await app.inject({ method: 'DELETE', url: '/providers/openai/key' });
      expect(remove.statusCode).toBe(503);
      expect(remove.body).not.toContain(DUMMY_KEY);
      expect(readdirSync(dataDirectory)).toEqual([]);
    } finally {
      if (previous === undefined) {
        delete process.env['PENGUIN_DATA_DIR'];
      } else {
        process.env['PENGUIN_DATA_DIR'] = previous;
      }
      rmSync(dataDirectory, { recursive: true, force: true });
    }
  });

  it('never writes the key to console output through the routes', async () => {
    const spies = [
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'info').mockImplementation(() => undefined),
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
      vi.spyOn(console, 'debug').mockImplementation(() => undefined),
    ];
    await app.inject({
      method: 'PUT',
      url: '/providers/openai/key',
      payload: { key: DUMMY_KEY },
    });
    secretStore.failure = { op: 'get', message: `failed with ${DUMMY_KEY}` };
    await app.inject({ method: 'GET', url: '/providers' });

    for (const spy of spies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(DUMMY_KEY);
    }
  });
});

describe('provider service', () => {
  function fakeSuccessTransport(): { transport: ProviderTransport; requests: unknown[] } {
    const requests: unknown[] = [];
    return {
      requests,
      transport: async (request) => {
        requests.push(request);
        return {
          status: 200,
          body: JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'provider-ok' } }],
          }),
        };
      },
    };
  }

  it('builds the active provider from settings and the stored key only on demand', async () => {
    store.setSetting('provider.id', 'openai');
    store.setSetting('provider.model', 'test-model');
    secretStore.values.set(SECRET_ACCOUNT, DUMMY_KEY);
    const service = createProviderService({ store, secretStore });
    expect(secretStore.calls).toHaveLength(0);

    const fake = fakeSuccessTransport();
    const provider = await service.createActiveProvider({ transport: fake.transport });
    expect(provider.name).toBe('openai');
    expect(secretStore.calls).toEqual([{ op: 'get', name: SECRET_ACCOUNT }]);

    const response = await provider.complete({
      sessionId: 'ses_1',
      messages: [{ role: 'user', content: 'Hi' }],
      tools: [],
    });
    expect(response).toEqual({ text: 'provider-ok' });
    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0] as { url: string; headers: Record<string, string> };
    expect(request.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(request.headers['authorization']).toBe(`Bearer ${DUMMY_KEY}`);
  });

  it('fails clearly when settings or the key are missing', async () => {
    const service = createProviderService({ store, secretStore });

    await expect(service.createActiveProvider()).rejects.toThrow(
      'Active provider is not configured: set provider.id',
    );
    store.setSetting('provider.id', 'openai');
    await expect(service.createActiveProvider()).rejects.toThrow(
      'Active provider model is not configured: set provider.model',
    );
    store.setSetting('provider.model', 'test-model');
    await expect(service.createActiveProvider()).rejects.toMatchObject({
      code: 'invalid_key',
      message: 'API key is not stored for provider: openai',
    });
  });

  it('rejects an unknown provider id with a clear error', async () => {
    store.setSetting('provider.id', 'gemini');
    store.setSetting('provider.model', 'test-model');
    const service = createProviderService({ store, secretStore });

    await expect(service.createActiveProvider()).rejects.toBeInstanceOf(ProviderError);
    await expect(service.createActiveProvider()).rejects.toThrow('Unknown provider: gemini');
    await expect(service.setKey('gemini', DUMMY_KEY)).rejects.toThrow('Unknown provider: gemini');
  });

  it('wraps a secret store failure while building the provider without leaking the key', async () => {
    store.setSetting('provider.id', 'openai');
    store.setSetting('provider.model', 'test-model');
    secretStore.failure = { op: 'get', message: `failure with ${DUMMY_KEY}` };
    const service = createProviderService({ store, secretStore });

    try {
      await service.createActiveProvider();
      throw new Error('expected a failure');
    } catch (error) {
      expect(error).toMatchObject({
        code: 'secret_store.failed',
        message: 'OS secret store could not read the API key',
      });
      expect(String(error)).not.toContain(DUMMY_KEY);
    }
  });
});
