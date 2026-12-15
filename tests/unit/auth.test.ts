import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_ORIGINS,
  ENGINE_AUTH_TOKEN_ENV,
  ENGINE_HOST,
  generateLocalAuthToken,
  isAllowedOrigin,
  readBearerToken,
  resolveLocalAuthToken,
  tokensMatch,
} from '../../apps/server/src/auth';

describe('local auth helpers', () => {
  it('generates a 256-bit base64url token with the CSPRNG', () => {
    const first = generateLocalAuthToken();
    const second = generateLocalAuthToken();

    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first).not.toBe(second);
  });

  it('reads a configured token and generates an ephemeral one when it is missing', () => {
    expect(resolveLocalAuthToken({ [ENGINE_AUTH_TOKEN_ENV]: '  shared-local-token  ' })).toBe(
      'shared-local-token',
    );
    const generated = resolveLocalAuthToken({});
    expect(generated).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(resolveLocalAuthToken({ [ENGINE_AUTH_TOKEN_ENV]: '   ' })).not.toBe('   ');
  });

  it('compares tokens in constant time and rejects missing, shorter or different values', () => {
    const token = 'local-token-value';
    expect(tokensMatch(token, token)).toBe(true);
    expect(tokensMatch(token, undefined)).toBe(false);
    expect(tokensMatch(token, '')).toBe(false);
    expect(tokensMatch(token, 'local-token-valu')).toBe(false);
    expect(tokensMatch(token, 'local-token-value2')).toBe(false);
    expect(tokensMatch(token, 'LOCAL-TOKEN-VALUE')).toBe(false);
  });

  it('reads only a Bearer token', () => {
    expect(readBearerToken('Bearer abc123')).toBe('abc123');
    expect(readBearerToken('bearer abc123')).toBe('abc123');
    expect(readBearerToken('Basic abc123')).toBeUndefined();
    expect(readBearerToken('Bearer abc 123')).toBeUndefined();
    expect(readBearerToken(undefined)).toBeUndefined();
  });

  it('allows only the exact local UI origins', () => {
    expect(ALLOWED_ORIGINS).toEqual([
      'http://127.0.0.1:5173',
      'http://127.0.0.1:5174',
      'http://127.0.0.1:4173',
      'tauri://localhost',
      'http://tauri.localhost',
      'https://tauri.localhost',
    ]);
    expect(ALLOWED_ORIGINS).not.toContain('*');
    expect(isAllowedOrigin('http://127.0.0.1:5173')).toBe(true);
    expect(isAllowedOrigin('https://evil.example')).toBe(false);
    expect(isAllowedOrigin('http://127.0.0.1:8787')).toBe(false);
    expect(isAllowedOrigin('http://localhost:5173')).toBe(false);
  });

  it('pins the host to loopback and does not read a host override', () => {
    expect(ENGINE_HOST).toBe('127.0.0.1');
    const indexSource = readFileSync(
      new URL('../../apps/server/src/index.ts', import.meta.url),
      'utf8',
    );
    expect(indexSource).toContain('host: ENGINE_HOST');
    expect(indexSource).not.toContain('PENGUIN_ENGINE_HOST');
    expect(indexSource).not.toContain('0.0.0.0');
  });
});
