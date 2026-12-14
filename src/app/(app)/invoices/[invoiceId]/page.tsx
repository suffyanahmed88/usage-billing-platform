import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import Link from 'next/link';
import { can } from '@/domain/access';
import { formatMinorDecimal, formatMoney } from '@/domain/money/money';
import { parseId } from '@/server/http/json';
import { getInvoice, type Invoice, type InvoiceLine } from '@/server/invoicing/invoice-queries';
import { ActionButton } from '@/ui/action-button';
import { formatDate, formatQuantity } from '@/ui/format';
import { orNotFound, requireSession } from '@/ui/session';
import { PaymentStatusBadge } from '@/ui/status-badge';
import { DataTable } from '@/ui/table';
import { collectInvoiceAction } from './actions';
import { CreditNoteForm } from './credit-note-form';

export const metadata: Metadata = { title: 'Invoice' };

export default async function InvoicePage({ params }: PageProps<'/invoices/[invoiceId]'>) {
  const { invoiceId } = await params;
  const { deps, call } = await requireSession();
  const invoice = await orNotFound(
    (async () => getInvoice(deps, call, parseId(invoiceId, 'Invoice')))(),
  );
  return (
    <>
      <div className="page-header">
        <h1>{invoice.number ?? 'Draft invoice'}</h1>
        <PaymentStatusBadge status={invoice.paymentStatus} />
      </div>
      {invoice.status === 'void' && (
        <p className="alert">
          This invoice was voided
          {invoice.voidedAt && ` on ${formatDate(invoice.voidedAt)}`}: {invoice.voidReason}
        </p>
      )}
      <div className="card">
        <dl className="facts">
          <div>
            <dt>Customer</dt>
            <dd>
              <Link href={`/customers/${invoice.customerId}`}>{invoice.customerName}</Link>
            </dd>
          </div>
          <div>
            <dt>Plan</dt>
            <dd>
              {invoice.planName} (version {invoice.planVersion})
            </dd>
          </div>
          <div>
            <dt>Period (UTC)</dt>
            <dd>
              {formatDate(invoice.periodStart)} to {formatDate(invoice.periodEnd)}
            </dd>
          </div>
          {invoice.finalizedAt && (
            <div>
              <dt>Issued</dt>
              <dd>{formatDate(invoice.finalizedAt)}</dd>
            </div>
          )}
          {invoice.dueAt && (
            <div>
              <dt>Due</dt>
              <dd>{formatDate(invoice.dueAt)}</dd>
            </div>
          )}
        </dl>
        <DataTable label="Invoice lines">
          <thead>
            <tr>
              <th scope="col">Description</th>
              <th scope="col" className="number">
                Quantity
              </th>
              <th scope="col" className="number">
                Amount
              </th>
            </tr>
          </thead>
          <tbody>
            {invoice.lines.map((line) => (
              <tr key={line.id}>
                <th scope="row">
                  {line.description}
                  <LineDetails line={line} invoice={invoice} />
                </th>
                <td className="number">
                  {line.quantity === null
                    ? ''
                    : `${formatQuantity(line.quantity)} ${line.unit ?? ''}`}
                </td>
                <td className="number">{formatMoney(line.amountMinor, invoice.currency)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" colSpan={2}>
                Total
              </th>
              <td className="number">{formatMoney(invoice.totalMinor, invoice.currency)}</td>
            </tr>
            {invoice.status === 'finalized' && <SettlementRows invoice={invoice} />}
          </tfoot>
        </DataTable>
        <p className="muted small">Amounts exclude tax. This demo does not calculate taxes.</p>
      </div>
      {invoice.status === 'finalized' && (
        <section className="card" aria-labelledby="payments-heading">
          <h2 id="payments-heading">Payments</h2>
          <PaymentPanel invoice={invoice} now={deps.now()} />
          {can(call.actor, 'invoices:write') &&
            invoice.outstandingMinor > 0n &&
            invoice.paymentStatus !== 'processing' && (
              <ActionButton
                action={collectInvoiceAction.bind(null, invoice.id)}
                label={`Collect ${formatMoney(invoice.outstandingMinor, invoice.currency)} now`}
                pendingLabel="Collecting…"
              />
            )}
        </section>
      )}
      {invoice.status === 'finalized' && (
        <CreditNotes
          invoice={invoice}
          canIssue={can(call.actor, 'invoices:write') && invoice.paymentStatus !== 'processing'}
        />
      )}
    </>
  );
}

/** How the total was settled. The amounts always add up to what is outstanding. */
function SettlementRows({ invoice }: { invoice: Invoice }) {
  const rows: [string, bigint][] = [
    ['Credited', -invoice.creditedMinor],
    ['Paid from customer balance', -invoice.fromBalanceMinor],
    ['Paid', -invoice.paidMinor],
    ['Moved to customer balance', invoice.toBalanceMinor],
  ];
  return (
    <>
      {rows
        .filter(([, amount]) => amount !== 0n)
        .map(([label, amount]) => (
          <tr key={label}>
            <td colSpan={2}>{label}</td>
            <td className="number">{formatMoney(amount, invoice.currency)}</td>
          </tr>
        ))}
      <tr>
        <th scope="row" colSpan={2}>
          Outstanding
        </th>
        <td className="number">{formatMoney(invoice.outstandingMinor, invoice.currency)}</td>
      </tr>
    </>
  );
}

function CreditNotes({ invoice, canIssue }: { invoice: Invoice; canIssue: boolean }) {
  const credited = new Map<string, bigint>();
  for (const { invoiceLineId, amountMinor } of invoice.creditNotes.flatMap((note) => note.lines)) {
    credited.set(invoiceLineId, (credited.get(invoiceLineId) ?? 0n) + amountMinor);
  }
  const creditable = invoice.lines
    .map((line) => ({ line, left: line.amountMinor - (credited.get(line.id) ?? 0n) }))
    .filter(({ left }) => left > 0n);
  const key = randomUUID();
  return (
    <section className="card" aria-labelledby="credits-heading">
      <h2 id="credits-heading">Credit notes</h2>
      {invoice.creditNotes.length === 0 ? (
        <p className="muted">None. A credit note corrects this invoice without changing it.</p>
      ) : (
        <DataTable label="Credit notes">
          <thead>
            <tr>
              <th scope="col">Number</th>
              <th scope="col">Issued (UTC)</th>
              <th scope="col">Reason</th>
              <th scope="col" className="number">
                Amount
              </th>
            </tr>
          </thead>
          <tbody>
            {invoice.creditNotes.map((note) => (
              <tr key={note.id}>
                <th scope="row">{note.number}</th>
                <td>{formatDate(note.issuedAt)}</td>
                <td>{note.reason}</td>
                <td className="number">{formatMoney(note.totalMinor, invoice.currency)}</td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      )}
      {canIssue && creditable.length > 0 && (
        <CreditNoteForm
          key={key}
          idempotencyKey={key}
          invoiceId={invoice.id}
          currency={invoice.currency}
          lines={creditable.map(({ line, left }) => ({
            id: line.id,
            label: [line.description, coverage(line, invoice)].filter(Boolean).join(', '),
            available: formatMoney(left, invoice.currency),
          }))}
        />
      )}
    </section>
  );
}

const ATTEMPT_LABELS = { pending: 'Processing', succeeded: 'Succeeded', failed: 'Failed' } as const;

function PaymentPanel({ invoice, now }: { invoice: Invoice; now: Date }) {
  return (
    <>
      {invoice.payments.length === 0 ? (
        <p className="muted">No payment has been attempted yet.</p>
      ) : (
        <DataTable label="Payment attempts">
          <thead>
            <tr>
              <th scope="col">Attempt</th>
              <th scope="col">Started (UTC)</th>
              <th scope="col">Result</th>
              <th scope="col" className="number">
                Amount
              </th>
            </tr>
          </thead>
          <tbody>
            {invoice.payments.map((payment) => (
              <tr key={payment.id}>
                <th scope="row">{payment.attemptNumber}</th>
                <td>{formatDate(payment.createdAt)}</td>
                <td>
                  {ATTEMPT_LABELS[payment.status]}
                  {payment.failureCode && (
                    <span className="muted"> ({payment.failureCode.replaceAll('_', ' ')})</span>
                  )}
                </td>
                <td className="number">{formatMoney(payment.amountMinor, invoice.currency)}</td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      )}
      {invoice.nextPaymentAttemptAt && (
        <p className="muted small">
          {invoice.nextPaymentAttemptAt > now
            ? `Next automatic attempt: ${formatDate(invoice.nextPaymentAttemptAt)}.`
            : 'Due now. It is collected automatically once the customer has a payment method.'}
        </p>
      )}
    </>
  );
}

/** The plan and dates of a line that covers only part of the period, after a plan change. */
function coverage(line: InvoiceLine, invoice: Invoice): string | null {
  if (line.serviceStart <= invoice.periodStart && line.serviceEnd >= invoice.periodEnd) return null;
  return `${line.planName}, ${formatDate(line.serviceStart)} to ${formatDate(line.serviceEnd)}`;
}

function LineDetails({ line, invoice }: { line: InvoiceLine; invoice: Invoice }) {
  const { currency } = invoice;
  const { proratedFromMinor, tiers, lateQuantity } = line.details;
  const covered = coverage(line, invoice);
  return (
    <div className="muted small">
      {covered && <div>{covered}</div>}
      {proratedFromMinor && (
        <div>Prorated from {formatMoney(BigInt(proratedFromMinor), currency)} per period</div>
      )}
      {tiers?.map((tier) => (
        <div key={tier.from}>
          {formatQuantity(tier.quantity)} at {formatMinorDecimal(tier.unitAmount, currency)}
          {tier.flatAmount !== '0' && ` + ${formatMoney(BigInt(tier.flatAmount), currency)}`}
        </div>
      ))}
      {lateQuantity && (
        <div>Includes {formatQuantity(lateQuantity)} reported late for an earlier period</div>
      )}
    </div>
  );
}
