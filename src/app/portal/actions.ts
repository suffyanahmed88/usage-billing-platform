'use server';

import { randomUUID } from 'node:crypto';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { after } from 'next/server';
import { z } from 'zod';
import { getDeps } from '@/server/deps';
import { portalCookieName, sessionCookieOptions } from '@/server/http/cookies';
import { validate } from '@/server/http/json';
import { endPortalSession, redeemSignInLink } from '@/server/portal/portal-sessions';
import {
  acceptLinkRequest,
  fulfilLinkRequest,
  requestLinkSchema,
} from '@/server/portal/sign-in-links';
import { toFormState, type FormState } from '@/ui/form-state';

/** Empty when the page was reloaded: it keeps the token in memory only. */
const linkTokenSchema = z
  .string()
  .min(1, 'This page no longer has your sign-in link. Open the link again.')
  .max(100, 'This is not a sign-in link.');

export async function requestLinkAction(
  _: FormState | 'sent' | null,
  form: FormData,
): Promise<FormState | 'sent'> {
  const deps = getDeps();
  try {
    const input = validate(requestLinkSchema, { email: form.get('email') });
    await acceptLinkRequest(deps, input);
    // After the response, so that its timing does not depend on whether the address is known.
    after(() => fulfilLinkRequest(deps, randomUUID(), input));
    return 'sent';
  } catch (error) {
    return toFormState(error);
  }
}

export async function confirmSignInAction(
  _: FormState | null,
  linkToken: unknown,
): Promise<FormState> {
  const deps = getDeps();
  const jar = await cookies();
  const name = portalCookieName(deps.env);
  try {
    const session = await redeemSignInLink(
      deps,
      randomUUID(),
      validate(linkTokenSchema, linkToken),
    );
    const previous = jar.get(name)?.value;
    if (previous) await endPortalSession(deps, previous);
    jar.set(name, session.token, sessionCookieOptions(deps.env, session.expiresAt));
  } catch (error) {
    return toFormState(error);
  }
  redirect('/portal');
}

export async function portalSignOutAction(): Promise<void> {
  const jar = await cookies();
  const deps = getDeps();
  const name = portalCookieName(deps.env);
  const token = jar.get(name)?.value;
  if (token) await endPortalSession(deps, token);
  jar.set(name, '', sessionCookieOptions(deps.env, new Date(0)));
  redirect('/portal/sign-in');
}
