import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Stripe from 'stripe';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ProviderRejectedError, ProviderUnavailableError } from '@/server/payments/provider';
import { createStripeProvider } from '@/server/payments/stripe-provider';

/**
 * A local server with the request and response shapes of Stripe's published API reference. It checks
 * our side of the contract. It does not prove that the real API behaves the same way.
 */
interface RecordedRequest {
  method: string;
  path: string;
  body: URLSearchParams;
  idempotencyKey: string | undefined;
  authorization: string | undefined;
}
type Reply = { status?: number; body: unknown } | 'hang' | 'disconnect';

let server: Server;
let requests: RecordedRequest[] = [];
let replies: Reply[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({
        method: request.method ?? '',
        path: request.url ?? '',
        body: new URLSearchParams(Buffer.concat(chunks).toString()),
        idempotencyKey: request.headers['idempotency-key'] as string | undefined,
        authorization: request.headers.authorization,
      });
      const reply = replies.length > 1 ? replies.shift() : replies[0];
      if (reply === undefined || reply === 'hang') return;
      if (reply === 'disconnect') {
        request.socket.destroy();
        return;
      }
      response.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});
beforeEach(() => {
  requests = [];
  replies = [];
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const WEBHOOK_SECRET = 'whsec_unit_test_secret';
const connect = (timeout = 2_000) =>
  createStripeProvider({
    secretKey: 'sk_test_unit',
    webhookSecret: WEBHOOK_SECRET,
    connection: {
      host: '127.0.0.1',
      port: (server.address() as AddressInfo).port,
      protocol: 'http',
      timeout,
    },
  });

const ids = {
  organizationId: '01900000-0000-7000-8000-000000000001',
  customerId: '01900000-0000-7000-8000-000000000002',
  setupId: '01900000-0000-7000-8000-000000000003',
  attemptId: '01900000-0000-7000-8000-000000000004',
};
const intent = (status: string, extra: Record<string, unknown> = {}) => ({
  id: 'pi_1',
  object: 'payment_intent',
  amount: 5000,
  amount_received: status === 'succeeded' ? 5000 : 0,
  currency: 'usd',
  livemode: false,
  last_payment_error: null,
  metadata: { organization_id: ids.organizationId, attempt_id: ids.attemptId },
  status,
  ...extra,
});
const charge = {
  ...ids,
  amountMinor: 5000n,
  currency: 'USD' as const,
  providerCustomerId: 'cus_1',
  paymentMethodId: 'pm_1',
  idempotencyKey: 'key-1',
};

describe('requests', () => {
  it('creates a charge without confirming it', async () => {
    replies = [{ body: intent('requires_confirmation') }];
    expect(await connect().createCharge(charge)).toBe('pi_1');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'POST',
      path: '/v1/payment_intents',
      idempotencyKey: 'key-1-create',
      authorization: 'Bearer sk_test_unit',
    });
    expect(Object.fromEntries(requests[0]?.body ?? [])).toEqual({
      amount: '5000',
      currency: 'usd',
      customer: 'cus_1',
      payment_method: 'pm_1',
      'allowed_payment_method_types[0]': 'card',
      'metadata[organization_id]': ids.organizationId,
      'metadata[attempt_id]': ids.attemptId,
    });
  });

  it('confirms off session with its own idempotency key', async () => {
    replies = [{ body: intent('succeeded') }];
    expect(await connect().confirmCharge('pi_1', charge)).toEqual({
      status: 'succeeded',
      amountMinor: 5000n,
      currency: 'USD',
    });
    expect(requests[0]).toMatchObject({
      path: '/v1/payment_intents/pi_1/confirm',
      idempotencyKey: 'key-1-confirm',
    });
    expect(Object.fromEntries(requests[0]?.body ?? [])).toEqual({
      payment_method: 'pm_1',
      off_session: 'true',
    });
  });

  it('opens a hosted checkout page in setup mode', async () => {
    replies = [{ body: { id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1' } }];
    const url = await connect().createSetupPage({
      ...ids,
      providerCustomerId: 'cus_1',
      returnUrl: 'http://localhost:3200/customers',
    });
    expect(url).toBe('https://checkout.stripe.com/c/pay/cs_1');
    expect(Object.fromEntries(requests[0]?.body ?? [])).toMatchObject({
      mode: 'setup',
      customer: 'cus_1',
      'allowed_payment_method_types[0]': 'card',
      'setup_intent_data[metadata][setup_id]': ids.setupId,
    });
  });
});

describe('outcomes', () => {
  it.each([
    ['requires_confirmation', {}, { status: 'unconfirmed' }],
    ['processing', {}, { status: 'processing' }],
    ['requires_action', {}, { status: 'failed', code: 'authentication_required' }],
    ['canceled', {}, { status: 'failed', code: 'canceled' }],
    [
      'requires_payment_method',
      { last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds' } },
      { status: 'failed', code: 'insufficient_funds' },
    ],
  ])('reads %s', async (status, extra, expected) => {
    replies = [{ body: intent(status, extra) }];
    expect(await connect().getCharge('pi_1')).toEqual(expected);
  });

  it('treats a 402 card error as a decline', async () => {
    const error = { type: 'card_error', code: 'card_declined', decline_code: 'lost_card' };
    replies = [{ status: 402, body: { error } }];
    expect(await connect().confirmCharge('pi_1', charge)).toEqual({
      status: 'failed',
      code: 'lost_card',
    });
  });

  it.each<[string, Reply, number]>([
    ['a timeout', 'hang', 50],
    ['a dropped connection', 'disconnect', 2_000],
    ['a server error', { status: 500, body: { error: { type: 'api_error' } } }, 2_000],
    ['a conflict', { status: 409, body: { error: { type: 'invalid_request_error' } } }, 2_000],
  ])(
    'reports %s as an unknown outcome, retrying only with the same key',
    async (_, reply, timeout) => {
      replies = [reply];
      await expect(connect(timeout).confirmCharge('pi_1', charge)).rejects.toThrow(
        ProviderUnavailableError,
      );
      expect(requests).toHaveLength(3);
      expect(new Set(requests.map((request) => request.idempotencyKey))).toEqual(
        new Set(['key-1-confirm']),
      );
    },
  );

  const refusal: Reply = {
    status: 400,
    body: { error: { type: 'invalid_request_error', code: 'resource_missing' } },
  };

  it('reports a refused creation as rejected, because no money can have moved', async () => {
    replies = [refusal];
    await expect(connect().createCharge(charge)).rejects.toThrow(ProviderRejectedError);
  });

  it('checks the charge when a confirmation is refused, in case an earlier one went through', async () => {
    replies = [refusal, { body: intent('succeeded') }];
    expect(await connect().confirmCharge('pi_1', charge)).toMatchObject({ status: 'succeeded' });
  });

  it('cancels an open charge before calling it failed', async () => {
    replies = [refusal, { body: intent('requires_confirmation') }, { body: intent('canceled') }];
    expect(await connect().confirmCharge('pi_1', charge)).toEqual({
      status: 'failed',
      code: 'resource_missing',
    });
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /v1/payment_intents/pi_1/confirm',
      'GET /v1/payment_intents/pi_1',
      'POST /v1/payment_intents/pi_1/cancel',
    ]);
  });
});

describe('webhooks', () => {
  const now = new Date('2027-01-01T00:00:00Z');
  const deliver = (
    event: Record<string, unknown>,
    options: { secret?: string; at?: Date } = {},
  ) => {
    const payload = JSON.stringify({ id: 'evt_1', object: 'event', livemode: false, ...event });
    const signature = Stripe.webhooks.generateTestHeaderString({
      payload,
      secret: options.secret ?? WEBHOOK_SECRET,
      timestamp: Math.floor((options.at ?? now).getTime() / 1000),
    });
    return { payload, headers: new Headers({ 'stripe-signature': signature }) };
  };
  const succeeded = { type: 'payment_intent.succeeded', data: { object: intent('succeeded') } };
  const read = ({ payload, headers }: ReturnType<typeof deliver>) =>
    connect().readWebhook(payload, headers, now);
  const code = (value: string) => expect.objectContaining({ code: value }) as Error;

  it('translates payment and setup events', () => {
    expect(read(deliver(succeeded))).toEqual({
      id: 'evt_1',
      type: 'payment_intent.succeeded',
      objectId: 'pi_1',
      change: {
        kind: 'charge',
        organizationId: ids.organizationId,
        attemptId: ids.attemptId,
        state: { status: 'succeeded', amountMinor: 5000n, currency: 'USD' },
      },
    });
    const metadata = {
      organization_id: ids.organizationId,
      customer_id: ids.customerId,
      setup_id: ids.setupId,
    };
    const setup = { id: 'seti_1', object: 'setup_intent', payment_method: 'pm_9', metadata };
    expect(
      read(deliver({ type: 'setup_intent.succeeded', data: { object: setup } })).change,
    ).toEqual({
      kind: 'payment_method_saved',
      organizationId: ids.organizationId,
      customerId: ids.customerId,
      setupId: ids.setupId,
      paymentMethodId: 'pm_9',
    });
  });

  it('ignores payments that this system did not create', () => {
    const foreign = { ...succeeded, data: { object: intent('succeeded', { metadata: {} }) } };
    expect(read(deliver(foreign)).change).toEqual({ kind: 'ignored' });
  });

  it('refuses a changed body, a wrong secret, an old timestamp and live mode', () => {
    const genuine = deliver(succeeded);
    const tampered = { ...genuine, payload: genuine.payload.replace('5000', '1') };
    expect(() => read(tampered)).toThrow(code('invalid_signature'));
    expect(() => read(deliver(succeeded, { secret: 'whsec_other' }))).toThrow(
      code('invalid_signature'),
    );
    const old = new Date(now.getTime() - 301_000);
    expect(() => read(deliver(succeeded, { at: old }))).toThrow(code('invalid_signature'));
    expect(() => read(deliver({ ...succeeded, livemode: true }))).toThrow(code('live_mode'));
  });
});
