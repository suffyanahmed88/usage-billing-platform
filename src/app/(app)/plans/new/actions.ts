'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { BILLING_INTERVALS } from '@/domain/billing/periods';
import { CURRENCIES, majorToMinor, unitPriceToMinor } from '@/domain/money/money';
import { MAX_TIERS } from '@/domain/pricing/price';
import { createPlan, createPlanSchema } from '@/server/catalog/plans';
import { validate } from '@/server/http/json';
import { toFormState, type FormState } from '@/ui/form-state';
import { requireSession } from '@/ui/session';

/** What the form sends. Prices are in major units ("0.0004" dollars), as people write them. */
const formSchema = z.strictObject({
  name: z.string(),
  currency: z.enum(CURRENCIES),
  interval: z.enum(BILLING_INTERVALS),
  baseFee: z.string().max(40),
  usage: z
    .array(
      z.strictObject({
        meterId: z.uuid(),
        meterName: z.string().max(100),
        tierModel: z.enum(['graduated', 'volume']),
        tiers: z
          .array(z.strictObject({ upTo: z.string().max(40), unitPrice: z.string().max(40) }))
          .min(1)
          .max(MAX_TIERS),
      }),
    )
    .max(19),
});
export type PlanFormInput = z.infer<typeof formSchema>;

export async function createPlanAction(
  _: FormState | null,
  input: PlanFormInput,
): Promise<FormState> {
  const { deps, call } = await requireSession();
  try {
    const form = validate(formSchema, input);
    const toPlanPrice = ({
      meterId,
      meterName,
      tierModel,
      tiers,
    }: PlanFormInput['usage'][number]) => {
      const [first] = tiers;
      const isFlatRate = tiers.length === 1 && first !== undefined;
      return {
        name: meterName,
        meterId,
        pricing: isFlatRate
          ? {
              model: 'per_unit' as const,
              unitAmount: unitPriceToMinor(first.unitPrice, form.currency),
            }
          : {
              model: tierModel,
              tiers: tiers.map((tier, index) => ({
                upTo: index === tiers.length - 1 ? null : tier.upTo,
                unitAmount: unitPriceToMinor(tier.unitPrice, form.currency),
              })),
            },
      };
    };
    const plan = validate(createPlanSchema, {
      name: form.name,
      currency: form.currency,
      interval: form.interval,
      prices: [
        {
          name: 'Base fee',
          pricing: { model: 'flat', amount: majorToMinor(form.baseFee, form.currency).toString() },
        },
        ...form.usage.map(toPlanPrice),
      ],
    });
    await createPlan(deps, call, plan);
  } catch (error) {
    return toFormState(error);
  }
  redirect('/plans');
}
