import { ProviderError } from '@penguin/providers';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ProviderService } from './providers/provider-service.js';
import { SecretStoreError } from './secrets/os-keychain.js';

function fail(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
): FastifyReply {
  return reply
    .header('cache-control', 'no-store')
    .code(statusCode)
    .send({ error: { code, message } });
}

function failOperation(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof SecretStoreError) {
    return fail(reply, 503, error.code, error.message);
  }
  if (error instanceof ProviderError) {
    const status = error.code === 'configuration' ? 400 : 503;
    return fail(reply, status, error.code, error.message);
  }
  return fail(reply, 503, 'provider.failed', 'Provider operation failed');
}

/**
 * Registers the local provider routes. Responses never contain an API key:
 * GET /providers reports `configured: true|false` only.
 */
export function registerProviderRoutes(app: FastifyInstance, service: ProviderService): void {
  app.get('/providers', async (_request, reply) => {
    try {
      const body = await service.list();
      return reply.header('cache-control', 'no-store').code(200).send(body);
    } catch (error) {
      return failOperation(reply, error);
    }
  });

  app.put<{ Params: { id: string }; Body: { key?: unknown } | undefined }>(
    '/providers/:id/key',
    async (request, reply) => {
      const id = request.params.id;
      if (!service.supports(id)) {
        return fail(reply, 404, 'provider.not_found', `Provider not found: ${id}`);
      }
      const rawKey = request.body?.key;
      if (typeof rawKey !== 'string' || rawKey.trim().length === 0) {
        return fail(reply, 400, 'provider.key_required', 'Provider API key must not be empty');
      }
      try {
        const provider = await service.setKey(id, rawKey);
        return reply.header('cache-control', 'no-store').code(200).send({ provider });
      } catch (error) {
        return failOperation(reply, error);
      }
    },
  );

  app.delete<{ Params: { id: string } }>('/providers/:id/key', async (request, reply) => {
    const id = request.params.id;
    if (!service.supports(id)) {
      return fail(reply, 404, 'provider.not_found', `Provider not found: ${id}`);
    }
    try {
      const provider = await service.deleteKey(id);
      return reply.header('cache-control', 'no-store').code(200).send({ provider });
    } catch (error) {
      return failOperation(reply, error);
    }
  });
}
