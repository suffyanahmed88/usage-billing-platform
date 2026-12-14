import { conflict, invalid } from '../errors';

export interface CreditableLine {
  id: string;
  amountMinor: bigint;
  /** The sum of earlier credits for this line. */
  creditedMinor: bigint;
}

export interface CreditRequestLine {
  invoiceLineId: string;
  amountMinor: bigint;
}

/**
 * Checks a credit against the lines of the invoice and returns its total. Each line can be credited
 * in several steps, up to its own amount, so the credits of an invoice never exceed its total.
 */
export function totalCredit(
  invoiceLines: readonly CreditableLine[],
  requested: readonly CreditRequestLine[],
): bigint {
  const lines = new Map(invoiceLines.map((line) => [line.id, line]));
  let total = 0n;
  for (const { invoiceLineId, amountMinor } of requested) {
    const line = lines.get(invoiceLineId);
    if (!line) throw invalid('unknown_invoice_line', 'A line does not belong to this invoice.');
    if (amountMinor <= 0n) throw invalid('invalid_amount', 'Credit amounts must be positive.');
    if (amountMinor > line.amountMinor - line.creditedMinor) {
      throw conflict('credit_exceeds_line', 'A credit is larger than what is left of its line.');
    }
    // A line listed twice is refused the second time if both amounts together are too large.
    lines.set(line.id, { ...line, creditedMinor: line.creditedMinor + amountMinor });
    total += amountMinor;
  }
  return total;
}
