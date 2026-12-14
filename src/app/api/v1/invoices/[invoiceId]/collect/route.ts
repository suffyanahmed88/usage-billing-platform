import { parseId } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';
import { getInvoice } from '@/server/invoicing/invoice-queries';
import { collectInvoice } from '@/server/payments/collect';

export const POST = sessionRoute<{ invoiceId: string }>(async ({ deps, call, params }) => {
  const id = parseId(params.invoiceId, 'Invoice');
  await collectInvoice(deps, call, id, 'manual');
  return json(await getInvoice(deps, call, id));
});
