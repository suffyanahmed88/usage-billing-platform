import { invalid } from '../errors';

const PATTERN = /^(-?)(\d{1,20})(?:\.(\d{1,12}))?$/;

/**
 * An exact base-10 number: `units / 10^scale`, held as a bigint.
 *
 * It supports only operations that cannot lose information (add, subtract, multiply, compare).
 * The single lossy operation, `roundToInteger`, is named so that every rounding point in the
 * billing code is easy to find. See docs/adr/0002-exact-money-and-one-rounding-point.md.
 */
export class ExactDecimal {
  static readonly ZERO = new ExactDecimal(0n, 0);

  private constructor(
    private readonly units: bigint,
    private readonly scale: number,
  ) {}

  /** Accepts plain decimal strings only. Floating-point numbers are rejected by the type. */
  static parse(value: string): ExactDecimal {
    const match = PATTERN.exec(value);
    if (!match) {
      throw invalid('invalid_decimal', 'Expected a decimal string with at most 12 decimal places.');
    }
    const [, sign, whole = '', fraction = ''] = match;
    const units = BigInt(whole + fraction);
    return new ExactDecimal(sign === '-' ? -units : units, fraction.length);
  }

  static fromInteger(value: bigint): ExactDecimal {
    return new ExactDecimal(value, 0);
  }

  add(other: ExactDecimal): ExactDecimal {
    const [a, b, scale] = align(this, other);
    return new ExactDecimal(a + b, scale);
  }

  subtract(other: ExactDecimal): ExactDecimal {
    return this.add(new ExactDecimal(-other.units, other.scale));
  }

  multiply(other: ExactDecimal): ExactDecimal {
    return new ExactDecimal(this.units * other.units, this.scale + other.scale);
  }

  compare(other: ExactDecimal): -1 | 0 | 1 {
    const [a, b] = align(this, other);
    if (a === b) return 0;
    return a < b ? -1 : 1;
  }

  isZero(): boolean {
    return this.units === 0n;
  }

  isNegative(): boolean {
    return this.units < 0n;
  }

  /** Moves the decimal point: `shift(2)` turns "0.0004" into "0.04". Always exact. */
  shift(places: number): ExactDecimal {
    if (places <= this.scale) return new ExactDecimal(this.units, this.scale - places);
    return new ExactDecimal(this.units * 10n ** BigInt(places - this.scale), 0);
  }

  roundToInteger(): bigint {
    return divideRounded(this.units, 10n ** BigInt(this.scale));
  }

  /** Canonical form: no exponent and no trailing zeros, so equal values print equally. */
  toString(): string {
    const digits = (this.units < 0n ? -this.units : this.units)
      .toString()
      .padStart(this.scale + 1, '0');
    const whole = digits.slice(0, digits.length - this.scale);
    const fraction = digits.slice(digits.length - this.scale).replace(/0+$/, '');
    return `${this.units < 0n ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
  }

  /** @internal Exposed for `align` only. */
  parts(): readonly [bigint, number] {
    return [this.units, this.scale];
  }
}

function align(a: ExactDecimal, b: ExactDecimal): [bigint, bigint, number] {
  const [aUnits, aScale] = a.parts();
  const [bUnits, bScale] = b.parts();
  const scale = Math.max(aScale, bScale);
  return [aUnits * 10n ** BigInt(scale - aScale), bUnits * 10n ** BigInt(scale - bScale), scale];
}

/**
 * Integer division rounding half away from zero (1.5 -> 2, -1.5 -> -2). It is symmetric, so a
 * credit always rounds to exactly the same size as the charge it reverses.
 */
export function divideRounded(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError('denominator must be positive');
  const negative = numerator < 0n;
  const magnitude = negative ? -numerator : numerator;
  const rounded = (2n * magnitude + denominator) / (2n * denominator);
  return negative ? -rounded : rounded;
}
