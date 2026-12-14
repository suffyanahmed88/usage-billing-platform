import { notFound } from '@/domain/errors';
import type { AppDeps } from '../context';
import { withCustomer } from '../db/tenant';
import { openSetupPage } from '../payments/accounts';
import { enforceRateLimit } from '../redis/rate-limit';
import type { PortalIdentity } from './portal-queries';

const SETUPS_PER_HOUR = 10;

/**
 * Opens the provider's page for the customer of the portal session. This is the only change a customer
 * can start. The portal's database role stays read-only: it looks the customer up, and the shared code
 * for staff then registers the customer with the provider. There is deliberately no customer ID among
 * the parameters, only the identity from the session.
 */
export async function startPortalPaymentSetup(
  deps: AppDeps,
  requestId: string,
  identity: PortalIdentity,
): Promise<{ url: string }> {
  const { organizationId, customerId } = identity;
  const customer = await withCustomer(deps.db, identity, ({ tx }) =>
    tx
      .selectFrom('customers')
      .select(['id', 'name'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', customerId)
      .executeTakeFirst(),
  );
  if (!customer) throw notFound('Customer');
  await enforceRateLimit(deps.redis, {
    key: `portal-payment-setup:${customerId}`,
    limit: SETUPS_PER_HOUR,
    windowSeconds: 3600,
  });
  const call = { organizationId, requestId, actor: { type: 'customer', id: customerId } as const };
  return openSetupPage(deps, call, customer, '/portal');
}
