import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '../../apps/server/src/app';
import { createSqliteStore, type SqliteStore } from '../../apps/server/src/storage/session-store';

const TOKEN = 's5-1-test-local-token-0123456789abcdef';

let directory: string;
let projectA: string;
let projectB: string;
let store: SqliteStore;
let app: ReturnType<typeof buildServer>;

const auth = { authorization: `Bearer ${TOKEN}` };

function createSession(title: string): string {
  const session = store.createSession({
    id: `ses_${title.toLowerCase().replace(/[^a-z0-9]/g, '_')}`,
    title,
    createdAt: '2026-12-20T00:00:00.000Z',
  });
  return session.id;
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'penguin-s5-workspaces-'));
  projectA = join(directory, 'project-a');
  projectB = join(directory, 'project-b');
  mkdirSync(projectA, { recursive: true });
  mkdirSync(projectB, { recursive: true });
  store = createSqliteStore(join(directory, 'data', 'penguin.db'));
  app = buildServer({ store, authToken: TOKEN });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('workspace routes', () => {
  it('requires the local auth token on every workspace route', async () => {
    for (const request of [
      { method: 'GET' as const, url: '/workspaces' },
      { method: 'POST' as const, url: '/workspaces', payload: { path: projectA } },
      { method: 'GET' as const, url: '/workspaces/ws_missing' },
      { method: 'DELETE' as const, url: '/workspaces/ws_missing' },
      { method: 'GET' as const, url: '/sessions/ses_missing/workspace' },
      { method: 'PUT' as const, url: '/sessions/ses_missing/workspace', payload: {} },
      { method: 'DELETE' as const, url: '/sessions/ses_missing/workspace' },
    ]) {
      const response = await app.inject(request);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({
        error: { code: 'auth.required', message: 'Missing or invalid local auth token' },
      });
    }
  });

  it('registers, lists, reads and removes a workspace by its absolute folder path', async () => {
    const missing = await app.inject({
      method: 'POST',
      url: '/workspaces',
      headers: auth,
      payload: {},
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json()).toEqual({
      error: { code: 'workspace.path_required', message: 'Workspace path must not be empty' },
    });

    const created = await app.inject({
      method: 'POST',
      url: '/workspaces',
      headers: auth,
      payload: { path: `  ${projectA}  `, name: '  Project A  ' },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json() as {
      workspace: { id: string; name: string; rootPath: string; createdAt: string };
    };
    expect(body.workspace.id).toMatch(/^ws_/);
    expect(body.workspace.name).toBe('Project A');
    expect(body.workspace.rootPath).toBe(realpathSync(projectA));
    expect(body.workspace.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const duplicate = await app.inject({
      method: 'POST',
      url: '/workspaces',
      headers: auth,
      payload: { path: realpathSync(projectA) },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toEqual({
      error: {
        code: 'workspace.already_registered',
        message: `Workspace path is already registered: ${body.workspace.id}`,
      },
    });

    const listed = await app.inject({ method: 'GET', url: '/workspaces', headers: auth });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({ workspaces: [body.workspace] });

    const read = await app.inject({
      method: 'GET',
      url: `/workspaces/${body.workspace.id}`,
      headers: auth,
    });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual({ workspace: body.workspace });

    const unknown = await app.inject({
      method: 'GET',
      url: '/workspaces/ws_missing',
      headers: auth,
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({
      error: { code: 'workspace.not_found', message: 'Workspace not found: ws_missing' },
    });

    const removed = await app.inject({
      method: 'DELETE',
      url: `/workspaces/${body.workspace.id}`,
      headers: auth,
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ deleted: true });

    const removedAgain = await app.inject({
      method: 'DELETE',
      url: `/workspaces/${body.workspace.id}`,
      headers: auth,
    });
    expect(removedAgain.statusCode).toBe(404);
  });

  it('uses the folder name when no name is given and rejects unsafe roots', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/workspaces',
      headers: auth,
      payload: { path: projectB },
    });
    expect(created.statusCode).toBe(201);
    expect((created.json() as { workspace: { name: string } }).workspace.name).toBe('project-b');

    writeFileSync(join(projectA, 'file.txt'), 'file');
    const cases: Array<{ path: unknown; code: string }> = [
      { path: 'relative/folder', code: 'workspace.root_invalid' },
      { path: join(directory, 'missing-folder'), code: 'workspace.root_missing' },
      { path: join(projectA, 'file.txt'), code: 'workspace.root_invalid' },
      { path: '//server/share', code: 'path.unc' },
      { path: `${projectA}\0x`, code: 'path.nul' },
    ];
    for (const entry of cases) {
      const response = await app.inject({
        method: 'POST',
        url: '/workspaces',
        headers: auth,
        payload: { path: entry.path },
      });
      expect(response.statusCode, String(entry.path)).toBe(400);
      expect((response.json() as { error: { code: string } }).error.code).toBe(entry.code);
    }
    const list = await app.inject({ method: 'GET', url: '/workspaces', headers: auth });
    expect((list.json() as { workspaces: unknown[] }).workspaces).toHaveLength(1);
  });

  it('accepts a workspace root given through a symbolic link and stores the canonical path', async () => {
    const linkedRoot = join(directory, 'project-a-link');
    symlinkSync(projectA, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir');

    const created = await app.inject({
      method: 'POST',
      url: '/workspaces',
      headers: auth,
      payload: { path: linkedRoot },
    });
    expect(created.statusCode).toBe(201);
    expect((created.json() as { workspace: { rootPath: string } }).workspace.rootPath).toBe(
      realpathSync(projectA),
    );
  });

  it('links a session to one workspace, rebinds it and unlinks it', async () => {
    const sessionId = createSession('Linked');
    const workspaceA = (
      await app.inject({
        method: 'POST',
        url: '/workspaces',
        headers: auth,
        payload: { path: projectA },
      })
    ).json() as { workspace: { id: string } };
    const workspaceB = (
      await app.inject({
        method: 'POST',
        url: '/workspaces',
        headers: auth,
        payload: { path: projectB },
      })
    ).json() as { workspace: { id: string } };

    const initial = await app.inject({
      method: 'GET',
      url: `/sessions/${sessionId}/workspace`,
      headers: auth,
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({ binding: null, workspace: null });

    const bound = await app.inject({
      method: 'PUT',
      url: `/sessions/${sessionId}/workspace`,
      headers: auth,
      payload: { workspaceId: workspaceA.workspace.id },
    });
    expect(bound.statusCode).toBe(200);
    const boundBody = bound.json() as {
      binding: { sessionId: string; workspaceId: string; boundAt: string };
      workspace: { id: string; rootPath: string };
    };
    expect(boundBody.binding.sessionId).toBe(sessionId);
    expect(boundBody.binding.workspaceId).toBe(workspaceA.workspace.id);
    expect(boundBody.workspace.id).toBe(workspaceA.workspace.id);
    expect(boundBody.workspace.rootPath).toBe(realpathSync(projectA));

    const read = await app.inject({
      method: 'GET',
      url: `/sessions/${sessionId}/workspace`,
      headers: auth,
    });
    expect(read.json()).toEqual(boundBody);

    const rebound = await app.inject({
      method: 'PUT',
      url: `/sessions/${sessionId}/workspace`,
      headers: auth,
      payload: { workspaceId: workspaceB.workspace.id },
    });
    expect(rebound.statusCode).toBe(200);
    expect((rebound.json() as { workspace: { id: string } }).workspace.id).toBe(
      workspaceB.workspace.id,
    );

    const unbound = await app.inject({
      method: 'DELETE',
      url: `/sessions/${sessionId}/workspace`,
      headers: auth,
    });
    expect(unbound.statusCode).toBe(200);
    expect(unbound.json()).toEqual({ unbound: true });
    const unboundAgain = await app.inject({
      method: 'DELETE',
      url: `/sessions/${sessionId}/workspace`,
      headers: auth,
    });
    expect(unboundAgain.json()).toEqual({ unbound: false });
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/sessions/${sessionId}/workspace`,
          headers: auth,
        })
      ).json(),
    ).toEqual({ binding: null, workspace: null });
  });

  it('removes a binding when its workspace is removed and rejects unknown ids', async () => {
    const sessionId = createSession('Cascade');
    const workspace = (
      await app.inject({
        method: 'POST',
        url: '/workspaces',
        headers: auth,
        payload: { path: projectA },
      })
    ).json() as { workspace: { id: string } };

    for (const payload of [{}, { workspaceId: '   ' }]) {
      const invalid = await app.inject({
        method: 'PUT',
        url: `/sessions/${sessionId}/workspace`,
        headers: auth,
        payload,
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json()).toEqual({
        error: {
          code: 'workspace.workspace_id_required',
          message: 'Workspace id must not be empty',
        },
      });
    }

    const unknownWorkspace = await app.inject({
      method: 'PUT',
      url: `/sessions/${sessionId}/workspace`,
      headers: auth,
      payload: { workspaceId: 'ws_missing' },
    });
    expect(unknownWorkspace.statusCode).toBe(404);
    expect(unknownWorkspace.json()).toEqual({
      error: { code: 'workspace.not_found', message: 'Workspace not found: ws_missing' },
    });

    const unknownSession = await app.inject({
      method: 'GET',
      url: '/sessions/ses_missing/workspace',
      headers: auth,
    });
    expect(unknownSession.statusCode).toBe(404);
    expect(unknownSession.json()).toEqual({
      error: { code: 'session.not_found', message: 'Session not found: ses_missing' },
    });

    await app.inject({
      method: 'PUT',
      url: `/sessions/${sessionId}/workspace`,
      headers: auth,
      payload: { workspaceId: workspace.workspace.id },
    });
    const removed = await app.inject({
      method: 'DELETE',
      url: `/workspaces/${workspace.workspace.id}`,
      headers: auth,
    });
    expect(removed.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/sessions/${sessionId}/workspace`,
          headers: auth,
        })
      ).json(),
    ).toEqual({ binding: null, workspace: null });
  });

  it('keeps an unbound session on the S4 routes and reports no workspace', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/sessions',
      headers: auth,
      payload: { title: 'S4 session' },
    });
    expect(created.statusCode).toBe(201);
    const session = (created.json() as { session: { id: string } }).session;

    const workspace = await app.inject({
      method: 'GET',
      url: `/sessions/${session.id}/workspace`,
      headers: auth,
    });
    expect(workspace.statusCode).toBe(200);
    expect(workspace.json()).toEqual({ binding: null, workspace: null });

    const message = await app.inject({
      method: 'POST',
      url: `/sessions/${session.id}/messages`,
      headers: auth,
      payload: { text: 'Hello' },
    });
    expect(message.statusCode).toBe(201);

    const detail = await app.inject({
      method: 'GET',
      url: `/sessions/${session.id}`,
      headers: auth,
    });
    expect(detail.statusCode).toBe(200);
    const body = detail.json() as {
      session: Record<string, unknown>;
      messages: Array<{ text: string }>;
    };
    expect(Object.keys(body.session)).toEqual(['id', 'title', 'createdAt']);
    expect(body.messages.map((entry) => entry.text)).toEqual(['Hello']);

    const list = await app.inject({ method: 'GET', url: '/sessions', headers: auth });
    expect(list.statusCode).toBe(200);
    expect(
      (list.json() as { sessions: Array<{ id: string }> }).sessions.map((entry) => entry.id),
    ).toContain(session.id);

    // Registering a workspace does not attach it to an unbound session.
    const registered = await app.inject({
      method: 'POST',
      url: '/workspaces',
      headers: auth,
      payload: { path: projectA },
    });
    expect(registered.statusCode).toBe(201);
    const after = await app.inject({
      method: 'GET',
      url: `/sessions/${session.id}`,
      headers: auth,
    });
    expect(after.json()).toEqual(body);
    const workspaceAfter = await app.inject({
      method: 'GET',
      url: `/sessions/${session.id}/workspace`,
      headers: auth,
    });
    expect(workspaceAfter.json()).toEqual({ binding: null, workspace: null });
  });

  it('keeps registered workspaces after a restart', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/workspaces',
      headers: auth,
      payload: { path: projectA, name: 'Persistent' },
    });
    const workspace = (created.json() as { workspace: { id: string } }).workspace;
    await app.close();
    store.close();

    store = createSqliteStore(join(directory, 'data', 'penguin.db'));
    app = buildServer({ store, authToken: TOKEN });
    await app.ready();
    const listed = await app.inject({ method: 'GET', url: '/workspaces', headers: auth });
    expect(listed.json()).toEqual({
      workspaces: [
        {
          id: workspace.id,
          name: 'Persistent',
          rootPath: realpathSync(projectA),
          createdAt: expect.any(String),
        },
      ],
    });
  });

  it('does not expose file or command routes in S5.1', async () => {
    for (const url of [
      '/workspaces/ws_1/files',
      '/workspaces/ws_1/commands',
      '/workspaces/ws_1/changes',
    ]) {
      const response = await app.inject({ method: 'GET', url, headers: auth });
      expect(response.statusCode).toBe(404);
    }
  });
});
