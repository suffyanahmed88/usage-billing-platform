import { Redis } from 'ioredis';

/** For request handling: fail fast instead of queueing commands while Redis is unreachable. */
export function createRedis(url: string, onError: (error: Error) => void): Redis {
  const redis = new Redis(url, {
    connectTimeout: 3_000,
    commandTimeout: 2_000,
    maxRetriesPerRequest: 1,
    retryStrategy: (attempt) => Math.min(attempt * 200, 5_000) + Math.floor(Math.random() * 200),
  });
  redis.on('error', onError);
  return redis;
}
