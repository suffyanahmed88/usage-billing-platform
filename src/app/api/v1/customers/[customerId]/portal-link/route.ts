import { parseId } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';
import { sendSignInLink } from '@/server/portal/sign-in-links';

/** Sends the link to the customer. It is not part of the response. */
export const POST = sessionRoute<{ customerId: string }>(async ({ deps, call, params }) => {
  await sendSignInLink(deps, call, parseId(params.customerId, 'Customer'));
  return json({ sent: true }, 202);
});
