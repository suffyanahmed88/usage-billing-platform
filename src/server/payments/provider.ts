import type { Currency } from '@/domain/money/money';

export type ProviderName = 'fake' | 'stripe';

export type ChargeState =
  /** The charge exists but nobody asked for the money yet. */
  | { status: 'unconfirmed' }
  | { status: 'processing' }
  | { status: 'succeeded'; amountMinor: bigint; currency: string }
  | { status: 'failed'; code: string };

export interface ChargeRequest {
  organizationId: string;
  attemptId: string;
  amountMinor: bigint;
  currency: Currency;
  providerCustomerId: string;
  paymentMethodId: string;
  idempotencyKey: string;
}

export type ProviderEventChange =
  | { kind: 'ignored' }
  | { kind: 'charge'; organizationId: string; attemptId: string; state: ChargeState }
  | {
      kind: 'payment_method_saved';
      organizationId: string;
      customerId: string;
      setupId: string;
      paymentMethodId: string;
    };

export interface ProviderEvent {
  id: string;
  type: string;
  /** The provider's ID of the object the event is about. */
  objectId: string;
  change: ProviderEventChange;
}

/**
 * What billing needs from a payment provider.
 *
 * Charging is split into two calls on purpose. `createCharge` moves no money, so its ID can be stored
 * before anything irreversible happens. `confirmCharge` takes the money, at most once per charge. If the
 * answer to either call is lost, `getCharge` tells what really happened.
 */
export interface PaymentProvider {
  readonly name: ProviderName;
  createCustomer(input: {
    organizationId: string;
    customerId: string;
    name: string;
  }): Promise<string>;
  /** Returns the URL of a page hosted by the provider where the customer enters payment details. */
  createSetupPage(input: {
    organizationId: string;
    customerId: string;
    setupId: string;
    providerCustomerId: string;
    returnUrl: string;
  }): Promise<string>;
  createCharge(request: ChargeRequest): Promise<string>;
  confirmCharge(
    providerPaymentId: string,
    request: Pick<ChargeRequest, 'paymentMethodId' | 'idempotencyKey'>,
  ): Promise<ChargeState>;
  getCharge(providerPaymentId: string): Promise<ChargeState>;
  /** Verifies the signature over the raw body, then translates the event. Throws when not genuine. */
  readWebhook(rawBody: string, headers: Headers, now: Date): ProviderEvent;
}

/** No usable answer: a timeout, a network or server error. Money may or may not have moved. */
export class ProviderUnavailableError extends Error {
  override readonly name = 'ProviderUnavailableError';
}

/** A definite refusal: no money moved and repeating the same request will not help. */
export class ProviderRejectedError extends Error {
  override readonly name = 'ProviderRejectedError';
  constructor(
    readonly code: string,
    options?: ErrorOptions,
  ) {
    super(`payment provider rejected the request: ${code}`, options);
  }
}
