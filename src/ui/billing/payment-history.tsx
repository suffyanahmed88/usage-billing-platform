import { formatMoney } from '@/domain/money/money';
import type { CustomerPayment, InvoiceDetails } from '@/server/invoicing/invoice-queries';
import { formatDate } from '../format';
import { DataTable } from '../table';

const ATTEMPT_LABELS = { pending: 'Processing', succeeded: 'Succeeded', failed: 'Failed' } as const;

export function PaymentHistory({
  invoice,
  payments,
  now,
}: {
  invoice: InvoiceDetails;
  /** `failureCode` is for staff only. The customer sees that a payment failed, not the code. */
  payments: (CustomerPayment & { failureCode?: string | null })[];
  now: Date;
}) {
  return (
    <>
      {payments.length === 0 ? (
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
            {payments.map((payment) => (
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
            : 'Due now. It is collected automatically once there is a payment method.'}
        </p>
      )}
    </>
  );
}
