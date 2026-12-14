import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/v1/usage-events/route';
import { createApiKey } from '@/server/auth/api-keys';
import { getDeps } from '@/server/deps';
import { getCurrentUsage } from '@/server/usage/current-usage';
import { createTestApp } from '../support/app';
import { createBillingFixture, type BillingFixture } from '../support/billing';

const app = createTestApp();
const { deps } = app;
let fixture: BillingFixture;

beforeEach(async () => {
  app.setNow('2027-02-10T12:00:00Z');
  fixture = await createBillingFixture(deps, '2027-02-01T00:00:00Z');
});
afterAll(() => app.close());

const at = (iso: string) => new Date(iso);
const quantityOf = async (f: BillingFixture) => {
  const usage = await getCurrentUsage(deps, f.tenant.call, f.customerId);
  return usage?.segments[0]?.lines.find((line) => line.kind === 'usage')?.quantity;
};

describe('idempotent ingestion', () => {
  it('counts a repeated event once, across requests and within one batch', async () => {
    const event = fixture.event({ quantity: '5' });
    const sameAsDecimal = { ...event, quantity: '5.000000' };
    expect(await fixture.ingest(event, event)).toMatchObject({ accepted: 1, duplicates: 1 });
    expect(await fixture.ingest(sameAsDecimal)).toMatchObject({ accepted: 0, duplicates: 1 });
    expect(await quantityOf(fixture)).toBe('5');
  });

  it('rejects a reused event ID with different content and keeps the original', async () => {
    const event = fixture.event({ quantity: '5' });
    await fixture.ingest(event);
    const changed = { ...event, quantity: '6' };
    expect((await fixture.ingest(changed)).results[0]).toMatchObject({
      status: 'rejected',
      code: 'event_id_conflict',
    });
    expect(await quantityOf(fixture)).toBe('5');
  });

  it('accepts each event exactly once when overlapping batches arrive at the same time', async () => {
    const events = Array.from({ length: 40 }, () => fixture.event());
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        fixture.ingest(...(i % 2 === 0 ? events : events.toReversed())),
      ),
    );
    expect(results.reduce((sum, r) => sum + r.accepted, 0)).toBe(40);
    expect(results.reduce((sum, r) => sum + r.duplicates, 0)).toBe(40 * 7);
    expect(await quantityOf(fixture)).toBe('40');
  });

  it('keeps event IDs of different organisations apart', async () => {
    const other = await createBillingFixture(deps, '2027-02-01T00:00:00Z');
    const eventId = randomUUID();
    expect(await fixture.ingest(fixture.event({ eventId }))).toMatchObject({ accepted: 1 });
    expect(await other.ingest(other.event({ eventId, quantity: '9' }))).toMatchObject({
      accepted: 1,
    });
    expect(await quantityOf(fixture)).toBe('1');
  });
});

describe('event rules', () => {
  it('rejects bad events without losing the good ones', async () => {
    const { results, accepted } = await fixture.ingest(
      fixture.event({ customerId: 'nobody' }),
      fixture.event({ meter: 'nothing' }),
      fixture.event({ occurredAt: at('2026-12-01T00:00:00Z') }),
      fixture.event({ occurredAt: at('2027-02-10T13:00:00Z') }),
      fixture.event(),
    );
    expect(accepted).toBe(1);
    expect(results.map((r) => ('code' in r ? r.code : r.status))).toEqual([
      'unknown_customer',
      'unknown_meter',
      'event_too_old',
      'event_in_future',
      'accepted',
    ]);
  });

  it('cannot see or add usage of another organisation', async () => {
    const other = await createBillingFixture(deps, '2027-02-01T00:00:00Z');
    await other.ingest(other.event());
    expect(await getCurrentUsage(deps, fixture.tenant.call, other.customerId)).toBeNull();
    await expect(
      fixture.ingest({ ...other.event(), customerId: other.customerId }),
    ).resolves.toMatchObject({ rejected: 1 });
  });

  it('sums fractional quantities exactly', async () => {
    const tenths = Array.from({ length: 10 }, () => fixture.event({ quantity: '0.1' }));
    await fixture.ingest(...tenths);
    expect(await quantityOf(fixture)).toBe('1');
  });
});

describe('POST /api/v1/usage-events', () => {
  // The route uses real time, so its fixture does too.
  const routeDeps = getDeps();
  let live: BillingFixture;
  let key: string;

  beforeAll(async () => {
    live = await createBillingFixture(routeDeps, new Date(Date.now() - 3_600_000).toISOString());
    key = (await createApiKey(routeDeps, live.tenant.call, { name: 'test' })).key;
  });
  afterAll(async () => {
    await routeDeps.db.destroy();
    await routeDeps.redis.quit();
  });

  const send = (body: unknown, token = key) =>
    POST(
      new Request('http://localhost:3200/api/v1/usage-events', {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({}) },
    );
  const wireEvent = (quantity: unknown) => ({
    event_id: randomUUID(),
    customer_id: live.customerExternalId,
    meter: 'api_calls',
    quantity,
    occurred_at: new Date().toISOString(),
  });

  it('accepts integers and decimal strings', async () => {
    const response = await send({ events: [wireEvent(3), wireEvent('0.25')] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ accepted: 2, rejected: 0 });
  });

  it.each([[0.1], [-1], ['-1'], ['1e3'], [null]])('refuses quantity %j', async (quantity) => {
    const response = await send({ events: [wireEvent(quantity)] });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ issues: [{ path: 'events.0.quantity' }] });
  });

  it('keeps accepting usage while Redis is unavailable', async () => {
    const outage = vi.spyOn(routeDeps.redis, 'eval').mockRejectedValue(new Error('redis is down'));
    const response = await send({ events: [wireEvent(1)] });
    outage.mockRestore();
    expect(response.status).toBe(200);
  });

  it('limits the batch size and the request rate, and needs a valid key', async () => {
    const oversized = Array.from({ length: 501 }, () => wireEvent(1));
    expect((await send({ events: oversized })).status).toBe(422);
    expect((await send({ events: [wireEvent(1)] }, 'ubp_wrong')).status).toBe(401);

    const busy = await createApiKey(routeDeps, live.tenant.call, { name: 'busy' });
    const counter = `ratelimit:ingest:${busy.id}`;
    await routeDeps.redis.set(counter, routeDeps.env.INGEST_RATE_LIMIT, 'EX', 60);
    expect((await send({ events: [wireEvent(1)] }, busy.key)).status).toBe(429);
  });
});
