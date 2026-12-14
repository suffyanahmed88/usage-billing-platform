import { asTenant } from '../db/tenant';
import type { AppDeps, CallContext } from '../context';
import { savePaymentMethod } from './accounts';
import { applyChargeState, type ApplyResult } from './collect';
import type { ProviderEvent } from './provider';

export type WebhookResult = ApplyResult | 'duplicate';

/**
 * Handles one webhook delivery. The event ID and its effect are committed together: a repeated
 * delivery finds the ID and stops, and a failed one leaves nothing behind, so the provider's retry
 * starts clean. Simultaneous deliveries of one event wait on the primary key.
 *
 * Nothing depends on the order of events. Charges only move towards a final state, and payment
 * methods are ordered by our own setup ID.
 */
export async function handleWebhook(
  deps: AppDeps,
  requestId: string,
  rawBody: string,
  headers: Headers,
): Promise<WebhookResult> {
  const event = deps.payments.readWebhook(rawBody, headers, deps.now());
  return deps.db.transaction().execute(async (tx) => {
    const claimed = await tx
      .insertInto('webhook_events')
      .values({
        provider: deps.payments.name,
        event_id: event.id,
        type: event.type,
        object_id: event.objectId,
        outcome: 'received',
        received_at: deps.now(),
      })
      .onConflict((oc) => oc.columns(['provider', 'event_id']).doNothing())
      .returning('event_id')
      .executeTakeFirst();
    if (!claimed) return 'duplicate';

    const { change } = event;
    const outcome =
      change.kind === 'ignored'
        ? 'ignored'
        : await asTenant(tx, change.organizationId, (scope) => {
            const call: CallContext = {
              organizationId: change.organizationId,
              actor: { type: 'system', id: `${deps.payments.name}-webhook` },
              requestId,
            };
            return applyChange(scope, deps, call, change);
          });
    await tx
      .updateTable('webhook_events')
      .set({ outcome })
      .where('provider', '=', deps.payments.name)
      .where('event_id', '=', event.id)
      .execute();
    return outcome;
  });
}

async function applyChange(
  scope: Parameters<typeof applyChargeState>[0],
  deps: AppDeps,
  call: CallContext,
  change: Exclude<ProviderEvent['change'], { kind: 'ignored' }>,
): Promise<ApplyResult> {
  switch (change.kind) {
    case 'charge':
      return applyChargeState(scope, deps, call, change.attemptId, change.state);
    case 'payment_method_saved':
      return (await savePaymentMethod(scope, deps, call, change)) ? 'applied' : 'ignored';
  }
}
