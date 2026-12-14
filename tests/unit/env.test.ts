import { describe, expect, it } from 'vitest';
import { parseEnv } from '@/config/env';

const production = {
  APP_ENV: 'production',
  APP_ORIGIN: 'https://billing.example.com',
  DATABASE_URL: 'postgres://app:a-real-secret@db.example.com/billing',
  REDIS_URL: 'rediss://:another-secret@redis.example.com',
  PAYMENT_PROVIDER: 'fake',
  PAYMENT_WEBHOOK_SECRET: 'whsec_a-real-webhook-secret',
};

describe('configuration', () => {
  it('accepts a complete production configuration and fills in defaults', () => {
    expect(parseEnv(production)).toMatchObject({ APP_ENV: 'production', DATABASE_POOL_MAX: 10 });
  });

  it('treats a missing APP_ENV as production, so development secrets are refused', () => {
    expect(() =>
      parseEnv({
        ...production,
        APP_ENV: undefined,
        DATABASE_URL: 'postgres://billing:billing_dev_password@localhost/usage_billing',
      }),
    ).toThrow(/DATABASE_URL: needs a password/);
  });

  it.each([
    ['DATABASE_URL', undefined],
    ['REDIS_URL', 'redis://redis.example.com'],
    ['APP_ORIGIN', 'http://billing.example.com'],
    ['PAYMENT_PROVIDER', undefined],
    ['PAYMENT_WEBHOOK_SECRET', 'whsec_development_only'],
  ])('refuses to start in production with %s = %s', (key, value) => {
    expect(() => parseEnv({ ...production, [key]: value })).toThrow(key);
  });

  it.each(['sk_live_abc123', 'rk_live_abc123', 'pk_test_abc123', 'anything'])(
    'refuses the Stripe key %s with every provider and in every environment',
    (key) => {
      for (const APP_ENV of ['development', 'production']) {
        for (const PAYMENT_PROVIDER of ['fake', 'stripe']) {
          const attempt = () =>
            parseEnv({ ...production, APP_ENV, PAYMENT_PROVIDER, STRIPE_SECRET_KEY: key });
          expect(attempt).toThrow(/STRIPE_SECRET_KEY: must be a Stripe test mode key/);
          expect(attempt).not.toThrow(key);
        }
      }
    },
  );

  it('needs a test key for Stripe, and treats an empty value as missing', () => {
    const stripe = { ...production, PAYMENT_PROVIDER: 'stripe' };
    expect(() => parseEnv({ ...stripe, STRIPE_SECRET_KEY: '' })).toThrow(/is required/);
    expect(parseEnv({ ...stripe, STRIPE_SECRET_KEY: 'sk_test_abc' }).PAYMENT_PROVIDER).toBe(
      'stripe',
    );
  });

  it('does not print the rejected values', () => {
    expect.assertions(1);
    try {
      parseEnv({ ...production, DATABASE_URL: 'mysql://root:hunter2@db' });
    } catch (error) {
      expect(String(error)).not.toContain('hunter2');
    }
  });
});
