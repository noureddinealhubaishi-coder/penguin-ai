/**
 * The HTTP boundary of a provider adapter. Tests inject a fake transport, so no unit test ever
 * uses global fetch or the network. The production transport uses the fetch built into Node 22.
 */
export interface ProviderTransportRequest {
  readonly url: string;
  readonly method: 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: AbortSignal;
}

export interface ProviderTransportResponse {
  readonly status: number;
  readonly body: string;
}

export type ProviderTransport = (
  request: ProviderTransportRequest,
) => Promise<ProviderTransportResponse>;

export type FetchLike = typeof fetch;

/** Wraps a fetch implementation into the small transport interface the adapter needs. */
export function createFetchTransport(fetchImpl: FetchLike = globalThis.fetch): ProviderTransport {
  return async (request) => {
    const response = await fetchImpl(request.url, {
      method: request.method,
      headers: { ...request.headers },
      body: request.body,
      signal: request.signal,
    });
    return { status: response.status, body: await response.text() };
  };
}
