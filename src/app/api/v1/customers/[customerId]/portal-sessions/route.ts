import { parseId } from '@/server/http/json';
import { sessionRoute } from '@/server/http/route';
import { revokePortalAccess } from '@/server/portal/portal-sessions';

export const DELETE = sessionRoute<{ customerId: string }>(async ({ deps, call, params }) => {
  await revokePortalAccess(deps, call, parseId(params.customerId, 'Customer'));
  return new Response(null, { status: 204 });
});
