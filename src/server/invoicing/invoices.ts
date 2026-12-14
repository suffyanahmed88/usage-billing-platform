import { z } from 'zod';
import { authorize } from '@/domain/access';
import { conflict, notFound } from '@/domain/errors';
import { recordAudit, type AppDeps, type CallContext } from '../context';
import { withTenant, type TenantScope } from '../db/tenant';
import { useBalance } from './customer-balance';
import { nextDocumentNumber } from './document-number';

const PAYMENT_TERMS_MS = 14 * 24 * 60 * 60 * 1000;

export const voidInvoiceSchema = z.strictObject({ reason: z.string().trim().min(1).max(500) });

/**
 * Locks an invoice for a change to what is owed. The customer comes first, which keeps the lock order
 * the same everywhere and protects the customer's balance. This mode does not block usage ingestion.
 */
export async function lockInvoice({ tx, organizationId }: TenantScope, id: string) {
  await tx
    .selectFrom('customers')
    .select('id')
    .where('organization_id', '=', organizationId)
    .where('id', '=', (eb) =>
      eb
        .selectFrom('invoices')
        .select('customer_id')
        .where('organization_id', '=', organizationId)
        .where('id', '=', id),
    )
    .forNoKeyUpdate()
    .execute();
  const invoice = await tx
    .selectFrom('invoices')
    .select(['id', 'status', 'currency', 'customer_id as customerId', 'total_minor as totalMinor'])
    .where('organization_id', '=', organizationId)
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  if (!invoice) throw notFound('Invoice');
  return invoice;
}

/**
 * Gives a draft its number and freezes it. Doing this twice is harmless. It is separate from drafting
 * so that the organisation-wide counter is locked only briefly, not while usage is aggregated.
 */
export async function finalizeInvoice(deps: AppDeps, call: CallContext, id: string): Promise<void> {
  authorize(call.actor, 'invoices:write');
  await withTenant(deps.db, call.organizationId, async (scope) => {
    const { tx, organizationId } = scope;
    const invoice = await lockInvoice(scope, id);
    if (invoice.status !== 'draft') return;

    const { sequence, number } = await nextDocumentNumber(scope, 'invoice');
    const now = deps.now();
    await tx
      .updateTable('invoices')
      .set({
        status: 'finalized',
        sequence,
        number,
        finalized_at: now,
        due_at: new Date(now.getTime() + PAYMENT_TERMS_MS),
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .execute();
    if ((await useBalance(scope, invoice, now)) > 0n) {
      await tx
        .insertInto('invoice_collections')
        .values({ organization_id: organizationId, invoice_id: id, next_attempt_at: now })
        .execute();
    }
    await recordAudit(scope, call, {
      action: 'invoice.finalized',
      entityType: 'invoice',
      entityId: id,
      data: { number },
    });
  });
}

/** Cancels an unpaid finalised invoice. The number, lines and amounts stay on record. */
export async function voidInvoice(
  deps: AppDeps,
  call: CallContext,
  id: string,
  input: z.infer<typeof voidInvoiceSchema>,
): Promise<void> {
  authorize(call.actor, 'invoices:write');
  await withTenant(deps.db, call.organizationId, async (scope) => {
    const invoice = await lockInvoice(scope, id);
    if (invoice.status !== 'finalized') {
      throw conflict('invoice_not_finalized', `A ${invoice.status} invoice cannot be voided.`);
    }
    const livePayment = await scope.tx
      .selectFrom('payment_attempts')
      .select('status')
      .where('organization_id', '=', scope.organizationId)
      .where('invoice_id', '=', id)
      .where('status', 'in', ['pending', 'succeeded'])
      .executeTakeFirst();
    if (livePayment) {
      throw conflict(
        livePayment.status === 'succeeded' ? 'invoice_paid' : 'payment_in_progress',
        'An invoice cannot be voided when it is paid or a payment is in progress.',
      );
    }
    const { credited_minor: credited, from_balance_minor: fromBalance } = await scope.tx
      .selectFrom('invoice_balances')
      .select(['credited_minor', 'from_balance_minor'])
      .where('organization_id', '=', scope.organizationId)
      .where('invoice_id', '=', id)
      .executeTakeFirstOrThrow();
    if (credited || fromBalance) {
      throw conflict(
        'invoice_partly_settled',
        'An invoice with credits or used balance cannot be voided. Credit the rest instead.',
      );
    }
    await scope.tx
      .updateTable('invoice_collections')
      .set({ next_attempt_at: null })
      .where('organization_id', '=', scope.organizationId)
      .where('invoice_id', '=', id)
      .execute();
    await scope.tx
      .updateTable('invoices')
      .set({ status: 'void', voided_at: deps.now(), void_reason: input.reason })
      .where('organization_id', '=', scope.organizationId)
      .where('id', '=', id)
      .execute();
    await recordAudit(scope, call, {
      action: 'invoice.voided',
      entityType: 'invoice',
      entityId: id,
      data: { reason: input.reason },
    });
  });
}
