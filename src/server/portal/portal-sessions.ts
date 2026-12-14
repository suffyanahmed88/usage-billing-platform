import { authorize } from '@/domain/access';
import { AppError } from '@/domain/errors';
import { hashToken, randomToken } from '../auth/tokens';
import { recordAudit, type AppDeps, type CallContext } from '../context';
import { getCustomer } from '../customers/customers';
import { asTenant, withTenant } from '../db/tenant';
import { discardDevelopmentLink } from './link-delivery';
import type { PortalIdentity } from './portal-queries';

export const PORTAL_SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000;

export interface PortalSession extends PortalIdentity {
  customerName: string;
  organizationName: string;
}

/**
 * Exchanges the token of a sign-in link for a session. Deleting the link is what makes it work once: of
 * several simultaneous attempts, only one deletes the row. Every failure gives the same answer.
 */
export async function redeemSignInLink(
  deps: AppDeps,
  requestId: string,
  linkToken: string,
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomToken();
  const now = deps.now();
  const expiresAt = new Date(now.getTime() + PORTAL_SESSION_LIFETIME_MS);
  await deps.db.transaction().execute(async (tx) => {
    const link = await tx
      .deleteFrom('portal_sign_in_links')
      .where('token_hash', '=', hashToken(linkToken))
      .where('expires_at', '>', now)
      .returning(['organization_id', 'customer_id'])
      .executeTakeFirst();
    if (!link) {
      throw new AppError(
        'unauthenticated',
        'invalid_sign_in_link',
        'This link has expired or was already used. Request a new one.',
      );
    }
    await tx
      .deleteFrom('portal_sessions')
      .where('organization_id', '=', link.organization_id)
      .where('customer_id', '=', link.customer_id)
      .where('expires_at', '<=', now)
      .execute();
    await tx
      .insertInto('portal_sessions')
      .values({
        token_hash: hashToken(token),
        organization_id: link.organization_id,
        customer_id: link.customer_id,
        created_at: now,
        expires_at: expiresAt,
      })
      .execute();
    await asTenant(tx, link.organization_id, (scope) =>
      recordAudit(
        scope,
        {
          organizationId: link.organization_id,
          actor: { type: 'customer', id: link.customer_id },
          requestId,
        },
        { action: 'portal.signed_in', entityType: 'customer', entityId: link.customer_id },
      ),
    );
  });
  return { token, expiresAt };
}

export async function findPortalSession(
  deps: AppDeps,
  token: string,
): Promise<PortalSession | undefined> {
  return deps.db
    .selectFrom('portal_sessions as s')
    .innerJoin('customers as c', (join) =>
      join.onRef('c.organization_id', '=', 's.organization_id').onRef('c.id', '=', 's.customer_id'),
    )
    .innerJoin('organizations as o', 'o.id', 's.organization_id')
    .select([
      's.organization_id as organizationId',
      's.customer_id as customerId',
      'c.name as customerName',
      'o.name as organizationName',
    ])
    .where('s.token_hash', '=', hashToken(token))
    .where('s.expires_at', '>', deps.now())
    .executeTakeFirst();
}

export async function endPortalSession(deps: AppDeps, token: string): Promise<void> {
  await deps.db.deleteFrom('portal_sessions').where('token_hash', '=', hashToken(token)).execute();
}

export async function countPortalSessions(
  deps: AppDeps,
  call: CallContext,
  customerId: string,
): Promise<number> {
  authorize(call.actor, 'customers:read');
  return withTenant(deps.db, call.organizationId, async ({ tx, organizationId }) => {
    const { active } = await tx
      .selectFrom('portal_sessions')
      .select((eb) => eb.fn.countAll<string>().as('active'))
      .where('organization_id', '=', organizationId)
      .where('customer_id', '=', customerId)
      .where('expires_at', '>', deps.now())
      .executeTakeFirstOrThrow();
    return Number(active);
  });
}

/** Signs the customer out everywhere and cancels links that were not used yet. */
export async function revokePortalAccess(
  deps: AppDeps,
  call: CallContext,
  customerId: string,
): Promise<void> {
  authorize(call.actor, 'customers:write');
  const { id } = await getCustomer(deps, call, customerId);
  await withTenant(deps.db, call.organizationId, async (scope) => {
    // Links go first. Waiting for a link that is being used at this moment means that its new session
    // is already visible to the second statement.
    for (const table of ['portal_sign_in_links', 'portal_sessions'] as const) {
      await scope.tx
        .deleteFrom(table)
        .where('organization_id', '=', scope.organizationId)
        .where('customer_id', '=', id)
        .execute();
    }
    await recordAudit(scope, call, {
      action: 'portal.access_revoked',
      entityType: 'customer',
      entityId: id,
    });
  });
  await discardDevelopmentLink(deps, id);
}
