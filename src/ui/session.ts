import 'server-only';
import { randomUUID } from 'node:crypto';
import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { cache } from 'react';
import { AppError } from '@/domain/errors';
import { findSession } from '@/server/auth/sessions';
import type { CallContext } from '@/server/context';
import { getDeps } from '@/server/deps';
import { sessionCookieName } from '@/server/http/cookies';

/**
 * The signed-in user for pages and server actions, or a redirect to sign-in. Every page and action
 * calls this itself; the layout alone would not protect them. `cache` makes it one lookup per request.
 */
export const requireSession = cache(async () => {
  // Reading cookies first makes the page dynamic, so a build never needs the runtime configuration.
  const jar = await cookies();
  const deps = getDeps();
  const token = jar.get(sessionCookieName(deps.env))?.value;
  const session = token === undefined ? undefined : await findSession(deps, token);
  if (!session) redirect('/sign-in');
  const call: CallContext = {
    organizationId: session.organizationId,
    actor: { type: 'user', id: session.userId, role: session.role },
    requestId: randomUUID(),
  };
  return { deps, session, call };
});

/** Shows the 404 page when a service reports that something does not exist for this organisation. */
export async function orNotFound<T>(result: Promise<T>): Promise<T> {
  try {
    return await result;
  } catch (error) {
    if (error instanceof AppError && error.kind === 'not_found') notFound();
    throw error;
  }
}
