import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPlan } from '@/server/catalog/plans';
import { changePlan } from '@/server/customers/subscriptions';
import { withCustomer, type TenantScope } from '@/server/db/tenant';
import { billSubscription } from '@/server/invoicing/billing-run';
import { closeDuePeriod } from '@/server/invoicing/close-period';
import { createCreditNote } from '@/server/invoicing/credit-notes';
import { getInvoice } from '@/server/invoicing/invoice-queries';
import { voidInvoice } from '@/server/invoicing/invoices';
import { collectInvoice } from '@/server/payments/collect';
import { getPortalInvoice, getPortalOverview } from '@/server/portal/portal-queries';
import { createTestApp } from '../support/app';
import {
  addCustomer,
  createBillingFixture,
  savePaymentMethod,
  type BillingFixture,
} from '../support/billing';

const app = createTestApp();
const { deps } = app;
const START = '2027-01-01T00:00:00Z';

/** A customer with at least one row in every table that the portal can read. */
interface Populated extends BillingFixture {
  upgradeVersionId: string;
  paidInvoiceId: string;
  voidInvoiceId: string;
  draftInvoiceId: string;
  identity: { organizationId: string; customerId: string };
}

async function populate(f: BillingFixture): Promise<Populated> {
  const { call } = f.tenant;
  const bill = async () => (await billSubscription(deps, call, f.subscriptionId))[0] ?? '';
  app.setNow(START);
  await f.ingest(f.event({ quantity: '1000' }));
  app.setNow('2027-02-02T00:00:00Z');
  const paidInvoiceId = await bill();
  await savePaymentMethod(deps, f, 'pm_fake_declined');
  await collectInvoice(deps, call, paidInvoiceId, 'manual');
  await savePaymentMethod(deps, f, 'pm_fake_success');
  await collectInvoice(deps, call, paidInvoiceId, 'manual');
  app.setNow('2027-03-02T00:00:00Z');
  const voidInvoiceId = await bill();
  await voidInvoice(deps, call, voidInvoiceId, { reason: 'INTERNAL: account manager mistake' });
  const [baseFee] = (await getInvoice(deps, call, paidInvoiceId)).lines;
  await createCreditNote(deps, call, paidInvoiceId, {
    idempotencyKey: randomUUID(),
    reason: 'Service was down',
    lines: [{ invoiceLineId: baseFee?.id ?? '', amountMinor: 700n }],
  });
  app.setNow('2027-04-02T00:00:00Z');
  const draft = await closeDuePeriod(deps, call, f.subscriptionId);
  const upgrade = await createPlan(deps, call, {
    name: `Upgrade for ${f.customerExternalId}`,
    currency: 'USD',
    interval: 'month',
    prices: [{ name: 'Base fee', pricing: { model: 'flat', amount: '9900' } }],
  });
  await changePlan(deps, call, f.subscriptionId, { planVersionId: upgrade.latestVersion.id });
  return {
    ...f,
    upgradeVersionId: upgrade.latestVersion.id,
    paidInvoiceId,
    voidInvoiceId,
    draftInvoiceId: draft.closed ? draft.invoiceId : '',
    identity: { organizationId: f.tenant.organizationId, customerId: f.customerId },
  };
}

let mine: Populated;
/** Same organisation, then another organisation. */
let others: Populated[];

beforeAll(async () => {
  app.setNow(START);
  const first = await createBillingFixture(deps, START);
  const neighbour = await addCustomer(deps, first, START, { name: 'neighbour', plan: 'Secret' });
  const foreign = await createBillingFixture(deps, START);
  mine = await populate(first);
  others = [await populate(neighbour), await populate(foreign)];
});
afterAll(() => app.close());

const notFound = expect.objectContaining({ code: 'not_found' }) as Error;
const asMe = <T>(work: (scope: TenantScope) => Promise<T>) =>
  withCustomer(deps.db, mine.identity, work);

describe('what a customer sees', () => {
  it('is their own usage, balance, payment method and issued invoices', async () => {
    const overview = await getPortalOverview(deps, mine.identity, { limit: 25 });
    expect(overview).toMatchObject({
      usage: {
        plan: { planName: 'Upgrade for customer-1' },
        segments: [{ planName: 'Pro', lines: [{}, { unit: 'call' }] }, {}],
      },
      balances: [{ currency: 'USD', amountMinor: 700n }],
      paymentMethodSavedAt: new Date('2027-02-02T00:00:00Z'),
    });
    expect(overview.invoices.items.map((invoice) => invoice.id)).toEqual([
      mine.voidInvoiceId,
      mine.paidInvoiceId,
    ]);
  });

  it('includes lines, payments and the credit note with its reason', async () => {
    expect(await getPortalInvoice(deps, mine.identity, mine.paidInvoiceId)).toMatchObject({
      totalMinor: 5900n,
      paidMinor: 5900n,
      creditedMinor: 700n,
      toBalanceMinor: 700n,
      lines: [{ amountMinor: 4900n }, { amountMinor: 1000n }],
      creditNotes: [{ reason: 'Service was down' }],
      payments: [{ status: 'failed' }, { status: 'succeeded' }],
    });
  });

  it('matches what staff see, apart from internal details', async () => {
    const staff = await getInvoice(deps, mine.tenant.call, mine.paidInvoiceId);
    const portal = await getPortalInvoice(deps, mine.identity, mine.paidInvoiceId);
    expect(staff).toMatchObject({ ...portal, payments: portal.payments });
    expect(staff.payments[0]).toHaveProperty('failureCode', 'card_declined');
    expect(portal.payments[0]).not.toHaveProperty('failureCode');
    const voided = await getPortalInvoice(deps, mine.identity, mine.voidInvoiceId);
    expect(voided.status).toBe('void');
    expect(voided).not.toHaveProperty('voidReason');
  });
});

describe('access by ID', () => {
  it('finds no invoice of another customer, in this organisation or another one', async () => {
    for (const other of others) {
      for (const id of [other.paidInvoiceId, other.voidInvoiceId, other.draftInvoiceId]) {
        await expect(getPortalInvoice(deps, mine.identity, id)).rejects.toThrow(notFound);
        const stolen = { ...mine.identity, organizationId: other.identity.organizationId };
        await expect(getPortalInvoice(deps, stolen, id)).rejects.toThrow(notFound);
      }
    }
  });

  it('does not show drafts', async () => {
    await expect(getPortalInvoice(deps, mine.identity, mine.draftInvoiceId)).rejects.toThrow(
      notFound,
    );
  });

  it('shows nothing when customer and organisation do not belong together', async () => {
    const [, foreign] = others;
    const mixed = {
      organizationId: foreign?.identity.organizationId ?? '',
      customerId: mine.customerId,
    };
    expect(await getPortalOverview(deps, mixed, { limit: 25 })).toMatchObject({
      usage: null,
      balances: [],
      paymentMethodSavedAt: null,
      invoices: { items: [] },
    });
  });
});

describe('the database, without any filter in the query', () => {
  // How each readable table leads to a customer. The test below fails if a table is missing here.
  const OWNER: Record<string, string> = {
    customers: 'id',
    subscriptions: 'customer_id',
    usage_events: 'customer_id',
    customer_balance_entries: 'customer_id',
    payment_accounts: 'customer_id',
    invoices: "case when status <> 'draft' then customer_id end",
    invoice_balances: "case when payment_status <> 'draft' then customer_id end",
    subscription_plan_changes: '(select customer_id from subscriptions where id = subscription_id)',
    invoice_lines: "(select customer_id from invoices where id = invoice_id and status <> 'draft')",
    invoice_collections: '(select customer_id from invoices where id = invoice_id)',
    payment_attempts: '(select customer_id from invoices where id = invoice_id)',
    credit_notes: '(select customer_id from invoices where id = invoice_id)',
    credit_note_lines:
      '(select i.customer_id from invoices i join credit_notes n on n.invoice_id = i.id where n.id = credit_note_id)',
  };
  const CATALOG = ['meters', 'plan_versions', 'plans', 'prices'];

  it('lets the portal read exactly the listed tables and write none', async () => {
    const { rows } = await sql<{ table: string; privilege: string }>`
      select distinct table_name as table, privilege_type as privilege
      from information_schema.column_privileges
      where grantee = 'billing_portal' order by 1`.execute(deps.db);
    expect(new Set(rows.map((row) => row.privilege))).toEqual(new Set(['SELECT']));
    expect(rows.map((row) => row.table)).toEqual([...Object.keys(OWNER), ...CATALOG].sort());
    await expect(asMe(({ tx }) => tx.deleteFrom('usage_events').execute())).rejects.toThrow(
      'permission denied',
    );
  });

  it.each(Object.entries(OWNER))('returns only own rows from %s', async (table, owner) => {
    const count = (where: string) =>
      sql<{
        n: number;
      }>`select count(*)::int as n from ${sql.table(table)} where ${sql.raw(where)}`;
    const total = await asMe(({ tx }) => count('true').execute(tx));
    const own = await count(`${owner} = '${mine.customerId}'`).execute(deps.db);
    const everyone = await count('true').execute(deps.db);
    expect(total.rows[0]?.n).toBeGreaterThan(0);
    expect(total.rows[0]?.n).toBe(own.rows[0]?.n);
    expect(total.rows[0]?.n).toBeLessThan(everyone.rows[0]?.n ?? 0);
  });

  it('shows no plan or price that belongs only to other customers', async () => {
    const names = await asMe(({ tx }) => tx.selectFrom('plans').select('name').execute());
    expect(names.map((plan) => plan.name).sort()).toEqual(['Pro', 'Upgrade for customer-1']);
    const versions = await asMe(({ tx }) =>
      tx.selectFrom('prices').select('plan_version_id').distinct().execute(),
    );
    expect(versions.map((row) => row.plan_version_id).sort()).toEqual(
      [mine.planVersionId, mine.upgradeVersionId].sort(),
    );
  });

  it.each([
    ['invoices', 'void_reason'],
    ['payment_attempts', 'failure_code'],
    ['payment_attempts', 'provider_payment_id'],
    ['payment_accounts', 'payment_method_id'],
    ['payment_accounts', 'provider_customer_id'],
    ['customers', 'external_id'],
    ['audit_log', 'data'],
    ['api_keys', 'name'],
    ['users', 'email'],
    ['webhook_events', 'event_id'],
  ])('refuses to read %s.%s', async (table, column) => {
    await expect(
      asMe(({ tx }) => sql`select ${sql.ref(column)} from ${sql.table(table)}`.execute(tx)),
    ).rejects.toThrow('permission denied');
  });

  it('does not keep the customer for the next use of a pooled connection', async () => {
    await asMe(() => Promise.resolve());
    const { rows } = await sql<{ customer: string; role: string }>`
      select coalesce(current_setting('app.customer_id', true), '') as customer,
             current_user::text as role`.execute(deps.db);
    expect(rows[0]).toEqual({ customer: '', role: 'billing' });
  });
});
