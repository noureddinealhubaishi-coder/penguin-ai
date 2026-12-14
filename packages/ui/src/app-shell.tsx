import { useLayoutEffect, useState } from 'react';
import { AppBar } from './primitives/app-bar.js';
import { Button } from './primitives/button.js';
import { Panel } from './primitives/panel.js';
import { applyTheme, readInitialTheme, storeTheme } from './theme.js';
import type { ThemeName } from './tokens.js';

const PRODUCT_NAME = 'PENGUIN AI';
const PRODUCT_VERSION = '0.1.0';

interface StatusRow {
  readonly label: string;
  readonly detail: string;
  readonly state: 'present' | 'later';
}

const statusRows: readonly StatusRow[] = [
  {
    label: 'Desktop window',
    detail: 'Tauri 2 shell that loads this screen.',
    state: 'present',
  },
  {
    label: 'Browser shell',
    detail: 'The same screen, built by Vite for the browser.',
    state: 'present',
  },
  {
    label: 'Local engine host',
    detail: 'Fastify process. Health route only.',
    state: 'present',
  },
  {
    label: 'Engine contracts',
    detail: 'Event types, session model and an in-memory tool registry.',
    state: 'present',
  },
  {
    label: 'Conversations, agents, tools, providers',
    detail: 'Not started. These arrive in later phases.',
    state: 'later',
  },
];

function getLocalStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function AppShell() {
  const storage = getLocalStorage();
  const [theme, setTheme] = useState<ThemeName>(() => readInitialTheme(storage));

  useLayoutEffect(() => {
    applyTheme(theme, document.documentElement);
  }, [theme]);

  function toggleTheme() {
    const next: ThemeName = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    applyTheme(next, document.documentElement);
    storeTheme(next, storage);
  }

  const nextThemeLabel = theme === 'dark' ? 'light' : 'dark';

  return (
    <div className="flex h-full min-h-screen flex-col bg-[var(--pg-background)] text-[var(--pg-text)]">
      <AppBar
        productName={PRODUCT_NAME}
        tagline="Local-first AI workspace"
        phaseLabel="S1 · Foundation"
        actions={
          <Button
            variant="ghost"
            onClick={toggleTheme}
            aria-label={`Switch to ${nextThemeLabel} theme`}
            aria-pressed={theme === 'dark'}
          >
            <span
              aria-hidden="true"
              className="inline-block h-2.5 w-2.5 rounded-full bg-[var(--pg-accent)]"
            />
            <span className="capitalize">{theme}</span>
          </Button>
        }
      />

      <main className="mx-auto grid min-h-0 w-full max-w-6xl flex-1 grid-cols-1 items-start gap-4 overflow-y-auto px-4 py-3 lg:grid-cols-[280px_minmax(0,1fr)]">
        <Panel
          title="Sessions"
          description="Local conversation list."
          footer="Session storage is not part of S1."
        >
          <div className="rounded-md border border-dashed border-[var(--pg-border)] px-3 py-6 text-center">
            <p className="text-sm font-medium">No sessions yet</p>
            <p className="mt-1 text-xs text-[var(--pg-text-muted)]">
              Sessions will appear here after the engine phase.
            </p>
          </div>
        </Panel>

        <div className="flex min-w-0 flex-col gap-4">
          <Panel
            title="Foundation S1"
            description="What this build contains. No control here pretends to work."
          >
            <p className="text-[var(--pg-text-muted)]">
              This is the shell of PENGUIN AI. It runs locally, shows a real window and reuses one
              UI package in the desktop and browser builds.
            </p>
            <ul className="mt-4 divide-y divide-[var(--pg-border)]">
              {statusRows.map((row) => (
                <li key={row.label} className="flex items-start gap-3 py-3 first:pt-0 last:pb-0">
                  <span
                    aria-hidden="true"
                    className={
                      row.state === 'present'
                        ? 'mt-1.5 h-2 w-2 shrink-0 rounded-full bg-[var(--pg-accent)]'
                        : 'mt-1.5 h-2 w-2 shrink-0 rounded-full border border-[var(--pg-text-muted)]'
                    }
                  />
                  <div className="min-w-0">
                    <p className="font-medium">{row.label}</p>
                    <p className="text-xs text-[var(--pg-text-muted)]">{row.detail}</p>
                  </div>
                  <span className="ml-auto shrink-0 text-[11px] uppercase tracking-wide text-[var(--pg-text-muted)]">
                    {row.state === 'present' ? 'Present' : 'Later'}
                  </span>
                </li>
              ))}
            </ul>
          </Panel>

          <Panel
            title="Engine host"
            description="A separate local process. The shell does not call it in S1."
            footer="Start it with: pnpm dev:server"
          >
            <dl className="grid grid-cols-[120px_minmax(0,1fr)] gap-x-3 gap-y-2">
              <dt className="text-[var(--pg-text-muted)]">Address</dt>
              <dd className="pg-mono text-xs">127.0.0.1:8787</dd>
              <dt className="text-[var(--pg-text-muted)]">Health route</dt>
              <dd className="pg-mono text-xs">GET /health</dd>
              <dt className="text-[var(--pg-text-muted)]">Agent loop</dt>
              <dd className="pg-mono text-xs">not implemented in S1</dd>
            </dl>
          </Panel>
        </div>
      </main>

      <footer className="shrink-0 border-t border-[var(--pg-border)] bg-[var(--pg-surface)] px-4 py-2 text-[11px] text-[var(--pg-text-muted)]">
        {PRODUCT_NAME} · version {PRODUCT_VERSION} · runs locally · no telemetry
      </footer>
    </div>
  );
}
