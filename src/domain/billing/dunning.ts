const DAY_MS = 86_400_000;

/** Days to wait after the first, second, third and fourth failed attempt. */
const RETRY_DELAY_DAYS = [1, 3, 5, 7] as const;

/** The first attempt plus the retries. Saving a new payment method starts the count again. */
export const MAX_COLLECTION_ATTEMPTS = RETRY_DELAY_DAYS.length + 1;

/** When to try again after `failedAttempts` failures, or null when automatic retries are used up. */
export function nextCollectionAttempt(failedAttempts: number, now: Date): Date | null {
  const days = RETRY_DELAY_DAYS[failedAttempts - 1];
  return days === undefined ? null : new Date(now.getTime() + days * DAY_MS);
}
