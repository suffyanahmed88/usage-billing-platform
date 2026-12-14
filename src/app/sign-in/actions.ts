'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { signIn, signInSchema, signOut } from '@/server/auth/sessions';
import { getDeps } from '@/server/deps';
import { sessionCookieName, sessionCookieOptions } from '@/server/http/cookies';
import { validate } from '@/server/http/json';
import { toFormState, type FormState } from '@/ui/form-state';

// Next.js rejects server actions whose Origin does not match the host, which covers CSRF here.

export async function signInAction(_: FormState | null, form: FormData): Promise<FormState> {
  const deps = getDeps();
  try {
    const session = await signIn(
      deps,
      validate(signInSchema, { email: form.get('email'), password: form.get('password') }),
    );
    (await cookies()).set(
      sessionCookieName(deps.env),
      session.token,
      sessionCookieOptions(deps.env, session.expiresAt),
    );
  } catch (error) {
    return toFormState(error);
  }
  redirect('/customers');
}

export async function signOutAction(): Promise<void> {
  const deps = getDeps();
  const jar = await cookies();
  const name = sessionCookieName(deps.env);
  const token = jar.get(name)?.value;
  if (token) await signOut(deps, token);
  jar.set(name, '', sessionCookieOptions(deps.env, new Date(0)));
  redirect('/sign-in');
}
