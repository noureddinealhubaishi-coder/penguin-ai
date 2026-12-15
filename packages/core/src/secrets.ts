/**
 * The secret store port of the engine. The engine layer declares it; the host layer implements
 * it with the operating system keychain. It is an interface only, so `packages/core` stays free
 * of Node code and of any storage path.
 */
export interface SecretStore {
  /** Returns the stored secret, or undefined when no entry exists. */
  readonly get: (name: string) => Promise<string | undefined>;
  /** Stores or replaces one secret. */
  readonly set: (name: string, value: string) => Promise<void>;
  /** Removes one secret. Removing a missing entry is not an error. */
  readonly delete: (name: string) => Promise<void>;
}
