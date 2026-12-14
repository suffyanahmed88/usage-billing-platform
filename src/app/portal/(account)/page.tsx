import type { Metadata, Route } from 'next';
import Link from 'next/link';
import { formatMoney } from '@/domain/money/money';
import { validate } from '@/server/http/json';
import { pageRequestSchema } from '@/server/pagination';
import { getPortalOverview } from '@/server/portal/portal-queries';
import { ActionButton } from '@/ui/action-button';
import { InvoiceTable } from '@/ui/billing/invoice-table';
import { UsagePanel } from '@/ui/billing/usage-panel';
import { formatDate } from '@/ui/format';
import { requirePortalSession } from '@/ui/portal-session';
import { orNotFound } from '@/ui/session';
import { startPortalPaymentSetupAction } from '../actions';

export const metadata: Metadata = { title: 'Your account' };

export default async function PortalPage({ searchParams }: PageProps<'/portal'>) {
  const { cursor } = await searchParams;
  const { deps, session } = await requirePortalSession();
  const { usage, balances, paymentMethodSavedAt, invoices } = await orNotFound(
    (async () => getPortalOverview(deps, session, validate(pageRequestSchema, { cursor })))(),
  );
  return (
    <>
      <div className="page-header">
        <h1>{session.customerName}</h1>
      </div>
      <section className="card" aria-labelledby="usage-heading">
        <h2 id="usage-heading">Current usage</h2>
        {usage ? (
          <UsagePanel usage={usage} />
        ) : (
          <p className="muted">You have no active subscription.</p>
        )}
      </section>
      <section className="card" aria-labelledby="payment-heading">
        <h2 id="payment-heading">Payment</h2>
        <p>
          {paymentMethodSavedAt
            ? `A payment method was saved on ${formatDate(paymentMethodSavedAt)}. Invoices are charged to it automatically.`
            : 'No payment method is saved, so invoices cannot be collected yet.'}
        </p>
        <ActionButton
          action={startPortalPaymentSetupAction}
          label={paymentMethodSavedAt ? 'Replace payment method' : 'Add payment method'}
          pendingLabel="Opening…"
          secondary
        />
        <p className="muted small">
          You enter the details on our payment provider&apos;s page. Afterwards it can take a minute
          until they are used here.
        </p>
        {balances.map(({ currency, amountMinor }) => (
          <p key={currency}>
            You have a balance of {formatMoney(amountMinor, currency)}. It is used for your next
            invoices before anything is charged.
          </p>
        ))}
      </section>
      <section className="card" aria-labelledby="invoices-heading">
        <h2 id="invoices-heading">Invoices</h2>
        <InvoiceTable
          invoices={invoices.items}
          linkTo={(id) => `/portal/invoices/${id}` as Route}
        />
        {invoices.nextCursor && (
          <Link href={`/portal?cursor=${invoices.nextCursor}`}>Older invoices</Link>
        )}
      </section>
    </>
  );
}
