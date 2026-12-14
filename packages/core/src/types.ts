export type SessionId = string;

export type IsoTimestamp = string;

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

export type EngineEvent =
  SessionCreatedEvent | SessionClosedEvent | MessageReceivedEvent | EngineErrorEvent;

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
