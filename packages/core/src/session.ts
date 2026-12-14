import type { Session } from './types.js';

export interface CreateSessionOptions {
  readonly id: string;
  readonly title: string;
  readonly now?: Date;
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString() === value;
}

/** Creates an immutable session record. Throws on an empty id, empty title or invalid date. */
export function createSession(options: CreateSessionOptions): Session {
  const id = options.id.trim();
  const title = options.title.trim();
  if (id.length === 0) {
    throw new Error('Session id must not be empty');
  }
  if (title.length === 0) {
    throw new Error('Session title must not be empty');
  }
  const now = options.now ?? new Date();
  if (Number.isNaN(now.getTime())) {
    throw new Error('Session creation date is invalid');
  }
  return Object.freeze({ id, title, createdAt: now.toISOString() });
}

/** Serialises a session to a JSON string that `parseSession` accepts. */
export function serializeSession(session: Session): string {
  return JSON.stringify({
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
  });
}

/** Parses and validates a session JSON string. Throws a descriptive error for invalid input. */
export function parseSession(json: string): Session {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error('Session JSON is invalid');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Session JSON must be an object');
  }
  const record = value as Record<string, unknown>;
  const id = record['id'];
  const title = record['title'];
  const createdAt = record['createdAt'];
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new Error('Session id must not be empty');
  }
  if (typeof title !== 'string' || title.trim().length === 0) {
    throw new Error('Session title must not be empty');
  }
  if (!isIsoTimestamp(createdAt)) {
    throw new Error('Session creation date is invalid');
  }
  return Object.freeze({ id: id.trim(), title: title.trim(), createdAt });
}
