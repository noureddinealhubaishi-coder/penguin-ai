import { describe, expect, it } from 'vitest';
import {
  APPROVAL_TTL_MS,
  createApprovalBroker,
  type ApprovalOpenInput,
} from '../../apps/server/src/approvals/approval-broker';

const FIXED_NOW = new Date('2026-12-21T00:00:00.000Z');

function input(overrides: Partial<ApprovalOpenInput> = {}): ApprovalOpenInput {
  return {
    sessionId: 'ses_1',
    runId: 'run_1',
    callId: 'call_1',
    toolName: 'fs_read',
    kind: 'tool',
    action: 'read',
    path: '.env',
    reason: 'The file may contain secrets or credentials',
    reasonCode: 'sensitive_file',
    summary: 'Read sensitive workspace file: .env',
    ...overrides,
  };
}

describe('approval broker', () => {
  it('opens a pending request with a fresh apr_<uuid> id and the 120 second default expiry', async () => {
    const broker = createApprovalBroker({ now: () => FIXED_NOW });
    expect(broker.expiryMs).toBe(APPROVAL_TTL_MS);
    expect(APPROVAL_TTL_MS).toBe(120_000);

    const ticket = broker.open(input());
    expect(ticket.approvalId).toMatch(/^apr_[0-9a-f-]{36}$/);

    const view = broker.get('ses_1', ticket.approvalId);
    expect(view).toEqual({
      approvalId: ticket.approvalId,
      sessionId: 'ses_1',
      runId: 'run_1',
      callId: 'call_1',
      toolName: 'fs_read',
      kind: 'tool',
      action: 'read',
      path: '.env',
      reason: 'The file may contain secrets or credentials',
      reasonCode: 'sensitive_file',
      summary: 'Read sensitive workspace file: .env',
      status: 'pending',
      createdAt: FIXED_NOW.toISOString(),
      expiresAt: new Date(FIXED_NOW.getTime() + APPROVAL_TTL_MS).toISOString(),
    });
    expect(Object.keys(view ?? {})).not.toContain('fingerprint');
    expect(broker.get('ses_other', ticket.approvalId)).toBeUndefined();
    broker.cancelAll();
    await expect(ticket.result).resolves.toBe('cancelled');
  });

  it('binds the request to the session, run, call, tool and request fingerprint', () => {
    const ids = ['apr_one', 'apr_two', 'apr_three'];
    const broker = createApprovalBroker({ createApprovalId: () => ids.shift() ?? 'apr_x' });
    const first = broker.open(input());
    const second = broker.open(input({ callId: 'call_2', path: 'credentials.json' }));
    expect(first.approvalId).toBe('apr_one');
    expect(second.approvalId).toBe('apr_two');
    expect(broker.get('ses_1', 'apr_one')?.callId).toBe('call_1');
    expect(broker.get('ses_1', 'apr_two')?.callId).toBe('call_2');
    expect(broker.get('ses_1', 'apr_two')?.path).toBe('credentials.json');
    // Another session cannot see or decide the request.
    expect(broker.get('ses_2', 'apr_one')).toBeUndefined();
    expect(broker.decide('ses_2', 'apr_one', 'approved')).toEqual({
      ok: false,
      code: 'approval.not_found',
    });
    expect(broker.get('ses_1', 'apr_one')?.status).toBe('pending');
    broker.cancelAll();
  });

  it('makes one atomic pending -> approved transition and rejects a second decision', async () => {
    const broker = createApprovalBroker({ now: () => FIXED_NOW });
    const ticket = broker.open(input());

    const first = broker.decide('ses_1', ticket.approvalId, 'approved');
    const second = broker.decide('ses_1', ticket.approvalId, 'denied');

    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.approval.status).toBe('approved');
      expect(first.approval.decision).toBe('approved');
      expect(first.approval.resolvedAt).toBe(FIXED_NOW.toISOString());
    }
    expect(second).toMatchObject({ ok: false, code: 'approval.already_resolved' });
    if (!second.ok) {
      expect(second.approval?.status).toBe('approved');
      expect(second.approval?.decision).toBe('approved');
    }
    await expect(ticket.result).resolves.toBe('approved');
    expect(broker.get('ses_1', ticket.approvalId)?.status).toBe('approved');
  });

  it('denies a request once and never accepts another decision', async () => {
    const broker = createApprovalBroker();
    const ticket = broker.open(input());
    const denied = broker.decide('ses_1', ticket.approvalId, 'denied');
    expect(denied.ok).toBe(true);
    await expect(ticket.result).resolves.toBe('denied');
    expect(broker.decide('ses_1', ticket.approvalId, 'approved')).toMatchObject({
      ok: false,
      code: 'approval.already_resolved',
    });
  });

  it('expires automatically after the lifetime and refuses a late decision', async () => {
    const broker = createApprovalBroker({ expiryMs: 15 });
    const ticket = broker.open(input());

    await expect(ticket.result).resolves.toBe('expired');
    const view = broker.get('ses_1', ticket.approvalId);
    expect(view?.status).toBe('expired');
    expect(view?.decision).toBeUndefined();
    expect(view?.resolvedAt).toBeDefined();
    expect(broker.decide('ses_1', ticket.approvalId, 'approved')).toMatchObject({
      ok: false,
      code: 'approval.already_resolved',
    });
  });

  it('cancels every pending request of one run and leaves other runs pending', async () => {
    const broker = createApprovalBroker();
    const first = broker.open(input({ runId: 'run_1', callId: 'call_1' }));
    const second = broker.open(input({ runId: 'run_1', callId: 'call_2' }));
    const other = broker.open(input({ runId: 'run_2', callId: 'call_3' }));

    expect(broker.cancelRun('run_1')).toBe(2);
    expect(broker.cancelRun('run_1')).toBe(0);

    await expect(first.result).resolves.toBe('cancelled');
    await expect(second.result).resolves.toBe('cancelled');
    expect(broker.get('ses_1', first.approvalId)?.status).toBe('cancelled');
    expect(broker.get('ses_1', other.approvalId)?.status).toBe('pending');
    expect(broker.cancelRun('run_2')).toBe(1);
    await expect(other.result).resolves.toBe('cancelled');
  });

  it('cancels a pending request when the run signal aborts or is already aborted', async () => {
    const broker = createApprovalBroker();
    const controller = new AbortController();
    const ticket = broker.open(input(), controller.signal);
    controller.abort();
    await expect(ticket.result).resolves.toBe('cancelled');
    expect(broker.get('ses_1', ticket.approvalId)?.status).toBe('cancelled');
    expect(broker.decide('ses_1', ticket.approvalId, 'approved')).toMatchObject({
      ok: false,
      code: 'approval.already_resolved',
    });

    const aborted = new AbortController();
    aborted.abort();
    const immediate = broker.open(input({ callId: 'call_2' }), aborted.signal);
    await expect(immediate.result).resolves.toBe('cancelled');
    expect(broker.get('ses_1', immediate.approvalId)?.status).toBe('cancelled');
  });

  it('returns approval.not_found for an unknown id and rejects an invalid expiry', () => {
    const broker = createApprovalBroker();
    expect(broker.get('ses_1', 'apr_missing')).toBeUndefined();
    expect(broker.decide('ses_1', 'apr_missing', 'approved')).toEqual({
      ok: false,
      code: 'approval.not_found',
    });
    expect(() => createApprovalBroker({ expiryMs: 0 })).toThrow(
      'Approval expiry must be a positive number of milliseconds',
    );
  });
});
