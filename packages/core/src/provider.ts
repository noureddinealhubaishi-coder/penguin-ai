import type { SessionId, ToolDefinition } from './types.js';

/**
 * One message in the conversation a provider sees. It is provider neutral: no vendor field names
 * and no transport detail.
 */
export interface ProviderMessage {
  readonly role: 'user' | 'assistant' | 'tool';
  readonly content: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  /**
   * Tool calls the assistant asked for in this message. An assistant message with tool calls is
   * sent before the tool messages that answer it, because OpenAI needs that order. Optional, so
   * an old message or provider stays valid.
   */
  readonly toolCalls?: readonly ProviderToolCall[];
}

/** A tool call the provider asks the engine to run. */
export interface ProviderToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

export interface ProviderRequest {
  readonly sessionId: SessionId;
  readonly messages: readonly ProviderMessage[];
  readonly tools: readonly ToolDefinition[];
  readonly signal?: AbortSignal;
}

export interface ProviderResponse {
  readonly text: string;
  readonly toolCalls?: readonly ProviderToolCall[];
}

/**
 * A provider turns a conversation into one response. S2 defines the interface only: no
 * implementation makes a network call, and the engine never talks to a vendor directly.
 */
export interface Provider {
  readonly name: string;
  readonly complete: (request: ProviderRequest) => Promise<ProviderResponse>;
}
