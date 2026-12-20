import type { FastifyInstance, FastifyReply } from 'fastify';
import { WorkspacePathError } from './workspaces/path-guard.js';
import {
  WorkspaceServiceError,
  type WorkspaceService,
  type RegisterWorkspaceInput,
} from './workspaces/workspace-service.js';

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
  if (error instanceof WorkspacePathError) {
    return fail(reply, 400, error.code, error.message);
  }
  if (error instanceof WorkspaceServiceError) {
    if (error.code === 'workspace.not_found' || error.code === 'session.not_found') {
      return fail(reply, 404, error.code, error.message);
    }
    if (error.code === 'workspace.already_registered') {
      return fail(reply, 409, error.code, error.message);
    }
    return fail(reply, 400, error.code, error.message);
  }
  return fail(reply, 500, 'workspace.failed', 'Workspace operation failed');
}

/**
 * Registers the workspace routes. They store workspace roots and session bindings only. No
 * route lists, reads or writes a file inside a workspace and no route starts a command.
 */
export function registerWorkspaceRoutes(app: FastifyInstance, service: WorkspaceService): void {
  app.post<{ Body: RegisterWorkspaceInput | undefined }>('/workspaces', async (request, reply) => {
    try {
      const workspace = service.register({
        ...(request.body?.name !== undefined ? { name: request.body.name } : {}),
        ...(request.body?.path !== undefined ? { path: request.body.path } : {}),
      });
      return reply.header('cache-control', 'no-store').code(201).send({ workspace });
    } catch (error) {
      return failOperation(reply, error);
    }
  });

  app.get('/workspaces', async (_request, reply) => {
    return reply.header('cache-control', 'no-store').code(200).send({ workspaces: service.list() });
  });

  app.get<{ Params: { id: string } }>('/workspaces/:id', async (request, reply) => {
    try {
      return reply
        .header('cache-control', 'no-store')
        .code(200)
        .send({ workspace: service.get(request.params.id) });
    } catch (error) {
      return failOperation(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>('/workspaces/:id', async (request, reply) => {
    try {
      service.remove(request.params.id);
      return reply.header('cache-control', 'no-store').code(200).send({ deleted: true });
    } catch (error) {
      return failOperation(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/sessions/:id/workspace', async (request, reply) => {
    try {
      const result = service.getSessionWorkspace(request.params.id);
      return reply.header('cache-control', 'no-store').code(200).send(result);
    } catch (error) {
      return failOperation(reply, error);
    }
  });

  app.put<{ Params: { id: string }; Body: { workspaceId?: unknown } | undefined }>(
    '/sessions/:id/workspace',
    async (request, reply) => {
      try {
        const result = service.bindSession(request.params.id, request.body?.workspaceId);
        return reply.header('cache-control', 'no-store').code(200).send(result);
      } catch (error) {
        return failOperation(reply, error);
      }
    },
  );

  app.delete<{ Params: { id: string } }>('/sessions/:id/workspace', async (request, reply) => {
    try {
      const unbound = service.unbindSession(request.params.id);
      return reply.header('cache-control', 'no-store').code(200).send({ unbound });
    } catch (error) {
      return failOperation(reply, error);
    }
  });
}
