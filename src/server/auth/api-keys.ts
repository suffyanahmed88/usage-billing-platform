import { z } from 'zod';
import { authorize } from '@/domain/access';
import { AppError, notFound } from '@/domain/errors';
import { recordAudit, type AppDeps, type CallContext } from '../context';
import { withTenant } from '../db/tenant';
import { hashToken, randomToken } from './tokens';

const KEY_PREFIX = 'ubp_';
const MAX_LISTED_KEYS = 100;

export const createApiKeySchema = z.strictObject({ name: z.string().trim().min(1).max(100) });

export interface ApiKeySummary {
  id: string;
  name: string;
  displayPrefix: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

/** The full key is returned once, here. Only its hash is stored. */
export async function createApiKey(
  deps: AppDeps,
  call: CallContext,
  input: z.infer<typeof createApiKeySchema>,
): Promise<{ id: string; key: string }> {
  authorize(call.actor, 'api_keys:manage');
  const key = `${KEY_PREFIX}${randomToken()}`;
  return withTenant(deps.db, call.organizationId, async (scope) => {
    const { id } = await scope.tx
      .insertInto('api_keys')
      .values({
        organization_id: scope.organizationId,
        name: input.name,
        display_prefix: key.slice(0, 10),
        key_hash: hashToken(key),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await recordAudit(scope, call, {
      action: 'api_key.created',
      entityType: 'api_key',
      entityId: id,
      data: { name: input.name },
    });
    return { id, key };
  });
}

export async function listApiKeys(deps: AppDeps, call: CallContext): Promise<ApiKeySummary[]> {
  authorize(call.actor, 'api_keys:manage');
  return withTenant(deps.db, call.organizationId, ({ tx, organizationId }) =>
    tx
      .selectFrom('api_keys')
      .select([
        'id',
        'name',
        'display_prefix as displayPrefix',
        'created_at as createdAt',
        'last_used_at as lastUsedAt',
        'revoked_at as revokedAt',
      ])
      .where('organization_id', '=', organizationId)
      .orderBy('id', 'desc')
      .limit(MAX_LISTED_KEYS)
      .execute(),
  );
}

export async function revokeApiKey(deps: AppDeps, call: CallContext, id: string): Promise<void> {
  authorize(call.actor, 'api_keys:manage');
  await withTenant(deps.db, call.organizationId, async (scope) => {
    const key = await scope.tx
      .selectFrom('api_keys')
      .select('revoked_at')
      .where('organization_id', '=', scope.organizationId)
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!key) throw notFound('API key');
    if (key.revoked_at) return;
    await scope.tx
      .updateTable('api_keys')
      .set({ revoked_at: deps.now() })
      .where('organization_id', '=', scope.organizationId)
      .where('id', '=', id)
      .execute();
    await recordAudit(scope, call, {
      action: 'api_key.revoked',
      entityType: 'api_key',
      entityId: id,
    });
  });
}

/** Resolves a key to its organisation. Runs before a tenant is known. */
export async function authenticateApiKey(
  deps: AppDeps,
  key: string,
): Promise<{ id: string; organizationId: string }> {
  const row = await deps.db
    .selectFrom('api_keys')
    .select(['id', 'organization_id', 'last_used_at'])
    .where('key_hash', '=', hashToken(key))
    .where('revoked_at', 'is', null)
    .executeTakeFirst();
  if (!row) {
    throw new AppError('unauthenticated', 'invalid_api_key', 'The API key is invalid or revoked.');
  }
  const now = deps.now();
  // At most one write per key per minute, so ingestion does not turn into updates of one hot row.
  if (!row.last_used_at || now.getTime() - row.last_used_at.getTime() > 60_000) {
    await deps.db
      .updateTable('api_keys')
      .set({ last_used_at: now })
      .where('id', '=', row.id)
      .execute();
  }
  return { id: row.id, organizationId: row.organization_id };
}
