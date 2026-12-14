import { computeChargeLines, type ChargeLine } from '@/domain/billing/charges';
import type { Period } from '@/domain/billing/periods';
import { splitByPlan, type PlanSegment } from '@/domain/billing/proration';
import { loadPlanVersions, type PlanVersion } from '../catalog/plans';
import type { TenantScope } from '../db/tenant';
import { sumUsage } from './usage-totals';

export interface SegmentCharges {
  segment: PlanSegment;
  plan: PlanVersion;
  lines: ChargeLine[];
}

/**
 * What a subscription costs for one period: one entry per plan that applied, oldest first. The live
 * estimate and the invoice both use it.
 */
export async function computePeriodCharges(
  scope: TenantScope,
  subscription: { id: string; customerId: string; planVersionId: string },
  period: Period,
): Promise<[SegmentCharges, ...SegmentCharges[]]> {
  const changes = await scope.tx
    .selectFrom('subscription_plan_changes')
    .select(['effective_at as effectiveAt', 'from_plan_version_id as fromPlanVersionId'])
    .where('organization_id', '=', scope.organizationId)
    .where('subscription_id', '=', subscription.id)
    .where('effective_at', '>', period.start)
    .orderBy('effective_at')
    .execute();
  const segments = splitByPlan(period, changes, subscription.planVersionId);
  const plans = await loadPlanVersions(
    scope,
    segments.map((segment) => segment.planVersionId),
  );
  const charges: SegmentCharges[] = [];
  for (const segment of segments) {
    const plan = plans.get(segment.planVersionId);
    if (!plan) throw new Error(`plan version ${segment.planVersionId} is missing`);
    const usage = await sumUsage(scope, subscription.customerId, segment);
    charges.push({ segment, plan, lines: computeChargeLines(period, segment, plan.prices, usage) });
  }
  return charges as [SegmentCharges, ...SegmentCharges[]];
}
