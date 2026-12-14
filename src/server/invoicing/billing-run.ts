import type { AppDeps, CallContext } from '../context';
import { closeCutoff, closeDuePeriod } from './close-period';
import { finalizeInvoice } from './invoices';

const ABANDONED_DRAFT_AGE_MS = 5 * 60_000;

export interface SubscriptionRef {
  organizationId: string;
  subscriptionId: string;
}
export interface InvoiceRef {
  organizationId: string;
  invoiceId: string;
}

/**
 * The two queries below look across organisations, so they run outside a tenant scope. They return
 * only IDs; the work itself happens inside `withTenant`.
 */
export async function findDueSubscriptions(
  deps: AppDeps,
  limit: number,
): Promise<SubscriptionRef[]> {
  return deps.db
    .selectFrom('subscriptions')
    .select(['organization_id as organizationId', 'id as subscriptionId'])
    .where('status', '=', 'active')
    .where('period_end', '<=', closeCutoff(deps))
    .orderBy('period_end')
    .limit(limit)
    .execute();
}

/** Drafts are normally finalised right after they are made. Older ones mean a crash in between. */
export async function findAbandonedDrafts(deps: AppDeps, limit: number): Promise<InvoiceRef[]> {
  return deps.db
    .selectFrom('invoices')
    .select(['organization_id as organizationId', 'id as invoiceId'])
    .where('status', '=', 'draft')
    .where('created_at', '<', new Date(deps.now().getTime() - ABANDONED_DRAFT_AGE_MS))
    .orderBy('created_at')
    .limit(limit)
    .execute();
}

/**
 * Invoices every due period of one subscription. More than one is due only after downtime or for a
 * backdated subscription. The bound is above the 13 monthly periods that backdating allows.
 */
export async function billSubscription(
  deps: AppDeps,
  call: CallContext,
  subscriptionId: string,
): Promise<string[]> {
  const invoiceIds: string[] = [];
  while (invoiceIds.length < 24) {
    const result = await closeDuePeriod(deps, call, subscriptionId);
    if (!result.closed) break;
    await finalizeInvoice(deps, call, result.invoiceId);
    invoiceIds.push(result.invoiceId);
  }
  return invoiceIds;
}
