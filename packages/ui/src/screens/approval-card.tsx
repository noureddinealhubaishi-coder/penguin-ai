import { useEffect, useState } from 'react';
import { describeHostError } from '../errors.js';
import {
  HostClientError,
  type HostApproval,
  type HostApprovalDecision,
  type HostClient,
} from '../host-client.js';
import { translate, type Language, type TranslationKey } from '../i18n.js';
import { Button } from '../primitives/button.js';

export interface ApprovalCardProps {
  readonly client: HostClient;
  readonly sessionId: string;
  readonly language: Language;
  readonly approvalId: string;
  readonly runId?: string;
  readonly kind?: string;
  readonly summary?: string;
  readonly resolvedDecision?: HostApprovalDecision;
}

type DisplayStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';

function statusKey(status: DisplayStatus): TranslationKey {
  if (status === 'approved') {
    return 'approvalApproved';
  }
  if (status === 'denied') {
    return 'approvalDenied';
  }
  if (status === 'expired') {
    return 'approvalExpired';
  }
  if (status === 'cancelled') {
    return 'approvalCancelled';
  }
  return 'approvalPending';
}

/**
 * One approval request in the chat. It loads the request details out of band, shows the tool,
 * action, path, reason and countdown, and sends exactly one decision. It never shows file
 * content and no new run starts from this card.
 */
export function ApprovalCard({
  client,
  sessionId,
  language,
  approvalId,
  resolvedDecision,
}: ApprovalCardProps) {
  const t = (key: TranslationKey): string => translate(language, key);
  const [approval, setApproval] = useState<HostApproval | null>(null);
  const [loadError, setLoadError] = useState<{ readonly error: unknown } | null>(null);
  const [localDecision, setLocalDecision] = useState<HostApprovalDecision | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const [decisionError, setDecisionError] = useState<{ readonly error: unknown } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let cancelled = false;
    client
      .getApproval(sessionId, approvalId)
      .then((loaded) => {
        if (!cancelled) {
          setApproval(loaded);
          setLoadError(null);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLoadError({ error });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, sessionId, approvalId]);

  useEffect(() => {
    if (!approval) {
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [approval]);

  const effectiveDecision: HostApprovalDecision | undefined =
    localDecision ?? approval?.decision ?? resolvedDecision;

  let status: DisplayStatus = 'pending';
  if (effectiveDecision !== undefined) {
    status = effectiveDecision;
  } else if (approval && approval.status !== 'pending') {
    status = approval.status;
  }

  const expiresAtMs = approval ? Date.parse(approval.expiresAt) : Number.NaN;
  if (status === 'pending' && Number.isFinite(expiresAtMs) && now >= expiresAtMs) {
    status = 'expired';
  }
  const remainingSeconds =
    status === 'pending' && Number.isFinite(expiresAtMs)
      ? Math.max(1, Math.ceil((expiresAtMs - now) / 1000))
      : 0;
  const disabled = submitting || status !== 'pending';

  async function decide(decision: HostApprovalDecision): Promise<void> {
    if (submitting || status !== 'pending') {
      return;
    }
    setSubmitting(true);
    setDecisionError(null);
    try {
      const updated = await client.decideApproval(sessionId, approvalId, decision);
      setApproval((current) => (current ? { ...current, ...updated } : updated));
      setLocalDecision(decision);
    } catch (error: unknown) {
      if (error instanceof HostClientError && error.code === 'approval.already_resolved') {
        try {
          const fresh = await client.getApproval(sessionId, approvalId);
          setApproval(fresh);
          setLoadError(null);
          if (fresh.decision !== undefined) {
            setLocalDecision(fresh.decision);
          } else if (fresh.status === 'approved' || fresh.status === 'denied') {
            setLocalDecision(fresh.status);
          }
        } catch (refreshError: unknown) {
          setDecisionError({ error: refreshError });
        }
      } else {
        setDecisionError({ error });
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (!approval && !loadError) {
    return (
      <article
        dir="auto"
        className="rounded-md border border-[var(--pg-border)] bg-[var(--pg-background)] p-3 text-xs text-[var(--pg-text-muted)]"
      >
        <p role="status">{t('loadingMessages')}</p>
      </article>
    );
  }

  const actionText =
    approval?.action === 'read' ? t('approvalActionRead') : (approval?.action ?? '');
  const reasonText =
    approval?.reasonCode === 'sensitive_file'
      ? t('approvalReasonSensitive')
      : (approval?.reason ?? '');
  const summaryText = approval?.summary ?? '';

  return (
    <article
      data-approval-id={approvalId}
      dir="auto"
      className="flex flex-col gap-2 rounded-md border border-[var(--pg-border)] bg-[var(--pg-background)] p-3 text-xs text-[var(--pg-text)]"
    >
      {loadError ? (
        <p role="alert" className="text-[var(--pg-danger)]">
          {describeHostError(loadError.error, language)}
        </p>
      ) : null}

      {approval ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span dir="auto" className="font-mono font-medium">
              {approval.toolName}
            </span>
            <span className="text-[var(--pg-text-muted)]">{t(statusKey(status))}</span>
          </div>

          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1">
            <dt className="text-[var(--pg-text-muted)]">{t('approvalActionLabel')}</dt>
            <dd>{actionText}</dd>
            {approval.path !== undefined ? (
              <>
                <dt className="text-[var(--pg-text-muted)]">{t('approvalPathLabel')}</dt>
                <dd dir="auto" className="break-words font-mono">
                  {approval.path}
                </dd>
              </>
            ) : null}
            <dt className="text-[var(--pg-text-muted)]">{t('approvalReasonLabel')}</dt>
            <dd dir="auto">{reasonText}</dd>
          </dl>

          {summaryText.length > 0 ? (
            <p dir="auto" className="text-[var(--pg-text-muted)]">
              {summaryText}
            </p>
          ) : null}

          {status === 'pending' ? (
            <p role="status" className="text-[var(--pg-text-muted)]">
              {t('approvalExpiresIn').replace('{seconds}', String(remainingSeconds))}
            </p>
          ) : null}
        </>
      ) : null}

      {decisionError ? (
        <p role="alert" className="text-[var(--pg-danger)]">
          {decisionError.error !== undefined
            ? describeHostError(decisionError.error, language)
            : t('approvalError')}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          onClick={() => void decide('approved')}
          disabled={disabled}
          className="px-2 py-1 text-xs"
        >
          {t('approvalApprove')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          onClick={() => void decide('denied')}
          disabled={disabled}
          className="px-2 py-1 text-xs"
        >
          {t('approvalDeny')}
        </Button>
        {submitting ? (
          <span role="status" className="text-[var(--pg-text-muted)]">
            {t('approvalSubmitting')}
          </span>
        ) : null}
      </div>
    </article>
  );
}
