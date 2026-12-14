import { createMeter, createMeterSchema, listMeters } from '@/server/catalog/meters';
import { readJson, readQuery } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';
import { pageRequestSchema } from '@/server/pagination';

export const GET = sessionRoute(async ({ deps, call, request }) =>
  json(await listMeters(deps, call, readQuery(request, pageRequestSchema))),
);

export const POST = sessionRoute(async ({ deps, call, request }) =>
  json(await createMeter(deps, call, await readJson(request, createMeterSchema)), 201),
);
