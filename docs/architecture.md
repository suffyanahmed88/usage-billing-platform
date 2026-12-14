# Architecture

This document describes what exists today. Planned work is in the [README roadmap](../README.md#roadmap).
Decisions with real alternatives are in [docs/adr](adr).

## Overview

```mermaid
flowchart LR
  client["Customer's backend"] -- "API key: usage events" --> web
  browser["Business user"] -- "session cookie" --> web
  customer["Customer"] -- "portal session cookie" --> web
  subgraph app["One codebase, two processes"]
    web["Web: Next.js pages and /api/v1"]
    worker["Worker: BullMQ"]
    services["src/server: services"]
    domain["src/domain: pure billing rules"]
    web --> services
    worker --> services
    services --> domain
  end
  services --> pg[("PostgreSQL: source of truth")]
  services <-- "charges, signed webhooks" --> provider["Payment provider: fake or Stripe test mode"]
  web -- "rate limits" --> redis[("Redis")]
  worker -- "job queue" --> redis
```

| Layer               | Responsibility                                                 | May import            |
| ------------------- | -------------------------------------------------------------- | --------------------- |
| `src/domain`        | Money, prices, rating, periods, late-event rules, permissions  | `zod` only            |
| `src/server`        | Transactions, queries, authorisation, audit log, HTTP wrappers | domain                |
| `src/worker`        | Queue and schedule                                             | server, domain        |
| `src/app`, `src/ui` | Pages, server actions, thin route handlers                     | everything below them |

ESLint enforces the direction of these imports. Pages call services directly instead of calling the HTTP API,
and permissions are checked inside the services, so both paths follow the same rules.

## Data model

```mermaid
erDiagram
  organizations ||--o{ memberships : has
  users ||--o{ memberships : has
  memberships ||--o{ sessions : "signed in as"
  organizations ||--o{ api_keys : owns
  organizations ||--o{ audit_log : records
  organizations ||--o{ meters : defines
  organizations ||--o{ plans : defines
  plans ||--|{ plan_versions : "versioned as"
  plan_versions ||--|{ prices : contains
  meters |o--o{ prices : "priced by"
  organizations ||--o{ customers : bills
  customers ||--o{ portal_sign_in_links : "signs in with"
  customers ||--o{ portal_sessions : "signed in as"
  customers ||--o{ subscriptions : has
  plan_versions ||--o{ subscriptions : "applies to"
  subscriptions ||--o{ subscription_plan_changes : records
  customers ||--o{ usage_events : generates
  meters ||--o{ usage_events : measures
  subscriptions ||--o{ invoices : "billed by"
  invoices ||--|{ invoice_lines : contains
  organizations ||--o| document_counters : "numbers invoices"
  customers ||--o{ payment_accounts : "known to provider as"
  invoices ||--o| invoice_collections : "retry schedule"
  invoices ||--o{ payment_attempts : "collected by"
  payment_attempts ||--o| payment_reviews : "needs a decision"
  invoices ||--o{ credit_notes : "corrected by"
  credit_notes ||--|{ credit_note_lines : contains
  invoice_lines ||--o{ credit_note_lines : "credited by"
  customers ||--o{ customer_balance_entries : "balance from"
```

Rules that the database enforces, whatever the application does:

| Rule                                                                                | Mechanism                                                     |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| The portal role reads one customer and writes nothing                               | Second role with its own policies and column grants           |
| Rows are visible only to their organisation                                         | Row-level security on every tenant table                      |
| A row cannot reference another organisation's row                                   | Foreign keys that include `organization_id`                   |
| Published plan versions and their prices never change                               | Triggers                                                      |
| One usage event per client event ID                                                 | Primary key `(organization_id, event_id)`                     |
| One active subscription per customer                                                | Partial unique index                                          |
| One invoice per subscription and period                                             | Unique key `(organization_id, subscription_id, period_start)` |
| Finalised invoices are frozen and match their lines                                 | Triggers on `invoices` and `invoice_lines`                    |
| Credits never exceed an invoice line, and a credit note equals the sum of its lines | Triggers                                                      |
| Credit notes and balance entries never change, and a balance is never negative      | Triggers                                                      |
| A payment attempt collects exactly the outstanding amount                           | Trigger                                                       |
| One live payment attempt per invoice                                                | Partial unique index                                          |
| Successful payments never change; a paid invoice cannot be voided                   | Triggers                                                      |
| A webhook event is applied once                                                     | Primary key `(provider, event_id)`                            |
| Usage events, plan changes and the audit log are append-only                        | The application role has no update or delete grant            |

## Tenant isolation

`withTenant(db, organizationId, work)` opens a transaction, stores the organisation in a transaction-local setting
and switches to the `billing_app` role. The policies compare every row with that setting. Both settings end with
the transaction, so pooled connections cannot carry them over. The organisation always comes from the session or
API key, never from request input.

A few queries run outside a tenant because the tenant is not known yet: sign-in for staff and customers, session and API key lookups, the
worker's four scans for due work, and the record of received webhook events. A webhook is verified first, and its changes
are then made inside the tenant that we stored with the charge at the provider. [ADR 0001](adr/0001-sql-first-data-layer-with-row-level-security.md) covers the trade-offs.

### Customers within a tenant

The customer portal reads through `withCustomer`, which switches to a second role, `billing_portal`. Its policies show one
customer of one organisation, in every table and also in queries without any filter:

- issued invoices with their lines, payments and credit notes, but no drafts
- the customer's own usage, balance and subscription
- only the plans and prices that this customer has or had, because others may have negotiated different ones

The role cannot write. The one change that customers can start, saving a payment method, has its own function outside this
role. Column grants hide what is internal: the reason for voiding an invoice, decline codes, external
IDs and everything that identifies the customer at the payment provider. It has no access to the audit log. The reason
on a credit note is visible, and the staff form says so.

Customers sign in with single-use links. [ADR 0005](adr/0005-customer-portal-access.md) explains how links are protected and
what remains of a token outside the application.

`EXPLAIN` with 100,000 synthetic events and 50,000 invoices confirmed that usage and invoice lists still use their
indexes under these policies.

## From usage to invoice

```mermaid
sequenceDiagram
  participant C as Client
  participant W as Web
  participant P as Postgres
  participant J as Worker
  C->>W: POST /api/v1/usage-events (up to 500)
  W->>P: lock customers FOR KEY SHARE, read usage_closed_through
  W->>P: insert events, skip known event IDs
  W-->>C: accepted / duplicate / rejected per event
  J->>P: sweep: which periods ended more than 60 minutes ago?
  J->>P: lock customer FOR UPDATE (waits for ingestion)
  J->>P: sum usage, insert draft, set usage_closed_through, advance period
  J->>P: second transaction: take number, finalise
```

**Closing is safe to run twice.** The customer lock admits one caller, and that caller advances the subscription in
the same transaction. Everyone else then finds nothing due.

**No event is lost at the boundary.** Ingestion holds a shared lock that conflicts with the lock of a closing
period. Either the close sees the event, or ingestion sees the new `usage_closed_through` and treats the event as
late. Ingestion requests do not block each other.

**Postgres is the source of truth, and Redis only distributes work.** The sweep asks Postgres what is due. If Redis
loses its data, the next sweep queues the same work again. If the process dies between drafting and finalising,
a later sweep finds the draft.

**Numbers have no gaps.** The per-organisation counter is updated in the transaction that finalises the invoice,
so a rollback returns the number. Finalisation within one organisation is therefore serialised. It is a separate
short transaction, so the counter is not locked while usage is summed. Voided invoices keep their number. Credit notes
have their own series with the same rule.

Lock order is always customer, subscription, invoice, counter.

## From invoice to payment

```mermaid
sequenceDiagram
  participant J as Worker or user
  participant P as Postgres
  participant V as Payment provider
  J->>P: lock invoice, insert pending attempt with idempotency key
  J->>V: create charge (moves no money)
  J->>P: store charge ID
  J->>V: confirm charge
  alt definite answer
    J->>P: succeeded or failed, schedule a retry if failed
  else timeout or crash
    Note over J,P: attempt stays pending and blocks other attempts
    J->>V: later: read the charge, continue from its real state
  end
  V-->>P: signed webhook, same function, any order, once per event ID
```

The payment status is never stored on the invoice. The view `invoice_balances` derives it, together with the
outstanding amount, from payments, credits and the customer's balance:

| Status           | Meaning                                                       |
| ---------------- | ------------------------------------------------------------- |
| `unpaid`         | Finalised, nothing attempted yet                              |
| `processing`     | An attempt has no known outcome. No other attempt can start   |
| `payment_failed` | The latest attempt failed. Automatic retries may still follow |
| `paid`           | Nothing is outstanding                                        |
| `credited`       | The whole invoice was credited                                |

**Retries after a decline** follow 1, 3, 5 and 7 days later, so there are at most five automatic attempts. After that
the invoice waits for a person or for a new payment method, which starts the schedule again. Owners and admins can
collect at any time.

**Provider downtime is not a decline.** It does not use up a retry. [ADR 0003](adr/0003-payments-without-double-charging.md)
explains the design and what it leaves open.

## Corrections

A credit note reduces what is owed on an invoice. What the customer has already paid beyond that goes to the customer's
balance, which pays later invoices when they are finalised. Nothing is refunded. Credits and payments both lock the
invoice, and a credit is refused while a payment is in progress, so a payment always collects the right amount.
[ADR 0004](adr/0004-credit-notes-and-customer-balance.md) explains the rules.

## Billing rules

| Topic         | Rule                                                                                                                                                                                                                                |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Money         | Integer minor units plus currency. Unit prices are exact decimals in minor units (12 places)                                                                                                                                        |
| Rounding      | Half away from zero, once per invoice line. The total is the sum of the lines. Proration: see below                                                                                                                                 |
| Timezone      | All periods are in UTC                                                                                                                                                                                                              |
| Periods       | Half-open `[start, end)`. An event exactly at `end` belongs to the next period                                                                                                                                                      |
| Month ends    | Boundaries come from the original start date: 31 Jan, 28 or 29 Feb, 31 Mar. 29 Feb yearly: 28 Feb, then 29 Feb in leap years                                                                                                        |
| Arrears       | Fixed fees and usage are both invoiced when the period ends                                                                                                                                                                         |
| Tiers         | Graduated: each unit at the price of its own tier. Volume: all units at the price of the tier the total reaches, so a total can drop at a boundary. Upper bounds are inclusive. A flat amount is charged for each tier that is used |
| Zero usage    | Costs nothing and appears as a line                                                                                                                                                                                                 |
| Grace time    | A period closes 60 minutes after it ends, so delayed events still count                                                                                                                                                             |
| Late events   | Events for a closed period are billed in the open period, at the prices that applied when it began, and shown as late on the invoice                                                                                                |
| Rejected time | Events older than 35 days, or more than 5 minutes in the future                                                                                                                                                                     |
| Plan changes  | Take effect immediately. Usage is billed at the prices that applied when it happened. Same currency and interval only, at most 10 per period                                                                                        |
| Cancellation  | Takes effect at the end of the current period. Later usage is stored but not billed                                                                                                                                                 |
| Event retries | Same ID and content: `duplicate`. Same ID, other content: `event_id_conflict`, original kept                                                                                                                                        |

### Proration

A plan change splits the open period into segments, and each segment produces its own invoice lines.

**Fixed fees** are split by exact elapsed time, in milliseconds. Rounding each share on its own could lose or add a
cent: three thirds of $1.00 would make $0.99. Instead, the cost from the start of the period is rounded at each
boundary, and a segment pays the difference between its two boundaries:

| Until         | Exact cost | Rounded | Share |
| ------------- | ---------- | ------- | ----- |
| 10 of 30 days | 33.33 ¢    | 33 ¢    | 33 ¢  |
| 20 of 30 days | 66.67 ¢    | 67 ¢    | 34 ¢  |
| 30 of 30 days | 100 ¢      | 100 ¢   | 33 ¢  |

Shares of the same fee always add up to exactly that fee. A property test checks this for random periods and splits.

**Usage** is not prorated. Each segment is rated on its own usage, its tiers start from zero, and tier bounds are not
shortened. A customer who moves between two plans with a free allowance gets both allowances in that period. Only staff
can change plans.

## Revenue figures

The revenue page shows each currency on its own. Amounts are never converted or added across currencies. All figures are
computed from the billing records when the page opens.

| Figure                    | Definition                                                                                                                                                     |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Monthly recurring revenue | Fixed fees of active subscriptions, now. A yearly fee counts with a twelfth, and the total is rounded once. Usage is not included                              |
| Outstanding               | What customers still owe on finalised invoices, now, including payments in progress                                                                            |
| Failed payments           | The part of "outstanding" whose last payment attempt failed, now. An invoice counts once, however often it was tried                                           |
| Usage revenue             | Usage lines of the invoices that were finalised in a month (UTC), before credits. Because billing is in arrears, this is usually the usage of the month before |
| Credits                   | All credit notes issued in a month (UTC), for fixed fees and usage                                                                                             |

How corrections affect them:

|                               | Recurring revenue                      | Outstanding and failed payments                                                          | Usage revenue                                                    | Credits                                              |
| ----------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------- |
| Plan change                   | The new fee counts at once and in full | Nothing until the invoice, which has prorated fees                                       | Nothing until the invoice, which has usage at both plans' prices | No effect                                            |
| Cancellation                  | Counts until the subscription ends     | No effect                                                                                | No effect                                                        | No effect                                            |
| Credit note                   | No effect                              | Reduced by what was still owed. A surplus becomes customer balance and is not shown here | No effect, also not on past months                               | Added to the month of the credit note                |
| Void invoice                  | No effect                              | Removed                                                                                  | Removed, also from a past month                                  | No effect. An invoice with credits cannot be voided  |
| Payment from customer balance | No effect                              | Reduced                                                                                  | No effect                                                        | No effect. The credit was counted when it was issued |

Drafts count nowhere. `tests/integration/revenue.test.ts` checks these rules against figures worked out by hand.

The same page lists payments that need a decision: the provider reports a success, but applying it could mean that money
moved twice or in the wrong amount. A person settles such a payment at the provider and then marks it as settled here.

## Limits and defaults

| Resource                | Limit                                                                                                                       |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Request body            | 64 KB; 512 KB for usage ingestion                                                                                           |
| Events per request      | 500                                                                                                                         |
| Ingestion rate          | 600 requests per minute per API key (`INGEST_RATE_LIMIT`)                                                                   |
| Sign-in attempts        | 10 per email address in 15 minutes (`SIGN_IN_RATE_LIMIT`)                                                                   |
| Portal links            | 5 requests per email address and 5 links per customer in 15 minutes (`PORTAL_LINK_RATE_LIMIT`)                              |
| Portal payment pages    | 10 per customer and hour                                                                                                    |
| Page size               | 25 by default, 100 at most, keyset pagination                                                                               |
| Prices / tiers          | 20 prices per plan version, 20 tiers per price                                                                              |
| Postgres pool           | 10 connections per process (`DATABASE_POOL_MAX`)                                                                            |
| Postgres timeouts       | 5 s to connect, 15 s per statement, 15 s idle in a transaction                                                              |
| Redis timeouts (web)    | 3 s to connect, 2 s per command, one retry                                                                                  |
| Worker                  | 5 jobs at once; one sweep per minute queues at most 500 items each of subscriptions, drafts, collections and payment checks |
| Collection attempts     | 5 automatic, 1, 3, 5 and 7 days apart                                                                                       |
| Payment checks          | After 2 minutes, doubling up to once an hour, until the provider answers                                                    |
| Stripe requests         | 10 s timeout, 2 retries with the same idempotency key                                                                       |
| Webhooks                | 256 KB body, signature at most 5 minutes old                                                                                |
| Job retries             | 5 attempts, exponential backoff from 2 s with 50% jitter                                                                    |
| Job history             | 1,000 completed (24 h) and 1,000 failed (7 days)                                                                            |
| Catch-up per job        | 24 periods of one subscription                                                                                              |
| Worker shutdown         | Waits up to 25 s for running jobs                                                                                           |
| Portal link lifetime    | 15 minutes, one use                                                                                                         |
| Portal session lifetime | 24 hours                                                                                                                    |
| Session lifetime        | 7 days                                                                                                                      |

These are starting values, not measured optima. Usage is summed by Postgres, so the application receives one row per
meter. `EXPLAIN` on 300,000 synthetic events confirmed that the sum uses `usage_events_billing_idx`,
and on 100,000 synthetic invoices that the scan for due collections uses its partial index.

If Redis is down, ingestion continues without a rate limit, because lost usage is lost revenue. Sign-in and requests for portal links
fail, because unlimited password guessing is worse than a short outage.

## Operations

- **Configuration** is validated at startup. Outside development and test, both processes exit if a database or Redis
  password is missing or is the development default, if no payment provider is chosen, or if the webhook secret is
  missing or is the development default. An unset `APP_ENV` counts as production. A live Stripe key is refused in every
  environment.
- **Health:** `/api/health/live` checks only the process. `/api/health/ready` checks Postgres and Redis.
- **Logs** are JSON lines with a request or job ID, which the audit log also stores. Error responses include the ID.
  Request bodies, headers, query strings and database error details are not logged.
- **Migrations only roll forward.** Each file runs in its own transaction, so a failed one leaves no partial change.
  Release schema changes in compatible steps (add, deploy, remove), so that the previous version of the app still runs
  against the new schema. Undo a bad migration with a new one.
- **CORS:** no cross-origin browser access is allowed, so no CORS headers are sent. Cookie-authenticated writes
  must also carry our own `Origin`.

## Trade-offs to know about

- **The revenue figures are computed, not stored**, so they cannot disagree with the invoices. The cost grows with the
  number of invoices: adding up what is outstanding took about 2 seconds for 50,000 synthetic invoices on a development
  laptop. Much larger tenants would need a stored summary.
- **Late usage is billed at the open period's prices and tiers.** Recalculating the closed period would be more exact,
  but would mean a credit note and a new charge whenever an event arrives late.
- **Billing in arrears** keeps an invoice a pure function of period, prices and usage. Businesses that want fixed
  fees in advance are not served yet.
- **`usage_events` is one unpartitioned table without retention.** Global uniqueness of event IDs depends on it. Large
  volumes would need partitioning by time and a defined window for detecting duplicates.
- **`webhook_events` has no retention yet.** It holds one small row per event, without the payload. Rows older than the
  provider's retry window could be deleted.
- **The plan history has one direction.** `subscriptions.plan_version_id` is the current plan, and each change records
  the plan it replaced. The plan at an earlier time is found by looking at the next change after it.
