// @vitest-environment jsdom
import {
  AppShell,
  HostClientError,
  type HostClient,
  type HostMessage,
  type HostRunEvent,
  type HostSession,
} from '@penguin/ui';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
    text: 'Find the needle',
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

function runEvent(type: string, payload: Record<string, unknown>, id = 'evt_tool'): HostRunEvent {
  return {
    id,
    sessionId: 'ses_1',
    timestamp: '2026-12-21T00:00:02.000Z',
    type,
    payload,
  };
}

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
    getApproval: vi.fn(async () => {
      throw new HostClientError('approval.not_found', 'Approval request not found', 404);
    }),
    decideApproval: vi.fn(async () => {
      throw new HostClientError('approval.not_found', 'Approval request not found', 404);
    }),
    ...overrides,
  };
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

describe('chat tool activity', () => {
  it('shows tool.call.started and tool.call.completed events in Arabic RTL and English LTR', async () => {
    const run = vi.fn(
      async (
        _sessionId: string,
        _text: string,
        callbacks?: { onEvent?: (event: HostRunEvent) => void },
      ) => {
        callbacks?.onEvent?.(
          runEvent('tool.call.started', { callId: 'call_1', toolName: 'fs_search' }, 'evt_1'),
        );
        callbacks?.onEvent?.(
          runEvent(
            'tool.call.completed',
            {
              callId: 'call_1',
              toolName: 'fs_search',
              ok: true,
              output: '{"matches":["README.md"]}',
            },
            'evt_2',
          ),
        );
        callbacks?.onEvent?.(
          runEvent('tool.call.started', { callId: 'call_2', toolName: 'fs_read' }, 'evt_3'),
        );
        callbacks?.onEvent?.(
          runEvent(
            'tool.call.completed',
            {
              callId: 'call_2',
              toolName: 'fs_read',
              ok: false,
              output: 'Error [file.sensitive_blocked]: blocked',
            },
            'evt_4',
          ),
        );
      },
    );
    const client = createFakeClient({ run });

    render(<AppShell client={client} />);
    await screen.findByText('First chat');
    await screen.findByText('Done');

    fireEvent.change(screen.getByLabelText('رسالتك'), { target: { value: 'Find the needle' } });
    fireEvent.click(screen.getByRole('button', { name: 'إرسال' }));

    await waitFor(() => expect(screen.getByText('fs_search')).toBeDefined());
    expect(screen.getByRole('heading', { name: 'نشاط الأدوات' })).toBeDefined();
    expect(screen.getByText('اكتملت الأداة')).toBeDefined();
    expect(screen.getByText('فشلت الأداة')).toBeDefined();
    expect(screen.getByText('fs_read')).toBeDefined();
    expect(screen.getByText('{"matches":["README.md"]}')).toBeDefined();
    expect(screen.getByText('Error [file.sensitive_blocked]: blocked')).toBeDefined();
    expect(screen.getAllByLabelText('مخرجات الأداة')[0]?.getAttribute('dir')).toBe('auto');
    expect(document.documentElement.getAttribute('dir')).toBe('rtl');

    fireEvent.click(screen.getByRole('button', { name: 'التبديل إلى اللغة الإنجليزية' }));

    expect(screen.getByRole('heading', { name: 'Tool activity' })).toBeDefined();
    expect(screen.getByText('Tool finished')).toBeDefined();
    expect(screen.getByText('Tool failed')).toBeDefined();
    expect(screen.getAllByLabelText('Tool output')[0]?.getAttribute('dir')).toBe('auto');
    expect(document.documentElement.getAttribute('dir')).toBe('ltr');
    expect(document.documentElement.getAttribute('lang')).toBe('en');
  });
});
