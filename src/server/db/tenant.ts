import { sql, type Transaction } from 'kysely';
import type { Database } from './pool';
import type { DB } from './schema';

declare const tenantBrand: unique symbol;

/**
 * A transaction locked to one organisation. Repositories and services that touch tenant data accept
 * only this type, and only this file creates it.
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
    await enterTenant(tx, organizationId);
    return work({ tx, organizationId } as TenantScope);
  });
}

/**
 * For work that starts without a tenant, such as a webhook, and must commit together with a tenant
 * change. Switches an open system transaction into the organisation for the duration of `work`. If
 * `work` fails, the transaction must be rolled back.
 */
export async function asTenant<T>(
  tx: Transaction<DB>,
  organizationId: string,
  work: (scope: TenantScope) => Promise<T>,
): Promise<T> {
  await enterTenant(tx, organizationId);
  const result = await work({ tx, organizationId } as TenantScope);
  await sql`select set_config('role', 'none', true), set_config('app.organization_id', '', true)`.execute(
    tx,
  );
  return result;
}

async function enterTenant(tx: Transaction<DB>, organizationId: string): Promise<void> {
  await sql`
    select set_config('app.organization_id', ${organizationId}, true),
           set_config('role', 'billing_app', true)
  `.execute(tx);
}
