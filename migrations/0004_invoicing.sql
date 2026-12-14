-- Up Migration

-- One row per organisation and document type. Taking a number updates the row inside the transaction
-- that issues the document: a rollback returns the number, and concurrent transactions wait.
create table document_counters (
  organization_id uuid not null references organizations,
  kind text not null check (kind in ('invoice')),
  last_value bigint not null check (last_value > 0),
  primary key (organization_id, kind)
);
select enforce_tenant_isolation('document_counters');
grant select, insert, update on document_counters to billing_app;

create table invoices (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  customer_id uuid not null,
  subscription_id uuid not null,
  plan_version_id uuid not null,
  status text not null default 'draft' check (status in ('draft', 'finalized', 'void')),
  sequence bigint,
  number text,
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  -- At most 2^53 - 1, so amounts stay exact as JSON numbers.
  total_minor bigint not null check (total_minor between 0 and 9007199254740991),
  period_start timestamptz not null,
  period_end timestamptz not null check (period_end > period_start),
  created_at timestamptz not null default now(),
  finalized_at timestamptz,
  due_at timestamptz,
  voided_at timestamptz,
  void_reason text check (length(void_reason) between 1 and 500),
  foreign key (organization_id, customer_id) references customers (organization_id, id),
  foreign key (organization_id, subscription_id) references subscriptions (organization_id, id),
  foreign key (organization_id, plan_version_id) references plan_versions (organization_id, id),
  unique (organization_id, id),
  unique (organization_id, sequence),
  -- The backstop that makes generating an invoice twice impossible.
  unique (organization_id, subscription_id, period_start),
  check ((status = 'draft') = (number is null)),
  check ((number is null) = (sequence is null)),
  check ((number is null) = (finalized_at is null)),
  check ((status = 'void') = (voided_at is not null and void_reason is not null))
);
create index invoices_customer_idx on invoices (organization_id, customer_id, id desc);
create index invoices_plan_version_idx on invoices (organization_id, plan_version_id);
-- Serves the cross-tenant scan for drafts that a crash left behind.
create index invoices_draft_idx on invoices (created_at) where status = 'draft';
select enforce_tenant_isolation('invoices');
grant select, insert, update on invoices to billing_app;

create table invoice_lines (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  invoice_id uuid not null,
  position smallint not null,
  kind text not null check (kind in ('flat', 'usage')),
  description text not null,
  price_id uuid not null,
  meter_id uuid,
  service_start timestamptz not null,
  service_end timestamptz not null,
  quantity numeric(38, 6),
  amount_minor bigint not null,
  details jsonb not null default '{}',
  foreign key (organization_id, invoice_id) references invoices (organization_id, id),
  foreign key (organization_id, price_id) references prices (organization_id, id),
  foreign key (organization_id, meter_id) references meters (organization_id, id),
  unique (invoice_id, position)
);
create index invoice_lines_invoice_idx on invoice_lines (organization_id, invoice_id);
select enforce_tenant_isolation('invoice_lines');
grant select, insert on invoice_lines to billing_app;

-- Finalised invoices are frozen for every database role. The only change allowed afterwards is voiding,
-- which keeps the number and all amounts.
create function guard_invoice_change() returns trigger language plpgsql as $$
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
    and to_jsonb(new) - void_columns = to_jsonb(old) - void_columns then
    return new;
  end if;

  raise exception 'invoice % is % and cannot be changed', old.id, old.status
    using errcode = 'restrict_violation';
end $$;
create trigger invoices_guard before update or delete on invoices
  for each row execute function guard_invoice_change();

create function guard_invoice_line_change() returns trigger language plpgsql as $$
declare
  parent_status text;
begin
  -- The lock makes a concurrent finalisation wait, so a line cannot slip in while it happens.
  select status into parent_status from invoices
    where id = case tg_op when 'INSERT' then new.invoice_id else old.invoice_id end
    for share;
  if parent_status <> 'draft' or (tg_op = 'UPDATE' and new.invoice_id <> old.invoice_id) then
    raise exception 'lines of a % invoice cannot be changed', parent_status
      using errcode = 'restrict_violation';
  end if;
  return case tg_op when 'DELETE' then old else new end;
end $$;
create trigger invoice_lines_guard before insert or update or delete on invoice_lines
  for each row execute function guard_invoice_line_change();
