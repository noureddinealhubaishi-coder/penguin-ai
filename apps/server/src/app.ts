import type { SecretStore, SessionStore } from '@penguin/core';
import type { ProviderTransport } from '@penguin/providers';
import Fastify, { type FastifyInstance } from 'fastify';
import { createApprovalBroker, type ApprovalBroker } from './approvals/approval-broker.js';
import { registerEngineGuards } from './auth.js';
import { createProviderService, type ProviderService } from './providers/provider-service.js';
import { registerApprovalRoutes } from './routes-approvals.js';
import { registerProviderRoutes } from './routes-providers.js';
import { registerRunRoutes } from './routes-runs.js';
import { registerRoutes } from './routes.js';
import { registerWorkspaceRoutes } from './routes-workspaces.js';
import {
  createWorkspaceService,
  isWorkspaceStore,
  type WorkspaceService,
} from './workspaces/workspace-service.js';

const ENGINE_SERVICE_NAME = 'penguin-engine';
const ENGINE_PHASE = 'S1';

export const healthBody = {
  status: 'ok',
  service: ENGINE_SERVICE_NAME,
  phase: ENGINE_PHASE,
} as const;

export interface BuildServerOptions {
  readonly logger?: boolean;
  /** When the store is set, the session, message and settings routes are registered. */
  readonly store?: SessionStore;
  /** When both store and secret store are set, the provider routes are registered. */
  readonly secretStore?: SecretStore;
  /** Injectable provider service for tests; production builds it from store and secret store. */
  readonly providerService?: ProviderService;
  /** Injectable provider HTTP transport for run bridge tests. */
  readonly providerTransport?: ProviderTransport;
  /** Injectable approval broker; production creates one in-memory broker per server. */
  readonly approvalBroker?: ApprovalBroker;
  /**
   * Local authentication token. When set, every data route requires `Authorization: Bearer`.
   * The production entry always sets one. Existing S1-S3 route tests omit it.
   */
  readonly authToken?: string;
}

/**
 * Builds the engine host: local access guards, the health route, the local store routes, the
 * provider routes and the conversation run bridge.
 */
export function buildServer(options: BuildServerOptions = {}): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });

  registerEngineGuards(app, options.authToken);

  app.get('/health', async (_request, reply) => {
    return reply.header('cache-control', 'no-store').code(200).send(healthBody);
  });

  if (options.store) {
    registerRoutes(app, options.store);
    let workspaceService: WorkspaceService | undefined;
    if (isWorkspaceStore(options.store)) {
      workspaceService = createWorkspaceService({ store: options.store });
      registerWorkspaceRoutes(app, workspaceService);
    }
    const providerService =
      options.providerService ??
      (options.secretStore
        ? createProviderService({ store: options.store, secretStore: options.secretStore })
        : undefined);
    if (providerService) {
      const approvalBroker = options.approvalBroker ?? createApprovalBroker();
      app.addHook('onClose', async () => {
        approvalBroker.cancelAll();
      });
      registerProviderRoutes(app, providerService);
      registerApprovalRoutes(app, { store: options.store, broker: approvalBroker });
      registerRunRoutes(app, {
        store: options.store,
        providerService,
        approvalBroker,
        ...(workspaceService ? { workspaceService } : {}),
        ...(options.providerTransport ? { providerTransport: options.providerTransport } : {}),
      });
    }
  }

  return app;
}
