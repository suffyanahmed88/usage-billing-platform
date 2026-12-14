import { z } from 'zod';
import { authorize } from '@/domain/access';
import { billingPeriod } from '@/domain/billing/periods';
import { conflict, invalid, notFound } from '@/domain/errors';
import { loadPlanVersion } from '../catalog/plans';
import { recordAudit, type AppDeps, type CallContext } from '../context';
import { violatesConstraint } from '../db/errors';
import { withTenant } from '../db/tenant';
import { lockCustomer } from './customers';

const MAX_BACKDATING_MS = 366 * 24 * 60 * 60 * 1000;

export const createSubscriptionSchema = z.strictObject({
  customerId: z.uuid(),
  planVersionId: z.uuid(),
  /** Defaults to now. May be in the past, but not before usage that was already invoiced. */
  startsAt: z.iso
    .datetime({ offset: true })
    .transform((value) => new Date(value))
    .optional(),
});

export interface Subscription {
  id: string;
  customerId: string;
  planVersionId: string;
  status: string;
  periodStart: Date;
  periodEnd: Date;
  endsAt: Date | null;
}

const COLUMNS = [
  'id',
  'customer_id as customerId',
  'plan_version_id as planVersionId',
  'status',
  'period_start as periodStart',
  'period_end as periodEnd',
  'ends_at as endsAt',
] as const;

export async function createSubscription(
  deps: AppDeps,
  call: CallContext,
  input: z.infer<typeof createSubscriptionSchema>,
): Promise<Subscription> {
  authorize(call.actor, 'customers:write');
  const now = deps.now();
  const anchor = input.startsAt ?? now;
  if (anchor > now || now.getTime() - anchor.getTime() > MAX_BACKDATING_MS) {
    throw invalid('invalid_start', 'A subscription must start now or within the past year.');
  }
  try {
    return await withTenant(deps.db, call.organizationId, async (scope) => {
      const customer = await lockCustomer(scope, input.customerId);
      if (customer.usageClosedThrough && anchor < customer.usageClosedThrough) {
        throw conflict('period_already_invoiced', 'Usage from that time was already invoiced.');
      }
      const plan = await loadPlanVersion(scope, input.planVersionId);
      const period = billingPeriod(anchor, plan.interval, 0);
      const subscription = await scope.tx
        .insertInto('subscriptions')
        .values({
          organization_id: scope.organizationId,
          customer_id: customer.id,
          plan_version_id: plan.id,
          anchor,
          period_start: period.start,
          period_end: period.end,
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      await recordAudit(scope, call, {
        action: 'subscription.created',
        entityType: 'subscription',
        entityId: subscription.id,
        data: { planVersionId: plan.id, startsAt: anchor.toISOString() },
      });
      return subscription;
    });
  } catch (error) {
    if (violatesConstraint(error, 'subscriptions_one_active_per_customer')) {
      throw conflict('already_subscribed', 'The customer already has an active subscription.');
    }
    throw error;
  }
}

/** Ends the subscription at the end of the period that contains now. Safe to repeat. */
export async function cancelSubscription(
  deps: AppDeps,
  call: CallContext,
  id: string,
): Promise<Subscription> {
  authorize(call.actor, 'customers:write');
  return withTenant(deps.db, call.organizationId, async (scope) => {
    const owner = await scope.tx
      .selectFrom('subscriptions')
      .select('customer_id')
      .where('organization_id', '=', scope.organizationId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!owner) throw notFound('Subscription');
    await lockCustomer(scope, owner.customer_id);
    const current = await scope.tx
      .selectFrom('subscriptions as s')
      .innerJoin('plan_versions as v', 'v.id', 's.plan_version_id')
      .select(['s.anchor', 's.period_index', 's.status', 's.ends_at', 'v.billing_interval'])
      .where('s.organization_id', '=', scope.organizationId)
      .where('s.id', '=', id)
      .executeTakeFirstOrThrow();

    let endsAt = current.ends_at;
    if (endsAt === null) {
      // The stored period can be behind: after it ends, it stays open while waiting for late events.
      const interval = current.billing_interval === 'year' ? 'year' : 'month';
      let index = current.period_index;
      while (billingPeriod(current.anchor, interval, index).end <= deps.now()) index += 1;
      endsAt = billingPeriod(current.anchor, interval, index).end;
      await recordAudit(scope, call, {
        action: 'subscription.canceled',
        entityType: 'subscription',
        entityId: id,
        data: { endsAt: endsAt.toISOString() },
      });
    }
    return scope.tx
      .updateTable('subscriptions')
      .set({ ends_at: endsAt })
      .where('organization_id', '=', scope.organizationId)
      .where('id', '=', id)
      .returning(COLUMNS)
      .executeTakeFirstOrThrow();
  });
}
