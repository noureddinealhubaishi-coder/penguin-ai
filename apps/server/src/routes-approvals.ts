import type { SessionStore } from '@penguin/core';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ApprovalBroker } from './approvals/approval-broker.js';

export interface ApprovalRoutesOptions {
  readonly store: SessionStore;
  readonly broker: ApprovalBroker;
}

function fail(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
): FastifyReply {
  return reply
    .header('cache-control', 'no-store')
    .code(statusCode)
    .send({ error: { code, message } });
}

/**
 * Registers the local approval routes. Details are served out of band so the S5.1
 * `approval.requested` event payload keeps its exact four fields. There is no PATCH route; the
 * existing local token, CORS allow-list and `127.0.0.1` binding apply unchanged.
 */
export function registerApprovalRoutes(app: FastifyInstance, options: ApprovalRoutesOptions): void {
  const store = options.store;
  const broker = options.broker;

  app.get<{ Params: { id: string; approvalId: string } }>(
    '/sessions/:id/approvals/:approvalId',
    async (request, reply) => {
      const session = store.getSession(request.params.id);
      if (!session) {
        return fail(reply, 404, 'session.not_found', `Session not found: ${request.params.id}`);
      }
      const approval = broker.get(session.id, request.params.approvalId);
      if (!approval) {
        return fail(reply, 404, 'approval.not_found', 'Approval request not found');
      }
      return reply.header('cache-control', 'no-store').code(200).send({ approval });
    },
  );

  app.post<{
    Params: { id: string; approvalId: string };
    Body: { decision?: unknown } | undefined;
  }>('/sessions/:id/approvals/:approvalId/decision', async (request, reply) => {
    const session = store.getSession(request.params.id);
    if (!session) {
      return fail(reply, 404, 'session.not_found', `Session not found: ${request.params.id}`);
    }
    const decision = request.body?.decision;
    if (decision !== 'approved' && decision !== 'denied') {
      return fail(
        reply,
        400,
        'approval.decision_invalid',
        'Approval decision must be approved or denied',
      );
    }
    const result = broker.decide(session.id, request.params.approvalId, decision);
    if (!result.ok) {
      if (result.code === 'approval.not_found') {
        return fail(reply, 404, result.code, 'Approval request not found');
      }
      return fail(reply, 409, result.code, 'The approval request was already resolved');
    }
    return reply.header('cache-control', 'no-store').code(200).send({ approval: result.approval });
  });
}
