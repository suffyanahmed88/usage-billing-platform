import type { Metadata } from 'next';
import Link from 'next/link';
import { formatMinorDecimal, formatMoney, type Currency } from '@/domain/money/money';
import { parseId } from '@/server/http/json';
import { getInvoice, type InvoiceLine } from '@/server/invoicing/invoices';
import { formatDate, formatQuantity } from '@/ui/format';
import { orNotFound, requireSession } from '@/ui/session';
import { DataTable } from '@/ui/table';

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
        <span className="badge" data-status={invoice.status}>
          {invoice.status}
        </span>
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
                  <LineDetails line={line} currency={invoice.currency} />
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
    </>
  );
}

function LineDetails({ line, currency }: { line: InvoiceLine; currency: Currency }) {
  const { tiers, lateQuantity } = line.details;
  return (
    <div className="muted small">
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
