import Fastify, { type FastifyInstance } from 'fastify';

const ENGINE_SERVICE_NAME = 'penguin-engine';
const ENGINE_PHASE = 'S1';

export const healthBody = {
  status: 'ok',
  service: ENGINE_SERVICE_NAME,
  phase: ENGINE_PHASE,
} as const;

/** Builds the engine host. S1 exposes a health route and nothing else. */
export function buildServer(options: { logger?: boolean } = {}): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });

  app.get('/health', async (_request, reply) => {
    return reply.header('cache-control', 'no-store').code(200).send(healthBody);
  });

  return app;
}
