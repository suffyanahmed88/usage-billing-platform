import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import { authorize } from '@/domain/access';
import { AppError } from '@/domain/errors';
import { hashToken, randomToken } from '../auth/tokens';
import { recordAudit, type AppDeps, type CallContext } from '../context';
import { getCustomer } from '../customers/customers';
import { withTenant } from '../db/tenant';
import { enforceRateLimit } from '../redis/rate-limit';
import { assertCanDeliverLinks, deliverLink } from './link-delivery';

export const LINK_LIFETIME_MS = 15 * 60 * 1000;
/** One address can belong to customers of several organisations. Each gets its own link. */
const MAX_CUSTOMERS_PER_ADDRESS = 5;

export const requestLinkSchema = z.strictObject({
  email: z.email('Enter a valid email address.').max(320),
});
type LinkRequest = z.infer<typeof requestLinkSchema>;

/** Staff send a link to a customer. The link itself is not returned. */
export async function sendSignInLink(
  deps: AppDeps,
  call: CallContext,
  customerId: string,
): Promise<void> {
  authorize(call.actor, 'customers:write');
  assertCanDeliverLinks(deps.env);
  const { id } = await getCustomer(deps, call, customerId);
  await limitLinks(deps, `staff:${id}`);
  await createAndDeliver(deps, call, id);
}

/**
 * The first half of a public request. It behaves the same for every address, so neither the answer nor
 * the time it takes reveals who is a customer. Call `fulfilLinkRequest` after the response was sent.
 */
export async function acceptLinkRequest(deps: AppDeps, { email }: LinkRequest): Promise<void> {
  assertCanDeliverLinks(deps.env);
  // Hashed so that email addresses are not readable in Redis.
  await limitLinks(
    deps,
    `address:${createHash('sha256').update(email.toLowerCase()).digest('hex')}`,
  );
}

/** The second half: sends a link to each customer with this address. Nobody waits for the result. */
export async function fulfilLinkRequest(
  deps: AppDeps,
  requestId: string,
  { email }: LinkRequest,
): Promise<void> {
  const customers = await deps.db
    .selectFrom('customers')
    .select(['id', 'organization_id'])
    .where(sql`lower(email)`, '=', email.toLowerCase())
    .orderBy('id')
    .limit(MAX_CUSTOMERS_PER_ADDRESS)
    .execute();
  for (const customer of customers) {
    try {
      await limitLinks(deps, `customer:${customer.id}`);
      await createAndDeliver(
        deps,
        {
          organizationId: customer.organization_id,
          actor: { type: 'system', id: 'portal-link-request' },
          requestId,
        },
        customer.id,
      );
    } catch (error) {
      const limited = error instanceof AppError && error.kind === 'rate_limited';
      if (!limited) deps.logger.error({ err: error, requestId }, 'portal link was not sent');
    }
  }
}

async function createAndDeliver(
  deps: AppDeps,
  call: CallContext,
  customerId: string,
): Promise<void> {
  const token = randomToken();
  const now = deps.now();
  const expiresAt = new Date(now.getTime() + LINK_LIFETIME_MS);
  await withTenant(deps.db, call.organizationId, async (scope) => {
    // Expired links are removed here, so the table needs no separate cleanup job.
    await scope.tx
      .deleteFrom('portal_sign_in_links')
      .where('organization_id', '=', scope.organizationId)
      .where('customer_id', '=', customerId)
      .where('expires_at', '<=', now)
      .execute();
    await scope.tx
      .insertInto('portal_sign_in_links')
      .values({
        token_hash: hashToken(token),
        organization_id: scope.organizationId,
        customer_id: customerId,
        created_at: now,
        expires_at: expiresAt,
      })
      .execute();
    await recordAudit(scope, call, {
      action: 'portal.link_sent',
      entityType: 'customer',
      entityId: customerId,
    });
  });
  // Browsers do not send the part after `#` to any server, so the token stays out of access logs,
  // proxies and Referer headers.
  const url = `${deps.env.APP_ORIGIN}/portal/confirm#${token}`;
  await deliverLink(deps, customerId, { url, expiresAt });
}

/** Staff, the address and the customer are counted apart, so a stranger cannot use up staff's limit. */
const limitLinks = (deps: AppDeps, key: string) =>
  enforceRateLimit(deps.redis, {
    key: `portal-link:${key}`,
    limit: deps.env.PORTAL_LINK_RATE_LIMIT,
    windowSeconds: LINK_LIFETIME_MS / 1000,
  });
