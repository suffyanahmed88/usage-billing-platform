import { getCustomer } from '@/server/customers/customers';
import { parseId } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';
import { getCurrentUsage } from '@/server/usage/current-usage';

export const GET = sessionRoute<{ customerId: string }>(async ({ deps, call, params }) => {
  const customer = await getCustomer(deps, call, parseId(params.customerId, 'Customer'));
  return json({ customer, currentUsage: await getCurrentUsage(deps, call, customer.id) });
});
