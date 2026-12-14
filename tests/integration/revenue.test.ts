import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Currency } from '@/domain/money/money';
import { createPlan } from '@/server/catalog/plans';
import { createCustomer } from '@/server/customers/customers';
import {
  cancelSubscription,
  changePlan,
  createSubscription,
} from '@/server/customers/subscriptions';
import { billSubscription } from '@/server/invoicing/billing-run';
import { closeDuePeriod } from '@/server/invoicing/close-period';
import { createCreditNote } from '@/server/invoicing/credit-notes';
import { getInvoice } from '@/server/invoicing/invoice-queries';
import { voidInvoice } from '@/server/invoicing/invoices';
import { collectInvoice } from '@/server/payments/collect';
import { getRevenueReport } from '@/server/reporting/revenue';
import { createTestApp } from '../support/app';
import { createBillingFixture, savePaymentMethod, type BillingFixture } from '../support/billing';

const app = createTestApp();
const { deps } = app;
const START = '2027-01-01T00:00:00Z';

/** Pays $49.00 a month plus $0.01 per call. */
let f: BillingFixture;
let euro: { subscriptionId: string };

/**
 * One business with three customers: `f`, one with a yearly fee of $100.00, and one who pays EUR 20.00
 * a month plus EUR 0.03 per call. January has 1000 calls by `f` and 500 by the customer in euros.
 */
beforeEach(async () => {
  app.setNow(START);
  f = await createBillingFixture(deps, START);
  await subscribe('yearly', 'USD', 'year', '10000');
  euro = await subscribe('euro', 'EUR', 'month', '2000');
  await f.ingest(
    f.event({ quantity: '1000' }),
    f.event({ customerId: 'euro', quantity: '200' }),
    f.event({ customerId: 'euro', quantity: '300' }),
  );
  app.setNow('2027-02-02T00:00:00Z');
});
afterAll(() => app.close());

async function subscribe(
  name: string,
  currency: Currency,
  interval: 'month' | 'year',
  amount: string,
) {
  const plan = await createPlan(deps, f.tenant.call, {
    name,
    currency,
    interval,
    prices: [
      { name: 'Base fee', pricing: { model: 'flat', amount } },
      { name: 'Calls', meterId: f.meterId, pricing: { model: 'per_unit', unitAmount: '3' } },
    ],
  });
  const customer = await createCustomer(deps, f.tenant.call, { externalId: name, name });
  const { id } = await createSubscription(deps, f.tenant.call, {
    customerId: customer.id,
    planVersionId: plan.latestVersion.id,
  });
  return { subscriptionId: id };
}

const bill = async ({ subscriptionId }: { subscriptionId: string }) =>
  (await billSubscription(deps, f.tenant.call, subscriptionId))[0] ?? '';
const credit = async (invoiceId: string, kind: 'flat' | 'usage', amountMinor: bigint) => {
  const line = (await getInvoice(deps, f.tenant.call, invoiceId)).lines.find(
    (candidate) => candidate.kind === kind,
  );
  await createCreditNote(deps, f.tenant.call, invoiceId, {
    idempotencyKey: randomUUID(),
    reason: 'Test',
    lines: [{ invoiceLineId: line?.id ?? '', amountMinor }],
  });
};
const report = async (currency: Currency) => {
  const all = await getRevenueReport(deps, f.tenant.call);
  const found = all.find((entry) => entry.currency === currency);
  if (!found) throw new Error(`no figures in ${currency}`);
  return found;
};
const month = async (currency: Currency, name: string) =>
  (await report(currency)).months.find((entry) => entry.month === name);

describe('revenue report', () => {
  it('matches figures worked out by hand, separately for each currency', async () => {
    await bill(f);
    await bill(euro);
    const empty = { usageRevenueMinor: 0n, creditedMinor: 0n };
    const earlier = ['2027-01', '2026-12', '2026-11', '2026-10', '2026-09'].map((name) => ({
      month: name,
      ...empty,
    }));
    expect(await getRevenueReport(deps, f.tenant.call)).toEqual([
      {
        currency: 'USD',
        mrrMinor: 5733n, // 49.00 + 100.00 / 12 = 57.33
        activeSubscriptions: 2,
        outstanding: { amountMinor: 5900n, invoices: 1 },
        failedPayments: { amountMinor: 0n, invoices: 0 },
        months: [{ month: '2027-02', usageRevenueMinor: 1000n, creditedMinor: 0n }, ...earlier],
      },
      {
        currency: 'EUR',
        mrrMinor: 2000n,
        activeSubscriptions: 1,
        outstanding: { amountMinor: 3500n, invoices: 1 },
        failedPayments: { amountMinor: 0n, invoices: 0 },
        months: [{ month: '2027-02', usageRevenueMinor: 1500n, creditedMinor: 0n }, ...earlier],
      },
    ]);
  });

  it('does not include other organisations', async () => {
    await bill(f);
    const other = await createBillingFixture(deps, START);
    expect(await getRevenueReport(deps, other.tenant.call)).toMatchObject([
      { currency: 'USD', mrrMinor: 4900n, outstanding: { amountMinor: 0n, invoices: 0 } },
    ]);
  });

  it('counts an invoice once as failed, however often its payment failed', async () => {
    const invoiceId = await bill(f);
    await savePaymentMethod(deps, f, 'pm_fake_declined');
    await collectInvoice(deps, f.tenant.call, invoiceId, 'manual');
    await collectInvoice(deps, f.tenant.call, invoiceId, 'manual');
    expect(await report('USD')).toMatchObject({
      outstanding: { amountMinor: 5900n, invoices: 1 },
      failedPayments: { amountMinor: 5900n, invoices: 1 },
    });
    await savePaymentMethod(deps, f, 'pm_fake_slow');
    await collectInvoice(deps, f.tenant.call, invoiceId, 'manual');
    expect(await report('USD')).toMatchObject({
      outstanding: { amountMinor: 5900n, invoices: 1 },
      failedPayments: { amountMinor: 0n, invoices: 0 },
    });
  });

  it('shows credits next to usage revenue and takes them off what is outstanding', async () => {
    const invoiceId = await bill(f);
    await credit(invoiceId, 'usage', 600n);
    expect(await report('USD')).toMatchObject({
      mrrMinor: 5733n,
      outstanding: { amountMinor: 5300n, invoices: 1 },
    });
    await savePaymentMethod(deps, f, 'pm_fake_success');
    await collectInvoice(deps, f.tenant.call, invoiceId, 'manual');
    // Already paid, so this becomes a balance. Outstanding must not go below zero.
    app.setNow('2027-03-01T00:30:00Z');
    await credit(invoiceId, 'flat', 250n);
    expect((await report('USD')).outstanding).toEqual({ amountMinor: 0n, invoices: 0 });
    expect(await month('USD', '2027-02')).toMatchObject({
      usageRevenueMinor: 1000n,
      creditedMinor: 600n,
    });
    expect(await month('USD', '2027-03')).toMatchObject({
      usageRevenueMinor: 0n,
      creditedMinor: 250n,
    });
  });

  it('removes a void invoice from every figure but the recurring fees', async () => {
    await voidInvoice(deps, f.tenant.call, await bill(euro), { reason: 'Wrong customer' });
    expect(await report('EUR')).toMatchObject({
      mrrMinor: 2000n,
      outstanding: { amountMinor: 0n, invoices: 0 },
    });
    expect(await month('EUR', '2027-02')).toMatchObject({ usageRevenueMinor: 0n });
  });

  it('ignores an invoice that is still a draft', async () => {
    await closeDuePeriod(deps, f.tenant.call, f.subscriptionId);
    expect((await report('USD')).outstanding).toEqual({ amountMinor: 0n, invoices: 0 });
    expect(await month('USD', '2027-02')).toMatchObject({ usageRevenueMinor: 0n });
  });

  it('uses the new plan at once after a plan change, without proration', async () => {
    const bigger = await createPlan(deps, f.tenant.call, {
      name: 'Bigger',
      currency: 'USD',
      interval: 'month',
      prices: [{ name: 'Base fee', pricing: { model: 'flat', amount: '9900' } }],
    });
    await changePlan(deps, f.tenant.call, f.subscriptionId, {
      planVersionId: bigger.latestVersion.id,
    });
    expect(await report('USD')).toMatchObject({ mrrMinor: 10733n, activeSubscriptions: 2 });
  });

  it('counts a cancelled subscription until the moment it ends', async () => {
    await cancelSubscription(deps, f.tenant.call, f.subscriptionId);
    app.setNow('2027-02-28T23:59:59Z');
    expect(await report('USD')).toMatchObject({ mrrMinor: 5733n, activeSubscriptions: 2 });
    app.setNow('2027-03-01T00:00:00Z');
    expect(await report('USD')).toMatchObject({ mrrMinor: 833n, activeSubscriptions: 1 });
  });

  it('is available to people who may read invoices, and to no API key', async () => {
    await expect(getRevenueReport(deps, f.ingestCall)).rejects.toMatchObject({ code: 'forbidden' });
  });
});
