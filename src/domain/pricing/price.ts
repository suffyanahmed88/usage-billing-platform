import { z } from 'zod';
import { ExactDecimal } from '../money/exact-decimal';
import { MAX_AMOUNT_MINOR } from '../money/money';

/**
 * Price definitions. A definition is an immutable value that is always read and written whole, so it
 * is stored as JSON next to the plan version it belongs to and validated with these schemas on the
 * way in and on the way out. Bigints are stored as decimal strings.
 */
export const MAX_TIERS = 20;

const nonNegativeDecimal = z
  .string()
  .regex(/^\d{1,15}(\.\d{1,12})?$/, 'must be a non-negative decimal string (up to 12 decimals)');

const nonNegativeMinor = z
  .string()
  .regex(/^\d{1,16}$/, 'must be a whole number of minor units')
  .refine((value) => BigInt(value) <= MAX_AMOUNT_MINOR, 'is too large');

const tier = z.strictObject({
  /** Inclusive upper bound in units. `null` means unbounded and is required on the last tier. */
  upTo: nonNegativeDecimal.nullable(),
  unitAmount: nonNegativeDecimal,
  /** Charged once when at least part of the usage is priced by this tier. */
  flatAmount: nonNegativeMinor.default('0'),
});

const tiers = z
  .array(tier)
  .min(1)
  .max(MAX_TIERS)
  .superRefine((list, ctx) => {
    let previous = ExactDecimal.ZERO;
    list.forEach((current, index) => {
      const isLast = index === list.length - 1;
      if ((current.upTo === null) !== isLast) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'upTo'],
          message: 'only the last tier may (and must) be unbounded',
        });
        return;
      }
      if (current.upTo === null) return;
      const bound = ExactDecimal.parse(current.upTo);
      if (bound.compare(previous) <= 0) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'upTo'],
          message: 'tier bounds must be positive and strictly increasing',
        });
      }
      previous = bound;
    });
  });

export const usagePricingSchema = z.discriminatedUnion('model', [
  z.strictObject({ model: z.literal('per_unit'), unitAmount: nonNegativeDecimal }),
  z.strictObject({ model: z.literal('graduated'), tiers }),
  z.strictObject({ model: z.literal('volume'), tiers }),
]);

export const flatPricingSchema = z.strictObject({
  model: z.literal('flat'),
  amount: nonNegativeMinor,
});

export const pricingSchema = z.discriminatedUnion('model', [
  flatPricingSchema,
  ...usagePricingSchema.options,
]);

export type PriceTier = z.infer<typeof tier>;
export type UsagePricing = z.infer<typeof usagePricingSchema>;
export type FlatPricing = z.infer<typeof flatPricingSchema>;
export type Pricing = z.infer<typeof pricingSchema>;
