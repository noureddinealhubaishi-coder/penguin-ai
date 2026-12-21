import {
  createAgentLoop,
  isEngineEvent,
  type EngineEvent,
  type Provider,
  type ProviderRequest,
  type ProviderResponse,
  type Tool,
} from '@penguin/core';
import { describe, expect, it } from 'vitest';

const SESSION_ID = 'ses_toolcalls';
const FIXED_NOW = new Date('2026-01-01T00:00:00.000Z');

function recordingProvider(outcomes: ProviderResponse[]) {
  const requests: ProviderRequest[] = [];
  const provider: Provider = {
    name: 'recording',
    async complete(request) {
      requests.push(request);
      const next = outcomes.shift();
      if (!next) {
        throw new Error('No provider outcome left');
      }
      return next;
    },
  };
  return { provider, requests };
}

function collect() {
  const events: EngineEvent[] = [];
  let counter = 0;
  return {
    events,
    eventsFor: () => events.map((event) => event.type),
    onEvent: (event: EngineEvent) => {
      events.push(event);
    },
    createId: () => `${(counter += 1)}`,
    now: () => FIXED_NOW,
  };
}

describe('agent loop: assistant tool calls in history', () => {
  it('adds the assistant toolCalls message before the tool results', async () => {
    const logger = collect();
    const { provider, requests } = recordingProvider([
      {
        text: 'Let me check.',
        toolCalls: [
          { id: 'call_1', name: 'echo', input: { text: 'one' } },
          { id: 'call_2', name: 'echo', input: { text: 'two' } },
        ],
      },
      { text: 'Done' },
    ]);
    const tool: Tool = {
      name: 'echo',
      description: 'Echo input',
      inputSchema: { type: 'object' },
      async run(input) {
        const text = (input as { text: string }).text;
        return { ok: true, content: `echo:${text}` };
      },
    };
    const loop = createAgentLoop({
      provider,
      tools: [tool],
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });

    const result = await loop.run({ sessionId: SESSION_ID, text: 'Use echo twice' });

    expect(result.status).toBe('completed');
    expect(requests).toHaveLength(2);
    expect(requests[0]?.messages).toEqual([{ role: 'user', content: 'Use echo twice' }]);
    expect(requests[1]?.messages).toEqual([
      { role: 'user', content: 'Use echo twice' },
      {
        role: 'assistant',
        content: 'Let me check.',
        toolCalls: [
          { id: 'call_1', name: 'echo', input: { text: 'one' } },
          { id: 'call_2', name: 'echo', input: { text: 'two' } },
        ],
      },
      {
        role: 'tool',
        content: 'echo:one',
        toolCallId: 'call_1',
        toolName: 'echo',
      },
      {
        role: 'tool',
        content: 'echo:two',
        toolCallId: 'call_2',
        toolName: 'echo',
      },
    ]);
  });

  it('keeps the event contract unchanged', async () => {
    const logger = collect();
    const { provider } = recordingProvider([
      { text: '', toolCalls: [{ id: 'call_1', name: 'echo', input: {} }] },
      { text: 'Finished' },
    ]);
    const tool: Tool = {
      name: 'echo',
      description: 'Echo input',
      inputSchema: { type: 'object' },
      async run() {
        return { ok: true, content: 'ok' };
      },
    };
    const loop = createAgentLoop({
      provider,
      tools: [tool],
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });

    await loop.run({ sessionId: SESSION_ID, text: 'Hi' });

    expect(logger.eventsFor()).toEqual([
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
    for (const event of logger.events) {
      expect(isEngineEvent(event)).toBe(true);
      expect(JSON.stringify(event)).not.toContain('toolCalls');
    }
  });

  it('reports the assistant toolCalls message and each tool result through onTranscript', async () => {
    const logger = collect();
    const { provider } = recordingProvider([
      {
        text: 'Let me check.',
        toolCalls: [
          { id: 'call_1', name: 'echo', input: { text: 'one' } },
          { id: 'call_2', name: 'echo', input: { text: 'two' } },
        ],
      },
      { text: 'Done' },
    ]);
    const tool: Tool = {
      name: 'echo',
      description: 'Echo input',
      inputSchema: { type: 'object' },
      async run(input) {
        const text = (input as { text: string }).text;
        return { ok: true, content: `echo:${text}` };
      },
    };
    const transcript: Array<Record<string, unknown>> = [];
    const loop = createAgentLoop({
      provider,
      tools: [tool],
      onEvent: logger.onEvent,
      onTranscript: (message) => {
        transcript.push(message as unknown as Record<string, unknown>);
      },
      createId: logger.createId,
      now: logger.now,
    });

    const result = await loop.run({ sessionId: SESSION_ID, text: 'Use echo twice' });

    expect(result.status).toBe('completed');
    expect(transcript).toEqual([
      {
        id: expect.stringMatching(/^msg_/),
        sessionId: SESSION_ID,
        role: 'assistant',
        text: 'Let me check.',
        createdAt: FIXED_NOW.toISOString(),
        toolCalls: [
          { id: 'call_1', name: 'echo', input: { text: 'one' } },
          { id: 'call_2', name: 'echo', input: { text: 'two' } },
        ],
      },
      {
        id: expect.stringMatching(/^msg_/),
        sessionId: SESSION_ID,
        role: 'tool',
        text: 'echo:one',
        createdAt: FIXED_NOW.toISOString(),
        toolCallId: 'call_1',
        toolName: 'echo',
      },
      {
        id: expect.stringMatching(/^msg_/),
        sessionId: SESSION_ID,
        role: 'tool',
        text: 'echo:two',
        createdAt: FIXED_NOW.toISOString(),
        toolCallId: 'call_2',
        toolName: 'echo',
      },
    ]);
    const ids = transcript.map((message) => message['id']);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain(result.status === 'completed' ? result.message.id : '');
  });

  it('does not add toolCalls to a text-only assistant answer', async () => {
    const logger = collect();
    const { provider, requests } = recordingProvider([{ text: 'Plain answer' }]);
    const loop = createAgentLoop({
      provider,
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });

    await loop.run({ sessionId: SESSION_ID, text: 'Hi' });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.messages).toEqual([{ role: 'user', content: 'Hi' }]);
  });

  it('does not send the final text answer through onTranscript', async () => {
    const logger = collect();
    const { provider } = recordingProvider([{ text: 'Plain answer' }]);
    const transcript: unknown[] = [];
    const loop = createAgentLoop({
      provider,
      onEvent: logger.onEvent,
      onTranscript: (message) => {
        transcript.push(message);
      },
      createId: logger.createId,
      now: logger.now,
    });

    await loop.run({ sessionId: SESSION_ID, text: 'Hi' });

    expect(transcript).toEqual([]);
  });
});
