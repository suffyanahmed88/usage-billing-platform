'use client';

import { startTransition, useActionState, useState } from 'react';
import { FormError } from '@/ui/form-error';
import { createPlanAction, type PlanFormInput } from './actions';

interface MeterOption {
  id: string;
  name: string;
  unit: string;
}
type UsagePrice = PlanFormInput['usage'][number];

const DECIMAL = '\\d+(\\.\\d+)?';

export function PlanForm({ meters, currencies }: { meters: MeterOption[]; currencies: string[] }) {
  const [state, submit, pending] = useActionState(createPlanAction, null);
  const [usage, setUsage] = useState<UsagePrice[]>([]);
  const unused = meters.filter((meter) => !usage.some((price) => price.meterId === meter.id));

  const updatePrice = (meterId: string, change: (price: UsagePrice) => Partial<UsagePrice>) =>
    setUsage((prices) =>
      prices.map((price) => (price.meterId === meterId ? { ...price, ...change(price) } : price)),
    );
  const setTiers = (meterId: string, change: (tiers: UsagePrice['tiers']) => UsagePrice['tiers']) =>
    updatePrice(meterId, (price) => ({ tiers: change(price.tiers) }));

  return (
    <form
      className="card"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const text = (name: string) => form.get(name) as string;
        startTransition(() =>
          submit({
            name: text('name'),
            currency: text('currency') as PlanFormInput['currency'],
            interval: text('interval') as PlanFormInput['interval'],
            baseFee: text('baseFee'),
            usage,
          }),
        );
      }}
    >
      <FormError state={state} />
      <div className="field">
        <label htmlFor="name">Plan name</label>
        <input id="name" name="name" maxLength={100} required />
      </div>
      <div className="field-row">
        <div className="field">
          <label htmlFor="currency">Currency</label>
          <select id="currency" name="currency">
            {currencies.map((currency) => (
              <option key={currency}>{currency}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="interval">Billing interval</label>
          <select id="interval" name="interval">
            <option value="month">Monthly</option>
            <option value="year">Yearly</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="baseFee">Fixed fee per period</label>
          <input
            id="baseFee"
            name="baseFee"
            inputMode="decimal"
            pattern={DECIMAL}
            placeholder="49.00"
            required
          />
        </div>
      </div>

      {usage.map((price) => (
        <fieldset key={price.meterId}>
          <legend>{price.meterName}</legend>
          {price.tiers.length > 1 && (
            <div className="field">
              <label htmlFor={`${price.meterId}-model`}>How tiers apply</label>
              <select
                id={`${price.meterId}-model`}
                value={price.tierModel}
                onChange={(event) =>
                  updatePrice(price.meterId, () => ({
                    tierModel: event.target.value as UsagePrice['tierModel'],
                  }))
                }
              >
                <option value="graduated">Graduated: each unit at the price of its own tier</option>
                <option value="volume">Volume: all units at the price of the tier reached</option>
              </select>
            </div>
          )}
          {price.tiers.map((tier, index) => {
            const isLast = index === price.tiers.length - 1;
            const id = `${price.meterId}-${index}`;
            const update = (change: Partial<typeof tier>) =>
              setTiers(price.meterId, (tiers) =>
                tiers.map((t, i) => (i === index ? { ...t, ...change } : t)),
              );
            return (
              <div className="field-row" key={id}>
                {price.tiers.length > 1 && (
                  <div className="field">
                    <label htmlFor={`${id}-upTo`}>Tier {index + 1}: up to (units)</label>
                    <input
                      id={`${id}-upTo`}
                      inputMode="decimal"
                      pattern={DECIMAL}
                      value={isLast ? '' : tier.upTo}
                      placeholder={isLast ? 'No limit' : '1000'}
                      disabled={isLast}
                      required={!isLast}
                      onChange={(event) => update({ upTo: event.target.value })}
                    />
                  </div>
                )}
                <div className="field">
                  <label htmlFor={`${id}-price`}>
                    {price.tiers.length > 1 ? `Tier ${index + 1}: price` : 'Price'} per unit
                  </label>
                  <input
                    id={`${id}-price`}
                    inputMode="decimal"
                    pattern={DECIMAL}
                    value={tier.unitPrice}
                    placeholder="0.0004"
                    required
                    onChange={(event) => update({ unitPrice: event.target.value })}
                  />
                </div>
              </div>
            );
          })}
          <div className="actions">
            <button
              type="button"
              className="button secondary"
              disabled={price.tiers.length >= 20}
              onClick={() =>
                setTiers(price.meterId, (tiers) => [...tiers, { upTo: '', unitPrice: '' }])
              }
            >
              Add tier
            </button>
            {price.tiers.length > 1 && (
              <button
                type="button"
                className="button secondary"
                onClick={() => setTiers(price.meterId, (tiers) => tiers.slice(0, -1))}
              >
                Remove last tier
              </button>
            )}
            <button
              type="button"
              className="button secondary"
              onClick={() =>
                setUsage((prices) => prices.filter((p) => p.meterId !== price.meterId))
              }
            >
              Remove {price.meterName}
            </button>
          </div>
        </fieldset>
      ))}

      {unused.length > 0 && (
        <div className="actions field">
          {unused.map((meter) => (
            <button
              key={meter.id}
              type="button"
              className="button secondary"
              onClick={() =>
                setUsage((prices) => [
                  ...prices,
                  {
                    meterId: meter.id,
                    meterName: meter.name,
                    tierModel: 'graduated',
                    tiers: [{ upTo: '', unitPrice: '' }],
                  },
                ])
              }
            >
              Add price for {meter.name} (per {meter.unit})
            </button>
          ))}
        </div>
      )}
      <p className="muted small">
        Plans cannot be edited after they are created, so that issued invoices always match their
        prices. To change a price, add a new version through the API.
      </p>
      <button className="button" disabled={pending}>
        {pending ? 'Creating…' : 'Create plan'}
      </button>
    </form>
  );
}
