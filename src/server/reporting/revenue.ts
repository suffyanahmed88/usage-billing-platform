import { sql } from 'kysely';
import { authorize } from '@/domain/access';
import { CURRENCIES, type Currency } from '@/domain/money/money';
import { monthlyRecurring, recentMonths, type Month } from '@/domain/reporting/months';
import type { AppDeps, CallContext } from '../context';
import { withTenant, type TenantScope } from '../db/tenant';

const MONTHS_SHOWN = 6;

export interface InvoiceSum {
  amountMinor: bigint;
  invoices: number;
}

export interface CurrencyReport {
  currency: Currency;
  /** Now: the fixed fees of active subscriptions per month. */
  mrrMinor: bigint;
  activeSubscriptions: number;
  /** Now: what customers still have to pay. */
  outstanding: InvoiceSum;
  /** Now: the part of `outstanding` whose last payment attempt failed. */
  failedPayments: InvoiceSum;
  /** Newest first, without gaps. */
  months: { month: Month; usageRevenueMinor: bigint; creditedMinor: bigint }[];
}

/**
 * The figures of the revenue dashboard. docs/architecture.md defines each of them and says what plan
 * changes, credits and void invoices do to it. Currencies are never converted or added up.
 */
export async function getRevenueReport(
  deps: AppDeps,
  call: CallContext,
): Promise<CurrencyReport[]> {
  authorize(call.actor, 'invoices:read');
  const now = deps.now();
  const { since, months } = recentMonths(now, MONTHS_SHOWN);
  return withTenant(deps.db, call.organizationId, async (scope) => {
    const recurring = await sumFixedFees(scope, now);
    const open = await sumOpenInvoices(scope);
    const usage = await sumUsageRevenue(scope, since);
    const credits = await sumCredits(scope, since);

    const used = new Set([...recurring, ...open, ...usage, ...credits].map((row) => row.currency));
    return CURRENCIES.filter((currency) => used.has(currency)).map((currency) => {
      const fees = recurring.find((row) => row.currency === currency);
      const invoices = open.find((row) => row.currency === currency);
      const inMonth = (rows: MonthlySum[], month: Month) =>
        BigInt(rows.find((row) => row.currency === currency && row.month === month)?.amount ?? 0);
      return {
        currency,
        mrrMinor: monthlyRecurring({
          monthlyMinor: BigInt(fees?.monthly ?? 0),
          yearlyMinor: BigInt(fees?.yearly ?? 0),
        }),
        activeSubscriptions: fees?.subscriptions ?? 0,
        outstanding: {
          amountMinor: BigInt(invoices?.outstanding ?? 0),
          invoices: invoices?.outstandingCount ?? 0,
        },
        failedPayments: {
          amountMinor: BigInt(invoices?.failed ?? 0),
          invoices: invoices?.failedCount ?? 0,
        },
        months: months.map((month) => ({
          month,
          usageRevenueMinor: inMonth(usage, month),
          creditedMinor: inMonth(credits, month),
        })),
      };
    });
  });
}

// Sums are read as text, because a sum of bigints is a numeric in Postgres.

interface MonthlySum {
  currency: string;
  month: Month;
  amount: string;
}

async function sumFixedFees({ tx, organizationId }: TenantScope, now: Date) {
  const { rows } = await sql<{
    currency: string;
    monthly: string;
    yearly: string;
    subscriptions: number;
  }>`
    select v.currency,
           count(*)::int as subscriptions,
           coalesce(sum(f.amount) filter (where v.billing_interval = 'month'), 0)::text as monthly,
           coalesce(sum(f.amount) filter (where v.billing_interval = 'year'), 0)::text as yearly
    from subscriptions s
    join plan_versions v on v.organization_id = s.organization_id and v.id = s.plan_version_id
    cross join lateral (
      select coalesce(sum((p.pricing ->> 'amount')::bigint), 0) as amount
      from prices p
      where p.organization_id = s.organization_id
        and p.plan_version_id = v.id
        and p.pricing ->> 'model' = 'flat'
    ) f
    where s.organization_id = ${organizationId}
      and s.status = 'active'
      and (s.ends_at is null or s.ends_at > ${now})
    group by v.currency
  `.execute(tx);
  return rows;
}

async function sumOpenInvoices({ tx, organizationId }: TenantScope) {
  const { rows } = await sql<{
    currency: string;
    outstanding: string;
    outstandingCount: number;
    failed: string;
    failedCount: number;
  }>`
    select i.currency,
           sum(b.outstanding_minor)::text as outstanding,
           count(*)::int as "outstandingCount",
           coalesce(sum(b.outstanding_minor) filter (where b.payment_status = 'payment_failed'), 0)::text
             as failed,
           (count(*) filter (where b.payment_status = 'payment_failed'))::int as "failedCount"
    from invoices i
    join invoice_balances b on b.organization_id = i.organization_id and b.invoice_id = i.id
    where i.organization_id = ${organizationId}
      and i.status = 'finalized'
      and b.outstanding_minor > 0
    group by i.currency
  `.execute(tx);
  return rows;
}

async function sumUsageRevenue({ tx, organizationId }: TenantScope, since: Date) {
  const { rows } = await sql<MonthlySum>`
    select i.currency,
           to_char(i.finalized_at at time zone 'UTC', 'YYYY-MM') as month,
           sum(l.amount_minor)::text as amount
    from invoices i
    join invoice_lines l on l.organization_id = i.organization_id and l.invoice_id = i.id
    where i.organization_id = ${organizationId}
      and i.status = 'finalized'
      and i.finalized_at >= ${since}
      and l.kind = 'usage'
    group by 1, 2
  `.execute(tx);
  return rows;
}

async function sumCredits({ tx, organizationId }: TenantScope, since: Date) {
  const { rows } = await sql<MonthlySum>`
    select i.currency,
           to_char(n.issued_at at time zone 'UTC', 'YYYY-MM') as month,
           sum(n.total_minor)::text as amount
    from credit_notes n
    join invoices i on i.organization_id = n.organization_id and i.id = n.invoice_id
    where n.organization_id = ${organizationId}
      and n.issued_at >= ${since}
    group by 1, 2
  `.execute(tx);
  return rows;
}
