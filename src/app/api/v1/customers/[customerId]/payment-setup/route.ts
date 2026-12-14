import { parseId } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';
import { startPaymentSetup } from '@/server/payments/accounts';

export const POST = sessionRoute<{ customerId: string }>(async ({ deps, call, params }) => {
  const id = parseId(params.customerId, 'Customer');
  return json(await startPaymentSetup(deps, call, id, `/customers/${id}`), 201);
});
