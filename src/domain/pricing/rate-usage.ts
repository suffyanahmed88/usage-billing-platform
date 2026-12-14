import { ExactDecimal } from '../money/exact-decimal';
import type { PriceTier, UsagePricing } from './price';

export interface RatedTier {
  /** Exclusive lower bound of the tier. */
  from: string;
  upTo: string | null;
  quantity: string;
  unitAmount: string;
  flatAmount: string;
  /** Exact amount in minor units, before rounding. */
  amount: string;
}

export interface RatedUsage {
  /** The only rounded value. Everything in `tiers` is exact. */
  amountMinor: bigint;
  tiers: RatedTier[];
}

/**
 * Prices a total quantity. Tier upper bounds are inclusive:
 * - per unit: quantity x unit price
 * - graduated: each slice of the quantity is charged at the price of the tier it falls in
 * - volume: the whole quantity is charged at the price of the tier that the total falls in, so the
 *   amount can drop when usage crosses into a cheaper tier
 * Zero usage costs nothing, including tier flat amounts.
 */
export function rateUsage(pricing: UsagePricing, quantity: ExactDecimal): RatedUsage {
  if (quantity.isNegative()) throw new RangeError('quantity must not be negative');
  if (quantity.isZero()) return { amountMinor: 0n, tiers: [] };

  switch (pricing.model) {
    case 'per_unit': {
      const amount = quantity.multiply(ExactDecimal.parse(pricing.unitAmount));
      return { amountMinor: amount.roundToInteger(), tiers: [] };
    }
    case 'graduated':
      return total(graduatedTiers(pricing.tiers, quantity));
    case 'volume':
      return total([volumeTier(pricing.tiers, quantity)]);
  }
}

interface ExactTier {
  rated: RatedTier;
  amount: ExactDecimal;
}

function graduatedTiers(tiers: readonly PriceTier[], quantity: ExactDecimal): ExactTier[] {
  const rated: ExactTier[] = [];
  let from = ExactDecimal.ZERO;
  for (const tier of tiers) {
    if (quantity.compare(from) <= 0) break;
    const upTo = tier.upTo === null ? quantity : min(quantity, ExactDecimal.parse(tier.upTo));
    rated.push(priceTier(tier, from, upTo.subtract(from)));
    from = upTo;
  }
  return rated;
}

function volumeTier(tiers: readonly PriceTier[], quantity: ExactDecimal): ExactTier {
  let from = ExactDecimal.ZERO;
  for (const tier of tiers) {
    const upTo = tier.upTo === null ? null : ExactDecimal.parse(tier.upTo);
    if (upTo === null || quantity.compare(upTo) <= 0) return priceTier(tier, from, quantity);
    from = upTo;
  }
  throw new Error('the last tier must be unbounded');
}

function priceTier(tier: PriceTier, from: ExactDecimal, quantity: ExactDecimal): ExactTier {
  const amount = quantity
    .multiply(ExactDecimal.parse(tier.unitAmount))
    .add(ExactDecimal.fromInteger(BigInt(tier.flatAmount)));
  return {
    amount,
    rated: {
      from: from.toString(),
      upTo: tier.upTo,
      quantity: quantity.toString(),
      unitAmount: tier.unitAmount,
      flatAmount: tier.flatAmount,
      amount: amount.toString(),
    },
  };
}

function total(tiers: ExactTier[]): RatedUsage {
  const exact = tiers.reduce((sum, tier) => sum.add(tier.amount), ExactDecimal.ZERO);
  return { amountMinor: exact.roundToInteger(), tiers: tiers.map((tier) => tier.rated) };
}

function min(a: ExactDecimal, b: ExactDecimal): ExactDecimal {
  return a.compare(b) <= 0 ? a : b;
}
