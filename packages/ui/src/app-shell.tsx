import { useLayoutEffect, useState, type FormEvent } from 'react';
import { describeHostError } from './errors.js';
import { createHostClient, type HostClient } from './host-client.js';
import {
  applyLanguage,
  readInitialLanguage,
  storeLanguage,
  translate,
  type Language,
  type TranslationKey,
} from './i18n.js';
import { AppBar } from './primitives/app-bar.js';
import { Button } from './primitives/button.js';
import { ChatScreen } from './screens/chat-screen.js';
import { ProviderSettings } from './screens/provider-settings.js';
import { WorkspaceSettings } from './screens/workspace-settings.js';
import { applyTheme, readInitialTheme, storeTheme } from './theme.js';
import type { ThemeName } from './tokens.js';

const PRODUCT_NAME = 'PENGUIN AI';
const PRODUCT_VERSION = '0.1.0';

function getLocalStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export interface AppShellProps {
  /** Injectable host client. When omitted, the shell asks for the local auth token. */
  readonly client?: HostClient;
}

type Screen = 'chat' | 'workspace' | 'settings';

export function AppShell({ client }: AppShellProps = {}) {
  const storage = getLocalStorage();
  const [theme, setTheme] = useState<ThemeName>(() => readInitialTheme(storage));
  const [language, setLanguage] = useState<Language>(() => readInitialLanguage(storage));
  const [screen, setScreen] = useState<Screen>('chat');
  const [connectedClient, setConnectedClient] = useState<HostClient | undefined>(undefined);
  const [tokenInput, setTokenInput] = useState('');
  const [connectionError, setConnectionError] = useState<string | null>(null);

  useLayoutEffect(() => {
    applyTheme(theme, document.documentElement);
  }, [theme]);

  useLayoutEffect(() => {
    applyLanguage(language, document.documentElement);
  }, [language]);

  const t = (key: TranslationKey): string => translate(language, key);
  const activeClient = client ?? connectedClient;

  function toggleTheme(): void {
    const next: ThemeName = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    applyTheme(next, document.documentElement);
    storeTheme(next, storage);
  }

  function toggleLanguage(): void {
    const next: Language = language === 'ar' ? 'en' : 'ar';
    setLanguage(next);
    applyLanguage(next, document.documentElement);
    storeLanguage(next, storage);
  }

  function handleConnect(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const token = tokenInput.trim();
    if (token.length === 0) {
      return;
    }
    try {
      const next = createHostClient({ token });
      setConnectedClient(next);
      setTokenInput('');
      setConnectionError(null);
    } catch (error) {
      setConnectionError(describeHostError(error, language));
    }
  }

  const nextThemeLabel = theme === 'dark' ? t('themeDark') : t('themeLight');

  return (
    <div className="flex h-full min-h-screen flex-col bg-[var(--pg-background)] text-[var(--pg-text)]">
      <AppBar
        productName={PRODUCT_NAME}
        tagline={t('productTagline')}
        phaseLabel={t('phaseLabel')}
        actions={
          <>
            <Button
              variant={screen === 'chat' ? 'primary' : 'ghost'}
              aria-pressed={screen === 'chat'}
              onClick={() => setScreen('chat')}
            >
              {t('navChat')}
            </Button>
            <Button
              variant={screen === 'workspace' ? 'primary' : 'ghost'}
              aria-pressed={screen === 'workspace'}
              onClick={() => setScreen('workspace')}
            >
              {t('navWorkspace')}
            </Button>
            <Button
              variant={screen === 'settings' ? 'primary' : 'ghost'}
              aria-pressed={screen === 'settings'}
              onClick={() => setScreen('settings')}
            >
              {t('navSettings')}
            </Button>
            <Button variant="ghost" onClick={toggleLanguage} aria-label={t('switchLanguageLabel')}>
              {t('switchLanguage')}
            </Button>
            <Button
              variant="ghost"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? t('switchToLightTheme') : t('switchToDarkTheme')}
              aria-pressed={theme === 'dark'}
            >
              <span
                aria-hidden="true"
                className="inline-block h-2.5 w-2.5 rounded-full bg-[var(--pg-accent)]"
              />
              <span>{nextThemeLabel}</span>
            </Button>
          </>
        }
      />

      <main className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col gap-4 overflow-y-auto px-4 py-4">
        {!activeClient ? (
          <section
            aria-label={t('connectionTitle')}
            className="rounded-lg border border-[var(--pg-border)] bg-[var(--pg-surface)] p-4"
          >
            <h2 className="text-sm font-semibold text-[var(--pg-text)]">{t('connectionTitle')}</h2>
            <p className="mt-1 text-xs text-[var(--pg-text-muted)]">{t('connectionDescription')}</p>
            <form
              onSubmit={handleConnect}
              className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end"
            >
              <div className="min-w-0 flex-1">
                <label
                  htmlFor="pg-local-token"
                  className="block text-xs font-medium text-[var(--pg-text-muted)]"
                >
                  {t('tokenLabel')}
                </label>
                <input
                  id="pg-local-token"
                  name="local-auth-token"
                  type="password"
                  autoComplete="off"
                  value={tokenInput}
                  onChange={(event) => setTokenInput(event.target.value)}
                  className="mt-1 w-full rounded-md border border-[var(--pg-border)] bg-[var(--pg-background)] px-3 py-1.5 text-sm text-[var(--pg-text)]"
                />
              </div>
              <Button type="submit" disabled={tokenInput.trim().length === 0}>
                {t('connect')}
              </Button>
            </form>
            {connectionError ? (
              <p role="alert" className="mt-2 text-sm text-[var(--pg-danger)]">
                {connectionError}
              </p>
            ) : null}
          </section>
        ) : null}

        {screen === 'chat' ? (
          <ChatScreen
            key={activeClient ? 'connected' : 'disconnected'}
            client={activeClient}
            language={language}
          />
        ) : screen === 'workspace' ? (
          <WorkspaceSettings
            key={activeClient ? 'workspace-connected' : 'workspace-disconnected'}
            client={activeClient}
            language={language}
          />
        ) : (
          <ProviderSettings
            key={activeClient ? 'settings-connected' : 'settings-disconnected'}
            client={activeClient}
            language={language}
          />
        )}
      </main>

      <footer className="shrink-0 border-t border-[var(--pg-border)] bg-[var(--pg-surface)] px-4 py-2 text-[11px] text-[var(--pg-text-muted)]">
        {PRODUCT_NAME} · version {PRODUCT_VERSION} · {t('footer')}
      </footer>
    </div>
  );
}
