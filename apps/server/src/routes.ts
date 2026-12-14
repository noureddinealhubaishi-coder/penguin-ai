import type { ChatMessage, Session, SessionStore, StoredMessageRole } from '@penguin/core';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';

const STORED_ROLES: readonly StoredMessageRole[] = ['user', 'assistant', 'tool'];

function fail(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
): FastifyReply {
  return reply.code(statusCode).send({ error: { code, message } });
}

function readTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function newSession(title: string): Session {
  return Object.freeze({
    id: `ses_${randomUUID()}`,
    title,
    createdAt: new Date().toISOString(),
  });
}

function newMessage(sessionId: string, role: StoredMessageRole, text: string): ChatMessage {
  return Object.freeze({
    id: `msg_${randomUUID()}`,
    sessionId,
    role,
    text,
    createdAt: new Date().toISOString(),
  });
}

/** Registers the local session, message and settings routes on the engine host. */
export function registerRoutes(app: FastifyInstance, store: SessionStore): void {
  app.post<{ Body: { title?: unknown } | undefined }>('/sessions', async (request, reply) => {
    const title = readTrimmed(request.body?.title);
    if (!title) {
      return fail(reply, 400, 'session.title_required', 'Session title must not be empty');
    }
    return reply.code(201).send({ session: store.createSession(newSession(title)) });
  });

  app.get('/sessions', async (_request, reply) => {
    return reply.code(200).send({ sessions: store.listSessions() });
  });

  app.get<{ Params: { id: string } }>('/sessions/:id', async (request, reply) => {
    const session = store.getSession(request.params.id);
    if (!session) {
      return fail(reply, 404, 'session.not_found', `Session not found: ${request.params.id}`);
    }
    return reply.code(200).send({ session, messages: store.listMessages(session.id) });
  });

  app.get<{ Params: { id: string } }>('/sessions/:id/messages', async (request, reply) => {
    const session = store.getSession(request.params.id);
    if (!session) {
      return fail(reply, 404, 'session.not_found', `Session not found: ${request.params.id}`);
    }
    return reply.code(200).send({ messages: store.listMessages(session.id) });
  });

  app.post<{ Params: { id: string }; Body: { text?: unknown; role?: unknown } | undefined }>(
    '/sessions/:id/messages',
    async (request, reply) => {
      const session = store.getSession(request.params.id);
      if (!session) {
        return fail(reply, 404, 'session.not_found', `Session not found: ${request.params.id}`);
      }
      const text = readTrimmed(request.body?.text);
      if (!text) {
        return fail(reply, 400, 'message.text_required', 'Message text must not be empty');
      }
      const rawRole = request.body?.role;
      let role: StoredMessageRole = 'user';
      if (rawRole !== undefined) {
        if (typeof rawRole !== 'string' || !STORED_ROLES.includes(rawRole as StoredMessageRole)) {
          return fail(
            reply,
            400,
            'message.role_invalid',
            'Message role must be user, assistant or tool',
          );
        }
        role = rawRole as StoredMessageRole;
      }
      return reply
        .code(201)
        .send({ message: store.appendMessage(newMessage(session.id, role, text)) });
    },
  );

  app.get<{ Params: { key: string } }>('/settings/:key', async (request, reply) => {
    const value = store.getSetting(request.params.key);
    if (value === undefined) {
      return fail(reply, 404, 'setting.not_found', `Setting not found: ${request.params.key}`);
    }
    return reply.code(200).send({ key: request.params.key, value });
  });

  app.put<{ Params: { key: string }; Body: { value?: unknown } | undefined }>(
    '/settings/:key',
    async (request, reply) => {
      const value = request.body?.value;
      if (typeof value !== 'string') {
        return fail(reply, 400, 'setting.value_required', 'Setting value must be a string');
      }
      if (request.params.key.trim().length === 0) {
        return fail(reply, 400, 'setting.key_required', 'Setting key must not be empty');
      }
      store.setSetting(request.params.key, value);
      return reply.code(200).send({ key: request.params.key, value });
    },
  );
}
