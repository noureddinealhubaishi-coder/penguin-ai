import { useEffect, useState, type FormEvent } from 'react';
import { describeHostError } from '../errors.js';
import type {
  HostClient,
  HostSession,
  HostSessionWorkspaceState,
  HostWorkspace,
} from '../host-client.js';
import { translate, type Language, type TranslationKey } from '../i18n.js';
import { Button } from '../primitives/button.js';
import { Panel } from '../primitives/panel.js';

export interface WorkspaceSettingsProps {
  readonly client?: HostClient;
  readonly language: Language;
}

const EMPTY_BINDING: HostSessionWorkspaceState = { binding: null, workspace: null };

/**
 * Workspace screen: registers a local folder by typing its absolute path by hand and links one
 * session to one workspace. It stores metadata only; it never lists, reads or writes files.
 */
export function WorkspaceSettings({ client, language }: WorkspaceSettingsProps) {
  const t = (key: TranslationKey): string => translate(language, key);
  const [workspaces, setWorkspaces] = useState<readonly HostWorkspace[]>([]);
  const [sessions, setSessions] = useState<readonly HostSession[]>([]);
  const [loading, setLoading] = useState(client !== undefined);
  const [pathInput, setPathInput] = useState('');
  const [nameInput, setNameInput] = useState('');
  const [registering, setRegistering] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState('');
  const [bindingState, setBindingState] = useState<HostSessionWorkspaceState>(EMPTY_BINDING);
  const [bindingBusy, setBindingBusy] = useState(false);

  useEffect(() => {
    if (!client) {
      return;
    }
    let cancelled = false;
    Promise.all([client.listWorkspaces(), client.listSessions()])
      .then(([workspaceList, sessionList]) => {
        if (cancelled) {
          return;
        }
        setWorkspaces(workspaceList);
        setSessions(sessionList);
        setSelectedSessionId((current) =>
          current && sessionList.some((session) => session.id === current)
            ? current
            : (sessionList[0]?.id ?? ''),
        );
        setSelectedWorkspaceId((current) =>
          current && workspaceList.some((workspace) => workspace.id === current)
            ? current
            : (workspaceList[0]?.id ?? ''),
        );
        setError(null);
      })
      .catch((loadError: unknown) => {
        if (!cancelled) {
          setError(describeHostError(loadError, language));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, language]);

  useEffect(() => {
    if (!client || selectedSessionId.length === 0) {
      return;
    }
    let cancelled = false;
    client
      .getSessionWorkspace(selectedSessionId)
      .then((state) => {
        if (!cancelled) {
          setBindingState(state);
        }
      })
      .catch((loadError: unknown) => {
        if (!cancelled) {
          setBindingState(EMPTY_BINDING);
          setError(describeHostError(loadError, language));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, selectedSessionId, language]);

  if (!client) {
    return (
      <Panel title={t('workspaceTitle')} description={t('workspaceDescription')}>
        <p className="text-sm text-[var(--pg-text-muted)]">{t('connectRequired')}</p>
      </Panel>
    );
  }

  async function handleRegister(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!client || registering) {
      return;
    }
    const path = pathInput.trim();
    if (path.length === 0) {
      setError(t('errorWorkspacePathRequired'));
      setNotice(null);
      return;
    }
    setRegistering(true);
    setError(null);
    setNotice(null);
    try {
      const name = nameInput.trim();
      const workspace =
        name.length > 0
          ? await client.createWorkspace(path, name)
          : await client.createWorkspace(path);
      setWorkspaces((current) => [...current, workspace]);
      setSelectedWorkspaceId((current) => current || workspace.id);
      setPathInput('');
      setNameInput('');
      setNotice(t('workspaceRegistered'));
    } catch (registerError) {
      setError(describeHostError(registerError, language));
    } finally {
      setRegistering(false);
    }
  }

  async function handleDelete(id: string): Promise<void> {
    if (!client || deletingId !== null) {
      return;
    }
    setDeletingId(id);
    setError(null);
    setNotice(null);
    try {
      await client.deleteWorkspace(id);
      setWorkspaces((current) => current.filter((workspace) => workspace.id !== id));
      setSelectedWorkspaceId((current) => (current === id ? '' : current));
      if (bindingState.workspace?.id === id) {
        setBindingState(EMPTY_BINDING);
      }
      setNotice(t('workspaceDeleted'));
    } catch (deleteError) {
      setError(describeHostError(deleteError, language));
    } finally {
      setDeletingId(null);
    }
  }

  async function handleBind(): Promise<void> {
    if (
      !client ||
      bindingBusy ||
      selectedSessionId.length === 0 ||
      selectedWorkspaceId.length === 0
    ) {
      return;
    }
    setBindingBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await client.bindSessionWorkspace(selectedSessionId, selectedWorkspaceId);
      setBindingState(result);
      setNotice(t('workspaceBound'));
    } catch (bindError) {
      setError(describeHostError(bindError, language));
    } finally {
      setBindingBusy(false);
    }
  }

  async function handleUnbind(): Promise<void> {
    if (!client || bindingBusy || selectedSessionId.length === 0) {
      return;
    }
    setBindingBusy(true);
    setError(null);
    setNotice(null);
    try {
      await client.unbindSessionWorkspace(selectedSessionId);
      setBindingState(EMPTY_BINDING);
      setNotice(t('workspaceUnbound'));
    } catch (unbindError) {
      setError(describeHostError(unbindError, language));
    } finally {
      setBindingBusy(false);
    }
  }

  return (
    <Panel title={t('workspaceTitle')} description={t('workspaceDescription')}>
      <div className="flex flex-col gap-5">
        <p className="rounded-md border border-[var(--pg-border)] bg-[var(--pg-surface-muted)] px-3 py-2 text-xs text-[var(--pg-text-muted)]">
          {t('workspaceOnlyManual')}
        </p>

        {loading ? (
          <p role="status" className="text-sm text-[var(--pg-text-muted)]">
            {t('loadingWorkspaces')}
          </p>
        ) : null}

        <form onSubmit={(event) => void handleRegister(event)} className="flex flex-col gap-3">
          <div>
            <label
              htmlFor="pg-workspace-path"
              className="block text-xs font-medium text-[var(--pg-text-muted)]"
            >
              {t('workspacePathLabel')}
            </label>
            <input
              id="pg-workspace-path"
              dir="ltr"
              value={pathInput}
              onChange={(event) => {
                setPathInput(event.target.value);
                setError(null);
                setNotice(null);
              }}
              placeholder={t('workspacePathPlaceholder')}
              disabled={loading || registering}
              className="mt-1 w-full rounded-md border border-[var(--pg-border)] bg-[var(--pg-background)] px-3 py-1.5 text-sm text-[var(--pg-text)]"
            />
          </div>
          <div>
            <label
              htmlFor="pg-workspace-name"
              className="block text-xs font-medium text-[var(--pg-text-muted)]"
            >
              {t('workspaceNameLabel')}
            </label>
            <input
              id="pg-workspace-name"
              dir="auto"
              value={nameInput}
              onChange={(event) => {
                setNameInput(event.target.value);
                setError(null);
                setNotice(null);
              }}
              placeholder={t('workspaceNamePlaceholder')}
              disabled={loading || registering}
              className="mt-1 w-full rounded-md border border-[var(--pg-border)] bg-[var(--pg-background)] px-3 py-1.5 text-sm text-[var(--pg-text)]"
            />
          </div>
          <div>
            <Button type="submit" disabled={loading || registering || pathInput.trim().length === 0}>
              {registering ? t('registeringWorkspace') : t('registerWorkspace')}
            </Button>
          </div>
        </form>

        <div className="border-t border-[var(--pg-border)] pt-4">
          <h3 className="text-xs font-semibold text-[var(--pg-text-muted)]">
            {t('workspacesTitle')}
          </h3>
          {!loading && workspaces.length === 0 ? (
            <p className="mt-2 text-sm text-[var(--pg-text-muted)]">{t('workspacesEmpty')}</p>
          ) : null}
          {workspaces.length > 0 ? (
            <ul className="mt-2 flex flex-col gap-2" aria-label={t('workspacesTitle')}>
              {workspaces.map((workspace) => (
                <li
                  key={workspace.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--pg-border)] px-3 py-2"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-[var(--pg-text)]">
                      {workspace.name}
                    </p>
                    <p
                      dir="ltr"
                      className="truncate text-xs text-[var(--pg-text-muted)]"
                      title={workspace.rootPath}
                    >
                      {workspace.rootPath}
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    onClick={() => void handleDelete(workspace.id)}
                    disabled={deletingId !== null}
                  >
                    {deletingId === workspace.id ? t('deletingWorkspace') : t('deleteWorkspace')}
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>

        <div className="border-t border-[var(--pg-border)] pt-4">
          <h3 className="text-xs font-semibold text-[var(--pg-text-muted)]">{t('bindTitle')}</h3>
          <p className="mt-1 text-xs text-[var(--pg-text-muted)]">{t('bindDescription')}</p>
          {!loading && sessions.length === 0 ? (
            <p className="mt-2 text-sm text-[var(--pg-text-muted)]">
              {t('noSessionsForWorkspace')}
            </p>
          ) : null}
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="pg-workspace-session"
                className="block text-xs font-medium text-[var(--pg-text-muted)]"
              >
                {t('sessionLabel')}
              </label>
              <select
                id="pg-workspace-session"
                value={selectedSessionId}
                onChange={(event) => {
                  setSelectedSessionId(event.target.value);
                  setBindingState(EMPTY_BINDING);
                  setError(null);
                  setNotice(null);
                }}
                disabled={loading || sessions.length === 0}
                className="mt-1 w-full rounded-md border border-[var(--pg-border)] bg-[var(--pg-background)] px-3 py-1.5 text-sm text-[var(--pg-text)]"
              >
                <option value="">{t('selectSessionForWorkspace')}</option>
                {sessions.map((session) => (
                  <option key={session.id} value={session.id}>
                    {session.title}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label
                htmlFor="pg-workspace-select"
                className="block text-xs font-medium text-[var(--pg-text-muted)]"
              >
                {t('workspaceLabel')}
              </label>
              <select
                id="pg-workspace-select"
                value={selectedWorkspaceId}
                onChange={(event) => {
                  setSelectedWorkspaceId(event.target.value);
                  setError(null);
                  setNotice(null);
                }}
                disabled={loading || workspaces.length === 0}
                className="mt-1 w-full rounded-md border border-[var(--pg-border)] bg-[var(--pg-background)] px-3 py-1.5 text-sm text-[var(--pg-text)]"
              >
                <option value="">{t('selectWorkspace')}</option>
                {workspaces.map((workspace) => (
                  <option key={workspace.id} value={workspace.id}>
                    {workspace.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              onClick={() => void handleBind()}
              disabled={
                bindingBusy ||
                selectedSessionId.length === 0 ||
                selectedWorkspaceId.length === 0
              }
            >
              {bindingBusy ? t('bindingWorkspace') : t('bindWorkspace')}
            </Button>
            <Button
              variant="ghost"
              onClick={() => void handleUnbind()}
              disabled={bindingBusy || bindingState.binding === null}
            >
              {t('unbindWorkspace')}
            </Button>
          </div>
          {selectedSessionId.length > 0 ? (
            <p className="mt-2 text-xs text-[var(--pg-text-muted)]">
              {bindingState.workspace
                ? `${t('boundTo')}: ${bindingState.workspace.name}`
                : t('notBound')}
            </p>
          ) : null}
        </div>

        {error ? (
          <p role="alert" className="text-sm text-[var(--pg-danger)]">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="text-sm text-[var(--pg-text-muted)]">
            {notice}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}
