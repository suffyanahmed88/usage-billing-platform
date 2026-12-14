-- Up Migration

create table customers (
  id uuid primary key default uuidv7(),
  organization_id uuid not null references organizations,
  -- The organisation's own identifier, used in usage events.
  external_id text not null check (length(external_id) between 1 and 100),
  name text not null check (length(name) between 1 and 200),
  email text check (length(email) <= 320),
  -- End of the last invoiced period. Usage that happened before it is late. Closing a period updates
  -- this under FOR UPDATE, and ingestion reads it under FOR KEY SHARE, so no event can be missed.
  usage_closed_through timestamptz,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, external_id)
);
select enforce_tenant_isolation('customers');
grant select, insert, update on customers to billing_app;

create table subscriptions (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  customer_id uuid not null,
  plan_version_id uuid not null,
  status text not null default 'active' check (status in ('active', 'ended')),
  -- Period boundaries are always computed from the anchor and an index, never from each other.
  anchor timestamptz not null,
  period_index integer not null default 0 check (period_index >= 0),
  period_start timestamptz not null,
  period_end timestamptz not null check (period_end > period_start),
  -- Set by a cancellation. Always equal to a period boundary.
  ends_at timestamptz check (ends_at >= period_end),
  created_at timestamptz not null default now(),
  foreign key (organization_id, customer_id) references customers (organization_id, id),
  foreign key (organization_id, plan_version_id) references plan_versions (organization_id, id),
  unique (organization_id, id)
);
create unique index subscriptions_one_active_per_customer
  on subscriptions (organization_id, customer_id) where status = 'active';
create index subscriptions_customer_idx on subscriptions (organization_id, customer_id);
create index subscriptions_plan_version_idx on subscriptions (organization_id, plan_version_id);
-- Serves the cross-tenant scan for periods that are due to close.
create index subscriptions_due_idx on subscriptions (period_end) where status = 'active';
select enforce_tenant_isolation('subscriptions');
grant select, insert, update on subscriptions to billing_app;

create function require_published_plan_version() returns trigger language plpgsql as $$
begin
  if not exists (
    select 1 from plan_versions where id = new.plan_version_id and published_at is not null
  ) then
    raise exception 'plan version % is not published', new.plan_version_id
      using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger subscriptions_require_published before insert or update of plan_version_id
  on subscriptions for each row execute function require_published_plan_version();

-- The client's event ID is the key, which makes ingestion idempotent by construction.
create table usage_events (
  organization_id uuid not null,
  event_id text not null check (length(event_id) between 1 and 100),
  customer_id uuid not null,
  meter_id uuid not null,
  quantity numeric(20, 6) not null check (quantity >= 0),
  occurred_at timestamptz not null,
  received_at timestamptz not null,
  -- The instant that decides the billing period. Later than occurred_at only for late events.
  attributed_at timestamptz not null check (attributed_at >= occurred_at),
  primary key (organization_id, event_id),
  foreign key (organization_id, customer_id) references customers (organization_id, id),
  foreign key (organization_id, meter_id) references meters (organization_id, id)
);
-- Covers the aggregation for estimates and invoices, so it can be an index-only scan.
create index usage_events_billing_idx
  on usage_events (organization_id, customer_id, attributed_at)
  include (meter_id, quantity, occurred_at);
select enforce_tenant_isolation('usage_events');
-- Events are facts: billing_app can add them but not change or delete them.
grant select, insert on usage_events to billing_app;
