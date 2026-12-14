import { ExactDecimal } from '@/domain/money/exact-decimal';
import { formatMinorDecimal, formatMoney, type Currency } from '@/domain/money/money';
import type { Pricing } from '@/domain/pricing/price';

const date = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' });

/** Billing dates are UTC, so they are shown in UTC whatever the reader's timezone. */
export const formatDate = (value: Date) => date.format(value);

const month = new Intl.DateTimeFormat('en-GB', {
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

/** Takes a month such as "2027-02". */
export const formatMonth = (value: string) => month.format(new Date(`${value}-01T00:00:00Z`));

export function formatQuantity(quantity: string): string {
  const value = ExactDecimal.parse(quantity).toString();
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 }).format(
    value as Intl.StringNumericLiteral,
  );
}

/** One readable line per price component. */
export function describePricing(
  pricing: Pricing,
  currency: Currency,
  unit: string | null,
): string[] {
  const perUnit = (amount: string) =>
    `${formatMinorDecimal(amount, currency)} per ${unit ?? 'unit'}`;
  switch (pricing.model) {
    case 'flat':
      return [formatMoney(BigInt(pricing.amount), currency)];
    case 'per_unit':
      return [perUnit(pricing.unitAmount)];
    case 'graduated':
    case 'volume':
      return pricing.tiers.map((tier, index) => {
        const previous = pricing.tiers[index - 1]?.upTo;
        const range = tier.upTo
          ? `up to ${formatQuantity(tier.upTo)}`
          : previous
            ? `above ${formatQuantity(previous)}`
            : 'any amount';
        const fee =
          tier.flatAmount === '0' ? '' : ` + ${formatMoney(BigInt(tier.flatAmount), currency)}`;
        const scope = pricing.model === 'volume' ? ' for all units' : '';
        return `${range}: ${perUnit(tier.unitAmount)}${scope}${fee}`;
      });
  }
}
