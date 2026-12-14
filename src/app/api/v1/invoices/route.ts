import { z } from 'zod';
import { readQuery } from '@/server/http/json';
import { json, sessionRoute } from '@/server/http/route';
import { listInvoices } from '@/server/invoicing/invoice-queries';
import { pageRequestSchema } from '@/server/pagination';

const querySchema = pageRequestSchema.extend({ customerId: z.uuid().optional() });

export const GET = sessionRoute(async ({ deps, call, request }) =>
  json(await listInvoices(deps, call, readQuery(request, querySchema))),
);
