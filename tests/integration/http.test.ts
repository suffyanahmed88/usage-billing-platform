import { Writable } from 'node:stream';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { GET as ready } from '@/app/api/health/ready/route';
import { getDeps } from '@/server/deps';
import { checkReadiness } from '@/server/health';
import { readJson } from '@/server/http/json';
import { apiKeyRoute, json, publicRoute, sessionRoute } from '@/server/http/route';
import { createLogger } from '@/server/logger';
import { createRedis } from '@/server/redis/client';

const deps = getDeps();
afterAll(async () => {
  await deps.db.destroy();
  await deps.redis.quit();
});

const context = { params: Promise.resolve({}) };
const post = (body: string, headers: Record<string, string> = {}) =>
  new Request('http://localhost:3200/api/test', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', ...headers },
  });

describe('error format', () => {
  const echo = publicRoute(async ({ request }) =>
    json(await readJson(request, z.strictObject({ unitPrice: z.string() }), 100)),
  );

  it('converts between snake_case and camelCase', async () => {
    const response = await echo(post('{"unit_price":"1"}'), context);
    expect(await response.json()).toEqual({ unit_price: '1' });
  });

  it('reports validation problems with paths as the client sent them', async () => {
    const response = await echo(
      post('{"unit_price":1}', { 'x-request-id': 'client-id-1' }),
      context,
    );
    expect(response.status).toBe(422);
    expect(response.headers.get('content-type')).toBe('application/problem+json');
    expect(response.headers.get('x-request-id')).toBe('client-id-1');
    expect(await response.json()).toMatchObject({
      code: 'validation_failed',
      request_id: 'client-id-1',
      issues: [{ path: 'unit_price' }],
    });
  });

  it.each([
    ['invalid_json', '{'],
    ['body_too_large', JSON.stringify({ unit_price: 'x'.repeat(200) })],
  ])('rejects with %s', async (code, body) => {
    expect(await (await echo(post(body), context)).json()).toMatchObject({ code });
  });

  it('hides the cause of unexpected errors', async () => {
    const broken = publicRoute(() => Promise.reject(new Error('secret table name')));
    const response = await broken(post('{}'), context);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('secret');
  });
});

describe('authentication guards', () => {
  const handler = vi.fn(() => Promise.resolve(json({})));

  it('rejects requests without credentials, or from another origin', async () => {
    const guarded = sessionRoute(handler);
    const sameOrigin = { origin: deps.env.APP_ORIGIN };
    expect((await guarded(post('{}', sameOrigin), context)).status).toBe(401);
    expect(
      (await guarded(post('{}', { ...sameOrigin, cookie: 'session=x' }), context)).status,
    ).toBe(401);
    expect((await guarded(post('{}', { origin: 'https://evil.example' }), context)).status).toBe(
      403,
    );
    expect((await guarded(post('{}'), context)).status).toBe(403);
    expect((await apiKeyRoute(handler)(post('{}'), context)).status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('health', () => {
  it('is ready when Postgres and Redis respond', async () => {
    const response = await ready(new Request('http://localhost:3200/api/health/ready'), context);
    expect(response.status).toBe(200);
  });

  it('is not ready when a dependency is down', async () => {
    const redis = createRedis('redis://localhost:1', () => undefined);
    const result = await checkReadiness({ db: deps.db, redis }, deps.logger);
    redis.disconnect();
    expect(result).toEqual({
      status: 'unavailable',
      checks: { database: 'ok', redis: 'unavailable' },
    });
  });
});

describe('logging', () => {
  it('drops database error details, which can quote personal data', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    const err = Object.assign(new Error('duplicate key'), {
      code: '23505',
      detail: 'Key (email)=(person@example.test) already exists.',
    });
    createLogger('info', 'web', sink).error({ err }, 'request failed');
    expect(lines.join('')).toContain('23505');
    expect(lines.join('')).not.toContain('person@example.test');
  });
});
