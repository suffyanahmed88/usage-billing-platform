import { authorize } from '@/domain/access';
import { notFound } from '@/domain/errors';
import { recordAudit, type AppDeps, type CallContext } from '../context';
import { withTenant, type TenantScope } from '../db/tenant';

const REVIEWS_SHOWN = 50;

export type ReviewReason =
  /** The provider collected another amount or currency than we asked for. */
  | 'amount_mismatch'
  /** Another payment of the same invoice succeeded or may still succeed. */
  | 'other_payment'
  /** The invoice was voided in the meantime. */
  | 'invoice_not_open';

export interface PaymentReview {
  attemptId: string;
  invoiceId: string;
  invoiceNumber: string;
  customerName: string;
  reason: ReviewReason;
  reportedAmountMinor: bigint;
  reportedCurrency: string;
  createdAt: Date;
}

/** Remembers the first report. The provider repeats it, and so do our own status checks. */
export async function requestReview(
  { tx, organizationId }: TenantScope,
  attemptId: string,
  report: { reason: ReviewReason; amountMinor: bigint; currency: string },
  now: Date,
): Promise<void> {
  await tx
    .insertInto('payment_reviews')
    .values({
      organization_id: organizationId,
      payment_attempt_id: attemptId,
      reason: report.reason,
      reported_amount_minor: report.amountMinor,
      reported_currency: report.currency,
      created_at: now,
    })
    .onConflict((oc) => oc.columns(['organization_id', 'payment_attempt_id']).doNothing())
    .execute();
}

/**
 * Payments that wait for a decision, oldest first. An attempt that was applied after all, for example
 * because the other payment failed in the end, needs no decision any more.
 */
export async function listPaymentReviews(
  deps: AppDeps,
  call: CallContext,
): Promise<PaymentReview[]> {
  authorize(call.actor, 'invoices:read');
  const rows = await withTenant(deps.db, call.organizationId, ({ tx, organizationId }) =>
    tx
      .selectFrom('payment_reviews as r')
      .innerJoin('payment_attempts as a', (join) =>
        join
          .onRef('a.organization_id', '=', 'r.organization_id')
          .onRef('a.id', '=', 'r.payment_attempt_id'),
      )
      .innerJoin('invoices as i', 'i.id', 'a.invoice_id')
      .innerJoin('customers as c', 'c.id', 'i.customer_id')
      .select([
        'a.id as attemptId',
        'i.id as invoiceId',
        'i.number as invoiceNumber',
        'c.name as customerName',
        'r.reason',
        'r.reported_amount_minor as reportedAmountMinor',
        'r.reported_currency as reportedCurrency',
        'r.created_at as createdAt',
      ])
      .where('r.organization_id', '=', organizationId)
      .where('r.resolved_at', 'is', null)
      .where('a.status', '!=', 'succeeded')
      .orderBy('r.created_at')
      .limit(REVIEWS_SHOWN)
      .execute(),
  );
  return rows.map((row) => ({
    ...row,
    invoiceNumber: row.invoiceNumber ?? '',
    reason: row.reason as ReviewReason,
  }));
}

/** Takes a payment off the list after a person settled it at the provider. It moves no money. */
export async function resolvePaymentReview(
  deps: AppDeps,
  call: CallContext,
  attemptId: string,
): Promise<void> {
  authorize(call.actor, 'invoices:write');
  await withTenant(deps.db, call.organizationId, async (scope) => {
    const review = await scope.tx
      .updateTable('payment_reviews')
      .set({ resolved_at: deps.now(), resolved_by: call.actor.id })
      .where('organization_id', '=', scope.organizationId)
      .where('payment_attempt_id', '=', attemptId)
      .where('resolved_at', 'is', null)
      .returning('reason')
      .executeTakeFirst();
    if (!review) throw notFound('Payment review');
    await recordAudit(scope, call, {
      action: 'payment.review_resolved',
      entityType: 'payment_attempt',
      entityId: attemptId,
      data: { reason: review.reason },
    });
  });
}
