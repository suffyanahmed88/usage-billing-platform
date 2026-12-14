import { describe, expect, it } from 'vitest';
import { parseEnv } from '@/config/env';

const production = {
  APP_ENV: 'production',
  APP_ORIGIN: 'https://billing.example.com',
  DATABASE_URL: 'postgres://app:a-real-secret@db.example.com/billing',
  REDIS_URL: 'rediss://:another-secret@redis.example.com',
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
  ])('refuses to start in production with %s = %s', (key, value) => {
    expect(() => parseEnv({ ...production, [key]: value })).toThrow(key);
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
