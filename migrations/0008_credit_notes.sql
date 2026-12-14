-- Up Migration

alter table document_counters
  drop constraint document_counters_kind_check,
  add constraint document_counters_kind_check check (kind in ('invoice', 'credit_note'));

-- A credit note corrects a finalised invoice, which itself never changes. It is issued in one step and
-- has no draft state.
create table credit_notes (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  invoice_id uuid not null,
  sequence bigint not null,
  number text not null,
  total_minor bigint not null check (total_minor between 1 and 9007199254740991),
  reason text not null check (length(reason) between 1 and 500),
  -- Chosen by the caller, so that a repeated request cannot issue a second credit note.
  idempotency_key uuid not null,
  issued_at timestamptz not null,
  foreign key (organization_id, invoice_id) references invoices (organization_id, id),
  unique (organization_id, id),
  unique (organization_id, sequence),
  constraint credit_notes_idempotency_key unique (organization_id, idempotency_key)
);
create index credit_notes_invoice_idx on credit_notes (organization_id, invoice_id);
select enforce_tenant_isolation('credit_notes');
grant select, insert on credit_notes to billing_app;

create table credit_note_lines (
  organization_id uuid not null,
  credit_note_id uuid not null,
  invoice_line_id uuid not null references invoice_lines,
  amount_minor bigint not null check (amount_minor > 0),
  primary key (credit_note_id, invoice_line_id),
  foreign key (organization_id, credit_note_id) references credit_notes (organization_id, id)
);
create index credit_note_lines_invoice_line_idx on credit_note_lines (invoice_line_id);
create index credit_note_lines_org_idx on credit_note_lines (organization_id);
select enforce_tenant_isolation('credit_note_lines');
grant select, insert on credit_note_lines to billing_app;

-- Money we hold for a customer. Positive entries add to the balance: a credit or a payment that was
-- more than the invoice still needed. Negative entries pay a later invoice. Every entry belongs to the
-- invoice it was taken from or used for.
create table customer_balance_entries (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  customer_id uuid not null,
  invoice_id uuid not null,
  currency text not null,
  amount_minor bigint not null check (amount_minor <> 0),
  credit_note_id uuid,
  payment_attempt_id uuid,
  created_at timestamptz not null,
  foreign key (organization_id, customer_id) references customers (organization_id, id),
  foreign key (organization_id, invoice_id) references invoices (organization_id, id),
  foreign key (organization_id, credit_note_id) references credit_notes (organization_id, id),
  foreign key (organization_id, payment_attempt_id) references payment_attempts (organization_id, id),
  check (num_nonnulls(credit_note_id, payment_attempt_id) = case when amount_minor > 0 then 1 else 0 end)
);
create index customer_balance_entries_customer_idx
  on customer_balance_entries (organization_id, customer_id, currency) include (amount_minor);
create index customer_balance_entries_invoice_idx
  on customer_balance_entries (organization_id, invoice_id);
select enforce_tenant_isolation('customer_balance_entries');
grant select, insert on customer_balance_entries to billing_app;

-- Outstanding = total - paid - credited + what was moved to the customer's balance (or minus what was
-- taken from it). It can never end up negative: any surplus belongs to the balance.
create or replace view invoice_balances with (security_invoker = true) as
select
  i.organization_id,
  i.id as invoice_id,
  i.customer_id,
  coalesce(p.paid_minor, 0)::bigint as paid_minor,
  case when i.status = 'finalized' then o.outstanding_minor else 0 end::bigint as outstanding_minor,
  case
    when i.status <> 'finalized' then i.status
    when c.credited_minor = i.total_minor and i.total_minor > 0 then 'credited'
    when o.outstanding_minor <= 0 then 'paid'
    when p.has_pending then 'processing'
    when p.has_failed then 'payment_failed'
    else 'unpaid'
  end as payment_status,
  c.credited_minor::bigint as credited_minor,
  e.from_balance_minor::bigint as from_balance_minor,
  e.to_balance_minor::bigint as to_balance_minor
from invoices i
cross join lateral (
  select
    coalesce(sum(a.amount_minor) filter (where a.status = 'succeeded'), 0) as paid_minor,
    bool_or(a.status = 'pending') as has_pending,
    bool_or(a.status = 'failed') as has_failed
  from payment_attempts a
  where a.organization_id = i.organization_id and a.invoice_id = i.id
) p
cross join lateral (
  select coalesce(sum(n.total_minor), 0) as credited_minor
  from credit_notes n
  where n.organization_id = i.organization_id and n.invoice_id = i.id
) c
cross join lateral (
  select
    coalesce(-sum(b.amount_minor) filter (where b.amount_minor < 0), 0) as from_balance_minor,
    coalesce(sum(b.amount_minor) filter (where b.amount_minor > 0), 0) as to_balance_minor
  from customer_balance_entries b
  where b.organization_id = i.organization_id and b.invoice_id = i.id
) e
cross join lateral (
  select i.total_minor - p.paid_minor - c.credited_minor - e.from_balance_minor + e.to_balance_minor
    as outstanding_minor
) o;

create function reject_change() returns trigger language plpgsql as $$
begin
  raise exception '% rows cannot be changed', tg_table_name using errcode = 'restrict_violation';
end $$;
create trigger credit_notes_frozen before update or delete on credit_notes
  for each row execute function reject_change();
create trigger credit_note_lines_frozen before update or delete on credit_note_lines
  for each row execute function reject_change();
create trigger customer_balance_entries_frozen before update or delete on customer_balance_entries
  for each row execute function reject_change();

create function guard_credit_note() returns trigger language plpgsql as $$
begin
  -- The lock makes a payment attempt that starts at the same time wait, and the other way round.
  perform 1 from invoices where id = new.invoice_id and status = 'finalized' for update;
  if not found then
    raise exception 'only a finalized invoice can be credited' using errcode = 'restrict_violation';
  end if;
  if exists (
    select 1 from payment_attempts where invoice_id = new.invoice_id and status = 'pending'
  ) then
    raise exception 'an invoice cannot be credited while a payment is in progress'
      using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger credit_notes_guard before insert on credit_notes
  for each row execute function guard_credit_note();

create function guard_credit_note_line() returns trigger language plpgsql as $$
declare
  line_amount bigint;
begin
  select l.amount_minor into line_amount
    from credit_notes n join invoice_lines l on l.invoice_id = n.invoice_id
    where n.id = new.credit_note_id and l.id = new.invoice_line_id;
  if not found then
    raise exception 'the line does not belong to the credited invoice'
      using errcode = 'restrict_violation';
  end if;
  if new.amount_minor + (
    select coalesce(sum(amount_minor), 0) from credit_note_lines
    where invoice_line_id = new.invoice_line_id
  ) > line_amount then
    raise exception 'credits for an invoice line cannot exceed its amount'
      using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger credit_note_lines_guard before insert on credit_note_lines
  for each row execute function guard_credit_note_line();

-- Checked at commit, when the note, its lines and the balance entry are all in place.
create function check_credit_note_total() returns trigger language plpgsql as $$
declare
  note credit_notes;
begin
  if tg_table_name = 'credit_notes' then
    note := new;
  else
    select * into note from credit_notes where id = new.credit_note_id;
  end if;
  if note.total_minor <> (
    select coalesce(sum(amount_minor), 0) from credit_note_lines where credit_note_id = note.id
  ) then
    raise exception 'credit note % total does not match its lines', note.id
      using errcode = 'check_violation';
  end if;
  if (select outstanding_minor from invoice_balances where invoice_id = note.invoice_id) < 0 then
    raise exception 'credit note % leaves a surplus that is not in the customer balance', note.id
      using errcode = 'check_violation';
  end if;
  return null;
end $$;
create constraint trigger credit_notes_total after insert on credit_notes
  deferrable initially deferred for each row execute function check_credit_note_total();
create constraint trigger credit_note_lines_total after insert on credit_note_lines
  deferrable initially deferred for each row execute function check_credit_note_total();

create function guard_balance_entry() returns trigger language plpgsql as $$
begin
  if not exists (
    select 1 from invoices
    where id = new.invoice_id and customer_id = new.customer_id and currency = new.currency
      and status = 'finalized'
  ) then
    raise exception 'a balance entry needs a finalized invoice of the same customer and currency'
      using errcode = 'restrict_violation';
  end if;
  if new.amount_minor < 0 then
    -- Two invoices must not spend the same balance. This lock mode does not block usage ingestion.
    perform 1 from customers where id = new.customer_id for no key update;
    if (
      select coalesce(sum(amount_minor), 0) from customer_balance_entries
      where organization_id = new.organization_id
        and customer_id = new.customer_id and currency = new.currency
    ) + new.amount_minor < 0 then
      raise exception 'a customer balance cannot become negative' using errcode = 'check_violation';
    end if;
  end if;
  return new;
end $$;
create trigger customer_balance_entries_guard before insert on customer_balance_entries
  for each row execute function guard_balance_entry();

-- As before, with one more rule: an attempt collects exactly what is outstanding.
create or replace function guard_payment_attempt() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    perform 1 from invoices where id = new.invoice_id and status = 'finalized' for update;
    if not found then
      raise exception 'only a finalized invoice can be paid' using errcode = 'restrict_violation';
    end if;
    if new.amount_minor is distinct from (
      select outstanding_minor from invoice_balances where invoice_id = new.invoice_id
    ) then
      raise exception 'a payment attempt must collect the outstanding amount'
        using errcode = 'check_violation';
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

-- As before, with one more rule: an invoice with credits or balance entries cannot be voided.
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
    )
    and not exists (select 1 from credit_notes where invoice_id = old.id)
    and not exists (select 1 from customer_balance_entries where invoice_id = old.id) then
    return new;
  end if;

  raise exception 'invoice % is % and cannot be changed', old.id, old.status
    using errcode = 'restrict_violation';
end $$;
