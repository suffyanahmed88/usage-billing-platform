import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findSession, signIn } from '@/server/auth/sessions';
import { withTenant } from '@/server/db/tenant';
import { takeDevelopmentLink } from '@/server/portal/link-delivery';
import {
  countPortalSessions,
  endPortalSession,
  findPortalSession,
  redeemSignInLink,
  revokePortalAccess,
} from '@/server/portal/portal-sessions';
import {
  acceptLinkRequest,
  fulfilLinkRequest,
  requestLinkSchema,
  sendSignInLink,
} from '@/server/portal/sign-in-links';
import { createTestApp, TEST_PASSWORD } from '../support/app';
import { addCustomer, createBillingFixture, type BillingFixture } from '../support/billing';

const app = createTestApp({ PORTAL_LINK_RATE_LIMIT: 3 });
const { deps } = app;
const NOW = '2027-02-10T12:00:00Z';
let f: BillingFixture;
let email: string;

beforeEach(async () => {
  app.setNow(NOW);
  const { tenant, meterId } = await createBillingFixture(deps, '2027-02-01T00:00:00Z');
  email = `${randomUUID()}@example.test`;
  f = await addCustomer(deps, { tenant, meterId }, '2027-02-01T00:00:00Z', {
    name: 'portal-customer',
    plan: 'Portal',
    email,
  });
});
afterAll(() => app.close());

const code = (value: string) => expect.objectContaining({ code: value }) as Error;
const take = (fixture = f) => takeDevelopmentLink(deps, fixture.tenant.call, fixture.customerId);
const tokenOf = (url: string | null) => url?.split('#')[1] ?? '';
const newLink = async () => {
  await sendSignInLink(deps, f.tenant.call, f.customerId);
  return tokenOf(await take());
};
const redeem = (token: string) => redeemSignInLink(deps, randomUUID(), token);
const storedLinks = () =>
  deps.db
    .selectFrom('portal_sign_in_links')
    .selectAll()
    .where('customer_id', '=', f.customerId)
    .execute();

describe('sign-in links', () => {
  it('open a session for exactly the customer they were sent to', async () => {
    const { token } = await redeem(await newLink());
    expect(await findPortalSession(deps, token)).toEqual({
      organizationId: f.tenant.organizationId,
      customerId: f.customerId,
      customerName: 'Example Customer',
      organizationName: expect.stringContaining('Test') as string,
    });
  });

  it('work once, also when they are used many times at the same moment', async () => {
    const link = await newLink();
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => redeem(link)));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')?.reason).toEqual(
      code('invalid_sign_in_link'),
    );
    expect(await countPortalSessions(deps, f.tenant.call, f.customerId)).toBe(1);
  });

  it('expire after 15 minutes', async () => {
    const [early, late] = [await newLink(), await newLink()];
    app.setNow('2027-02-10T12:14:59Z');
    await redeem(early);
    app.setNow('2027-02-10T12:15:00Z');
    await expect(redeem(late)).rejects.toThrow(code('invalid_sign_in_link'));
    await newLink();
    expect(await storedLinks()).toHaveLength(1);
  });

  it('keep the token in the URL fragment and only its hash in the database', async () => {
    await sendSignInLink(deps, f.tenant.call, f.customerId);
    const url = new URL((await take()) ?? '');
    const token = url.hash.slice(1);
    expect(url.pathname + url.search).toBe('/portal/confirm');
    expect(token).toMatch(/^[\w-]{43}$/);
    const [row] = await storedLinks();
    expect(row?.token_hash).toHaveLength(32);
    expect(JSON.stringify(row)).not.toContain(token);
    expect(row?.token_hash.equals(Buffer.from(token, 'base64url'))).toBe(false);
  });

  it('are shown once in development, and only to staff of the same organisation', async () => {
    await sendSignInLink(deps, f.tenant.call, f.customerId);
    const other = await createBillingFixture(deps, '2027-02-01T00:00:00Z');
    await expect(takeDevelopmentLink(deps, other.tenant.call, f.customerId)).rejects.toThrow(
      code('not_found'),
    );
    await expect(sendSignInLink(deps, other.tenant.call, f.customerId)).rejects.toThrow(
      code('not_found'),
    );
    const member = { ...f.tenant.call, actor: { type: 'user', id: 'x', role: 'member' } as const };
    await expect(takeDevelopmentLink(deps, member, f.customerId)).rejects.toThrow(
      code('forbidden'),
    );
    expect(await take()).toContain('/portal/confirm#');
    expect(await take()).toBeNull();
  });
});

describe('asking for a link', () => {
  const request = async (address: string) => {
    await acceptLinkRequest(deps, { email: address });
    await fulfilLinkRequest(deps, randomUUID(), { email: address });
  };

  it('gives the same answer whether or not a customer has this address', async () => {
    expect(await request(email.toUpperCase())).toBeUndefined();
    expect(await request(`nobody-${email}`)).toBeUndefined();
    expect(await take()).toContain('/portal/confirm#');
  });

  it('is limited per address, for known and unknown addresses alike', async () => {
    for (const address of [email, `nobody-${email}`]) {
      for (let i = 0; i < 3; i++) await acceptLinkRequest(deps, { email: address });
      await expect(acceptLinkRequest(deps, { email: address.toUpperCase() })).rejects.toThrow(
        code('rate_limited'),
      );
    }
  });

  it('is limited per customer without telling anyone, and leaves the limit of staff alone', async () => {
    for (let i = 0; i < 5; i++) await fulfilLinkRequest(deps, randomUUID(), { email });
    expect(await storedLinks()).toHaveLength(3);
    for (let i = 0; i < 3; i++) await sendSignInLink(deps, f.tenant.call, f.customerId);
    await expect(sendSignInLink(deps, f.tenant.call, f.customerId)).rejects.toThrow(
      code('rate_limited'),
    );
  });

  it('sends one link per customer when several organisations know the address', async () => {
    const { tenant, meterId } = await createBillingFixture(deps, '2027-02-01T00:00:00Z');
    const elsewhere = await addCustomer(deps, { tenant, meterId }, '2027-02-01T00:00:00Z', {
      name: 'same-person',
      plan: 'Other',
      email,
    });
    await request(email);
    const [here, there] = [tokenOf(await take()), tokenOf(await take(elsewhere))];
    const sessions = await Promise.all(
      [here, there].map(async (link) => findPortalSession(deps, (await redeem(link)).token)),
    );
    expect(sessions.map((session) => session?.customerId)).toEqual([
      f.customerId,
      elsewhere.customerId,
    ]);
  });

  it('rejects text that is not an email address', () => {
    expect(requestLinkSchema.safeParse({ email: 'x' }).success).toBe(false);
  });
});

describe('portal sessions', () => {
  it('are separate from staff sessions in both directions', async () => {
    const portal = await redeem(await newLink());
    const staff = await signIn(deps, { email: f.tenant.email, password: TEST_PASSWORD });
    expect(await findSession(deps, portal.token)).toBeUndefined();
    expect(await findPortalSession(deps, staff.token)).toBeUndefined();
  });

  it('end at sign-out and after 24 hours', async () => {
    const [first, second] = [await redeem(await newLink()), await redeem(await newLink())];
    await endPortalSession(deps, first.token);
    expect(await findPortalSession(deps, first.token)).toBeUndefined();
    expect(await findPortalSession(deps, second.token)).toBeDefined();
    app.setNow('2027-02-11T12:00:00Z');
    expect(await findPortalSession(deps, second.token)).toBeUndefined();
    expect(await countPortalSessions(deps, f.tenant.call, f.customerId)).toBe(0);
  });

  it('can be revoked by staff, together with links that were not used yet', async () => {
    const { token } = await redeem(await newLink());
    const unused = await newLink();
    await sendSignInLink(deps, f.tenant.call, f.customerId);
    const other = await createBillingFixture(deps, '2027-02-01T00:00:00Z');
    await expect(revokePortalAccess(deps, other.tenant.call, f.customerId)).rejects.toThrow(
      code('not_found'),
    );
    expect(await findPortalSession(deps, token)).toBeDefined();

    await revokePortalAccess(deps, f.tenant.call, f.customerId);
    expect(await findPortalSession(deps, token)).toBeUndefined();
    await expect(redeem(unused)).rejects.toThrow(code('invalid_sign_in_link'));
    expect(await take()).toBeNull();
  });

  it('do not survive a revocation that happens while the link is used', async () => {
    for (let round = 0; round < 3; round++) {
      const link = await newLink();
      await Promise.allSettled([
        redeem(link),
        revokePortalAccess(deps, f.tenant.call, f.customerId),
      ]);
      // Either order is fine: the link was cancelled first, or its session was ended.
      expect(await countPortalSessions(deps, f.tenant.call, f.customerId)).toBe(0);
    }
  });

  it('cannot be created or read through a staff query', async () => {
    const { organizationId } = f.tenant;
    await expect(
      withTenant(deps.db, organizationId, ({ tx }) =>
        tx
          .insertInto('portal_sessions')
          .values({
            token_hash: Buffer.alloc(32),
            organization_id: organizationId,
            customer_id: f.customerId,
            created_at: new Date(),
            expires_at: new Date(),
          })
          .execute(),
      ),
    ).rejects.toThrow('permission denied');
    await expect(
      withTenant(deps.db, organizationId, ({ tx }) =>
        tx.selectFrom('portal_sessions').select('token_hash').execute(),
      ),
    ).rejects.toThrow('permission denied');
  });
});

describe('in production', () => {
  it('no link is created, and neither links nor addresses are logged', async () => {
    const logged: unknown[] = [];
    const record = vi.fn((...args: unknown[]) => void logged.push(args));
    const production = {
      ...deps,
      env: { ...deps.env, APP_ENV: 'production' as const },
      logger: { ...deps.logger, info: record, warn: record, error: record } as typeof deps.logger,
    };
    for (const address of [email, `nobody-${email}`]) {
      await expect(acceptLinkRequest(production, { email: address })).rejects.toThrow(
        code('portal_links_unavailable'),
      );
    }
    await expect(sendSignInLink(production, f.tenant.call, f.customerId)).rejects.toThrow(
      code('portal_links_unavailable'),
    );
    await expect(takeDevelopmentLink(production, f.tenant.call, f.customerId)).rejects.toThrow(
      code('portal_links_unavailable'),
    );
    expect(await storedLinks()).toEqual([]);
    expect(logged).toEqual([]);
  });

  it('a link that cannot be delivered is reported without the link or the address', async () => {
    const error = vi.fn();
    const broken = {
      ...deps,
      logger: { error } as unknown as typeof deps.logger,
      redis: { eval: () => Promise.resolve(1), set: () => Promise.reject(new Error('down')) },
    } as unknown as typeof deps;
    await fulfilLinkRequest(broken, randomUUID(), { email });
    expect(error).toHaveBeenCalledTimes(1);
    const text = JSON.stringify(error.mock.calls);
    expect(text).not.toContain(email);
    expect(text).not.toContain('/portal/confirm');
  });
});
