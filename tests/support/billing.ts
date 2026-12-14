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
  const meter = await createMeter(deps, tenant.call, {
    key: 'api_calls',
    name: 'API calls',
    unit: 'call',
  });
  const plan = await createPlan(deps, tenant.call, {
    name: 'Pro',
    currency: 'USD',
    interval: 'month',
    prices: [
      { name: 'Base fee', pricing: { model: 'flat', amount: '4900' } },
      { name: 'API calls', meterId: meter.id, pricing: { model: 'per_unit', unitAmount: '1' } },
    ],
  });
  const customer = await createCustomer(deps, tenant.call, {
    externalId: 'customer-1',
    name: 'Example Customer',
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
    meterId: meter.id,
    planVersionId: plan.latestVersion.id,
    customerId: customer.id,
    customerExternalId: customer.externalId,
    subscriptionId: subscription.id,
    event: (overrides = {}) => ({
      eventId: randomUUID(),
      customerId: customer.externalId,
      meter: meter.key,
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
