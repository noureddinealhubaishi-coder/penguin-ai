import {
  createAgentLoop,
  type AgentRunMessage,
  type ApprovalResolver,
  type EngineEvent,
  type Provider,
  type ProviderMessage,
  type SessionId,
  type SessionStore,
  type Tool,
} from '@penguin/core';
import { ProviderError, type ProviderTransport } from '@penguin/providers';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ProviderService } from './providers/provider-service.js';
import { SecretStoreError } from './secrets/os-keychain.js';
import { corsHeaders, isAllowedOrigin } from './auth.js';
import type { ApprovalBroker } from './approvals/approval-broker.js';
import { createChangeService, isChangeStore, type ChangeService } from './changes/index.js';
import { createWorkspaceReadTools, createWorkspaceWriteTools } from './tools/index.js';
import type { WorkspaceService } from './workspaces/workspace-service.js';

export interface RunRoutesOptions {
  readonly store: SessionStore;
  readonly providerService: ProviderService;
  /** When set, a session linked to a workspace gets the read-only workspace tools. */
  readonly workspaceService?: WorkspaceService;
  /** Injectable HTTP layer for provider tests. Production uses the adapter default. */
  readonly providerTransport?: ProviderTransport;
  /** In-memory approval broker. Without it no tool gets an approval coordinator. */
  readonly approvalBroker?: ApprovalBroker;
  /**
   * Change recording service. When omitted, a store that carries the change store methods gets
   * a default service; without a broker or a change service a bound session stays read-only.
   */
  readonly changeService?: ChangeService;
}

interface ErrorBody {
  readonly code: string;
  readonly message: string;
}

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

function readTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toHistory(messages: ReturnType<SessionStore['listMessages']>): ProviderMessage[] {
  const history: ProviderMessage[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      history.push({ role: 'user', content: message.text });
      continue;
    }
    if (message.role === 'assistant') {
      const toolCalls = message.toolCalls;
      if (toolCalls && toolCalls.length > 0) {
        history.push({ role: 'assistant', content: message.text, toolCalls });
      } else {
        history.push({ role: 'assistant', content: message.text });
      }
      continue;
    }
    if (message.role === 'tool' && message.toolCallId && message.toolCallId.length > 0) {
      history.push({
        role: 'tool',
        content: message.text,
        toolCallId: message.toolCallId,
        ...(message.toolName ? { toolName: message.toolName } : {}),
      });
    }
  }
  return history;
}

/** Maps an error to a safe code and message. Raw errors, stacks and secrets are never sent. */
function safeError(error: unknown): ErrorBody {
  if (error instanceof SecretStoreError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof ProviderError) {
    return { code: `provider.${error.code}`, message: error.message };
  }
  return { code: 'run.failed', message: 'The run could not start' };
}

/**
 * Registers the conversation run bridge. Every run is one agent loop call; the engine events
 * are sent over SSE and the user and assistant messages are persisted through the local store.
 */
export function registerRunRoutes(app: FastifyInstance, options: RunRoutesOptions): void {
  const store = options.store;
  const providerService = options.providerService;
  const approvalBroker = options.approvalBroker;
  const changeService =
    options.changeService ?? (isChangeStore(store) ? createChangeService({ store }) : undefined);
  const activeRuns = new Map<SessionId, AbortController>();
  const resolveApproval: ApprovalResolver | undefined = approvalBroker
    ? (request, approvalContext) => {
        const details = request.details ?? {};
        const detail = (key: string): string | undefined => {
          const value = details[key];
          return typeof value === 'string' && value.length > 0 ? value : undefined;
        };
        const nullableDetail = (key: string): string | null | undefined => {
          const value = details[key];
          if (value === null) {
            return null;
          }
          return typeof value === 'string' && value.length > 0 ? value : undefined;
        };
        const numberDetail = (key: string): number | undefined => {
          const value = details[key];
          return typeof value === 'number' && Number.isInteger(value) && value >= 0
            ? value
            : undefined;
        };
        const booleanDetail = (key: string): boolean | undefined => {
          const value = details[key];
          return typeof value === 'boolean' ? value : undefined;
        };
        const path = detail('path');
        const planHash = detail('planHash');
        const baseHash = nullableDetail('baseHash');
        const newHash = nullableDetail('newHash');
        const additions = numberDetail('additions');
        const deletions = numberDetail('deletions');
        const diff = detail('diff');
        const diffTruncated = booleanDetail('diffTruncated');
        const newFile = booleanDetail('newFile');
        return approvalBroker.open(
          {
            sessionId: approvalContext.sessionId,
            runId: approvalContext.runId,
            callId: approvalContext.callId,
            toolName: detail('toolName') ?? 'tool',
            kind: request.kind,
            action: detail('action') ?? 'tool',
            ...(path !== undefined ? { path } : {}),
            reason: detail('reason') ?? 'Approval requested',
            reasonCode: detail('reasonCode') ?? 'tool_action',
            summary: request.summary,
            ...(planHash !== undefined ? { planHash } : {}),
            ...(baseHash !== undefined ? { baseHash } : {}),
            ...(newHash !== undefined ? { newHash } : {}),
            ...(additions !== undefined ? { additions } : {}),
            ...(deletions !== undefined ? { deletions } : {}),
            ...(diff !== undefined ? { diff } : {}),
            ...(diffTruncated !== undefined ? { diffTruncated } : {}),
            ...(newFile !== undefined ? { newFile } : {}),
          },
          approvalContext.signal,
        );
      }
    : undefined;

  app.post<{ Params: { id: string }; Body: { text?: unknown } | undefined }>(
    '/sessions/:id/runs',
    async (request, reply) => {
      const session = store.getSession(request.params.id);
      if (!session) {
        return fail(reply, 404, 'session.not_found', `Session not found: ${request.params.id}`);
      }
      const text = readTrimmed(request.body?.text);
      if (!text) {
        return fail(reply, 400, 'message.text_required', 'Message text must not be empty');
      }
      const sessionId = session.id;
      if (activeRuns.has(sessionId)) {
        return fail(reply, 409, 'run.in_progress', 'A run is already active for this session');
      }

      const controller = new AbortController();
      activeRuns.set(sessionId, controller);

      const origin = request.headers.origin;
      const sseHeaders: Record<string, string> = {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        ...(typeof origin === 'string' && isAllowedOrigin(origin) ? corsHeaders(origin) : {}),
      };

      reply.hijack();
      reply.raw.writeHead(200, sseHeaders);

      let finished = false;
      let persistenceError = false;
      let streamErrorSent = false;
      const storedMessageIds = new Set<string>();

      function finish(): void {
        if (finished) {
          return;
        }
        finished = true;
        request.raw.off('aborted', onDisconnect);
        reply.raw.off('close', onDisconnect);
        if (!reply.raw.writableEnded && !reply.raw.destroyed) {
          reply.raw.end();
        }
        if (activeRuns.get(sessionId) === controller) {
          activeRuns.delete(sessionId);
        }
      }

      function onDisconnect(): void {
        if (!finished) {
          controller.abort();
        }
      }

      request.raw.on('aborted', onDisconnect);
      reply.raw.on('close', onDisconnect);

      function send(event: string, data: unknown): void {
        if (finished || reply.raw.writableEnded || reply.raw.destroyed) {
          return;
        }
        reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }

      function sendError(error: ErrorBody): void {
        streamErrorSent = true;
        send('error', { error });
      }

      function persistMessage(message: AgentRunMessage): void {
        if (storedMessageIds.has(message.id)) {
          return;
        }
        storedMessageIds.add(message.id);
        try {
          store.appendMessage({
            id: message.id,
            sessionId,
            role: 'assistant',
            text: message.text,
            createdAt: message.createdAt,
          });
        } catch {
          persistenceError = true;
          controller.abort();
        }
      }

      function persistUserMessage(event: EngineEvent): void {
        if (event.type !== 'message.received' || event.payload.role !== 'user') {
          return;
        }
        if (storedMessageIds.has(event.payload.messageId)) {
          return;
        }
        storedMessageIds.add(event.payload.messageId);
        try {
          store.appendMessage({
            id: event.payload.messageId,
            sessionId: event.sessionId,
            role: 'user',
            text: event.payload.text,
            createdAt: event.timestamp,
          });
        } catch {
          persistenceError = true;
          controller.abort();
        }
      }

      const history = toHistory(store.listMessages(sessionId));

      let tools: readonly Tool[] = [];
      if (options.workspaceService) {
        try {
          const { workspace } = options.workspaceService.getSessionWorkspace(sessionId);
          if (workspace) {
            const readTools = createWorkspaceReadTools({ root: workspace.rootPath });
            const writeTools =
              approvalBroker && changeService
                ? createWorkspaceWriteTools({
                    root: workspace.rootPath,
                    workspaceId: workspace.id,
                    changes: changeService,
                  })
                : [];
            tools = [...readTools, ...writeTools];
          }
        } catch {
          tools = [];
        }
      }

      let provider: Provider;
      try {
        provider = await providerService.createActiveProvider(
          options.providerTransport ? { transport: options.providerTransport } : undefined,
        );
      } catch (error) {
        sendError(safeError(error));
        finish();
        return;
      }

      const loop = createAgentLoop({
        provider,
        tools,
        ...(resolveApproval ? { resolveApproval } : {}),
        onTranscript: (message) => {
          if (persistenceError || storedMessageIds.has(message.id)) {
            return;
          }
          storedMessageIds.add(message.id);
          try {
            store.appendMessage({
              id: message.id,
              sessionId: message.sessionId,
              role: message.role,
              text: message.text,
              createdAt: message.createdAt,
              ...(message.toolCalls ? { toolCalls: message.toolCalls } : {}),
              ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
              ...(message.toolName ? { toolName: message.toolName } : {}),
            });
          } catch {
            persistenceError = true;
            controller.abort();
          }
        },
        onEvent: (event) => {
          if (event.type === 'message.received') {
            if (event.payload.role === 'user') {
              persistUserMessage(event);
            } else if (!persistenceError) {
              persistMessage({
                id: event.payload.messageId,
                sessionId: event.sessionId,
                role: 'assistant',
                text: event.payload.text,
                createdAt: event.timestamp,
              });
            }
          }
          send(event.type, event);
        },
      });

      try {
        const result = await loop.run({
          sessionId,
          text,
          history,
          signal: controller.signal,
        });

        if (persistenceError) {
          sendError({ code: 'store.failed', message: 'The message could not be saved' });
        } else if (result.status === 'failed') {
          sendError({ code: result.error.code, message: result.error.message });
        }
      } catch {
        if (!streamErrorSent) {
          sendError({ code: 'run.failed', message: 'The run failed' });
        }
      } finally {
        finish();
      }
    },
  );

  app.post<{ Params: { id: string } }>('/sessions/:id/runs/cancel', async (request, reply) => {
    const session = store.getSession(request.params.id);
    if (!session) {
      return fail(reply, 404, 'session.not_found', `Session not found: ${request.params.id}`);
    }
    const controller = activeRuns.get(session.id);
    if (!controller) {
      return fail(reply, 409, 'run.not_running', 'No active run for this session');
    }
    controller.abort();
    return reply.header('cache-control', 'no-store').code(200).send({ cancelled: true });
  });
}
