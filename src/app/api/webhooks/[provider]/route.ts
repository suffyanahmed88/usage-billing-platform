import { notFound } from '@/domain/errors';
import { readBody } from '@/server/http/json';
import { json, publicRoute } from '@/server/http/route';
import { handleWebhook } from '@/server/payments/webhooks';

const MAX_WEBHOOK_BYTES = 256 * 1024;

/** Authenticated by the provider's signature over the exact bytes of the body. */
export const POST = publicRoute<{ provider: string }>(
  async ({ deps, request, requestId, params, logger }) => {
    if (params.provider !== deps.payments.name) throw notFound('Webhook endpoint');
    const rawBody = await readBody(request, MAX_WEBHOOK_BYTES);
    const result = await handleWebhook(deps, requestId, rawBody, request.headers);
    logger.info({ result }, 'webhook processed');
    return json({ result });
  },
);
