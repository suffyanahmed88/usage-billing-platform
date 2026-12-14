import { AppError } from '@/domain/errors';
import { readJson } from '@/server/http/json';
import { apiKeyRoute, json } from '@/server/http/route';
import { enforceRateLimit } from '@/server/redis/rate-limit';
import { ingestSchema, ingestUsage, MAX_INGEST_BODY_BYTES } from '@/server/usage/ingest';

export const POST = apiKeyRoute(async ({ deps, call, request, logger }) => {
  try {
    await enforceRateLimit(deps.redis, {
      key: `ingest:${call.actor.id}`,
      limit: deps.env.INGEST_RATE_LIMIT,
      windowSeconds: 60,
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    // Lost usage is lost revenue, so ingestion keeps working when only Redis is down.
    logger.warn({ err }, 'ingest rate limit unavailable, allowing request');
  }
  const { events } = await readJson(request, ingestSchema, MAX_INGEST_BODY_BYTES);
  return json(await ingestUsage(deps, call, events));
});
