-- Up Migration

-- The customer portal reads as this role. It sees one customer of one organisation, cannot write
-- anything, and has no access to columns that are internal, such as void reasons, decline codes and
-- provider IDs. Like billing_app, it cannot log in and the role is shared by the whole cluster.
do $$
begin
  create role billing_portal nologin;
exception when duplicate_object or unique_violation then
  null;
end $$;
grant billing_portal to current_user;

-- Plain SQL, so the planner can inline it and still use indexes on both columns.
create function is_portal_customer(organization uuid, customer uuid) returns boolean
language sql stable as $$
  select organization = nullif(current_setting('app.organization_id', true), '')::uuid
     and customer = nullif(current_setting('app.customer_id', true), '')::uuid
$$;

-- Rows that name the customer.
create policy portal_customer on customers for select to billing_portal
  using (is_portal_customer(organization_id, id));
create policy portal_customer on subscriptions for select to billing_portal
  using (is_portal_customer(organization_id, customer_id));
create policy portal_customer on usage_events for select to billing_portal
  using (is_portal_customer(organization_id, customer_id));
create policy portal_customer on customer_balance_entries for select to billing_portal
  using (is_portal_customer(organization_id, customer_id));
create policy portal_customer on payment_accounts for select to billing_portal
  using (is_portal_customer(organization_id, customer_id));
-- A draft is not an invoice yet.
create policy portal_customer on invoices for select to billing_portal
  using (is_portal_customer(organization_id, customer_id) and status <> 'draft');

-- Rows that belong to one of those. The subqueries are subject to the policies above.
create policy portal_customer on subscription_plan_changes for select to billing_portal
  using (exists (select 1 from subscriptions s where s.id = subscription_id));
create policy portal_customer on invoice_lines for select to billing_portal
  using (exists (select 1 from invoices i where i.id = invoice_id));
create policy portal_customer on invoice_collections for select to billing_portal
  using (exists (select 1 from invoices i where i.id = invoice_id));
create policy portal_customer on payment_attempts for select to billing_portal
  using (exists (select 1 from invoices i where i.id = invoice_id));
create policy portal_customer on credit_notes for select to billing_portal
  using (exists (select 1 from invoices i where i.id = invoice_id));
create policy portal_customer on credit_note_lines for select to billing_portal
  using (exists (select 1 from credit_notes n where n.id = credit_note_id));

-- Only the plan versions that this customer has or had. Other customers may have negotiated prices.
create policy portal_customer on plan_versions for select to billing_portal
  using (
    exists (select 1 from subscriptions s where s.plan_version_id = plan_versions.id)
    or exists (
      select 1 from subscription_plan_changes c where c.from_plan_version_id = plan_versions.id
    )
  );
create policy portal_customer on plans for select to billing_portal
  using (exists (select 1 from plan_versions v where v.plan_id = plans.id));
create policy portal_customer on prices for select to billing_portal
  using (exists (select 1 from plan_versions v where v.id = plan_version_id));
create policy portal_customer on meters for select to billing_portal
  using (exists (select 1 from prices p where p.meter_id = meters.id));

grant select on
  subscriptions, subscription_plan_changes, usage_events, invoice_lines, invoice_collections,
  credit_note_lines, customer_balance_entries, plans, plan_versions, prices, meters, invoice_balances
  to billing_portal;
grant select (organization_id, id, name) on customers to billing_portal;
grant select (organization_id, customer_id, provider, payment_method_saved_at)
  on payment_accounts to billing_portal;
grant select (
  organization_id, id, customer_id, plan_version_id, status, number, currency, total_minor,
  period_start, period_end, finalized_at, due_at, voided_at
) on invoices to billing_portal;
grant select (organization_id, id, invoice_id, attempt_number, status, amount_minor, created_at)
  on payment_attempts to billing_portal;
-- The reason of a credit note is written for the customer. The reason for voiding is not.
grant select (organization_id, id, invoice_id, sequence, number, total_minor, reason, issued_at)
  on credit_notes to billing_portal;
