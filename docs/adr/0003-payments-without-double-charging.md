# ADR 0003: Collecting payments without charging twice

Status: accepted

## Context

A payment provider is a remote system. Requests time out after the money has moved, webhooks arrive twice, late or
in the wrong order, and a user can press "Collect" while the worker is collecting. Charging a customer twice is
worse than collecting a day late.

## Decision

**One attempt is one provider charge.** A row in `payment_attempts`, with its own idempotency key, is committed
before the provider is contacted. A partial unique index allows one pending or succeeded attempt per invoice.

**Create, store, confirm.** Creating a charge moves no money. Its ID is stored first, and only then is the charge
confirmed. After a crash or timeout, the next run reads that charge from the provider and continues from its actual
state. If the answer to the creation was lost, repeating it with the same idempotency key returns the same charge.

**No answer is not a failure.** The attempt stays `pending`, which blocks any new attempt, and is checked again after
2, 4, 8 minutes and so on, up to once an hour. Only a definite answer from the provider settles it.

**Webhooks and status checks share one function.** `applyChargeState` accepts any state, in any order, any number of
times. A success is final. A success that arrives after a failure is believed, because money has moved. If that
could mean two payments for one invoice, or if the amount differs, nothing changes and the event is logged and stored
as `needs_review`. [ADR 0004](0004-credit-notes-and-customer-balance.md) covers invoices that were credited in between.

**Webhook event IDs are stored in the transaction that applies the event.** A duplicate does nothing. A failed
delivery leaves no trace, so the provider's retry is processed normally.

**Invoices do not change when they are paid.** The view `invoice_balances` derives paid, processing and outstanding
amounts from the attempts, so a finalised invoice stays byte for byte the same.

**Card data never reaches this system.** Customers enter it on a page hosted by the provider. We store only the
provider's customer and payment method IDs.

## Alternatives

- **One charge per invoice, confirmed again after a decline.** Stripe supports this and it makes a double charge
  harder still. We chose one charge per attempt because each attempt then has one final result and its own history.
  The unique index provides the same protection.
- **Stripe Invoicing or Stripe Billing.** A sensible default for a real product. Here it would replace the parts this
  project sets out to show, and invoices would have two sources of truth.
- **Waiting for webhooks only.** Simpler, but a lost webhook would leave an invoice unresolved. The status checks
  also keep local development free of webhook tunnels.

## Consequences

- While the provider is unreachable, affected invoices stay in `processing` and cannot be voided.
- Payments marked `needs_review` are listed on the revenue page. The refund itself has to be made at the provider.
- A charge rejected by the provider for a technical reason, such as a deleted customer, counts as a failed attempt.
