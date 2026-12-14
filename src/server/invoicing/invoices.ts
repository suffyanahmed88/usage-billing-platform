import { z } from 'zod';
import { authorize } from '@/domain/access';
import type { ChargeLine } from '@/domain/billing/charges';
import { conflict, notFound } from '@/domain/errors';
import { parseCurrency, type Currency } from '@/domain/money/money';
import { recordAudit, type AppDeps, type CallContext } from '../context';
import { withTenant, type TenantScope } from '../db/tenant';
import { toPage, type Page, type PageRequest } from '../pagination';

const PAYMENT_TERMS_MS = 14 * 24 * 60 * 60 * 1000;

export const voidInvoiceSchema = z.strictObject({ reason: z.string().trim().min(1).max(500) });

export type InvoiceStatus = 'draft' | 'finalized' | 'void';

/** Derived from the payment attempts. Drafts and void invoices keep their own status here. */
export type PaymentStatus = 'draft' | 'void' | 'unpaid' | 'processing' | 'payment_failed' | 'paid';

export interface InvoiceSummary {
  id: string;
  number: string | null;
  status: InvoiceStatus;
  currency: Currency;
  totalMinor: bigint;
  paymentStatus: PaymentStatus;
  outstandingMinor: bigint;
  periodStart: Date;
  periodEnd: Date;
  finalizedAt: Date | null;
  dueAt: Date | null;
}

export interface InvoiceLine {
  id: string;
  kind: string;
  description: string;
  /** The plan and dates the line covers. They differ between lines after a plan change. */
  planName: string;
  serviceStart: Date;
  serviceEnd: Date;
  quantity: string | null;
  unit: string | null;
  amountMinor: bigint;
  details: ChargeLine['details'];
}

export interface PaymentAttempt {
  id: string;
  attemptNumber: number;
  status: 'pending' | 'succeeded' | 'failed';
  amountMinor: bigint;
  failureCode: string | null;
  createdAt: Date;
  settledAt: Date | null;
}

export interface Invoice extends InvoiceSummary {
  customerId: string;
  customerName: string;
  planName: string;
  planVersion: number;
  voidedAt: Date | null;
  voidReason: string | null;
  lines: InvoiceLine[];
  payments: PaymentAttempt[];
  nextPaymentAttemptAt: Date | null;
}

const SUMMARY_COLUMNS = [
  'i.id',
  'i.number',
  'i.status',
  'i.currency',
  'i.total_minor as totalMinor',
  'b.payment_status as paymentStatus',
  'b.outstanding_minor as outstandingMinor',
  'i.period_start as periodStart',
  'i.period_end as periodEnd',
  'i.finalized_at as finalizedAt',
  'i.due_at as dueAt',
] as const;

const typed = <
  T extends {
    status: string;
    currency: string;
    paymentStatus: string | null;
    outstandingMinor: bigint | null;
  },
>(
  row: T,
) => ({
  ...row,
  status: row.status as InvoiceStatus,
  currency: parseCurrency(row.currency),
  // View columns are typed as nullable because Postgres does not track it. These never are.
  paymentStatus: row.paymentStatus as PaymentStatus,
  outstandingMinor: row.outstandingMinor ?? 0n,
});

export async function lockInvoice({ tx, organizationId }: TenantScope, id: string) {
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

    const { last_value: sequence } = await tx
      .insertInto('document_counters')
      .values({ organization_id: organizationId, kind: 'invoice', last_value: 1n })
      .onConflict((oc) =>
        oc
          .columns(['organization_id', 'kind'])
          .doUpdateSet((eb) => ({ last_value: eb('document_counters.last_value', '+', 1n) })),
      )
      .returning('last_value')
      .executeTakeFirstOrThrow();
    const number = `INV-${sequence.toString().padStart(6, '0')}`;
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
    if (invoice.totalMinor > 0n) {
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

export async function listInvoices(
  deps: AppDeps,
  call: CallContext,
  filter: PageRequest & { customerId?: string | undefined },
): Promise<Page<InvoiceSummary>> {
  authorize(call.actor, 'invoices:read');
  return withTenant(deps.db, call.organizationId, async ({ tx, organizationId }) => {
    const { customerId, cursor, limit } = filter;
    const rows = await tx
      .selectFrom('invoices as i')
      .innerJoin('invoice_balances as b', 'b.invoice_id', 'i.id')
      .select(SUMMARY_COLUMNS)
      .where('i.organization_id', '=', organizationId)
      .$if(customerId !== undefined, (q) => q.where('i.customer_id', '=', customerId ?? ''))
      .$if(cursor !== undefined, (q) => q.where('i.id', '<', cursor ?? ''))
      .orderBy('i.id', 'desc')
      .limit(limit + 1)
      .execute();
    return toPage(rows.map(typed), limit);
  });
}

export async function getInvoice(deps: AppDeps, call: CallContext, id: string): Promise<Invoice> {
  authorize(call.actor, 'invoices:read');
  return withTenant(deps.db, call.organizationId, async ({ tx, organizationId }) => {
    const invoice = await tx
      .selectFrom('invoices as i')
      .innerJoin('invoice_balances as b', 'b.invoice_id', 'i.id')
      .leftJoin('invoice_collections as ic', 'ic.invoice_id', 'i.id')
      .innerJoin('customers as c', 'c.id', 'i.customer_id')
      .innerJoin('plan_versions as v', 'v.id', 'i.plan_version_id')
      .innerJoin('plans as p', 'p.id', 'v.plan_id')
      .select([
        ...SUMMARY_COLUMNS,
        'i.customer_id as customerId',
        'c.name as customerName',
        'p.name as planName',
        'v.version as planVersion',
        'i.voided_at as voidedAt',
        'i.void_reason as voidReason',
        'ic.next_attempt_at as nextPaymentAttemptAt',
      ])
      .where('i.organization_id', '=', organizationId)
      .where('i.id', '=', id)
      .executeTakeFirst();
    if (!invoice) throw notFound('Invoice');
    const lines = await tx
      .selectFrom('invoice_lines as l')
      .innerJoin('prices as pr', 'pr.id', 'l.price_id')
      .innerJoin('plan_versions as v', 'v.id', 'pr.plan_version_id')
      .innerJoin('plans as p', 'p.id', 'v.plan_id')
      .leftJoin('meters as m', 'm.id', 'l.meter_id')
      .select([
        'l.id',
        'l.kind',
        'l.description',
        'p.name as planName',
        'l.service_start as serviceStart',
        'l.service_end as serviceEnd',
        'l.quantity',
        'm.unit',
        'l.amount_minor as amountMinor',
        'l.details',
      ])
      .where('l.organization_id', '=', organizationId)
      .where('l.invoice_id', '=', id)
      .orderBy('l.position')
      .execute();
    const payments = await tx
      .selectFrom('payment_attempts')
      .select([
        'id',
        'attempt_number as attemptNumber',
        'status',
        'amount_minor as amountMinor',
        'failure_code as failureCode',
        'created_at as createdAt',
        'settled_at as settledAt',
      ])
      .where('organization_id', '=', organizationId)
      .where('invoice_id', '=', id)
      .orderBy('attempt_number')
      .execute();
    return {
      ...typed(invoice),
      payments: payments.map((payment) => ({
        ...payment,
        status: payment.status as PaymentAttempt['status'],
      })),
      lines: lines.map((line) => ({ ...line, details: line.details as ChargeLine['details'] })),
    };
  });
}
