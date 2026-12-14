import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCustomer, getCustomer, listCustomers } from '@/server/customers/customers';
import { cancelSubscription, createSubscription } from '@/server/customers/subscriptions';
import { createTestApp } from '../support/app';
import { createBillingFixture, type BillingFixture } from '../support/billing';

const app = createTestApp();
const { deps } = app;
let a: BillingFixture;
let b: BillingFixture;

beforeAll(async () => {
  app.setNow('2027-03-10T00:00:00Z');
  a = await createBillingFixture(deps, '2027-01-31T00:00:00Z');
  b = await createBillingFixture(deps, '2027-01-31T00:00:00Z');
});
afterAll(() => app.close());

const code = (value: string) => expect.objectContaining({ code: value }) as Error;

describe('subscriptions', () => {
  it('allows one active subscription per customer, also under concurrency', async () => {
    const customer = await createCustomer(deps, a.tenant.call, { externalId: 'c2', name: 'Two' });
    const attempts = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        createSubscription(deps, a.tenant.call, {
          customerId: customer.id,
          planVersionId: a.planVersionId,
        }),
      ),
    );
    expect(attempts.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find((result) => result.status === 'rejected')?.reason).toEqual(
      code('already_subscribed'),
    );
  });

  it('cancels at the end of the period containing now, and repeating changes nothing', async () => {
    // Anchored on 31 January, the stored first period ended on 28 February and is not closed yet.
    const canceled = await cancelSubscription(deps, a.tenant.call, a.subscriptionId);
    expect(canceled.endsAt).toEqual(new Date('2027-03-31T00:00:00Z'));
    app.setNow('2027-04-10T00:00:00Z');
    expect(await cancelSubscription(deps, a.tenant.call, a.subscriptionId)).toEqual(canceled);
    app.setNow('2027-03-10T00:00:00Z');
  });

  it('rejects start dates in the future', async () => {
    const customer = await createCustomer(deps, a.tenant.call, { externalId: 'c3', name: 'Three' });
    await expect(
      createSubscription(deps, a.tenant.call, {
        customerId: customer.id,
        planVersionId: a.planVersionId,
        startsAt: new Date('2027-03-11T00:00:00Z'),
      }),
    ).rejects.toThrow(code('invalid_start'));
  });
});

describe('tenant isolation', () => {
  it('hides customers and subscriptions of other organisations', async () => {
    await expect(getCustomer(deps, b.tenant.call, a.customerId)).rejects.toThrow(code('not_found'));
    await expect(cancelSubscription(deps, b.tenant.call, a.subscriptionId)).rejects.toThrow(
      code('not_found'),
    );
    const page = await listCustomers(deps, b.tenant.call, { limit: 100 });
    expect(page.items.map((customer) => customer.id)).toEqual([b.customerId]);
    expect(page.items[0]?.planName).toBe('Pro');
  });

  it('refuses to subscribe to another organisation’s plan', async () => {
    const customer = await createCustomer(deps, b.tenant.call, { externalId: 'c4', name: 'Four' });
    await expect(
      createSubscription(deps, b.tenant.call, {
        customerId: customer.id,
        planVersionId: a.planVersionId,
      }),
    ).rejects.toThrow(code('not_found'));
  });
});
