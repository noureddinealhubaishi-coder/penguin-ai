import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface TauriConfig {
  readonly app?: { readonly security?: { readonly csp?: string } };
}

const raw = readFileSync(
  new URL('../../apps/desktop/src-tauri/tauri.conf.json', import.meta.url),
  'utf8',
);
const config = JSON.parse(raw) as TauriConfig;
const csp = config.app?.security?.csp ?? '';

describe('desktop CSP', () => {
  it('allows only the local host for connect-src and keeps scripts local', () => {
    expect(csp).toContain("default-src 'self'");
    expect(csp).not.toContain("script-src 'unsafe-inline'");
    expect(csp).not.toContain("script-src 'unsafe-eval'");
    expect(csp).toContain("connect-src 'self' http://127.0.0.1:8787");
    expect(csp).not.toContain('connect-src *');
    expect(csp).not.toContain('https://api.openai.com');
    expect(csp).not.toContain('0.0.0.0');
  });
});
