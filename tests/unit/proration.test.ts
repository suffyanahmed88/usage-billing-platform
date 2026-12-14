import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { billingPeriod } from '@/domain/billing/periods';
import { prorate, splitByPlan, type PlanChange } from '@/domain/billing/proration';

const at = (iso: string) => new Date(iso);
const change = (iso: string, from: string): PlanChange => ({
  effectiveAt: at(iso),
  fromPlanVersionId: from,
});

/** Splits a period at any number of instants, the way several plan changes would. */
const splitPeriod = fc
  .record({
    anchor: fc.date({
      min: at('2024-01-01T00:00:00Z'),
      max: at('2032-12-31T23:59:59Z'),
      noInvalidDate: true,
    }),
    interval: fc.constantFrom('month' as const, 'year' as const),
    index: fc.integer({ min: 0, max: 30 }),
    cuts: fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { maxLength: 10 }),
  })
  .map(({ anchor, interval, index, cuts }) => {
    const period = billingPeriod(anchor, interval, index);
    const start = period.start.getTime();
    const length = period.end.getTime() - start;
    const instants = [...new Set(cuts.map((cut) => start + Math.floor(cut * length)))]
      .filter((instant) => instant > start)
      .sort((a, b) => a - b);
    const changes = instants.map((instant, i) => ({
      effectiveAt: new Date(instant),
      fromPlanVersionId: `plan-${i}`,
    }));
    return { period, segments: splitByPlan(period, changes, 'current') };
  });

describe('splitting a period by plan', () => {
  const february = billingPeriod(at('2027-02-01T00:00:00Z'), 'month', 0);

  it('is one segment without changes', () => {
    expect(splitByPlan(february, [], 'a')).toEqual([{ ...february, planVersionId: 'a' }]);
  });

  it('uses each plan until the instant of the next change', () => {
    const changes = [change('2027-02-10T08:30:00Z', 'a'), change('2027-02-20T00:00:00Z', 'b')];
    expect(splitByPlan(february, changes, 'c')).toEqual([
      { start: february.start, end: at('2027-02-10T08:30:00Z'), planVersionId: 'a' },
      { start: at('2027-02-10T08:30:00Z'), end: at('2027-02-20T00:00:00Z'), planVersionId: 'b' },
      { start: at('2027-02-20T00:00:00Z'), end: february.end, planVersionId: 'c' },
    ]);
  });

  it.each(['2027-03-01T00:00:00Z', '2027-03-05T00:00:00Z'])(
    'ignores a change at or after the end of the period (%s)',
    (instant) => {
      expect(splitByPlan(february, [change(instant, 'a')], 'b')).toEqual([
        { ...february, planVersionId: 'a' },
      ]);
    },
  );

  it('always covers the whole period without gaps or overlaps', () => {
    fc.assert(
      fc.property(splitPeriod, ({ period, segments }) => {
        expect(segments[0]?.start).toEqual(period.start);
        expect(segments.at(-1)?.end).toEqual(period.end);
        segments.slice(1).forEach((segment, i) => {
          expect(segment.start).toEqual(segments[i]?.end);
        });
        expect(segments.every(({ start, end }) => start < end)).toBe(true);
      }),
    );
  });
});

describe('prorating a fixed fee', () => {
  const shares = (amount: bigint, anchor: string, cuts: string[], interval: 'month' | 'year') => {
    const period = billingPeriod(at(anchor), interval, 0);
    const bounds = [period.start, ...cuts.map(at), period.end];
    return bounds
      .slice(1)
      .map((end, i) => prorate(amount, period, { start: bounds[i] ?? period.start, end }));
  };

  it('gives the odd cent to exactly one part', () => {
    expect(shares(101n, '2027-02-01T00:00:00Z', ['2027-02-15T00:00:00Z'], 'month')).toEqual([
      51n,
      50n,
    ]);
    const thirds = ['2027-04-11T00:00:00Z', '2027-04-21T00:00:00Z'];
    expect(shares(100n, '2027-04-01T00:00:00Z', thirds, 'month')).toEqual([33n, 34n, 33n]);
  });

  it('uses the real length of the period in leap years', () => {
    const noon = (iso: string) => shares(36_600n, iso, [iso.replace('01-01', '03-01')], 'year');
    expect(noon('2028-01-01T00:00:00Z')).toEqual([6000n, 30_600n]); // 60 of 366 days
    expect(noon('2027-01-01T00:00:00Z')).toEqual([5916n, 30_684n]); // 59 of 365 days
  });

  it('splits a period that starts on the 31st and ends on the last day of February', () => {
    const cuts = ['2028-02-15T00:00:00Z'];
    expect(shares(2900n, '2028-01-31T00:00:00Z', cuts, 'month')).toEqual([1500n, 1400n]);
  });

  it('always adds up to the full fee, and no part is off by a whole unit', () => {
    fc.assert(
      fc.property(splitPeriod, fc.bigInt(0n, 2n ** 53n - 1n), ({ period, segments }, amount) => {
        const length = BigInt(period.end.getTime() - period.start.getTime());
        const parts = segments.map((segment) => prorate(amount, period, segment));
        expect(parts.reduce((sum, part) => sum + part, 0n)).toBe(amount);
        segments.forEach((segment, i) => {
          const exact = amount * BigInt(segment.end.getTime() - segment.start.getTime());
          const error = (parts[i] ?? 0n) * length - exact;
          expect(error < length && error > -length).toBe(true);
          expect((parts[i] ?? -1n) >= 0n).toBe(true);
        });
      }),
    );
  });
});
