import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { totalCredit, type CreditableLine } from '@/domain/billing/credits';

const code = (value: string) => expect.objectContaining({ code: value }) as Error;
const line = (id: string, amountMinor: bigint, creditedMinor = 0n): CreditableLine => ({
  id,
  amountMinor,
  creditedMinor,
});
const request = (invoiceLineId: string, amountMinor: bigint) => ({ invoiceLineId, amountMinor });

describe('credits', () => {
  const lines = [line('a', 1000n, 400n), line('b', 50n)];

  it('adds up the requested amounts, up to what is left of each line', () => {
    expect(totalCredit(lines, [request('a', 600n), request('b', 50n)])).toBe(650n);
  });

  it.each([
    ['more than is left', [request('a', 601n)], 'credit_exceeds_line'],
    ['the same line twice', [request('b', 30n), request('b', 30n)], 'credit_exceeds_line'],
    ['a line of another invoice', [request('x', 1n)], 'unknown_invoice_line'],
    ['zero', [request('a', 0n)], 'invalid_amount'],
    ['a negative amount', [request('a', -1n)], 'invalid_amount'],
  ])('rejects %s', (_name, requested, expected) => {
    expect(() => totalCredit(lines, requested)).toThrow(code(expected));
  });

  it('never credits more than the invoice, whatever is requested in whatever order', () => {
    const amounts = fc.array(fc.bigInt(0n, 1000n), { minLength: 1, maxLength: 5 });
    const requests = fc.array(
      fc.record({ index: fc.nat({ max: 4 }), amountMinor: fc.bigInt(-10n, 1500n) }),
      { maxLength: 30 },
    );
    fc.assert(
      fc.property(amounts, requests, (invoice, attempts) => {
        const state = invoice.map((amount, i) => line(String(i), amount));
        let credited = 0n;
        for (const { index, amountMinor } of attempts) {
          try {
            credited += totalCredit(state, [request(String(index), amountMinor)]);
            const target = state[index];
            if (target) target.creditedMinor += amountMinor;
          } catch {
            // Refused credits change nothing.
          }
        }
        expect(credited <= invoice.reduce((sum, amount) => sum + amount, 0n)).toBe(true);
        expect(state.every((l) => l.creditedMinor >= 0n && l.creditedMinor <= l.amountMinor)).toBe(
          true,
        );
      }),
    );
  });
});
