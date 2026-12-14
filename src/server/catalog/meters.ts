import { z } from 'zod';
import { authorize } from '@/domain/access';
import { conflict } from '@/domain/errors';
import { recordAudit, type AppDeps, type CallContext } from '../context';
import { violatesConstraint } from '../db/errors';
import { withTenant } from '../db/tenant';
import { toPage, type Page, type PageRequest } from '../pagination';

export const createMeterSchema = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/, 'use lowercase letters, digits and underscores'),
  name: z.string().trim().min(1).max(100),
  unit: z.string().trim().min(1).max(30),
});

export interface Meter {
  id: string;
  key: string;
  name: string;
  unit: string;
}

export async function createMeter(
  deps: AppDeps,
  call: CallContext,
  input: z.infer<typeof createMeterSchema>,
): Promise<Meter> {
  authorize(call.actor, 'catalog:write');
  try {
    return await withTenant(deps.db, call.organizationId, async (scope) => {
      const meter = await scope.tx
        .insertInto('meters')
        .values({ organization_id: scope.organizationId, ...input })
        .returning(['id', 'key', 'name', 'unit'])
        .executeTakeFirstOrThrow();
      await recordAudit(scope, call, {
        action: 'meter.created',
        entityType: 'meter',
        entityId: meter.id,
        data: { key: meter.key },
      });
      return meter;
    });
  } catch (error) {
    if (violatesConstraint(error, 'meters_organization_id_key_key')) {
      throw conflict('meter_key_taken', `A meter with the key "${input.key}" already exists.`);
    }
    throw error;
  }
}

export async function listMeters(
  deps: AppDeps,
  call: CallContext,
  page: PageRequest,
): Promise<Page<Meter>> {
  authorize(call.actor, 'catalog:read');
  return withTenant(deps.db, call.organizationId, async ({ tx, organizationId }) => {
    const rows = await tx
      .selectFrom('meters')
      .select(['id', 'key', 'name', 'unit'])
      .where('organization_id', '=', organizationId)
      .$if(page.cursor !== undefined, (q) => q.where('id', '<', page.cursor ?? ''))
      .orderBy('id', 'desc')
      .limit(page.limit + 1)
      .execute();
    return toPage(rows, page.limit);
  });
}
