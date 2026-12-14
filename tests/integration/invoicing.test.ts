import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { cancelSubscription } from '@/server/customers/subscriptions';
import { withTenant } from '@/server/db/tenant';
import {
  billSubscription,
  findAbandonedDrafts,
  findDueSubscriptions,
} from '@/server/invoicing/billing-run';
import { closeDuePeriod } from '@/server/invoicing/close-period';
import { getInvoice, listInvoices } from '@/server/invoicing/invoice-queries';
import { finalizeInvoice, voidInvoice } from '@/server/invoicing/invoices';
import { startBillingWorker } from '@/worker/billing-worker';
import { createTestApp } from '../support/app';
import { createBillingFixture, type BillingFixture } from '../support/billing';

const app = createTestApp({ PERIOD_CLOSE_GRACE_MINUTES: 60 });
const { deps } = app;
let f: BillingFixture;

beforeEach(async () => {
  app.setNow('2027-01-31T12:00:00Z');
  f = await createBillingFixture(deps, '2027-01-31T00:00:00Z');
});
afterAll(() => app.close());

const code = (value: string) => expect.objectContaining({ code: value }) as Error;
const at = (iso: string) => new Date(iso);
const invoicesOf = async (fixture: BillingFixture) =>
  (await listInvoices(deps, fixture.tenant.call, { limit: 100 })).items.toReversed();
const bill = (fixture: BillingFixture) =>
  billSubscription(deps, fixture.tenant.call, fixture.subscriptionId);
const billOne = async (fixture: BillingFixture) => {
  const [id] = await bill(fixture);
  if (!id) throw new Error('nothing was due');
  return id;
};

describe('closing a period', () => {
  it('bills fees and usage of exactly the closed period, with a month-end anchor', async () => {
    await f.ingest(f.event({ quantity: '250' }));
    app.setNow('2027-02-28T01:00:00Z');
    await f.ingest(
      f.event({ quantity: '3', occurredAt: at('2027-02-27T23:59:59.999Z') }),
      f.event({ quantity: '1000', occurredAt: at('2027-02-28T00:00:00Z') }),
    );
    const invoice = await getInvoice(deps, f.tenant.call, await billOne(f));
    expect(invoice).toMatchObject({
      status: 'finalized',
      number: 'INV-000001',
      totalMinor: 4900n + 253n,
      periodStart: at('2027-01-31T00:00:00Z'),
      periodEnd: at('2027-02-28T00:00:00Z'),
      lines: [
        { kind: 'flat', amountMinor: 4900n },
        { kind: 'usage', amountMinor: 253n, unit: 'call' },
      ],
    });
    const next = await deps.db
      .selectFrom('subscriptions')
      .select('period_end')
      .where('id', '=', f.subscriptionId)
      .executeTakeFirstOrThrow();
    expect(next.period_end).toEqual(at('2027-03-31T00:00:00Z'));
  });

  it('waits for the grace time', async () => {
    app.setNow('2027-02-28T00:59:59Z');
    expect(await bill(f)).toEqual([]);
    app.setNow('2027-02-28T01:00:00Z');
    expect(await bill(f)).toHaveLength(1);
  });

  it('catches up on several missed periods', async () => {
    app.setNow('2027-05-15T00:00:00Z');
    await bill(f);
    expect(
      (await invoicesOf(f)).map((i) => [i.number, i.periodEnd.toISOString().slice(0, 10)]),
    ).toEqual([
      ['INV-000001', '2027-02-28'],
      ['INV-000002', '2027-03-31'],
      ['INV-000003', '2027-04-30'],
    ]);
  });

  it('issues a final invoice after cancellation and then stops', async () => {
    await cancelSubscription(deps, f.tenant.call, f.subscriptionId);
    app.setNow('2027-06-15T00:00:00Z');
    expect(await bill(f)).toHaveLength(1);
    expect(await bill(f)).toEqual([]);
  });
});

describe('running twice', () => {
  it('creates one invoice when many workers close the same period at once', async () => {
    await f.ingest(f.event({ quantity: '10' }));
    app.setNow('2027-03-01T00:00:00Z');
    const results = await Promise.all(Array.from({ length: 8 }, () => bill(f)));
    expect(results.flat()).toHaveLength(1);
    expect(await invoicesOf(f)).toMatchObject([{ totalMinor: 4910n }]);
  });

  it('has a unique key as a backstop', async () => {
    app.setNow('2027-03-01T00:00:00Z');
    await bill(f);
    const copy = sql`
      insert into invoices (organization_id, customer_id, subscription_id, plan_version_id,
                            currency, total_minor, period_start, period_end)
      select organization_id, customer_id, subscription_id, plan_version_id,
             currency, 0, period_start, period_end
      from invoices where subscription_id = ${f.subscriptionId}`;
    await expect(copy.execute(deps.db)).rejects.toMatchObject({ code: '23505' });
  });

  it('finishes a draft that was abandoned by a crash', async () => {
    app.setNow('2027-03-01T00:00:00Z');
    const result = await closeDuePeriod(deps, f.tenant.call, f.subscriptionId);
    const invoiceId = result.closed ? result.invoiceId : '';
    const later = { ...deps, now: () => new Date(Date.now() + 10 * 60_000) };
    expect(await findAbandonedDrafts(later, 500)).toContainEqual({
      organizationId: f.tenant.organizationId,
      invoiceId,
    });
    await finalizeInvoice(deps, f.tenant.call, invoiceId);
    await finalizeInvoice(deps, f.tenant.call, invoiceId);
    expect(await getInvoice(deps, f.tenant.call, invoiceId)).toMatchObject({
      number: 'INV-000001',
    });
  });
});

describe('numbering', () => {
  it('is gapless and unique when many invoices are finalised at once', async () => {
    app.setNow('2028-01-31T11:00:00Z');
    const drafts: string[] = [];
    for (let i = 0; i < 11; i++) {
      const result = await closeDuePeriod(deps, f.tenant.call, f.subscriptionId);
      if (result.closed) drafts.push(result.invoiceId);
    }
    const failing = withTenant(deps.db, f.tenant.organizationId, async ({ tx }) => {
      await tx
        .insertInto('document_counters')
        .values({ organization_id: f.tenant.organizationId, kind: 'invoice', last_value: 1n })
        .execute();
      throw new Error('rolled back after taking a number');
    });
    await Promise.all([
      expect(failing).rejects.toThrow(),
      ...drafts.map((id) => finalizeInvoice(deps, f.tenant.call, id)),
    ]);
    const numbers = (await invoicesOf(f)).map((invoice) => invoice.number).sort();
    expect(numbers).toEqual(
      Array.from({ length: 11 }, (_, i) => `INV-${String(i + 1).padStart(6, '0')}`),
    );
  });

  it('is separate for each organisation', async () => {
    const other = await createBillingFixture(deps, '2027-01-31T00:00:00Z');
    app.setNow('2027-03-01T00:00:00Z');
    await Promise.all([bill(f), bill(other)]);
    expect((await invoicesOf(other))[0]?.number).toBe('INV-000001');
  });
});

describe('late events', () => {
  it('are billed in the next period and never change the closed invoice', async () => {
    app.setNow('2027-03-01T00:00:00Z');
    const first = await billOne(f);
    const { results } = await f.ingest(
      f.event({ quantity: '7', occurredAt: at('2027-02-20T00:00:00Z') }),
    );
    expect(results).toMatchObject([{ status: 'accepted', late: true }]);
    app.setNow('2027-04-01T00:00:00Z');
    const second = await getInvoice(deps, f.tenant.call, await billOne(f));
    expect((await getInvoice(deps, f.tenant.call, first)).totalMinor).toBe(4900n);
    expect(second.totalMinor).toBe(4907n);
    expect(second.lines[1]?.details).toMatchObject({ lateQuantity: '7' });
  });

  it('are never lost or billed twice when ingestion races with the close', async () => {
    app.setNow('2027-03-01T00:00:00Z');
    const occurredAt = at('2027-02-27T00:00:00Z');
    const events = Array.from({ length: 30 }, () => f.event({ occurredAt }));
    await Promise.all([
      ...events.slice(0, 15).map((event) => f.ingest(event)),
      bill(f),
      ...events.slice(15).map((event) => f.ingest(event)),
    ]);
    app.setNow('2027-04-01T00:00:00Z');
    await bill(f);
    const total = (await invoicesOf(f)).reduce((sum, invoice) => sum + invoice.totalMinor, 0n);
    expect(total).toBe(2n * 4900n + 30n);
  });
});

describe('finalised invoices', () => {
  it('cannot be changed or deleted, even with direct SQL as the table owner', async () => {
    app.setNow('2027-03-01T00:00:00Z');
    const id = await billOne(f);
    const { db } = deps;
    const line = await db
      .selectFrom('invoice_lines')
      .selectAll()
      .where('invoice_id', '=', id)
      .limit(1)
      .executeTakeFirstOrThrow();
    const attempts = [
      db.updateTable('invoices').set({ total_minor: 1n }).where('id', '=', id),
      db.updateTable('invoices').set({ status: 'draft' }).where('id', '=', id),
      db
        .updateTable('invoices')
        .set({ status: 'void', voided_at: new Date(), void_reason: 'x', total_minor: 1n })
        .where('id', '=', id),
      db.deleteFrom('invoices').where('id', '=', id),
      db.updateTable('invoice_lines').set({ amount_minor: 1n }).where('id', '=', line.id),
      db.deleteFrom('invoice_lines').where('id', '=', line.id),
      db.insertInto('invoice_lines').values({
        organization_id: line.organization_id,
        invoice_id: id,
        position: 99,
        kind: 'flat',
        description: 'extra',
        price_id: line.price_id,
        service_start: line.service_start,
        service_end: line.service_end,
        amount_minor: 1n,
      }),
    ];
    for (const attempt of attempts) {
      await expect(attempt.execute()).rejects.toMatchObject({ code: '23001' });
    }
  });

  it('cannot be finalised with a total that differs from the lines', async () => {
    app.setNow('2027-03-01T00:00:00Z');
    const result = await closeDuePeriod(deps, f.tenant.call, f.subscriptionId);
    const invoiceId = result.closed ? result.invoiceId : '';
    await deps.db
      .updateTable('invoices')
      .set({ total_minor: 1n })
      .where('id', '=', invoiceId)
      .execute();
    await expect(finalizeInvoice(deps, f.tenant.call, invoiceId)).rejects.toThrow(/total/);
  });

  it('can be voided once, keeping number and amounts', async () => {
    app.setNow('2027-03-01T00:00:00Z');
    const id = await billOne(f);
    await voidInvoice(deps, f.tenant.call, id, { reason: 'Wrong plan' });
    expect(await getInvoice(deps, f.tenant.call, id)).toMatchObject({
      status: 'void',
      number: 'INV-000001',
      totalMinor: 4900n,
      voidReason: 'Wrong plan',
    });
    await expect(voidInvoice(deps, f.tenant.call, id, { reason: 'Again' })).rejects.toThrow(
      code('invoice_not_finalized'),
    );
  });

  it('are invisible to other organisations', async () => {
    const other = await createBillingFixture(deps, '2027-01-31T00:00:00Z');
    app.setNow('2027-03-01T00:00:00Z');
    const id = await billOne(f);
    const { call } = other.tenant;
    await expect(getInvoice(deps, call, id)).rejects.toThrow(code('not_found'));
    await expect(voidInvoice(deps, call, id, { reason: 'x' })).rejects.toThrow(code('not_found'));
    await expect(closeDuePeriod(deps, call, f.subscriptionId)).rejects.toThrow(code('not_found'));
    expect(await listInvoices(deps, call, { limit: 25, customerId: f.customerId })).toMatchObject({
      items: [],
    });
  });
});

describe('background worker', () => {
  it('finds due subscriptions, invoices them through the queue and shuts down cleanly', async () => {
    app.setNow('2027-03-01T00:00:00Z');
    expect(await findDueSubscriptions(deps, 500)).toContainEqual({
      organizationId: f.tenant.organizationId,
      subscriptionId: f.subscriptionId,
    });
    const billing = await startBillingWorker(deps, `test-${randomUUID()}`);
    try {
      await expect
        .poll(async () => (await invoicesOf(f)).map((invoice) => invoice.status), {
          timeout: 15_000,
        })
        .toEqual(['finalized']);
    } finally {
      await billing.worker.close();
      await billing.queue.obliterate({ force: true });
      await billing.close();
    }
  });
});
