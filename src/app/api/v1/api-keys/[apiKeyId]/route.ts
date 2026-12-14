import { revokeApiKey } from '@/server/auth/api-keys';
import { parseId } from '@/server/http/json';
import { sessionRoute } from '@/server/http/route';

export const DELETE = sessionRoute<{ apiKeyId: string }>(async ({ deps, call, params }) => {
  await revokeApiKey(deps, call, parseId(params.apiKeyId, 'API key'));
  return new Response(null, { status: 204 });
});
