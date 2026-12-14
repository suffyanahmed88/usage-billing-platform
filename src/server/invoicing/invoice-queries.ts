import { authorize } from '@/domain/access';
import type { ChargeLine } from '@/domain/billing/charges';
import { notFound } from '@/domain/errors';
import { parseCurrency, type Currency } from '@/domain/money/money';
import type { AppDeps, CallContext } from '../context';
import { withTenant, type TenantScope } from '../db/tenant';
import { toPage, type Page, type PageRequest } from '../pagination';
import { loadCreditNotes, type CreditNote } from './credit-notes';

export type InvoiceStatus = 'draft' | 'finalized' | 'void';

/** Derived from payments and credits. Drafts and void invoices keep their own status here. */
export type PaymentStatus =
  'draft' | 'void' | 'unpaid' | 'processing' | 'payment_failed' | 'paid' | 'credited';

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

/** A payment as the customer may see it. */
export interface CustomerPayment {
  id: string;
  attemptNumber: number;
  status: 'pending' | 'succeeded' | 'failed';
  amountMinor: bigint;
  createdAt: Date;
}

export interface PaymentAttempt extends CustomerPayment {
  failureCode: string | null;
  settledAt: Date | null;
}

/** Everything about an invoice that both staff and the customer may see. */
export interface InvoiceDetails extends InvoiceSummary {
  planName: string;
  planVersion: number;
  voidedAt: Date | null;
  lines: InvoiceLine[];
  /** total = paid + credited + from balance - to balance + outstanding */
  paidMinor: bigint;
  creditedMinor: bigint;
  fromBalanceMinor: bigint;
  toBalanceMinor: bigint;
  creditNotes: CreditNote[];
  nextPaymentAttemptAt: Date | null;
}

export interface Invoice extends InvoiceDetails {
  customerId: string;
  customerName: string;
  voidReason: string | null;
  payments: PaymentAttempt[];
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

export async function listInvoices(
  deps: AppDeps,
  call: CallContext,
  filter: InvoiceFilter,
): Promise<Page<InvoiceSummary>> {
  authorize(call.actor, 'invoices:read');
  return withTenant(deps.db, call.organizationId, (scope) => loadInvoices(scope, filter));
}

export async function getInvoice(deps: AppDeps, call: CallContext, id: string): Promise<Invoice> {
  authorize(call.actor, 'invoices:read');
  return withTenant(deps.db, call.organizationId, async (scope) => {
    const { tx, organizationId } = scope;
    const details = await loadInvoiceDetails(scope, id);
    const internal = await tx
      .selectFrom('invoices as i')
      .innerJoin('customers as c', 'c.id', 'i.customer_id')
      .select([
        'i.customer_id as customerId',
        'c.name as customerName',
        'i.void_reason as voidReason',
      ])
      .where('i.organization_id', '=', organizationId)
      .where('i.id', '=', id)
      .executeTakeFirstOrThrow();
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
      ...details,
      ...internal,
      payments: payments.map((payment) => ({
        ...payment,
        status: payment.status as PaymentAttempt['status'],
      })),
    };
  });
}

type InvoiceFilter = PageRequest & { customerId?: string | undefined };

/** Also used by the customer portal, with its own narrower scope. */
export async function loadInvoices(
  { tx, organizationId }: TenantScope,
  { customerId, cursor, limit }: InvoiceFilter,
): Promise<Page<InvoiceSummary>> {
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
}

/** Also used by the customer portal, so it must not select anything internal. */
export async function loadInvoiceDetails(scope: TenantScope, id: string): Promise<InvoiceDetails> {
  const { tx, organizationId } = scope;
  const invoice = await tx
    .selectFrom('invoices as i')
    .innerJoin('invoice_balances as b', 'b.invoice_id', 'i.id')
    .leftJoin('invoice_collections as ic', 'ic.invoice_id', 'i.id')
    .innerJoin('plan_versions as v', 'v.id', 'i.plan_version_id')
    .innerJoin('plans as p', 'p.id', 'v.plan_id')
    .select([
      ...SUMMARY_COLUMNS,
      'p.name as planName',
      'v.version as planVersion',
      'i.voided_at as voidedAt',
      'ic.next_attempt_at as nextPaymentAttemptAt',
      'b.paid_minor as paidMinor',
      'b.credited_minor as creditedMinor',
      'b.from_balance_minor as fromBalanceMinor',
      'b.to_balance_minor as toBalanceMinor',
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
  return {
    ...typed(invoice),
    paidMinor: invoice.paidMinor ?? 0n,
    creditedMinor: invoice.creditedMinor ?? 0n,
    fromBalanceMinor: invoice.fromBalanceMinor ?? 0n,
    toBalanceMinor: invoice.toBalanceMinor ?? 0n,
    creditNotes: await loadCreditNotes(scope, id),
    lines: lines.map((line) => ({ ...line, details: line.details as ChargeLine['details'] })),
  };
}
