import { authorize } from '@/domain/access';
import { sumCharges } from '@/domain/billing/charges';
import { billingPeriod } from '@/domain/billing/periods';
import { notFound } from '@/domain/errors';
import { recordAudit, type AppDeps, type CallContext } from '../context';
import { lockCustomer } from '../customers/customers';
import { withTenant } from '../db/tenant';
import { computePeriodCharges } from '../usage/period-charges';

export type ClosePeriodResult = { closed: true; invoiceId: string } | { closed: false };

/**
 * Closes the oldest open period of a subscription if it is due, and drafts its invoice.
 *
 * Safe to run any number of times and concurrently. The customer lock lets one caller in at a time,
 * and the winner moves the subscription to its next period in the same transaction, so everyone else
 * finds nothing due. The unique key on (subscription, period_start) backs this up.
 */
export async function closeDuePeriod(
  deps: AppDeps,
  call: CallContext,
  subscriptionId: string,
): Promise<ClosePeriodResult> {
  authorize(call.actor, 'invoices:write');
  return withTenant(deps.db, call.organizationId, async (scope) => {
    const { tx, organizationId } = scope;
    const owner = await tx
      .selectFrom('subscriptions')
      .select('customer_id')
      .where('organization_id', '=', organizationId)
      .where('id', '=', subscriptionId)
      .executeTakeFirst();
    if (!owner) throw notFound('Subscription');

    // Waits for ingestion that is in progress and blocks new ingestion until commit.
    await lockCustomer(scope, owner.customer_id);
    const subscription = await tx
      .selectFrom('subscriptions')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', subscriptionId)
      .executeTakeFirstOrThrow();

    const period = { start: subscription.period_start, end: subscription.period_end };
    if (subscription.status !== 'active' || period.end > closeCutoff(deps))
      return { closed: false };

    const charges = await computePeriodCharges(
      scope,
      {
        id: subscriptionId,
        customerId: owner.customer_id,
        planVersionId: subscription.plan_version_id,
      },
      period,
    );
    const { plan } = charges.at(-1) ?? charges[0];
    const lines = charges.flatMap((segment) => segment.lines);
    const { id: invoiceId } = await tx
      .insertInto('invoices')
      .values({
        organization_id: organizationId,
        customer_id: owner.customer_id,
        subscription_id: subscriptionId,
        // The plan at the end of the period. Each line refers to the price it was charged at.
        plan_version_id: plan.id,
        currency: plan.currency,
        total_minor: sumCharges(lines),
        period_start: period.start,
        period_end: period.end,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await tx
      .insertInto('invoice_lines')
      .values(
        lines.map((line, position) => ({
          organization_id: organizationId,
          invoice_id: invoiceId,
          position,
          kind: line.kind,
          description: line.description,
          price_id: line.priceId,
          meter_id: line.meterId,
          service_start: line.serviceStart,
          service_end: line.serviceEnd,
          quantity: line.quantity,
          amount_minor: line.amountMinor,
          details: JSON.stringify(line.details),
        })),
      )
      .execute();

    await tx
      .updateTable('customers')
      .set({ usage_closed_through: period.end })
      .where('organization_id', '=', organizationId)
      .where('id', '=', owner.customer_id)
      .execute();
    const isLastPeriod = subscription.ends_at !== null && subscription.ends_at <= period.end;
    const nextIndex = subscription.period_index + 1;
    const next = billingPeriod(subscription.anchor, plan.interval, nextIndex);
    await tx
      .updateTable('subscriptions')
      .set(
        isLastPeriod
          ? { status: 'ended' }
          : { period_index: nextIndex, period_start: next.start, period_end: next.end },
      )
      .where('organization_id', '=', organizationId)
      .where('id', '=', subscriptionId)
      .execute();
    await recordAudit(scope, call, {
      action: 'subscription.period_closed',
      entityType: 'subscription',
      entityId: subscriptionId,
      data: { invoiceId, periodStart: period.start.toISOString() },
    });
    return { closed: true, invoiceId };
  });
}

/** Periods that ended before this instant are due: the grace time lets stragglers arrive first. */
export function closeCutoff(deps: Pick<AppDeps, 'env' | 'now'>): Date {
  return new Date(deps.now().getTime() - deps.env.PERIOD_CLOSE_GRACE_MINUTES * 60_000);
}
