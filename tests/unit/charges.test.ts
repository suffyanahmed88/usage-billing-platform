import { describe, expect, it } from 'vitest';
import { computeChargeLines, sumCharges, type PlanPrice } from '@/domain/billing/charges';
import { billingPeriod } from '@/domain/billing/periods';
import { classifyEventTime } from '@/domain/billing/usage-timing';

const at = (iso: string) => new Date(iso);

describe('charge lines', () => {
  const january = billingPeriod(at('2027-01-01T00:00:00Z'), 'month', 0);
  const prices: PlanPrice[] = [
    { id: 'flat', name: 'Base fee', meterId: null, pricing: { model: 'flat', amount: '4900' } },
    {
      id: 'api',
      name: 'API calls',
      meterId: 'api',
      pricing: { model: 'per_unit', unitAmount: '0.04' },
    },
  ];

  it('bills the flat fee and the metered usage, and records late usage', () => {
    const lines = computeChargeLines(january, january, prices, [
      { meterId: 'api', quantity: '1000.000000', lateQuantity: '10.000000' },
      { meterId: 'not-on-this-plan', quantity: '5', lateQuantity: '0' },
    ]);
    expect(lines).toMatchObject([
      { kind: 'flat', amountMinor: 4900n, quantity: null, serviceEnd: january.end },
      { kind: 'usage', amountMinor: 40n, quantity: '1000', details: { lateQuantity: '10' } },
    ]);
    expect(sumCharges(lines)).toBe(4940n);
  });

  it('shows zero usage as an explicit line', () => {
    expect(computeChargeLines(january, january, prices, [])[1]).toMatchObject({
      quantity: '0',
      amountMinor: 0n,
      details: {},
    });
  });
});

describe('event timing', () => {
  const limits = { maxEventAgeMs: 35 * 86_400_000, maxFutureSkewMs: 300_000 };
  const now = at('2027-02-10T00:00:00Z');
  const classify = (occurredAt: string, closedThrough: string | null = '2027-02-01T00:00:00Z') =>
    classifyEventTime(
      at(occurredAt),
      now,
      closedThrough === null ? null : at(closedThrough),
      limits,
    );

  it('keeps on-time events in their own period, including the exact boundary', () => {
    expect(classify('2027-02-01T00:00:00Z')).toMatchObject({ accepted: true, late: false });
    expect(classify('2027-01-20T00:00:00Z', null)).toEqual({
      accepted: true,
      late: false,
      attributedAt: at('2027-01-20T00:00:00Z'),
    });
  });

  it('moves events from a closed period to the start of the open one', () => {
    expect(classify('2027-01-31T23:59:59.999Z')).toEqual({
      accepted: true,
      late: true,
      attributedAt: at('2027-02-01T00:00:00Z'),
    });
  });

  it('rejects events beyond the age and skew limits, but not at the limits', () => {
    expect(classify('2027-01-06T00:00:00Z')).toMatchObject({ accepted: true });
    expect(classify('2027-01-05T23:59:59.999Z')).toMatchObject({ code: 'event_too_old' });
    expect(classify('2027-02-10T00:05:00Z')).toMatchObject({ accepted: true });
    expect(classify('2027-02-10T00:05:00.001Z')).toMatchObject({ code: 'event_in_future' });
  });
});
