import { getCustomer } from '@/server/customers/customers';
import { parseId } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';
import { getCustomerBalances } from '@/server/invoicing/customer-balance';

export const GET = sessionRoute<{ customerId: string }>(async ({ deps, call, params }) => {
  const { id } = await getCustomer(deps, call, parseId(params.customerId, 'Customer'));
  return json({ balances: await getCustomerBalances(deps, call, id) });
});
