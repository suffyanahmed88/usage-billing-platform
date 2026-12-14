import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as webhookRoute } from '@/app/api/webhooks/[provider]/route';
import { getDeps } from '@/server/deps';
import type { AppDeps } from '@/server/context';
import {
  billSubscription,
  findDueCollections,
  findUnsettledAttempts,
} from '@/server/invoicing/billing-run';
import { getInvoice } from '@/server/invoicing/invoice-queries';
import { voidInvoice } from '@/server/invoicing/invoices';
import { collectInvoice, resumeAttempt } from '@/server/payments/collect';
import { listPaymentReviews, resolvePaymentReview } from '@/server/payments/reviews';
import { completeFakeSetup } from '@/server/payments/fake-checkout';
import { signFakeEvent, type FakeEvent } from '@/server/payments/fake-provider';
import { ProviderUnavailableError } from '@/server/payments/provider';
import { handleWebhook } from '@/server/payments/webhooks';
import { createTestApp } from '../support/app';
import {
  createBillingFixture,
  openPaymentSetup,
  savePaymentMethod,
  type BillingFixture,
} from '../support/billing';

const app = createTestApp();
const { deps } = app;
let f: BillingFixture;
let invoiceId: string;

beforeEach(async () => {
  app.setNow('2027-01-01T00:00:00Z');
  f = await createBillingFixture(deps, '2027-01-01T00:00:00Z');
  app.setNow('2027-02-02T00:00:00Z');
  const [id] = await billSubscription(deps, f.tenant.call, f.subscriptionId);
  invoiceId = id ?? '';
});
afterAll(() => app.close());

const code = (value: string) => expect.objectContaining({ code: value }) as Error;
const invoice = (fixture = f) => getInvoice(deps, fixture.tenant.call, invoiceId);
const collect = (using: AppDeps = deps, trigger: 'manual' | 'scheduled' = 'manual') =>
  collectInvoice(using, f.tenant.call, invoiceId, trigger);
const pendingAttempt = async () => {
  const attempt = (await invoice()).payments.find((payment) => payment.status === 'pending');
  if (!attempt) throw new Error('no pending attempt');
  return attempt.id;
};
/** The same dependencies with some provider calls replaced and all of them counted. */
const withProvider = (overrides: Partial<AppDeps['payments']> = {}) => {
  const payments = { ...deps.payments, ...overrides };
  const createCharge = vi.spyOn(payments, 'createCharge');
  const confirmCharge = vi.spyOn(payments, 'confirmCharge');
  return { createCharge, confirmCharge, deps: { ...deps, payments } };
};
const noAnswer = () => Promise.reject(new ProviderUnavailableError('timeout'));

describe('collecting an invoice', () => {
  it('marks it paid through the payment record and leaves the invoice untouched', async () => {
    const row = () =>
      deps.db
        .selectFrom('invoices')
        .selectAll()
        .where('id', '=', invoiceId)
        .executeTakeFirstOrThrow();
    const before = await row();
    expect(await invoice()).toMatchObject({ paymentStatus: 'unpaid', outstandingMinor: 4900n });
    await savePaymentMethod(deps, f, 'pm_fake_success');
    await collect(deps, 'scheduled');
    expect(await invoice()).toMatchObject({
      paymentStatus: 'paid',
      outstandingMinor: 0n,
      nextPaymentAttemptAt: null,
      payments: [{ status: 'succeeded', amountMinor: 4900n }],
    });
    expect(await row()).toEqual(before);
  });

  it.each(['manual', 'scheduled'] as const)(
    'charges once when many %s runs start together',
    async (trigger) => {
      await savePaymentMethod(deps, f, 'pm_fake_success');
      const provider = withProvider();
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, () => collect(provider.deps, trigger)),
      );
      expect(provider.confirmCharge).toHaveBeenCalledTimes(1);
      // The other seven are told why, rather than failing on a database constraint.
      const started = results.filter((r) => r.status === 'fulfilled' && r.value !== null);
      expect(started).toHaveLength(1);
      for (const result of results) {
        if (result.status === 'fulfilled') continue;
        expect(trigger).toBe('manual');
        expect(result.reason).toMatchObject({
          code: expect.stringMatching(/^(payment_in_progress|nothing_to_collect)$/) as string,
        });
      }
      expect((await invoice()).payments).toHaveLength(1);
    },
  );

  it('refuses to collect twice, without a method, or for another organisation', async () => {
    await expect(collect()).rejects.toThrow(code('no_payment_method'));
    expect(await collect(deps, 'scheduled')).toBeNull();
    const other = await createBillingFixture(deps, '2027-02-01T00:00:00Z');
    await expect(collectInvoice(deps, other.tenant.call, invoiceId, 'manual')).rejects.toThrow(
      code('not_found'),
    );
    await savePaymentMethod(deps, f, 'pm_fake_success');
    await collect();
    await expect(collect()).rejects.toThrow(code('nothing_to_collect'));
  });

  it('has a unique index as a backstop against a second live attempt', async () => {
    await savePaymentMethod(deps, f, 'pm_fake_slow');
    await collect();
    const attempt = await deps.db
      .selectFrom('payment_attempts')
      .selectAll()
      .where('invoice_id', '=', invoiceId)
      .executeTakeFirstOrThrow();
    const copy = { ...attempt, id: randomUUID(), idempotency_key: randomUUID(), attempt_number: 2 };
    await expect(
      deps.db
        .insertInto('payment_attempts')
        .values({ ...copy, provider_payment_id: null })
        .execute(),
    ).rejects.toMatchObject({ constraint: 'payment_attempts_one_live_per_invoice' });
  });
});

describe('unknown outcomes', () => {
  it('looks up a charge whose confirmation timed out instead of charging again', async () => {
    await savePaymentMethod(deps, f, 'pm_fake_timeout');
    const provider = withProvider();
    await collect(provider.deps);
    expect((await invoice()).paymentStatus).toBe('processing');

    app.setNow('2027-02-02T00:03:00Z');
    const attemptId = await pendingAttempt();
    expect(await findUnsettledAttempts(deps, 500)).toContainEqual({
      organizationId: f.tenant.organizationId,
      attemptId,
    });
    await resumeAttempt(provider.deps, f.tenant.call, attemptId);
    expect((await invoice()).paymentStatus).toBe('paid');
    expect(provider.createCharge).toHaveBeenCalledTimes(1);
    expect(provider.confirmCharge).toHaveBeenCalledTimes(1);
  });

  it('finds the same charge again when the answer to its creation was lost', async () => {
    await savePaymentMethod(deps, f, 'pm_fake_success');
    const created: string[] = [];
    const lossy = withProvider({
      createCharge: async (request) => {
        created.push(await deps.payments.createCharge(request));
        return noAnswer();
      },
    });
    await collect(lossy.deps);
    const recovering = withProvider({
      createCharge: async (request) => {
        created.push(await deps.payments.createCharge(request));
        return created.at(-1) ?? '';
      },
    });
    await resumeAttempt(recovering.deps, f.tenant.call, await pendingAttempt());
    expect(created).toHaveLength(2);
    expect(new Set(created).size).toBe(1);
    expect((await invoice()).paymentStatus).toBe('paid');
  });

  it('stays pending, with growing pauses, while the provider is down', async () => {
    await savePaymentMethod(deps, f, 'pm_fake_success');
    const down = withProvider({ createCharge: noAnswer });
    await collect(down.deps);
    const attemptId = await pendingAttempt();
    const nextCheck = async () =>
      (
        await deps.db
          .selectFrom('payment_attempts')
          .select('next_check_at')
          .where('id', '=', attemptId)
          .executeTakeFirstOrThrow()
      ).next_check_at?.getTime() ?? 0;
    const pauses: number[] = [];
    for (let i = 0; i < 7; i++) {
      pauses.push((await nextCheck()) - deps.now().getTime());
      await resumeAttempt(down.deps, f.tenant.call, attemptId);
    }
    expect(pauses.map((ms) => ms / 60_000)).toEqual([2, 4, 8, 16, 32, 60, 60]);
    await expect(collect()).rejects.toThrow(code('payment_in_progress'));
  });
});

describe('declined payments', () => {
  it('are retried on schedule a limited number of times, and again with a new method', async () => {
    await savePaymentMethod(deps, f, 'pm_fake_declined');
    const dates: string[] = [];
    for (let i = 0; i < 10; i++) {
      await collect(deps, 'scheduled');
      const next = (await invoice()).nextPaymentAttemptAt;
      if (!next) break;
      dates.push(next.toISOString().slice(0, 10));
      expect(await collect(deps, 'scheduled')).toBeNull();
      app.setNow(next.toISOString());
    }
    expect(dates).toEqual(['2027-02-03', '2027-02-06', '2027-02-11', '2027-02-18']);
    const exhausted = await invoice();
    expect(exhausted.paymentStatus).toBe('payment_failed');
    expect(exhausted.payments.map((payment) => payment.failureCode)).toEqual(
      Array.from({ length: 5 }, () => 'card_declined'),
    );

    await savePaymentMethod(deps, f, 'pm_fake_success');
    expect(await findDueCollections(deps, 500)).toContainEqual({
      organizationId: f.tenant.organizationId,
      invoiceId,
    });
    await collect(deps, 'scheduled');
    expect((await invoice()).paymentStatus).toBe('paid');
  });
});

describe('webhooks', () => {
  const event = (overrides: Partial<FakeEvent>): FakeEvent => ({
    id: `evt_${randomUUID()}`,
    type: 'payment.succeeded',
    objectId: 'fake_pay_x',
    organizationId: f.tenant.organizationId,
    amountMinor: '4900',
    currency: 'USD',
    ...overrides,
  });
  const deliver = (payload: FakeEvent) => {
    const signed = signFakeEvent(payload, deps.env.PAYMENT_WEBHOOK_SECRET, deps.now());
    return handleWebhook(deps, randomUUID(), signed.rawBody, signed.headers);
  };
  const startSlowPayment = async () => {
    await savePaymentMethod(deps, f, 'pm_fake_slow');
    await collect();
    return pendingAttempt();
  };
  const failThenPay = async () => {
    await savePaymentMethod(deps, f, 'pm_fake_declined');
    await collect();
    return (await invoice()).payments[0]?.id ?? '';
  };

  it('apply once when the same event is delivered many times at once, and later again', async () => {
    const payload = event({ attemptId: await startSlowPayment() });
    const results = await Promise.all(Array.from({ length: 6 }, () => deliver(payload)));
    expect(results.toSorted()).toEqual([
      'applied',
      ...Array.from({ length: 5 }, () => 'duplicate'),
    ]);
    expect(await deliver(payload)).toBe('duplicate');
    const audit = await deps.db
      .selectFrom('audit_log')
      .select('id')
      .where('entity_id', '=', invoiceId)
      .where('action', '=', 'payment.succeeded')
      .execute();
    expect(audit).toHaveLength(1);
  });

  it('ignore news that arrives after the final result', async () => {
    const attemptId = await startSlowPayment();
    await deliver(event({ attemptId }));
    expect(await deliver(event({ attemptId, type: 'payment.processing' }))).toBe('ignored');
    expect(await deliver(event({ attemptId, type: 'payment.failed' }))).toBe('ignored');
    expect(await deliver(event({ attemptId }))).toBe('ignored');
    expect((await invoice()).paymentStatus).toBe('paid');
  });

  it('agree with a status check that runs at the same time', async () => {
    const attemptId = await startSlowPayment();
    app.setNow('2027-02-02T00:05:00Z');
    await Promise.all([
      deliver(event({ attemptId })),
      resumeAttempt(deps, f.tenant.call, attemptId),
      resumeAttempt(deps, f.tenant.call, attemptId),
    ]);
    expect((await invoice()).payments).toMatchObject([{ status: 'succeeded' }]);
  });

  it('believe a success that arrives after a failure', async () => {
    expect(await deliver(event({ attemptId: await failThenPay() }))).toBe('applied');
    expect(await invoice()).toMatchObject({ paymentStatus: 'paid', nextPaymentAttemptAt: null });
  });

  it('ask for review when money may have moved twice or the amount differs', async () => {
    const first = await failThenPay();
    await savePaymentMethod(deps, f, 'pm_fake_slow');
    await collect();
    expect(await deliver(event({ attemptId: first }))).toBe('needs_review');
    const second = await pendingAttempt();
    expect(await deliver(event({ attemptId: second, amountMinor: '1' }))).toBe('needs_review');
    expect((await invoice()).paymentStatus).toBe('processing');

    const reviews = () => listPaymentReviews(deps, f.tenant.call);
    expect(await reviews()).toMatchObject([
      { attemptId: first, invoiceId, reason: 'other_payment', reportedAmountMinor: 4900n },
      { attemptId: second, invoiceId, reason: 'amount_mismatch', reportedAmountMinor: 1n },
    ]);
    const other = await createBillingFixture(deps, '2027-02-01T00:00:00Z');
    expect(await listPaymentReviews(deps, other.tenant.call)).toEqual([]);
    await expect(resolvePaymentReview(deps, other.tenant.call, first)).rejects.toThrow(
      code('not_found'),
    );
    const member = { ...f.tenant.call, actor: { type: 'user', id: 'x', role: 'member' } as const };
    await expect(resolvePaymentReview(deps, member, first)).rejects.toThrow(code('forbidden'));

    // The other payment turns out to be correct, and a person settles the double one.
    expect(await deliver(event({ attemptId: second }))).toBe('applied');
    expect(await reviews()).toMatchObject([{ attemptId: first }]);
    await resolvePaymentReview(deps, f.tenant.call, first);
    expect(await deliver(event({ attemptId: first }))).toBe('needs_review');
    expect(await reviews()).toEqual([]);
  });

  it('cannot reach an attempt through another organisation', async () => {
    const attemptId = await startSlowPayment();
    const other = await createBillingFixture(deps, '2027-02-01T00:00:00Z');
    const organizationId = other.tenant.organizationId;
    expect(await deliver(event({ attemptId, organizationId }))).toBe('ignored');
    expect((await invoice()).paymentStatus).toBe('processing');
  });

  it('do not let an older setup replace a newer payment method', async () => {
    const older = await openPaymentSetup(deps, f);
    const newer = await openPaymentSetup(deps, f);
    await completeFakeSetup(deps, randomUUID(), newer, 'pm_fake_success');
    await completeFakeSetup(deps, randomUUID(), older, 'pm_fake_declined');
    const account = await deps.db
      .selectFrom('payment_accounts')
      .select('payment_method_id')
      .where('customer_id', '=', f.customerId)
      .executeTakeFirstOrThrow();
    expect(account.payment_method_id).toBe('pm_fake_success');
  });

  it('leave no trace when processing fails, so the provider can retry', async () => {
    const payload = event({ attemptId: await startSlowPayment() });
    const signed = signFakeEvent(payload, deps.env.PAYMENT_WEBHOOK_SECRET, deps.now());
    const broken = {
      ...deps,
      logger: deps.logger,
      now: vi
        .fn(deps.now)
        .mockImplementationOnce(deps.now)
        .mockImplementationOnce(deps.now)
        .mockImplementationOnce(() => {
          throw new Error('crash in the middle');
        }),
    };
    await expect(
      handleWebhook(broken, randomUUID(), signed.rawBody, signed.headers),
    ).rejects.toThrow('crash in the middle');
    expect(await deliver(payload)).toBe('applied');
  });

  it('are rejected over HTTP without a valid, recent signature', async () => {
    const routeDeps = getDeps();
    const send = (provider: string, body: string, headers: Headers) =>
      webhookRoute(
        new Request(`http://localhost:3200/api/webhooks/${provider}`, {
          method: 'POST',
          body,
          headers,
        }),
        { params: Promise.resolve({ provider }) },
      );
    const payload = event({ type: 'unrelated.event' });
    const secret = routeDeps.env.PAYMENT_WEBHOOK_SECRET;
    const fresh = signFakeEvent(payload, secret, new Date());
    const old = signFakeEvent(payload, secret, new Date(Date.now() - 301_000));
    const forged = signFakeEvent(payload, 'whsec_somebody_else', new Date());

    expect((await send('fake', fresh.rawBody, new Headers())).status).toBe(422);
    expect((await send('fake', `${fresh.rawBody} `, fresh.headers)).status).toBe(422);
    expect((await send('fake', old.rawBody, old.headers)).status).toBe(422);
    expect((await send('fake', forged.rawBody, forged.headers)).status).toBe(422);
    expect((await send('stripe', fresh.rawBody, fresh.headers)).status).toBe(404);
    const stored = () =>
      routeDeps.db
        .selectFrom('webhook_events')
        .select('outcome')
        .where('event_id', '=', payload.id)
        .execute();
    expect(await stored()).toEqual([]);
    expect((await send('fake', fresh.rawBody, fresh.headers)).status).toBe(200);
    expect(await stored()).toEqual([{ outcome: 'ignored' }]);
    await routeDeps.db.destroy();
    await routeDeps.redis.quit();
  });
});

describe('frozen records', () => {
  it('an invoice with a live payment cannot be voided, even with direct SQL', async () => {
    await savePaymentMethod(deps, f, 'pm_fake_success');
    await collect();
    await expect(voidInvoice(deps, f.tenant.call, invoiceId, { reason: 'x' })).rejects.toThrow(
      code('invoice_paid'),
    );
    await expect(
      deps.db
        .updateTable('invoices')
        .set({ status: 'void', voided_at: new Date(), void_reason: 'x' })
        .where('id', '=', invoiceId)
        .execute(),
    ).rejects.toMatchObject({ code: '23001' });
  });

  it('a void invoice is not collected', async () => {
    await savePaymentMethod(deps, f, 'pm_fake_success');
    await voidInvoice(deps, f.tenant.call, invoiceId, { reason: 'Wrong plan' });
    expect(await collect(deps, 'scheduled')).toBeNull();
    await expect(collect()).rejects.toThrow(code('nothing_to_collect'));
    expect((await invoice()).paymentStatus).toBe('void');
  });

  it('a successful payment cannot be changed or deleted', async () => {
    await savePaymentMethod(deps, f, 'pm_fake_success');
    await collect();
    const { db } = deps;
    const attempts = [
      db.updateTable('payment_attempts').set({ amount_minor: 1n }),
      db.updateTable('payment_attempts').set({ status: 'failed', failure_code: 'x' }),
      db.deleteFrom('payment_attempts'),
    ];
    for (const attempt of attempts) {
      const query = attempt as ReturnType<typeof db.deleteFrom<'payment_attempts'>>;
      await expect(query.where('invoice_id', '=', invoiceId).execute()).rejects.toMatchObject({
        code: '23001',
      });
    }
  });
});
