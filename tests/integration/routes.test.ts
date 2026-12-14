import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GET as listPlansRoute } from '@/app/api/v1/plans/route';
import { POST as signInRoute } from '@/app/api/v1/auth/sign-in/route';
import { POST as signOutRoute } from '@/app/api/v1/auth/sign-out/route';
import { GET as invoiceRoute } from '@/app/api/v1/invoices/[invoiceId]/route';
import { getDeps } from '@/server/deps';
import { createTenant, TEST_PASSWORD, type TestTenant } from '../support/app';

const deps = getDeps();
const origin = deps.env.APP_ORIGIN;
let tenant: TestTenant;
beforeAll(async () => {
  tenant = await createTenant(deps);
});
afterAll(async () => {
  await deps.db.destroy();
  await deps.redis.quit();
});

type RouteHandler = (
  request: Request,
  context: { params: Promise<Record<string, string>> },
) => Promise<Response> | Response;

const modules = import.meta.glob<Record<string, unknown>>('/src/app/api/**/route.ts', {
  eager: true,
});
const endpoints = Object.entries(modules).flatMap(([file, module]) =>
  ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].flatMap((method) =>
    typeof module[method] === 'function'
      ? [
          {
            name: `${method} ${file.slice('/src/app'.length, -'/route.ts'.length)}`,
            method,
            handler: module[method] as RouteHandler,
          },
        ]
      : [],
  ),
);
// Webhooks are authenticated by their signature, which payments.test.ts covers.
const PUBLIC = [
  'POST /api/webhooks/[provider]',
  'GET /api/health/live',
  'GET /api/health/ready',
  'POST /api/v1/auth/sign-in',
];

const params = Promise.resolve(
  Object.fromEntries(
    ['planId', 'customerId', 'subscriptionId', 'invoiceId', 'apiKeyId'].map((k) => [
      k,
      randomUUID(),
    ]),
  ),
);

describe('every endpoint', () => {
  it('is covered by this test', () => {
    expect(endpoints.length).toBeGreaterThan(PUBLIC.length);
    expect(endpoints.map((e) => e.name)).toEqual(expect.arrayContaining(PUBLIC));
  });

  it.each(endpoints.filter((e) => !PUBLIC.includes(e.name)))(
    '$name requires credentials',
    async ({ handler, method }) => {
      const response = await handler(
        new Request(`${origin}/api`, { method, headers: { origin } }),
        {
          params,
        },
      );
      expect(response.status).toBe(401);
    },
  );
});

describe('session flow over HTTP', () => {
  const context = { params: Promise.resolve({}) };
  const signIn = (password: string) =>
    signInRoute(
      new Request(`${origin}/api/v1/auth/sign-in`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ email: tenant.email, password }),
      }),
      context,
    );

  it('signs in with a protected cookie, reads data and signs out', async () => {
    const signedIn = await signIn(TEST_PASSWORD);
    const setCookie = signedIn.headers.get('set-cookie') ?? '';
    expect(signedIn.status).toBe(204);
    expect(setCookie).toMatch(/HttpOnly; SameSite=Lax/);

    const cookie = setCookie.split(';')[0] ?? '';
    const read = () =>
      listPlansRoute(new Request(`${origin}/api/v1/plans`, { headers: { cookie } }), context);
    expect(await (await read()).json()).toEqual({ items: [], next_cursor: null });

    const unknown = await invoiceRoute(new Request(`${origin}/api`, { headers: { cookie } }), {
      params: Promise.resolve({ invoiceId: 'not-a-uuid' }),
    });
    expect(unknown.status).toBe(404);

    const signOut = new Request(`${origin}/api`, { method: 'POST', headers: { cookie, origin } });
    expect((await signOutRoute(signOut, context)).status).toBe(204);
    expect((await read()).status).toBe(401);
  });

  it('rejects wrong passwords', async () => {
    const response = await signIn('wrong');
    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
  });
});
