import { changePlan, changePlanSchema } from '@/server/customers/subscriptions';
import { parseId, readJson } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';

export const POST = sessionRoute<{ subscriptionId: string }>(
  async ({ deps, call, request, params }) => {
    const input = await readJson(request, changePlanSchema);
    return json(
      await changePlan(deps, call, parseId(params.subscriptionId, 'Subscription'), input),
    );
  },
);
