import { sql } from 'kysely';
import type { Logger } from 'pino';
import type { AppDeps } from './context';

type CheckResult = 'ok' | 'unavailable';

export async function checkReadiness(deps: Pick<AppDeps, 'db' | 'redis'>, logger: Logger) {
  const check = async (name: string, probe: () => Promise<unknown>): Promise<CheckResult> => {
    try {
      await probe();
      return 'ok';
    } catch (err) {
      logger.warn({ err, dependency: name }, 'readiness check failed');
      return 'unavailable';
    }
  };
  const [database, redis] = await Promise.all([
    check('database', () => sql`select 1`.execute(deps.db)),
    check('redis', () => deps.redis.ping()),
  ]);
  const status: CheckResult = database === 'ok' && redis === 'ok' ? 'ok' : 'unavailable';
  return { status, checks: { database, redis } };
}
