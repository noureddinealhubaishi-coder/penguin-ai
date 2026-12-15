import type {
  ProviderMessage,
  ProviderResponse,
  ProviderToolCall,
  ToolDefinition,
} from '@penguin/core';
import { ProviderError } from '../errors.js';

export interface OpenAIToolCall {
  readonly id: string;
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

export interface OpenAIMessage {
  readonly role: 'user' | 'assistant' | 'tool';
  readonly content: string | null;
  readonly tool_calls?: readonly OpenAIToolCall[];
  readonly tool_call_id?: string;
}

export interface OpenAITool {
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Readonly<Record<string, unknown>>;
  };
}

export function mapMessages(messages: readonly ProviderMessage[]): OpenAIMessage[] {
  return messages.map((message) => {
    if (message.role === 'assistant') {
      const toolCalls = message.toolCalls ?? [];
      if (toolCalls.length > 0) {
        return {
          role: 'assistant',
          content: message.content.length > 0 ? message.content : null,
          tool_calls: toolCalls.map((call) => ({
            id: call.id,
            type: 'function',
            function: {
              name: call.name,
              arguments: call.input === undefined ? '{}' : (JSON.stringify(call.input) ?? '{}'),
            },
          })),
        };
      }
      return { role: 'assistant', content: message.content };
    }
    if (message.role === 'tool') {
      if (!message.toolCallId || message.toolCallId.length === 0) {
        throw new ProviderError(
          'configuration',
          'A tool message must include the toolCallId of the call it answers',
        );
      }
      return {
        role: 'tool',
        content: message.content,
        tool_call_id: message.toolCallId,
      };
    }
    return { role: 'user', content: message.content };
  });
}

export function mapTools(tools: readonly ToolDefinition[]): OpenAITool[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidResponse(message: string): ProviderError {
  return new ProviderError('invalid_response', message);
}

function parseArguments(raw: unknown, index: number): unknown {
  if (raw === undefined || raw === null || raw === '') {
    return {};
  }
  if (typeof raw !== 'string') {
    throw invalidResponse(`OpenAI tool call ${index} has non-string arguments`);
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw invalidResponse(`OpenAI tool call ${index} arguments are not valid JSON`);
  }
}

/**
 * Maps one OpenAI chat completions response body to the provider-neutral response. Only shape
 * and generic messages are used in errors; the raw body is never copied into an error.
 */
export function mapResponse(body: unknown): ProviderResponse {
  if (!isRecord(body)) {
    throw invalidResponse('OpenAI response is not a JSON object');
  }
  const choices = body['choices'];
  if (!Array.isArray(choices) || choices.length === 0) {
    throw invalidResponse('OpenAI response has no choices');
  }
  const first = choices[0];
  if (!isRecord(first)) {
    throw invalidResponse('OpenAI response choice is not an object');
  }
  const message = first['message'];
  if (!isRecord(message)) {
    throw invalidResponse('OpenAI response has no message');
  }

  const rawContent = message['content'];
  if (rawContent !== undefined && rawContent !== null && typeof rawContent !== 'string') {
    throw invalidResponse('OpenAI response content is not text');
  }
  const text = typeof rawContent === 'string' ? rawContent : '';

  const rawToolCalls = message['tool_calls'];
  const toolCalls: ProviderToolCall[] = [];
  if (rawToolCalls !== undefined && rawToolCalls !== null) {
    if (!Array.isArray(rawToolCalls)) {
      throw invalidResponse('OpenAI response tool_calls is not an array');
    }
    rawToolCalls.forEach((rawCall, index) => {
      if (!isRecord(rawCall)) {
        throw invalidResponse(`OpenAI tool call ${index} is not an object`);
      }
      const id = rawCall['id'];
      if (typeof id !== 'string' || id.length === 0) {
        throw invalidResponse(`OpenAI tool call ${index} has no id`);
      }
      const fn = rawCall['function'];
      if (!isRecord(fn)) {
        throw invalidResponse(`OpenAI tool call ${index} has no function`);
      }
      const name = fn['name'];
      if (typeof name !== 'string' || name.length === 0) {
        throw invalidResponse(`OpenAI tool call ${index} has no function name`);
      }
      toolCalls.push({
        id,
        name,
        input: parseArguments(fn['arguments'], index),
      });
    });
  }

  if (text.length === 0 && toolCalls.length === 0) {
    throw invalidResponse('OpenAI response has no content or tool calls');
  }

  return toolCalls.length > 0 ? { text, toolCalls } : { text };
}
