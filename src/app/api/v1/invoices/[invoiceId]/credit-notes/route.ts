import { parseId, readJson } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';
import { createCreditNote, createCreditNoteSchema } from '@/server/invoicing/credit-notes';

export const POST = sessionRoute<{ invoiceId: string }>(async ({ deps, call, request, params }) => {
  const input = await readJson(request, createCreditNoteSchema);
  return json(await createCreditNote(deps, call, parseId(params.invoiceId, 'Invoice'), input), 201);
});
