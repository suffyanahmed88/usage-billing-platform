import { authorize } from '@/domain/access';
import { nextCollectionAttempt } from '@/domain/billing/dunning';
import { conflict } from '@/domain/errors';
import { parseCurrency } from '@/domain/money/money';
import { recordAudit, type AppDeps, type CallContext } from '../context';
import { withTenant, type TenantScope } from '../db/tenant';
import { moveSurplusToBalance } from '../invoicing/customer-balance';
import { lockInvoice } from '../invoicing/invoices';
import { findAccount } from './accounts';
import { ProviderRejectedError, ProviderUnavailableError, type ChargeState } from './provider';
import { requestReview } from './reviews';

const FIRST_CHECK_MS = 2 * 60_000;
const MAX_CHECK_DELAY_MS = 60 * 60_000;

/**
 * Starts collecting an invoice. `scheduled` runs respect the retry schedule; `manual` ones do not.
 * The attempt is committed before the provider is contacted, so a crash cannot hide a charge.
 * Returns the attempt, or null when a scheduled run finds nothing to do.
 */
export async function collectInvoice(
  deps: AppDeps,
  call: CallContext,
  invoiceId: string,
  trigger: 'scheduled' | 'manual',
): Promise<{ attemptId: string } | null> {
  authorize(call.actor, 'invoices:write');
  const attemptId = await withTenant(deps.db, call.organizationId, (scope) =>
    beginAttempt(scope, deps, call, invoiceId, trigger),
  );
  if (attemptId === null) return null;
  await resumeAttempt(deps, call, attemptId);
  return { attemptId };
}

async function beginAttempt(
  scope: TenantScope,
  deps: AppDeps,
  call: CallContext,
  invoiceId: string,
  trigger: 'scheduled' | 'manual',
): Promise<string | null> {
  const { tx, organizationId } = scope;
  // The lock makes concurrent callers take turns. The later ones see the attempt of the first.
  const invoice = await lockInvoice(scope, invoiceId);
  const { outstanding_minor: outstanding, payment_status: status } = await tx
    .selectFrom('invoice_balances')
    .select(['outstanding_minor', 'payment_status'])
    .where('organization_id', '=', organizationId)
    .where('invoice_id', '=', invoiceId)
    .executeTakeFirstOrThrow();
  const schedule = await tx
    .selectFrom('invoice_collections')
    .select('next_attempt_at')
    .where('organization_id', '=', organizationId)
    .where('invoice_id', '=', invoiceId)
    .executeTakeFirst();
  const account = await findAccount(scope, deps, invoice.customerId);

  if (trigger === 'scheduled') {
    const due = schedule?.next_attempt_at != null && schedule.next_attempt_at <= deps.now();
    if (!due || !outstanding || status === 'processing' || !account?.payment_method_id) return null;
  }
  if (!outstanding) {
    throw conflict('nothing_to_collect', 'This invoice has no outstanding amount.');
  }
  if (status === 'processing') {
    throw conflict('payment_in_progress', 'A payment for this invoice is already in progress.');
  }
  if (!account?.payment_method_id) {
    throw conflict('no_payment_method', 'The customer has no saved payment method.');
  }

  const { last } = await tx
    .selectFrom('payment_attempts')
    .select((eb) => eb.fn.max('attempt_number').as('last'))
    .where('organization_id', '=', organizationId)
    .where('invoice_id', '=', invoiceId)
    .executeTakeFirstOrThrow();
  const now = deps.now();
  const { id } = await tx
    .insertInto('payment_attempts')
    .values({
      organization_id: organizationId,
      invoice_id: invoiceId,
      attempt_number: ((last as number | null) ?? 0) + 1,
      provider: deps.payments.name,
      provider_customer_id: account.provider_customer_id,
      payment_method_id: account.payment_method_id,
      amount_minor: outstanding,
      currency: invoice.currency,
      created_at: now,
      next_check_at: new Date(now.getTime() + FIRST_CHECK_MS),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await setNextAttempt(scope, invoiceId, null);
  await recordAudit(scope, call, {
    action: 'payment.started',
    entityType: 'invoice',
    entityId: invoiceId,
    data: { attemptId: id, trigger },
  });
  return id;
}

/**
 * Moves a pending attempt forward: creates the charge, confirms it, or finds out what became of it. The
 * same code handles the first run and every check after a timeout or a crash, and it may run twice at
 * once. A charge that exists is always read before it is confirmed, so an unknown outcome is
 * looked up rather than charged again.
 */
export async function resumeAttempt(
  deps: AppDeps,
  call: CallContext,
  attemptId: string,
): Promise<void> {
  authorize(call.actor, 'invoices:write');
  const attempt = await withTenant(deps.db, call.organizationId, ({ tx, organizationId }) =>
    tx
      .selectFrom('payment_attempts')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', attemptId)
      .executeTakeFirstOrThrow(),
  );
  if (attempt.status !== 'pending') return;
  if (attempt.provider !== deps.payments.name) {
    throw new Error(`attempt ${attemptId} belongs to provider ${attempt.provider}`);
  }

  const request = {
    organizationId: call.organizationId,
    attemptId,
    amountMinor: attempt.amount_minor,
    currency: parseCurrency(attempt.currency),
    providerCustomerId: attempt.provider_customer_id,
    paymentMethodId: attempt.payment_method_id,
    idempotencyKey: attempt.idempotency_key,
  };
  let state: ChargeState;
  try {
    let chargeId = attempt.provider_payment_id;
    if (chargeId === null) {
      chargeId = await deps.payments.createCharge(request);
      await storeChargeId(deps, call, attemptId, chargeId);
      state = { status: 'unconfirmed' };
    } else {
      state = await deps.payments.getCharge(chargeId);
    }
    if (state.status === 'unconfirmed') {
      state = await deps.payments.confirmCharge(chargeId, request);
    }
  } catch (error) {
    if (error instanceof ProviderRejectedError) {
      state = { status: 'failed', code: error.code };
    } else if (error instanceof ProviderUnavailableError) {
      deps.logger.warn(
        { err: error, requestId: call.requestId, attemptId, checks: attempt.check_count },
        'payment outcome unknown, will check again',
      );
      state = { status: 'processing' };
    } else {
      throw error;
    }
  }
  await withTenant(deps.db, call.organizationId, (scope) =>
    applyChargeState(scope, deps, call, attemptId, state),
  );
}

async function storeChargeId(
  deps: AppDeps,
  call: CallContext,
  attemptId: string,
  chargeId: string,
): Promise<void> {
  await withTenant(deps.db, call.organizationId, ({ tx, organizationId }) =>
    tx
      .updateTable('payment_attempts')
      .set({ provider_payment_id: chargeId })
      .where('organization_id', '=', organizationId)
      .where('id', '=', attemptId)
      .where('status', '=', 'pending')
      .where('provider_payment_id', 'is', null)
      .execute(),
  );
}

export type ApplyResult = 'applied' | 'ignored' | 'needs_review';

/**
 * Records what the provider says about a charge, from an API answer or a webhook, in any order and any
 * number of times. A success is final. A success reported after a failure is believed, because money
 * moved, unless another attempt may also have taken money: then a person has to look. If the invoice was
 * credited in the meantime, the surplus goes to the customer's balance.
 */
export async function applyChargeState(
  scope: TenantScope,
  deps: AppDeps,
  call: CallContext,
  attemptId: string,
  state: ChargeState,
): Promise<ApplyResult> {
  const { tx, organizationId } = scope;
  const reference = await tx
    .selectFrom('payment_attempts')
    .select('invoice_id')
    .where('organization_id', '=', organizationId)
    .where('id', '=', attemptId)
    .executeTakeFirst();
  if (!reference) return 'ignored';
  const invoice = await lockInvoice(scope, reference.invoice_id);
  const attempt = await tx
    .selectFrom('payment_attempts')
    .select(['status', 'amount_minor', 'currency', 'check_count'])
    .where('organization_id', '=', organizationId)
    .where('id', '=', attemptId)
    .executeTakeFirstOrThrow();
  const update = tx
    .updateTable('payment_attempts')
    .where('organization_id', '=', organizationId)
    .where('id', '=', attemptId);
  const now = deps.now();

  switch (state.status) {
    case 'unconfirmed':
    case 'processing': {
      if (attempt.status !== 'pending') return 'ignored';
      const delay = Math.min(FIRST_CHECK_MS * 2 ** attempt.check_count, MAX_CHECK_DELAY_MS);
      await update
        .set({
          check_count: attempt.check_count + 1,
          next_check_at: new Date(now.getTime() + delay),
        })
        .execute();
      return 'applied';
    }
    case 'failed': {
      if (attempt.status !== 'pending') return 'ignored';
      await update
        .set({
          status: 'failed',
          failure_code: state.code.slice(0, 100),
          settled_at: now,
          next_check_at: null,
        })
        .execute();
      await scheduleRetry(scope, invoice.id, now);
      await recordAudit(scope, call, {
        action: 'payment.failed',
        entityType: 'invoice',
        entityId: invoice.id,
        data: { attemptId, code: state.code },
      });
      return 'applied';
    }
    case 'succeeded': {
      if (attempt.status === 'succeeded') return 'ignored';
      const matches =
        state.amountMinor === attempt.amount_minor && state.currency === attempt.currency;
      const other = await tx
        .selectFrom('payment_attempts')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('invoice_id', '=', invoice.id)
        .where('id', '!=', attemptId)
        .where('status', 'in', ['pending', 'succeeded'])
        .executeTakeFirst();
      if (!matches || other || invoice.status !== 'finalized') {
        deps.logger.error(
          { requestId: call.requestId, attemptId, matches, otherAttempt: other?.id },
          'payment needs review',
        );
        await requestReview(
          scope,
          attemptId,
          {
            reason: !matches ? 'amount_mismatch' : other ? 'other_payment' : 'invoice_not_open',
            amountMinor: state.amountMinor,
            currency: state.currency,
          },
          now,
        );
        if (attempt.status === 'pending') {
          await update
            .set({ next_check_at: new Date(now.getTime() + MAX_CHECK_DELAY_MS) })
            .execute();
        }
        return 'needs_review';
      }
      await update
        .set({ status: 'succeeded', failure_code: null, settled_at: now, next_check_at: null })
        .execute();
      await moveSurplusToBalance(scope, invoice, { paymentAttemptId: attemptId }, now);
      await setNextAttempt(scope, invoice.id, null);
      await recordAudit(scope, call, {
        action: 'payment.succeeded',
        entityType: 'invoice',
        entityId: invoice.id,
        data: { attemptId },
      });
      return 'applied';
    }
  }
}

async function scheduleRetry(scope: TenantScope, invoiceId: string, now: Date): Promise<void> {
  const { failed_attempts: failed } = await scope.tx
    .updateTable('invoice_collections')
    .set((eb) => ({ failed_attempts: eb('failed_attempts', '+', 1) }))
    .where('organization_id', '=', scope.organizationId)
    .where('invoice_id', '=', invoiceId)
    .returning('failed_attempts')
    .executeTakeFirstOrThrow();
  await setNextAttempt(scope, invoiceId, nextCollectionAttempt(failed, now));
}

export async function setNextAttempt(
  { tx, organizationId }: TenantScope,
  invoiceId: string,
  nextAttemptAt: Date | null,
): Promise<void> {
  await tx
    .updateTable('invoice_collections')
    .set({ next_attempt_at: nextAttemptAt })
    .where('organization_id', '=', organizationId)
    .where('invoice_id', '=', invoiceId)
    .execute();
}
