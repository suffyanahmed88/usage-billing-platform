import type { Metadata, Route } from 'next';
import Link from 'next/link';
import { can } from '@/domain/access';
import { formatMoney, parseCurrency } from '@/domain/money/money';
import {
  listPaymentReviews,
  type PaymentReview,
  type ReviewReason,
} from '@/server/payments/reviews';
import { getRevenueReport, type CurrencyReport, type InvoiceSum } from '@/server/reporting/revenue';
import { ActionButton } from '@/ui/action-button';
import { formatDate, formatMonth } from '@/ui/format';
import { requireSession } from '@/ui/session';
import { DataTable } from '@/ui/table';
import { resolveReviewAction } from './actions';

export const metadata: Metadata = { title: 'Revenue' };

export default async function RevenuePage() {
  const { deps, call } = await requireSession();
  const [reports, reviews] = await Promise.all([
    getRevenueReport(deps, call),
    listPaymentReviews(deps, call),
  ]);
  return (
    <>
      <div className="page-header">
        <h1>Revenue</h1>
      </div>
      {reviews.length > 0 && (
        <Reviews reviews={reviews} canResolve={can(call.actor, 'invoices:write')} />
      )}
      {reports.length === 0 && (
        <p className="card empty muted">Figures appear with the first subscription.</p>
      )}
      {reports.map((report) => (
        <CurrencyFigures key={report.currency} report={report} />
      ))}
    </>
  );
}

function CurrencyFigures({ report }: { report: CurrencyReport }) {
  const { currency } = report;
  const headingId = `figures-${currency}`;
  const invoices = ({ invoices: count }: InvoiceSum) =>
    `${count} ${count === 1 ? 'invoice' : 'invoices'}`;
  return (
    <section className="card" aria-labelledby={headingId}>
      <h2 id={headingId}>{currency}</h2>
      <dl className="facts">
        <Figure
          label="Monthly recurring revenue"
          value={formatMoney(report.mrrMinor, currency)}
          note={`Fixed fees of ${report.activeSubscriptions} active ${report.activeSubscriptions === 1 ? 'subscription' : 'subscriptions'}`}
        />
        <Figure
          label="Outstanding"
          value={formatMoney(report.outstanding.amountMinor, currency)}
          note={`Still to be paid on ${invoices(report.outstanding)}`}
        />
        <Figure
          label="Failed payments"
          value={formatMoney(report.failedPayments.amountMinor, currency)}
          note={`Part of outstanding, ${invoices(report.failedPayments)}`}
        />
      </dl>
      <DataTable label={`Usage revenue and credits in ${currency} by month`}>
        <thead>
          <tr>
            <th scope="col">Month (UTC)</th>
            <th scope="col" className="number">
              Usage revenue
            </th>
            <th scope="col" className="number">
              Credits
            </th>
          </tr>
        </thead>
        <tbody>
          {report.months.map(({ month, usageRevenueMinor, creditedMinor }) => (
            <tr key={month}>
              <th scope="row">{formatMonth(month)}</th>
              <td className="number">{formatMoney(usageRevenueMinor, currency)}</td>
              <td className="number">{formatMoney(creditedMinor, currency)}</td>
            </tr>
          ))}
        </tbody>
      </DataTable>
      <p className="muted small">
        Usage revenue counts usage on invoices issued in that month, before credits. Credits count
        in the month of the credit note, for fees and usage.
      </p>
    </section>
  );
}

function Figure({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd className="figure">{value}</dd>
      <dd className="muted small">{note}</dd>
    </div>
  );
}

const REASONS: Record<ReviewReason, string> = {
  amount_mismatch: 'The provider collected a different amount than we asked for.',
  other_payment: 'Another payment of this invoice succeeded or is still in progress.',
  invoice_not_open: 'The invoice was voided before the payment succeeded.',
};

function Reviews({ reviews, canResolve }: { reviews: PaymentReview[]; canResolve: boolean }) {
  return (
    <section className="card" aria-labelledby="reviews-heading">
      <h2 id="reviews-heading">Payments that need a decision</h2>
      <p>
        The provider reports these payments as successful, but they were not applied. Check them at
        the provider and refund there if needed. Marking one as settled moves no money.
      </p>
      <DataTable label="List of payments that need a decision">
        <thead>
          <tr>
            <th scope="col">Invoice</th>
            <th scope="col">Customer</th>
            <th scope="col">Why</th>
            <th scope="col">Reported (UTC)</th>
            <th scope="col" className="number">
              Amount
            </th>
            {canResolve && <th scope="col">Action</th>}
          </tr>
        </thead>
        <tbody>
          {reviews.map((review) => (
            <tr key={review.attemptId}>
              <th scope="row">
                <Link href={`/invoices/${review.invoiceId}` as Route}>{review.invoiceNumber}</Link>
              </th>
              <td>{review.customerName}</td>
              <td>{REASONS[review.reason]}</td>
              <td>{formatDate(review.createdAt)}</td>
              <td className="number">{formatReported(review)}</td>
              {canResolve && (
                <td>
                  <ActionButton
                    action={resolveReviewAction.bind(null, review.attemptId)}
                    label="Mark as settled"
                    pendingLabel="Saving…"
                    secondary
                  />
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </DataTable>
    </section>
  );
}

/** A wrong currency is one of the things that can be reported, so it may be one we do not support. */
function formatReported({ reportedAmountMinor, reportedCurrency }: PaymentReview): string {
  try {
    return formatMoney(reportedAmountMinor, parseCurrency(reportedCurrency));
  } catch {
    return `${reportedAmountMinor} ${reportedCurrency} (minor units)`;
  }
}
