import { describe, expect, it } from 'vitest';
import {
  createOsKeychainSecretStore,
  providerSecretName,
} from '../../apps/server/src/secrets/os-keychain';

/**
 * Real OS keychain smoke test. It runs only on Windows, and writes a dummy non-secret value
 * under a test-only account name. It never reads, changes or deletes a real provider key.
 */
describe.skipIf(process.platform !== 'win32')('OS keychain on Windows', () => {
  it('sets, reads and deletes a dummy value in Windows Credential Manager', async () => {
    const store = createOsKeychainSecretStore();
    const account = providerSecretName('s3-smoke-test');
    const dummy = `penguin-s3-smoke-${Date.now()}-not-a-secret`;

    try {
      await store.set(account, dummy);
      expect(await store.get(account)).toBe(dummy);
    } finally {
      await store.delete(account);
    }
    expect(await store.get(account)).toBeUndefined();
  });
});
