-- Up Migration

-- A customer's identity at a payment provider and the payment method to charge. Only the provider's
-- opaque references are stored: no card number, expiry date or other card details.
create table payment_accounts (
  organization_id uuid not null,
  customer_id uuid not null,
  provider text not null check (provider in ('fake', 'stripe')),
  provider_customer_id text not null,
  payment_method_id text,
  -- The setup that saved the method. IDs are UUIDv7, so a late event cannot replace a newer method.
  payment_method_setup_id uuid,
  payment_method_saved_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (organization_id, customer_id, provider),
  foreign key (organization_id, customer_id) references customers (organization_id, id),
  unique (provider, provider_customer_id),
  check ((payment_method_id is null) = (payment_method_setup_id is null)),
  check ((payment_method_id is null) = (payment_method_saved_at is null))
);
select enforce_tenant_isolation('payment_accounts');
grant select, insert, update on payment_accounts to billing_app;

-- One row per try to collect an invoice, written before the provider is called.
create table payment_attempts (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  invoice_id uuid not null,
  attempt_number integer not null check (attempt_number > 0),
  provider text not null check (provider in ('fake', 'stripe')),
  provider_customer_id text not null,
  payment_method_id text not null,
  idempotency_key uuid not null unique default gen_random_uuid(),
  provider_payment_id text,
  amount_minor bigint not null check (amount_minor between 1 and 9007199254740991),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  -- pending also covers "the provider did not answer": the outcome is looked up, never assumed.
  status text not null default 'pending' check (status in ('pending', 'succeeded', 'failed')),
  failure_code text,
  created_at timestamptz not null,
  settled_at timestamptz,
  check_count integer not null default 0,
  next_check_at timestamptz,
  foreign key (organization_id, invoice_id) references invoices (organization_id, id),
  unique (organization_id, id),
  unique (invoice_id, attempt_number),
  unique (provider, provider_payment_id),
  check ((status = 'pending') = (settled_at is null)),
  check ((status = 'pending') = (next_check_at is not null)),
  check ((status = 'failed') = (failure_code is not null))
);
-- The guarantee against double charging: one invoice has at most one attempt that has taken money or
-- still might.
create unique index payment_attempts_one_live_per_invoice
  on payment_attempts (invoice_id) where status in ('pending', 'succeeded');
create index payment_attempts_invoice_idx on payment_attempts (organization_id, invoice_id);
create index payment_attempts_check_idx on payment_attempts (next_check_at) where status = 'pending';
select enforce_tenant_isolation('payment_attempts');
grant select, insert on payment_attempts to billing_app;
grant update (provider_payment_id, status, failure_code, settled_at, check_count, next_check_at)
  on payment_attempts to billing_app;

create function guard_payment_attempt() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if not exists (
      select 1 from invoices where id = new.invoice_id and status = 'finalized' for share
    ) then
      raise exception 'only a finalized invoice can be paid' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  if tg_op = 'DELETE' or old.status = 'succeeded'
    or (new.invoice_id, new.amount_minor, new.currency, new.provider, new.idempotency_key)
      is distinct from
       (old.invoice_id, old.amount_minor, old.currency, old.provider, old.idempotency_key)
    or (old.provider_payment_id is not null
      and new.provider_payment_id is distinct from old.provider_payment_id) then
    raise exception 'payment attempt % cannot be changed this way', old.id
      using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger payment_attempts_guard before insert or update or delete on payment_attempts
  for each row execute function guard_payment_attempt();

-- When to try next. This is a schedule, kept apart from the invoice because the invoice is frozen.
create table invoice_collections (
  organization_id uuid not null,
  invoice_id uuid not null primary key,
  failed_attempts integer not null default 0 check (failed_attempts >= 0),
  next_attempt_at timestamptz,
  foreign key (organization_id, invoice_id) references invoices (organization_id, id)
);
create index invoice_collections_due_idx
  on invoice_collections (next_attempt_at) where next_attempt_at is not null;
create index invoice_collections_org_idx on invoice_collections (organization_id);
select enforce_tenant_isolation('invoice_collections');
grant select, insert, update on invoice_collections to billing_app;
insert into invoice_collections (organization_id, invoice_id, next_attempt_at)
  select organization_id, id, now() from invoices where status = 'finalized' and total_minor > 0;

-- Processed webhook events. A repeated event ID is skipped. The payload is not kept because it can
-- contain personal data. Only the system role uses this table: events arrive before a tenant is known.
create table webhook_events (
  provider text not null,
  event_id text not null,
  type text not null,
  object_id text not null,
  outcome text not null check (outcome in ('received', 'applied', 'ignored', 'needs_review')),
  received_at timestamptz not null,
  primary key (provider, event_id)
);

-- Whether an invoice is paid is always derived from its payments, never stored on the invoice.
create view invoice_balances with (security_invoker = true) as
select
  i.organization_id,
  i.id as invoice_id,
  i.customer_id,
  coalesce(p.paid_minor, 0)::bigint as paid_minor,
  case when i.status = 'finalized' then i.total_minor - coalesce(p.paid_minor, 0) else 0 end::bigint
    as outstanding_minor,
  case
    when i.status <> 'finalized' then i.status
    when i.total_minor <= coalesce(p.paid_minor, 0) then 'paid'
    when p.has_pending then 'processing'
    when p.has_failed then 'payment_failed'
    else 'unpaid'
  end as payment_status
from invoices i
left join lateral (
  select
    sum(a.amount_minor) filter (where a.status = 'succeeded') as paid_minor,
    bool_or(a.status = 'pending') as has_pending,
    bool_or(a.status = 'failed') as has_failed
  from payment_attempts a
  where a.organization_id = i.organization_id and a.invoice_id = i.id
) p on true;
grant select on invoice_balances to billing_app;

-- As before, with one more rule: an invoice with a live payment cannot be voided.
create or replace function guard_invoice_change() returns trigger language plpgsql as $$
declare
  void_columns constant text[] := array['status', 'voided_at', 'void_reason'];
begin
  if tg_op = 'DELETE' then
    if old.status <> 'draft' then
      raise exception 'invoice % is % and cannot be deleted', old.id, old.status
        using errcode = 'restrict_violation';
    end if;
    return old;
  end if;

  if old.status = 'draft' and new.status in ('draft', 'finalized') then
    if new.status = 'finalized' and new.total_minor <> (
      select coalesce(sum(amount_minor), 0) from invoice_lines where invoice_id = new.id
    ) then
      raise exception 'invoice % total does not match its lines', new.id
        using errcode = 'check_violation';
    end if;
    return new;
  end if;

  if old.status = 'finalized' and new.status = 'void'
    and to_jsonb(new) - void_columns = to_jsonb(old) - void_columns
    and not exists (
      select 1 from payment_attempts
      where invoice_id = old.id and status in ('pending', 'succeeded')
    ) then
    return new;
  end if;

  raise exception 'invoice % is % and cannot be changed', old.id, old.status
    using errcode = 'restrict_violation';
end $$;
