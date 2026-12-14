import { authorize } from '@/domain/access';
import { sumCharges, type ChargeLine } from '@/domain/billing/charges';
import type { Period } from '@/domain/billing/periods';
import type { Currency } from '@/domain/money/money';
import type { PlanVersion } from '../catalog/plans';
import type { AppDeps, CallContext } from '../context';
import { withTenant, type TenantScope } from '../db/tenant';
import { computePeriodCharges } from './period-charges';

export interface CurrentUsage {
  subscriptionId: string;
  /** The plan that applies now. */
  plan: Pick<PlanVersion, 'id' | 'planName' | 'version' | 'interval'>;
  currency: Currency;
  periodStart: Date;
  periodEnd: Date;
  endsAt: Date | null;
  /** One entry per plan that applied in this period, oldest first. Usually there is just one. */
  segments: (Period & {
    planName: string;
    planVersion: number;
    lines: (ChargeLine & { unit: string | null })[];
  })[];
  /** What the invoice would be without further usage. Fixed fees count until the end of the period. */
  estimatedTotalMinor: bigint;
}

/** Usage and estimated charges of the open period, or null without an active subscription. */
export async function getCurrentUsage(
  deps: AppDeps,
  call: CallContext,
  customerId: string,
): Promise<CurrentUsage | null> {
  authorize(call.actor, 'customers:read');
  return withTenant(deps.db, call.organizationId, (scope) => loadCurrentUsage(scope, customerId));
}

/** Also used by the customer portal, with its own narrower scope. */
export async function loadCurrentUsage(
  scope: TenantScope,
  customerId: string,
): Promise<CurrentUsage | null> {
  const subscription = await scope.tx
    .selectFrom('subscriptions')
    .select([
      'id',
      'customer_id as customerId',
      'plan_version_id as planVersionId',
      'period_start',
      'period_end',
      'ends_at',
    ])
    .where('organization_id', '=', scope.organizationId)
    .where('customer_id', '=', customerId)
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (!subscription) return null;
  const period = { start: subscription.period_start, end: subscription.period_end };
  const charges = await computePeriodCharges(scope, subscription, period);
  const { plan } = charges.at(-1) ?? charges[0];
  return {
    subscriptionId: subscription.id,
    plan: {
      id: plan.id,
      planName: plan.planName,
      version: plan.version,
      interval: plan.interval,
    },
    currency: plan.currency,
    periodStart: period.start,
    periodEnd: period.end,
    endsAt: subscription.ends_at,
    segments: charges.map(({ segment, plan, lines }) => ({
      start: segment.start,
      end: segment.end,
      planName: plan.planName,
      planVersion: plan.version,
      lines: lines.map((line) => ({
        ...line,
        unit: plan.prices.find((price) => price.id === line.priceId)?.unit ?? null,
      })),
    })),
    estimatedTotalMinor: sumCharges(charges.flatMap(({ lines }) => lines)),
  };
}
