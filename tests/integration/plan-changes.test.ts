import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPlan } from '@/server/catalog/plans';
import { cancelSubscription, changePlan } from '@/server/customers/subscriptions';
import { withTenant } from '@/server/db/tenant';
import { billSubscription } from '@/server/invoicing/billing-run';
import { getInvoice } from '@/server/invoicing/invoice-queries';
import { getCurrentUsage } from '@/server/usage/current-usage';
import { createTestApp } from '../support/app';
import { createBillingFixture, type BillingFixture } from '../support/billing';

const app = createTestApp();
const { deps } = app;
let f: BillingFixture;
let biggerPlan: string;

/** The fixture's plan costs $49.00 plus $0.01 per call. This one costs $99.01 plus $0.02. */
const createOtherPlan = async (overrides: object = {}) => {
  const plan = await createPlan(deps, f.tenant.call, {
    name: `Bigger ${JSON.stringify(overrides)}`,
    currency: 'USD',
    interval: 'month',
    prices: [
      { name: 'Base fee', pricing: { model: 'flat', amount: '9901' } },
      { name: 'API calls', meterId: f.meterId, pricing: { model: 'per_unit', unitAmount: '2' } },
    ],
    ...overrides,
  });
  return plan.latestVersion.id;
};

beforeEach(async () => {
  app.setNow('2027-02-01T00:00:00Z');
  f = await createBillingFixture(deps, '2027-02-01T00:00:00Z');
  biggerPlan = await createOtherPlan();
});
afterAll(() => app.close());

const code = (value: string) => expect.objectContaining({ code: value }) as Error;
const at = (iso: string) => new Date(iso);
const change = (planVersionId = biggerPlan, fixture = f) =>
  changePlan(deps, fixture.tenant.call, f.subscriptionId, { planVersionId });
const bill = async () => {
  const ids = await billSubscription(deps, f.tenant.call, f.subscriptionId);
  return Promise.all(ids.map((id) => getInvoice(deps, f.tenant.call, id)));
};

describe('changing the plan during a period', () => {
  it('bills each part at its own prices, and the estimate equals the invoice', async () => {
    await f.ingest(f.event({ quantity: '100', occurredAt: at('2027-02-01T00:00:00Z') }));
    app.setNow('2027-02-15T00:00:00Z'); // exactly half of February
    await change();
    await f.ingest(
      // Arrives after the change but happened before it: the old price applies.
      f.event({ quantity: '50', occurredAt: at('2027-02-14T23:59:59.999Z') }),
      // Happened at the instant of the change: the new price applies.
      f.event({ quantity: '10', occurredAt: at('2027-02-15T00:00:00Z') }),
    );
    const estimate = await getCurrentUsage(deps, f.tenant.call, f.customerId);

    app.setNow('2027-03-02T00:00:00Z');
    const [invoice] = await bill();
    const half = at('2027-02-15T00:00:00Z');
    expect(invoice?.lines).toMatchObject([
      { planName: 'Pro', serviceEnd: half, amountMinor: 2450n },
      { planName: 'Pro', serviceEnd: half, quantity: '150.000000', amountMinor: 150n },
      { serviceStart: half, amountMinor: 4950n, details: { proratedFromMinor: '9901' } },
      { serviceStart: half, quantity: '10.000000', amountMinor: 20n },
    ]);
    expect(invoice?.totalMinor).toBe(7570n);
    expect(estimate?.estimatedTotalMinor).toBe(7570n);

    app.setNow('2027-04-02T00:00:00Z');
    expect(await bill()).toMatchObject([{ totalMinor: 9901n, lines: [{ details: {} }, {}] }]);
  });

  it('charges the full fee in total when the price stays the same', async () => {
    const sameFee = [{ name: 'Base fee', pricing: { model: 'flat' as const, amount: '4900' } }];
    const [x, y] = [
      await createOtherPlan({ name: 'X', prices: sameFee }),
      await createOtherPlan({ name: 'Y', prices: sameFee }),
    ];
    for (const [day, plan] of [
      ['04', x],
      ['09', y],
      ['17', x],
      ['26', y],
    ] as const) {
      app.setNow(`2027-02-${day}T13:37:11.123Z`);
      await change(plan);
    }
    app.setNow('2027-03-02T00:00:00Z');
    const [invoice] = await bill();
    expect(invoice?.lines).toHaveLength(6);
    expect(invoice?.totalMinor).toBe(4900n);
  });

  it('does not touch an earlier period that is still waiting to be closed', async () => {
    app.setNow('2027-03-01T00:30:00Z'); // February has ended but is within its grace time.
    await change();
    app.setNow('2027-04-02T00:00:00Z');
    const [february, march] = await bill();
    expect(february).toMatchObject({ planName: 'Pro', totalMinor: 4900n });
    expect(march?.lines.map((line) => line.planName)).toEqual([
      'Pro',
      'Pro',
      'Bigger {}',
      'Bigger {}',
    ]);
  });

  it('gives the same invoice whether the change or the period close comes first', async () => {
    app.setNow('2027-03-02T00:00:00Z');
    const [invoices] = await Promise.all([bill(), change()]);
    expect(invoices).toMatchObject([{ planName: 'Pro', totalMinor: 4900n }]);
    expect((await getCurrentUsage(deps, f.tenant.call, f.customerId))?.segments).toHaveLength(2);
  });
});

describe('plan change rules', () => {
  it('records one change when the same request is sent many times', async () => {
    app.setNow('2027-02-10T00:00:00Z');
    await Promise.all(Array.from({ length: 6 }, () => change()));
    const usage = await getCurrentUsage(deps, f.tenant.call, f.customerId);
    expect(usage?.segments).toHaveLength(2);
  });

  it('rejects another currency, another interval and another organisation', async () => {
    app.setNow('2027-02-10T00:00:00Z');
    for (const different of [{ currency: 'EUR' }, { interval: 'year' }]) {
      await expect(change(await createOtherPlan(different))).rejects.toThrow(
        code('incompatible_plan'),
      );
    }
    const other = await createBillingFixture(deps, '2027-02-01T00:00:00Z');
    await expect(change(biggerPlan, other)).rejects.toThrow(code('not_found'));
    await expect(change(other.planVersionId)).rejects.toThrow(code('not_found'));
  });

  it('rejects changes once the subscription has ended, even before it is closed', async () => {
    app.setNow('2027-02-10T00:00:00Z');
    await cancelSubscription(deps, f.tenant.call, f.subscriptionId);
    app.setNow('2027-03-01T00:00:00Z');
    await expect(change()).rejects.toThrow(code('subscription_ended'));
  });

  it('limits the number of changes per period', async () => {
    for (let i = 0; i < 10; i++) {
      app.setNow(`2027-02-10T00:00:${String(i).padStart(2, '0')}Z`);
      await change(i % 2 === 0 ? biggerPlan : f.planVersionId);
    }
    await expect(change()).rejects.toThrow(code('too_many_plan_changes'));
  });

  it('keeps the history append-only for the application', async () => {
    app.setNow('2027-02-10T00:00:00Z');
    await change();
    await expect(
      withTenant(deps.db, f.tenant.organizationId, ({ tx }) =>
        tx.deleteFrom('subscription_plan_changes').execute(),
      ),
    ).rejects.toThrow('permission denied');
  });
});
