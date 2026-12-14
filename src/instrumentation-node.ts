import { getEnv } from '@/config/env';
import { getDeps } from '@/server/deps';

/**
 * Stops the process when the configuration is invalid. Throwing is not enough: Next.js logs the error
 * from `register` but keeps listening.
 */
export function assertConfiguration(): void {
  try {
    getEnv();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Invalid configuration'}\n`);
    process.exit(1);
  }
}

export function logRequestError(error: unknown, request: { method: string; route: string }): void {
  const digest = error instanceof Error && 'digest' in error ? error.digest : undefined;
  getDeps().logger.error({ ...request, digest, err: error }, 'page request failed');
}
