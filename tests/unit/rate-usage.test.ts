import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ExactDecimal } from '@/domain/money/exact-decimal';
import { pricingSchema, type UsagePricing } from '@/domain/pricing/price';
import { rateUsage } from '@/domain/pricing/rate-usage';

const amountFor = (pricing: UsagePricing, quantity: string) =>
  rateUsage(pricing, ExactDecimal.parse(quantity)).amountMinor;

const tiers = [
  { upTo: '1000', unitAmount: '2', flatAmount: '0' },
  { upTo: '5000', unitAmount: '1', flatAmount: '0' },
  { upTo: null, unitAmount: '0.5', flatAmount: '0' },
];
const graduated: UsagePricing = { model: 'graduated', tiers };
const volume: UsagePricing = { model: 'volume', tiers };

describe('per-unit pricing', () => {
  it('rounds once on the total, not per unit', () => {
    const pricing: UsagePricing = { model: 'per_unit', unitAmount: '0.04' };
    expect(amountFor(pricing, '12')).toBe(0n);
    expect(amountFor(pricing, '13')).toBe(1n);
    expect(amountFor(pricing, '1000000')).toBe(40000n);
  });

  it('supports fractional quantities', () => {
    expect(amountFor({ model: 'per_unit', unitAmount: '10' }, '1.25')).toBe(13n);
  });
});

describe('tier boundaries', () => {
  it.each([
    ['0', 0n],
    ['999', 1998n],
    ['1000', 2000n],
    ['1001', 2001n],
    ['5000', 6000n],
    ['5002', 6001n],
  ])('graduated: %s units', (quantity, expected) => {
    expect(amountFor(graduated, quantity)).toBe(expected);
  });

  it.each([
    ['0', 0n],
    ['1000', 2000n],
    ['1000.000001', 1000n],
    ['5000', 5000n],
    ['5002', 2501n],
  ])('volume: %s units', (quantity, expected) => {
    expect(amountFor(volume, quantity)).toBe(expected);
  });

  it('volume adds only the flat amount of the tier that applies', () => {
    const withFees: UsagePricing = {
      model: 'volume',
      tiers: [
        { upTo: '10', unitAmount: '2', flatAmount: '500' },
        { upTo: null, unitAmount: '1', flatAmount: '100' },
      ],
    };
    expect(amountFor(withFees, '0')).toBe(0n);
    expect(amountFor(withFees, '10')).toBe(520n);
    expect(amountFor(withFees, '11')).toBe(111n);
  });

  it('charges a tier flat amount only once usage enters that tier', () => {
    const withFees: UsagePricing = {
      model: 'graduated',
      tiers: [
        { upTo: '10', unitAmount: '0', flatAmount: '500' },
        { upTo: null, unitAmount: '1', flatAmount: '100' },
      ],
    };
    expect(amountFor(withFees, '0')).toBe(0n);
    expect(amountFor(withFees, '10')).toBe(500n);
    expect(amountFor(withFees, '11')).toBe(601n);
  });
});

describe('rating properties', () => {
  const tierList = fc
    .tuple(
      fc.uniqueArray(fc.integer({ min: 1, max: 100_000 }), { minLength: 0, maxLength: 6 }),
      fc.array(fc.tuple(fc.integer({ min: 0, max: 10 ** 6 }), fc.integer({ min: 0, max: 500 })), {
        minLength: 7,
        maxLength: 7,
      }),
    )
    .map(([bounds, prices]) => {
      const sorted = [...bounds].sort((a, b) => a - b).map(String);
      return [...sorted, null].map((upTo, index) => {
        const [unit = 0, flat = 0] = prices[index] ?? [];
        const unitAmount = ExactDecimal.fromInteger(BigInt(unit)).shift(-4).toString();
        return { upTo, unitAmount, flatAmount: String(flat) };
      });
    });
  const quantity = fc.integer({ min: 0, max: 200_000 });

  it('generated tier lists are valid definitions', () => {
    fc.assert(
      fc.property(tierList, (list) => {
        expect(pricingSchema.safeParse({ model: 'graduated', tiers: list }).success).toBe(true);
      }),
    );
  });

  it('graduated charges never decrease as usage grows', () => {
    fc.assert(
      fc.property(tierList, quantity, quantity, (list, a, b) => {
        const pricing: UsagePricing = { model: 'graduated', tiers: list };
        const [low, high] = a <= b ? [a, b] : [b, a];
        expect(amountFor(pricing, String(low)) <= amountFor(pricing, String(high))).toBe(true);
      }),
    );
  });

  it('volume charges the whole quantity at the price of exactly one tier', () => {
    fc.assert(
      fc.property(tierList, quantity, (list, units) => {
        const tier = list.find(({ upTo }) => upTo === null || units <= Number(upTo));
        const expected =
          tier && units > 0
            ? ExactDecimal.parse(tier.unitAmount)
                .multiply(ExactDecimal.parse(String(units)))
                .add(ExactDecimal.parse(tier.flatAmount))
                .roundToInteger()
            : 0n;
        expect(amountFor({ model: 'volume', tiers: list }, String(units))).toBe(expected);
      }),
    );
  });

  it.each(['graduated', 'volume'] as const)(
    'the %s tier breakdown accounts for the whole quantity and the whole amount',
    (model) => {
      fc.assert(
        fc.property(tierList, quantity, (list, units) => {
          const rated = rateUsage({ model, tiers: list }, ExactDecimal.parse(String(units)));
          const sum = (key: 'quantity' | 'amount') =>
            rated.tiers.reduce((acc, t) => acc.add(ExactDecimal.parse(t[key])), ExactDecimal.ZERO);
          expect(sum('quantity').toString()).toBe(String(units));
          expect(sum('amount').roundToInteger()).toBe(rated.amountMinor);
        }),
      );
    },
  );

  it('both tier models equal per-unit pricing for a single tier without a flat amount', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10 ** 6 }), quantity, (price, units) => {
        const unitAmount = ExactDecimal.fromInteger(BigInt(price)).shift(-3).toString();
        const single = [{ upTo: null, unitAmount, flatAmount: '0' }];
        const expected = amountFor({ model: 'per_unit', unitAmount }, String(units));
        expect(amountFor({ model: 'graduated', tiers: single }, String(units))).toBe(expected);
        expect(amountFor({ model: 'volume', tiers: single }, String(units))).toBe(expected);
      }),
    );
  });
});

describe('price definitions', () => {
  const tier = (upTo: string | null) => ({ upTo, unitAmount: '1' });

  it.each([
    ['no tiers', []],
    ['bounded last tier', [tier('10')]],
    ['unbounded tier in the middle', [tier(null), tier(null)]],
    ['equal bounds', [tier('10'), tier('10'), tier(null)]],
    ['descending bounds', [tier('10'), tier('5'), tier(null)]],
    ['zero bound', [tier('0'), tier(null)]],
  ])('rejects %s', (_name, list) => {
    expect(pricingSchema.safeParse({ model: 'graduated', tiers: list }).success).toBe(false);
  });

  it('rejects negative and floating-point prices', () => {
    expect(pricingSchema.safeParse({ model: 'per_unit', unitAmount: '-1' }).success).toBe(false);
    expect(pricingSchema.safeParse({ model: 'per_unit', unitAmount: 0.1 }).success).toBe(false);
  });
});
