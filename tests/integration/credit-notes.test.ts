import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '@/server/db/tenant';
import { billSubscription, findDueCollections } from '@/server/invoicing/billing-run';
import { closeDuePeriod } from '@/server/invoicing/close-period';
import { createCreditNote } from '@/server/invoicing/credit-notes';
import { getCustomerBalances } from '@/server/invoicing/customer-balance';
import { getInvoice } from '@/server/invoicing/invoice-queries';
import { finalizeInvoice, voidInvoice } from '@/server/invoicing/invoices';
import { applyChargeState, collectInvoice } from '@/server/payments/collect';
import { createTestApp } from '../support/app';
import { createBillingFixture, savePaymentMethod, type BillingFixture } from '../support/billing';

const app = createTestApp();
const { deps } = app;
let f: BillingFixture;
let invoiceId: string;

/** The invoice for January: a $49.00 base fee and 1,000 calls for $10.00. */
beforeEach(async () => {
  app.setNow('2027-01-01T00:00:00Z');
  f = await createBillingFixture(deps, '2027-01-01T00:00:00Z');
  await f.ingest(f.event({ quantity: '1000' }));
  app.setNow('2027-02-02T00:00:00Z');
  invoiceId = await billNext();
});
afterAll(() => app.close());

const code = (value: string) => expect.objectContaining({ code: value }) as Error;
const billNext = async () => {
  const [id] = await billSubscription(deps, f.tenant.call, f.subscriptionId);
  return id ?? '';
};
const invoice = (id = invoiceId) => getInvoice(deps, f.tenant.call, id);
const collect = (id = invoiceId) => collectInvoice(deps, f.tenant.call, id, 'manual');
const balance = async () => (await getCustomerBalances(deps, f.tenant.call, f.customerId))[0];

/** Credits the base fee and, optionally, the usage line. */
const credit = async (
  [baseFee, usage]: [bigint, bigint?],
  { id = invoiceId, key = randomUUID(), fixture = f } = {},
) => {
  const { lines } = await invoice(id);
  const amounts = [baseFee, usage ?? 0n];
  return createCreditNote(deps, fixture.tenant.call, id, {
    idempotencyKey: key,
    reason: 'Service was down',
    lines: lines
      .map((line, i) => ({ invoiceLineId: line.id, amountMinor: amounts[i] ?? 0n }))
      .filter((line) => line.amountMinor !== 0n),
  });
};

describe('crediting an unpaid invoice', () => {
  it('reduces what is collected and leaves the invoice itself untouched', async () => {
    const row = () =>
      deps.db.selectFrom('invoices').selectAll().where('id', '=', invoiceId).execute();
    const before = { row: await row(), lines: (await invoice()).lines };
    const note = await credit([900n, 100n]);
    expect(note).toMatchObject({ number: 'CN-000001', totalMinor: 1000n });

    await savePaymentMethod(deps, f, 'pm_fake_success');
    await collect();
    expect(await invoice()).toMatchObject({
      totalMinor: 5900n,
      creditedMinor: 1000n,
      paidMinor: 4900n,
      outstandingMinor: 0n,
      paymentStatus: 'paid',
      payments: [{ amountMinor: 4900n }],
      creditNotes: [{ id: note.id, reason: 'Service was down', lines: [{}, {}] }],
    });
    expect({ row: await row(), lines: (await invoice()).lines }).toEqual(before);
    expect(await balance()).toBeUndefined();
  });

  it('settles it when the credit covers everything, so nothing is collected', async () => {
    await savePaymentMethod(deps, f, 'pm_fake_success');
    await credit([4900n, 1000n]);
    expect(await invoice()).toMatchObject({
      paymentStatus: 'credited',
      outstandingMinor: 0n,
      nextPaymentAttemptAt: null,
    });
    expect(await findDueCollections(deps, 500)).not.toContainEqual({
      organizationId: f.tenant.organizationId,
      invoiceId,
    });
    await expect(collect()).rejects.toThrow(code('nothing_to_collect'));
  });
});

describe('crediting a paid invoice', () => {
  beforeEach(async () => {
    await savePaymentMethod(deps, f, 'pm_fake_success');
    await collect();
  });

  it('keeps the money for the customer and uses it for the next invoice', async () => {
    await credit([2000n]);
    expect(await invoice()).toMatchObject({ paymentStatus: 'paid', toBalanceMinor: 2000n });
    expect(await balance()).toEqual({ currency: 'USD', amountMinor: 2000n });

    app.setNow('2027-03-02T00:00:00Z');
    const next = await billNext();
    expect(await invoice(next)).toMatchObject({
      totalMinor: 4900n,
      fromBalanceMinor: 2000n,
      outstandingMinor: 2900n,
    });
    await collect(next);
    expect(await invoice(next)).toMatchObject({ paymentStatus: 'paid', paidMinor: 2900n });
    expect(await balance()).toBeUndefined();
  });

  it('pays the next invoice without a charge when the balance is enough', async () => {
    await credit([4900n, 1000n]);
    app.setNow('2027-03-02T00:00:00Z');
    expect(await invoice(await billNext())).toMatchObject({
      paymentStatus: 'paid',
      payments: [],
      nextPaymentAttemptAt: null,
    });
    expect(await balance()).toEqual({ currency: 'USD', amountMinor: 1000n });
  });

  it('returns used balance when the invoice it paid is credited', async () => {
    await credit([2000n]);
    app.setNow('2027-03-02T00:00:00Z');
    const next = await billNext();
    await credit([4900n], { id: next });
    expect(await invoice(next)).toMatchObject({
      paymentStatus: 'credited',
      outstandingMinor: 0n,
      fromBalanceMinor: 2000n,
      toBalanceMinor: 2000n,
    });
    expect(await balance()).toEqual({ currency: 'USD', amountMinor: 2000n });
  });

  it('does not let two invoices spend the same balance', async () => {
    await credit([3000n]);
    app.setNow('2027-06-02T00:00:00Z');
    const drafts: string[] = [];
    for (let i = 0; i < 4; i++) {
      const result = await closeDuePeriod(deps, f.tenant.call, f.subscriptionId);
      if (result.closed) drafts.push(result.invoiceId);
    }
    expect(drafts).toHaveLength(4);
    await Promise.all(drafts.map((id) => finalizeInvoice(deps, f.tenant.call, id)));
    const invoices = await Promise.all(drafts.map((id) => invoice(id)));
    expect(invoices.map((i) => i.fromBalanceMinor).toSorted()).toEqual([0n, 0n, 0n, 3000n]);
    expect(await balance()).toBeUndefined();
  });
});

describe('limits', () => {
  it('refuses to credit more than is left of a line', async () => {
    await credit([4000n]);
    await expect(credit([901n])).rejects.toThrow(code('credit_exceeds_line'));
    await expect(credit([900n, 1001n])).rejects.toThrow(code('credit_exceeds_line'));
    await credit([900n, 1000n]);
    expect((await invoice()).creditedMinor).toBe(5900n);
  });

  it('holds when many credits are issued at the same time', async () => {
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => credit([1000n])));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(4);
    for (const result of results) {
      if (result.status === 'rejected') {
        expect(result.reason).toEqual(code('credit_exceeds_line'));
      }
    }
    const numbers = (await invoice()).creditNotes.map((note) => note.number);
    expect(numbers).toEqual(['CN-000001', 'CN-000002', 'CN-000003', 'CN-000004']);
  });

  it('issues one credit note per idempotency key', async () => {
    const key = randomUUID();
    const notes = await Promise.all(Array.from({ length: 6 }, () => credit([500n], { key })));
    expect(new Set(notes.map((note) => note.id)).size).toBe(1);
    expect((await invoice()).creditedMinor).toBe(500n);
    await expect(credit([501n], { key })).rejects.toThrow(code('idempotency_key_reused'));
    app.setNow('2027-03-02T00:00:00Z');
    const next = await billNext();
    await expect(credit([500n], { key, id: next })).rejects.toThrow(code('idempotency_key_reused'));
  });

  it('refuses drafts, void invoices, foreign lines and other organisations', async () => {
    app.setNow('2027-03-02T00:00:00Z');
    const draft = await closeDuePeriod(deps, f.tenant.call, f.subscriptionId);
    const draftId = draft.closed ? draft.invoiceId : '';
    await expect(credit([1n], { id: draftId })).rejects.toThrow(code('invoice_not_finalized'));
    const [foreign] = (await invoice(draftId)).lines;
    await expect(
      createCreditNote(deps, f.tenant.call, invoiceId, {
        idempotencyKey: randomUUID(),
        reason: 'x',
        lines: [{ invoiceLineId: foreign?.id ?? '', amountMinor: 1n }],
      }),
    ).rejects.toThrow(code('unknown_invoice_line'));
    const other = await createBillingFixture(deps, '2027-01-01T00:00:00Z');
    await expect(credit([1n], { fixture: other })).rejects.toThrow(code('not_found'));
    await voidInvoice(deps, f.tenant.call, invoiceId, { reason: 'x' });
    await expect(credit([1n])).rejects.toThrow(code('invoice_not_finalized'));
  });

  it('refuses to void an invoice that was credited', async () => {
    await credit([1n]);
    await expect(voidInvoice(deps, f.tenant.call, invoiceId, { reason: 'x' })).rejects.toThrow(
      code('invoice_partly_settled'),
    );
  });
});

describe('credits and payments', () => {
  const succeed = (attemptId: string, amountMinor: bigint) =>
    withTenant(deps.db, f.tenant.organizationId, (scope) =>
      applyChargeState(scope, deps, f.tenant.call, attemptId, {
        status: 'succeeded',
        amountMinor,
        currency: 'USD',
      }),
    );

  it('wait for a payment in progress', async () => {
    await savePaymentMethod(deps, f, 'pm_fake_slow');
    const attempt = await collect();
    await expect(credit([100n])).rejects.toThrow(code('payment_in_progress'));
    await succeed(attempt?.attemptId ?? '', 5900n);
    await credit([100n]);
    expect(await balance()).toEqual({ currency: 'USD', amountMinor: 100n });
  });

  it('never disagree about the amount when they start at the same time', async () => {
    await savePaymentMethod(deps, f, 'pm_fake_slow');
    const [baseFee] = (await invoice()).lines;
    const creditNow = () =>
      createCreditNote(deps, f.tenant.call, invoiceId, {
        idempotencyKey: randomUUID(),
        reason: 'race',
        lines: [{ invoiceLineId: baseFee?.id ?? '', amountMinor: 100n }],
      });
    for (let round = 0; round < 12; round++) {
      const [payment, note] = await Promise.allSettled([collect(), creditNow()]);
      const state = await invoice();
      const attempt = state.payments.at(-1);
      // The payment always starts. It collects the old amount only if the credit was refused.
      expect(payment?.status).toBe('fulfilled');
      expect(attempt?.amountMinor).toBe(state.totalMinor - state.creditedMinor);
      if (note?.status === 'rejected') expect(note.reason).toEqual(code('payment_in_progress'));
      await withTenant(deps.db, f.tenant.organizationId, (scope) =>
        applyChargeState(scope, deps, f.tenant.call, attempt?.id ?? '', {
          status: 'failed',
          code: 'card_declined',
        }),
      );
    }
    expect((await invoice()).payments).toHaveLength(12);
  });

  it('keep the money when a failed payment turns out to have succeeded after a credit', async () => {
    await savePaymentMethod(deps, f, 'pm_fake_declined');
    const attempt = await collect();
    await credit([900n, 1000n]);
    expect(await succeed(attempt?.attemptId ?? '', 5900n)).toBe('applied');
    expect(await invoice()).toMatchObject({
      paidMinor: 5900n,
      creditedMinor: 1900n,
      toBalanceMinor: 1900n,
      outstandingMinor: 0n,
      nextPaymentAttemptAt: null,
    });
    expect(await balance()).toEqual({ currency: 'USD', amountMinor: 1900n });
  });

  it('account for every cent after any sequence of credits, payments and invoices', async () => {
    const operation = fc.record({
      kind: fc.constantFrom('credit' as const, 'collect' as const, 'bill' as const),
      amount: fc.bigInt(1n, 6000n),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(operation, { maxLength: 12 }), async (operations) => {
        app.setNow('2027-01-01T00:00:00Z');
        f = await createBillingFixture(deps, '2027-01-01T00:00:00Z');
        await savePaymentMethod(deps, f, 'pm_fake_success');
        let month = 2;
        const bill = () => {
          app.setNow(new Date(Date.UTC(2027, month++ - 1, 2)).toISOString());
          return billNext();
        };
        const ids = [await bill()];
        for (const step of operations) {
          const id = ids.at(-1) ?? '';
          if (step.kind === 'bill') ids.push(await bill());
          else if (step.kind === 'collect') await Promise.allSettled([collect(id)]);
          else await Promise.allSettled([credit([step.amount], { id })]);
        }
        const invoices = await Promise.all(ids.map((id) => invoice(id)));
        const sum = (pick: (i: (typeof invoices)[number]) => bigint) =>
          invoices.reduce((total, i) => total + pick(i), 0n);
        expect(invoices.every((i) => i.outstandingMinor >= 0n)).toBe(true);
        expect(invoices.every((i) => i.creditedMinor <= i.totalMinor)).toBe(true);
        expect(sum((i) => i.paidMinor + i.creditedMinor + i.outstandingMinor)).toBe(
          sum((i) => i.totalMinor) + ((await balance())?.amountMinor ?? 0n),
        );
      }),
      { numRuns: 15 },
    );
  });
});

describe('the database', () => {
  const noteRow = (total: bigint) => ({
    organization_id: f.tenant.organizationId,
    invoice_id: invoiceId,
    sequence: 1n,
    number: 'CN-000001',
    total_minor: total,
    reason: 'direct',
    idempotency_key: randomUUID(),
    issued_at: new Date(),
  });
  const insertNote = (total: bigint, lineAmount: bigint) =>
    deps.db.transaction().execute(async (tx) => {
      const { id } = await tx
        .insertInto('credit_notes')
        .values(noteRow(total))
        .returning('id')
        .executeTakeFirstOrThrow();
      const line = await tx
        .selectFrom('invoice_lines')
        .select('id')
        .where('invoice_id', '=', invoiceId)
        .orderBy('position')
        .executeTakeFirstOrThrow();
      await tx
        .insertInto('credit_note_lines')
        .values({
          organization_id: f.tenant.organizationId,
          credit_note_id: id,
          invoice_line_id: line.id,
          amount_minor: lineAmount,
        })
        .execute();
    });

  it('rejects wrong totals and credits above the line, even with direct SQL', async () => {
    await expect(insertNote(2n, 1n)).rejects.toThrow(/does not match its lines/);
    await expect(insertNote(4901n, 4901n)).rejects.toThrow(/cannot exceed/);
    await insertNote(1n, 1n);
  });

  it('rejects a surplus that is not given to the customer', async () => {
    await savePaymentMethod(deps, f, 'pm_fake_success');
    await collect();
    await expect(insertNote(1n, 1n)).rejects.toThrow(/surplus/);
  });

  it('rejects a credit during a payment and a payment of the wrong amount', async () => {
    await savePaymentMethod(deps, f, 'pm_fake_slow');
    const attempt = await collect();
    await expect(insertNote(1n, 1n)).rejects.toThrow(/payment is in progress/);
    const row = await deps.db
      .selectFrom('payment_attempts')
      .selectAll()
      .where('id', '=', attempt?.attemptId ?? '')
      .executeTakeFirstOrThrow();
    await expect(
      deps.db
        .insertInto('payment_attempts')
        .values({ ...row, id: randomUUID(), attempt_number: 2, amount_minor: 1n })
        .execute(),
    ).rejects.toThrow(/outstanding amount/);
  });

  it('rejects changes to issued credit notes and a negative balance', async () => {
    await credit([100n]);
    const { db } = deps;
    const organizationId = f.tenant.organizationId;
    const changes = [
      db
        .updateTable('credit_notes')
        .set({ total_minor: 1n })
        .where('organization_id', '=', organizationId),
      db.deleteFrom('credit_notes').where('organization_id', '=', organizationId),
      db
        .updateTable('credit_note_lines')
        .set({ amount_minor: 1n })
        .where('organization_id', '=', organizationId),
    ];
    for (const change of changes) {
      await expect(change.execute()).rejects.toMatchObject({ code: '23001' });
    }
    await expect(
      db
        .insertInto('customer_balance_entries')
        .values({
          organization_id: f.tenant.organizationId,
          customer_id: f.customerId,
          invoice_id: invoiceId,
          currency: 'USD',
          amount_minor: -1n,
          created_at: new Date(),
        })
        .execute(),
    ).rejects.toThrow(/negative/);
  });
});
