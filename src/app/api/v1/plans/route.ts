import { createPlan, createPlanSchema, listPlans } from '@/server/catalog/plans';
import { readJson, readQuery } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';
import { pageRequestSchema } from '@/server/pagination';

export const GET = sessionRoute(async ({ deps, call, request }) =>
  json(await listPlans(deps, call, readQuery(request, pageRequestSchema))),
);

export const POST = sessionRoute(async ({ deps, call, request }) =>
  json(await createPlan(deps, call, await readJson(request, createPlanSchema)), 201),
);
