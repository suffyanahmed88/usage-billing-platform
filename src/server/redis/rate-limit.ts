import type { Redis } from 'ioredis';
import { AppError } from '@/domain/errors';

export interface RateLimit {
  key: string;
  limit: number;
  windowSeconds: number;
}

// Counting and setting the expiry must be atomic, or a crash in between would block the key forever.
const SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return count`;

/** Fixed-window limiter. It can admit up to twice the limit across a window edge. */
export async function enforceRateLimit(redis: Redis, rule: RateLimit): Promise<void> {
  const count = await redis.eval(SCRIPT, 1, `ratelimit:${rule.key}`, rule.windowSeconds);
  if (Number(count) > rule.limit) {
    throw new AppError('rate_limited', 'rate_limited', 'Too many requests. Try again later.');
  }
}
