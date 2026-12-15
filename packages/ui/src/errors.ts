import { HostClientError } from './host-client.js';
import { translate, type Language } from './i18n.js';

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

/** Turns a host error into a clear local message. It never includes a token or a key. */
export function describeHostError(error: unknown, language: Language): string {
  if (error instanceof HostClientError) {
    switch (error.code) {
      case 'auth.required':
        return translate(language, 'errorAuth');
      case 'host.unreachable':
      case 'host.unavailable':
        return translate(language, 'errorUnreachable');
      case 'origin.not_allowed':
        return translate(language, 'errorOrigin');
      case 'run.in_progress':
        return translate(language, 'errorRunInProgress');
      case 'provider.configuration':
        return translate(language, 'errorProviderConfig');
      case 'provider.invalid_key':
        return translate(language, 'errorProviderKey');
      case 'provider.rate_limit':
        return translate(language, 'errorProviderLimit');
      case 'provider.timeout':
        return translate(language, 'errorProviderTimeout');
      case 'provider.network':
        return translate(language, 'errorProviderNetwork');
      case 'provider.http_error':
        return translate(language, 'errorProviderHttp');
      case 'provider.error':
      case 'run.failed':
        return translate(language, 'errorRunFailed');
      case 'provider.failed':
        return translate(language, 'errorProviderUnavailable');
      case 'secret_store.unavailable':
      case 'secret_store.failed':
        return translate(language, 'errorSecretStore');
      case 'store.failed':
        return translate(language, 'errorStore');
      default:
        return error.message.length > 0 ? error.message : translate(language, 'errorGeneric');
    }
  }
  return translate(language, 'errorGeneric');
}
