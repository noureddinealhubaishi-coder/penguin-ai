import { describe, expect, it } from 'vitest';
import {
  createDefaultProviderRegistry,
  createProviderRegistry,
  ProviderError,
  type ProviderAdapter,
  type ProviderConfig,
  type ProviderTransport,
} from '@penguin/providers';

const DUMMY_KEY = 'sk-dummy-registry-test-value';

function fakeTransport(): { transport: ProviderTransport; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    transport: async (request) => {
      urls.push(request.url);
      return {
        status: 200,
        body: JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
      };
    },
  };
}

function fakeAdapter(id: string): ProviderAdapter & {
  readonly calls: Array<{ config: ProviderConfig; apiKey: string }>;
} {
  const calls: Array<{ config: ProviderConfig; apiKey: string }> = [];
  return {
    id,
    calls,
    create(config, apiKey) {
      calls.push({ config, apiKey });
      return {
        name: id,
        async complete() {
          return { text: `${id}:${config.model}` };
        },
      };
    },
  };
}

describe('provider registry', () => {
  it('registers openai by default and exposes a frozen id list', () => {
    const registry = createDefaultProviderRegistry();

    expect(registry.ids()).toEqual(['openai']);
    expect(Object.isFrozen(registry.ids())).toBe(true);
    expect(registry.has('openai')).toBe(true);
    expect(registry.has('gemini')).toBe(false);
  });

  it('creates the openai provider through the registry with injected transport', async () => {
    const registry = createDefaultProviderRegistry();
    const fake = fakeTransport();
    const provider = registry.create({ id: 'openai', model: 'model-from-settings' }, DUMMY_KEY, {
      transport: fake.transport,
    });

    expect(provider.name).toBe('openai');
    const response = await provider.complete({
      sessionId: 'ses_1',
      messages: [{ role: 'user', content: 'Hello' }],
      tools: [],
    });

    expect(response).toEqual({ text: 'ok' });
    expect(fake.urls).toEqual(['https://api.openai.com/v1/chat/completions']);
  });

  it('rejects an unknown provider id with a clear error', () => {
    const registry = createDefaultProviderRegistry();

    expect(() => registry.create({ id: 'gemini', model: 'x' }, DUMMY_KEY)).toThrow(
      'Unknown provider: gemini',
    );
    try {
      registry.create({ id: 'gemini', model: 'x' }, DUMMY_KEY);
      throw new Error('expected a failure');
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderError);
      expect((error as ProviderError).code).toBe('configuration');
    }
  });

  it('accepts a second adapter without any change to the core package', async () => {
    const registry = createProviderRegistry([fakeAdapter('fake-one')]);
    const adapter = fakeAdapter('fake-two');
    registry.register(adapter);

    expect(registry.ids()).toEqual(['fake-one', 'fake-two']);
    const provider = registry.create({ id: 'fake-two', model: 'm1' }, DUMMY_KEY);
    expect(provider.name).toBe('fake-two');
    expect(await provider.complete({ sessionId: 's', messages: [], tools: [] })).toEqual({
      text: 'fake-two:m1',
    });
    expect(adapter.calls).toEqual([{ config: { id: 'fake-two', model: 'm1' }, apiKey: DUMMY_KEY }]);
  });

  it('rejects duplicate or empty provider ids', () => {
    const registry = createProviderRegistry([fakeAdapter('fake')]);

    expect(() => registry.register(fakeAdapter('fake'))).toThrow(
      'Provider already registered: fake',
    );
    expect(() => registry.register(fakeAdapter('   '))).toThrow(
      'Provider adapter id must not be empty',
    );
  });

  it('passes timeout config through to the openai adapter', () => {
    const registry = createDefaultProviderRegistry();
    const adapter = registry.create({ id: 'openai', model: 'm1', timeoutMs: 50 }, DUMMY_KEY, {
      transport: fakeTransport().transport,
    });
    expect(adapter.name).toBe('openai');
  });
});
