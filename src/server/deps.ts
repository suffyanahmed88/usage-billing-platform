import { getEnv } from '@/config/env';
import type { AppDeps } from './context';
import { createDatabase } from './db/pool';
import { createLogger } from './logger';
import { createPaymentProvider } from './payments/create-provider';
import { createRedis } from './redis/client';

export function createDeps(service: 'web' | 'worker', now = () => new Date()): AppDeps {
  const env = getEnv();
  const logger = createLogger(env.LOG_LEVEL, service);
  const redis = createRedis(env.REDIS_URL, (err) => logger.warn({ err }, 'redis connection error'));
  return {
    env,
    logger,
    redis,
    now,
    db: createDatabase({
      connectionString: env.DATABASE_URL,
      poolMax: env.DATABASE_POOL_MAX,
      onError: (err) => logger.error({ err }, 'idle database connection failed'),
    }),
    payments: createPaymentProvider({ env, redis, now }),
  };
}

// Next.js reloads modules in development. Keeping the instance on globalThis avoids opening a new
// connection pool on every reload.
const holder = globalThis as typeof globalThis & { appDeps?: AppDeps };

export function getDeps(): AppDeps {
  holder.appDeps ??= createDeps('web');
  return holder.appDeps;
}
