import {
  createAgentLoop,
  isEngineEvent,
  type AgentRunResult,
  type EngineEvent,
  type Provider,
  type ProviderRequest,
  type ProviderResponse,
  type Tool,
} from '@penguin/core';
import { describe, expect, it } from 'vitest';

const SESSION_ID = 'ses_1';
const FIXED_NOW = new Date('2026-01-01T00:00:00.000Z');

interface RecordingProvider extends Provider {
  readonly requests: ProviderRequest[];
}

function recordingProvider(outcomes: Array<ProviderResponse | Error>): RecordingProvider {
  const requests: ProviderRequest[] = [];
  return {
    name: 'recording',
    requests,
    async complete(request: ProviderRequest) {
      requests.push(request);
      const next = outcomes.shift();
      if (!next) {
        throw new Error('No provider outcome left');
      }
      if (next instanceof Error) {
        throw next;
      }
      return next;
    },
  };
}

function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function fakeTool(name: string, run: Tool['run']): Tool {
  return { name, description: `${name} tool`, inputSchema: { type: 'object' }, run };
}

function completed(result: AgentRunResult): Extract<AgentRunResult, { status: 'completed' }> {
  if (result.status !== 'completed') {
    throw new Error(`Expected a completed run, got ${result.status}`);
  }
  return result;
}

function failed(result: AgentRunResult): Extract<AgentRunResult, { status: 'failed' }> {
  if (result.status !== 'failed') {
    throw new Error(`Expected a failed run, got ${result.status}`);
  }
  return result;
}

function payloadOf(events: readonly EngineEvent[], index: number): Record<string, unknown> {
  const event = events[index];
  if (!event) {
    throw new Error(`No event at index ${index}`);
  }
  return event.payload as unknown as Record<string, unknown>;
}

function collect() {
  const events: EngineEvent[] = [];
  let counter = 0;
  return {
    events,
    types: () => events.map((event) => event.type),
    onEvent: (event: EngineEvent) => {
      events.push(event);
    },
    createId: () => `${(counter += 1)}`,
    now: () => FIXED_NOW,
  };
}

describe('createAgentLoop: options', () => {
  it('rejects an invalid turn limit', () => {
    const provider = recordingProvider([]);
    expect(() => createAgentLoop({ provider, maxTurns: 0 })).toThrow(
      'Agent loop maxTurns must be a positive integer',
    );
    expect(() => createAgentLoop({ provider, maxTurns: 1.5 })).toThrow(
      'Agent loop maxTurns must be a positive integer',
    );
  });

  it('rejects empty input before it emits any event', async () => {
    const logger = collect();
    const provider = recordingProvider([{ text: 'never used' }]);
    const loop = createAgentLoop({
      provider,
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });

    await expect(loop.run({ sessionId: SESSION_ID, text: '   ' })).rejects.toThrow(
      'Agent input text must not be empty',
    );
    await expect(loop.run({ sessionId: '', text: 'hello' })).rejects.toThrow(
      'Agent input sessionId must not be empty',
    );
    expect(logger.events).toHaveLength(0);
    expect(provider.requests).toHaveLength(0);
  });
});

describe('createAgentLoop: text answer', () => {
  it('moves from the user message to a completed run', async () => {
    const logger = collect();
    const provider = recordingProvider([{ text: 'Hello back' }]);
    const loop = createAgentLoop({
      provider,
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });

    const result = completed(await loop.run({ sessionId: SESSION_ID, text: '  Hi  ' }));

    expect(logger.types()).toEqual([
      'message.received',
      'run.started',
      'turn.started',
      'message.received',
      'turn.completed',
      'run.completed',
    ]);
    expect(payloadOf(logger.events, 0)).toEqual({
      messageId: expect.any(String),
      role: 'user',
      text: 'Hi',
    });
    expect(payloadOf(logger.events, 1)).toEqual({
      runId: result.runId,
      userMessageId: payloadOf(logger.events, 0)['messageId'],
    });
    expect(payloadOf(logger.events, 2)).toEqual({
      runId: result.runId,
      turnId: expect.any(String),
      index: 0,
    });
    expect(payloadOf(logger.events, 4)).toEqual({
      runId: result.runId,
      turnId: payloadOf(logger.events, 2)['turnId'],
      index: 0,
      stopReason: 'text',
    });
    expect(payloadOf(logger.events, 5)).toEqual({ runId: result.runId, turns: 1 });
    expect(result.runId).toMatch(/^run_/);
    expect(result.turns).toBe(1);
    expect(result.message).toEqual({
      id: payloadOf(logger.events, 3)['messageId'],
      sessionId: SESSION_ID,
      role: 'assistant',
      text: 'Hello back',
      createdAt: FIXED_NOW.toISOString(),
    });
    expect(provider.requests).toHaveLength(1);
  });

  it('passes the history, the tool definitions and the signal to the provider', async () => {
    const logger = collect();
    const provider = recordingProvider([{ text: 'ok' }]);
    const tool = fakeTool('echo', async () => ({ ok: true, content: 'echo' }));
    const loop = createAgentLoop({
      provider,
      tools: [tool],
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });
    const controller = new AbortController();

    await loop.run({
      sessionId: SESSION_ID,
      text: 'Hi',
      history: [{ role: 'assistant', content: 'Earlier answer' }],
      signal: controller.signal,
    });

    const request = provider.requests[0];
    expect(request?.messages).toEqual([
      { role: 'assistant', content: 'Earlier answer' },
      { role: 'user', content: 'Hi' },
    ]);
    expect(request?.tools).toEqual([
      { name: 'echo', description: 'echo tool', inputSchema: { type: 'object' } },
    ]);
    expect(request?.signal).toBe(controller.signal);
    expect(request?.sessionId).toBe(SESSION_ID);
  });
});

describe('createAgentLoop: tool calls', () => {
  it('runs a tool and continues with a second turn', async () => {
    const logger = collect();
    const provider = recordingProvider([
      { text: '', toolCalls: [{ id: 'call_1', name: 'echo', input: { text: 'hi' } }] },
      { text: 'Finished' },
    ]);
    const seen: Array<{ input: unknown; context: unknown }> = [];
    const tool = fakeTool('echo', async (input, context) => {
      seen.push({ input, context });
      return { ok: true, content: 'echoed hi' };
    });
    const loop = createAgentLoop({
      provider,
      tools: [tool],
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });

    const result = completed(await loop.run({ sessionId: SESSION_ID, text: 'Use the tool' }));

    expect(result.turns).toBe(2);
    expect(seen).toEqual([
      {
        input: { text: 'hi' },
        context: {
          sessionId: SESSION_ID,
          runId: result.runId,
          turnId: payloadOf(logger.events, 2)['turnId'],
          callId: 'call_1',
        },
      },
    ]);
    expect(logger.types()).toEqual([
      'message.received',
      'run.started',
      'turn.started',
      'turn.completed',
      'tool.call.started',
      'tool.call.completed',
      'turn.started',
      'message.received',
      'turn.completed',
      'run.completed',
    ]);
    expect(payloadOf(logger.events, 3)).toMatchObject({ stopReason: 'tool-calls' });
    expect(payloadOf(logger.events, 5)).toEqual({
      runId: result.runId,
      turnId: payloadOf(logger.events, 2)['turnId'],
      callId: 'call_1',
      toolName: 'echo',
      ok: true,
      output: 'echoed hi',
    });
    expect(provider.requests[1]?.messages).toEqual([
      { role: 'user', content: 'Use the tool' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call_1', name: 'echo', input: { text: 'hi' } }],
      },
      { role: 'tool', content: 'echoed hi', toolCallId: 'call_1', toolName: 'echo' },
    ]);
  });

  it('reports an unknown tool and continues the run', async () => {
    const logger = collect();
    const provider = recordingProvider([
      { text: '', toolCalls: [{ id: 'call_1', name: 'missing', input: {} }] },
      { text: 'Recovered' },
    ]);
    const loop = createAgentLoop({
      provider,
      tools: [],
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });

    const result = completed(
      await loop.run({ sessionId: SESSION_ID, text: 'Call a missing tool' }),
    );

    expect(result.turns).toBe(2);
    expect(payloadOf(logger.events, 5)).toMatchObject({
      ok: false,
      output: 'Unknown tool: missing',
    });
    expect(provider.requests[1]?.messages[1]).toEqual({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'call_1', name: 'missing', input: {} }],
    });
    expect(provider.requests[1]?.messages[2]).toEqual({
      role: 'tool',
      content: 'Unknown tool: missing',
      toolCallId: 'call_1',
      toolName: 'missing',
    });
  });

  it('turns a throwing tool into a failed tool result, not a failed run', async () => {
    const logger = collect();
    const provider = recordingProvider([
      { text: '', toolCalls: [{ id: 'call_1', name: 'broken', input: null }] },
      { text: 'Recovered' },
    ]);
    const tool = fakeTool('broken', async () => {
      throw new Error('tool exploded');
    });
    const loop = createAgentLoop({
      provider,
      tools: [tool],
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });

    const result = completed(
      await loop.run({ sessionId: SESSION_ID, text: 'Call the broken tool' }),
    );

    expect(result.turns).toBe(2);
    expect(payloadOf(logger.events, 5)).toMatchObject({ ok: false, output: 'tool exploded' });
    expect(logger.types()).not.toContain('run.failed');
  });
});

describe('createAgentLoop: abort', () => {
  it('aborts before the first turn when the signal is already set', async () => {
    const logger = collect();
    const provider = recordingProvider([{ text: 'never used' }]);
    const loop = createAgentLoop({
      provider,
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });
    const controller = new AbortController();
    controller.abort();

    const result = await loop.run({
      sessionId: SESSION_ID,
      text: 'Hi',
      signal: controller.signal,
    });

    expect(result.status).toBe('aborted');
    expect(result.turns).toBe(0);
    expect(provider.requests).toHaveLength(0);
    expect(logger.types()).toEqual(['message.received', 'run.started', 'run.aborted']);
    expect(payloadOf(logger.events, 2)).toEqual({ runId: result.runId, reason: 'user' });
  });

  it('aborts during the provider call and does not report a failure', async () => {
    const logger = collect();
    const provider = recordingProvider([abortError()]);
    const loop = createAgentLoop({
      provider,
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });

    const result = await loop.run({ sessionId: SESSION_ID, text: 'Hi' });

    expect(result.status).toBe('aborted');
    expect(result.turns).toBe(1);
    expect(logger.types()).toEqual([
      'message.received',
      'run.started',
      'turn.started',
      'turn.completed',
      'run.aborted',
    ]);
    expect(payloadOf(logger.events, 3)).toMatchObject({ stopReason: 'aborted' });
    expect(logger.types()).not.toContain('run.failed');
  });

  it('aborts after a tool turn when the signal is set during the tool call', async () => {
    const logger = collect();
    const controller = new AbortController();
    const provider = recordingProvider([
      { text: '', toolCalls: [{ id: 'call_1', name: 'slow', input: {} }] },
      { text: 'should not be used' },
    ]);
    const tool = fakeTool('slow', async () => {
      controller.abort();
      return { ok: true, content: 'done' };
    });
    const loop = createAgentLoop({
      provider,
      tools: [tool],
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });

    const result = await loop.run({
      sessionId: SESSION_ID,
      text: 'Call the slow tool',
      signal: controller.signal,
    });

    expect(result.status).toBe('aborted');
    expect(result.turns).toBe(1);
    expect(provider.requests).toHaveLength(1);
    expect(logger.types().at(-1)).toBe('run.aborted');
  });
});

describe('createAgentLoop: failures', () => {
  it('fails the run when the provider throws', async () => {
    const logger = collect();
    const provider = recordingProvider([new Error('provider is down')]);
    const loop = createAgentLoop({
      provider,
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });

    const result = failed(await loop.run({ sessionId: SESSION_ID, text: 'Hi' }));

    expect(result.turns).toBe(1);
    expect(result.error).toEqual({ code: 'provider.error', message: 'provider is down' });
    expect(payloadOf(logger.events, 3)).toMatchObject({ stopReason: 'error' });
    expect(payloadOf(logger.events, 4)).toEqual({
      runId: result.runId,
      code: 'provider.error',
      message: 'provider is down',
    });
  });

  it('stops at the turn limit and fails the run', async () => {
    const logger = collect();
    const provider = recordingProvider([
      { text: '', toolCalls: [{ id: 'call_1', name: 'loop', input: {} }] },
      { text: '', toolCalls: [{ id: 'call_2', name: 'loop', input: {} }] },
      { text: 'never reached' },
    ]);
    const tool = fakeTool('loop', async () => ({ ok: true, content: 'again' }));
    const loop = createAgentLoop({
      provider,
      tools: [tool],
      maxTurns: 2,
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });

    const result = failed(await loop.run({ sessionId: SESSION_ID, text: 'Loop forever' }));

    expect(result.turns).toBe(2);
    expect(result.error).toEqual({
      code: 'run.turn-limit',
      message: 'Run stopped after 2 turns',
    });
    expect(provider.requests).toHaveLength(2);
    expect(logger.types().at(-1)).toBe('run.failed');
  });
});

describe('createAgentLoop: event contract', () => {
  it('emits only valid engine events that carry the session', async () => {
    const logger = collect();
    const provider = recordingProvider([
      { text: '', toolCalls: [{ id: 'call_1', name: 'echo', input: {} }] },
      { text: 'Finished' },
    ]);
    const tool = fakeTool('echo', async () => ({ ok: true, content: 'echo' }));
    const loop = createAgentLoop({
      provider,
      tools: [tool],
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });

    await loop.run({ sessionId: SESSION_ID, text: 'Hi' });

    expect(logger.events.length).toBeGreaterThan(0);
    for (const event of logger.events) {
      expect(isEngineEvent(event)).toBe(true);
      expect(event.sessionId).toBe(SESSION_ID);
      expect(event.timestamp).toBe(FIXED_NOW.toISOString());
    }
  });
});
