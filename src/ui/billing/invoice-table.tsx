import type { Route } from 'next';
import Link from 'next/link';
import { formatMoney } from '@/domain/money/money';
import type { InvoiceSummary } from '@/server/invoicing/invoice-queries';
import { formatDate } from '../format';
import { PaymentStatusBadge } from '../status-badge';
import { DataTable } from '../table';

export function InvoiceTable({
  invoices,
  linkTo,
}: {
  invoices: InvoiceSummary[];
  linkTo: (invoiceId: string) => Route;
}) {
  if (invoices.length === 0) {
    return <p className="muted">No invoices yet. The first one is issued when a period ends.</p>;
  }
  return (
    <DataTable label="List of invoices">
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
              <Link href={linkTo(invoice.id)}>{invoice.number ?? 'Draft'}</Link>
            </th>
            <td>
              {formatDate(invoice.periodStart)} to {formatDate(invoice.periodEnd)}
            </td>
            <td>
              <PaymentStatusBadge status={invoice.paymentStatus} />
            </td>
            <td className="number">{formatMoney(invoice.totalMinor, invoice.currency)}</td>
          </tr>
        ))}
      </tbody>
    </DataTable>
  );
}
