import { z } from 'zod';

const DEVELOPMENT_PASSWORD = 'billing_dev_password';
const DEVELOPMENT_WEBHOOK_SECRET = 'whsec_development_only';

const schema = z
  .object({
    APP_ENV: z.enum(['development', 'test', 'production']).default('production'),
    APP_ORIGIN: z.url({ protocol: /^https?$/ }).transform((value) => new URL(value).origin),
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    REDIS_URL: z.url({ protocol: /^rediss?$/ }),
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
    LOG_LEVEL: z
      .enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'])
      .default('info'),
    SIGN_IN_RATE_LIMIT: z.coerce.number().int().min(1).default(10),
    PORTAL_LINK_RATE_LIMIT: z.coerce.number().int().min(1).default(5),
    INGEST_RATE_LIMIT: z.coerce.number().int().min(1).default(600),
    USAGE_MAX_EVENT_AGE_DAYS: z.coerce.number().int().min(1).max(365).default(35),
    USAGE_MAX_FUTURE_SKEW_SECONDS: z.coerce.number().int().min(0).max(3600).default(300),
    PERIOD_CLOSE_GRACE_MINUTES: z.coerce.number().int().min(0).max(10_080).default(60),
    PAYMENT_PROVIDER: z.enum(['fake', 'stripe']).optional(),
    // Only test keys match. A live key stops the app, whichever provider is selected.
    STRIPE_SECRET_KEY: z
      .string()
      .regex(/^(sk|rk)_test_\w+$/, 'must be a Stripe test mode key (sk_test_ or rk_test_)')
      .optional(),
    PAYMENT_WEBHOOK_SECRET: z.string().min(16),
  })
  .superRefine((env, ctx) => {
    if (env.PAYMENT_PROVIDER === 'stripe' && !env.STRIPE_SECRET_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['STRIPE_SECRET_KEY'],
        message: 'is required when PAYMENT_PROVIDER is stripe',
      });
    }
    if (env.APP_ENV !== 'production') return;
    if (!env.PAYMENT_PROVIDER) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYMENT_PROVIDER'],
        message: 'must be chosen explicitly: fake or stripe',
      });
    }
    if (env.PAYMENT_WEBHOOK_SECRET === DEVELOPMENT_WEBHOOK_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYMENT_WEBHOOK_SECRET'],
        message: 'must not be the development default',
      });
    }
    for (const key of ['DATABASE_URL', 'REDIS_URL'] as const) {
      const { password } = new URL(env[key]);
      if (password === '' || password === DEVELOPMENT_PASSWORD) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'needs a password, and not the development default',
        });
      }
    }
    if (!env.APP_ORIGIN.startsWith('https://')) {
      ctx.addIssue({ code: 'custom', path: ['APP_ORIGIN'], message: 'must use https' });
    }
  });

export type Env = Omit<z.infer<typeof schema>, 'PAYMENT_PROVIDER'> & {
  PAYMENT_PROVIDER: 'fake' | 'stripe';
};

/** Reports which settings are wrong, never their values. */
export function parseEnv(source: Record<string, string | undefined>): Env {
  // An empty value in an env file means "not set".
  const result = schema.safeParse(
    Object.fromEntries(Object.entries(source).filter(([, value]) => value !== '')),
  );
  if (result.success) {
    return { ...result.data, PAYMENT_PROVIDER: result.data.PAYMENT_PROVIDER ?? 'fake' };
  }
  const problems = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
  throw new Error(`Invalid configuration:\n${problems.join('\n')}`);
}

let cached: Env | undefined;

export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}
