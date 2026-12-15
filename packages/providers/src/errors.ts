/** Stable error codes returned by every provider adapter. */
export type ProviderErrorCode =
  | 'invalid_key'
  | 'rate_limit'
  | 'timeout'
  | 'network'
  | 'invalid_response'
  | 'cancelled'
  | 'http_error'
  | 'configuration';

export const REDACTED = '[redacted]';

/**
 * Replaces every occurrence of a secret in text. Provider and proxy text passes through this
 * before it appears in an error message.
 */
export function redactSecret(text: string, secret: string): string {
  if (secret.length === 0) {
    return text;
  }
  return text.split(secret).join(REDACTED);
}

export interface ProviderErrorOptions {
  readonly status?: number;
  /** When set, every occurrence of the value is removed from the message. */
  readonly secret?: string;
}

/**
 * One error shape for all providers. The message is built from a status code and a generic
 * code, never from request headers or the whole response body. It never holds the API key.
 */
export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly status?: number;

  constructor(code: ProviderErrorCode, message: string, options: ProviderErrorOptions = {}) {
    super(options.secret ? redactSecret(message, options.secret) : message);
    this.name = 'ProviderError';
    this.code = code;
    if (options.status !== undefined) {
      this.status = options.status;
    }
  }
}
