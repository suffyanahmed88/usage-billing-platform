import { notFound } from '@/domain/errors';
import type { AppDeps } from '../context';
import { isFakeProvider, signFakeEvent, type FakePaymentMethod } from './fake-provider';
import { handleWebhook } from './webhooks';

/**
 * The part a customer would do on the provider's own page: choosing a payment method. The result
 * comes back as a signed webhook, through the same code that handles deliveries from outside.
 */
export async function completeFakeSetup(
  deps: AppDeps,
  requestId: string,
  setupId: string,
  paymentMethodId: FakePaymentMethod,
): Promise<{ returnUrl: string }> {
  const setup = isFakeProvider(deps.payments) ? await deps.payments.findSetup(setupId) : undefined;
  if (!setup) throw notFound('Payment setup');
  const { rawBody, headers } = signFakeEvent(
    {
      id: `fake_evt_setup_${setupId}`,
      type: 'setup.succeeded',
      objectId: setupId,
      organizationId: setup.organizationId,
      customerId: setup.customerId,
      setupId,
      paymentMethodId,
    },
    deps.env.PAYMENT_WEBHOOK_SECRET,
    deps.now(),
  );
  await handleWebhook(deps, requestId, rawBody, headers);
  return { returnUrl: setup.returnUrl };
}
