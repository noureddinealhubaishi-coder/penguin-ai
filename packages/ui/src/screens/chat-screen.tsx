import { useEffect, useRef, useState, type FormEvent } from 'react';
import { describeHostError, isAbortError } from '../errors.js';
import {
  HostClientError,
  type HostClient,
  type HostMessage,
  type HostRunEvent,
  type HostSession,
} from '../host-client.js';
import { translate, type Language, type TranslationKey } from '../i18n.js';
import { Button } from '../primitives/button.js';
import { Panel } from '../primitives/panel.js';
import { ApprovalCard } from './approval-card.js';

export interface ChatScreenProps {
  readonly client?: HostClient;
  readonly language: Language;
}

function messageLabel(role: HostMessage['role'], t: (key: TranslationKey) => string): string {
  if (role === 'user') {
    return t('you');
  }
  if (role === 'assistant') {
    return t('assistant');
  }
  return t('tool');
}

interface ToolActivityEntry {
  readonly callId: string;
  readonly toolName: string;
  readonly status: 'running' | 'ok' | 'failed';
  readonly output?: string;
}

export interface ApprovalEntry {
  readonly approvalId: string;
  readonly runId: string;
  readonly kind: string;
  readonly summary: string;
  readonly decision?: 'approved' | 'denied';
}

function readEventText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Folds `approval.requested` and `approval.resolved` stream events into approval cards. */
export function applyApprovalEvent(
  current: readonly ApprovalEntry[],
  event: HostRunEvent,
): readonly ApprovalEntry[] {
  const approvalId = readEventText(event.payload['approvalId']);
  if (!approvalId) {
    return current;
  }
  if (event.type === 'approval.requested') {
    if (current.some((entry) => entry.approvalId === approvalId)) {
      return current;
    }
    return [
      ...current,
      {
        approvalId,
        runId: readEventText(event.payload['runId']) ?? '',
        kind: readEventText(event.payload['kind']) ?? 'tool',
        summary: readEventText(event.payload['summary']) ?? '',
      },
    ];
  }
  if (event.type === 'approval.resolved') {
    const rawDecision = event.payload['decision'];
    const decision = rawDecision === 'approved' ? 'approved' : 'denied';
    if (current.some((entry) => entry.approvalId === approvalId)) {
      return current.map((entry) =>
        entry.approvalId === approvalId ? { ...entry, decision } : entry,
      );
    }
    return [
      ...current,
      {
        approvalId,
        runId: readEventText(event.payload['runId']) ?? '',
        kind: 'tool',
        summary: '',
        decision,
      },
    ];
  }
  return current;
}

function applyToolEvent(
  current: readonly ToolActivityEntry[],
  event: HostRunEvent,
): readonly ToolActivityEntry[] {
  const callId = readEventText(event.payload['callId']);
  if (!callId) {
    return current;
  }
  const toolName = readEventText(event.payload['toolName']) ?? 'tool';
  if (event.type === 'tool.call.started') {
    if (current.some((entry) => entry.callId === callId)) {
      return current;
    }
    return [...current, { callId, toolName, status: 'running' }];
  }
  const status = event.payload['ok'] === true ? ('ok' as const) : ('failed' as const);
  const output = typeof event.payload['output'] === 'string' ? event.payload['output'] : '';
  if (current.some((entry) => entry.callId === callId)) {
    return current.map((entry) =>
      entry.callId === callId ? { ...entry, toolName, status, output } : entry,
    );
  }
  return [...current, { callId, toolName, status, output }];
}

/**
 * The conversation screen: local session list, messages, explicit send and cancel states.
 * It never talks to a provider directly; all requests go through the typed host client.
 */
export function ChatScreen({ client, language }: ChatScreenProps) {
  const t = (key: TranslationKey): string => translate(language, key);
  const [sessions, setSessions] = useState<readonly HostSession[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(client !== undefined);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<readonly HostMessage[]>([]);
  const [loadedSessionId, setLoadedSessionId] = useState<string | null>(null);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [running, setRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [runNotice, setRunNotice] = useState<string | null>(null);
  const [toolActivity, setToolActivity] = useState<readonly ToolActivityEntry[]>([]);
  const [approvals, setApprovals] = useState<readonly ApprovalEntry[]>([]);
  const runController = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!client) {
      return;
    }
    let cancelled = false;
    client
      .listSessions()
      .then((list) => {
        if (cancelled) {
          return;
        }
        setSessions(list);
        setSessionsError(null);
        setSelectedId((current) =>
          current && list.some((session) => session.id === current)
            ? current
            : (list[0]?.id ?? null),
        );
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setSessionsError(describeHostError(error, language));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setSessionsLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, language]);

  useEffect(() => {
    if (!client || !selectedId) {
      return;
    }
    let cancelled = false;
    client
      .getSession(selectedId)
      .then((detail) => {
        if (cancelled) {
          return;
        }
        setMessages(detail.messages);
        setLoadedSessionId(selectedId);
        setMessagesError(null);
        setSessions((current) =>
          current.map((session) => (session.id === detail.session.id ? detail.session : session)),
        );
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLoadedSessionId(selectedId);
          setMessagesError(describeHostError(error, language));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, selectedId, language]);

  useEffect(
    () => () => {
      runController.current?.abort();
    },
    [],
  );

  async function refreshMessages(sessionId: string): Promise<void> {
    if (!client) {
      return;
    }
    try {
      const detail = await client.getSession(sessionId);
      setMessages(detail.messages);
      setLoadedSessionId(sessionId);
      setMessagesError(null);
    } catch (error) {
      setMessagesError(describeHostError(error, language));
    }
  }

  async function handleNewConversation(): Promise<void> {
    if (!client || creating) {
      return;
    }
    setCreating(true);
    setSessionsError(null);
    try {
      const session = await client.createSession(t('newConversation'));
      setSessions((current) => [...current, session]);
      setSelectedId(session.id);
      setMessages([]);
      setLoadedSessionId(null);
      setMessagesError(null);
      setRunError(null);
      setRunNotice(null);
      setToolActivity([]);
      setApprovals([]);
    } catch (error) {
      setSessionsError(describeHostError(error, language));
    } finally {
      setCreating(false);
    }
  }

  async function handleCancel(): Promise<void> {
    if (!client || !selectedId || !running) {
      return;
    }
    setCancelling(true);
    try {
      await client.cancelRun(selectedId);
    } catch (error) {
      setRunError(describeHostError(error, language));
    } finally {
      setCancelling(false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!client || running) {
      return;
    }
    const text = input.trim();
    if (text.length === 0) {
      return;
    }
    setRunError(null);
    setRunNotice(null);
    setToolActivity([]);
    setApprovals([]);
    setInput('');
    let sessionId = selectedId;
    let optimistic = false;
    try {
      if (!sessionId) {
        const session = await client.createSession(text.slice(0, 60));
        sessionId = session.id;
        setSessions((current) => [...current, session]);
        setSelectedId(session.id);
        setMessages([]);
        setLoadedSessionId(null);
        setMessagesError(null);
      }
      const activeSessionId = sessionId;
      const controller = new AbortController();
      runController.current = controller;
      setRunning(true);
      optimistic = true;
      setMessages((current) => [
        ...current,
        {
          id: `pending_${Date.now()}`,
          sessionId: activeSessionId,
          role: 'user' as const,
          text,
          createdAt: new Date().toISOString(),
        },
      ]);
      let streamError: string | null = null;
      await client.run(activeSessionId, text, {
        signal: controller.signal,
        onEvent: (runEvent) => {
          if (runEvent.type === 'run.aborted') {
            setRunNotice(t('stopped'));
          }
          if (runEvent.type === 'tool.call.started' || runEvent.type === 'tool.call.completed') {
            setToolActivity((current) => applyToolEvent(current, runEvent));
          }
          if (runEvent.type === 'approval.requested' || runEvent.type === 'approval.resolved') {
            setApprovals((current) => applyApprovalEvent(current, runEvent));
          }
        },
        onError: (error) => {
          streamError = describeHostError(new HostClientError(error.code, error.message), language);
        },
      });
      if (streamError !== null) {
        setRunError(streamError);
      }
      await refreshMessages(activeSessionId);
    } catch (error) {
      if (isAbortError(error)) {
        setRunNotice(t('stopped'));
      } else {
        setRunError(describeHostError(error, language));
      }
      if (sessionId) {
        await refreshMessages(sessionId);
      }
    } finally {
      if (!optimistic) {
        setInput((current) => (current.length === 0 ? text : current));
      }
      setRunning(false);
      setCancelling(false);
      runController.current = null;
    }
  }

  const hasSessions = sessions.length > 0;
  const visibleMessages = selectedId ? messages : [];
  const messagesLoading =
    client !== undefined &&
    selectedId !== null &&
    loadedSessionId !== selectedId &&
    messagesError === null;

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 items-start gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
      <Panel
        title={t('sessionsTitle')}
        description={t('sessionsDescription')}
        footer={client ? undefined : t('connectRequired')}
      >
        <Button
          className="w-full"
          onClick={() => void handleNewConversation()}
          disabled={!client || creating}
        >
          {t('newConversation')}
        </Button>

        <div className="mt-3">
          {sessionsLoading ? (
            <p role="status" className="text-sm text-[var(--pg-text-muted)]">
              {t('loadingSessions')}
            </p>
          ) : null}
          {sessionsError ? (
            <p role="alert" className="text-sm text-[var(--pg-danger)]">
              {sessionsError}
            </p>
          ) : null}
          {!sessionsLoading && !sessionsError && !hasSessions ? (
            <div className="rounded-md border border-dashed border-[var(--pg-border)] px-3 py-6 text-center">
              <p className="text-sm font-medium">{t('noSessions')}</p>
              <p className="mt-1 text-xs text-[var(--pg-text-muted)]">{t('noSessionsHint')}</p>
            </div>
          ) : null}
          {hasSessions ? (
            <ul className="flex flex-col gap-1" aria-label={t('sessionsTitle')}>
              {sessions.map((session) => {
                const active = session.id === selectedId;
                return (
                  <li key={session.id}>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedId(session.id);
                        setMessages([]);
                        setLoadedSessionId(null);
                        setMessagesError(null);
                        setRunError(null);
                        setRunNotice(null);
                        setToolActivity([]);
                        setApprovals([]);
                      }}
                      aria-current={active ? 'true' : undefined}
                      className={`w-full rounded-md border px-3 py-2 text-start text-sm transition-colors ${
                        active
                          ? 'border-[var(--pg-accent)] bg-[var(--pg-surface-muted)] font-medium text-[var(--pg-text)]'
                          : 'border-transparent text-[var(--pg-text)] hover:bg-[var(--pg-surface-muted)]'
                      }`}
                    >
                      <span className="block truncate">{session.title}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      </Panel>

      <Panel
        title={t('conversationTitle')}
        description={t('conversationDescription')}
        footer={t('conversationDescription')}
      >
        <div
          role="log"
          aria-live="polite"
          aria-label={t('conversationTitle')}
          className="flex max-h-[48vh] min-h-[180px] flex-col gap-3 overflow-y-auto rounded-md border border-[var(--pg-border)] bg-[var(--pg-background)] p-3"
        >
          {messagesLoading ? (
            <p role="status" className="text-sm text-[var(--pg-text-muted)]">
              {t('loadingMessages')}
            </p>
          ) : null}
          {messagesError ? (
            <p role="alert" className="text-sm text-[var(--pg-danger)]">
              {messagesError}
            </p>
          ) : null}
          {!messagesLoading && visibleMessages.length === 0 ? (
            <p className="m-auto max-w-sm text-center text-sm text-[var(--pg-text-muted)]">
              {client
                ? selectedId
                  ? t('messagesEmpty')
                  : t('selectSession')
                : t('connectRequired')}
            </p>
          ) : null}
          {visibleMessages.map((message) => {
            const user = message.role === 'user';
            return (
              <div key={message.id} className={`flex ${user ? 'justify-end' : 'justify-start'}`}>
                <article
                  aria-label={messageLabel(message.role, t)}
                  className={`max-w-[85%] rounded-lg border px-3 py-2 text-sm ${
                    user
                      ? 'border-[var(--pg-accent)] bg-[var(--pg-accent)] text-[var(--pg-accent-text)]'
                      : 'border-[var(--pg-border)] bg-[var(--pg-surface)] text-[var(--pg-text)]'
                  }`}
                >
                  <p className="mb-1 text-[11px] font-semibold opacity-70">
                    {messageLabel(message.role, t)}
                  </p>
                  <p dir="auto" className="whitespace-pre-wrap break-words">
                    {message.text}
                  </p>
                </article>
              </div>
            );
          })}
        </div>

        {approvals.length > 0 && client && selectedId ? (
          <section
            aria-label={t('approvalTitle')}
            className="mt-3 flex flex-col gap-2 rounded-md border border-[var(--pg-border)] bg-[var(--pg-surface)] p-3"
          >
            <h3 className="text-xs font-semibold text-[var(--pg-text)]">{t('approvalTitle')}</h3>
            <div className="flex flex-col gap-2">
              {approvals.map((entry) => (
                <ApprovalCard
                  key={entry.approvalId}
                  client={client}
                  sessionId={selectedId}
                  language={language}
                  approvalId={entry.approvalId}
                  runId={entry.runId}
                  kind={entry.kind}
                  summary={entry.summary}
                  {...(entry.decision ? { resolvedDecision: entry.decision } : {})}
                />
              ))}
            </div>
          </section>
        ) : null}

        {toolActivity.length > 0 ? (
          <section
            aria-label={t('toolActivityTitle')}
            className="mt-3 flex flex-col gap-2 rounded-md border border-[var(--pg-border)] bg-[var(--pg-surface)] p-3"
          >
            <h3 className="text-xs font-semibold text-[var(--pg-text)]">
              {t('toolActivityTitle')}
            </h3>
            <ul className="flex flex-col gap-2">
              {toolActivity.map((entry) => (
                <li
                  key={entry.callId}
                  className="rounded-md border border-[var(--pg-border)] bg-[var(--pg-background)] px-2 py-1.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span dir="auto" className="font-mono font-medium text-[var(--pg-text)]">
                      {entry.toolName}
                    </span>
                    <span
                      className={
                        entry.status === 'failed'
                          ? 'text-[var(--pg-danger)]'
                          : 'text-[var(--pg-text-muted)]'
                      }
                    >
                      {entry.status === 'running'
                        ? t('toolCallRunning')
                        : entry.status === 'ok'
                          ? t('toolCallCompleted')
                          : t('toolCallFailed')}
                    </span>
                  </div>
                  {entry.output !== undefined && entry.output.length > 0 ? (
                    <pre
                      dir="auto"
                      aria-label={t('toolOutputLabel')}
                      className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-[var(--pg-text-muted)]"
                    >
                      {entry.output}
                    </pre>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <form onSubmit={(event) => void handleSubmit(event)} className="mt-3 flex flex-col gap-2">
          <label
            htmlFor="pg-message-input"
            className="text-xs font-medium text-[var(--pg-text-muted)]"
          >
            {t('messageInputLabel')}
          </label>
          <textarea
            id="pg-message-input"
            dir="auto"
            rows={3}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder={t('messagePlaceholder')}
            disabled={!client || running}
            className="w-full resize-none rounded-md border border-[var(--pg-border)] bg-[var(--pg-surface)] px-3 py-2 text-sm text-[var(--pg-text)] disabled:opacity-60"
          />
          {runError ? (
            <p role="alert" className="text-sm text-[var(--pg-danger)]">
              {runError}
            </p>
          ) : null}
          {runNotice ? (
            <p role="status" className="text-sm text-[var(--pg-text-muted)]">
              {runNotice}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={!client || running || input.trim().length === 0}>
              {t('send')}
            </Button>
            {running ? (
              <Button variant="ghost" onClick={() => void handleCancel()} disabled={cancelling}>
                {cancelling ? t('cancelling') : t('cancelRun')}
              </Button>
            ) : null}
            {running ? (
              <span role="status" className="text-xs text-[var(--pg-text-muted)]">
                {t('running')}
              </span>
            ) : null}
          </div>
        </form>
      </Panel>
    </div>
  );
}
