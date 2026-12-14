import { ExactDecimal } from '../money/exact-decimal';
import type { FlatPricing, UsagePricing } from '../pricing/price';
import { rateUsage, type RatedTier } from '../pricing/rate-usage';
import type { Period } from './periods';

interface PriceBase {
  id: string;
  name: string;
}
export type FlatPrice = PriceBase & { meterId: null; pricing: FlatPricing };
export type UsagePrice = PriceBase & { meterId: string; pricing: UsagePricing };
export type PlanPrice = FlatPrice | UsagePrice;

/** Usage already summed per meter for the period. `quantity` includes `lateQuantity`. */
export interface MeterUsage {
  meterId: string;
  quantity: string;
  lateQuantity: string;
}

export interface ChargeLine {
  kind: 'flat' | 'usage';
  description: string;
  priceId: string;
  meterId: string | null;
  serviceStart: Date;
  serviceEnd: Date;
  quantity: string | null;
  amountMinor: bigint;
  details: { lateQuantity?: string; tiers?: RatedTier[] };
}

/**
 * Computes what one plan version costs for one period. It is a pure function, shared by the live
 * estimate and invoice generation, so the two cannot disagree on the rules. Flat fees and usage are
 * both billed in arrears, at the end of the period.
 */
export function computeChargeLines(
  period: Period,
  prices: readonly PlanPrice[],
  usage: readonly MeterUsage[],
): ChargeLine[] {
  const usageByMeter = new Map(usage.map((row) => [row.meterId, row]));
  return prices.map((price) => {
    const common = {
      description: price.name,
      priceId: price.id,
      serviceStart: period.start,
      serviceEnd: period.end,
    };
    if (price.meterId === null) {
      return {
        ...common,
        kind: 'flat',
        meterId: null,
        quantity: null,
        amountMinor: BigInt(price.pricing.amount),
        details: {},
      };
    }
    const metered = usageByMeter.get(price.meterId);
    const quantity = ExactDecimal.parse(metered?.quantity ?? '0');
    const late = ExactDecimal.parse(metered?.lateQuantity ?? '0');
    const rated = rateUsage(price.pricing, quantity);
    return {
      ...common,
      kind: 'usage',
      meterId: price.meterId,
      quantity: quantity.toString(),
      amountMinor: rated.amountMinor,
      details: {
        ...(late.isZero() ? {} : { lateQuantity: late.toString() }),
        ...(rated.tiers.length > 0 ? { tiers: rated.tiers } : {}),
      },
    };
  });
}

export function sumCharges(lines: readonly Pick<ChargeLine, 'amountMinor'>[]): bigint {
  return lines.reduce((sum, line) => sum + line.amountMinor, 0n);
}
