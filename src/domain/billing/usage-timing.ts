export interface UsageTimingLimits {
  maxEventAgeMs: number;
  maxFutureSkewMs: number;
}

export type UsageTiming =
  | { accepted: true; attributedAt: Date; late: boolean }
  | { accepted: false; code: 'event_too_old' | 'event_in_future'; message: string };

/**
 * Decides which billing period an event counts towards.
 *
 * `closedThrough` is the end of the customer's last invoiced period. An event that happened before
 * it is late: its period can no longer change, so it is attributed to the first instant of the open
 * period and billed there, at that period's prices. `occurredAt` is always stored unchanged.
 */
export function classifyEventTime(
  occurredAt: Date,
  receivedAt: Date,
  closedThrough: Date | null,
  limits: UsageTimingLimits,
): UsageTiming {
  if (occurredAt.getTime() > receivedAt.getTime() + limits.maxFutureSkewMs) {
    return {
      accepted: false,
      code: 'event_in_future',
      message: 'occurred_at is too far in the future. Check the clock of the sending system.',
    };
  }
  if (occurredAt.getTime() < receivedAt.getTime() - limits.maxEventAgeMs) {
    return {
      accepted: false,
      code: 'event_too_old',
      message: 'occurred_at is older than the accepted age for usage events.',
    };
  }
  const late = closedThrough !== null && occurredAt < closedThrough;
  return { accepted: true, attributedAt: late ? closedThrough : occurredAt, late };
}
