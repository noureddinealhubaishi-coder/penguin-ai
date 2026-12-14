import type { IsoTimestamp, Session, SessionId } from './types.js';

export type StoredMessageRole = 'user' | 'assistant' | 'tool';

/** A message as it is stored and read back. It is the durable form of a session message. */
export interface ChatMessage {
  readonly id: string;
  readonly sessionId: SessionId;
  readonly role: StoredMessageRole;
  readonly text: string;
  readonly createdAt: IsoTimestamp;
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
