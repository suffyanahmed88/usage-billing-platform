'use server';

import { randomUUID } from 'node:crypto';
import type { Route } from 'next';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { getDeps } from '@/server/deps';
import { parseId, validate } from '@/server/http/json';
import { completeFakeSetup } from '@/server/payments/fake-checkout';
import { FAKE_PAYMENT_METHODS, type FakePaymentMethod } from '@/server/payments/fake-provider';

const methodSchema = z.enum(
  Object.keys(FAKE_PAYMENT_METHODS) as [FakePaymentMethod, ...FakePaymentMethod[]],
);

export async function chooseFakeMethod(setupId: string, form: FormData): Promise<void> {
  const { returnUrl } = await completeFakeSetup(
    getDeps(),
    randomUUID(),
    parseId(setupId, 'Payment setup'),
    validate(methodSchema, form.get('method')),
  );
  redirect(returnUrl as Route);
}
