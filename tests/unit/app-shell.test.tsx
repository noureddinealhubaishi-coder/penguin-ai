// @vitest-environment jsdom
import {
  AppShell,
  HostClientError,
  THEME_STORAGE_KEY,
  LANGUAGE_STORAGE_KEY,
  type HostClient,
  type HostMessage,
  type HostSession,
} from '@penguin/ui';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SESSION: HostSession = {
  id: 'ses_1',
  title: 'First chat',
  createdAt: '2026-12-15T00:00:00.000Z',
};

const MESSAGES: HostMessage[] = [
  {
    id: 'msg_1',
    sessionId: 'ses_1',
    role: 'user',
    text: 'Hello',
    createdAt: '2026-12-15T00:00:01.000Z',
  },
  {
    id: 'msg_2',
    sessionId: 'ses_1',
    role: 'assistant',
    text: 'Hello back',
    createdAt: '2026-12-15T00:00:02.000Z',
  },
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
    createWorkspace: vi.fn(async (path: string, name?: string) => ({
      id: 'ws_new',
      name: name && name.length > 0 ? name : 'project',
      rootPath: path,
      createdAt: '2026-12-20T00:00:00.000Z',
    })),
    deleteWorkspace: vi.fn(async () => ({ deleted: true })),
    getSessionWorkspace: vi.fn(async () => ({ binding: null, workspace: null })),
    bindSessionWorkspace: vi.fn(async (sessionId: string, workspaceId: string) => ({
      binding: { sessionId, workspaceId, boundAt: '2026-12-20T00:00:00.000Z' },
      workspace: {
        id: workspaceId,
        name: 'project',
        rootPath: '/tmp/project',
        createdAt: '2026-12-20T00:00:00.000Z',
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

describe('AppShell language, theme and chat', () => {
  it('renders Arabic RTL by default, shows the connection form and switches language and theme', () => {
    render(<AppShell />);

    expect(screen.getByText('PENGUIN AI')).toBeDefined();
    expect(screen.getByRole('heading', { name: 'المحادثة' })).toBeDefined();
    expect(screen.getByRole('heading', { name: 'الجلسات' })).toBeDefined();
    expect(screen.getByText('لا توجد جلسات بعد')).toBeDefined();
    expect(screen.getByRole('heading', { name: 'الاتصال بالمضيف المحلي' })).toBeDefined();
    expect(screen.getByLabelText('رمز المصادقة المحلي')).toBeDefined();
    expect(document.documentElement.getAttribute('lang')).toBe('ar');
    expect(document.documentElement.getAttribute('dir')).toBe('rtl');

    fireEvent.click(screen.getByRole('button', { name: 'التبديل إلى اللغة الإنجليزية' }));
    expect(document.documentElement.getAttribute('lang')).toBe('en');
    expect(document.documentElement.getAttribute('dir')).toBe('ltr');
    expect(screen.getByRole('heading', { name: 'Conversation' })).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Sessions' })).toBeDefined();
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('en');

    const toggle = screen.getByRole('button', { name: 'Switch to dark theme' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle);
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(screen.getByRole('button', { name: 'Switch to light theme' })).toBeDefined();
  });

  it('lists sessions and messages, sends only after an explicit click and shows cancel', async () => {
    let finishRun: (() => void) | undefined;
    const run = vi.fn(
      (
        _sessionId: string,
        _text: string,
        callbacks?: {
          onEvent?: (event: {
            id: string;
            sessionId: string;
            timestamp: string;
            type: string;
            payload: Record<string, unknown>;
          }) => void;
        },
      ) =>
        new Promise<void>((resolve) => {
          finishRun = () => {
            callbacks?.onEvent?.({
              id: 'evt_done',
              sessionId: 'ses_1',
              timestamp: '2026-12-15T00:00:03.000Z',
              type: 'run.completed',
              payload: { runId: 'run_1', turns: 1 },
            });
            resolve();
          };
        }),
    );
    const cancelRun = vi.fn(async () => ({ cancelled: true }));
    const client = createFakeClient({ run, cancelRun });

    render(<AppShell client={client} />);

    await screen.findByText('First chat');
    await screen.findByText('Hello back');
    expect(run).not.toHaveBeenCalled();
    expect(client.listProviders).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'إرسال' })).toHaveProperty('disabled', true);

    const input = screen.getByLabelText('رسالتك');
    fireEvent.change(input, { target: { value: '  New message  ' } });
    expect(run).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'إرسال' }));
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(run.mock.calls[0]?.[0]).toBe('ses_1');
    expect(run.mock.calls[0]?.[1]).toBe('New message');
    expect(await screen.findByText('جارٍ التشغيل...')).toBeDefined();
    expect(screen.getByRole('button', { name: 'إلغاء التشغيل' })).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'إلغاء التشغيل' }));
    await waitFor(() => expect(cancelRun).toHaveBeenCalledWith('ses_1'));
    expect(run).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishRun?.();
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'إرسال' })).toBeDefined());
  });

  it('shows an error state when the session list fails with an auth error', async () => {
    const client = createFakeClient({
      listSessions: vi.fn(async () => {
        throw new HostClientError('auth.required', 'Missing or invalid local auth token', 401);
      }),
    });

    render(<AppShell client={client} />);

    expect(
      await screen.findByText('رمز المصادقة غير صالح. تحقق من PENGUIN_ENGINE_TOKEN.'),
    ).toBeDefined();
    expect(client.run).not.toHaveBeenCalled();
    expect(client.listProviders).not.toHaveBeenCalled();
  });

  it('never stores the local token in browser storage when connecting', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ sessions: [] }), { status: 200 }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      const token = 'dummy-local-token-not-a-key-12345';
      render(<AppShell />);
      fireEvent.change(screen.getByLabelText('رمز المصادقة المحلي'), {
        target: { value: token },
      });
      fireEvent.click(screen.getByRole('button', { name: 'اتصال' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      expect(window.localStorage.getItem('penguin.token')).toBeNull();
      expect(JSON.stringify({ ...window.localStorage })).not.toContain(token);
      expect(window.sessionStorage.length).toBe(0);
      expect(document.body.textContent).not.toContain(token);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('saves provider settings and the key through the host without calling run', async () => {
    const key = 'sk-dummy-provider-settings-test-not-a-real-key';
    const setSetting = vi.fn(async () => undefined);
    const setProviderKey = vi.fn(async (providerId: string) => ({
      id: providerId,
      configured: true,
    }));
    const deleteProviderKey = vi.fn(async (providerId: string) => ({
      id: providerId,
      configured: false,
    }));
    const client = createFakeClient({
      listProviders: vi.fn(async () => ({
        providers: [{ id: 'openai', configured: false }],
        active: { providerId: null, model: null },
      })),
      setSetting,
      setProviderKey,
      deleteProviderKey,
    });

    render(<AppShell client={client} />);
    await screen.findByText('First chat');
    fireEvent.click(screen.getByRole('button', { name: 'إعدادات المزوّد' }));

    expect(await screen.findByRole('heading', { name: 'إعدادات المزوّد' })).toBeDefined();
    const select = (await screen.findByLabelText('المزوّد')) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe('openai'));
    expect(screen.getByText('غير مهيأ')).toBeDefined();
    expect(screen.getByText('لا يتصل هذا الإعداد بمزوّد الذكاء الاصطناعي.')).toBeDefined();

    fireEvent.change(screen.getByLabelText('النموذج'), { target: { value: 'fake-s4-model' } });
    fireEvent.click(screen.getByRole('button', { name: 'حفظ إعدادات المزوّد' }));
    await waitFor(() => expect(setSetting).toHaveBeenCalledTimes(2));
    expect(setSetting).toHaveBeenNthCalledWith(1, 'provider.id', 'openai');
    expect(setSetting).toHaveBeenNthCalledWith(2, 'provider.model', 'fake-s4-model');
    expect(client.run).not.toHaveBeenCalled();
    expect(screen.getByText('تم حفظ الإعدادات.')).toBeDefined();

    const keyInput = screen.getByLabelText('مفتاح API') as HTMLInputElement;
    expect(keyInput.value).toBe('');
    fireEvent.change(keyInput, { target: { value: key } });
    fireEvent.click(screen.getByRole('button', { name: 'حفظ المفتاح' }));
    await waitFor(() => expect(setProviderKey).toHaveBeenCalledWith('openai', key));
    expect(setProviderKey).toHaveBeenCalledTimes(1);
    expect(keyInput.value).toBe('');
    expect(document.body.textContent).not.toContain(key);
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(key);
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain(key);
    expect(screen.getByText('تم حفظ المفتاح في مخزن الأسرار.')).toBeDefined();
    expect(screen.getByText('مُهيأ')).toBeDefined();
    expect(client.run).not.toHaveBeenCalled();
    expect(client.listProviders).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'حذف المفتاح' }));
    await waitFor(() => expect(deleteProviderKey).toHaveBeenCalledWith('openai'));
    expect(screen.getByText('تم حذف المفتاح.')).toBeDefined();
    expect(screen.getByText('غير مهيأ')).toBeDefined();
    expect(client.run).not.toHaveBeenCalled();
  });

  it('registers a workspace from a typed path and links a session without running', async () => {
    const created = {
      id: 'ws_1',
      name: 'project',
      rootPath: '/tmp/project',
      createdAt: '2026-12-20T00:00:00.000Z',
    };
    const createWorkspace = vi.fn(async () => created);
    const bindSessionWorkspace = vi.fn(async (sessionId: string, workspaceId: string) => ({
      binding: { sessionId, workspaceId, boundAt: '2026-12-20T00:00:10.000Z' },
      workspace: created,
    }));
    const getSessionWorkspace = vi.fn(async () => ({ binding: null, workspace: null }));
    const client = createFakeClient({
      listWorkspaces: vi.fn(async () => []),
      createWorkspace,
      getSessionWorkspace,
      bindSessionWorkspace,
    });

    render(<AppShell client={client} />);
    await screen.findByText('First chat');
    fireEvent.click(screen.getByRole('button', { name: 'مساحة العمل' }));

    expect(await screen.findByRole('heading', { name: 'مساحة العمل' })).toBeDefined();
    expect(screen.getByText('لا توجد مساحات عمل بعد.')).toBeDefined();
    const pathInput = screen.getByLabelText('مسار المجلد');
    fireEvent.change(pathInput, { target: { value: '  /tmp/project  ' } });
    expect(createWorkspace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'تسجيل مساحة العمل' }));
    await waitFor(() => expect(createWorkspace).toHaveBeenCalledWith('/tmp/project'));
    expect(await screen.findByText('تم تسجيل مساحة العمل.')).toBeDefined();
    expect((pathInput as HTMLInputElement).value).toBe('');
    expect(screen.getAllByText('/tmp/project').length).toBeGreaterThan(0);

    await waitFor(() =>
      expect((screen.getByLabelText('الجلسة') as HTMLSelectElement).value).toBe('ses_1'),
    );
    await waitFor(() =>
      expect((screen.getByLabelText('مساحة العمل المستهدفة') as HTMLSelectElement).value).toBe(
        'ws_1',
      ),
    );
    expect(screen.getByText('لا توجد مساحة عمل مرتبطة بهذه الجلسة.')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'ربط مساحة العمل' }));
    await waitFor(() => expect(bindSessionWorkspace).toHaveBeenCalledWith('ses_1', 'ws_1'));
    expect(await screen.findByText('تم ربط الجلسة بمساحة العمل.')).toBeDefined();
    expect(screen.getByText('مساحة العمل المرتبطة: project')).toBeDefined();
    expect(client.run).not.toHaveBeenCalled();
    expect(client.listProviders).not.toHaveBeenCalled();
  });
});
