import type { SecretStore } from '@penguin/core';

/** Service name shared with the Tauri identifier. */
export const KEYRING_SERVICE = 'ai.penguin.desktop';

export type SecretStoreErrorCode = 'secret_store.unavailable' | 'secret_store.failed';

/** A clear secret store failure. It never holds a secret value. */
export class SecretStoreError extends Error {
  readonly code: SecretStoreErrorCode;

  constructor(code: SecretStoreErrorCode, message: string) {
    super(message);
    this.name = 'SecretStoreError';
    this.code = code;
  }
}

/** The secret entry name for one provider API key. */
export function providerSecretName(providerId: string): string {
  return `provider.${providerId}.apiKey`;
}

export interface KeyringEntryOptions {
  readonly linux: {
    readonly store: 'secret-service';
  };
}

export interface KeyringEntryLike {
  getPassword(): string | null;
  setPassword(password: string): void;
  deleteCredential(): boolean;
}

export interface KeyringModuleLike {
  readonly Entry: new (
    service: string,
    username: string,
    options: KeyringEntryOptions,
  ) => KeyringEntryLike;
}

/**
 * The one option bag this adapter ever passes to an Entry. Linux is pinned to Secret Service so
 * the package fails clearly when Secret Service is missing instead of using a fallback store.
 */
export function createKeyringEntryOptions(): KeyringEntryOptions {
  return { linux: { store: 'secret-service' } };
}

/** The single place that constructs an Entry. Every call passes the pinned Linux option. */
export function createKeyringEntry(
  keyring: KeyringModuleLike,
  service: string,
  account: string,
): KeyringEntryLike {
  return new keyring.Entry(service, account, createKeyringEntryOptions());
}

/** Loads the native keyring module on first use only. */
export async function loadKeyringModule(): Promise<KeyringModuleLike> {
  return (await import('@napi-rs/keyring')) as unknown as KeyringModuleLike;
}

export interface OsKeychainOptions {
  readonly service?: string;
  /** Injectable only for tests. Production uses the dynamic import above. */
  readonly loadKeyring?: () => Promise<KeyringModuleLike>;
}

function redactValue(text: string, value?: string): string {
  if (!value) {
    return text;
  }
  return text.split(value).join('[redacted]');
}

function describeError(error: unknown, value?: string): string {
  const name =
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof (error as { name?: unknown }).name === 'string' &&
    (error as { name: string }).name.length > 0
      ? (error as { name: string }).name
      : 'Error';
  const rawMessage =
    error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const summary = rawMessage.length > 0 ? `${name}: ${rawMessage}` : name;
  const redacted = redactValue(summary, value);
  return redacted.length > 300 ? `${redacted.slice(0, 300)}...` : redacted;
}

/**
 * Operating system keychain adapter. On Windows it uses Windows Credential Manager, on macOS the
 * Keychain and on Linux the Secret Service (pinned in `createKeyringEntryOptions`). It imports
 * no file module and has no file fallback: when the store fails, the operation fails.
 */
export function createOsKeychainSecretStore(options: OsKeychainOptions = {}): SecretStore {
  const service = options.service ?? KEYRING_SERVICE;
  const load = options.loadKeyring ?? loadKeyringModule;
  let modulePromise: Promise<KeyringModuleLike> | undefined;

  async function keyringModule(): Promise<KeyringModuleLike> {
    if (!modulePromise) {
      modulePromise = load().catch((error: unknown) => {
        modulePromise = undefined;
        throw new SecretStoreError(
          'secret_store.unavailable',
          `OS secret store is unavailable: ${describeError(error)}`,
        );
      });
    }
    return modulePromise;
  }

  async function entryFor(account: string): Promise<KeyringEntryLike> {
    const keyring = await keyringModule();
    try {
      return createKeyringEntry(keyring, service, account);
    } catch (error) {
      throw new SecretStoreError(
        'secret_store.unavailable',
        `OS secret store is unavailable: ${describeError(error)}`,
      );
    }
  }

  return {
    async get(name) {
      const entry = await entryFor(name);
      try {
        const value = entry.getPassword();
        return value === null ? undefined : value;
      } catch (error) {
        throw new SecretStoreError(
          'secret_store.failed',
          `OS secret store could not read the secret: ${describeError(error)}`,
        );
      }
    },
    async set(name, value) {
      const entry = await entryFor(name);
      try {
        entry.setPassword(value);
      } catch (error) {
        throw new SecretStoreError(
          'secret_store.failed',
          `OS secret store could not save the secret: ${describeError(error, value)}`,
        );
      }
    },
    async delete(name) {
      const entry = await entryFor(name);
      try {
        entry.deleteCredential();
      } catch (error) {
        throw new SecretStoreError(
          'secret_store.failed',
          `OS secret store could not delete the secret: ${describeError(error)}`,
        );
      }
    },
  };
}
