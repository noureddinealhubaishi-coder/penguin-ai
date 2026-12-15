import type { Provider } from '@penguin/core';
import { ProviderError } from './errors.js';
import { createOpenAIProvider, OPENAI_PROVIDER_ID } from './openai/adapter.js';
import type { ProviderTransport } from './openai/transport.js';

/** Non-secret provider settings. The API key is never part of this shape. */
export interface ProviderConfig {
  readonly id: string;
  readonly model: string;
  readonly timeoutMs?: number;
}

export interface ProviderFactoryOptions {
  readonly transport?: ProviderTransport;
}

/** One vendor adapter: it knows one provider id and builds a `Provider` from config and key. */
export interface ProviderAdapter {
  readonly id: string;
  readonly create: (
    config: ProviderConfig,
    apiKey: string,
    options?: ProviderFactoryOptions,
  ) => Provider;
}

export interface ProviderRegistry {
  readonly ids: () => readonly string[];
  readonly has: (id: string) => boolean;
  readonly register: (adapter: ProviderAdapter) => void;
  readonly create: (
    config: ProviderConfig,
    apiKey: string,
    options?: ProviderFactoryOptions,
  ) => Provider;
}

export const SUPPORTED_PROVIDER_IDS: readonly string[] = Object.freeze([OPENAI_PROVIDER_ID]);

export const openAIAdapter: ProviderAdapter = {
  id: OPENAI_PROVIDER_ID,
  create(config, apiKey, options = {}) {
    return createOpenAIProvider({
      model: config.model,
      apiKey,
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
      ...(options.transport ? { transport: options.transport } : {}),
    });
  },
};

/**
 * Creates a provider registry. The registry is the only place that knows provider ids; the core
 * engine receives the built `Provider` interface and never knows a vendor name.
 */
export function createProviderRegistry(
  adapters: readonly ProviderAdapter[] = [],
): ProviderRegistry {
  const registered = new Map<string, ProviderAdapter>();

  function register(adapter: ProviderAdapter): void {
    const id = adapter.id.trim();
    if (id.length === 0) {
      throw new Error('Provider adapter id must not be empty');
    }
    if (registered.has(id)) {
      throw new Error(`Provider already registered: ${id}`);
    }
    registered.set(id, id === adapter.id ? adapter : { ...adapter, id });
  }

  for (const adapter of adapters) {
    register(adapter);
  }

  return {
    ids() {
      return Object.freeze([...registered.keys()]);
    },
    has(id) {
      return registered.has(id);
    },
    register,
    create(config, apiKey, options) {
      const id = config.id.trim();
      const adapter = registered.get(id);
      if (!adapter) {
        throw new ProviderError(
          'configuration',
          `Unknown provider: ${id.length > 0 ? id : '(empty)'}`,
        );
      }
      return adapter.create(id === config.id ? config : { ...config, id }, apiKey, options);
    },
  };
}

/** Registry with the official adapters of this build. S3 registers `openai` only. */
export function createDefaultProviderRegistry(): ProviderRegistry {
  return createProviderRegistry([openAIAdapter]);
}
