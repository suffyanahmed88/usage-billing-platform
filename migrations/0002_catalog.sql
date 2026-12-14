-- Up Migration

-- Foreign keys between tenant tables include organization_id, so a row can never reference data of
-- another organisation. That is why each table also has unique (organization_id, id).
create table meters (
  id uuid primary key default uuidv7(),
  organization_id uuid not null references organizations,
  key text not null check (key ~ '^[a-z][a-z0-9_]{0,62}$'),
  name text not null check (length(name) between 1 and 100),
  unit text not null check (length(unit) between 1 and 30),
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, key)
);
select enforce_tenant_isolation('meters');
grant select, insert on meters to billing_app;

create table plans (
  id uuid primary key default uuidv7(),
  organization_id uuid not null references organizations,
  name text not null check (length(name) between 1 and 100),
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, name)
);
select enforce_tenant_isolation('plans');
grant select, insert, update on plans to billing_app;

create table plan_versions (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  plan_id uuid not null,
  version integer not null check (version > 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  billing_interval text not null check (billing_interval in ('month', 'year')),
  published_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (organization_id, plan_id) references plans (organization_id, id),
  unique (organization_id, id),
  unique (plan_id, version)
);
create index plan_versions_plan_idx on plan_versions (organization_id, plan_id, version desc);
select enforce_tenant_isolation('plan_versions');
grant select, insert, update on plan_versions to billing_app;

create table prices (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  plan_version_id uuid not null,
  meter_id uuid,
  position smallint not null,
  name text not null check (length(name) between 1 and 100),
  pricing jsonb not null,
  foreign key (organization_id, plan_version_id) references plan_versions (organization_id, id),
  foreign key (organization_id, meter_id) references meters (organization_id, id),
  unique (organization_id, id),
  unique (plan_version_id, position),
  -- One price per meter in a version, so a unit of usage can never be billed twice.
  unique (plan_version_id, meter_id),
  check (pricing ->> 'model' in ('flat', 'per_unit', 'graduated')),
  check ((pricing ->> 'model' = 'flat') = (meter_id is null))
);
create index prices_meter_idx on prices (organization_id, meter_id);
select enforce_tenant_isolation('prices');
grant select, insert on prices to billing_app;

-- A published version and its prices never change. These triggers apply to every role.
create function reject_published_version_change() returns trigger language plpgsql as $$
begin
  if old.published_at is not null then
    raise exception 'plan version % is published and cannot be changed', old.id
      using errcode = 'restrict_violation';
  end if;
  return case tg_op when 'DELETE' then old else new end;
end $$;
create trigger plan_versions_immutable before update or delete on plan_versions
  for each row execute function reject_published_version_change();

create function reject_published_price_change() returns trigger language plpgsql as $$
declare
  published timestamptz;
begin
  -- The lock makes a concurrent publish wait, so a price cannot slip in while it happens.
  select published_at into published from plan_versions
    where id = case tg_op when 'INSERT' then new.plan_version_id else old.plan_version_id end
    for share;
  if published is not null or (tg_op = 'UPDATE' and new.plan_version_id <> old.plan_version_id) then
    raise exception 'prices of a published plan version cannot be changed'
      using errcode = 'restrict_violation';
  end if;
  return case tg_op when 'DELETE' then old else new end;
end $$;
create trigger prices_immutable before insert or update or delete on prices
  for each row execute function reject_published_price_change();
