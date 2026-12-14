import { divideRounded } from '../money/exact-decimal';

/** A calendar month in UTC, such as "2027-02". */
export type Month = string;

const monthStart = (date: Date, offset: number) =>
  new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1));

/** The month of `now` and the ones before it, newest first, with the instant the oldest one starts. */
export function recentMonths(now: Date, count: number): { since: Date; months: Month[] } {
  const starts = Array.from({ length: count }, (_, index) => monthStart(now, -index));
  return {
    since: monthStart(now, 1 - count),
    months: starts.map((start) => start.toISOString().slice(0, 7)),
  };
}

/** Yearly fees count with a twelfth. Rounded once, after adding up, so many customers add no error. */
export function monthlyRecurring(fees: { monthlyMinor: bigint; yearlyMinor: bigint }): bigint {
  return divideRounded(fees.monthlyMinor * 12n + fees.yearlyMinor, 12n);
}
