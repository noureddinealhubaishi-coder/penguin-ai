import {
  ENGINE_EVENT_TYPES,
  createSession,
  createToolRegistry,
  isEngineEvent,
  parseSession,
  serializeSession,
  type ApprovalDecision,
  type ApprovalKind,
  type ApprovalRequest,
  type ApprovalRequestContext,
  type ApprovalResolver,
  type ApprovalStatus,
  type ApprovalTicket,
  type RequestApproval,
  type ToolContext,
  type ApprovalRequestedEvent,
  type ApprovalRequestedPayload,
  type ApprovalResolvedEvent,
  type ApprovalResolvedPayload,
  type SessionWorkspaceBinding,
  type Workspace,
  type WorkspaceId,
  type WorkspaceStore,
} from '@penguin/core';
import { describe, expect, it } from 'vitest';

const validEvent = {
  id: 'evt_1',
  sessionId: 'ses_1',
  timestamp: '2026-01-01T00:00:00.000Z',
  type: 'session.created',
  payload: {
    session: { id: 'ses_1', title: 'First session', createdAt: '2026-01-01T00:00:00.000Z' },
  },
};

function eventWith(overrides: Record<string, unknown>): Record<string, unknown> {
  return { ...validEvent, ...overrides };
}

describe('createSession', () => {
  it('returns a frozen session with an ISO timestamp', () => {
    const session = createSession({
      id: ' ses_1 ',
      title: ' First session ',
      now: new Date('2026-01-01T00:00:00.000Z'),
    });

    expect(session).toEqual({
      id: 'ses_1',
      title: 'First session',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(Object.isFrozen(session)).toBe(true);
  });

  it('rejects an empty id, an empty title or an invalid date', () => {
    expect(() => createSession({ id: '   ', title: 'Title' })).toThrow(
      'Session id must not be empty',
    );
    expect(() => createSession({ id: 'ses_1', title: '  ' })).toThrow(
      'Session title must not be empty',
    );
    expect(() => createSession({ id: 'ses_1', title: 'Title', now: new Date('nope') })).toThrow(
      'Session creation date is invalid',
    );
  });
});

describe('session serialisation', () => {
  const session = createSession({
    id: 'ses_1',
    title: 'First session',
    now: new Date('2026-01-01T00:00:00.000Z'),
  });

  it('round-trips a session through JSON', () => {
    const json = serializeSession(session);

    expect(json).toBe(
      '{"id":"ses_1","title":"First session","createdAt":"2026-01-01T00:00:00.000Z"}',
    );
    const parsed = parseSession(json);
    expect(parsed).toEqual(session);
    expect(Object.isFrozen(parsed)).toBe(true);
  });

  it('rejects invalid session JSON with a specific error', () => {
    expect(() => parseSession('{')).toThrow('Session JSON is invalid');
    expect(() => parseSession('[]')).toThrow('Session JSON must be an object');
    expect(() => parseSession('null')).toThrow('Session JSON must be an object');
    expect(() =>
      parseSession(JSON.stringify({ id: '', title: 'Title', createdAt: session.createdAt })),
    ).toThrow('Session id must not be empty');
    expect(() =>
      parseSession(JSON.stringify({ id: 'ses_1', title: '', createdAt: session.createdAt })),
    ).toThrow('Session title must not be empty');
    expect(() =>
      parseSession(JSON.stringify({ id: 'ses_1', title: 'Title', createdAt: '2026-01-01' })),
    ).toThrow('Session creation date is invalid');
  });
});

describe('isEngineEvent', () => {
  it('accepts every declared event type', () => {
    for (const type of ENGINE_EVENT_TYPES) {
      expect(isEngineEvent(eventWith({ type }))).toBe(true);
    }
  });

  it('rejects non-objects and missing or invalid fields', () => {
    const invalidValues: unknown[] = [
      null,
      'event',
      42,
      [],
      eventWith({ id: '' }),
      eventWith({ sessionId: '' }),
      eventWith({ timestamp: '2026-01-01' }),
      eventWith({ type: 'agent.started' }),
      eventWith({ payload: null }),
    ];

    for (const value of invalidValues) {
      expect(isEngineEvent(value)).toBe(false);
    }
  });
});

describe('approval event contracts', () => {
  it('adds approval.requested and approval.resolved after the S4 event types', () => {
    expect(ENGINE_EVENT_TYPES).toEqual([
      'session.created',
      'session.closed',
      'message.received',
      'engine.error',
      'run.started',
      'run.completed',
      'run.aborted',
      'run.failed',
      'turn.started',
      'turn.completed',
      'tool.call.started',
      'tool.call.completed',
      'approval.requested',
      'approval.resolved',
    ]);
  });

  it('accepts approval events with every declared kind and decision', () => {
    const kinds: readonly ApprovalKind[] = ['tool', 'command'];
    for (const kind of kinds) {
      const payload: ApprovalRequestedPayload = {
        approvalId: `apr_${kind}`,
        runId: 'run_1',
        kind,
        summary: 'Write a file inside the workspace',
      };
      const event: ApprovalRequestedEvent = {
        id: `evt_requested_${kind}`,
        sessionId: 'ses_1',
        timestamp: '2026-12-20T00:00:00.000Z',
        type: 'approval.requested',
        payload,
      };
      expect(isEngineEvent(event)).toBe(true);
      expect(event.payload).toEqual(payload);
    }

    const decisions: readonly ApprovalDecision[] = ['approved', 'denied'];
    for (const decision of decisions) {
      const payload: ApprovalResolvedPayload = {
        approvalId: 'apr_1',
        runId: 'run_1',
        decision,
      };
      const event: ApprovalResolvedEvent = {
        id: `evt_resolved_${decision}`,
        sessionId: 'ses_1',
        timestamp: '2026-12-20T00:00:01.000Z',
        type: 'approval.resolved',
        payload,
      };
      expect(isEngineEvent(event)).toBe(true);
      expect(event.payload).toEqual(payload);
    }
  });

  it('still rejects approval events with a broken shared event shape', () => {
    const requested = {
      id: 'evt_1',
      sessionId: 'ses_1',
      timestamp: '2026-12-20T00:00:00.000Z',
      type: 'approval.requested',
      payload: { approvalId: 'apr_1', runId: 'run_1', kind: 'tool', summary: 'Write' },
    };
    const resolved = {
      ...requested,
      id: 'evt_2',
      type: 'approval.resolved',
      payload: { approvalId: 'apr_1', runId: 'run_1', decision: 'denied' },
    };

    expect(isEngineEvent(requested)).toBe(true);
    expect(isEngineEvent(resolved)).toBe(true);
    expect(isEngineEvent({ ...requested, payload: null })).toBe(false);
    expect(isEngineEvent({ ...requested, timestamp: '2026-12-20' })).toBe(false);
    expect(isEngineEvent({ ...requested, type: 'approval.pending' })).toBe(false);
    expect(isEngineEvent({ ...resolved, payload: [] })).toBe(false);
    expect(isEngineEvent({ ...resolved, sessionId: '' })).toBe(false);
  });
});

describe('approval gate contracts', () => {
  it('adds callId and an optional requestApproval to ToolContext without an extra event field', async () => {
    const statuses: readonly ApprovalStatus[] = ['approved', 'denied', 'expired', 'cancelled'];
    expect(statuses).toEqual(['approved', 'denied', 'expired', 'cancelled']);

    const base: ToolContext = {
      sessionId: 'ses_1',
      runId: 'run_1',
      turnId: 'turn_1',
      callId: 'call_1',
    };
    expect(base.callId).toBe('call_1');
    expect('requestApproval' in base).toBe(false);

    const request: ApprovalRequest = {
      kind: 'tool',
      summary: 'Read sensitive workspace file: .env',
      details: { toolName: 'fs_read', action: 'read', path: '.env' },
    };
    const context: ApprovalRequestContext = {
      sessionId: 'ses_1',
      runId: 'run_1',
      callId: 'call_1',
    };
    const ticket: ApprovalTicket = {
      approvalId: 'apr_1',
      result: Promise.resolve('approved'),
    };
    const resolver: ApprovalResolver = (input, resolverContext) => {
      expect(input).toBe(request);
      expect(resolverContext).toBe(context);
      return ticket;
    };
    expect(resolver(request, context).approvalId).toBe('apr_1');
    expect(await ticket.result).toBe('approved');

    const requestApproval: RequestApproval = async () => 'denied';
    const withApproval: ToolContext = { ...base, requestApproval };
    expect(await withApproval.requestApproval?.(request)).toBe('denied');
  });
});

describe('workspace contracts', () => {
  it('keeps Workspace and SessionWorkspaceBinding as plain data and Session unchanged', () => {
    const workspace: Workspace = {
      id: 'ws_1',
      name: 'Project',
      rootPath: '/canonical/project',
      createdAt: '2026-12-20T00:00:00.000Z',
    };
    const binding: SessionWorkspaceBinding = {
      sessionId: 'ses_1',
      workspaceId: workspace.id,
      boundAt: '2026-12-20T00:00:01.000Z',
    };
    expect(Object.keys(workspace)).toEqual(['id', 'name', 'rootPath', 'createdAt']);
    expect(Object.keys(binding)).toEqual(['sessionId', 'workspaceId', 'boundAt']);
    expect(binding.workspaceId).toBe(workspace.id);

    const session = createSession({
      id: 'ses_1',
      title: 'First session',
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(Object.keys(session)).toEqual(['id', 'title', 'createdAt']);
    expect(serializeSession(session)).toBe(
      '{"id":"ses_1","title":"First session","createdAt":"2026-01-01T00:00:00.000Z"}',
    );
  });

  it('defines the WorkspaceStore port with the seven S5.1 operations', () => {
    const workspaces: Workspace[] = [];
    const bindings = new Map<string, SessionWorkspaceBinding>();
    const store: WorkspaceStore = {
      createWorkspace(workspace) {
        workspaces.push(workspace);
        return workspace;
      },
      listWorkspaces: () => workspaces,
      getWorkspace: (id: WorkspaceId) => workspaces.find((workspace) => workspace.id === id),
      deleteWorkspace(id) {
        const index = workspaces.findIndex((workspace) => workspace.id === id);
        if (index < 0) {
          return false;
        }
        workspaces.splice(index, 1);
        for (const [sessionId, binding] of bindings) {
          if (binding.workspaceId === id) {
            bindings.delete(sessionId);
          }
        }
        return true;
      },
      bindSessionWorkspace(binding) {
        bindings.set(binding.sessionId, binding);
        return binding;
      },
      getSessionWorkspace: (sessionId) => bindings.get(sessionId),
      unbindSessionWorkspace: (sessionId) => bindings.delete(sessionId),
    };

    const workspace: Workspace = {
      id: 'ws_1',
      name: 'Project',
      rootPath: '/canonical/project',
      createdAt: '2026-12-20T00:00:00.000Z',
    };
    store.createWorkspace(workspace);
    expect(store.listWorkspaces()).toEqual([workspace]);
    expect(store.getWorkspace('ws_1')).toEqual(workspace);
    expect(store.getWorkspace('ws_missing')).toBeUndefined();

    const binding: SessionWorkspaceBinding = {
      sessionId: 'ses_1',
      workspaceId: workspace.id,
      boundAt: '2026-12-20T00:00:01.000Z',
    };
    store.bindSessionWorkspace(binding);
    expect(store.getSessionWorkspace('ses_1')).toEqual(binding);
    expect(store.getSessionWorkspace('ses_missing')).toBeUndefined();
    expect(store.unbindSessionWorkspace('ses_1')).toBe(true);
    expect(store.unbindSessionWorkspace('ses_1')).toBe(false);

    store.bindSessionWorkspace(binding);
    expect(store.deleteWorkspace('ws_1')).toBe(true);
    expect(store.deleteWorkspace('ws_1')).toBe(false);
    expect(store.getSessionWorkspace('ses_1')).toBeUndefined();
  });
});

describe('createToolRegistry', () => {
  const echo = {
    name: ' echo ',
    description: ' Echo the input text. ',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  };

  it('registers, lists and looks up a tool with a normalised name', () => {
    const registry = createToolRegistry();
    registry.register(echo);

    expect(registry.list()).toEqual([
      {
        name: 'echo',
        description: 'Echo the input text.',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      },
    ]);
    expect(registry.get('echo')?.name).toBe('echo');
    expect(registry.get('missing')).toBeUndefined();
    expect(Object.isFrozen(registry.list())).toBe(true);
  });

  it('rejects duplicate names and empty fields', () => {
    const registry = createToolRegistry();
    registry.register(echo);

    expect(() => registry.register({ ...echo, description: 'Other' })).toThrow(
      'Tool already registered: echo',
    );
    expect(() => registry.register({ ...echo, name: '   ' })).toThrow(
      'Tool name must not be empty',
    );
    expect(() => registry.register({ ...echo, name: 'other', description: ' ' })).toThrow(
      'Tool description must not be empty',
    );
  });
});
