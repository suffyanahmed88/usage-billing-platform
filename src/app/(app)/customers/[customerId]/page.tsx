import type { Metadata } from 'next';
import Link from 'next/link';
import { formatMoney } from '@/domain/money/money';
import { getCustomer } from '@/server/customers/customers';
import { parseId } from '@/server/http/json';
import { listInvoices, type InvoiceSummary } from '@/server/invoicing/invoices';
import { getCurrentUsage, type CurrentUsage } from '@/server/usage/summary';
import { formatDate, formatQuantity } from '@/ui/format';
import { orNotFound, requireSession } from '@/ui/session';
import { DataTable } from '@/ui/table';

export const metadata: Metadata = { title: 'Customer' };

const INVOICES_SHOWN = 24;

export default async function CustomerPage({ params }: PageProps<'/customers/[customerId]'>) {
  const { customerId } = await params;
  const { deps, call } = await requireSession();
  const customer = await orNotFound(
    (async () => getCustomer(deps, call, parseId(customerId, 'Customer')))(),
  );
  const [usage, invoices] = await Promise.all([
    getCurrentUsage(deps, call, customer.id),
    listInvoices(deps, call, { customerId: customer.id, limit: INVOICES_SHOWN }),
  ]);
  return (
    <>
      <div className="page-header">
        <div>
          <h1>{customer.name}</h1>
          <p className="muted small">
            <code>{customer.externalId}</code>
            {customer.email && ` · ${customer.email}`}
          </p>
        </div>
      </div>
      <section className="card" aria-labelledby="usage-heading">
        <h2 id="usage-heading">Current usage</h2>
        {usage ? (
          <UsagePanel usage={usage} />
        ) : (
          <p className="muted">This customer has no active subscription.</p>
        )}
      </section>
      <section className="card" aria-labelledby="invoices-heading">
        <h2 id="invoices-heading">Invoices</h2>
        <InvoiceTable invoices={invoices.items} />
        {invoices.nextCursor && (
          <p className="muted small">Showing the latest {INVOICES_SHOWN} invoices.</p>
        )}
      </section>
    </>
  );
}

function UsagePanel({ usage }: { usage: CurrentUsage }) {
  return (
    <>
      <dl className="facts">
        <div>
          <dt>Plan</dt>
          <dd>
            {usage.planName} (version {usage.planVersion})
          </dd>
        </div>
        <div>
          <dt>Period (UTC)</dt>
          <dd>
            {formatDate(usage.periodStart)} to {formatDate(usage.periodEnd)}
          </dd>
        </div>
        {usage.endsAt && (
          <div>
            <dt>Cancelled, ends</dt>
            <dd>{formatDate(usage.endsAt)}</dd>
          </div>
        )}
      </dl>
      <DataTable label="Estimated charges for the current period">
        <thead>
          <tr>
            <th scope="col">Charge</th>
            <th scope="col" className="number">
              Quantity
            </th>
            <th scope="col" className="number">
              Amount so far
            </th>
          </tr>
        </thead>
        <tbody>
          {usage.lines.map((line) => (
            <tr key={line.priceId}>
              <th scope="row">{line.description}</th>
              <td className="number">
                {line.quantity === null
                  ? ''
                  : `${formatQuantity(line.quantity)} ${line.unit ?? ''}`}
              </td>
              <td className="number">{formatMoney(line.amountMinor, usage.currency)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" colSpan={2}>
              Estimated total
            </th>
            <td className="number">{formatMoney(usage.estimatedTotalMinor, usage.currency)}</td>
          </tr>
        </tfoot>
      </DataTable>
    </>
  );
}

function InvoiceTable({ invoices }: { invoices: InvoiceSummary[] }) {
  if (invoices.length === 0) {
    return <p className="muted">No invoices yet. The first one is issued when a period ends.</p>;
  }
  return (
    <DataTable label="Invoices">
      <thead>
        <tr>
          <th scope="col">Invoice</th>
          <th scope="col">Period (UTC)</th>
          <th scope="col">Status</th>
          <th scope="col" className="number">
            Total
          </th>
        </tr>
      </thead>
      <tbody>
        {invoices.map((invoice) => (
          <tr key={invoice.id}>
            <th scope="row">
              <Link href={`/invoices/${invoice.id}`}>{invoice.number ?? 'Draft'}</Link>
            </th>
            <td>
              {formatDate(invoice.periodStart)} to {formatDate(invoice.periodEnd)}
            </td>
            <td>
              <span className="badge" data-status={invoice.status}>
                {invoice.status}
              </span>
            </td>
            <td className="number">{formatMoney(invoice.totalMinor, invoice.currency)}</td>
          </tr>
        ))}
      </tbody>
    </DataTable>
  );
}
