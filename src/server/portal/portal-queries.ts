import type { AppDeps } from '../context';
import { withCustomer } from '../db/tenant';
import { loadBalances, type CustomerBalance } from '../invoicing/customer-balance';
import {
  loadInvoiceDetails,
  loadInvoices,
  type CustomerPayment,
  type InvoiceDetails,
  type InvoiceSummary,
} from '../invoicing/invoice-queries';
import type { Page, PageRequest } from '../pagination';
import { loadCurrentUsage, type CurrentUsage } from '../usage/current-usage';

/** Whose data may be read. It always comes from a portal session, never from request input. */
export interface PortalIdentity {
  organizationId: string;
  customerId: string;
}

export interface PortalOverview {
  usage: CurrentUsage | null;
  balances: CustomerBalance[];
  paymentMethodSavedAt: Date | null;
  invoices: Page<InvoiceSummary>;
}

export function getPortalOverview(
  deps: AppDeps,
  identity: PortalIdentity,
  page: PageRequest,
): Promise<PortalOverview> {
  const { customerId } = identity;
  return withCustomer(deps.db, identity, async (scope) => {
    const account = await scope.tx
      .selectFrom('payment_accounts')
      .select('payment_method_saved_at')
      .where('organization_id', '=', scope.organizationId)
      .where('customer_id', '=', customerId)
      .where('provider', '=', deps.payments.name)
      .executeTakeFirst();
    return {
      usage: await loadCurrentUsage(scope, customerId),
      balances: await loadBalances(scope, customerId),
      paymentMethodSavedAt: account?.payment_method_saved_at ?? null,
      invoices: await loadInvoices(scope, { ...page, customerId }),
    };
  });
}

export function getPortalInvoice(
  deps: AppDeps,
  identity: PortalIdentity,
  invoiceId: string,
): Promise<InvoiceDetails & { payments: CustomerPayment[] }> {
  return withCustomer(deps.db, identity, async (scope) => {
    const details = await loadInvoiceDetails(scope, invoiceId);
    const payments = await scope.tx
      .selectFrom('payment_attempts')
      .select([
        'id',
        'attempt_number as attemptNumber',
        'status',
        'amount_minor as amountMinor',
        'created_at as createdAt',
      ])
      .where('organization_id', '=', scope.organizationId)
      .where('invoice_id', '=', invoiceId)
      .orderBy('attempt_number')
      .execute();
    return {
      ...details,
      payments: payments.map((payment) => ({
        ...payment,
        status: payment.status as CustomerPayment['status'],
      })),
    };
  });
}
