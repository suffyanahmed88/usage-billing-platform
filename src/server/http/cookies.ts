import type { Env } from '@/config/env';

/** `__Host-` makes browsers refuse the cookie unless it is Secure, host-only and has Path=/. */
export function sessionCookieName(env: Env): string {
  return env.APP_ENV === 'production' ? '__Host-session' : 'session';
}

/** The customer portal has its own cookie, so staff can be signed in to both at once. */
export function portalCookieName(env: Env): string {
  return env.APP_ENV === 'production' ? '__Host-portal_session' : 'portal_session';
}

export function sessionCookieOptions(env: Env, expires: Date) {
  return {
    httpOnly: true,
    secure: env.APP_ENV === 'production',
    sameSite: 'lax' as const,
    path: '/',
    expires,
  };
}

export function readSessionToken(request: Request, env: Env): string | undefined {
  const name = `${sessionCookieName(env)}=`;
  return request.headers
    .get('cookie')
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(name))
    ?.slice(name.length);
}

export function serializeSessionCookie(env: Env, token: string, expires: Date): string {
  const { secure, path } = sessionCookieOptions(env, expires);
  return [
    `${sessionCookieName(env)}=${token}`,
    `Path=${path}`,
    `Expires=${expires.toUTCString()}`,
    'HttpOnly',
    'SameSite=Lax',
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}
