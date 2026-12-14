import type { Metadata } from 'next';
import Link from 'next/link';
import { parseId } from '@/server/http/json';
import { getPortalInvoice } from '@/server/portal/portal-queries';
import { CreditNoteTable } from '@/ui/billing/credit-note-table';
import { InvoiceDocument } from '@/ui/billing/invoice-document';
import { PaymentHistory } from '@/ui/billing/payment-history';
import { formatDate } from '@/ui/format';
import { requirePortalSession } from '@/ui/portal-session';
import { orNotFound } from '@/ui/session';
import { PaymentStatusBadge } from '@/ui/status-badge';

export const metadata: Metadata = { title: 'Invoice' };

export default async function PortalInvoicePage({
  params,
}: PageProps<'/portal/invoices/[invoiceId]'>) {
  const { invoiceId } = await params;
  const { deps, session } = await requirePortalSession();
  const invoice = await orNotFound(
    (async () => getPortalInvoice(deps, session, parseId(invoiceId, 'Invoice')))(),
  );
  return (
    <>
      <div className="page-header">
        <h1>{invoice.number}</h1>
        <PaymentStatusBadge status={invoice.paymentStatus} />
      </div>
      {invoice.status === 'void' && (
        <p className="alert">
          This invoice was cancelled
          {invoice.voidedAt && ` on ${formatDate(invoice.voidedAt)}`}. You do not have to pay it.
        </p>
      )}
      <InvoiceDocument invoice={invoice} />
      {invoice.status === 'finalized' && (
        <section className="card" aria-labelledby="payments-heading">
          <h2 id="payments-heading">Payments</h2>
          <PaymentHistory invoice={invoice} payments={invoice.payments} now={deps.now()} />
        </section>
      )}
      {invoice.creditNotes.length > 0 && (
        <section className="card" aria-labelledby="credits-heading">
          <h2 id="credits-heading">Credit notes</h2>
          <CreditNoteTable invoice={invoice} />
        </section>
      )}
      <Link href="/portal">Back to your account</Link>
    </>
  );
}
