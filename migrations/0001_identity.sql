-- Up Migration

-- Tenant queries run as this role, which is subject to row-level security. It cannot log in; the
-- application switches to it per transaction (src/server/db/tenant.ts). Roles are shared by the whole
-- cluster, so it may already exist.
do $$
begin
  create role billing_app nologin;
exception when duplicate_object or unique_violation then
  null;
end $$;
grant billing_app to current_user;

-- Limits a table to the organisation of the current transaction. Without one, no rows match.
create function enforce_tenant_isolation(target regclass) returns void language plpgsql as $$
begin
  execute format('alter table %s enable row level security', target);
  execute format(
    'create policy tenant_isolation on %s to billing_app
       using (organization_id = nullif(current_setting(''app.organization_id'', true), '''')::uuid)
       with check (organization_id = nullif(current_setting(''app.organization_id'', true), '''')::uuid)',
    target
  );
end $$;

-- Identity tables are read before a tenant is known, so billing_app has no access to them.
create table organizations (
  id uuid primary key default uuidv7(),
  name text not null check (length(name) between 1 and 200),
  created_at timestamptz not null default now()
);

create table users (
  id uuid primary key default uuidv7(),
  email text not null unique check (email = lower(email) and length(email) <= 320),
  name text not null,
  password_hash text not null,
  created_at timestamptz not null default now()
);

create table memberships (
  organization_id uuid not null references organizations,
  user_id uuid not null references users,
  role text not null check (role in ('owner', 'admin', 'member')),
  created_at timestamptz not null default now(),
  primary key (organization_id, user_id)
);
create index memberships_user_idx on memberships (user_id);

-- Only a hash of the session token is stored. Removing a membership ends its sessions.
create table sessions (
  token_hash bytea primary key,
  organization_id uuid not null,
  user_id uuid not null,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  foreign key (organization_id, user_id) references memberships on delete cascade
);
create index sessions_membership_idx on sessions (organization_id, user_id);
create index sessions_expiry_idx on sessions (expires_at);

create table api_keys (
  id uuid primary key default uuidv7(),
  organization_id uuid not null references organizations,
  name text not null check (length(name) between 1 and 100),
  display_prefix text not null,
  key_hash bytea not null unique,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  unique (organization_id, id)
);
select enforce_tenant_isolation('api_keys');
grant select, insert on api_keys to billing_app;
grant update (last_used_at, revoked_at) on api_keys to billing_app;

-- Append-only: billing_app can insert and read, never change.
create table audit_log (
  id uuid primary key default uuidv7(),
  organization_id uuid not null references organizations,
  actor_type text not null check (actor_type in ('user', 'api_key', 'system')),
  actor_id text not null,
  action text not null,
  entity_type text not null,
  entity_id uuid not null,
  data jsonb not null default '{}',
  request_id text not null,
  created_at timestamptz not null default now()
);
create index audit_log_entity_idx on audit_log (organization_id, entity_type, entity_id, id);
select enforce_tenant_isolation('audit_log');
grant select, insert on audit_log to billing_app;
