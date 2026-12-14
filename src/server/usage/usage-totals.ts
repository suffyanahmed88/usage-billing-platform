import { sql } from 'kysely';
import type { MeterUsage } from '@/domain/billing/charges';
import type { Period } from '@/domain/billing/periods';
import type { TenantScope } from '../db/tenant';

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
