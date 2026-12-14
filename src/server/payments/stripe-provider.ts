import Stripe from 'stripe';
import { z } from 'zod';
import { invalid } from '@/domain/errors';
import {
  ProviderRejectedError,
  ProviderUnavailableError,
  type ChargeState,
  type PaymentProvider,
  type ProviderEventChange,
} from './provider';

const SIGNATURE_TOLERANCE_SECONDS = 300;

const attemptMetadata = z.object({ organization_id: z.uuid(), attempt_id: z.uuid() });
const setupMetadata = z.object({
  organization_id: z.uuid(),
  customer_id: z.uuid(),
  setup_id: z.uuid(),
});

/**
 * Stripe in test mode. The configuration rejects live keys, and events from live mode are refused here
 * as well. Card details are entered only on Stripe's own checkout page and never reach this server.
 *
 * One PaymentIntent is created per attempt. A PaymentIntent can succeed only once, and its client secret
 * is never handed out, so nothing but this server can confirm it.
 */
export function createStripeProvider(options: {
  secretKey: string;
  webhookSecret: string;
  /** Points the client at a local server in tests. */
  connection?: Pick<Stripe.StripeConfig, 'host' | 'port' | 'protocol' | 'timeout'>;
}): PaymentProvider {
  const stripe = new Stripe(options.secretKey, {
    timeout: 10_000,
    // The SDK backs off with jitter and repeats the same idempotency key.
    maxNetworkRetries: 2,
    telemetry: false,
    ...options.connection,
  });

  async function getCharge(id: string): Promise<ChargeState> {
    return toChargeState(await stripe.paymentIntents.retrieve(id).catch(throwUnavailable));
  }

  return {
    name: 'stripe',
    getCharge,

    createCustomer: async ({ organizationId, customerId, name }) => {
      const customer = await stripe.customers
        .create(
          { name, metadata: { organization_id: organizationId, customer_id: customerId } },
          { idempotencyKey: `customer-${customerId}` },
        )
        .catch(throwByMeaning);
      return customer.id;
    },

    createSetupPage: async ({ providerCustomerId, setupId, returnUrl, ...ids }) => {
      const session = await stripe.checkout.sessions
        .create(
          {
            mode: 'setup',
            customer: providerCustomerId,
            allowed_payment_method_types: ['card'],
            success_url: returnUrl,
            cancel_url: returnUrl,
            setup_intent_data: {
              metadata: {
                organization_id: ids.organizationId,
                customer_id: ids.customerId,
                setup_id: setupId,
              },
            },
          },
          { idempotencyKey: `setup-${setupId}` },
        )
        .catch(throwByMeaning);
      if (!session.url) throw new Error('Stripe returned a checkout session without a URL');
      return session.url;
    },

    createCharge: async (request) => {
      const intent = await stripe.paymentIntents
        .create(
          {
            // Safe: the database limits amounts to the range that numbers represent exactly.
            amount: Number(request.amountMinor),
            currency: request.currency.toLowerCase(),
            customer: request.providerCustomerId,
            payment_method: request.paymentMethodId,
            allowed_payment_method_types: ['card'],
            metadata: {
              organization_id: request.organizationId,
              attempt_id: request.attemptId,
            },
          },
          { idempotencyKey: `${request.idempotencyKey}-create` },
        )
        .catch(throwByMeaning);
      return intent.id;
    },

    confirmCharge: async (id, request) => {
      try {
        return toChargeState(
          await stripe.paymentIntents.confirm(
            id,
            { payment_method: request.paymentMethodId, off_session: true },
            { idempotencyKey: `${request.idempotencyKey}-confirm` },
          ),
        );
      } catch (error) {
        if (error instanceof Stripe.errors.StripeCardError) {
          return { status: 'failed', code: error.decline_code ?? error.code ?? 'card_declined' };
        }
        if (!isRefusal(error)) return throwUnavailable(error);
        // Stripe refused this request, but an earlier one may have gone through. Only the charge
        // itself knows. If it is still open, cancelling it guarantees that it can never take money.
        const state = await getCharge(id);
        if (state.status !== 'unconfirmed') return state;
        await stripe.paymentIntents.cancel(id).catch(throwUnavailable);
        return { status: 'failed', code: error.code ?? 'rejected' };
      }
    },

    readWebhook: (rawBody, headers, now) => {
      let event: Stripe.Event;
      try {
        event = stripe.webhooks.constructEvent(
          rawBody,
          headers.get('stripe-signature') ?? '',
          options.webhookSecret,
          SIGNATURE_TOLERANCE_SECONDS,
          undefined,
          now.getTime(),
        );
      } catch {
        throw invalid('invalid_signature', 'The webhook signature is not valid.');
      }
      if (event.livemode) throw invalid('live_mode', 'Events from live mode are not accepted.');
      const { object } = event.data;
      return {
        id: event.id,
        type: event.type,
        objectId: 'id' in object && typeof object.id === 'string' ? object.id : '',
        change: toChange(event),
      };
    },
  };
}

function toChange(event: Stripe.Event): ProviderEventChange {
  switch (event.type) {
    case 'payment_intent.succeeded':
    case 'payment_intent.payment_failed':
    case 'payment_intent.processing':
    case 'payment_intent.canceled': {
      const metadata = attemptMetadata.safeParse(event.data.object.metadata);
      // The same Stripe account may be used for payments that are not ours.
      if (!metadata.success) return { kind: 'ignored' };
      return {
        kind: 'charge',
        organizationId: metadata.data.organization_id,
        attemptId: metadata.data.attempt_id,
        state: toChargeState(event.data.object),
      };
    }
    case 'setup_intent.succeeded': {
      const metadata = setupMetadata.safeParse(event.data.object.metadata);
      const method = event.data.object.payment_method;
      if (!metadata.success || !method) return { kind: 'ignored' };
      return {
        kind: 'payment_method_saved',
        organizationId: metadata.data.organization_id,
        customerId: metadata.data.customer_id,
        setupId: metadata.data.setup_id,
        paymentMethodId: typeof method === 'string' ? method : method.id,
      };
    }
    default:
      return { kind: 'ignored' };
  }
}

function toChargeState(intent: Stripe.PaymentIntent): ChargeState {
  switch (intent.status) {
    case 'requires_confirmation':
      return { status: 'unconfirmed' };
    case 'succeeded':
      return {
        status: 'succeeded',
        amountMinor: BigInt(intent.amount_received),
        currency: intent.currency.toUpperCase(),
      };
    case 'requires_payment_method': {
      // We always create the intent with a payment method, so this state means that it failed.
      const error = intent.last_payment_error;
      return { status: 'failed', code: error?.decline_code ?? error?.code ?? 'payment_failed' };
    }
    case 'requires_action':
      return { status: 'failed', code: 'authentication_required' };
    case 'canceled':
      return { status: 'failed', code: 'canceled' };
    default:
      return { status: 'processing' };
  }
}

/** A 4xx answer about this request. Conflicts (409) and rate limits (429) are worth repeating. */
function isRefusal(error: unknown): error is Stripe.errors.StripeInvalidRequestError {
  return error instanceof Stripe.errors.StripeInvalidRequestError && error.statusCode !== 409;
}

function throwUnavailable(cause: unknown): never {
  throw new ProviderUnavailableError('no usable answer from Stripe', { cause });
}

function throwByMeaning(cause: unknown): never {
  if (isRefusal(cause)) throw new ProviderRejectedError(cause.code ?? 'rejected', { cause });
  throwUnavailable(cause);
}
