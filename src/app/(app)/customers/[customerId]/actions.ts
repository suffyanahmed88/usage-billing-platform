'use server';

import type { Route } from 'next';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { changePlan, changePlanSchema } from '@/server/customers/subscriptions';
import { parseId, validate } from '@/server/http/json';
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

export async function changePlanAction(
  customerId: string,
  subscriptionId: string,
  _: FormState | null,
  form: FormData,
): Promise<FormState | null> {
  const { deps, call } = await requireSession();
  try {
    const input = validate(changePlanSchema, { planVersionId: form.get('planVersionId') });
    await changePlan(deps, call, parseId(subscriptionId, 'Subscription'), input);
  } catch (error) {
    return toFormState(error);
  }
  revalidatePath(`/customers/${customerId}`);
  return null;
}
