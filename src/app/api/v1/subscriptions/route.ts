import { createSubscription, createSubscriptionSchema } from '@/server/customers/subscriptions';
import { readJson } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';

export const POST = sessionRoute(async ({ deps, call, request }) =>
  json(
    await createSubscription(deps, call, await readJson(request, createSubscriptionSchema)),
    201,
  ),
);
