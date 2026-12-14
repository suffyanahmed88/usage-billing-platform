import type { Env } from '@/config/env';
import { authorize } from '@/domain/access';
import { AppError } from '@/domain/errors';
import type { AppDeps, CallContext } from '../context';
import { getCustomer } from '../customers/customers';

/**
 * Where an email provider would go. None is built, so links can only be delivered outside production:
 * they wait in Redis until a member of staff opens the customer's page and shows them, once. A link is
 * never logged, in any environment.
 */
export function canDeliverLinks(env: Env): boolean {
  return env.APP_ENV !== 'production';
}

export function assertCanDeliverLinks(env: Env): void {
  if (canDeliverLinks(env)) return;
  throw new AppError(
    'unavailable',
    'portal_links_unavailable',
    'Sign-in links cannot be sent, because no email delivery is configured.',
  );
}

const inboxKey = (customerId: string) => `development-inbox:${customerId}`;

export async function deliverLink(
  deps: AppDeps,
  customerId: string,
  link: { url: string; expiresAt: Date },
): Promise<void> {
  assertCanDeliverLinks(deps.env);
  const lifetimeMs = Math.max(1, link.expiresAt.getTime() - deps.now().getTime());
  await deps.redis.set(inboxKey(customerId), link.url, 'PX', lifetimeMs);
}

/** Development only. Returns the newest undelivered link and forgets it. */
export async function takeDevelopmentLink(
  deps: AppDeps,
  call: CallContext,
  customerId: string,
): Promise<string | null> {
  authorize(call.actor, 'customers:write');
  assertCanDeliverLinks(deps.env);
  const { id } = await getCustomer(deps, call, customerId);
  return deps.redis.getdel(inboxKey(id));
}

export async function discardDevelopmentLink(deps: AppDeps, customerId: string): Promise<void> {
  if (canDeliverLinks(deps.env)) await deps.redis.del(inboxKey(customerId));
}
