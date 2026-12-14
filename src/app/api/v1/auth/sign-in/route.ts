import { signIn, signInSchema } from '@/server/auth/sessions';
import { serializeSessionCookie } from '@/server/http/cookies';
import { readJson } from '@/server/http/json';
import { assertSameOrigin, publicRoute } from '@/server/http/route';

export const POST = publicRoute(async (scope) => {
  assertSameOrigin(scope);
  const session = await signIn(scope.deps, await readJson(scope.request, signInSchema));
  return new Response(null, {
    status: 204,
    headers: {
      'set-cookie': serializeSessionCookie(scope.deps.env, session.token, session.expiresAt),
    },
  });
});
