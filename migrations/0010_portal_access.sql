-- Up Migration

-- Sign-in links and sessions of the customer portal. They are separate from staff sessions: neither kind
-- of token is ever looked up in the other table. Only hashes are stored.
create table portal_sign_in_links (
  token_hash bytea primary key,
  organization_id uuid not null,
  customer_id uuid not null,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  foreign key (organization_id, customer_id) references customers (organization_id, id)
);
create index portal_sign_in_links_customer_idx
  on portal_sign_in_links (organization_id, customer_id);
select enforce_tenant_isolation('portal_sign_in_links');

create table portal_sessions (
  token_hash bytea primary key,
  organization_id uuid not null,
  customer_id uuid not null,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  foreign key (organization_id, customer_id) references customers (organization_id, id)
);
create index portal_sessions_customer_idx on portal_sessions (organization_id, customer_id);
select enforce_tenant_isolation('portal_sessions');

-- Staff queries can create links and end sessions. They can neither create a session nor read a hash.
grant insert, delete on portal_sign_in_links to billing_app;
grant delete on portal_sessions to billing_app;
grant select (organization_id, customer_id, expires_at) on portal_sign_in_links, portal_sessions
  to billing_app;

-- Someone who asks for a link only gives an email address, so the lookup spans all organisations.
create index customers_email_idx on customers (lower(email)) where email is not null;

alter table audit_log
  drop constraint audit_log_actor_type_check,
  add constraint audit_log_actor_type_check
    check (actor_type in ('user', 'api_key', 'system', 'customer'));
