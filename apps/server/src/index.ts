import { buildServer } from './app.js';
import { createOsKeychainSecretStore } from './secrets/os-keychain.js';
import { createSqliteStore } from './storage/session-store.js';
import { resolveDatabasePath } from './storage/paths.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;

const host = process.env['PENGUIN_ENGINE_HOST'] || DEFAULT_HOST;
const port = Number(process.env['PENGUIN_ENGINE_PORT'] || DEFAULT_PORT);

if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error('PENGUIN_ENGINE_PORT must be an integer between 1 and 65535');
  process.exit(1);
}

const databasePath = resolveDatabasePath();
const store = createSqliteStore(databasePath);
// Lazy: the native keyring module loads on the first key operation, not at startup.
const secretStore = createOsKeychainSecretStore();
const app = buildServer({ logger: true, store, secretStore });

app.log.info({ databasePath }, 'local database is ready');

let closed = false;
function closeStore(): void {
  if (closed) {
    return;
  }
  closed = true;
  store.close();
}

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, 'shutting down engine host');
  await app.close();
  closeStore();
  process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void shutdown(signal);
  });
}

try {
  await app.listen({ host, port });
} catch (error) {
  app.log.error(error);
  closeStore();
  process.exit(1);
}
