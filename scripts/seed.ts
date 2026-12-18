import { randomUUID } from 'node:crypto';
import { createApiKey } from '@/server/auth/api-keys';
import { hashPassword } from '@/server/auth/password';
import { createMeter } from '@/server/catalog/meters';
import { createPlan } from '@/server/catalog/plans';
import type { CallContext } from '@/server/context';
import { createCustomer } from '@/server/customers/customers';
import { changePlan, createSubscription } from '@/server/customers/subscriptions';
import { createDeps } from '@/server/deps';
import { billSubscription, findDueCollections } from '@/server/invoicing/billing-run';
import { createCreditNote } from '@/server/invoicing/credit-notes';
import { listInvoices, getInvoice } from '@/server/invoicing/invoice-queries';
import { startPaymentSetup } from '@/server/payments/accounts';
import { collectInvoice } from '@/server/payments/collect';
import { completeFakeSetup } from '@/server/payments/fake-checkout';
import type { FakePaymentMethod } from '@/server/payments/fake-provider';
import { ingestUsage } from '@/server/usage/ingest';

/**
 * Fills an empty database with invented data, going through the same services as real traffic. The
 * clock starts 75 days ago and moves forward, so the demo has closed periods and finalised invoices.
 */
const ORGANIZATION = 'Demo Company';
const PASSWORD = 'demo-password-only';
const HISTORY_DAYS = 75;
/** In the second billing period, so one invoice shows proration. */
const PLAN_CHANGE_DAY = 45;
const DAY_MS = 86_400_000;

let now = new Date(Date.now() - HISTORY_DAYS * DAY_MS);
const deps = createDeps('worker', () => now);

try {
  if (deps.env.APP_ENV === 'production') {
    throw new Error('Refusing to add demo data: APP_ENV is production.');
  }
  if (deps.env.PAYMENT_PROVIDER !== 'fake') {
    throw new Error('The demo data needs PAYMENT_PROVIDER=fake.');
  }
  const existing = await deps.db
    .selectFrom('organizations')
    .select('id')
    .where('name', '=', ORGANIZATION)
    .executeTakeFirst();
  if (existing) print('Demo data already exists. Nothing to do.');
  else await seed();
} finally {
  await deps.db.destroy();
  await deps.redis.quit();
}

function print(text: string): void {
  process.stdout.write(`${text}\n`);
}

async function seed(): Promise<void> {
  const call = await createTeam();
  const [apiCalls, storage] = [
    await createMeter(deps, call, { key: 'api_calls', name: 'API calls', unit: 'call' }),
    await createMeter(deps, call, { key: 'storage_gb', name: 'Storage', unit: 'GB' }),
  ];
  const starter = await createPlan(deps, call, {
    name: 'Starter',
    currency: 'USD',
    interval: 'month',
    prices: [
      { name: 'Base fee', pricing: { model: 'flat', amount: '1900' } },
      {
        name: 'API calls',
        meterId: apiCalls.id,
        pricing: { model: 'per_unit', unitAmount: '0.04' },
      },
    ],
  });
  const scale = await createPlan(deps, call, {
    name: 'Scale',
    currency: 'USD',
    interval: 'month',
    prices: [
      { name: 'Base fee', pricing: { model: 'flat', amount: '9900' } },
      {
        name: 'API calls',
        meterId: apiCalls.id,
        pricing: {
          model: 'graduated',
          tiers: [
            { upTo: '100000', unitAmount: '0', flatAmount: '0' },
            { upTo: '500000', unitAmount: '0.03', flatAmount: '0' },
            { upTo: null, unitAmount: '0.015', flatAmount: '0' },
          ],
        },
      },
      {
        name: 'Storage',
        meterId: storage.id,
        pricing: { model: 'per_unit', unitAmount: '2.3' },
      },
    ],
  });

  const customers: {
    externalId: string;
    name: string;
    plan: typeof scale;
    dailyCalls: number;
    upgradesTo?: typeof scale;
    paymentMethod?: FakePaymentMethod;
  }[] = [
    {
      externalId: 'customer-a',
      name: 'Customer A (demo)',
      plan: scale,
      dailyCalls: 14_000,
      paymentMethod: 'pm_fake_success',
    },
    {
      externalId: 'customer-b',
      name: 'Customer B (demo)',
      plan: starter,
      dailyCalls: 2_100,
      paymentMethod: 'pm_fake_declined',
    },
    {
      externalId: 'customer-c',
      name: 'Customer C (demo)',
      plan: starter,
      dailyCalls: 600,
      upgradesTo: scale,
    },
  ];
  const subscriptions: string[] = [];
  for (const { externalId, name, plan, paymentMethod } of customers) {
    const email = `billing@${externalId}.example.test`;
    const customer = await createCustomer(deps, call, { externalId, name, email });
    const { id } = await createSubscription(deps, call, {
      customerId: customer.id,
      planVersionId: plan.latestVersion.id,
    });
    subscriptions.push(id);
    if (paymentMethod) {
      const { url } = await startPaymentSetup(deps, call, customer.id, '/customers');
      const setupId = url.slice(url.lastIndexOf('/') + 1);
      await completeFakeSetup(deps, call.requestId, setupId, paymentMethod);
    }
  }
  await createCustomer(deps, call, {
    externalId: 'customer-d',
    name: 'Customer D (demo, no plan)',
  });

  for (let day = 0; day < HISTORY_DAYS; day++) {
    now = new Date(now.getTime() + DAY_MS);
    await ingestUsage(
      deps,
      { ...call, actor: { type: 'system', id: 'seed' } },
      customers.flatMap(({ externalId, dailyCalls }, index) => {
        // A repeatable pattern, so every run of the seed creates the same amounts.
        const calls = Math.round(dailyCalls * (0.7 + ((day * 7 + index * 3) % 10) / 15));
        const event = { customerId: externalId, occurredAt: now };
        return [
          {
            ...event,
            eventId: `seed-${externalId}-calls-${day}`,
            meter: 'api_calls',
            quantity: String(calls),
          },
          {
            ...event,
            eventId: `seed-${externalId}-storage-${day}`,
            meter: 'storage_gb',
            quantity: `${3 + (day % 4)}.25`,
          },
        ];
      }),
    );
    for (const [index, id] of subscriptions.entries()) {
      const plan = customers[index]?.upgradesTo;
      if (plan && day === PLAN_CHANGE_DAY) {
        await changePlan(deps, call, id, { planVersionId: plan.latestVersion.id });
      }
      await billSubscription(deps, call, id);
    }
    for (const { organizationId, invoiceId } of await findDueCollections(deps, 100)) {
      if (organizationId === call.organizationId) {
        await collectInvoice(deps, call, invoiceId, 'scheduled');
      }
    }
  }

  await creditPaidInvoice(call);

  const { key } = await createApiKey(deps, call, { name: 'Demo ingestion key' });
  print(`Created "${ORGANIZATION}". All data is fictional.

Sign in with password "${PASSWORD}" as:
  owner@example.test    full access
  admin@example.test    everything except API keys
  member@example.test   read only

API key for usage ingestion (shown once):
  ${key}`);
}

/** The newest paid invoice gets a credit, which leaves the customer with a balance. */
async function creditPaidInvoice(call: CallContext): Promise<void> {
  const { items } = await listInvoices(deps, call, { limit: 100 });
  const paid = items.find((invoice) => invoice.paymentStatus === 'paid');
  if (!paid) throw new Error('expected a paid invoice');
  const [baseFee] = (await getInvoice(deps, call, paid.id)).lines;
  if (!baseFee) throw new Error('expected an invoice line');
  await createCreditNote(deps, call, paid.id, {
    idempotencyKey: randomUUID(),
    reason: 'Two days without service',
    lines: [{ invoiceLineId: baseFee.id, amountMinor: 640n }],
  });
}

async function createTeam(): Promise<CallContext> {
  const passwordHash = await hashPassword(PASSWORD);
  return deps.db.transaction().execute(async (tx) => {
    const organization = await tx
      .insertInto('organizations')
      .values({ name: ORGANIZATION })
      .returning('id')
      .executeTakeFirstOrThrow();
    const users = await tx
      .insertInto('users')
      .values(
        (['owner', 'admin', 'member'] as const).map((role) => ({
          email: `${role}@example.test`,
          name: `Demo ${role}`,
          password_hash: passwordHash,
        })),
      )
      .returning(['id', 'email'])
      .execute();
    await tx
      .insertInto('memberships')
      .values(
        users.map((user) => ({
          organization_id: organization.id,
          user_id: user.id,
          role: user.email.slice(0, user.email.indexOf('@')),
        })),
      )
      .execute();
    const owner = users.find((user) => user.email.startsWith('owner'));
    if (!owner) throw new Error('owner was not created');
    return {
      organizationId: organization.id,
      actor: { type: 'user', id: owner.id, role: 'owner' },
      requestId: 'seed',
    };
  });
}
