# ADR 0001: SQL-first data layer (Kysely, plain SQL migrations) with row-level security

Status: accepted

## Context

The correctness of this system depends on database features: row locks, partial unique indexes, triggers that
freeze invoices, exact `numeric` sums and tenant isolation. The query layer should make those easy to use and
easy to review.

## Decision

- **Kysely** builds typed queries over `pg`. SQL that does not fit the builder is written as SQL, with bound
  parameters. Table types are generated from the migrated database, and CI fails if they are out of date.
- **Migrations are plain SQL files**, run by node-pg-migrate.
- **Every tenant table has a row-level security policy.** Tenant work goes through `withTenant`, which opens a
  transaction, sets the organisation and switches to the restricted `billing_app` role. Services accept only the
  `TenantScope` type that `withTenant` creates. Queries also filter by organisation explicitly, and foreign keys
  include `organization_id`, so a row cannot point at another tenant's data.

## Alternatives

- **Prisma**: good tooling, but row locks, `on conflict` details, triggers and role switching would mostly be raw
  SQL beside a second schema language.
- **Drizzle**: a close alternative. Its schema is declared in TypeScript, while triggers, policies and grants still
  need SQL. Here the SQL files are the only source of truth.
- **Filtering in code only**: one forgotten `where` would leak data between customers' customers.

## Consequences

- The login role owns the tables and can bypass the policies. Cross-tenant work (session lookup, API-key lookup,
  finding due subscriptions) uses it directly, and there are few such queries. A stricter deployment would
  give each of these its own login role. SQL injection would defeat the role switch, so all values are bound.
- Every tenant operation is a transaction with one extra round trip to set the context.
