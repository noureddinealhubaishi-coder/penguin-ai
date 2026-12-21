import type { ProviderToolCall } from './provider.js';
import type { IsoTimestamp, Session, SessionId } from './types.js';

export type StoredMessageRole = 'user' | 'assistant' | 'tool';

/** A message as it is stored and read back. It is the durable form of a session message. */
export interface ChatMessage {
  readonly id: string;
  readonly sessionId: SessionId;
  readonly role: StoredMessageRole;
  readonly text: string;
  readonly createdAt: IsoTimestamp;
  /**
   * Tool calls the assistant asked for in this message. Absent on plain messages and on rows
   * written before S5.2, so old sessions keep their shape.
   */
  readonly toolCalls?: readonly ProviderToolCall[];
  /** The tool call this message answers. Set on role `tool` rows only. */
  readonly toolCallId?: string;
  /** The tool name this message answers. Set on role `tool` rows only. */
  readonly toolName?: string;
}

/**
 * The persistence port of the engine. The engine layer declares it; the host layer implements it
 * with a local SQLite file. It is an interface only, so `packages/core` stays free of Node code.
 */
export interface SessionStore {
  readonly createSession: (session: Session) => Session;
  readonly listSessions: () => readonly Session[];
  readonly getSession: (id: SessionId) => Session | undefined;
  readonly appendMessage: (message: ChatMessage) => ChatMessage;
  readonly listMessages: (sessionId: SessionId) => readonly ChatMessage[];
  readonly getSetting: (key: string) => string | undefined;
  readonly setSetting: (key: string, value: string) => void;
}
