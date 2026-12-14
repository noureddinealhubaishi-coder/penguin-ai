import { buildServer } from './app.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;

const host = process.env['PENGUIN_ENGINE_HOST'] || DEFAULT_HOST;
const port = Number(process.env['PENGUIN_ENGINE_PORT'] || DEFAULT_PORT);

if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error('PENGUIN_ENGINE_PORT must be an integer between 1 and 65535');
  process.exit(1);
}

const app = buildServer({ logger: true });

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, 'shutting down engine host');
  await app.close();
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
  process.exit(1);
}
