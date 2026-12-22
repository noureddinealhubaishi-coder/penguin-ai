import { createHash, randomUUID } from 'node:crypto';
import type { ApprovalDecision, ApprovalKind, ApprovalStatus, ApprovalTicket } from '@penguin/core';

/** Approval lifetime in milliseconds. After it passes the request becomes `expired` (denied). */
export const APPROVAL_TTL_MS = 120_000;
/** Time a resolved approval stays readable before its record is removed, in milliseconds. */
export const APPROVAL_RETENTION_MS = 10 * 60 * 1000;

export interface ApprovalOpenInput {
  readonly sessionId: string;
  readonly runId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly kind: ApprovalKind;
  readonly action: string;
  readonly path?: string;
  readonly reason: string;
  readonly reasonCode: string;
  readonly summary: string;
  /** Fingerprint of the planned change. It never appears in the public view. */
  readonly planHash?: string;
  /** Optional details of a planned workspace change. Shown only in the token-protected view. */
  readonly baseHash?: string | null;
  readonly newHash?: string | null;
  readonly additions?: number;
  readonly deletions?: number;
  readonly diff?: string;
  readonly diffTruncated?: boolean;
  readonly newFile?: boolean;
}

/** Stored status includes `pending`; only the four terminal states can resolve a request. */
export type ApprovalRecordStatus = 'pending' | ApprovalStatus;

/**
 * Public view of an approval request. It never holds the request fingerprint or the plan hash.
 * The optional change fields are served only by the token-protected approval route and never
 * reach the event stream.
 */
export interface ApprovalView {
  readonly approvalId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly kind: ApprovalKind;
  readonly action: string;
  readonly path?: string;
  readonly reason: string;
  readonly reasonCode: string;
  readonly summary: string;
  readonly baseHash?: string | null;
  readonly newHash?: string | null;
  readonly additions?: number;
  readonly deletions?: number;
  readonly diff?: string;
  readonly diffTruncated?: boolean;
  readonly newFile?: boolean;
  readonly status: ApprovalRecordStatus;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly resolvedAt?: string;
  readonly decision?: ApprovalDecision;
}

interface ApprovalEntry {
  readonly approvalId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly kind: ApprovalKind;
  readonly action: string;
  readonly path?: string;
  readonly reason: string;
  readonly reasonCode: string;
  readonly summary: string;
  readonly baseHash?: string | null;
  readonly newHash?: string | null;
  readonly additions?: number;
  readonly deletions?: number;
  readonly diff?: string;
  readonly diffTruncated?: boolean;
  readonly newFile?: boolean;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  status: ApprovalRecordStatus;
  resolvedAt?: string;
  decision?: ApprovalDecision;
  timer?: ReturnType<typeof setTimeout>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve?: (status: ApprovalStatus) => void;
}

export type ApprovalDecisionResult =
  | { readonly ok: true; readonly approval: ApprovalView }
  | {
      readonly ok: false;
      readonly code: 'approval.not_found' | 'approval.already_resolved';
      readonly approval?: ApprovalView;
    };

export interface ApprovalBrokerOptions {
  /** Injectable clock for tests. */
  readonly now?: () => Date;
  /** Injectable id generator for tests. Defaults to `apr_<uuid>`. */
  readonly createApprovalId?: () => string;
  /** Lifetime of one request in milliseconds. Defaults to 120 seconds. */
  readonly expiryMs?: number;
  /** Time a resolved approval stays readable before removal. Defaults to 10 minutes. */
  readonly retentionMs?: number;
}

export interface ApprovalBroker {
  readonly expiryMs: number;
  readonly retentionMs: number;
  /** Opens one pending request. The id is bound to session, run, call, tool and fingerprint. */
  readonly open: (input: ApprovalOpenInput, signal?: AbortSignal) => ApprovalTicket;
  /** Returns the request only when it belongs to the given session. */
  readonly get: (sessionId: string, approvalId: string) => ApprovalView | undefined;
  /** One atomic pending -> approved/denied transition. A second decision returns a 409 code. */
  readonly decide: (
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision,
  ) => ApprovalDecisionResult;
  /** Cancels every pending request of one run, for example when the run is cancelled. */
  readonly cancelRun: (runId: string) => number;
  /** Cancels every pending request. Used on server close and in tests. */
  readonly cancelAll: () => void;
}

function toView(entry: ApprovalEntry): ApprovalView {
  return Object.freeze({
    approvalId: entry.approvalId,
    sessionId: entry.sessionId,
    runId: entry.runId,
    callId: entry.callId,
    toolName: entry.toolName,
    kind: entry.kind,
    action: entry.action,
    ...(entry.path !== undefined ? { path: entry.path } : {}),
    reason: entry.reason,
    reasonCode: entry.reasonCode,
    summary: entry.summary,
    ...(entry.baseHash !== undefined ? { baseHash: entry.baseHash } : {}),
    ...(entry.newHash !== undefined ? { newHash: entry.newHash } : {}),
    ...(entry.additions !== undefined ? { additions: entry.additions } : {}),
    ...(entry.deletions !== undefined ? { deletions: entry.deletions } : {}),
    ...(entry.diff !== undefined ? { diff: entry.diff } : {}),
    ...(entry.diffTruncated !== undefined ? { diffTruncated: entry.diffTruncated } : {}),
    ...(entry.newFile !== undefined ? { newFile: entry.newFile } : {}),
    status: entry.status,
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
    ...(entry.resolvedAt !== undefined ? { resolvedAt: entry.resolvedAt } : {}),
    ...(entry.decision !== undefined ? { decision: entry.decision } : {}),
  });
}

/**
 * Stable hash of the request identity. It links the approval to one session/run/call/request
 * and to the plan hash, which itself covers the real new content through `newTextHash`.
 */
export function approvalFingerprintOf(input: ApprovalOpenInput): string {
  const canonical = JSON.stringify({
    sessionId: input.sessionId,
    runId: input.runId,
    callId: input.callId,
    toolName: input.toolName,
    kind: input.kind,
    action: input.action,
    path: input.path ?? null,
    reasonCode: input.reasonCode,
    summary: input.summary,
    planHash: input.planHash ?? null,
    baseHash: input.baseHash ?? null,
    newHash: input.newHash ?? null,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Creates the in-memory approval broker. State lives only for the life of the process; no
 * approval row is written to SQLite. Every state change is one synchronous check-and-set, so a
 * request can leave `pending` exactly once.
 */
export function createApprovalBroker(options: ApprovalBrokerOptions = {}): ApprovalBroker {
  const now = options.now ?? (() => new Date());
  const createApprovalId = options.createApprovalId ?? (() => `apr_${randomUUID()}`);
  const expiryMs = options.expiryMs ?? APPROVAL_TTL_MS;
  if (!Number.isFinite(expiryMs) || expiryMs <= 0) {
    throw new Error('Approval expiry must be a positive number of milliseconds');
  }
  const retentionMs = options.retentionMs ?? APPROVAL_RETENTION_MS;
  if (!Number.isFinite(retentionMs) || retentionMs <= 0) {
    throw new Error('Approval retention must be a positive number of milliseconds');
  }
  const entries = new Map<string, ApprovalEntry>();

  function finish(
    entry: ApprovalEntry,
    status: ApprovalStatus,
    decision?: ApprovalDecision,
  ): boolean {
    if (entry.status !== 'pending') {
      return false;
    }
    entry.status = status;
    entry.resolvedAt = now().toISOString();
    if (decision !== undefined) {
      entry.decision = decision;
    }
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
    entry.signal = undefined;
    entry.onAbort = undefined;
    const resolve = entry.resolve;
    entry.resolve = undefined;
    resolve?.(status);
    // Only a resolved request gets a cleanup timer. Pending requests are never removed here.
    const cleanupTimer = setTimeout(() => {
      if (entries.get(entry.approvalId) === entry) {
        entries.delete(entry.approvalId);
      }
    }, retentionMs);
    (cleanupTimer as { unref?: () => void }).unref?.();
    entry.cleanupTimer = cleanupTimer;
    return true;
  }

  function open(input: ApprovalOpenInput, signal?: AbortSignal): ApprovalTicket {
    const approvalId = createApprovalId();
    const createdAt = now();
    const expiresAt = new Date(createdAt.getTime() + expiryMs).toISOString();
    let resolve: ((status: ApprovalStatus) => void) | undefined;
    const result = new Promise<ApprovalStatus>((done) => {
      resolve = done;
    });
    const entry: ApprovalEntry = {
      approvalId,
      sessionId: input.sessionId,
      runId: input.runId,
      callId: input.callId,
      toolName: input.toolName,
      kind: input.kind,
      action: input.action,
      ...(input.path !== undefined ? { path: input.path } : {}),
      reason: input.reason,
      reasonCode: input.reasonCode,
      summary: input.summary,
      ...(input.baseHash !== undefined ? { baseHash: input.baseHash } : {}),
      ...(input.newHash !== undefined ? { newHash: input.newHash } : {}),
      ...(input.additions !== undefined ? { additions: input.additions } : {}),
      ...(input.deletions !== undefined ? { deletions: input.deletions } : {}),
      ...(input.diff !== undefined ? { diff: input.diff } : {}),
      ...(input.diffTruncated !== undefined ? { diffTruncated: input.diffTruncated } : {}),
      ...(input.newFile !== undefined ? { newFile: input.newFile } : {}),
      fingerprint: approvalFingerprintOf(input),
      createdAt: createdAt.toISOString(),
      expiresAt,
      status: 'pending',
      resolve,
    };
    entries.set(approvalId, entry);

    const timer = setTimeout(() => {
      finish(entry, 'expired');
    }, expiryMs);
    (timer as { unref?: () => void }).unref?.();
    entry.timer = timer;

    if (signal) {
      entry.signal = signal;
      entry.onAbort = () => {
        finish(entry, 'cancelled');
      };
      if (signal.aborted) {
        finish(entry, 'cancelled');
      } else {
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
    }

    return { approvalId, result };
  }

  function get(sessionId: string, approvalId: string): ApprovalView | undefined {
    const entry = entries.get(approvalId);
    if (!entry || entry.sessionId !== sessionId) {
      return undefined;
    }
    return toView(entry);
  }

  function decide(
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision,
  ): ApprovalDecisionResult {
    const entry = entries.get(approvalId);
    if (!entry || entry.sessionId !== sessionId) {
      return { ok: false, code: 'approval.not_found' };
    }
    if (entry.status !== 'pending') {
      return { ok: false, code: 'approval.already_resolved', approval: toView(entry) };
    }
    const changed = finish(entry, decision, decision);
    if (!changed) {
      return { ok: false, code: 'approval.already_resolved', approval: toView(entry) };
    }
    return { ok: true, approval: toView(entry) };
  }

  function cancelRun(runId: string): number {
    let cancelled = 0;
    for (const entry of entries.values()) {
      if (entry.runId === runId && finish(entry, 'cancelled')) {
        cancelled += 1;
      }
    }
    return cancelled;
  }

  function cancelAll(): void {
    for (const entry of entries.values()) {
      finish(entry, 'cancelled');
    }
  }

  return { expiryMs, retentionMs, open, get, decide, cancelRun, cancelAll };
}
