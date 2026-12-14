import type { PaymentStatus } from '@/server/invoicing/invoices';

const LABELS: Record<PaymentStatus, string> = {
  draft: 'Draft',
  void: 'Void',
  unpaid: 'Unpaid',
  processing: 'Processing',
  payment_failed: 'Payment failed',
  paid: 'Paid',
};

export function PaymentStatusBadge({ status }: { status: PaymentStatus }) {
  return (
    <span className="badge" data-status={status}>
      {LABELS[status]}
    </span>
  );
}
