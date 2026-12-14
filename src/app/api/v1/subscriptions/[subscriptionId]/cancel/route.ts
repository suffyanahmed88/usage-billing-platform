import { cancelSubscription } from '@/server/customers/subscriptions';
import { parseId } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';

export const POST = sessionRoute<{ subscriptionId: string }>(async ({ deps, call, params }) =>
  json(await cancelSubscription(deps, call, parseId(params.subscriptionId, 'Subscription'))),
);
