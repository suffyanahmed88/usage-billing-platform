import { randomUUID } from 'node:crypto';
import { createMeter } from '@/server/catalog/meters';
import { createPlan } from '@/server/catalog/plans';
import type { AppDeps, CallContext } from '@/server/context';
import { createCustomer } from '@/server/customers/customers';
import { createSubscription } from '@/server/customers/subscriptions';
import { startPaymentSetup } from '@/server/payments/accounts';
import { completeFakeSetup } from '@/server/payments/fake-checkout';
import type { FakePaymentMethod } from '@/server/payments/fake-provider';
import { ingestUsage, type UsageEventInput } from '@/server/usage/ingest';
import { createTenant, type TestTenant } from './app';

const METER = 'api_calls';

export interface BillingFixture {
  tenant: TestTenant;
  /** Calls made with an API key of the same organisation. */
  ingestCall: CallContext;
  meterId: string;
  planVersionId: string;
  customerId: string;
  customerExternalId: string;
  subscriptionId: string;
  event: (overrides?: Partial<UsageEventInput>) => UsageEventInput;
  ingest: (...events: UsageEventInput[]) => ReturnType<typeof ingestUsage>;
}

/** An organisation with one customer on a plan: $49.00 per month plus $0.01 per API call. */
export async function createBillingFixture(
  deps: AppDeps,
  startsAt: string,
): Promise<BillingFixture> {
  const tenant = await createTenant(deps);
  const { id: meterId } = await createMeter(deps, tenant.call, {
    key: METER,
    name: 'API calls',
    unit: 'call',
  });
  return addCustomer(deps, { tenant, meterId }, startsAt, { name: 'customer-1', plan: 'Pro' });
}

/** Another customer of the same organisation, on a plan of their own. */
export async function addCustomer(
  deps: AppDeps,
  { tenant, meterId }: Pick<BillingFixture, 'tenant' | 'meterId'>,
  startsAt: string,
  options: { name: string; plan: string; email?: string },
): Promise<BillingFixture> {
  const plan = await createPlan(deps, tenant.call, {
    name: options.plan,
    currency: 'USD',
    interval: 'month',
    prices: [
      { name: 'Base fee', pricing: { model: 'flat', amount: '4900' } },
      { name: 'API calls', meterId, pricing: { model: 'per_unit', unitAmount: '1' } },
    ],
  });
  const customer = await createCustomer(deps, tenant.call, {
    externalId: options.name,
    name: 'Example Customer',
    email: options.email,
  });
  const subscription = await createSubscription(deps, tenant.call, {
    customerId: customer.id,
    planVersionId: plan.latestVersion.id,
    startsAt: new Date(startsAt),
  });
  const ingestCall: CallContext = {
    organizationId: tenant.organizationId,
    actor: { type: 'api_key', id: randomUUID() },
    requestId: randomUUID(),
  };
  return {
    tenant,
    ingestCall,
    meterId,
    planVersionId: plan.latestVersion.id,
    customerId: customer.id,
    customerExternalId: customer.externalId,
    subscriptionId: subscription.id,
    event: (overrides = {}) => ({
      eventId: randomUUID(),
      customerId: customer.externalId,
      meter: METER,
      quantity: '1',
      occurredAt: deps.now(),
      ...overrides,
    }),
    ingest: (...events) => ingestUsage(deps, ingestCall, events),
  };
}

/** Opens the fake provider's page for the customer. Returns the ID of the setup. */
export async function openPaymentSetup(deps: AppDeps, fixture: BillingFixture): Promise<string> {
  const { url } = await startPaymentSetup(deps, fixture.tenant.call, fixture.customerId, '/');
  return url.slice(url.lastIndexOf('/') + 1);
}

export async function savePaymentMethod(
  deps: AppDeps,
  fixture: BillingFixture,
  method: FakePaymentMethod,
): Promise<void> {
  await completeFakeSetup(deps, randomUUID(), await openPaymentSetup(deps, fixture), method);
}
