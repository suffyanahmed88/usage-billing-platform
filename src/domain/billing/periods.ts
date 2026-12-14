/**
 * Billing periods.
 *
 * - All arithmetic is in UTC, so daylight-saving changes never affect a period.
 * - Periods are half-open: [start, end). An event exactly at `end` belongs to the next period.
 * - Every boundary is computed from the original anchor, never from the previous boundary. An anchor
 *   on the 31st gives 31 Jan -> 28/29 Feb -> 31 Mar, without drifting to the 28th for good.
 */
export const BILLING_INTERVALS = ['month', 'year'] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

export interface Period {
  start: Date;
  end: Date;
}

const MONTHS: Record<BillingInterval, number> = { month: 1, year: 12 };

export function periodBoundary(anchor: Date, interval: BillingInterval, index: number): Date {
  const monthIndex = anchor.getUTCMonth() + index * MONTHS[interval];
  const year = anchor.getUTCFullYear();
  // Day 0 of the following month is the last day of the target month.
  const lastDay = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      year,
      monthIndex,
      Math.min(anchor.getUTCDate(), lastDay),
      anchor.getUTCHours(),
      anchor.getUTCMinutes(),
      anchor.getUTCSeconds(),
      anchor.getUTCMilliseconds(),
    ),
  );
}

export function billingPeriod(anchor: Date, interval: BillingInterval, index: number): Period {
  return {
    start: periodBoundary(anchor, interval, index),
    end: periodBoundary(anchor, interval, index + 1),
  };
}
