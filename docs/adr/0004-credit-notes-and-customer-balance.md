# ADR 0004: Credit notes and the customer balance

Status: accepted

## Context

A finalised invoice never changes, so mistakes need a correcting document. A credit can also be larger than what is
still owed, most obviously when the invoice is already paid. This project does not refund money, so that surplus
needs a defined place.

## Decision

**A credit note refers to invoice lines.** Each line can be credited in several steps, up to its own amount. Credits
therefore never exceed the invoice. Credit notes have their own gapless numbers and are frozen when issued.

**A credit first reduces what is owed. The surplus becomes a customer balance**, in the currency of the invoice. When
the next invoice is finalised, the balance pays it as far as it goes, and only the rest is charged. One equation
describes every invoice, and the database view `invoice_balances` computes it:

```
outstanding = total - paid - credited - used from balance + moved to balance
```

**A credit waits for a payment in progress.** A pending payment was started for a fixed amount, and its result may
take minutes. Issuing a credit in that time is refused with `payment_in_progress`. Both operations lock the invoice, so
either the credit comes first and the payment collects the reduced amount, or the payment comes first and the credit
is refused. The database checks both sides again: an attempt must equal the outstanding amount, and a credit note
cannot be inserted next to a pending attempt.

**A payment that turns out to have succeeded after a credit is accepted.** The money has moved, so what was paid too
much goes to the balance.

**Each request carries an idempotency key.** Two identical credits can both be intended, so only the caller knows
whether a request is a repetition.

## Alternatives

- **Refund the surplus.** This is often what customers expect, but it moves money and has its own failures, delays and
  accounting. It can be added later as another use of the balance.
- **Allow credits during a payment and sort out the difference afterwards.** If the payment then fails, the credit
  would be on the balance while the invoice still asks for the full amount.
- **Store the balance as a number on the customer.** Reads would be faster, but the number could drift from its history.
  The balance is the sum of an append-only table instead.
- **Negative invoices.** They would need exceptions in every rule that assumes an invoice asks for money.

## Consequences

- An invoice that was credited or paid from the balance cannot be voided. Credit the remaining amount instead.
- A balance stays unused if the customer gets no further invoice in that currency.
