import { checkReadiness } from '@/server/health';
import { json, publicRoute } from '@/server/http/route';

/** Readiness: the dependencies needed to serve requests respond. */
export const GET = publicRoute(async ({ deps, logger }) => {
  const result = await checkReadiness(deps, logger);
  return json(result, result.status === 'ok' ? 200 : 503);
});
