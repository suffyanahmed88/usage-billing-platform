import { authorize } from '@/domain/access';
import { parseCurrency, type Currency } from '@/domain/money/money';
import type { AppDeps, CallContext } from '../context';
import { withTenant, type TenantScope } from '../db/tenant';

export interface CustomerBalance {
  currency: Currency;
  amountMinor: bigint;
}

type BalanceInvoice = { id: string; customerId: string; currency: string };

/** What is still owed. Callers hold the invoice lock. */
export async function readOutstanding(scope: TenantScope, invoiceId: string): Promise<bigint> {
  const { outstanding_minor: outstanding } = await scope.tx
    .selectFrom('invoice_balances')
    .select('outstanding_minor')
    .where('organization_id', '=', scope.organizationId)
    .where('invoice_id', '=', invoiceId)
    .executeTakeFirstOrThrow();
  return outstanding ?? 0n;
}

/**
 * Call after recording a credit or a payment. If it was more than the invoice still needed, the surplus
 * goes to the customer's balance. Returns what is outstanding afterwards.
 */
export async function moveSurplusToBalance(
  scope: TenantScope,
  invoice: BalanceInvoice,
  source: { creditNoteId: string } | { paymentAttemptId: string },
  now: Date,
): Promise<bigint> {
  const outstanding = await readOutstanding(scope, invoice.id);
  if (outstanding >= 0n) return outstanding;
  await scope.tx
    .insertInto('customer_balance_entries')
    .values({
      ...entryFor(scope, invoice, now),
      amount_minor: -outstanding,
      credit_note_id: 'creditNoteId' in source ? source.creditNoteId : null,
      payment_attempt_id: 'paymentAttemptId' in source ? source.paymentAttemptId : null,
    })
    .execute();
  return 0n;
}

/**
 * Pays a newly finalised invoice from the customer's balance, as far as it goes. Returns what is left
 * to collect. The customer lock prevents two invoices from using the same balance.
 */
export async function useBalance(
  scope: TenantScope,
  invoice: BalanceInvoice & { totalMinor: bigint },
  now: Date,
): Promise<bigint> {
  const balances = await sumBalances(scope, invoice.customerId);
  const available = balances.find((row) => row.currency === invoice.currency)?.amountMinor ?? 0n;
  const used = available < invoice.totalMinor ? available : invoice.totalMinor;
  if (used > 0n) {
    await scope.tx
      .insertInto('customer_balance_entries')
      .values({ ...entryFor(scope, invoice, now), amount_minor: -used })
      .execute();
  }
  return invoice.totalMinor - used;
}

/** Non-zero balances, one per currency. */
export async function getCustomerBalances(
  deps: AppDeps,
  call: CallContext,
  customerId: string,
): Promise<CustomerBalance[]> {
  authorize(call.actor, 'invoices:read');
  return withTenant(deps.db, call.organizationId, (scope) => loadBalances(scope, customerId));
}

/** Also used by the customer portal, with its own narrower scope. */
export async function loadBalances(
  scope: TenantScope,
  customerId: string,
): Promise<CustomerBalance[]> {
  return (await sumBalances(scope, customerId))
    .filter((row) => row.amountMinor !== 0n)
    .map((row) => ({ ...row, currency: parseCurrency(row.currency) }));
}

async function sumBalances({ tx, organizationId }: TenantScope, customerId: string) {
  const rows = await tx
    .selectFrom('customer_balance_entries')
    .select((eb) => ['currency', eb.fn.sum<string>('amount_minor').as('amount')])
    .where('organization_id', '=', organizationId)
    .where('customer_id', '=', customerId)
    .groupBy('currency')
    .orderBy('currency')
    .execute();
  return rows.map(({ currency, amount }) => ({ currency, amountMinor: BigInt(amount) }));
}

const entryFor = (scope: TenantScope, invoice: BalanceInvoice, now: Date) => ({
  organization_id: scope.organizationId,
  customer_id: invoice.customerId,
  invoice_id: invoice.id,
  currency: invoice.currency,
  created_at: now,
});
