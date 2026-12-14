'use server';

import type { Route } from 'next';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { changePlan, changePlanSchema } from '@/server/customers/subscriptions';
import { parseId, validate } from '@/server/http/json';
import { takeDevelopmentLink } from '@/server/portal/link-delivery';
import { revokePortalAccess } from '@/server/portal/portal-sessions';
import { sendSignInLink } from '@/server/portal/sign-in-links';
import { startPaymentSetup } from '@/server/payments/accounts';
import { toFormState, type FormState } from '@/ui/form-state';
import type { DevelopmentLinkState } from './development-link';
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

/** Shows the link that the customer asked for, or sends and shows a new one. */
export async function showDevelopmentLinkAction(customerId: string): Promise<DevelopmentLinkState> {
  const { deps, call } = await requireSession();
  try {
    const id = parseId(customerId, 'Customer');
    let url = await takeDevelopmentLink(deps, call, id);
    if (!url) {
      await sendSignInLink(deps, call, id);
      url = await takeDevelopmentLink(deps, call, id);
    }
    return url ? { url } : {};
  } catch (error) {
    return { error: toFormState(error) };
  }
}

export async function revokePortalAccessAction(customerId: string): Promise<FormState | null> {
  const { deps, call } = await requireSession();
  try {
    await revokePortalAccess(deps, call, parseId(customerId, 'Customer'));
  } catch (error) {
    return toFormState(error);
  }
  revalidatePath(`/customers/${customerId}`);
  return null;
}
