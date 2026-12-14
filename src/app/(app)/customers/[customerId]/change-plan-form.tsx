'use client';

import { useActionState } from 'react';
import { FormError } from '@/ui/form-error';
import { changePlanAction } from './actions';

export function ChangePlanForm({
  customerId,
  subscriptionId,
  plans,
}: {
  customerId: string;
  subscriptionId: string;
  plans: { versionId: string; label: string }[];
}) {
  const [state, submit, pending] = useActionState(
    changePlanAction.bind(null, customerId, subscriptionId),
    null,
  );
  return (
    <form action={submit}>
      <FormError state={state} />
      <div className="field">
        <label htmlFor="planVersionId">Change plan, effective immediately</label>
        <select
          id="planVersionId"
          name="planVersionId"
          aria-describedby="change-plan-hint"
          defaultValue=""
          required
        >
          <option value="" disabled>
            Choose a plan
          </option>
          {plans.map((plan) => (
            <option key={plan.versionId} value={plan.versionId}>
              {plan.label}
            </option>
          ))}
        </select>
        <p className="muted small" id="change-plan-hint">
          Fixed fees are split by time. Usage is billed at the prices of the plan that applied when
          it happened.
        </p>
      </div>
      <button className="button secondary" disabled={pending}>
        {pending ? 'Changing…' : 'Change plan'}
      </button>
    </form>
  );
}
