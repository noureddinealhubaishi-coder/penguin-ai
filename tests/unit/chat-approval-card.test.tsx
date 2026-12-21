// @vitest-environment jsdom
import {
  AppShell,
  HostClientError,
  applyApprovalEvent,
  type ApprovalEntry,
  type HostApproval,
  type HostApprovalDecision,
  type HostClient,
  type HostMessage,
  type HostRunEvent,
  type HostSession,
} from '@penguin/ui';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SESSION: HostSession = {
  id: 'ses_1',
  title: 'First chat',
  createdAt: '2026-12-21T00:00:00.000Z',
};

const MESSAGES: HostMessage[] = [
  {
    id: 'msg_1',
    sessionId: 'ses_1',
    role: 'user',
    text: 'Read the env file',
    createdAt: '2026-12-21T00:00:01.000Z',
  },
  {
    id: 'msg_2',
    sessionId: 'ses_1',
    role: 'assistant',
    text: 'Done',
    createdAt: '2026-12-21T00:00:04.000Z',
  },
];

function futureIso(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

function pendingApproval(overrides: Partial<HostApproval> = {}): HostApproval {
  return {
    approvalId: 'apr_1',
    sessionId: 'ses_1',
    runId: 'run_1',
    callId: 'call_1',
    kind: 'tool',
    toolName: 'fs_read',
    action: 'read',
    path: '.env',
    reason: 'The file may contain secrets or credentials',
    reasonCode: 'sensitive_file',
    summary: 'Read sensitive workspace file: .env',
    status: 'pending',
    createdAt: new Date().toISOString(),
    expiresAt: futureIso(120_000),
    ...overrides,
  };
}

function runEvent(type: string, payload: Record<string, unknown>, id = 'evt_1'): HostRunEvent {
  return {
    id,
    sessionId: 'ses_1',
    timestamp: '2026-12-21T00:00:02.000Z',
    type,
    payload,
  };
}

const SIGNALS = [
  runEvent(
    'approval.requested',
    {
      approvalId: 'apr_1',
      runId: 'run_1',
      kind: 'tool',
      summary: 'Read sensitive workspace file: .env',
    },
    'evt_req',
  ),
];

function createFakeClient(overrides: Partial<HostClient> = {}): HostClient {
  return {
    baseUrl: 'http://127.0.0.1:8787',
    listSessions: vi.fn(async () => [SESSION]),
    createSession: vi.fn(async (title: string) => ({ ...SESSION, id: 'ses_new', title })),
    getSession: vi.fn(async () => ({ session: SESSION, messages: MESSAGES })),
    listMessages: vi.fn(async () => MESSAGES),
    run: vi.fn(async () => undefined),
    cancelRun: vi.fn(async () => ({ cancelled: true })),
    listProviders: vi.fn(async () => ({
      providers: [{ id: 'openai', configured: false }],
      active: { providerId: null, model: null },
    })),
    setProviderKey: vi.fn(async (providerId: string) => ({ id: providerId, configured: true })),
    deleteProviderKey: vi.fn(async (providerId: string) => ({ id: providerId, configured: false })),
    setSetting: vi.fn(async () => undefined),
    listWorkspaces: vi.fn(async () => []),
    createWorkspace: vi.fn(async (path: string) => ({
      id: 'ws_1',
      name: 'project',
      rootPath: path,
      createdAt: '2026-12-21T00:00:00.000Z',
    })),
    deleteWorkspace: vi.fn(async () => ({ deleted: true })),
    getSessionWorkspace: vi.fn(async () => ({ binding: null, workspace: null })),
    bindSessionWorkspace: vi.fn(async (sessionId: string, workspaceId: string) => ({
      binding: { sessionId, workspaceId, boundAt: '2026-12-21T00:00:00.000Z' },
      workspace: {
        id: workspaceId,
        name: 'project',
        rootPath: '/tmp/project',
        createdAt: '2026-12-21T00:00:00.000Z',
      },
    })),
    unbindSessionWorkspace: vi.fn(async () => ({ unbound: true })),
    getApproval: vi.fn(async () => pendingApproval()),
    decideApproval: vi.fn(
      async (_sessionId: string, _approvalId: string, decision: HostApprovalDecision) =>
        pendingApproval({ status: decision, decision, resolvedAt: new Date().toISOString() }),
    ),
    ...overrides,
  };
}

function fakeRun(events: readonly HostRunEvent[]) {
  return vi.fn(
    async (
      _sessionId: string,
      _text: string,
      callbacks?: { onEvent?: (event: HostRunEvent) => void },
    ) => {
      for (const event of events) {
        callbacks?.onEvent?.(event);
      }
    },
  );
}

async function sendMessage(): Promise<void> {
  await screen.findByText('First chat');
  await screen.findByText('Done');
  fireEvent.change(screen.getByLabelText('رسالتك'), { target: { value: 'Read the env file' } });
  fireEvent.click(screen.getByRole('button', { name: 'إرسال' }));
}

function card(): HTMLElement {
  const element = document.querySelector('article[data-approval-id="apr_1"]');
  if (!(element instanceof HTMLElement)) {
    throw new Error('Approval card not rendered');
  }
  return element;
}

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('lang');
  document.documentElement.removeAttribute('dir');
});

afterEach(() => {
  cleanup();
});

describe('applyApprovalEvent', () => {
  it('adds a requested approval once and records the resolved decision', () => {
    const initial: readonly ApprovalEntry[] = [];
    const requested = applyApprovalEvent(initial, SIGNALS[0] as HostRunEvent);
    expect(requested).toEqual([
      {
        approvalId: 'apr_1',
        runId: 'run_1',
        kind: 'tool',
        summary: 'Read sensitive workspace file: .env',
      },
    ]);
    expect(applyApprovalEvent(requested, SIGNALS[0] as HostRunEvent)).toBe(requested);
    const resolved = applyApprovalEvent(
      requested,
      runEvent('approval.resolved', { approvalId: 'apr_1', runId: 'run_1', decision: 'approved' }),
    );
    expect(resolved).toEqual([{ ...requested[0], decision: 'approved' }]);
    expect(applyApprovalEvent(initial, runEvent('tool.call.started', { callId: 'call_1' }))).toBe(
      initial,
    );
  });
});

describe('approval card', () => {
  it('shows tool, action, path with dir=auto, reason and countdown, then disables buttons during and after approval', async () => {
    let finishDecision: ((approval: HostApproval) => void) | undefined;
    const decideApproval = vi.fn(
      (_sessionId: string, _approvalId: string, decision: HostApprovalDecision) =>
        new Promise<HostApproval>((resolve) => {
          finishDecision = () => resolve(pendingApproval({ status: decision, decision }));
        }),
    );
    const client = createFakeClient({ run: fakeRun(SIGNALS), decideApproval });

    render(<AppShell client={client} />);
    await sendMessage();

    await waitFor(() =>
      expect(document.querySelector('article[data-approval-id="apr_1"]')).not.toBeNull(),
    );
    const article = card();
    expect(within(article).getByText('fs_read')).toBeDefined();
    expect(screen.getByRole('heading', { name: 'طلب موافقة' })).toBeDefined();
    expect(await within(article).findByText('قراءة ملف')).toBeDefined();
    const path = within(article).getByText('.env');
    expect(path.getAttribute('dir')).toBe('auto');
    expect(
      within(article).getByText('قد يحتوي هذا الملف على أسرار أو بيانات اعتماد.'),
    ).toBeDefined();
    expect(within(article).getByText(/تنتهي خلال \d+ ث/)).toBeDefined();
    expect(within(article).getByText('بانتظار قرارك')).toBeDefined();
    expect(within(article).getByText('Read sensitive workspace file: .env')).toBeDefined();
    expect(document.body.textContent).not.toContain('http');

    const approve = within(article).getByRole('button', { name: 'موافقة' });
    const deny = within(article).getByRole('button', { name: 'رفض' });
    expect(approve).toHaveProperty('disabled', false);
    expect(deny).toHaveProperty('disabled', false);

    fireEvent.click(approve);
    await waitFor(() => expect(decideApproval).toHaveBeenCalledWith('ses_1', 'apr_1', 'approved'));
    expect(approve).toHaveProperty('disabled', true);
    expect(deny).toHaveProperty('disabled', true);
    expect(within(article).getByText('جارٍ الإرسال...')).toBeDefined();

    finishDecision?.(pendingApproval());
    await waitFor(() => expect(within(article).getByText('تمت الموافقة')).toBeDefined());
    expect(approve).toHaveProperty('disabled', true);
    expect(deny).toHaveProperty('disabled', true);

    fireEvent.click(screen.getByRole('button', { name: 'التبديل إلى اللغة الإنجليزية' }));
    expect(within(card()).getByText('Approved')).toBeDefined();
    expect(within(card()).getByText('Read file')).toBeDefined();
    expect(document.documentElement.getAttribute('dir')).toBe('ltr');
    expect(within(card()).getByRole('button', { name: 'Approve' })).toHaveProperty(
      'disabled',
      true,
    );
  });

  it('shows a denied decision from the stream and disables both buttons without a decision call', async () => {
    const events = [
      SIGNALS[0] as HostRunEvent,
      runEvent(
        'approval.resolved',
        { approvalId: 'apr_1', runId: 'run_1', decision: 'denied' },
        'evt_res',
      ),
    ];
    const decideApproval = vi.fn(async () => pendingApproval());
    const client = createFakeClient({ run: fakeRun(events), decideApproval });

    render(<AppShell client={client} />);
    await sendMessage();

    await waitFor(() =>
      expect(document.querySelector('article[data-approval-id="apr_1"]')).not.toBeNull(),
    );
    const article = card();
    expect(within(article).getByText('تم الرفض')).toBeDefined();
    expect(within(article).getByRole('button', { name: 'موافقة' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(within(article).getByRole('button', { name: 'رفض' })).toHaveProperty('disabled', true);
    expect(decideApproval).not.toHaveBeenCalled();
  });

  it('disables the buttons when the approval time has already expired', async () => {
    const client = createFakeClient({
      run: fakeRun(SIGNALS),
      getApproval: vi.fn(async () => pendingApproval({ expiresAt: futureIso(-1000) })),
    });

    render(<AppShell client={client} />);
    await sendMessage();

    await waitFor(() =>
      expect(document.querySelector('article[data-approval-id="apr_1"]')).not.toBeNull(),
    );
    const article = card();
    await waitFor(() => expect(within(article).getByText('انتهت المهلة')).toBeDefined());
    expect(within(article).getByRole('button', { name: 'موافقة' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(within(article).getByRole('button', { name: 'رفض' })).toHaveProperty('disabled', true);
    expect(within(article).queryByText(/تنتهي خلال/)).toBeNull();
  });

  it('refreshes the status after approval.already_resolved and shows a load error when details fail', async () => {
    const getApproval = vi
      .fn<() => Promise<HostApproval>>()
      .mockRejectedValueOnce(
        new HostClientError('host.unreachable', 'Local engine host is not reachable'),
      )
      .mockResolvedValueOnce(pendingApproval({ status: 'approved', decision: 'approved' }));
    const decideApproval = vi.fn(async () => {
      throw new HostClientError('approval.already_resolved', 'already resolved', 409);
    });
    const client = createFakeClient({
      run: fakeRun([SIGNALS[0] as HostRunEvent]),
      getApproval,
      decideApproval,
    });

    render(<AppShell client={client} />);
    await sendMessage();

    await waitFor(() =>
      expect(document.querySelector('article[data-approval-id="apr_1"]')).not.toBeNull(),
    );
    const article = card();
    await waitFor(() =>
      expect(
        within(article).getByText('المضيف المحلي غير متاح. شغّل pnpm dev:server.'),
      ).toBeDefined(),
    );
    fireEvent.click(within(article).getByRole('button', { name: 'موافقة' }));
    await waitFor(() => expect(within(article).getByText('تمت الموافقة')).toBeDefined());
    expect(within(article).getByRole('button', { name: 'موافقة' })).toHaveProperty(
      'disabled',
      true,
    );
  });
});
