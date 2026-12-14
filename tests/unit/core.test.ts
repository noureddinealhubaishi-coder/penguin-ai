import {
  ENGINE_EVENT_TYPES,
  createSession,
  createToolRegistry,
  isEngineEvent,
  parseSession,
  serializeSession,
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
