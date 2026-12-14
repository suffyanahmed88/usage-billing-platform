import { z } from 'zod';
import { authorize } from '@/domain/access';
import { conflict, notFound } from '@/domain/errors';
import { recordAudit, type AppDeps, type CallContext } from '../context';
import { violatesConstraint } from '../db/errors';
import { withTenant, type TenantScope } from '../db/tenant';
import { toPage, type Page, type PageRequest } from '../pagination';

export const createCustomerSchema = z.strictObject({
  externalId: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(200),
  email: z.email().max(320).optional(),
});

export interface Customer {
  id: string;
  externalId: string;
  name: string;
  email: string | null;
}

export interface CustomerSummary extends Customer {
  planName: string | null;
}

const COLUMNS = ['id', 'external_id as externalId', 'name', 'email'] as const;

export async function createCustomer(
  deps: AppDeps,
  call: CallContext,
  input: z.infer<typeof createCustomerSchema>,
): Promise<Customer> {
  authorize(call.actor, 'customers:write');
  try {
    return await withTenant(deps.db, call.organizationId, async (scope) => {
      const customer = await scope.tx
        .insertInto('customers')
        .values({
          organization_id: scope.organizationId,
          external_id: input.externalId,
          name: input.name,
          email: input.email ?? null,
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      await recordAudit(scope, call, {
        action: 'customer.created',
        entityType: 'customer',
        entityId: customer.id,
      });
      return customer;
    });
  } catch (error) {
    if (violatesConstraint(error, 'customers_organization_id_external_id_key')) {
      throw conflict('external_id_taken', 'A customer with this external ID already exists.');
    }
    throw error;
  }
}

export async function listCustomers(
  deps: AppDeps,
  call: CallContext,
  page: PageRequest,
): Promise<Page<CustomerSummary>> {
  authorize(call.actor, 'customers:read');
  return withTenant(deps.db, call.organizationId, async ({ tx, organizationId }) => {
    const rows = await tx
      .selectFrom('customers as c')
      .leftJoin('subscriptions as s', (join) =>
        join
          .onRef('s.organization_id', '=', 'c.organization_id')
          .onRef('s.customer_id', '=', 'c.id')
          .on('s.status', '=', 'active'),
      )
      .leftJoin('plan_versions as v', 'v.id', 's.plan_version_id')
      .leftJoin('plans as p', 'p.id', 'v.plan_id')
      .select(['c.id', 'c.external_id as externalId', 'c.name', 'c.email', 'p.name as planName'])
      .where('c.organization_id', '=', organizationId)
      .$if(page.cursor !== undefined, (q) => q.where('c.id', '<', page.cursor ?? ''))
      .orderBy('c.id', 'desc')
      .limit(page.limit + 1)
      .execute();
    return toPage(rows, page.limit);
  });
}

export async function getCustomer(deps: AppDeps, call: CallContext, id: string): Promise<Customer> {
  authorize(call.actor, 'customers:read');
  return withTenant(deps.db, call.organizationId, async ({ tx, organizationId }) => {
    const customer = await tx
      .selectFrom('customers')
      .select(COLUMNS)
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!customer) throw notFound('Customer');
    return customer;
  });
}

/**
 * Serialises billing changes for one customer. Every path that locks several rows takes them in the
 * same order - customer, subscription, invoice - so they cannot deadlock.
 */
export async function lockCustomer(scope: TenantScope, id: string) {
  const customer = await scope.tx
    .selectFrom('customers')
    .select(['id', 'usage_closed_through as usageClosedThrough'])
    .where('organization_id', '=', scope.organizationId)
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  if (!customer) throw notFound('Customer');
  return customer;
}
