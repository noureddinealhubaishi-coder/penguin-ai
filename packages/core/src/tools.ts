import type { ApprovalDecision, ApprovalKind, SessionId, ToolDefinition } from './types.js';

/** Final state of an approval request. Only `approved` lets the action continue. */
export type ApprovalStatus = 'approved' | 'denied' | 'expired' | 'cancelled';

/**
 * A tool asks the host to approve one action. `summary` is the only text that may reach the
 * event stream; `details` stays host-side and is never emitted on `approval.requested`.
 */
export interface ApprovalRequest {
  readonly kind: ApprovalKind;
  readonly summary: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface ApprovalRequestContext {
  readonly sessionId: SessionId;
  readonly runId: string;
  readonly callId: string;
  readonly signal?: AbortSignal;
}

/** One opened approval request: its id and the promise that settles when it is resolved. */
export interface ApprovalTicket {
  readonly approvalId: string;
  readonly result: Promise<ApprovalStatus>;
}

/** The host hook that opens an approval request. The agent loop emits the events and waits. */
export type ApprovalResolver = (
  request: ApprovalRequest,
  context: ApprovalRequestContext,
) => ApprovalTicket;

export type RequestApproval = (request: ApprovalRequest) => Promise<ApprovalStatus>;

export interface ToolContext {
  readonly sessionId: SessionId;
  readonly runId: string;
  readonly turnId: string;
  /** The provider tool call id this tool invocation answers. */
  readonly callId: string;
  readonly signal?: AbortSignal;
  /**
   * Present only when the host wired an approval resolver into the agent loop. A tool that
   * needs approval with no coordinator must fail closed with its old direct block.
   */
  readonly requestApproval?: RequestApproval;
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

/** Re-exported so tool authors can name the approval decision without a second import. */
export type { ApprovalDecision, ApprovalKind };
