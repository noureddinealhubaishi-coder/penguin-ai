import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createKeyringEntry,
  createKeyringEntryOptions,
  createOsKeychainSecretStore,
  KEYRING_SERVICE,
  providerSecretName,
  SecretStoreError,
  type KeyringEntryLike,
  type KeyringEntryOptions,
  type KeyringModuleLike,
} from '../../apps/server/src/secrets/os-keychain';

const DUMMY_SECRET = 'dummy-secret-value-for-os-keychain-test';

interface EntryRecord {
  readonly service: string;
  readonly account: string;
  readonly options: KeyringEntryOptions;
}

function fakeKeyringModule() {
  const records: EntryRecord[] = [];
  const passwords = new Map<string, string>();
  let constructed = 0;

  class FakeEntry implements KeyringEntryLike {
    private readonly key: string;

    constructor(service: string, account: string, options: KeyringEntryOptions) {
      constructed += 1;
      records.push({ service, account, options });
      this.key = `${service}:${account}`;
    }

    getPassword(): string | null {
      return passwords.get(this.key) ?? null;
    }

    setPassword(password: string): void {
      passwords.set(this.key, password);
    }

    deleteCredential(): boolean {
      return passwords.delete(this.key);
    }
  }

  const module: KeyringModuleLike = { Entry: FakeEntry };
  return {
    module,
    records,
    passwords,
    constructedCount: () => constructed,
  };
}

describe('os keychain: forced Linux Secret Service option', () => {
  it('always returns exactly the secret-service Linux option', () => {
    const options = createKeyringEntryOptions();

    expect(options).toEqual({ linux: { store: 'secret-service' } });
    expect(Object.keys(options)).toEqual(['linux']);
    expect(Object.keys(options.linux)).toEqual(['store']);
    expect(options.linux.store).toBe('secret-service');
    expect(createKeyringEntryOptions()).toEqual({ linux: { store: 'secret-service' } });
  });

  it('passes the pinned option on every Entry construction', () => {
    const fake = fakeKeyringModule();
    const keyring = fake.module;

    createKeyringEntry(keyring, KEYRING_SERVICE, providerSecretName('openai'));
    createKeyringEntry(keyring, KEYRING_SERVICE, providerSecretName('gemini'));

    expect(fake.records).toHaveLength(2);
    for (const record of fake.records) {
      expect(record.service).toBe('ai.penguin.desktop');
      expect(record.options).toEqual({ linux: { store: 'secret-service' } });
      expect(Object.keys(record.options)).toEqual(['linux']);
      expect(Object.keys(record.options.linux)).toEqual(['store']);
    }
  });

  it('creates every entry through the pinned function in get, set and delete', async () => {
    const fake = fakeKeyringModule();
    const store = createOsKeychainSecretStore({
      loadKeyring: async () => fake.module,
    });

    await store.set('provider.openai.apiKey', DUMMY_SECRET);
    expect(await store.get('provider.openai.apiKey')).toBe(DUMMY_SECRET);
    await store.delete('provider.openai.apiKey');
    expect(await store.get('provider.openai.apiKey')).toBeUndefined();

    expect(fake.constructedCount()).toBe(4);
    for (const record of fake.records) {
      expect(record.options).toEqual({ linux: { store: 'secret-service' } });
      expect(record.account).toBe('provider.openai.apiKey');
    }
  });

  it('has no other store option and no file or static module path in the adapter', () => {
    const source = readFileSync(
      new URL('../../apps/server/src/secrets/os-keychain.ts', import.meta.url),
      'utf8',
    );

    expect(source).not.toMatch(/keyutils/i);
    expect(source).not.toMatch(/node:fs|node:path|writeFile|appendFile|createWriteStream/);
    expect(source).not.toMatch(/from\s+['"]@napi-rs\/keyring['"]/);
    const storeValues = [...source.matchAll(/store:\s*'([^']+)'/g)].map((match) => match[1]);
    expect(storeValues.length).toBeGreaterThan(0);
    expect(new Set(storeValues)).toEqual(new Set(['secret-service']));
  });
});

describe('os keychain: lazy load and failures', () => {
  it('does not call the loader until the first secret operation', async () => {
    let loads = 0;
    const fake = fakeKeyringModule();
    const store = createOsKeychainSecretStore({
      loadKeyring: async () => {
        loads += 1;
        return fake.module;
      },
    });

    expect(loads).toBe(0);
    await store.get('provider.openai.apiKey');
    expect(loads).toBe(1);
    await store.set('provider.openai.apiKey', DUMMY_SECRET);
    expect(loads).toBe(1);
  });

  it('wraps a module load failure in a clear SecretStoreError', async () => {
    const store = createOsKeychainSecretStore({
      loadKeyring: async () => {
        const error = new Error('native binding is missing');
        error.name = 'PlatformFailure';
        throw error;
      },
    });

    try {
      await store.set('provider.openai.apiKey', DUMMY_SECRET);
      throw new Error('expected a failure');
    } catch (error) {
      expect(error).toBeInstanceOf(SecretStoreError);
      const failure = error as SecretStoreError;
      expect(failure.code).toBe('secret_store.unavailable');
      expect(failure.message).toContain('OS secret store is unavailable');
      expect(failure.message).toContain('PlatformFailure');
      expect(failure.message).not.toContain(DUMMY_SECRET);
    }
  });

  it('wraps a store write failure and removes the secret from the message', async () => {
    class FailingEntry implements KeyringEntryLike {
      getPassword(): string | null {
        return null;
      }
      setPassword(): void {
        throw new Error(`could not save ${DUMMY_SECRET}`);
      }
      deleteCredential(): boolean {
        return false;
      }
    }
    const store = createOsKeychainSecretStore({
      loadKeyring: async () => ({ Entry: FailingEntry }),
    });

    try {
      await store.set('provider.openai.apiKey', DUMMY_SECRET);
      throw new Error('expected a failure');
    } catch (error) {
      expect(error).toBeInstanceOf(SecretStoreError);
      const failure = error as SecretStoreError;
      expect(failure.code).toBe('secret_store.failed');
      expect(failure.message).toContain('OS secret store could not save the secret');
      expect(failure.message).toContain('[redacted]');
      expect(failure.message).not.toContain(DUMMY_SECRET);
    }
  });

  it('wraps read and delete failures in clear errors', async () => {
    class FailingEntry implements KeyringEntryLike {
      getPassword(): string | null {
        throw new Error('store is locked');
      }
      setPassword(): void {
        throw new Error('store is locked');
      }
      deleteCredential(): boolean {
        throw new Error('store is locked');
      }
    }
    const store = createOsKeychainSecretStore({
      loadKeyring: async () => ({ Entry: FailingEntry }),
    });

    await expect(store.get('provider.openai.apiKey')).rejects.toThrow(
      'OS secret store could not read the secret',
    );
    await expect(store.delete('provider.openai.apiKey')).rejects.toThrow(
      'OS secret store could not delete the secret',
    );
  });
});
