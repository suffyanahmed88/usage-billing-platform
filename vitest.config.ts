import { defineConfig } from 'vitest/config';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './tests/support/config.ts';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    // Integration tests share one Postgres, so workers x pool size must stay below its 100 connections.
    maxWorkers: 4,
    projects: [
      {
        extends: true,
        test: { name: 'unit', include: ['tests/unit/**/*.test.ts'], environment: 'node' },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          environment: 'node',
          globalSetup: ['tests/support/global-setup.ts'],
          testTimeout: 20_000,
          // Route handlers read the real configuration, so it must point at the test services.
          env: {
            APP_ENV: 'test',
            APP_ORIGIN: 'http://localhost:3200',
            DATABASE_URL: TEST_DATABASE_URL,
            REDIS_URL: TEST_REDIS_URL,
            LOG_LEVEL: 'silent',
            PAYMENT_WEBHOOK_SECRET: 'whsec_used_in_tests_only',
          },
        },
      },
    ],
  },
});
