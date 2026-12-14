'use server';

import { revalidatePath } from 'next/cache';
import { parseId } from '@/server/http/json';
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
