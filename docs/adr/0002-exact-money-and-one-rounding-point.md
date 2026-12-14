# ADR 0002: Exact decimals and one rounding point per invoice line

Status: accepted

## Context

Invoices need whole minor units (cents), but usage prices are often far below a cent, for example
$0.0004 per API call. JavaScript numbers cannot represent these values exactly, and rounding each event
separately would make the total depend on how usage was batched.

## Decision

- Amounts are integers in minor units: `bigint` in TypeScript and Postgres, always next to a currency.
- Unit prices are decimal strings in minor units with up to 12 decimal places, stored as text inside
  the immutable price definition. Quantities are `numeric(20,6)`.
- `ExactDecimal` is a small bigint-backed type with only lossless operations, plus one explicit
  `roundToInteger`.
- Each invoice line is computed exactly and rounded once, **half away from zero**. Invoice totals are sums
  of rounded lines, so a customer can add up the lines and get the total.
- Usage quantities are summed by Postgres `numeric`, which is also exact.

## Alternatives

- **decimal.js**: `times` rounds to a configurable number of significant digits (20 by default). That global
  setting could silently drop digits, and we need only four operations.
- **Banker's rounding**: reduces bias over many half-cent ties, but surprises people who check an invoice by
  hand. With one rounding per line, the bias is at most half a minor unit per line.

## Consequences

- `ExactDecimal` has no division, because a quotient may not be exact. Proration uses the integer
  `divideRounded` function. It rounds the running cost at each boundary and charges the differences, so the
  shares of a fee add up to the fee.
- JSON inputs must send fractional quantities as strings. Integers may be sent as numbers.
- Amounts are limited to 2^53 - 1 minor units so that they survive JSON. A database check enforces it.
