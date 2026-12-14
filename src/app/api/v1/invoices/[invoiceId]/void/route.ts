import { parseId, readJson } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';
import { getInvoice } from '@/server/invoicing/invoice-queries';
import { voidInvoice, voidInvoiceSchema } from '@/server/invoicing/invoices';

export const POST = sessionRoute<{ invoiceId: string }>(async ({ deps, call, request, params }) => {
  const id = parseId(params.invoiceId, 'Invoice');
  await voidInvoice(deps, call, id, await readJson(request, voidInvoiceSchema));
  return json(await getInvoice(deps, call, id));
});
