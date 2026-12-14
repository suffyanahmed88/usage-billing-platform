import type { AppDeps } from '../context';
import { createFakeProvider } from './fake-provider';
import type { PaymentProvider } from './provider';
import { createStripeProvider } from './stripe-provider';

export function createPaymentProvider({
  env,
  redis,
  now,
}: Pick<AppDeps, 'env' | 'redis' | 'now'>): PaymentProvider {
  if (env.PAYMENT_PROVIDER === 'stripe') {
    if (!env.STRIPE_SECRET_KEY) throw new Error('STRIPE_SECRET_KEY is missing');
    return createStripeProvider({
      secretKey: env.STRIPE_SECRET_KEY,
      webhookSecret: env.PAYMENT_WEBHOOK_SECRET,
    });
  }
  return createFakeProvider({
    redis,
    now,
    webhookSecret: env.PAYMENT_WEBHOOK_SECRET,
    appOrigin: env.APP_ORIGIN,
  });
}
