import type { Provider, SecretStore, SessionStore } from '@penguin/core';
import {
  createDefaultProviderRegistry,
  ProviderError,
  redactSecret,
  type ProviderConfig,
  type ProviderFactoryOptions,
  type ProviderRegistry,
} from '@penguin/providers';
import { SecretStoreError, providerSecretName } from '../secrets/os-keychain.js';

export const PROVIDER_ID_SETTING = 'provider.id';
export const PROVIDER_MODEL_SETTING = 'provider.model';

export interface ProviderInfo {
  readonly id: string;
  readonly configured: boolean;
}

export interface ActiveProviderSettings {
  readonly providerId: string | null;
  readonly model: string | null;
}

export interface ProvidersResponse {
  readonly providers: readonly ProviderInfo[];
  readonly active: ActiveProviderSettings;
}

export interface ProviderService {
  readonly supports: (providerId: string) => boolean;
  readonly list: () => Promise<ProvidersResponse>;
  readonly setKey: (providerId: string, apiKey: string) => Promise<ProviderInfo>;
  readonly deleteKey: (providerId: string) => Promise<ProviderInfo>;
  /** Reads the active provider settings and the key only when a provider is built. */
  readonly createActiveProvider: (options?: ProviderFactoryOptions) => Promise<Provider>;
}

export interface ProviderServiceOptions {
  readonly store: SessionStore;
  readonly secretStore: SecretStore;
  readonly registry?: ProviderRegistry;
}

function toSecretStoreError(error: unknown, action: string): SecretStoreError {
  if (error instanceof SecretStoreError) {
    return error;
  }
  return new SecretStoreError(
    'secret_store.failed',
    `OS secret store could not ${action} the API key`,
  );
}

function assertProviderId(registry: ProviderRegistry, providerId: string): string {
  const id = providerId.trim();
  if (id.length === 0 || !registry.has(id)) {
    throw new ProviderError('configuration', `Unknown provider: ${id.length > 0 ? id : '(empty)'}`);
  }
  return id;
}

/**
 * Connects the non-secret settings in SQLite to the OS secret store. The API key lives only in
 * the secret store; the service never writes it to a setting, a log, an event or a file.
 */
export function createProviderService(options: ProviderServiceOptions): ProviderService {
  const store = options.store;
  const secretStore = options.secretStore;
  const registry = options.registry ?? createDefaultProviderRegistry();

  return {
    supports(providerId) {
      return registry.has(providerId.trim());
    },
    async list() {
      const providers: ProviderInfo[] = [];
      for (const id of registry.ids()) {
        let secret: string | undefined;
        try {
          secret = await secretStore.get(providerSecretName(id));
        } catch (error) {
          throw toSecretStoreError(error, 'read');
        }
        providers.push({ id, configured: typeof secret === 'string' && secret.length > 0 });
      }
      return {
        providers,
        active: {
          providerId: store.getSetting(PROVIDER_ID_SETTING) ?? null,
          model: store.getSetting(PROVIDER_MODEL_SETTING) ?? null,
        },
      };
    },
    async setKey(providerId, apiKey) {
      const id = assertProviderId(registry, providerId);
      const value = apiKey.trim();
      if (value.length === 0) {
        throw new ProviderError('configuration', 'Provider API key must not be empty');
      }
      try {
        await secretStore.set(providerSecretName(id), value);
      } catch (error) {
        throw toSecretStoreError(error, 'save');
      }
      return { id, configured: true };
    },
    async deleteKey(providerId) {
      const id = assertProviderId(registry, providerId);
      try {
        await secretStore.delete(providerSecretName(id));
      } catch (error) {
        throw toSecretStoreError(error, 'delete');
      }
      return { id, configured: false };
    },
    async createActiveProvider(factoryOptions = {}) {
      const providerId = store.getSetting(PROVIDER_ID_SETTING)?.trim() ?? '';
      if (providerId.length === 0) {
        throw new ProviderError(
          'configuration',
          `Active provider is not configured: set ${PROVIDER_ID_SETTING}`,
        );
      }
      const model = store.getSetting(PROVIDER_MODEL_SETTING)?.trim() ?? '';
      if (model.length === 0) {
        throw new ProviderError(
          'configuration',
          `Active provider model is not configured: set ${PROVIDER_MODEL_SETTING}`,
        );
      }
      const id = assertProviderId(registry, providerId);
      let apiKey: string | undefined;
      try {
        apiKey = await secretStore.get(providerSecretName(id));
      } catch (error) {
        throw toSecretStoreError(error, 'read');
      }
      if (!apiKey) {
        throw new ProviderError('invalid_key', `API key is not stored for provider: ${id}`);
      }
      const config: ProviderConfig = { id, model };
      const provider = registry.create(config, apiKey, factoryOptions);
      // Extra defense: remove the active key from any provider error message before the
      // agent loop can put it in an event or a response.
      return {
        name: provider.name,
        async complete(request) {
          try {
            return await provider.complete(request);
          } catch (error) {
            if (error instanceof ProviderError) {
              throw new ProviderError(error.code, redactSecret(error.message, apiKey), {
                ...(error.status !== undefined ? { status: error.status } : {}),
              });
            }
            if (error instanceof Error) {
              const message = redactSecret(error.message, apiKey);
              const wrapped = new Error(message);
              wrapped.name = error.name;
              throw wrapped;
            }
            throw error;
          }
        },
      };
    },
  };
}
