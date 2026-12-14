import { divideRounded } from '../money/exact-decimal';
import type { Period } from './periods';

export interface PlanChange {
  effectiveAt: Date;
  fromPlanVersionId: string;
}

/** A part of a billing period during which one plan version applied. */
export interface PlanSegment extends Period {
  planVersionId: string;
}

/**
 * Splits a period wherever the plan changed. `changes` are all changes after the start of the period,
 * oldest first. They may lie beyond its end when the period is closed late: the first of those still
 * tells which plan applied until then. Segments are half-open, like periods, so usage at the exact
 * instant of a change belongs to the new plan.
 */
export function splitByPlan(
  period: Period,
  changes: readonly PlanChange[],
  currentPlanVersionId: string,
): PlanSegment[] {
  const segments: PlanSegment[] = [];
  let start = period.start;
  for (const { effectiveAt, fromPlanVersionId } of changes) {
    if (effectiveAt >= period.end) {
      return [...segments, { start, end: period.end, planVersionId: fromPlanVersionId }];
    }
    segments.push({ start, end: effectiveAt, planVersionId: fromPlanVersionId });
    start = effectiveAt;
  }
  return [...segments, { start, end: period.end, planVersionId: currentPlanVersionId }];
}

/**
 * The share of a fixed fee for one part of a period, by exact elapsed time.
 *
 * Rounding each share on its own could lose or invent a cent. Instead, the cost from the start of the
 * period is rounded at both ends of the part, and the share is the difference. The shares of adjoining
 * parts therefore always add up to the full fee, and each one is less than one minor unit away from
 * its exact value.
 */
export function prorate(amountMinor: bigint, period: Period, part: Period): bigint {
  const start = period.start.getTime();
  const length = BigInt(period.end.getTime() - start);
  const costUntil = (instant: Date) =>
    divideRounded(amountMinor * BigInt(instant.getTime() - start), length);
  return costUntil(part.end) - costUntil(part.start);
}
