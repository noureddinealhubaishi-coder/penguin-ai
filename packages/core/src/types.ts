export type SessionId = string;

export type IsoTimestamp = string;

export type WorkspaceId = string;

/** A local project folder the user registered by hand. The path is stored canonical. */
export interface Workspace {
  readonly id: WorkspaceId;
  readonly name: string;
  readonly rootPath: string;
  readonly createdAt: IsoTimestamp;
}

/** Links one session to one registered workspace. A session has at most one workspace. */
export interface SessionWorkspaceBinding {
  readonly sessionId: SessionId;
  readonly workspaceId: WorkspaceId;
  readonly boundAt: IsoTimestamp;
}

export interface Session {
  readonly id: SessionId;
  readonly title: string;
  readonly createdAt: IsoTimestamp;
}

export interface SessionCreatedPayload {
  readonly session: Session;
}

export interface SessionClosedPayload {
  readonly reason: 'user' | 'engine' | 'error';
}

export interface MessageReceivedPayload {
  readonly messageId: string;
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

export interface EngineErrorPayload {
  readonly code: string;
  readonly message: string;
}

/**
 * A run is one call to the agent loop. It starts after the user message arrives and ends when the
 * assistant answers, the user aborts it, it fails or it reaches the turn limit.
 */
export interface RunStartedPayload {
  readonly runId: string;
  readonly userMessageId: string;
}

export interface RunCompletedPayload {
  readonly runId: string;
  readonly turns: number;
}

export interface RunAbortedPayload {
  readonly runId: string;
  readonly reason: 'user';
}

export interface RunFailedPayload {
  readonly runId: string;
  readonly code: string;
  readonly message: string;
}

/** A turn is one provider call inside a run, plus the tool calls it requests. */
export interface TurnStartedPayload {
  readonly runId: string;
  readonly turnId: string;
  readonly index: number;
}

export type TurnStopReason = 'text' | 'tool-calls' | 'aborted' | 'error';

export interface TurnCompletedPayload {
  readonly runId: string;
  readonly turnId: string;
  readonly index: number;
  readonly stopReason: TurnStopReason;
}

export interface ToolCallStartedPayload {
  readonly runId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly toolName: string;
}

export interface ToolCallCompletedPayload {
  readonly runId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly ok: boolean;
  readonly output: string;
}

/** What an approval request covers. S5.2 and later add the actual tool and command runs. */
export type ApprovalKind = 'tool' | 'command';

export interface ApprovalRequestedPayload {
  readonly approvalId: string;
  readonly runId: string;
  readonly kind: ApprovalKind;
  readonly summary: string;
}

export type ApprovalDecision = 'approved' | 'denied';

export interface ApprovalResolvedPayload {
  readonly approvalId: string;
  readonly runId: string;
  readonly decision: ApprovalDecision;
}

interface EngineEventBase<TType extends string, TPayload> {
  readonly id: string;
  readonly sessionId: SessionId;
  readonly timestamp: IsoTimestamp;
  readonly type: TType;
  readonly payload: TPayload;
}

export type SessionCreatedEvent = EngineEventBase<'session.created', SessionCreatedPayload>;
export type SessionClosedEvent = EngineEventBase<'session.closed', SessionClosedPayload>;
export type MessageReceivedEvent = EngineEventBase<'message.received', MessageReceivedPayload>;
export type EngineErrorEvent = EngineEventBase<'engine.error', EngineErrorPayload>;
export type RunStartedEvent = EngineEventBase<'run.started', RunStartedPayload>;
export type RunCompletedEvent = EngineEventBase<'run.completed', RunCompletedPayload>;
export type RunAbortedEvent = EngineEventBase<'run.aborted', RunAbortedPayload>;
export type RunFailedEvent = EngineEventBase<'run.failed', RunFailedPayload>;
export type TurnStartedEvent = EngineEventBase<'turn.started', TurnStartedPayload>;
export type TurnCompletedEvent = EngineEventBase<'turn.completed', TurnCompletedPayload>;
export type ToolCallStartedEvent = EngineEventBase<'tool.call.started', ToolCallStartedPayload>;
export type ToolCallCompletedEvent = EngineEventBase<
  'tool.call.completed',
  ToolCallCompletedPayload
>;
export type ApprovalRequestedEvent = EngineEventBase<
  'approval.requested',
  ApprovalRequestedPayload
>;
export type ApprovalResolvedEvent = EngineEventBase<'approval.resolved', ApprovalResolvedPayload>;

export type EngineEvent =
  | SessionCreatedEvent
  | SessionClosedEvent
  | MessageReceivedEvent
  | EngineErrorEvent
  | RunStartedEvent
  | RunCompletedEvent
  | RunAbortedEvent
  | RunFailedEvent
  | TurnStartedEvent
  | TurnCompletedEvent
  | ToolCallStartedEvent
  | ToolCallCompletedEvent
  | ApprovalRequestedEvent
  | ApprovalResolvedEvent;

export type EngineEventType = EngineEvent['type'];

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface ToolRegistry {
  readonly register: (tool: ToolDefinition) => void;
  readonly list: () => readonly ToolDefinition[];
  readonly get: (name: string) => ToolDefinition | undefined;
}
