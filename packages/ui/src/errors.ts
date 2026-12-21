import type { Language, TranslationKey } from './i18n.js';
import { translate } from './i18n.js';

const CODE_KEYS: Record<string, TranslationKey> = {
  'auth.required': 'errorAuth',
  'auth.invalid': 'errorAuth',
  'host.unreachable': 'errorUnreachable',
  'origin.forbidden': 'errorOrigin',
  'run.in_progress': 'errorRunInProgress',
  'provider.not_configured': 'errorProviderConfig',
  'provider.model_missing': 'errorProviderConfig',
  'secret.not_found': 'errorProviderKey',
  'secret.invalid': 'errorProviderKey',
  'provider.rate_limit': 'errorProviderLimit',
  'provider.timeout': 'errorProviderTimeout',
  'provider.network': 'errorProviderNetwork',
  'provider.http': 'errorProviderHttp',
  'provider.unavailable': 'errorProviderUnavailable',
  'secret_store.unavailable': 'errorSecretStore',
  'store.failed': 'errorStore',
  'run.failed': 'errorRunFailed',
  'workspace.path_required': 'errorWorkspacePathRequired',
  'workspace.already_registered': 'errorWorkspaceAlreadyRegistered',
  'workspace.not_found': 'errorWorkspaceNotFound',
  'workspace.path_absolute': 'errorWorkspacePathAbsolute',
  'workspace.path_traversal': 'errorWorkspacePathTraversal',
  'workspace.path_unc': 'errorWorkspacePathUnc',
  'workspace.path_nul': 'errorWorkspacePathNul',
  'workspace.path_symlink': 'errorWorkspacePathSymlink',
  'workspace.path_junction': 'errorWorkspacePathJunction',
  'workspace.path_unstable': 'errorWorkspacePathUnstable',
  'workspace.path_invalid': 'errorWorkspacePathInvalid',
  'workspace.root_invalid': 'errorWorkspaceRootInvalid',
  'workspace.root_missing': 'errorWorkspaceRootMissing',
  'session.not_found': 'errorSessionNotFound',
  'approval.not_found': 'errorApprovalNotFound',
  'approval.already_resolved': 'errorApprovalAlreadyResolved',
  'approval.decision_invalid': 'errorApprovalDecisionInvalid',
};

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/** Maps a host client or transport error to a short localised message; never shows raw text. */
export function describeHostError(error: unknown, language: Language): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
  if (typeof code === 'string' && code in CODE_KEYS) {
    return translate(language, CODE_KEYS[code] as TranslationKey);
  }
  return translate(language, 'errorGeneric');
}
