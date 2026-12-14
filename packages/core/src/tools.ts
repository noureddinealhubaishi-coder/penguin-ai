import type { SessionId, ToolDefinition } from './types.js';

export interface ToolContext {
  readonly sessionId: SessionId;
  readonly runId: string;
  readonly turnId: string;
  readonly signal?: AbortSignal;
}

export interface ToolResult {
  readonly ok: boolean;
  readonly content: string;
}

/**
 * A tool is a tool definition plus a run function. S2 defines the interface only. No tool in the
 * repository executes generated code or touches the network.
 */
export interface Tool extends ToolDefinition {
  readonly run: (input: unknown, context: ToolContext) => Promise<ToolResult>;
}
