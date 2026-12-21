export const DEFAULT_ENGINE_BASE_URL = 'http://127.0.0.1:8787';

export interface HostSession {
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
}

export interface HostMessage {
  readonly id: string;
  readonly sessionId: string;
  readonly role: 'user' | 'assistant' | 'tool';
  readonly text: string;
  readonly createdAt: string;
}

export interface HostProviderInfo {
  readonly id: string;
  readonly configured: boolean;
}

export interface HostActiveProviderSettings {
  readonly providerId: string | null;
  readonly model: string | null;
}

export interface HostProvidersResponse {
  readonly providers: readonly HostProviderInfo[];
  readonly active: HostActiveProviderSettings;
}

export interface HostWorkspace {
  readonly id: string;
  readonly name: string;
  readonly rootPath: string;
  readonly createdAt: string;
}

export interface HostSessionWorkspace {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly boundAt: string;
}

export interface HostSessionWorkspaceState {
  readonly binding: HostSessionWorkspace | null;
  readonly workspace: HostWorkspace | null;
}

export type HostApprovalKind = 'tool' | 'command';

export type HostApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';

export type HostApprovalDecision = 'approved' | 'denied';

export interface HostApproval {
  readonly approvalId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly kind: HostApprovalKind;
  readonly action: string;
  readonly path?: string;
  readonly reason: string;
  readonly reasonCode: string;
  readonly summary: string;
  readonly status: HostApprovalStatus;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly resolvedAt?: string;
  readonly decision?: HostApprovalDecision;
}

export interface HostRunError {
  readonly code: string;
  readonly message: string;
}

export interface HostRunEvent {
  readonly id: string;
  readonly sessionId: string;
  readonly timestamp: string;
  readonly type: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface HostRunCallbacks {
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: HostRunEvent) => void;
  readonly onError?: (error: HostRunError) => void;
}

export type HostFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface HostClientOptions {
  readonly baseUrl?: string;
  readonly token: string;
  /** Injectable fetch for tests. Production uses the built-in fetch. */
  readonly fetchImpl?: HostFetch;
}

export interface HostClient {
  readonly baseUrl: string;
  readonly listSessions: () => Promise<readonly HostSession[]>;
  readonly createSession: (title: string) => Promise<HostSession>;
  readonly getSession: (
    id: string,
  ) => Promise<{ readonly session: HostSession; readonly messages: readonly HostMessage[] }>;
  readonly listMessages: (id: string) => Promise<readonly HostMessage[]>;
  readonly run: (sessionId: string, text: string, callbacks?: HostRunCallbacks) => Promise<void>;
  readonly cancelRun: (sessionId: string) => Promise<{ readonly cancelled: boolean }>;
  readonly listProviders: () => Promise<HostProvidersResponse>;
  readonly setProviderKey: (providerId: string, apiKey: string) => Promise<HostProviderInfo>;
  readonly deleteProviderKey: (providerId: string) => Promise<HostProviderInfo>;
  readonly setSetting: (key: string, value: string) => Promise<void>;
  readonly listWorkspaces: () => Promise<readonly HostWorkspace[]>;
  readonly createWorkspace: (path: string, name?: string) => Promise<HostWorkspace>;
  readonly deleteWorkspace: (id: string) => Promise<{ readonly deleted: boolean }>;
  readonly getSessionWorkspace: (sessionId: string) => Promise<HostSessionWorkspaceState>;
  readonly bindSessionWorkspace: (
    sessionId: string,
    workspaceId: string,
  ) => Promise<{ readonly binding: HostSessionWorkspace; readonly workspace: HostWorkspace }>;
  readonly unbindSessionWorkspace: (sessionId: string) => Promise<{ readonly unbound: boolean }>;
  readonly getApproval: (sessionId: string, approvalId: string) => Promise<HostApproval>;
  readonly decideApproval: (
    sessionId: string,
    approvalId: string,
    decision: HostApprovalDecision,
  ) => Promise<HostApproval>;
}

/**
 * One typed host error. It holds a stable code and a safe message; the local auth token and the
 * provider key are never part of it.
 */
export class HostClientError extends Error {
  readonly code: string;
  readonly status: number | undefined;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = 'HostClientError';
    this.code = code;
    if (status !== undefined) {
      this.status = status;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

function normalizeBaseUrl(raw: string | undefined): string {
  const value = (raw ?? DEFAULT_ENGINE_BASE_URL).trim().replace(/\/+$/, '');
  if (value.length === 0) {
    throw new HostClientError('configuration', 'Engine base URL must not be empty');
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new HostClientError('configuration', 'Engine base URL is not valid');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HostClientError('configuration', 'Engine base URL must use http or https');
  }
  return value;
}

function readSession(value: unknown): HostSession {
  if (!isRecord(value)) {
    throw new HostClientError('host.invalid_response', 'Host returned an invalid session');
  }
  const { id, title, createdAt } = value;
  if (typeof id !== 'string' || typeof title !== 'string' || typeof createdAt !== 'string') {
    throw new HostClientError('host.invalid_response', 'Host returned an invalid session');
  }
  return { id, title, createdAt };
}

function readMessage(value: unknown): HostMessage {
  if (!isRecord(value)) {
    throw new HostClientError('host.invalid_response', 'Host returned an invalid message');
  }
  const { id, sessionId, role, text, createdAt } = value;
  if (
    typeof id !== 'string' ||
    typeof sessionId !== 'string' ||
    (role !== 'user' && role !== 'assistant' && role !== 'tool') ||
    typeof text !== 'string' ||
    typeof createdAt !== 'string'
  ) {
    throw new HostClientError('host.invalid_response', 'Host returned an invalid message');
  }
  return { id, sessionId, role, text, createdAt };
}

function readProvider(value: unknown): HostProviderInfo {
  if (
    !isRecord(value) ||
    typeof value['id'] !== 'string' ||
    typeof value['configured'] !== 'boolean'
  ) {
    throw new HostClientError('host.invalid_response', 'Host returned an invalid provider');
  }
  return { id: value['id'], configured: value['configured'] };
}

function readWorkspace(value: unknown): HostWorkspace {
  if (!isRecord(value)) {
    throw new HostClientError('host.invalid_response', 'Host returned an invalid workspace');
  }
  const { id, name, rootPath, createdAt } = value;
  if (
    typeof id !== 'string' ||
    typeof name !== 'string' ||
    typeof rootPath !== 'string' ||
    typeof createdAt !== 'string'
  ) {
    throw new HostClientError('host.invalid_response', 'Host returned an invalid workspace');
  }
  return { id, name, rootPath, createdAt };
}

function readSessionWorkspace(value: unknown): HostSessionWorkspace {
  if (!isRecord(value)) {
    throw new HostClientError(
      'host.invalid_response',
      'Host returned an invalid workspace binding',
    );
  }
  const { sessionId, workspaceId, boundAt } = value;
  if (
    typeof sessionId !== 'string' ||
    typeof workspaceId !== 'string' ||
    typeof boundAt !== 'string'
  ) {
    throw new HostClientError(
      'host.invalid_response',
      'Host returned an invalid workspace binding',
    );
  }
  return { sessionId, workspaceId, boundAt };
}

function isHostApprovalKind(value: unknown): value is HostApprovalKind {
  return value === 'tool' || value === 'command';
}

function isHostApprovalStatus(value: unknown): value is HostApprovalStatus {
  return (
    value === 'pending' ||
    value === 'approved' ||
    value === 'denied' ||
    value === 'expired' ||
    value === 'cancelled'
  );
}

function isHostApprovalDecision(value: unknown): value is HostApprovalDecision {
  return value === 'approved' || value === 'denied';
}

function readApproval(value: unknown): HostApproval {
  const invalid = (): HostClientError =>
    new HostClientError('host.invalid_response', 'Host returned an invalid approval');
  if (!isRecord(value)) {
    throw invalid();
  }
  const {
    approvalId,
    sessionId,
    runId,
    callId,
    toolName,
    kind,
    action,
    reason,
    reasonCode,
    summary,
    status,
    createdAt,
    expiresAt,
  } = value;
  if (
    typeof approvalId !== 'string' ||
    typeof sessionId !== 'string' ||
    typeof runId !== 'string' ||
    typeof callId !== 'string' ||
    typeof toolName !== 'string' ||
    !isHostApprovalKind(kind) ||
    typeof action !== 'string' ||
    typeof reason !== 'string' ||
    typeof reasonCode !== 'string' ||
    typeof summary !== 'string' ||
    !isHostApprovalStatus(status) ||
    typeof createdAt !== 'string' ||
    typeof expiresAt !== 'string'
  ) {
    throw invalid();
  }
  const path = value['path'];
  const resolvedAt = value['resolvedAt'];
  const decision = value['decision'];
  if (path !== undefined && typeof path !== 'string') {
    throw invalid();
  }
  if (resolvedAt !== undefined && typeof resolvedAt !== 'string') {
    throw invalid();
  }
  if (decision !== undefined && !isHostApprovalDecision(decision)) {
    throw invalid();
  }
  return {
    approvalId,
    sessionId,
    runId,
    callId,
    toolName,
    kind,
    action,
    ...(path !== undefined ? { path } : {}),
    reason,
    reasonCode,
    summary,
    status,
    createdAt,
    expiresAt,
    ...(resolvedAt !== undefined ? { resolvedAt } : {}),
    ...(decision !== undefined ? { decision } : {}),
  };
}

function isHostRunEvent(value: unknown): value is HostRunEvent {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['sessionId'] === 'string' &&
    typeof value['timestamp'] === 'string' &&
    typeof value['type'] === 'string' &&
    isRecord(value['payload'])
  );
}

function readErrorEnvelope(value: unknown): HostRunError | undefined {
  if (!isRecord(value) || !isRecord(value['error'])) {
    return undefined;
  }
  const code = value['error']['code'];
  const message = value['error']['message'];
  if (typeof code !== 'string' || code.length === 0) {
    return undefined;
  }
  return {
    code,
    message: typeof message === 'string' && message.length > 0 ? message : 'Local host error',
  };
}

/**
 * Creates the typed browser/desktop client for the local engine host. The token lives only in
 * this closure and is sent only in the `Authorization` header. There is no retry, no automatic
 * request and no browser storage.
 */
export function createHostClient(options: HostClientOptions): HostClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const token = options.token.trim();
  if (token.length === 0) {
    throw new HostClientError('auth.required', 'Local auth token must not be empty');
  }
  const availableFetch =
    options.fetchImpl ??
    (typeof globalThis.fetch === 'function'
      ? (input: string, init?: RequestInit) => globalThis.fetch(input, init)
      : undefined);
  if (!availableFetch) {
    throw new HostClientError('host.unavailable', 'Fetch is not available');
  }
  const fetchImpl: HostFetch = availableFetch;

  function redact(text: string): string {
    return text.split(token).join('[redacted]');
  }

  function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      authorization: `Bearer ${token}`,
      ...extra,
    };
  }

  async function send(path: string, init: RequestInit): Promise<Response> {
    try {
      return await fetchImpl(`${baseUrl}${path}`, init);
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      throw new HostClientError('host.unreachable', 'Local engine host is not reachable');
    }
  }

  async function errorFromResponse(response: Response): Promise<HostClientError> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await response.text()) as unknown;
    } catch {
      parsed = undefined;
    }
    const envelope = readErrorEnvelope(parsed);
    if (envelope) {
      return new HostClientError(envelope.code, redact(envelope.message), response.status);
    }
    return new HostClientError(
      'host.request_failed',
      `Local engine request failed with HTTP ${response.status}`,
      response.status,
    );
  }

  async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = authHeaders({
      accept: 'application/json',
      ...(typeof init.body === 'string' ? { 'content-type': 'application/json' } : {}),
    });
    const response = await send(path, { ...init, headers });
    if (!response.ok) {
      throw await errorFromResponse(response);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await response.text()) as unknown;
    } catch {
      throw new HostClientError(
        'host.invalid_response',
        'Local engine host returned an invalid response',
        response.status,
      );
    }
    return parsed as T;
  }

  async function consumeStream(response: Response, callbacks: HostRunCallbacks): Promise<void> {
    if (!response.body) {
      throw new HostClientError(
        'host.invalid_response',
        'Local engine host returned no event stream',
        response.status,
      );
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    function handleBlock(block: string): void {
      const trimmed = block.trim();
      if (trimmed.length === 0) {
        return;
      }
      let eventName = 'message';
      const dataLines: string[] = [];
      for (const line of trimmed.split('\n')) {
        if (line.startsWith(':')) {
          continue;
        }
        const separator = line.indexOf(':');
        const field = separator === -1 ? line : line.slice(0, separator);
        let value = separator === -1 ? '' : line.slice(separator + 1);
        if (value.startsWith(' ')) {
          value = value.slice(1);
        }
        if (field === 'event') {
          eventName = value;
        } else if (field === 'data') {
          dataLines.push(value);
        }
      }
      if (dataLines.length === 0) {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(dataLines.join('\n')) as unknown;
      } catch {
        throw new HostClientError('host.invalid_response', 'Host stream event is not valid JSON');
      }
      if (eventName === 'error') {
        const error = readErrorEnvelope(parsed) ?? {
          code: 'run.failed',
          message: 'Local run failed',
        };
        callbacks.onError?.({ code: error.code, message: redact(error.message) });
        return;
      }
      if (isHostRunEvent(parsed)) {
        callbacks.onEvent?.(parsed);
      }
    }

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          handleBlock(block);
          boundary = buffer.indexOf('\n\n');
        }
      }
      buffer += decoder.decode().replace(/\r\n/g, '\n');
      if (buffer.trim().length > 0) {
        handleBlock(buffer);
      }
    } catch (error) {
      if (error instanceof HostClientError || isAbortError(error)) {
        throw error;
      }
      throw new HostClientError('host.stream_failed', 'Local engine event stream failed');
    } finally {
      reader.releaseLock();
    }
  }

  return {
    baseUrl,
    async listSessions() {
      const body = await requestJson<unknown>('/sessions');
      if (!isRecord(body) || !Array.isArray(body['sessions'])) {
        throw new HostClientError('host.invalid_response', 'Host returned an invalid session list');
      }
      return body['sessions'].map(readSession);
    },
    async createSession(title) {
      const body = await requestJson<unknown>('/sessions', {
        method: 'POST',
        body: JSON.stringify({ title }),
      });
      if (!isRecord(body)) {
        throw new HostClientError('host.invalid_response', 'Host returned an invalid session');
      }
      return readSession(body['session']);
    },
    async getSession(id) {
      const body = await requestJson<unknown>(`/sessions/${encodeURIComponent(id)}`);
      if (!isRecord(body) || !Array.isArray(body['messages'])) {
        throw new HostClientError('host.invalid_response', 'Host returned an invalid session');
      }
      return {
        session: readSession(body['session']),
        messages: body['messages'].map(readMessage),
      };
    },
    async listMessages(id) {
      const body = await requestJson<unknown>(`/sessions/${encodeURIComponent(id)}/messages`);
      if (!isRecord(body) || !Array.isArray(body['messages'])) {
        throw new HostClientError('host.invalid_response', 'Host returned an invalid message list');
      }
      return body['messages'].map(readMessage);
    },
    async run(sessionId, text, callbacks = {}) {
      const response = await send(`/sessions/${encodeURIComponent(sessionId)}/runs`, {
        method: 'POST',
        headers: authHeaders({
          accept: 'text/event-stream',
          'content-type': 'application/json',
        }),
        body: JSON.stringify({ text }),
        ...(callbacks.signal ? { signal: callbacks.signal } : {}),
      });
      if (!response.ok) {
        throw await errorFromResponse(response);
      }
      await consumeStream(response, callbacks);
    },
    async cancelRun(sessionId) {
      const body = await requestJson<unknown>(
        `/sessions/${encodeURIComponent(sessionId)}/runs/cancel`,
        { method: 'POST' },
      );
      if (!isRecord(body) || typeof body['cancelled'] !== 'boolean') {
        throw new HostClientError(
          'host.invalid_response',
          'Host returned an invalid cancel result',
        );
      }
      return { cancelled: body['cancelled'] };
    },
    async listProviders() {
      const body = await requestJson<unknown>('/providers');
      if (
        !isRecord(body) ||
        !Array.isArray(body['providers']) ||
        !isRecord(body['active']) ||
        (body['active']['providerId'] !== null &&
          typeof body['active']['providerId'] !== 'string') ||
        (body['active']['model'] !== null && typeof body['active']['model'] !== 'string')
      ) {
        throw new HostClientError(
          'host.invalid_response',
          'Host returned an invalid provider list',
        );
      }
      return {
        providers: body['providers'].map(readProvider),
        active: {
          providerId: body['active']['providerId'] as string | null,
          model: body['active']['model'] as string | null,
        },
      };
    },
    async setProviderKey(providerId, apiKey) {
      const body = await requestJson<unknown>(`/providers/${encodeURIComponent(providerId)}/key`, {
        method: 'PUT',
        body: JSON.stringify({ key: apiKey }),
      });
      if (!isRecord(body)) {
        throw new HostClientError('host.invalid_response', 'Host returned an invalid provider');
      }
      return readProvider(body['provider']);
    },
    async deleteProviderKey(providerId) {
      const body = await requestJson<unknown>(`/providers/${encodeURIComponent(providerId)}/key`, {
        method: 'DELETE',
      });
      if (!isRecord(body)) {
        throw new HostClientError('host.invalid_response', 'Host returned an invalid provider');
      }
      return readProvider(body['provider']);
    },
    async setSetting(key, value) {
      await requestJson<unknown>(`/settings/${encodeURIComponent(key)}`, {
        method: 'PUT',
        body: JSON.stringify({ value }),
      });
    },
    async listWorkspaces() {
      const body = await requestJson<unknown>('/workspaces');
      if (!isRecord(body) || !Array.isArray(body['workspaces'])) {
        throw new HostClientError(
          'host.invalid_response',
          'Host returned an invalid workspace list',
        );
      }
      return body['workspaces'].map(readWorkspace);
    },
    async createWorkspace(path, name) {
      const payload = name && name.trim().length > 0 ? { path, name } : { path };
      const body = await requestJson<unknown>('/workspaces', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (!isRecord(body)) {
        throw new HostClientError('host.invalid_response', 'Host returned an invalid workspace');
      }
      return readWorkspace(body['workspace']);
    },
    async deleteWorkspace(id) {
      const body = await requestJson<unknown>(`/workspaces/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!isRecord(body) || typeof body['deleted'] !== 'boolean') {
        throw new HostClientError(
          'host.invalid_response',
          'Host returned an invalid workspace delete result',
        );
      }
      return { deleted: body['deleted'] };
    },
    async getSessionWorkspace(sessionId) {
      const body = await requestJson<unknown>(
        `/sessions/${encodeURIComponent(sessionId)}/workspace`,
      );
      if (!isRecord(body)) {
        throw new HostClientError(
          'host.invalid_response',
          'Host returned an invalid workspace binding',
        );
      }
      const binding = body['binding'] === null ? null : readSessionWorkspace(body['binding']);
      const workspace = body['workspace'] === null ? null : readWorkspace(body['workspace']);
      return { binding, workspace };
    },
    async bindSessionWorkspace(sessionId, workspaceId) {
      const body = await requestJson<unknown>(
        `/sessions/${encodeURIComponent(sessionId)}/workspace`,
        {
          method: 'PUT',
          body: JSON.stringify({ workspaceId }),
        },
      );
      if (!isRecord(body)) {
        throw new HostClientError(
          'host.invalid_response',
          'Host returned an invalid workspace binding',
        );
      }
      return {
        binding: readSessionWorkspace(body['binding']),
        workspace: readWorkspace(body['workspace']),
      };
    },
    async unbindSessionWorkspace(sessionId) {
      const body = await requestJson<unknown>(
        `/sessions/${encodeURIComponent(sessionId)}/workspace`,
        { method: 'DELETE' },
      );
      if (!isRecord(body) || typeof body['unbound'] !== 'boolean') {
        throw new HostClientError(
          'host.invalid_response',
          'Host returned an invalid workspace unbind result',
        );
      }
      return { unbound: body['unbound'] };
    },
    async getApproval(sessionId, approvalId) {
      const body = await requestJson<unknown>(
        `/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
      );
      if (!isRecord(body)) {
        throw new HostClientError('host.invalid_response', 'Host returned an invalid approval');
      }
      return readApproval(body['approval']);
    },
    async decideApproval(sessionId, approvalId, decision) {
      const body = await requestJson<unknown>(
        `/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}/decision`,
        {
          method: 'POST',
          body: JSON.stringify({ decision }),
        },
      );
      if (!isRecord(body)) {
        throw new HostClientError('host.invalid_response', 'Host returned an invalid approval');
      }
      return readApproval(body['approval']);
    },
  };
}
