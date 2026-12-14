import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMeter, listMeters } from '@/server/catalog/meters';
import { createPlan, createPlanVersion, listPlans } from '@/server/catalog/plans';
import { withTenant } from '@/server/db/tenant';
import { createTenant, createTestApp, type TestTenant } from '../support/app';

const app = createTestApp();
const { deps } = app;
let tenant: TestTenant;
let other: TestTenant;
let meterId: string;

beforeAll(async () => {
  tenant = await createTenant(deps);
  other = await createTenant(deps);
  meterId = (
    await createMeter(deps, tenant.call, { key: 'api_calls', name: 'API calls', unit: 'call' })
  ).id;
});
afterAll(() => app.close());

const code = (value: string) => expect.objectContaining({ code: value }) as Error;
const page = { limit: 25 };
const planInput = (name: string, flat = '4900') => ({
  name,
  currency: 'USD' as const,
  interval: 'month' as const,
  prices: [
    { name: 'Base fee', pricing: { model: 'flat' as const, amount: flat } },
    {
      name: 'API calls',
      meterId,
      pricing: {
        model: 'graduated' as const,
        tiers: [
          { upTo: '1000', unitAmount: '0', flatAmount: '0' },
          { upTo: null, unitAmount: '0.04', flatAmount: '0' },
        ],
      },
    },
  ],
});

describe('plans', () => {
  it('round-trips prices and adds versions without touching earlier ones', async () => {
    const plan = await createPlan(deps, tenant.call, planInput('Versioned'));
    const { currency, interval, prices } = planInput('', '9900');
    const second = await createPlanVersion(deps, tenant.call, plan.id, {
      currency,
      interval,
      prices,
    });
    expect(plan.latestVersion).toMatchObject({ version: 1, currency: 'USD' });
    expect(plan.latestVersion.prices.map((p) => p.pricing)).toEqual(
      planInput('').prices.map((p) => p.pricing),
    );
    expect(second).toMatchObject({ version: 2, prices: [{ pricing: { amount: '9900' } }, {}] });

    const listed = await listPlans(deps, tenant.call, page);
    expect(listed.items.find((p) => p.id === plan.id)?.latestVersion.id).toBe(second.id);
  });

  it('stores volume tiers', async () => {
    const pricing = {
      model: 'volume' as const,
      tiers: [
        { upTo: '1000', unitAmount: '2', flatAmount: '100' },
        { upTo: null, unitAmount: '1.5', flatAmount: '0' },
      ],
    };
    const { latestVersion } = await createPlan(deps, tenant.call, {
      ...planInput('Volume'),
      prices: [{ name: 'API calls', meterId, pricing }],
    });
    expect(latestVersion.prices).toMatchObject([{ meterId, pricing }]);
  });

  it('gives concurrent new versions distinct, consecutive numbers', async () => {
    const plan = await createPlan(deps, tenant.call, planInput('Concurrent'));
    const { currency, interval, prices } = planInput('');
    const versions = await Promise.all(
      Array.from({ length: 5 }, () =>
        createPlanVersion(deps, tenant.call, plan.id, { currency, interval, prices }),
      ),
    );
    expect(versions.map((v) => v.version).sort()).toEqual([2, 3, 4, 5, 6]);
  });

  it('cannot be changed once published, even with direct SQL as the table owner', async () => {
    const { latestVersion: version } = await createPlan(deps, tenant.call, planInput('Frozen'));
    const priceId = version.prices[0]?.id ?? '';
    const { db } = deps;
    const attempts = [
      db.updateTable('plan_versions').set({ currency: 'EUR' }).where('id', '=', version.id),
      db.deleteFrom('plan_versions').where('id', '=', version.id),
      db.updateTable('prices').set({ name: 'x' }).where('id', '=', priceId),
      db.deleteFrom('prices').where('id', '=', priceId),
      db.insertInto('prices').values({
        organization_id: tenant.organizationId,
        plan_version_id: version.id,
        position: 9,
        name: 'extra',
        pricing: JSON.stringify({ model: 'flat', amount: '1' }),
      }),
    ];
    for (const attempt of attempts) {
      await expect(attempt.execute()).rejects.toMatchObject({ code: '23001' });
    }
  });

  it('rejects duplicate names, duplicate meters and unknown meters', async () => {
    const input = planInput('Unique');
    await createPlan(deps, tenant.call, input);
    await expect(createPlan(deps, tenant.call, input)).rejects.toThrow(code('plan_name_taken'));
    const usage = input.prices.slice(1);
    await expect(
      createPlan(deps, tenant.call, { ...input, name: 'Twice', prices: [...usage, ...usage] }),
    ).rejects.toThrow(code('duplicate_meter'));
  });

  it('paginates without gaps or repeats', async () => {
    const owner = await createTenant(deps);
    const names = ['A', 'B', 'C', 'D', 'E'];
    for (const name of names) {
      await createPlan(deps, owner.call, {
        ...planInput(name),
        prices: planInput('').prices.slice(0, 1),
      });
    }
    const seen: string[] = [];
    let cursor: string | null | undefined;
    do {
      const result = await listPlans(deps, owner.call, { limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...result.items.map((plan) => plan.name));
      cursor = result.nextCursor;
    } while (cursor);
    expect(seen).toEqual(names.reverse());
  });
});

describe('tenant isolation and roles', () => {
  it('keeps meters and plans inside their organisation', async () => {
    const plan = await createPlan(deps, tenant.call, planInput('Private'));
    expect((await listPlans(deps, other.call, page)).items).toEqual([]);
    expect((await listMeters(deps, other.call, page)).items).toEqual([]);
    const { currency, interval, prices } = planInput('');
    await expect(
      createPlanVersion(deps, other.call, plan.id, { currency, interval, prices }),
    ).rejects.toThrow(code('not_found'));
    await expect(createPlan(deps, other.call, planInput('Stolen meter'))).rejects.toThrow(
      code('unknown_meter'),
    );
  });

  it('has composite foreign keys that block cross-tenant references', async () => {
    const plan = await createPlan(deps, tenant.call, planInput('Referenced'));
    await expect(
      withTenant(deps.db, other.organizationId, ({ tx }) =>
        tx
          .insertInto('plan_versions')
          .values({
            organization_id: other.organizationId,
            plan_id: plan.id,
            version: 50,
            currency: 'USD',
            billing_interval: 'month',
          })
          .execute(),
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('lets members read but not write', async () => {
    const member = await createTenant(deps, 'member');
    await expect(listPlans(deps, member.call, page)).resolves.toMatchObject({ items: [] });
    await expect(
      createMeter(deps, member.call, { key: 'x', name: 'x', unit: 'x' }),
    ).rejects.toThrow(code('forbidden'));
  });
});
