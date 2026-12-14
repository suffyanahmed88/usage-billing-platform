'use server';

import { revalidatePath } from 'next/cache';
import { parseId } from '@/server/http/json';
import { resolvePaymentReview } from '@/server/payments/reviews';
import { toFormState, type FormState } from '@/ui/form-state';
import { requireSession } from '@/ui/session';

export async function resolveReviewAction(attemptId: string): Promise<FormState | null> {
  const { deps, call } = await requireSession();
  try {
    await resolvePaymentReview(deps, call, parseId(attemptId, 'Payment review'));
  } catch (error) {
    return toFormState(error);
  }
  revalidatePath('/revenue');
  return null;
}
