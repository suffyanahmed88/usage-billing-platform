'use server';

import type { Route } from 'next';
import { redirect } from 'next/navigation';
import { parseId } from '@/server/http/json';
import { startPaymentSetup } from '@/server/payments/accounts';
import { toFormState, type FormState } from '@/ui/form-state';
import { requireSession } from '@/ui/session';

export async function startPaymentSetupAction(customerId: string): Promise<FormState | null> {
  const { deps, call } = await requireSession();
  let url: string;
  try {
    const id = parseId(customerId, 'Customer');
    ({ url } = await startPaymentSetup(deps, call, id, `/customers/${id}`));
  } catch (error) {
    return toFormState(error);
  }
  redirect(url as Route);
}
