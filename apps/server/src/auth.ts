import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';

/** The local host always binds to loopback. No environment variable changes this. */
export const ENGINE_HOST = '127.0.0.1';

export const ENGINE_AUTH_TOKEN_ENV = 'PENGUIN_ENGINE_TOKEN';

/** Local UI origins that may receive CORS headers. The list is exact, with no wildcard. */
export const ALLOWED_ORIGINS: readonly string[] = Object.freeze([
  'http://127.0.0.1:5173',
  'http://127.0.0.1:5174',
  'http://127.0.0.1:4173',
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);

const ALLOWED_METHODS = 'GET, POST, PUT, DELETE, OPTIONS';
const ALLOWED_HEADERS = 'authorization, content-type';

/** Generates a 256-bit random local token with the Node CSPRNG. */
export function generateLocalAuthToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Reads the shared local token from `PENGUIN_ENGINE_TOKEN`. When it is absent, returns a fresh
 * CSPRNG token. A generated token is never logged or written, so a UI without the shared value
 * fails closed until the owner sets one.
 */
export function resolveLocalAuthToken(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const configured = env[ENGINE_AUTH_TOKEN_ENV]?.trim();
  if (configured && configured.length > 0) {
    return configured;
  }
  return generateLocalAuthToken();
}

export function isAllowedOrigin(origin: string): boolean {
  return ALLOWED_ORIGINS.includes(origin);
}

/** Exact CORS headers for one allow-listed origin. */
export function corsHeaders(origin: string): Record<string, string> {
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': ALLOWED_METHODS,
    'access-control-allow-headers': ALLOWED_HEADERS,
    'access-control-max-age': '600',
    vary: 'Origin',
  };
}

function tokenDigest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Compares two tokens in constant time after hashing both to a fixed length. It never leaks the
 * expected token length through a fast length check.
 */
export function tokensMatch(expected: string, supplied: string | undefined): boolean {
  if (typeof supplied !== 'string' || supplied.length === 0) {
    return false;
  }
  return timingSafeEqual(tokenDigest(expected), tokenDigest(supplied));
}

export function readBearerToken(header: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== 'string') {
    return undefined;
  }
  const match = /^Bearer ([^\s]+)$/i.exec(raw.trim());
  return match?.[1];
}

function authError(reply: FastifyReply): FastifyReply {
  return reply
    .header('cache-control', 'no-store')
    .code(401)
    .send({ error: { code: 'auth.required', message: 'Missing or invalid local auth token' } });
}

/**
 * Adds CORS origin checks and local token authentication to every route. A CORS preflight from
 * an allow-listed origin is answered without a token because browsers do not send the
 * Authorization header on OPTIONS. Every data request requires the token when one is given.
 */
export function registerEngineGuards(app: FastifyInstance, authToken?: string): void {
  app.addHook('onRequest', async (request, reply) => {
    const origin = request.headers.origin;
    if (typeof origin === 'string') {
      if (!isAllowedOrigin(origin)) {
        return reply
          .header('cache-control', 'no-store')
          .code(403)
          .send({
            error: { code: 'origin.not_allowed', message: 'Request origin is not allowed' },
          });
      }
      reply.headers({ ...corsHeaders(origin), 'cache-control': 'no-store' });
    } else if (request.method === 'OPTIONS') {
      return reply
        .header('cache-control', 'no-store')
        .code(403)
        .send({
          error: { code: 'origin.not_allowed', message: 'Request origin is not allowed' },
        });
    }

    if (request.method === 'OPTIONS') {
      return reply.code(204).send();
    }

    if (authToken !== undefined) {
      const supplied = readBearerToken(request.headers.authorization);
      if (!tokensMatch(authToken, supplied)) {
        return authError(reply);
      }
    }
  });
}
