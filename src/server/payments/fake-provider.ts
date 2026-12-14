import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { invalid } from '@/domain/errors';
import { ProviderUnavailableError, type ChargeState, type PaymentProvider } from './provider';

/** What each test method does is fixed, so every run of a scenario gives the same result. */
export const FAKE_PAYMENT_METHODS = {
  pm_fake_success: 'Payments succeed',
  pm_fake_declined: 'Payments are declined',
  pm_fake_slow: 'Payments succeed after 30 seconds',
  pm_fake_timeout: 'Payments succeed, but the answer gets lost',
} as const;
export type FakePaymentMethod = keyof typeof FAKE_PAYMENT_METHODS;

const SLOW_SETTLEMENT_MS = 30_000;
const RETENTION_SECONDS = 90 * 24 * 3600;
const SETUP_LIFETIME_SECONDS = 24 * 3600;
const SIGNATURE_TOLERANCE_SECONDS = 300;
export const FAKE_SIGNATURE_HEADER = 'fake-signature';

const setupSchema = z.object({
  organizationId: z.uuid(),
  customerId: z.uuid(),
  setupId: z.uuid(),
  returnUrl: z.url(),
});
type Setup = z.infer<typeof setupSchema>;

const eventSchema = z.object({
  id: z.string().min(1).max(255),
  type: z.string().max(100),
  objectId: z.string().max(255),
  organizationId: z.uuid(),
  customerId: z.uuid().optional(),
  setupId: z.uuid().optional(),
  paymentMethodId: z.string().max(255).optional(),
  attemptId: z.uuid().optional(),
  amountMinor: z.string().regex(/^\d+$/).optional(),
  currency: z.string().length(3).optional(),
  failureCode: z.string().max(100).optional(),
});
export type FakeEvent = z.infer<typeof eventSchema>;

export interface FakePaymentProvider extends PaymentProvider {
  readonly name: 'fake';
  findSetup(setupId: string): Promise<Setup | undefined>;
}

export function isFakeProvider(provider: PaymentProvider): provider is FakePaymentProvider {
  return provider.name === 'fake';
}

/**
 * A stand-in for a payment provider, so the project runs without an account anywhere. It keeps its
 * state in Redis, apart from the billing database, as a real provider would. No money is involved.
 */
export function createFakeProvider(options: {
  redis: Redis;
  webhookSecret: string;
  appOrigin: string;
  now: () => Date;
}): FakePaymentProvider {
  const { redis, webhookSecret, appOrigin, now } = options;
  const chargeKey = (id: string) => `fake-provider:charge:${id}`;
  const setupKey = (id: string) => `fake-provider:setup:${id}`;

  async function getCharge(id: string): Promise<ChargeState> {
    const charge = await redis.hgetall(chargeKey(id));
    if (!charge.amount || !charge.currency) throw new Error(`unknown fake charge ${id}`);
    if (!charge.confirmedAt) return { status: 'unconfirmed' };
    if (charge.method === 'pm_fake_declined') return { status: 'failed', code: 'card_declined' };
    if (
      charge.method === 'pm_fake_slow' &&
      now().getTime() - Number(charge.confirmedAt) < SLOW_SETTLEMENT_MS
    ) {
      return { status: 'processing' };
    }
    return {
      status: 'succeeded',
      amountMinor: BigInt(charge.amount),
      currency: charge.currency,
    };
  }

  return {
    name: 'fake',
    getCharge,
    createCustomer: ({ customerId }) => Promise.resolve(`fake_cus_${customerId}`),

    createSetupPage: async ({ organizationId, customerId, setupId, returnUrl }) => {
      const setup: Setup = { organizationId, customerId, setupId, returnUrl };
      await redis.set(setupKey(setupId), JSON.stringify(setup), 'EX', SETUP_LIFETIME_SECONDS);
      return `${appOrigin}/fake-checkout/${setupId}`;
    },
    findSetup: async (setupId) => {
      const stored = await redis.get(setupKey(setupId));
      return stored === null ? undefined : setupSchema.parse(JSON.parse(stored));
    },

    createCharge: async (request) => {
      // Derived from the idempotency key, so a repeated request finds the same charge.
      const digest = createHash('sha256').update(request.idempotencyKey).digest('hex');
      const id = `fake_pay_${digest.slice(0, 24)}`;
      await redis.hset(chargeKey(id), {
        amount: request.amountMinor.toString(),
        currency: request.currency,
        method: request.paymentMethodId,
      });
      await redis.expire(chargeKey(id), RETENTION_SECONDS);
      return id;
    },

    confirmCharge: async (id, { paymentMethodId }) => {
      await redis.hsetnx(chargeKey(id), 'confirmedAt', now().getTime().toString());
      if (paymentMethodId === 'pm_fake_timeout') {
        throw new ProviderUnavailableError('the fake provider dropped its answer');
      }
      return getCharge(id);
    },

    readWebhook: (rawBody, headers, receivedAt) => {
      verifySignature(rawBody, headers.get(FAKE_SIGNATURE_HEADER) ?? '', webhookSecret, receivedAt);
      const event = eventSchema.parse(JSON.parse(rawBody));
      const base = { id: event.id, type: event.type, objectId: event.objectId };
      const { organizationId, attemptId, customerId, setupId, paymentMethodId } = event;
      if (event.type === 'setup.succeeded' && customerId && setupId && paymentMethodId) {
        const change = { kind: 'payment_method_saved' as const };
        return {
          ...base,
          change: { ...change, organizationId, customerId, setupId, paymentMethodId },
        };
      }
      const state = chargeStateOf(event);
      return {
        ...base,
        change:
          state && attemptId
            ? { kind: 'charge', organizationId, attemptId, state }
            : { kind: 'ignored' },
      };
    },
  };
}

function chargeStateOf(event: FakeEvent): ChargeState | undefined {
  switch (event.type) {
    case 'payment.succeeded':
      return {
        status: 'succeeded',
        amountMinor: BigInt(event.amountMinor ?? '0'),
        currency: event.currency ?? '',
      };
    case 'payment.failed':
      return { status: 'failed', code: event.failureCode ?? 'card_declined' };
    case 'payment.processing':
      return { status: 'processing' };
    default:
      return undefined;
  }
}

const sign = (payload: string, secret: string) =>
  createHmac('sha256', secret).update(payload).digest();

/** Builds a signed delivery, as the fake provider would send it. */
export function signFakeEvent(
  event: FakeEvent,
  secret: string,
  at: Date,
): { rawBody: string; headers: Headers } {
  const rawBody = JSON.stringify(event);
  const timestamp = Math.floor(at.getTime() / 1000);
  const signature = sign(`${timestamp}.${rawBody}`, secret).toString('hex');
  return {
    rawBody,
    headers: new Headers({ [FAKE_SIGNATURE_HEADER]: `t=${timestamp},v1=${signature}` }),
  };
}

function verifySignature(rawBody: string, header: string, secret: string, now: Date): void {
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header);
  const [, timestamp = '', signature = ''] = match ?? [];
  const genuine =
    match !== null &&
    timingSafeEqual(Buffer.from(signature, 'hex'), sign(`${timestamp}.${rawBody}`, secret)) &&
    Math.abs(now.getTime() / 1000 - Number(timestamp)) <= SIGNATURE_TOLERANCE_SECONDS;
  if (!genuine) throw invalid('invalid_signature', 'The webhook signature is not valid.');
}
