import { describe, expect, it } from 'vitest';
import { MAX_COLLECTION_ATTEMPTS, nextCollectionAttempt } from '@/domain/billing/dunning';

describe('collection retries', () => {
  it('waits longer each time and then stops', () => {
    const now = new Date('2027-02-27T10:00:00Z');
    const days = Array.from({ length: MAX_COLLECTION_ATTEMPTS + 1 }, (_, i) =>
      nextCollectionAttempt(i + 1, now)
        ?.toISOString()
        .slice(0, 10),
    );
    expect(days).toEqual([
      '2027-02-28',
      '2027-03-02',
      '2027-03-04',
      '2027-03-06',
      undefined,
      undefined,
    ]);
  });
});
