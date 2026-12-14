import { sql, type Transaction } from 'kysely';
import type { Database } from './pool';
import type { DB } from './schema';

declare const tenantBrand: unique symbol;

/**
 * A transaction locked to one organisation. Repositories and services that touch tenant data accept
 * only this type, and `withTenant` is the only place that creates it.
 */
export interface TenantScope {
  readonly tx: Transaction<DB>;
  readonly organizationId: string;
  readonly [tenantBrand]: true;
}

/**
 * Runs `work` in a transaction as the `billing_app` role, whose row-level security policies only show
 * rows of `organizationId`. Queries also filter by organisation explicitly; the policies are the
 * safety net for the query that forgets. Both settings end with the transaction, so a pooled
 * connection cannot leak them into the next request.
 */
export function withTenant<T>(
  db: Database,
  organizationId: string,
  work: (scope: TenantScope) => Promise<T>,
): Promise<T> {
  return db.transaction().execute(async (tx) => {
    await sql`
      select set_config('app.organization_id', ${organizationId}, true),
             set_config('role', 'billing_app', true)
    `.execute(tx);
    return work({ tx, organizationId } as TenantScope);
  });
}
