-- Up Migration

-- History of plan changes. `subscriptions.plan_version_id` is always the current plan. The plan at an
-- earlier instant is the `from` side of the first change after it.
create table subscription_plan_changes (
  organization_id uuid not null,
  subscription_id uuid not null,
  effective_at timestamptz not null,
  from_plan_version_id uuid not null,
  to_plan_version_id uuid not null check (to_plan_version_id <> from_plan_version_id),
  primary key (subscription_id, effective_at),
  foreign key (organization_id, subscription_id) references subscriptions (organization_id, id),
  foreign key (organization_id, from_plan_version_id) references plan_versions (organization_id, id),
  foreign key (organization_id, to_plan_version_id) references plan_versions (organization_id, id)
);
create index subscription_plan_changes_org_idx
  on subscription_plan_changes (organization_id, subscription_id);
select enforce_tenant_isolation('subscription_plan_changes');
-- History cannot be rewritten: billing_app can only add to it.
grant select, insert on subscription_plan_changes to billing_app;
