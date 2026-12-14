import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { billingPeriod, periodBoundary } from '@/domain/billing/periods';

const boundary = (anchor: string, interval: 'month' | 'year', index: number) =>
  periodBoundary(new Date(anchor), interval, index).toISOString();

describe('month ends and leap years', () => {
  it.each([
    ['2027-01-31T00:00:00Z', 1, '2027-02-28T00:00:00.000Z'],
    ['2028-01-31T00:00:00Z', 1, '2028-02-29T00:00:00.000Z'],
    ['2027-01-31T00:00:00Z', 2, '2027-03-31T00:00:00.000Z'],
    ['2027-01-31T00:00:00Z', 3, '2027-04-30T00:00:00.000Z'],
    ['2027-01-30T00:00:00Z', 1, '2027-02-28T00:00:00.000Z'],
    ['2027-12-31T09:30:00Z', 2, '2028-02-29T09:30:00.000Z'],
    ['2027-11-15T23:59:59.999Z', 2, '2028-01-15T23:59:59.999Z'],
  ])('monthly: %s + %i', (anchor, index, expected) => {
    expect(boundary(anchor, 'month', index)).toBe(expected);
  });

  it('yearly from 29 February returns to the 29th in the next leap year', () => {
    const years = [1, 2, 3, 4].map((i) => boundary('2024-02-29T00:00:00Z', 'year', i).slice(0, 10));
    expect(years).toEqual(['2025-02-28', '2026-02-28', '2027-02-28', '2028-02-29']);
  });
});

describe('period properties', () => {
  const anchor = fc.date({
    min: new Date('2000-01-01T00:00:00Z'),
    max: new Date('2060-12-31T23:59:59Z'),
    noInvalidDate: true,
  });
  const interval = fc.constantFrom('month' as const, 'year' as const);
  const index = fc.integer({ min: 0, max: 240 });

  it('periods are non-empty and tile time without gaps or overlaps', () => {
    fc.assert(
      fc.property(anchor, interval, index, (start, unit, i) => {
        const current = billingPeriod(start, unit, i);
        expect(current.start.getTime()).toBeLessThan(current.end.getTime());
        expect(billingPeriod(start, unit, i + 1).start).toEqual(current.end);
      }),
    );
  });

  it('a boundary keeps the anchor day, or uses the last day of a shorter month', () => {
    fc.assert(
      fc.property(anchor, index, (start, i) => {
        const at = periodBoundary(start, 'month', i);
        const nextDay = new Date(at.getTime() + 24 * 60 * 60 * 1000);
        const isLastDayOfMonth = nextDay.getUTCMonth() !== at.getUTCMonth();
        expect(at.getUTCDate() === start.getUTCDate() || isLastDayOfMonth).toBe(true);
        expect(at.getUTCDate()).toBeLessThanOrEqual(start.getUTCDate());
      }),
    );
  });
});
