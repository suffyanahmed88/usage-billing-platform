/** Defaults match compose.yaml. CI sets the same variables for its service containers. */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  'postgres://billing:billing_dev_password@localhost:55434/usage_billing_test';

/** Database 1, so tests never touch development queues in database 0. */
export const TEST_REDIS_URL =
  process.env.TEST_REDIS_URL ?? 'redis://:billing_dev_password@localhost:56380/1';
