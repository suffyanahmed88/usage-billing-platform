import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { Actor } from '@/domain/access';
import type { Env } from '@/config/env';
import type { Database } from './db/pool';
import type { TenantScope } from './db/tenant';
import type { PaymentProvider } from './payments/provider';

/** Long-lived dependencies. `now` is injected so tests and the seed can control time. */
export interface AppDeps {
  env: Env;
  db: Database;
  redis: Redis;
  logger: Logger;
  payments: PaymentProvider;
  now: () => Date;
}

/** Who is acting, for which organisation, and the request or job that caused it. */
export interface CallContext {
  organizationId: string;
  actor: Actor;
  requestId: string;
}

export interface AuditEntry {
  action: string;
  entityType: string;
  entityId: string;
  data?: Record<string, unknown>;
}

/** Writes in the caller's transaction, so an action and its audit entry commit or fail together. */
export async function recordAudit(
  scope: TenantScope,
  call: CallContext,
  entry: AuditEntry,
): Promise<void> {
  await scope.tx
    .insertInto('audit_log')
    .values({
      organization_id: scope.organizationId,
      actor_type: call.actor.type,
      actor_id: call.actor.id,
      action: entry.action,
      entity_type: entry.entityType,
      entity_id: entry.entityId,
      data: JSON.stringify(entry.data ?? {}),
      request_id: call.requestId,
    })
    .execute();
}
