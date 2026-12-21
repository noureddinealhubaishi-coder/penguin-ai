import {
  createAgentLoop,
  isEngineEvent,
  type AgentRunResult,
  type ApprovalRequest,
  type ApprovalRequestContext,
  type ApprovalResolver,
  type ApprovalStatus,
  type EngineEvent,
  type Provider,
  type ProviderRequest,
  type ProviderResponse,
  type Tool,
  type ToolContext,
} from '@penguin/core';
import { describe, expect, it } from 'vitest';

const SESSION_ID = 'ses_approvals';
const FIXED_NOW = new Date('2026-12-21T00:00:00.000Z');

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
    types: () => events.map((event) => event.type),
    onEvent: (event: EngineEvent) => {
      events.push(event);
    },
    createId: () => `${(counter += 1)}`,
    now: () => FIXED_NOW,
  };
}

function approvalTool(seen: ToolContext[]): Tool {
  return {
    name: 'probe',
    description: 'Ask for approval',
    inputSchema: { type: 'object' },
    async run(_input, context) {
      seen.push(context);
      if (!context.requestApproval) {
        return { ok: false, content: 'no approval coordinator' };
      }
      const outcome = await context.requestApproval({
        kind: 'tool',
        summary: 'Read sensitive workspace file: .env',
        details: { toolName: 'fs_read', action: 'read', path: '.env', secret: 'DO-NOT-EMIT' },
      });
      return { ok: outcome === 'approved', content: `approval:${outcome}` };
    },
  };
}

function toolTurn(): ProviderResponse {
  return { text: '', toolCalls: [{ id: 'call_1', name: 'probe', input: {} }] };
}

describe('agent loop approval gate', () => {
  it('gives tools callId but no requestApproval when no resolver is set, and emits no approval events', async () => {
    const logger = collect();
    const { provider } = recordingProvider([toolTurn(), { text: 'Done' }]);
    const seen: ToolContext[] = [];
    const loop = createAgentLoop({
      provider,
      tools: [approvalTool(seen)],
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });

    const result = await loop.run({ sessionId: SESSION_ID, text: 'Go' });

    expect(result.status).toBe('completed');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ sessionId: SESSION_ID, callId: 'call_1' });
    expect('requestApproval' in (seen[0] ?? {})).toBe(false);
    expect(logger.types()).not.toContain('approval.requested');
    expect(logger.types()).not.toContain('approval.resolved');
  });

  it('emits approval.requested and approval.resolved with the exact contract and no details', async () => {
    const logger = collect();
    const { provider } = recordingProvider([toolTurn(), { text: 'Done' }]);
    const seen: ToolContext[] = [];
    const requests: ApprovalRequest[] = [];
    const contexts: ApprovalRequestContext[] = [];
    const resolver: ApprovalResolver = (request, context) => {
      requests.push(request);
      contexts.push(context);
      return { approvalId: 'apr_1', result: Promise.resolve('approved') };
    };
    const loop = createAgentLoop({
      provider,
      tools: [approvalTool(seen)],
      resolveApproval: resolver,
      onEvent: logger.onEvent,
      createId: logger.createId,
      now: logger.now,
    });

    const result = await loop.run({ sessionId: SESSION_ID, text: 'Go' });

    expect(result.status).toBe('completed');
    expect(logger.types()).toEqual([
      'message.received',
      'run.started',
      'turn.started',
      'turn.completed',
      'tool.call.started',
      'approval.requested',
      'approval.resolved',
      'tool.call.completed',
      'turn.started',
      'message.received',
      'turn.completed',
      'run.completed',
    ]);
    const requested = logger.events.find((event) => event.type === 'approval.requested');
    const resolved = logger.events.find((event) => event.type === 'approval.resolved');
    expect(requested?.payload).toEqual({
      approvalId: 'apr_1',
      runId: expect.stringMatching(/^run_/),
      kind: 'tool',
      summary: 'Read sensitive workspace file: .env',
    });
    expect(Object.keys(requested?.payload ?? {}).sort()).toEqual([
      'approvalId',
      'kind',
      'runId',
      'summary',
    ]);
    expect(resolved?.payload).toEqual({
      approvalId: 'apr_1',
      runId: (requested?.payload as unknown as Record<string, unknown>)['runId'],
      decision: 'approved',
    });
    expect(Object.keys(resolved?.payload ?? {}).sort()).toEqual([
      'approvalId',
      'decision',
      'runId',
    ]);
    for (const event of logger.events) {
      expect(isEngineEvent(event)).toBe(true);
      expect(JSON.stringify(event)).not.toContain('DO-NOT-EMIT');
      expect(JSON.stringify(event)).not.toContain('details');
    }
    expect(requests).toHaveLength(1);
    expect(requests[0]?.details).toEqual({
      toolName: 'fs_read',
      action: 'read',
      path: '.env',
      secret: 'DO-NOT-EMIT',
    });
    expect(contexts[0]).toMatchObject({ sessionId: SESSION_ID, callId: 'call_1' });
    expect(seen[0]?.callId).toBe('call_1');
    expect(typeof seen[0]?.requestApproval).toBe('function');
    const completed = logger.events.find((event) => event.type === 'tool.call.completed');
    expect(completed?.payload).toMatchObject({ ok: true, output: 'approval:approved' });
  });

  it('maps denied, expired and cancelled results to a denied approval.resolved decision', async () => {
    const cases: readonly ApprovalStatus[] = ['denied', 'expired', 'cancelled'];
    for (const status of cases) {
      const logger = collect();
      const { provider } = recordingProvider([toolTurn(), { text: 'Done' }]);
      const loop = createAgentLoop({
        provider,
        tools: [approvalTool([])],
        resolveApproval: () => ({ approvalId: `apr_${status}`, result: Promise.resolve(status) }),
        onEvent: logger.onEvent,
        createId: logger.createId,
        now: logger.now,
      });

      const result: AgentRunResult = await loop.run({ sessionId: SESSION_ID, text: 'Go' });

      expect(result.status).toBe('completed');
      const resolved = logger.events.find((event) => event.type === 'approval.resolved');
      expect(resolved?.payload).toEqual({
        approvalId: `apr_${status}`,
        runId: expect.stringMatching(/^run_/),
        decision: 'denied',
      });
      const completed = logger.events.find((event) => event.type === 'tool.call.completed');
      expect(completed?.payload).toMatchObject({ ok: false, output: `approval:${status}` });
    }
  });

  it('settles a waiting approval as cancelled and aborts the run when the signal aborts', async () => {
    const logger = collect();
    const controller = new AbortController();
    const { provider, requests } = recordingProvider([toolTurn(), { text: 'never used' }]);
    const loop = createAgentLoop({
      provider,
      tools: [approvalTool([])],
      resolveApproval: () => ({
        approvalId: 'apr_wait',
        result: new Promise<ApprovalStatus>(() => undefined),
      }),
      onEvent: (event) => {
        logger.onEvent(event);
        if (event.type === 'approval.requested') {
          controller.abort();
        }
      },
      createId: logger.createId,
      now: logger.now,
    });

    const result = await loop.run({
      sessionId: SESSION_ID,
      text: 'Go',
      signal: controller.signal,
    });

    expect(result.status).toBe('aborted');
    expect(logger.types()).toEqual([
      'message.received',
      'run.started',
      'turn.started',
      'turn.completed',
      'tool.call.started',
      'approval.requested',
      'approval.resolved',
      'tool.call.completed',
      'run.aborted',
    ]);
    const resolved = logger.events.find((event) => event.type === 'approval.resolved');
    expect(resolved?.payload).toMatchObject({ approvalId: 'apr_wait', decision: 'denied' });
    const completed = logger.events.find((event) => event.type === 'tool.call.completed');
    expect(completed?.payload).toMatchObject({ ok: false, output: 'approval:cancelled' });
    expect(requests).toHaveLength(1);
  });
});
