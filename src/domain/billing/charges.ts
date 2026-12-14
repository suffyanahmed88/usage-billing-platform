import { ExactDecimal } from '../money/exact-decimal';
import type { FlatPricing, UsagePricing } from '../pricing/price';
import { rateUsage, type RatedTier } from '../pricing/rate-usage';
import type { Period } from './periods';
import { prorate } from './proration';

interface PriceBase {
  id: string;
  name: string;
}
export type FlatPrice = PriceBase & { meterId: null; pricing: FlatPricing };
export type UsagePrice = PriceBase & { meterId: string; pricing: UsagePricing };
export type PlanPrice = FlatPrice | UsagePrice;

/** Usage already summed per meter for the segment. `quantity` includes `lateQuantity`. */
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
  details: { proratedFromMinor?: string; lateQuantity?: string; tiers?: RatedTier[] };
}

/**
 * Computes what one plan version costs for the segment of a period in which it applied. Without a plan
 * change, the segment is the whole period. It is a pure function, shared by the live estimate and
 * invoice generation, so the two cannot disagree on the rules. Fixed fees are prorated. Usage is not:
 * each segment is rated on its own usage, and its tiers start from zero.
 */
export function computeChargeLines(
  period: Period,
  segment: Period,
  prices: readonly PlanPrice[],
  usage: readonly MeterUsage[],
): ChargeLine[] {
  const usageByMeter = new Map(usage.map((row) => [row.meterId, row]));
  return prices.map((price) => {
    const common = {
      description: price.name,
      priceId: price.id,
      serviceStart: segment.start,
      serviceEnd: segment.end,
    };
    if (price.meterId === null) {
      const full = BigInt(price.pricing.amount);
      const amountMinor = prorate(full, period, segment);
      return {
        ...common,
        kind: 'flat',
        meterId: null,
        quantity: null,
        amountMinor,
        details: amountMinor === full ? {} : { proratedFromMinor: full.toString() },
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
