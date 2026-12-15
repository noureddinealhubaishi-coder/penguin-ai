import type { Provider, ProviderRequest, ProviderResponse } from '@penguin/core';
import { ProviderError, redactSecret } from '../errors.js';
import { mapMessages, mapResponse, mapTools } from './map.js';
import { createFetchTransport, type ProviderTransport } from './transport.js';

export const OPENAI_PROVIDER_ID = 'openai';
export const OPENAI_CHAT_COMPLETIONS_URL = 'https://api.openai.com/v1/chat/completions';
export const DEFAULT_OPENAI_TIMEOUT_MS = 60_000;

export interface OpenAIProviderOptions {
  readonly model: string;
  readonly apiKey: string;
  readonly timeoutMs?: number;
  /** Injectable HTTP layer. Tests pass a fake transport. */
  readonly transport?: ProviderTransport;
}

interface ProviderErrorDetail {
  readonly code?: string;
  readonly message?: string;
}

function readErrorDetail(body: string): ProviderErrorDetail {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  const error = (parsed as Record<string, unknown>)['error'];
  if (typeof error !== 'object' || error === null || Array.isArray(error)) {
    return {};
  }
  const record = error as Record<string, unknown>;
  const code = typeof record['code'] === 'string' ? record['code'] : undefined;
  const type = typeof record['type'] === 'string' ? record['type'] : undefined;
  const message = typeof record['message'] === 'string' ? record['message'] : undefined;
  return {
    ...((code ?? type) ? { code: code ?? type } : {}),
    ...(message ? { message } : {}),
  };
}

function mapHttpError(status: number, body: string, apiKey: string): ProviderError {
  const detail = readErrorDetail(body);
  const code =
    status === 401 || status === 403 ? 'invalid_key' : status === 429 ? 'rate_limit' : 'http_error';
  const parts = [detail.code, detail.message].filter((part): part is string => Boolean(part));
  const suffix = parts.length > 0 ? `: ${parts.join(' - ')}` : '';
  const raw = `OpenAI request failed with HTTP ${status}${suffix}`;
  const message = redactSecret(raw, apiKey).slice(0, 500);
  return new ProviderError(code, message, { status, secret: apiKey });
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  return (error as { name?: unknown }).name === 'AbortError';
}

/**
 * Creates the OpenAI provider. The model comes from the caller: the adapter has no default paid
 * model. There is no automatic retry, so a paid request is never sent twice by accident.
 */
export function createOpenAIProvider(options: OpenAIProviderOptions): Provider {
  const model = options.model.trim();
  if (model.length === 0) {
    throw new ProviderError('configuration', 'OpenAI model must not be empty');
  }
  if (options.apiKey.trim().length === 0) {
    throw new ProviderError('invalid_key', 'OpenAI API key must not be empty');
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_OPENAI_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new ProviderError(
      'configuration',
      'OpenAI timeout must be a positive number of milliseconds',
    );
  }
  const apiKey = options.apiKey;
  const transport = options.transport ?? createFetchTransport();

  async function complete(request: ProviderRequest): Promise<ProviderResponse> {
    if (request.signal?.aborted) {
      throw new ProviderError('cancelled', 'OpenAI request was cancelled', { secret: apiKey });
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const externalSignal = request.signal;
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const body = {
        model,
        messages: mapMessages(request.messages),
        ...(request.tools.length > 0 ? { tools: mapTools(request.tools) } : {}),
      };
      const response = await transport({
        url: OPENAI_CHAT_COMPLETIONS_URL,
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (response.status < 200 || response.status >= 300) {
        throw mapHttpError(response.status, response.body, apiKey);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(response.body);
      } catch {
        throw new ProviderError('invalid_response', 'OpenAI response is not valid JSON', {
          secret: apiKey,
        });
      }
      return mapResponse(parsed);
    } catch (error) {
      if (error instanceof ProviderError) {
        throw error;
      }
      if (timedOut) {
        throw new ProviderError('timeout', `OpenAI request timed out after ${timeoutMs} ms`, {
          secret: apiKey,
        });
      }
      if (externalSignal?.aborted || isAbortError(error)) {
        throw new ProviderError('cancelled', 'OpenAI request was cancelled', { secret: apiKey });
      }
      const detail =
        error instanceof Error ? error.message : typeof error === 'string' ? error : '';
      const message =
        detail.length > 0
          ? `OpenAI network request failed: ${redactSecret(detail, apiKey)}`
          : 'OpenAI network request failed';
      throw new ProviderError('network', message, { secret: apiKey });
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  return { name: OPENAI_PROVIDER_ID, complete };
}
