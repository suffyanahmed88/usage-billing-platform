import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { completeFakeSetup } from '@/server/payments/fake-checkout';
import { signFakeEvent, isFakeProvider } from '@/server/payments/fake-provider';
import { handleWebhook } from '@/server/payments/webhooks';
import { startPortalPaymentSetup } from '@/server/portal/payment-setup';
import { getPortalOverview, type PortalIdentity } from '@/server/portal/portal-queries';
import { createTestApp } from '../support/app';
import { addCustomer, createBillingFixture, type BillingFixture } from '../support/billing';

const app = createTestApp();
const { deps } = app;
const START = '2027-02-01T00:00:00Z';
let f: BillingFixture;
/** A customer of the same organisation, and one of another organisation. */
let others: BillingFixture[];

beforeEach(async () => {
  app.setNow('2027-02-10T12:00:00Z');
  f = await createBillingFixture(deps, START);
  others = [
    await addCustomer(deps, f, START, { name: 'neighbour', plan: 'Neighbour' }),
    await createBillingFixture(deps, START),
  ];
});
afterAll(() => app.close());

const identityOf = ({ tenant, customerId }: BillingFixture): PortalIdentity => ({
  organizationId: tenant.organizationId,
  customerId,
});
const start = async (identity: PortalIdentity) => {
  const { url } = await startPortalPaymentSetup(deps, randomUUID(), identity);
  return url.slice(url.lastIndexOf('/') + 1);
};
const finish = (setupId: string, method: 'pm_fake_success' | 'pm_fake_declined') =>
  completeFakeSetup(deps, randomUUID(), setupId, method);
const methodOf = async ({ customerId }: BillingFixture) =>
  (
    await deps.db
      .selectFrom('payment_accounts')
      .select('payment_method_id')
      .where('customer_id', '=', customerId)
      .executeTakeFirst()
  )?.payment_method_id;

describe('a payment method added in the portal', () => {
  it('is saved for the signed-in customer, who then returns to the portal', async () => {
    const { returnUrl } = await finish(await start(identityOf(f)), 'pm_fake_success');
    expect(returnUrl).toBe('http://localhost:3200/portal');
    expect(await methodOf(f)).toBe('pm_fake_success');
    const overview = await getPortalOverview(deps, identityOf(f), { limit: 10 });
    expect(overview.paymentMethodSavedAt).toEqual(deps.now());
    for (const other of others) expect(await methodOf(other)).toBeUndefined();
  });

  it('is recorded as started by the customer, not by staff', async () => {
    await start(identityOf(f));
    const entry = await deps.db
      .selectFrom('audit_log')
      .select(['actor_type', 'actor_id', 'entity_id'])
      .where('organization_id', '=', f.tenant.organizationId)
      .where('action', '=', 'payment_method.setup_started')
      .executeTakeFirstOrThrow();
    expect(entry).toEqual({
      actor_type: 'customer',
      actor_id: f.customerId,
      entity_id: f.customerId,
    });
  });

  it('cannot be started for a customer of another organisation', async () => {
    const [, elsewhere] = others;
    const mixed = { ...identityOf(f), customerId: elsewhere?.customerId ?? '' };
    await expect(start(mixed)).rejects.toMatchObject({ code: 'not_found' });
    expect(elsewhere && (await methodOf(elsewhere))).toBeUndefined();
  });

  it('cannot be finished for another customer', async () => {
    const setupId = await start(identityOf(f));
    for (const other of others) {
      // What the provider would send, but for someone else and without its secret.
      const forged = signFakeEvent(
        {
          id: `forged-${randomUUID()}`,
          type: 'setup.succeeded',
          objectId: setupId,
          ...identityOf(other),
          setupId,
          paymentMethodId: 'pm_fake_success',
        },
        'whsec_guessed',
        deps.now(),
      );
      await expect(
        handleWebhook(deps, randomUUID(), forged.rawBody, forged.headers),
      ).rejects.toMatchObject({ code: 'invalid_signature' });
      expect(await methodOf(other)).toBeUndefined();
    }
    // The setup itself still belongs to the customer who started it.
    if (!isFakeProvider(deps.payments)) throw new Error('expected the fake provider');
    expect(await deps.payments.findSetup(setupId)).toMatchObject(identityOf(f));
  });

  it('cannot be changed by using a finished page again', async () => {
    const setupId = await start(identityOf(f));
    await finish(setupId, 'pm_fake_success');
    await finish(setupId, 'pm_fake_declined');
    expect(await methodOf(f)).toBe('pm_fake_success');
  });

  it('can be started ten times an hour, counted per customer', async () => {
    for (let i = 0; i < 10; i++) await start(identityOf(f));
    await expect(start(identityOf(f))).rejects.toMatchObject({ code: 'rate_limited' });
    for (const other of others) await start(identityOf(other));
  });
});
