import type { Metadata } from 'next';
import Link from 'next/link';
import { can } from '@/domain/access';
import { formatMinorDecimal, formatMoney } from '@/domain/money/money';
import { parseId } from '@/server/http/json';
import { getInvoice, type Invoice, type InvoiceLine } from '@/server/invoicing/invoices';
import { ActionButton } from '@/ui/action-button';
import { formatDate, formatQuantity } from '@/ui/format';
import { orNotFound, requireSession } from '@/ui/session';
import { PaymentStatusBadge } from '@/ui/status-badge';
import { DataTable } from '@/ui/table';
import { collectInvoiceAction } from './actions';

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
    </>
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

function LineDetails({ line, invoice }: { line: InvoiceLine; invoice: Invoice }) {
  const { currency } = invoice;
  const { proratedFromMinor, tiers, lateQuantity } = line.details;
  const coversPart = line.serviceStart > invoice.periodStart || line.serviceEnd < invoice.periodEnd;
  return (
    <div className="muted small">
      {coversPart && (
        <div>
          {line.planName}, {formatDate(line.serviceStart)} to {formatDate(line.serviceEnd)}
        </div>
      )}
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
