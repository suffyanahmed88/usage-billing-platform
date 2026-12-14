import 'server-only';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { cache } from 'react';
import { getDeps } from '@/server/deps';
import { portalCookieName } from '@/server/http/cookies';
import { findPortalSession } from '@/server/portal/portal-sessions';

/**
 * The customer behind a portal page or action, or a redirect to the portal's own sign-in page. Like
 * `requireSession`, every page and action calls it. A staff session is not accepted here.
 */
export const requirePortalSession = cache(async () => {
  const jar = await cookies();
  const deps = getDeps();
  const token = jar.get(portalCookieName(deps.env))?.value;
  const session = token === undefined ? undefined : await findPortalSession(deps, token);
  if (!session) redirect('/portal/sign-in');
  return { deps, session };
});
