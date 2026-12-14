# Architecture

This document describes what exists today. Planned work is in the [README roadmap](../README.md#roadmap).
Decisions with real alternatives are in [docs/adr](adr).

## Overview

```mermaid
flowchart LR
  client["Customer's backend"] -- "API key: usage events" --> web
  browser["Business user"] -- "session cookie" --> web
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
  customers ||--o{ subscriptions : has
  plan_versions ||--o{ subscriptions : "applies to"
  customers ||--o{ usage_events : generates
  meters ||--o{ usage_events : measures
  subscriptions ||--o{ invoices : "billed by"
  invoices ||--|{ invoice_lines : contains
  organizations ||--o| document_counters : "numbers invoices"
```

Rules that the database enforces, whatever the application does:

| Rule                                                  | Mechanism                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------- |
| Rows are visible only to their organisation           | Row-level security on every tenant table                      |
| A row cannot reference another organisation's row     | Foreign keys that include `organization_id`                   |
| Published plan versions and their prices never change | Triggers                                                      |
| One usage event per client event ID                   | Primary key `(organization_id, event_id)`                     |
| One active subscription per customer                  | Partial unique index                                          |
| One invoice per subscription and period               | Unique key `(organization_id, subscription_id, period_start)` |
| Finalised invoices are frozen and match their lines   | Triggers on `invoices` and `invoice_lines`                    |
| Usage events and the audit log are append-only        | The application role has no update or delete grant            |

## Tenant isolation

`withTenant(db, organizationId, work)` opens a transaction, stores the organisation in a transaction-local setting
and switches to the `billing_app` role. The policies compare every row with that setting. Both settings end with
the transaction, so pooled connections cannot carry them over. The organisation always comes from the session or
API key, never from request input.

Five lookups run outside a tenant because the tenant is not known yet: sign-in, session, API key, due subscriptions
and abandoned drafts. [ADR 0001](adr/0001-sql-first-data-layer-with-row-level-security.md) covers the trade-offs.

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
short transaction, so the counter is not locked while usage is summed. Voided invoices keep their number.

Lock order is always customer, subscription, invoice, counter.

## Billing rules

| Topic         | Rule                                                                                                                         |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Money         | Integer minor units plus currency. Unit prices are exact decimals in minor units (12 places)                                 |
| Rounding      | Once per invoice line, half away from zero. The total is the sum of the lines                                                |
| Timezone      | All periods are in UTC                                                                                                       |
| Periods       | Half-open `[start, end)`. An event exactly at `end` belongs to the next period                                               |
| Month ends    | Boundaries come from the original start date: 31 Jan, 28 or 29 Feb, 31 Mar. 29 Feb yearly: 28 Feb, then 29 Feb in leap years |
| Arrears       | Fixed fees and usage are both invoiced when the period ends                                                                  |
| Tiers         | Graduated. Upper bounds are inclusive. A tier's flat amount applies once usage enters that tier                              |
| Zero usage    | Costs nothing and appears as a line                                                                                          |
| Grace time    | A period closes 60 minutes after it ends, so delayed events still count                                                      |
| Late events   | Events for a closed period are billed in the open period, at its prices, and shown as late on the invoice                    |
| Rejected time | Events older than 35 days, or more than 5 minutes in the future                                                              |
| Cancellation  | Takes effect at the end of the current period. Later usage is stored but not billed                                          |
| Event retries | Same ID and content: `duplicate`. Same ID, other content: `event_id_conflict`, original kept                                 |

## Limits and defaults

| Resource             | Limit                                                                                |
| -------------------- | ------------------------------------------------------------------------------------ |
| Request body         | 64 KB; 512 KB for usage ingestion                                                    |
| Events per request   | 500                                                                                  |
| Ingestion rate       | 600 requests per minute per API key (`INGEST_RATE_LIMIT`)                            |
| Sign-in attempts     | 10 per email address in 15 minutes (`SIGN_IN_RATE_LIMIT`)                            |
| Page size            | 25 by default, 100 at most, keyset pagination                                        |
| Prices / tiers       | 20 prices per plan version, 20 tiers per price                                       |
| Postgres pool        | 10 connections per process (`DATABASE_POOL_MAX`)                                     |
| Postgres timeouts    | 5 s to connect, 15 s per statement, 15 s idle in a transaction                       |
| Redis timeouts (web) | 3 s to connect, 2 s per command, one retry                                           |
| Worker               | 5 jobs at once; one sweep per minute queues at most 500 subscriptions and 500 drafts |
| Job retries          | 5 attempts, exponential backoff from 2 s with 50% jitter                             |
| Job history          | 1,000 completed (24 h) and 1,000 failed (7 days)                                     |
| Catch-up per job     | 24 periods of one subscription                                                       |
| Worker shutdown      | Waits up to 25 s for running jobs                                                    |
| Session lifetime     | 7 days                                                                               |

These are starting values, not measured optima. Usage is summed by Postgres, so the application receives one row per
meter. `EXPLAIN` on 300,000 synthetic events confirmed that the sum uses `usage_events_billing_idx`.

If Redis is down, ingestion continues without a rate limit, because lost usage is lost revenue. Sign-in fails,
because unlimited password guessing is worse than a short outage.

## Operations

- **Configuration** is validated at startup. Outside development and test, both processes exit if a database or Redis
  password is missing or is the development default. An unset `APP_ENV` counts as production.
- **Health:** `/api/health/live` checks only the process. `/api/health/ready` checks Postgres and Redis.
- **Logs** are JSON lines with a request or job ID, which the audit log also stores. Error responses include the ID.
  Request bodies, headers, query strings and database error details are not logged.
- **Migrations only roll forward.** Each file runs in its own transaction, so a failed one leaves no partial change.
  Release schema changes in compatible steps (add, deploy, remove), so that the previous version of the app still runs
  against the new schema. Undo a bad migration with a new one.
- **CORS:** no cross-origin browser access is allowed, so no CORS headers are sent. Cookie-authenticated writes
  must also carry our own `Origin`.

## Trade-offs to know about

- **Late usage is billed at the open period's prices and tiers.** Recalculating the closed period would be more exact,
  but needs correction documents, which are planned together with credit notes.
- **Billing in arrears** keeps an invoice a pure function of period, prices and usage. Businesses that want fixed
  fees in advance are not served yet.
- **`usage_events` is one unpartitioned table without retention.** Global uniqueness of event IDs depends on it. Large
  volumes would need partitioning by time and a defined window for detecting duplicates.
- **Plan changes fit without rework:** charges are computed for a period and a price list, so a mid-period change can
  call the same function once per segment.
