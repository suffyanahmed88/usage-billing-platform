import { parseId } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';
import { getInvoice } from '@/server/invoicing/invoice-queries';

export const GET = sessionRoute<{ invoiceId: string }>(async ({ deps, call, params }) =>
  json(await getInvoice(deps, call, parseId(params.invoiceId, 'Invoice'))),
);
