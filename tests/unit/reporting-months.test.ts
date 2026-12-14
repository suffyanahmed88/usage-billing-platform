import { describe, expect, it } from 'vitest';
import { monthlyRecurring, recentMonths } from '@/domain/reporting/months';

describe('recent months', () => {
  it('go back over the turn of a year, newest first, in UTC', () => {
    // Still January in New York, but already February in UTC.
    expect(recentMonths(new Date('2027-01-31T20:00:00-05:00'), 4)).toEqual({
      since: new Date('2026-11-01T00:00:00Z'),
      months: ['2027-02', '2027-01', '2026-12', '2026-11'],
    });
  });

  it('do not skip February at the end of a long month', () => {
    expect(recentMonths(new Date('2027-03-31T23:59:59Z'), 3).months).toEqual([
      '2027-03',
      '2027-02',
      '2027-01',
    ]);
  });
});

describe('monthly recurring revenue', () => {
  it('counts a yearly fee with a twelfth', () => {
    expect(monthlyRecurring({ monthlyMinor: 4900n, yearlyMinor: 120000n })).toBe(14900n);
  });

  it('rounds the total once', () => {
    // Three yearly fees of $1.00 are 25 cents a month. Rounded one by one they would be 24.
    expect(monthlyRecurring({ monthlyMinor: 0n, yearlyMinor: 300n })).toBe(25n);
    expect(monthlyRecurring({ monthlyMinor: 0n, yearlyMinor: 6n })).toBe(1n);
    expect(monthlyRecurring({ monthlyMinor: 0n, yearlyMinor: 5n })).toBe(0n);
  });
});
