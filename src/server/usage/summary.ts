import { sql } from 'kysely';
import { authorize } from '@/domain/access';
import {
  computeChargeLines,
  sumCharges,
  type ChargeLine,
  type MeterUsage,
} from '@/domain/billing/charges';
import type { Period } from '@/domain/billing/periods';
import type { Currency } from '@/domain/money/money';
import { loadPlanVersion } from '../catalog/plans';
import type { AppDeps, CallContext } from '../context';
import { withTenant, type TenantScope } from '../db/tenant';

/** Totals per meter, summed by Postgres. The result has one row per meter, not per event. */
export async function sumUsage(
  { tx, organizationId }: TenantScope,
  customerId: string,
  period: Period,
): Promise<MeterUsage[]> {
  return tx
    .selectFrom('usage_events')
    .select([
      'meter_id as meterId',
      sql<string>`sum(quantity)`.as('quantity'),
      sql<string>`coalesce(sum(quantity) filter (where occurred_at < attributed_at), 0)`.as(
        'lateQuantity',
      ),
    ])
    .where('organization_id', '=', organizationId)
    .where('customer_id', '=', customerId)
    .where('attributed_at', '>=', period.start)
    .where('attributed_at', '<', period.end)
    .groupBy('meter_id')
    .execute();
}

export interface CurrentUsage {
  subscriptionId: string;
  planName: string;
  planVersion: number;
  currency: Currency;
  periodStart: Date;
  periodEnd: Date;
  endsAt: Date | null;
  lines: (ChargeLine & { unit: string | null })[];
  /** What the invoice would be if the period ended now. Flat fees count in full. */
  estimatedTotalMinor: bigint;
}

/** Usage and estimated charges of the open period, or null without an active subscription. */
export async function getCurrentUsage(
  deps: AppDeps,
  call: CallContext,
  customerId: string,
): Promise<CurrentUsage | null> {
  authorize(call.actor, 'customers:read');
  return withTenant(deps.db, call.organizationId, async (scope) => {
    const subscription = await scope.tx
      .selectFrom('subscriptions')
      .select(['id', 'plan_version_id', 'period_start', 'period_end', 'ends_at'])
      .where('organization_id', '=', scope.organizationId)
      .where('customer_id', '=', customerId)
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (!subscription) return null;
    const plan = await loadPlanVersion(scope, subscription.plan_version_id);
    const period = { start: subscription.period_start, end: subscription.period_end };
    const lines = computeChargeLines(
      period,
      plan.prices,
      await sumUsage(scope, customerId, period),
    );
    const units = new Map(plan.prices.map((price) => [price.id, price.unit]));
    return {
      subscriptionId: subscription.id,
      planName: plan.planName,
      planVersion: plan.version,
      currency: plan.currency,
      periodStart: period.start,
      periodEnd: period.end,
      endsAt: subscription.ends_at,
      lines: lines.map((line) => ({ ...line, unit: units.get(line.priceId) ?? null })),
      estimatedTotalMinor: sumCharges(lines),
    };
  });
}
