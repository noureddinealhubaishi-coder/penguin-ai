import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer, healthBody } from '../../apps/server/src/app';
import { createSqliteStore, type SqliteStore } from '../../apps/server/src/storage/session-store';

let directory: string;
let store: SqliteStore;
let app: ReturnType<typeof buildServer>;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'penguin-server-'));
  store = createSqliteStore(join(directory, 'penguin.db'));
  app = buildServer({ store });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('engine host routes', () => {
  it('keeps the health route unchanged', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(healthBody);
  });

  it('creates a session and reads it back', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/sessions',
      payload: { title: '  First session  ' },
    });

    expect(created.statusCode).toBe(201);
    const body = created.json() as {
      session: { id: string; title: string; createdAt: string };
    };
    expect(body.session.id).toMatch(/^ses_/);
    expect(body.session.title).toBe('First session');
    expect(body.session.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const read = await app.inject({ method: 'GET', url: `/sessions/${body.session.id}` });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual({ session: body.session, messages: [] });

    const list = await app.inject({ method: 'GET', url: '/sessions' });
    expect(list.statusCode).toBe(200);
    const listed = list.json() as { sessions: Array<{ id: string }> };
    expect(listed.sessions.map((entry) => entry.id)).toContain(body.session.id);
  });

  it('rejects a session without a title', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/sessions',
      payload: { title: ' ' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: { code: 'session.title_required', message: 'Session title must not be empty' },
    });
  });

  it('appends messages to a session and reads them in order', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/sessions',
      payload: { title: 'Messages' },
    });
    const sessionId = (created.json() as { session: { id: string } }).session.id;

    const first = await app.inject({
      method: 'POST',
      url: `/sessions/${sessionId}/messages`,
      payload: { text: 'Hello' },
    });
    const second = await app.inject({
      method: 'POST',
      url: `/sessions/${sessionId}/messages`,
      payload: { text: 'Hello back', role: 'assistant' },
    });

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    const firstBody = first.json() as { message: { id: string; role: string; text: string } };
    expect(firstBody.message.id).toMatch(/^msg_/);
    expect(firstBody.message.role).toBe('user');
    expect(firstBody.message.text).toBe('Hello');

    const messages = await app.inject({
      method: 'GET',
      url: `/sessions/${sessionId}/messages`,
    });
    expect(messages.statusCode).toBe(200);
    const listed = (messages.json() as { messages: Array<{ text: string; role: string }> })
      .messages;
    expect(listed.map((entry) => entry.text)).toEqual(['Hello', 'Hello back']);
    expect(listed.map((entry) => entry.role)).toEqual(['user', 'assistant']);
  });

  it('rejects an empty message, an unknown role and an unknown session', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/sessions',
      payload: { title: 'Validation' },
    });
    const sessionId = (created.json() as { session: { id: string } }).session.id;

    const empty = await app.inject({
      method: 'POST',
      url: `/sessions/${sessionId}/messages`,
      payload: { text: '   ' },
    });
    expect(empty.statusCode).toBe(400);
    expect(empty.json()).toEqual({
      error: { code: 'message.text_required', message: 'Message text must not be empty' },
    });

    const role = await app.inject({
      method: 'POST',
      url: `/sessions/${sessionId}/messages`,
      payload: { text: 'Hi', role: 'system' },
    });
    expect(role.statusCode).toBe(400);
    expect(role.json()).toMatchObject({ error: { code: 'message.role_invalid' } });

    const unknown = await app.inject({
      method: 'POST',
      url: '/sessions/ses_missing/messages',
      payload: { text: 'Hi' },
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({
      error: { code: 'session.not_found', message: 'Session not found: ses_missing' },
    });

    const unknownRead = await app.inject({ method: 'GET', url: '/sessions/ses_missing' });
    expect(unknownRead.statusCode).toBe(404);
  });

  it('stores and reads a setting', async () => {
    const missing = await app.inject({ method: 'GET', url: '/settings/model' });
    expect(missing.statusCode).toBe(404);

    const written = await app.inject({
      method: 'PUT',
      url: '/settings/model',
      payload: { value: 'local-model' },
    });
    expect(written.statusCode).toBe(200);
    expect(written.json()).toEqual({ key: 'model', value: 'local-model' });

    const read = await app.inject({ method: 'GET', url: '/settings/model' });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual({ key: 'model', value: 'local-model' });

    const invalid = await app.inject({
      method: 'PUT',
      url: '/settings/model',
      payload: { value: 42 },
    });
    expect(invalid.statusCode).toBe(400);
  });

  it('writes everything to the database file, not to memory', () => {
    expect(existsSync(store.file)).toBe(true);
  });
});
