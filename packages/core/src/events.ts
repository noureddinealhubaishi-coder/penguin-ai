import type { EngineEvent, EngineEventType } from './types.js';

export const ENGINE_EVENT_TYPES = [
  'session.created',
  'session.closed',
  'message.received',
  'engine.error',
  'run.started',
  'run.completed',
  'run.aborted',
  'run.failed',
  'turn.started',
  'turn.completed',
  'tool.call.started',
  'tool.call.completed',
  'approval.requested',
  'approval.resolved',
] as const satisfies readonly EngineEventType[];

const eventTypeSet: ReadonlySet<string> = new Set(ENGINE_EVENT_TYPES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString() === value;
}

/**
 * Checks the shape shared by every engine event. Payload fields are checked by the
 * consumer that handles the event type. This guard never throws for unknown input.
 */
export function isEngineEvent(value: unknown): value is EngineEvent {
  if (!isRecord(value)) {
    return false;
  }
  if (!isNonEmptyString(value['id']) || !isNonEmptyString(value['sessionId'])) {
    return false;
  }
  if (!isIsoTimestamp(value['timestamp'])) {
    return false;
  }
  if (typeof value['type'] !== 'string' || !eventTypeSet.has(value['type'])) {
    return false;
  }
  return isRecord(value['payload']);
}
