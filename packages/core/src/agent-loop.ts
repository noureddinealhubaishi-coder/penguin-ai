import type { Provider, ProviderMessage, ProviderResponse, ProviderToolCall } from './provider.js';
import type {
  ApprovalResolver,
  ApprovalStatus,
  RequestApproval,
  Tool,
  ToolContext,
  ToolResult,
} from './tools.js';
import type {
  EngineEvent,
  EngineEventType,
  IsoTimestamp,
  SessionId,
  ToolDefinition,
} from './types.js';

const DEFAULT_MAX_TURNS = 8;

export interface AgentError {
  readonly code: string;
  readonly message: string;
}

export interface AgentRunMessage {
  readonly id: string;
  readonly sessionId: SessionId;
  readonly role: 'assistant';
  readonly text: string;
  readonly createdAt: IsoTimestamp;
}

export type AgentRunResult =
  | {
      readonly status: 'completed';
      readonly runId: string;
      readonly turns: number;
      readonly message: AgentRunMessage;
    }
  | { readonly status: 'aborted'; readonly runId: string; readonly turns: number }
  | {
      readonly status: 'failed';
      readonly runId: string;
      readonly turns: number;
      readonly error: AgentError;
    };

export interface AgentTranscriptMessage {
  readonly id: string;
  readonly sessionId: SessionId;
  readonly role: 'assistant' | 'tool';
  readonly text: string;
  readonly createdAt: IsoTimestamp;
  readonly toolCalls?: readonly ProviderToolCall[];
  readonly toolCallId?: string;
  readonly toolName?: string;
}

export interface AgentRunInput {
  readonly sessionId: SessionId;
  readonly text: string;
  /** Messages that already exist in the session, oldest first. */
  readonly history?: readonly ProviderMessage[];
  readonly signal?: AbortSignal;
}

export interface AgentLoopOptions {
  readonly provider: Provider;
  readonly tools?: readonly Tool[];
  /** Maximum provider calls in one run. Defaults to 8. */
  readonly maxTurns?: number;
  readonly onEvent?: (event: EngineEvent) => void;
  /**
   * Receives the intermediate messages of a run that must be stored: the assistant message that
   * carries tool calls and every tool result message. The final assistant answer reaches the
   * caller through `AgentRunResult.message` and the `message.received` event, so it is not sent
   * here.
   */
  readonly onTranscript?: (message: AgentTranscriptMessage) => void;
  /**
   * Host approval hook. When set, every tool context gets `requestApproval`, which emits
   * `approval.requested` with the stable contract, waits for the result and then emits
   * `approval.resolved`. When omitted, tools get no `requestApproval` and keep their old block.
   */
  readonly resolveApproval?: ApprovalResolver;
  readonly now?: () => Date;
  readonly createId?: () => string;
}

export interface AgentLoop {
  readonly run: (input: AgentRunInput) => Promise<AgentRunResult>;
}

function randomSuffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError';
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  if (typeof error === 'string' && error.length > 0) {
    return error;
  }
  return 'Unknown error';
}

/**
 * Waits for the approval result, but settles as `cancelled` as soon as the run signal aborts.
 * The loop must not hang when a host resolver does not watch the signal itself.
 */
function waitForApproval(
  result: Promise<ApprovalStatus>,
  signal: AbortSignal | undefined,
): Promise<ApprovalStatus> {
  if (!signal) {
    return result;
  }
  if (signal.aborted) {
    return Promise.resolve('cancelled');
  }
  return new Promise<ApprovalStatus>((resolve) => {
    let settled = false;
    const onAbort = (): void => {
      if (!settled) {
        settled = true;
        resolve('cancelled');
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    result.then(
      (status) => {
        signal.removeEventListener('abort', onAbort);
        if (!settled) {
          settled = true;
          resolve(status);
        }
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        if (!settled) {
          settled = true;
          resolve('denied');
        }
      },
    );
  });
}

function toDefinition(tool: Tool): ToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
}

/**
 * Creates the agent loop. It receives a user message for a session, emits the engine events,
 * calls the provider and the tools it asks for, and stops on text, abort, failure or the turn
 * limit. It performs no network call itself: the provider and the tools are injected.
 */
export function createAgentLoop(options: AgentLoopOptions): AgentLoop {
  const provider = options.provider;
  const tools: readonly Tool[] = options.tools ?? [];
  const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
  if (!Number.isInteger(maxTurns) || maxTurns < 1) {
    throw new Error('Agent loop maxTurns must be a positive integer');
  }
  const now = options.now ?? (() => new Date());
  const createId = options.createId ?? randomSuffix;
  const onEvent = options.onEvent ?? (() => undefined);
  const onTranscript = options.onTranscript ?? (() => undefined);
  const resolveApproval = options.resolveApproval;
  const toolDefinitions = tools.map(toDefinition);

  function emit(sessionId: SessionId, type: EngineEventType, payload: unknown): void {
    const event = {
      id: `evt_${createId()}`,
      sessionId,
      timestamp: now().toISOString(),
      type,
      payload,
    } as EngineEvent;
    onEvent(event);
  }

  async function run(input: AgentRunInput): Promise<AgentRunResult> {
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (text.length === 0) {
      throw new Error('Agent input text must not be empty');
    }
    if (typeof input.sessionId !== 'string' || input.sessionId.trim().length === 0) {
      throw new Error('Agent input sessionId must not be empty');
    }

    const sessionId = input.sessionId;
    const runId = `run_${createId()}`;
    const userMessageId = `msg_${createId()}`;
    const messages: ProviderMessage[] = [...(input.history ?? []), { role: 'user', content: text }];
    let turns = 0;

    emit(sessionId, 'message.received', { messageId: userMessageId, role: 'user', text });
    emit(sessionId, 'run.started', { runId, userMessageId });

    function finishAborted(): AgentRunResult {
      emit(sessionId, 'run.aborted', { runId, reason: 'user' });
      return { status: 'aborted', runId, turns };
    }

    if (isAborted(input.signal)) {
      return finishAborted();
    }

    for (let index = 0; index < maxTurns; index += 1) {
      const turnId = `turn_${createId()}`;
      emit(sessionId, 'turn.started', { runId, turnId, index });

      let response: ProviderResponse;
      try {
        response = await provider.complete({
          sessionId,
          messages: [...messages],
          tools: toolDefinitions,
          ...(input.signal ? { signal: input.signal } : {}),
        });
      } catch (error) {
        turns += 1;
        const aborted = isAbortError(error) || isAborted(input.signal);
        emit(sessionId, 'turn.completed', {
          runId,
          turnId,
          index,
          stopReason: aborted ? 'aborted' : 'error',
        });
        if (aborted) {
          return finishAborted();
        }
        const message = errorMessage(error);
        emit(sessionId, 'run.failed', { runId, code: 'provider.error', message });
        return { status: 'failed', runId, turns, error: { code: 'provider.error', message } };
      }

      turns += 1;
      const toolCalls = response.toolCalls ?? [];

      if (toolCalls.length === 0) {
        const messageId = `msg_${createId()}`;
        const createdAt = now().toISOString();
        emit(sessionId, 'message.received', {
          messageId,
          role: 'assistant',
          text: response.text,
        });
        emit(sessionId, 'turn.completed', { runId, turnId, index, stopReason: 'text' });
        emit(sessionId, 'run.completed', { runId, turns });
        return {
          status: 'completed',
          runId,
          turns,
          message: { id: messageId, sessionId, role: 'assistant', text: response.text, createdAt },
        };
      }

      emit(sessionId, 'turn.completed', { runId, turnId, index, stopReason: 'tool-calls' });

      messages.push({
        role: 'assistant',
        content: response.text,
        toolCalls,
      });
      onTranscript({
        id: `msg_${createId()}`,
        sessionId,
        role: 'assistant',
        text: response.text,
        createdAt: now().toISOString(),
        toolCalls,
      });

      for (const call of toolCalls) {
        emit(sessionId, 'tool.call.started', {
          runId,
          turnId,
          callId: call.id,
          toolName: call.name,
        });
        const tool = tools.find((candidate) => candidate.name === call.name);
        let result: ToolResult;
        if (!tool) {
          result = { ok: false, content: `Unknown tool: ${call.name}` };
        } else {
          const requestApproval: RequestApproval | undefined = resolveApproval
            ? async (request) => {
                if (isAborted(input.signal)) {
                  return 'cancelled';
                }
                const ticket = resolveApproval(request, {
                  sessionId,
                  runId,
                  callId: call.id,
                  ...(input.signal ? { signal: input.signal } : {}),
                });
                emit(sessionId, 'approval.requested', {
                  approvalId: ticket.approvalId,
                  runId,
                  kind: request.kind,
                  summary: request.summary,
                });
                const status = await waitForApproval(ticket.result, input.signal);
                emit(sessionId, 'approval.resolved', {
                  approvalId: ticket.approvalId,
                  runId,
                  decision: status === 'approved' ? 'approved' : 'denied',
                });
                return status;
              }
            : undefined;
          const context: ToolContext = {
            sessionId,
            runId,
            turnId,
            callId: call.id,
            ...(input.signal ? { signal: input.signal } : {}),
            ...(requestApproval ? { requestApproval } : {}),
          };
          try {
            result = await tool.run(call.input, context);
          } catch (error) {
            result = { ok: false, content: errorMessage(error) };
          }
        }
        emit(sessionId, 'tool.call.completed', {
          runId,
          turnId,
          callId: call.id,
          toolName: call.name,
          ok: result.ok,
          output: result.content,
        });
        messages.push({
          role: 'tool',
          content: result.content,
          toolCallId: call.id,
          toolName: call.name,
        });
        onTranscript({
          id: `msg_${createId()}`,
          sessionId,
          role: 'tool',
          text: result.content,
          createdAt: now().toISOString(),
          toolCallId: call.id,
          toolName: call.name,
        });
      }

      if (isAborted(input.signal)) {
        return finishAborted();
      }
    }

    const error: AgentError = {
      code: 'run.turn-limit',
      message: `Run stopped after ${maxTurns} turns`,
    };
    emit(sessionId, 'run.failed', { runId, code: error.code, message: error.message });
    return { status: 'failed', runId, turns, error };
  }

  return { run };
}
