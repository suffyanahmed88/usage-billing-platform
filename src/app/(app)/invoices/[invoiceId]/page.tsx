import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import Link from 'next/link';
import { can } from '@/domain/access';
import { formatMoney } from '@/domain/money/money';
import { parseId } from '@/server/http/json';
import { getInvoice, type Invoice } from '@/server/invoicing/invoice-queries';
import { ActionButton } from '@/ui/action-button';
import { CreditNoteTable } from '@/ui/billing/credit-note-table';
import { coverage, InvoiceDocument } from '@/ui/billing/invoice-document';
import { PaymentHistory } from '@/ui/billing/payment-history';
import { formatDate } from '@/ui/format';
import { orNotFound, requireSession } from '@/ui/session';
import { PaymentStatusBadge } from '@/ui/status-badge';
import { collectInvoiceAction, issueCreditNoteAction } from './actions';
import { CreditNoteForm } from './credit-note-form';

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
      <InvoiceDocument invoice={invoice}>
        <div>
          <dt>Customer</dt>
          <dd>
            <Link href={`/customers/${invoice.customerId}`}>{invoice.customerName}</Link>
          </dd>
        </div>
      </InvoiceDocument>
      {invoice.status === 'finalized' && (
        <section className="card" aria-labelledby="payments-heading">
          <h2 id="payments-heading">Payments</h2>
          <PaymentHistory invoice={invoice} payments={invoice.payments} now={deps.now()} />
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
      {invoice.status === 'finalized' && (
        <CreditNotes
          invoice={invoice}
          canIssue={can(call.actor, 'invoices:write') && invoice.paymentStatus !== 'processing'}
        />
      )}
    </>
  );
}

function CreditNotes({ invoice, canIssue }: { invoice: Invoice; canIssue: boolean }) {
  const credited = new Map<string, bigint>();
  for (const { invoiceLineId, amountMinor } of invoice.creditNotes.flatMap((note) => note.lines)) {
    credited.set(invoiceLineId, (credited.get(invoiceLineId) ?? 0n) + amountMinor);
  }
  const creditable = invoice.lines
    .map((line) => ({ line, left: line.amountMinor - (credited.get(line.id) ?? 0n) }))
    .filter(({ left }) => left > 0n);
  return (
    <section className="card" aria-labelledby="credits-heading">
      <h2 id="credits-heading">Credit notes</h2>
      {invoice.creditNotes.length === 0 ? (
        <p className="muted">None. A credit note corrects this invoice without changing it.</p>
      ) : (
        <CreditNoteTable invoice={invoice} />
      )}
      {canIssue && creditable.length > 0 && (
        <CreditNoteForm
          // Starts empty again after a credit note was issued, but not after an error.
          key={invoice.creditNotes.length}
          // The idempotency key comes with the page, so sending the form twice issues one credit note.
          action={issueCreditNoteAction.bind(null, invoice.id, randomUUID())}
          currency={invoice.currency}
          lines={creditable.map(({ line, left }) => ({
            id: line.id,
            label: [line.description, coverage(line, invoice)].filter(Boolean).join(', '),
            available: formatMoney(left, invoice.currency),
          }))}
        />
      )}
    </section>
  );
}
