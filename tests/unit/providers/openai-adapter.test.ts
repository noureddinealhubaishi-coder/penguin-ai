import { describe, expect, it, vi } from 'vitest';
import {
  createOpenAIProvider,
  OPENAI_CHAT_COMPLETIONS_URL,
  ProviderError,
  type ProviderTransport,
  type ProviderTransportRequest,
  type ProviderTransportResponse,
} from '@penguin/providers';

const DUMMY_KEY = 'sk-dummy-openai-test-value-12345';

interface RecordedTransport {
  readonly requests: ProviderTransportRequest[];
  readonly transport: ProviderTransport;
}

function recordingTransport(
  outcome: ProviderTransportResponse | (() => Promise<ProviderTransportResponse>),
): RecordedTransport {
  const requests: ProviderTransportRequest[] = [];
  return {
    requests,
    transport: async (request) => {
      requests.push(request);
      if (typeof outcome === 'function') {
        return outcome();
      }
      return outcome;
    },
  };
}

function jsonResponse(body: unknown, status = 200): ProviderTransportResponse {
  return { status, body: JSON.stringify(body) };
}

function textResponse(text: string, status = 200): ProviderTransportResponse {
  return {
    status,
    body: JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }] }),
  };
}

async function caughtError(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProviderError) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected the provider call to fail');
}

describe('openai adapter: request mapping', () => {
  it('sends the model, messages and tools to the official chat completions URL', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const record = recordingTransport(textResponse('Hello back'));
    const provider = createOpenAIProvider({
      model: 'test-model',
      apiKey: DUMMY_KEY,
      transport: record.transport,
    });

    const response = await provider.complete({
      sessionId: 'ses_1',
      messages: [
        { role: 'assistant', content: 'Earlier answer' },
        { role: 'user', content: 'Hi' },
      ],
      tools: [
        {
          name: 'echo',
          description: 'Echo text',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        },
      ],
    });

    expect(response).toEqual({ text: 'Hello back' });
    expect(record.requests).toHaveLength(1);
    const request = record.requests[0];
    expect(request?.url).toBe(OPENAI_CHAT_COMPLETIONS_URL);
    expect(request?.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(request?.method).toBe('POST');
    expect(request?.headers).toEqual({
      authorization: `Bearer ${DUMMY_KEY}`,
      'content-type': 'application/json',
      accept: 'application/json',
    });
    expect(JSON.parse(request?.body ?? '')).toEqual({
      model: 'test-model',
      messages: [
        { role: 'assistant', content: 'Earlier answer' },
        { role: 'user', content: 'Hi' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'echo',
            description: 'Echo text',
            parameters: { type: 'object', properties: { text: { type: 'string' } } },
          },
        },
      ],
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('maps assistant toolCalls and tool results to the OpenAI format', async () => {
    const record = recordingTransport(textResponse('Done'));
    const provider = createOpenAIProvider({
      model: 'test-model',
      apiKey: DUMMY_KEY,
      transport: record.transport,
    });

    await provider.complete({
      sessionId: 'ses_1',
      messages: [
        { role: 'user', content: 'Check the weather' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'call_1', name: 'weather', input: { city: 'Paris' } }],
        },
        {
          role: 'tool',
          content: '{"temp":20}',
          toolCallId: 'call_1',
          toolName: 'weather',
        },
      ],
      tools: [],
    });

    const body = JSON.parse(record.requests[0]?.body ?? '') as {
      messages: unknown[];
      tools?: unknown;
    };
    expect(body.messages).toEqual([
      { role: 'user', content: 'Check the weather' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'weather', arguments: '{"city":"Paris"}' },
          },
        ],
      },
      { role: 'tool', content: '{"temp":20}', tool_call_id: 'call_1' },
    ]);
    expect(body.tools).toBeUndefined();
  });

  it('keeps assistant text when it also has tool calls', async () => {
    const record = recordingTransport(textResponse('ok'));
    const provider = createOpenAIProvider({
      model: 'm',
      apiKey: DUMMY_KEY,
      transport: record.transport,
    });

    await provider.complete({
      sessionId: 'ses_1',
      messages: [
        {
          role: 'assistant',
          content: 'Checking now',
          toolCalls: [{ id: 'call_1', name: 'echo', input: {} }],
        },
      ],
      tools: [],
    });

    const body = JSON.parse(record.requests[0]?.body ?? '') as {
      messages: Array<{ content: string | null }>;
    };
    expect(body.messages[0]?.content).toBe('Checking now');
  });

  it('rejects a tool message without a toolCallId', async () => {
    const record = recordingTransport(textResponse('ok'));
    const provider = createOpenAIProvider({
      model: 'm',
      apiKey: DUMMY_KEY,
      transport: record.transport,
    });

    const error = await caughtError(
      provider.complete({
        sessionId: 'ses_1',
        messages: [{ role: 'tool', content: 'result' }],
        tools: [],
      }),
    );
    expect(error.code).toBe('configuration');
    expect(record.requests).toHaveLength(0);
  });
});

describe('openai adapter: response mapping', () => {
  it('maps plain text and multiple tool calls with parsed arguments', async () => {
    const record = recordingTransport(
      jsonResponse({
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Calling two tools',
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'echo', arguments: '{"text":"hi"}' },
                },
                {
                  id: 'call_2',
                  type: 'function',
                  function: { name: 'status', arguments: '' },
                },
              ],
            },
          },
        ],
      }),
    );
    const provider = createOpenAIProvider({
      model: 'm',
      apiKey: DUMMY_KEY,
      transport: record.transport,
    });

    const response = await provider.complete({
      sessionId: 'ses_1',
      messages: [{ role: 'user', content: 'Run tools' }],
      tools: [],
    });

    expect(response).toEqual({
      text: 'Calling two tools',
      toolCalls: [
        { id: 'call_1', name: 'echo', input: { text: 'hi' } },
        { id: 'call_2', name: 'status', input: {} },
      ],
    });
  });

  it('maps a single tool call with a null content field', async () => {
    const record = recordingTransport(
      jsonResponse({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'echo', arguments: '{"text":"one"}' },
                },
              ],
            },
          },
        ],
      }),
    );
    const provider = createOpenAIProvider({
      model: 'm',
      apiKey: DUMMY_KEY,
      transport: record.transport,
    });

    const response = await provider.complete({
      sessionId: 'ses_1',
      messages: [{ role: 'user', content: 'Run' }],
      tools: [],
    });

    expect(response).toEqual({
      text: '',
      toolCalls: [{ id: 'call_1', name: 'echo', input: { text: 'one' } }],
    });
  });

  it.each([
    ['not json', 'plain text invalid body'],
    ['missing choices', JSON.stringify({ choices: [] })],
    ['missing message', JSON.stringify({ choices: [{ finish_reason: 'stop' }] })],
    [
      'bad tool arguments',
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'echo', arguments: '{bad' } },
              ],
            },
          },
        ],
      }),
    ],
    [
      'empty answer',
      JSON.stringify({ choices: [{ message: { role: 'assistant', content: null } }] }),
    ],
  ])('maps an invalid response to invalid_response: %s', async (_name, body) => {
    const record = recordingTransport({ status: 200, body });
    const provider = createOpenAIProvider({
      model: 'm',
      apiKey: DUMMY_KEY,
      transport: record.transport,
    });

    const error = await caughtError(
      provider.complete({
        sessionId: 'ses_1',
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [],
      }),
    );
    expect(error.code).toBe('invalid_response');
    expect(error.message).not.toContain(DUMMY_KEY);
    expect(error.message).not.toContain('Authorization');
  });
});

describe('openai adapter: failure and abort mapping', () => {
  it.each([
    [401, 'invalid_key'],
    [403, 'invalid_key'],
    [429, 'rate_limit'],
    [500, 'http_error'],
    [503, 'http_error'],
  ])('maps HTTP %s to %s without leaking the key or request', async (status, code) => {
    const body = JSON.stringify({
      error: {
        code: 'upstream_error',
        message: `Provider rejected Bearer ${DUMMY_KEY} and echoed headers`,
      },
    });
    const record = recordingTransport({ status, body });
    const provider = createOpenAIProvider({
      model: 'm',
      apiKey: DUMMY_KEY,
      transport: record.transport,
    });

    const error = await caughtError(
      provider.complete({
        sessionId: 'ses_1',
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [],
      }),
    );

    expect(error.code).toBe(code);
    expect(error.status).toBe(status);
    expect(error.message).toContain(`HTTP ${status}`);
    expect(error.message).toContain('[redacted]');
    expect(error.message).not.toContain(DUMMY_KEY);
    expect(error.stack ?? '').not.toContain(DUMMY_KEY);
    expect(error.stack ?? '').not.toContain('authorization');
    expect(JSON.stringify(error)).not.toContain(DUMMY_KEY);
  });

  it('does not retry a failed request', async () => {
    let calls = 0;
    const transport: ProviderTransport = async () => {
      calls += 1;
      return { status: 500, body: '{}' };
    };
    const provider = createOpenAIProvider({
      model: 'm',
      apiKey: DUMMY_KEY,
      transport,
    });

    const error = await caughtError(provider.complete({ sessionId: 's', messages: [], tools: [] }));
    expect(error.code).toBe('http_error');
    expect(calls).toBe(1);
  });

  it('maps a network failure and redacts the key from the error text', async () => {
    const transport: ProviderTransport = async () => {
      throw new Error(`socket closed while sending Bearer ${DUMMY_KEY}`);
    };
    const provider = createOpenAIProvider({
      model: 'm',
      apiKey: DUMMY_KEY,
      transport,
    });

    const error = await caughtError(provider.complete({ sessionId: 's', messages: [], tools: [] }));
    expect(error.code).toBe('network');
    expect(error.message).toContain('[redacted]');
    expect(error.message).not.toContain(DUMMY_KEY);
  });

  it('maps a timeout to the timeout code', async () => {
    const transport: ProviderTransport = (request) =>
      new Promise((_resolve, reject) => {
        request.signal.addEventListener(
          'abort',
          () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          },
          { once: true },
        );
      });
    const provider = createOpenAIProvider({
      model: 'm',
      apiKey: DUMMY_KEY,
      timeoutMs: 10,
      transport,
    });

    const error = await caughtError(provider.complete({ sessionId: 's', messages: [], tools: [] }));
    expect(error.code).toBe('timeout');
    expect(error.message).toContain('timed out');
    expect(error.message).not.toContain(DUMMY_KEY);
  });

  it('maps a pre-aborted signal to cancelled without calling the transport', async () => {
    const record = recordingTransport(textResponse('never'));
    const provider = createOpenAIProvider({
      model: 'm',
      apiKey: DUMMY_KEY,
      transport: record.transport,
    });
    const controller = new AbortController();
    controller.abort();

    const error = await caughtError(
      provider.complete({
        sessionId: 's',
        messages: [],
        tools: [],
        signal: controller.signal,
      }),
    );
    expect(error.code).toBe('cancelled');
    expect(record.requests).toHaveLength(0);
  });

  it('maps an abort during the request to cancelled', async () => {
    const controller = new AbortController();
    const transport: ProviderTransport = (request) =>
      new Promise((_resolve, reject) => {
        request.signal.addEventListener(
          'abort',
          () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          },
          { once: true },
        );
      });
    const provider = createOpenAIProvider({
      model: 'm',
      apiKey: DUMMY_KEY,
      transport,
    });

    const pending = provider.complete({
      sessionId: 's',
      messages: [],
      tools: [],
      signal: controller.signal,
    });
    controller.abort();

    const error = await caughtError(pending);
    expect(error.code).toBe('cancelled');
    expect(error.message).not.toContain(DUMMY_KEY);
  });
});

describe('openai adapter: configuration and secret hygiene', () => {
  it('rejects an empty model, an empty key and an invalid timeout', () => {
    expect(() =>
      createOpenAIProvider({
        model: '  ',
        apiKey: DUMMY_KEY,
        transport: recordingTransport(textResponse('x')).transport,
      }),
    ).toThrow('OpenAI model must not be empty');
    expect(() =>
      createOpenAIProvider({
        model: 'm',
        apiKey: '  ',
        transport: recordingTransport(textResponse('x')).transport,
      }),
    ).toThrow('OpenAI API key must not be empty');
    expect(() => createOpenAIProvider({ model: 'm', apiKey: DUMMY_KEY, timeoutMs: 0 })).toThrow(
      'OpenAI timeout must be a positive number of milliseconds',
    );
  });

  it('never writes the key to console output on success or failure', async () => {
    const spies = [
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'info').mockImplementation(() => undefined),
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
      vi.spyOn(console, 'debug').mockImplementation(() => undefined),
    ];
    const successProvider = createOpenAIProvider({
      model: 'm',
      apiKey: DUMMY_KEY,
      transport: recordingTransport(textResponse('ok')).transport,
    });
    await successProvider.complete({ sessionId: 's', messages: [], tools: [] });

    const failingProvider = createOpenAIProvider({
      model: 'm',
      apiKey: DUMMY_KEY,
      transport: recordingTransport({
        status: 401,
        body: JSON.stringify({ error: { message: DUMMY_KEY } }),
      }).transport,
    });
    const error = await caughtError(
      failingProvider.complete({ sessionId: 's', messages: [], tools: [] }),
    );
    expect(error.message).not.toContain(DUMMY_KEY);
    expect(error.message).toContain('[redacted]');

    for (const spy of spies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(DUMMY_KEY);
    }
  });
});
