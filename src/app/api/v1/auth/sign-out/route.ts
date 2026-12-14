import { signOut } from '@/server/auth/sessions';
import { readSessionToken, serializeSessionCookie } from '@/server/http/cookies';
import { sessionRoute } from '@/server/http/route';

export const POST = sessionRoute(async ({ deps, request }) => {
  await signOut(deps, readSessionToken(request, deps.env) ?? '');
  return new Response(null, {
    status: 204,
    headers: { 'set-cookie': serializeSessionCookie(deps.env, '', new Date(0)) },
  });
});
