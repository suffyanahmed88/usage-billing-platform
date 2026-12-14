'use server';

import { revalidatePath } from 'next/cache';
import { invalid } from '@/domain/errors';
import { majorToMinor } from '@/domain/money/money';
import { parseId, validate } from '@/server/http/json';
import { createCreditNote, createCreditNoteSchema } from '@/server/invoicing/credit-notes';
import { getInvoice } from '@/server/invoicing/invoice-queries';
import { collectInvoice } from '@/server/payments/collect';
import { toFormState, type FormState } from '@/ui/form-state';
import { requireSession } from '@/ui/session';

export async function collectInvoiceAction(invoiceId: string): Promise<FormState | null> {
  const { deps, call } = await requireSession();
  try {
    await collectInvoice(deps, call, parseId(invoiceId, 'Invoice'), 'manual');
  } catch (error) {
    return toFormState(error);
  }
  revalidatePath(`/invoices/${invoiceId}`);
  return null;
}

export async function issueCreditNoteAction(
  invoiceId: string,
  idempotencyKey: string,
  _: FormState | null,
  form: FormData,
): Promise<FormState | null> {
  const { deps, call } = await requireSession();
  try {
    const { id, currency } = await getInvoice(deps, call, parseId(invoiceId, 'Invoice'));
    const lines = [...form].flatMap(([name, value]) =>
      name.startsWith('line:') && typeof value === 'string' && value !== ''
        ? [
            {
              invoiceLineId: name.slice('line:'.length),
              amountMinor: majorToMinor(value, currency).toString(),
            },
          ]
        : [],
    );
    if (lines.length === 0) throw invalid('empty_credit', 'Enter an amount for at least one line.');
    const input = { idempotencyKey, reason: form.get('reason'), lines };
    await createCreditNote(deps, call, id, validate(createCreditNoteSchema, input));
  } catch (error) {
    return toFormState(error);
  }
  revalidatePath(`/invoices/${invoiceId}`);
  return null;
}
