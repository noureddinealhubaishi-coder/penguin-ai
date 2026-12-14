import { afterAll, describe, expect, it } from 'vitest';
import { buildServer, healthBody } from '../../apps/server/src/app';

const app = buildServer();

afterAll(async () => {
  await app.close();
});

describe('engine host', () => {
  it('serves GET /health with a 200 JSON health body', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      status: 'ok',
      service: 'penguin-engine',
      phase: 'S1',
    });
    expect(response.json()).toEqual(healthBody);
  });

  it('does not expose any other route', async () => {
    for (const url of ['/', '/agents', '/v1/chat/completions']) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode, url).toBe(404);
    }
  });
});
