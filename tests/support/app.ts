import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { parseEnv, type Env } from '@/config/env';
import type { Role } from '@/domain/access';
import { hashPassword } from '@/server/auth/password';
import type { AppDeps, CallContext } from '@/server/context';
import { createPaymentProvider } from '@/server/payments/create-provider';
import { createRedis } from '@/server/redis/client';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './config';
import { connectTestDatabase, createOrganization } from './database';

export interface TestApp {
  deps: AppDeps;
  /** Moves the injected clock. */
  setNow: (iso: string) => void;
  close: () => Promise<void>;
}

export function createTestApp(overrides: Partial<Env> = {}): TestApp {
  let now: Date | undefined;
  const logger = pino({ level: 'silent' });
  const env = {
    ...parseEnv({
      APP_ENV: 'test',
      APP_ORIGIN: 'http://localhost:3200',
      DATABASE_URL: TEST_DATABASE_URL,
      REDIS_URL: TEST_REDIS_URL,
      PAYMENT_WEBHOOK_SECRET: 'whsec_used_in_tests_only',
    }),
    ...overrides,
  };
  const redis = createRedis(TEST_REDIS_URL, () => undefined);
  const clock = () => now ?? new Date();
  const deps: AppDeps = {
    env,
    db: connectTestDatabase(),
    redis,
    payments: createPaymentProvider({ env, redis, now: clock }),
    logger,
    now: clock,
  };
  return {
    deps,
    setNow: (iso) => {
      now = new Date(iso);
    },
    close: async () => {
      await deps.db.destroy();
      await deps.redis.quit();
    },
  };
}

export const TEST_PASSWORD = 'correct horse battery staple';
let passwordHash: Promise<string> | undefined;

export interface TestTenant {
  organizationId: string;
  userId: string;
  email: string;
  call: CallContext;
}

/** Creates an organisation with one user and a ready-to-use call context for that user. */
export async function createTenant(deps: AppDeps, role: Role = 'owner'): Promise<TestTenant> {
  passwordHash ??= hashPassword(TEST_PASSWORD);
  const organizationId = await createOrganization(deps.db);
  const email = `${randomUUID()}@example.test`;
  const { id: userId } = await deps.db
    .insertInto('users')
    .values({ email, name: 'Test User', password_hash: await passwordHash })
    .returning('id')
    .executeTakeFirstOrThrow();
  await deps.db
    .insertInto('memberships')
    .values({ organization_id: organizationId, user_id: userId, role })
    .execute();
  return {
    organizationId,
    userId,
    email,
    call: { organizationId, actor: { type: 'user', id: userId, role }, requestId: randomUUID() },
  };
}
