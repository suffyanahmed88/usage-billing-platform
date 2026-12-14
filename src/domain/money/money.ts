import { invalid } from '../errors';
import { ExactDecimal } from './exact-decimal';

/**
 * Supported currencies and their number of minor-unit digits. The list is short on purpose: each
 * entry must be correct, and adding one is a single line.
 */
const CURRENCY_EXPONENTS = { USD: 2, EUR: 2, GBP: 2, JPY: 0 } as const;

export type Currency = keyof typeof CURRENCY_EXPONENTS;
export const CURRENCIES = Object.keys(CURRENCY_EXPONENTS) as [Currency, ...Currency[]];

/** Amounts stay within the range that JSON numbers represent exactly. Enforced in the DB too. */
export const MAX_AMOUNT_MINOR = BigInt(Number.MAX_SAFE_INTEGER);

export function currencyExponent(currency: Currency): number {
  return CURRENCY_EXPONENTS[currency];
}

export function parseCurrency(value: string): Currency {
  if (!Object.hasOwn(CURRENCY_EXPONENTS, value)) {
    throw invalid('unsupported_currency', `Currency ${value} is not supported.`);
  }
  return value as Currency;
}

/** Converts "12.50" USD to 1250n. Rejects precision the currency cannot represent. */
export function majorToMinor(value: string, currency: Currency): bigint {
  const minor = ExactDecimal.parse(value).shift(currencyExponent(currency));
  const rounded = minor.roundToInteger();
  if (ExactDecimal.fromInteger(rounded).compare(minor) !== 0) {
    throw invalid('invalid_amount', `${currency} amounts cannot have that many decimal places.`);
  }
  return rounded;
}

/** Converts a unit price such as "0.0004" USD to minor units ("0.04"), keeping sub-cent digits. */
export function unitPriceToMinor(value: string, currency: Currency): string {
  return ExactDecimal.parse(value).shift(currencyExponent(currency)).toString();
}

export function formatMoney(amountMinor: bigint, currency: Currency): string {
  return formatMinorDecimal(amountMinor.toString(), currency);
}

/** Formats a decimal string of minor units, showing sub-cent digits only when they exist. */
export function formatMinorDecimal(amountMinor: string, currency: Currency): string {
  const exponent = currencyExponent(currency);
  // Intl accepts decimal strings, so no value passes through a floating-point number.
  const major = ExactDecimal.parse(amountMinor).shift(-exponent).toString();
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: exponent,
    maximumFractionDigits: 14,
  }).format(major as Intl.StringNumericLiteral);
}

/** For JSON output. The database constraint keeps amounts inside the safe range. */
export function minorToJson(amountMinor: bigint): number {
  if (amountMinor > MAX_AMOUNT_MINOR || amountMinor < -MAX_AMOUNT_MINOR) {
    throw new RangeError('amount exceeds the safe integer range');
  }
  return Number(amountMinor);
}
