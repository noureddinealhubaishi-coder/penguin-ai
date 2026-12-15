import { useEffect, useState } from 'react';
import { describeHostError } from '../errors.js';
import type { HostClient, HostProviderInfo } from '../host-client.js';
import { translate, type Language, type TranslationKey } from '../i18n.js';
import { Button } from '../primitives/button.js';
import { Panel } from '../primitives/panel.js';

export interface ProviderSettingsProps {
  readonly client?: HostClient;
  readonly language: Language;
}

function providerLabel(providerId: string): string {
  return providerId === 'openai' ? 'OpenAI' : providerId;
}

/**
 * Provider settings: choose the provider and model, and save or delete the API key through the
 * local host. The key goes only to the OS keychain route, is cleared from the input after save
 * and never triggers a provider call or validation request.
 */
export function ProviderSettings({ client, language }: ProviderSettingsProps) {
  const t = (key: TranslationKey): string => translate(language, key);
  const [providers, setProviders] = useState<readonly HostProviderInfo[]>([]);
  const [providerId, setProviderId] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [loading, setLoading] = useState(client !== undefined);
  const [savingSettings, setSavingSettings] = useState(false);
  const [savingKey, setSavingKey] = useState(false);
  const [deletingKey, setDeletingKey] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!client) {
      return;
    }
    let cancelled = false;
    client
      .listProviders()
      .then((data) => {
        if (cancelled) {
          return;
        }
        setProviders(data.providers);
        setProviderId((current) => {
          if (current && data.providers.some((provider) => provider.id === current)) {
            return current;
          }
          if (
            data.active.providerId &&
            data.providers.some((provider) => provider.id === data.active.providerId)
          ) {
            return data.active.providerId;
          }
          return data.providers[0]?.id ?? '';
        });
        setModel(data.active.model ?? '');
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

  if (!client) {
    return (
      <Panel title={t('settingsTitle')} description={t('settingsDescription')}>
        <p className="text-sm text-[var(--pg-text-muted)]">{t('connectRequired')}</p>
      </Panel>
    );
  }

  const selectedProvider = providers.find((provider) => provider.id === providerId);
  const configured = selectedProvider?.configured === true;

  async function handleSaveSettings(): Promise<void> {
    if (!client || savingSettings) {
      return;
    }
    const trimmedModel = model.trim();
    if (providerId.length === 0 || trimmedModel.length === 0) {
      setError(t('errorProviderConfig'));
      setNotice(null);
      return;
    }
    setSavingSettings(true);
    setError(null);
    setNotice(null);
    try {
      await client.setSetting('provider.id', providerId);
      await client.setSetting('provider.model', trimmedModel);
      setNotice(t('settingsSaved'));
    } catch (saveError) {
      setError(describeHostError(saveError, language));
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleSaveKey(): Promise<void> {
    if (!client || savingKey) {
      return;
    }
    const value = apiKey.trim();
    if (value.length === 0) {
      setError(t('keyRequired'));
      setNotice(null);
      return;
    }
    setSavingKey(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await client.setProviderKey(providerId, value);
      setProviders((current) =>
        current.map((provider) => (provider.id === updated.id ? updated : provider)),
      );
      setApiKey('');
      setNotice(t('keySaved'));
    } catch (saveError) {
      setError(describeHostError(saveError, language));
    } finally {
      setSavingKey(false);
    }
  }

  async function handleDeleteKey(): Promise<void> {
    if (!client || deletingKey) {
      return;
    }
    setDeletingKey(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await client.deleteProviderKey(providerId);
      setProviders((current) =>
        current.map((provider) => (provider.id === updated.id ? updated : provider)),
      );
      setApiKey('');
      setNotice(t('keyDeleted'));
    } catch (deleteError) {
      setError(describeHostError(deleteError, language));
    } finally {
      setDeletingKey(false);
    }
  }

  return (
    <Panel title={t('settingsTitle')} description={t('settingsDescription')}>
      <div className="flex flex-col gap-5">
        <p className="rounded-md border border-[var(--pg-border)] bg-[var(--pg-surface-muted)] px-3 py-2 text-xs text-[var(--pg-text-muted)]">
          {t('noProviderCall')}
        </p>

        {loading ? (
          <p role="status" className="text-sm text-[var(--pg-text-muted)]">
            {t('loadingProviders')}
          </p>
        ) : null}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="pg-provider-select"
              className="block text-xs font-medium text-[var(--pg-text-muted)]"
            >
              {t('providerLabel')}
            </label>
            <select
              id="pg-provider-select"
              value={providerId}
              onChange={(event) => {
                setProviderId(event.target.value);
                setError(null);
                setNotice(null);
              }}
              disabled={loading || providers.length === 0}
              className="mt-1 w-full rounded-md border border-[var(--pg-border)] bg-[var(--pg-background)] px-3 py-1.5 text-sm text-[var(--pg-text)]"
            >
              {providers.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {providerLabel(provider.id)}
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs text-[var(--pg-text-muted)]">
              {configured ? t('configured') : t('notConfigured')}
            </p>
          </div>

          <div>
            <label
              htmlFor="pg-model-input"
              className="block text-xs font-medium text-[var(--pg-text-muted)]"
            >
              {t('modelLabel')}
            </label>
            <input
              id="pg-model-input"
              dir="auto"
              value={model}
              onChange={(event) => {
                setModel(event.target.value);
                setError(null);
                setNotice(null);
              }}
              placeholder={t('modelPlaceholder')}
              disabled={loading}
              className="mt-1 w-full rounded-md border border-[var(--pg-border)] bg-[var(--pg-background)] px-3 py-1.5 text-sm text-[var(--pg-text)]"
            />
            <p className="mt-1 text-xs text-[var(--pg-text-muted)]">{t('modelHint')}</p>
          </div>
        </div>

        <div>
          <Button
            onClick={() => void handleSaveSettings()}
            disabled={
              loading || savingSettings || providerId.length === 0 || model.trim().length === 0
            }
          >
            {savingSettings ? t('savingProviderSettings') : t('saveProviderSettings')}
          </Button>
        </div>

        <div className="border-t border-[var(--pg-border)] pt-4">
          <label
            htmlFor="pg-api-key-input"
            className="block text-xs font-medium text-[var(--pg-text-muted)]"
          >
            {t('apiKeyLabel')}
          </label>
          <input
            id="pg-api-key-input"
            name="provider-api-key"
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(event) => {
              setApiKey(event.target.value);
              setError(null);
              setNotice(null);
            }}
            placeholder={t('apiKeyPlaceholder')}
            disabled={loading || savingKey || deletingKey}
            className="mt-1 w-full rounded-md border border-[var(--pg-border)] bg-[var(--pg-background)] px-3 py-1.5 text-sm text-[var(--pg-text)]"
          />
          <p className="mt-1 text-xs text-[var(--pg-text-muted)]">{t('keyNotShown')}</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              onClick={() => void handleSaveKey()}
              disabled={loading || savingKey || deletingKey}
            >
              {savingKey ? t('savingKey') : t('saveKey')}
            </Button>
            <Button
              variant="ghost"
              onClick={() => void handleDeleteKey()}
              disabled={loading || savingKey || deletingKey}
            >
              {deletingKey ? t('deletingKey') : t('deleteKey')}
            </Button>
          </div>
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
