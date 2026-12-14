import { createCustomer, createCustomerSchema, listCustomers } from '@/server/customers/customers';
import { readJson, readQuery } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';
import { pageRequestSchema } from '@/server/pagination';

export const GET = sessionRoute(async ({ deps, call, request }) =>
  json(await listCustomers(deps, call, readQuery(request, pageRequestSchema))),
);

export const POST = sessionRoute(async ({ deps, call, request }) =>
  json(await createCustomer(deps, call, await readJson(request, createCustomerSchema)), 201),
);
