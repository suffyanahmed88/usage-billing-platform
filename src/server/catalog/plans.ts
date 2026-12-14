import { sql } from 'kysely';
import { z } from 'zod';
import { authorize } from '@/domain/access';
import type { PlanPrice } from '@/domain/billing/charges';
import { BILLING_INTERVALS, type BillingInterval } from '@/domain/billing/periods';
import { conflict, invalid, notFound } from '@/domain/errors';
import { CURRENCIES, parseCurrency, type Currency } from '@/domain/money/money';
import { flatPricingSchema, pricingSchema, usagePricingSchema } from '@/domain/pricing/price';
import { recordAudit, type AppDeps, type CallContext } from '../context';
import { violatesConstraint } from '../db/errors';
import { withTenant, type TenantScope } from '../db/tenant';
import { toPage, type Page, type PageRequest } from '../pagination';

const MAX_PRICES = 20;
const priceName = z.string().trim().min(1).max(100);

const planVersionSchema = z.strictObject({
  currency: z.enum(CURRENCIES),
  interval: z.enum(BILLING_INTERVALS),
  prices: z
    .array(
      z.union([
        z.strictObject({ name: priceName, pricing: flatPricingSchema }),
        z.strictObject({ name: priceName, meterId: z.uuid(), pricing: usagePricingSchema }),
      ]),
    )
    .min(1)
    .max(MAX_PRICES),
});
export const createPlanVersionSchema = planVersionSchema;
export const createPlanSchema = planVersionSchema.extend({
  name: z.string().trim().min(1).max(100),
});

type PlanVersionInput = z.infer<typeof planVersionSchema>;

export interface PlanVersion {
  id: string;
  planId: string;
  planName: string;
  version: number;
  currency: Currency;
  interval: BillingInterval;
  prices: (PlanPrice & { unit: string | null })[];
}

export interface PlanSummary {
  id: string;
  name: string;
  createdAt: Date;
  latestVersion: PlanVersion;
}

/** Creates a plan together with its first version. */
export async function createPlan(
  deps: AppDeps,
  call: CallContext,
  input: z.infer<typeof createPlanSchema>,
): Promise<PlanSummary> {
  authorize(call.actor, 'catalog:write');
  try {
    return await withTenant(deps.db, call.organizationId, async (scope) => {
      const plan = await scope.tx
        .insertInto('plans')
        .values({ organization_id: scope.organizationId, name: input.name })
        .returning(['id', 'name', 'created_at as createdAt'])
        .executeTakeFirstOrThrow();
      const latestVersion = await publishVersion(scope, call, deps.now(), plan.id, 1, input);
      return { ...plan, latestVersion };
    });
  } catch (error) {
    if (violatesConstraint(error, 'plans_organization_id_name_key')) {
      throw conflict('plan_name_taken', `A plan named "${input.name}" already exists.`);
    }
    throw error;
  }
}

/** Changes a plan by adding a version. Existing subscriptions stay on the version they have. */
export async function createPlanVersion(
  deps: AppDeps,
  call: CallContext,
  planId: string,
  input: PlanVersionInput,
): Promise<PlanVersion> {
  authorize(call.actor, 'catalog:write');
  return withTenant(deps.db, call.organizationId, async (scope) => {
    // Locking the plan makes concurrent calls take consecutive version numbers.
    const plan = await scope.tx
      .selectFrom('plans')
      .select('id')
      .where('organization_id', '=', scope.organizationId)
      .where('id', '=', planId)
      .forUpdate()
      .executeTakeFirst();
    if (!plan) throw notFound('Plan');
    const { latest } = await scope.tx
      .selectFrom('plan_versions')
      .select((eb) => eb.fn.max('version').as('latest'))
      .where('organization_id', '=', scope.organizationId)
      .where('plan_id', '=', planId)
      .executeTakeFirstOrThrow();
    return publishVersion(scope, call, deps.now(), planId, latest + 1, input);
  });
}

async function publishVersion(
  scope: TenantScope,
  call: CallContext,
  now: Date,
  planId: string,
  version: number,
  input: PlanVersionInput,
): Promise<PlanVersion> {
  const { tx, organizationId } = scope;
  await assertMetersUsable(scope, input);
  const { id } = await tx
    .insertInto('plan_versions')
    .values({
      organization_id: organizationId,
      plan_id: planId,
      version,
      currency: input.currency,
      billing_interval: input.interval,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await tx
    .insertInto('prices')
    .values(
      input.prices.map((price, position) => ({
        organization_id: organizationId,
        plan_version_id: id,
        position,
        name: price.name,
        meter_id: 'meterId' in price ? price.meterId : null,
        pricing: JSON.stringify(price.pricing),
      })),
    )
    .execute();
  // From here on, database triggers reject any change to the version and its prices.
  await tx
    .updateTable('plan_versions')
    .set({ published_at: now })
    .where('organization_id', '=', organizationId)
    .where('id', '=', id)
    .execute();
  await recordAudit(scope, call, {
    action: 'plan_version.published',
    entityType: 'plan_version',
    entityId: id,
    data: { planId, version },
  });
  return loadPlanVersion(scope, id);
}

async function assertMetersUsable(scope: TenantScope, input: PlanVersionInput): Promise<void> {
  const ids = input.prices.flatMap((price) => ('meterId' in price ? [price.meterId] : []));
  if (ids.length === 0) return;
  if (new Set(ids).size !== ids.length) {
    throw invalid('duplicate_meter', 'A plan can have only one price per meter.');
  }
  const found = await scope.tx
    .selectFrom('meters')
    .select('id')
    .where('organization_id', '=', scope.organizationId)
    .where('id', 'in', ids)
    .execute();
  if (found.length !== ids.length) {
    throw invalid('unknown_meter', 'A price refers to a meter that does not exist.');
  }
}

export async function listPlans(
  deps: AppDeps,
  call: CallContext,
  page: PageRequest,
): Promise<Page<PlanSummary>> {
  authorize(call.actor, 'catalog:read');
  return withTenant(deps.db, call.organizationId, async (scope) => {
    const plans = await scope.tx
      .selectFrom('plans as p')
      .innerJoinLateral(
        (eb) =>
          eb
            .selectFrom('plan_versions as v')
            .select('v.id as versionId')
            .whereRef('v.organization_id', '=', 'p.organization_id')
            .whereRef('v.plan_id', '=', 'p.id')
            .where('v.published_at', 'is not', null)
            .orderBy('v.version', 'desc')
            .limit(1)
            .as('latest'),
        (join) => join.onTrue(),
      )
      .select(['p.id', 'p.name', 'p.created_at as createdAt', 'latest.versionId'])
      .where('p.organization_id', '=', scope.organizationId)
      .$if(page.cursor !== undefined, (q) => q.where('p.id', '<', page.cursor ?? ''))
      .orderBy('p.id', 'desc')
      .limit(page.limit + 1)
      .execute();
    const { items, nextCursor } = toPage(plans, page.limit);
    const versions = await loadPlanVersions(
      scope,
      items.map((plan) => plan.versionId),
    );
    return {
      nextCursor,
      items: items.map(({ versionId, ...plan }) => {
        const latestVersion = versions.get(versionId);
        if (!latestVersion) throw new Error(`plan version ${versionId} disappeared`);
        return { ...plan, latestVersion };
      }),
    };
  });
}

export async function loadPlanVersion(scope: TenantScope, id: string): Promise<PlanVersion> {
  const version = (await loadPlanVersions(scope, [id])).get(id);
  if (!version) throw notFound('Plan version');
  return version;
}

/** Loads versions with their prices in one query, whatever the number of versions. */
export async function loadPlanVersions(
  scope: TenantScope,
  ids: string[],
): Promise<Map<string, PlanVersion>> {
  const versions = new Map<string, PlanVersion>();
  if (ids.length === 0) return versions;
  const rows = await scope.tx
    .selectFrom('plan_versions as v')
    .innerJoin('plans as p', 'p.id', 'v.plan_id')
    .innerJoin('prices as pr', 'pr.plan_version_id', 'v.id')
    .leftJoin('meters as m', 'm.id', 'pr.meter_id')
    .select([
      'v.id',
      'v.plan_id',
      'p.name as plan_name',
      'v.version',
      'v.currency',
      'v.billing_interval',
      'pr.id as price_id',
      'pr.name as price_name',
      'pr.meter_id',
      'pr.pricing',
      'm.unit',
    ])
    .where('v.organization_id', '=', scope.organizationId)
    .where('v.id', '=', sql<string>`any(${ids}::uuid[])`)
    .orderBy('v.id')
    .orderBy('pr.position')
    .execute();
  for (const row of rows) {
    const version = versions.get(row.id) ?? {
      id: row.id,
      planId: row.plan_id,
      planName: row.plan_name,
      version: row.version,
      currency: parseCurrency(row.currency),
      interval: row.billing_interval as BillingInterval,
      prices: [],
    };
    version.prices.push({ ...toPlanPrice(row), unit: row.unit });
    versions.set(row.id, version);
  }
  return versions;
}

function toPlanPrice(row: {
  price_id: string;
  price_name: string;
  meter_id: string | null;
  pricing: unknown;
}): PlanPrice {
  const pricing = pricingSchema.parse(row.pricing);
  const base = { id: row.price_id, name: row.price_name };
  if (pricing.model === 'flat') return { ...base, meterId: null, pricing };
  if (row.meter_id === null) throw new Error(`usage price ${row.price_id} has no meter`);
  return { ...base, meterId: row.meter_id, pricing };
}
