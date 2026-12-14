import { createApiKey, createApiKeySchema, listApiKeys } from '@/server/auth/api-keys';
import { readJson } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';

export const GET = sessionRoute(async ({ deps, call }) =>
  json({ items: await listApiKeys(deps, call) }),
);

export const POST = sessionRoute(async ({ deps, call, request }) =>
  json(await createApiKey(deps, call, await readJson(request, createApiKeySchema)), 201),
);
