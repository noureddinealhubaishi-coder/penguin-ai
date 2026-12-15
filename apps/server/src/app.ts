import type { SecretStore, SessionStore } from '@penguin/core';
import Fastify, { type FastifyInstance } from 'fastify';
import { createProviderService } from './providers/provider-service.js';
import { registerProviderRoutes } from './routes-providers.js';
import { registerRoutes } from './routes.js';

const ENGINE_SERVICE_NAME = 'penguin-engine';
const ENGINE_PHASE = 'S1';

export const healthBody = {
  status: 'ok',
  service: ENGINE_SERVICE_NAME,
  phase: ENGINE_PHASE,
} as const;

export interface BuildServerOptions {
  readonly logger?: boolean;
  /** When the store is set, the session, message and settings routes are registered. */
  readonly store?: SessionStore;
  /** When both store and secret store are set, the provider routes are registered. */
  readonly secretStore?: SecretStore;
}

/**
 * Builds the engine host: the health route, the local store routes when a store is given, and
 * the provider routes when a secret store is given too.
 */
export function buildServer(options: BuildServerOptions = {}): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });

  app.get('/health', async (_request, reply) => {
    return reply.header('cache-control', 'no-store').code(200).send(healthBody);
  });

  if (options.store) {
    registerRoutes(app, options.store);
    if (options.secretStore) {
      const providerService = createProviderService({
        store: options.store,
        secretStore: options.secretStore,
      });
      registerProviderRoutes(app, providerService);
    }
  }

  return app;
}
