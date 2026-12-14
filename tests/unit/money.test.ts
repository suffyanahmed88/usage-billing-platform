import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { divideRounded, ExactDecimal } from '@/domain/money/exact-decimal';
import {
  formatMinorDecimal,
  formatMoney,
  majorToMinor,
  unitPriceToMinor,
} from '@/domain/money/money';

const decimal = (value: string) => ExactDecimal.parse(value);

const decimalString = fc
  .tuple(fc.boolean(), fc.bigInt({ min: 0n, max: 10n ** 15n }), fc.stringMatching(/^[0-9]{0,12}$/))
  .map(
    ([negative, whole, fraction]) =>
      `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`,
  );

describe('ExactDecimal', () => {
  it('adds values that floating point gets wrong', () => {
    expect(decimal('0.1').add(decimal('0.2')).toString()).toBe('0.3');
  });

  it.each(['', '1e3', '.5', '1.', '+1', 'NaN', ' 1', '1.0000000000001', '1,000'])(
    'rejects %j',
    (value) => {
      expect(() => decimal(value)).toThrowError(
        expect.objectContaining({ code: 'invalid_decimal' }),
      );
    },
  );

  it.each([
    ['0.5', 1n],
    ['1.5', 2n],
    ['2.5', 3n],
    ['-0.5', -1n],
    ['-2.5', -3n],
    ['2.499999999999', 2n],
  ])('rounds %s half away from zero', (value, expected) => {
    expect(decimal(value).roundToInteger()).toBe(expected);
  });

  it('prints a canonical form that parses back to the same value', () => {
    fc.assert(
      fc.property(decimalString, (value) => {
        const parsed = decimal(value);
        expect(decimal(parsed.toString()).compare(parsed)).toBe(0);
      }),
    );
  });

  it('multiplies and adds exactly (distributive law holds)', () => {
    fc.assert(
      fc.property(decimalString, decimalString, decimalString, (a, b, c) => {
        const left = decimal(a).multiply(decimal(b).add(decimal(c)));
        const right = decimal(a)
          .multiply(decimal(b))
          .add(decimal(a).multiply(decimal(c)));
        expect(left.compare(right)).toBe(0);
      }),
    );
  });

  it('never rounds by more than half a unit, and rounds credits like charges', () => {
    const numerator = fc.bigInt({ min: -(10n ** 24n), max: 10n ** 24n });
    const denominator = fc.bigInt({ min: 1n, max: 10n ** 12n });
    fc.assert(
      fc.property(numerator, denominator, (n, d) => {
        const rounded = divideRounded(n, d);
        const error = rounded * d - n;
        expect(2n * (error < 0n ? -error : error) <= d).toBe(true);
        expect(divideRounded(-n, d)).toBe(-rounded);
      }),
    );
  });
});

describe('currency conversion', () => {
  it('converts major amounts using the currency exponent', () => {
    expect(majorToMinor('12.5', 'USD')).toBe(1250n);
    expect(majorToMinor('500', 'JPY')).toBe(500n);
  });

  it('rejects amounts finer than the minor unit', () => {
    expect(() => majorToMinor('0.001', 'USD')).toThrowError(
      expect.objectContaining({ code: 'invalid_amount' }),
    );
    expect(() => majorToMinor('0.5', 'JPY')).toThrowError(
      expect.objectContaining({ code: 'invalid_amount' }),
    );
  });

  it('keeps sub-cent unit prices exact', () => {
    expect(unitPriceToMinor('0.0004', 'USD')).toBe('0.04');
    expect(formatMinorDecimal('0.04', 'USD')).toBe('$0.0004');
  });

  it('formats totals without passing through floating point', () => {
    expect(formatMoney(123456789012345n, 'USD')).toBe('$1,234,567,890,123.45');
    expect(formatMoney(-1250n, 'EUR')).toBe('-€12.50');
    expect(formatMoney(500n, 'JPY')).toBe('¥500');
  });
});
