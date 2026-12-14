-- Up Migration

-- Payments that the provider reports as successful but that the application must not apply by itself,
-- because money may have moved twice or in the wrong amount. A person decides. Until now they were only
-- logged. One row per attempt, because providers repeat their reports.
create table payment_reviews (
  organization_id uuid not null,
  payment_attempt_id uuid not null,
  reason text not null check (reason in ('amount_mismatch', 'other_payment', 'invoice_not_open')),
  -- What the provider says it collected. The attempt itself has the amount that was asked for.
  reported_amount_minor bigint not null,
  reported_currency text not null,
  created_at timestamptz not null,
  resolved_at timestamptz,
  resolved_by uuid references users,
  primary key (organization_id, payment_attempt_id),
  foreign key (organization_id, payment_attempt_id) references payment_attempts (organization_id, id),
  check ((resolved_at is null) = (resolved_by is null))
);
create index payment_reviews_open_idx
  on payment_reviews (organization_id, created_at) where resolved_at is null;
select enforce_tenant_isolation('payment_reviews');
grant select, insert on payment_reviews to billing_app;
grant update (resolved_at, resolved_by) on payment_reviews to billing_app;

-- The dashboard adds up invoices and credit notes by month.
create index invoices_finalized_idx
  on invoices (organization_id, finalized_at) where status = 'finalized';
create index credit_notes_issued_idx on credit_notes (organization_id, issued_at);
