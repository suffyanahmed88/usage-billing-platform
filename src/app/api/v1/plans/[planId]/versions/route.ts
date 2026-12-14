import { createPlanVersion, createPlanVersionSchema } from '@/server/catalog/plans';
import { parseId, readJson } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';

export const POST = sessionRoute<{ planId: string }>(async ({ deps, call, request, params }) => {
  const input = await readJson(request, createPlanVersionSchema);
  return json(await createPlanVersion(deps, call, parseId(params.planId, 'Plan'), input), 201);
});
