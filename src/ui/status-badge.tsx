import type { PaymentStatus } from '@/server/invoicing/invoice-queries';

const LABELS: Record<PaymentStatus, string> = {
  draft: 'Draft',
  void: 'Void',
  unpaid: 'Unpaid',
  processing: 'Processing',
  payment_failed: 'Payment failed',
  paid: 'Paid',
  credited: 'Credited',
};

export function PaymentStatusBadge({ status }: { status: PaymentStatus }) {
  return (
    <span className="badge" data-status={status}>
      {LABELS[status]}
    </span>
  );
}
