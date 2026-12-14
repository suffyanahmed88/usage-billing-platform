import type { ReactNode } from 'react';
import { formatMinorDecimal, formatMoney } from '@/domain/money/money';
import type { InvoiceDetails, InvoiceLine } from '@/server/invoicing/invoice-queries';
import { formatDate, formatQuantity } from '../format';
import { DataTable } from '../table';

/** The invoice itself: facts, lines and how it was settled. `children` adds facts at the start. */
export function InvoiceDocument({
  invoice,
  children,
}: {
  invoice: InvoiceDetails;
  children?: ReactNode;
}) {
  return (
    <div className="card">
      <dl className="facts">
        {children}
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
  );
}

/** How the total was settled. The amounts always add up to what is outstanding. */
function SettlementRows({ invoice }: { invoice: InvoiceDetails }) {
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

/** The plan and dates of a line that covers only part of the period, after a plan change. */
export function coverage(line: InvoiceLine, invoice: InvoiceDetails): string | null {
  if (line.serviceStart <= invoice.periodStart && line.serviceEnd >= invoice.periodEnd) return null;
  return `${line.planName}, ${formatDate(line.serviceStart)} to ${formatDate(line.serviceEnd)}`;
}

function LineDetails({ line, invoice }: { line: InvoiceLine; invoice: InvoiceDetails }) {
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
