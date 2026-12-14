import type { Metadata, Route } from 'next';
import { can } from '@/domain/access';
import { formatMoney } from '@/domain/money/money';
import { listPlans } from '@/server/catalog/plans';
import type { AppDeps, CallContext } from '@/server/context';
import { getCustomer } from '@/server/customers/customers';
import { parseId } from '@/server/http/json';
import { getCustomerBalances } from '@/server/invoicing/customer-balance';
import { listInvoices } from '@/server/invoicing/invoice-queries';
import { getPaymentMethodStatus } from '@/server/payments/accounts';
import { getCurrentUsage, type CurrentUsage } from '@/server/usage/current-usage';
import { ActionButton } from '@/ui/action-button';
import { InvoiceTable } from '@/ui/billing/invoice-table';
import { UsagePanel } from '@/ui/billing/usage-panel';
import { formatDate } from '@/ui/format';
import { orNotFound, requireSession } from '@/ui/session';
import { changePlanAction, startPaymentSetupAction } from './actions';
import { ChangePlanForm } from './change-plan-form';

export const metadata: Metadata = { title: 'Customer' };

const INVOICES_SHOWN = 24;

export default async function CustomerPage({ params }: PageProps<'/customers/[customerId]'>) {
  const { customerId } = await params;
  const { deps, call } = await requireSession();
  const customer = await orNotFound(
    (async () => getCustomer(deps, call, parseId(customerId, 'Customer')))(),
  );
  const [usage, invoices, method, balances] = await Promise.all([
    getCurrentUsage(deps, call, customer.id),
    listInvoices(deps, call, { customerId: customer.id, limit: INVOICES_SHOWN }),
    getPaymentMethodStatus(deps, call, customer.id),
    getCustomerBalances(deps, call, customer.id),
  ]);
  const canWrite = can(call.actor, 'customers:write');
  const otherPlans = usage && canWrite ? await listPlansToChangeTo(deps, call, usage) : [];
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
        {usage && otherPlans.length > 0 && (
          <ChangePlanForm
            key={usage.plan.id}
            action={changePlanAction.bind(null, customer.id, usage.subscriptionId)}
            plans={otherPlans}
          />
        )}
      </section>
      <section className="card" aria-labelledby="payment-heading">
        <h2 id="payment-heading">Payment method</h2>
        <p>
          {method.savedAt
            ? `Saved on ${formatDate(method.savedAt)}. Invoices are charged automatically.`
            : 'None saved. Invoices cannot be collected yet.'}
        </p>
        {balances.map(({ currency, amountMinor }) => (
          <p key={currency}>
            Balance: {formatMoney(amountMinor, currency)}. It is used for the next invoices before
            anything is charged.
          </p>
        ))}
        {canWrite && (
          <ActionButton
            action={startPaymentSetupAction.bind(null, customer.id)}
            label={method.savedAt ? 'Replace payment method' : 'Add payment method'}
            pendingLabel="Opening the payment page…"
            secondary
          />
        )}
      </section>
      <section className="card" aria-labelledby="invoices-heading">
        <h2 id="invoices-heading">Invoices</h2>
        <InvoiceTable invoices={invoices.items} linkTo={(id) => `/invoices/${id}` as Route} />
        {invoices.nextCursor && (
          <p className="muted small">Showing the latest {INVOICES_SHOWN} invoices.</p>
        )}
      </section>
    </>
  );
}

/** The latest versions with the same currency and interval, which are the ones allowed. */
async function listPlansToChangeTo(deps: AppDeps, call: CallContext, usage: CurrentUsage) {
  const { items } = await listPlans(deps, call, { limit: 100 });
  return items
    .map((plan) => plan.latestVersion)
    .filter(
      (version) =>
        version.id !== usage.plan.id &&
        version.currency === usage.currency &&
        version.interval === usage.plan.interval,
    )
    .map(({ id, planName, version }) => ({
      versionId: id,
      label: `${planName} (version ${version})`,
    }));
}
