'use client';

import { startTransition, useActionState } from 'react';
import { FormError } from '@/ui/form-error';
import type { FormAction } from '@/ui/form-state';

export function CreditNoteForm({
  action,
  currency,
  lines,
}: {
  action: FormAction;
  currency: string;
  lines: { id: string; label: string; available: string }[];
}) {
  const [state, submit, pending] = useActionState(action, null);
  return (
    <details open={state !== null}>
      <summary>Issue a credit note</summary>
      <form
        action={submit}
        onSubmit={(event) => {
          // Letting React run the form's action would clear every field after an error.
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          startTransition(() => submit(form));
        }}
      >
        <FormError state={state} />
        {lines.map((line) => (
          <div className="field" key={line.id}>
            <label htmlFor={`credit-${line.id}`}>
              {line.label} <span className="muted small">(up to {line.available})</span>
            </label>
            <input
              id={`credit-${line.id}`}
              name={`line:${line.id}`}
              inputMode="decimal"
              pattern="\d+(\.\d+)?"
              placeholder={`Amount to credit in ${currency}, or leave empty`}
            />
          </div>
        ))}
        <div className="field">
          <label htmlFor="credit-reason">Reason, shown to the customer</label>
          <input id="credit-reason" name="reason" maxLength={500} required />
        </div>
        <p className="muted small">
          A credit note cannot be changed or withdrawn. What the customer has already paid is kept
          as a balance and used for the next invoices. It is not paid back.
        </p>
        <button className="button secondary" disabled={pending}>
          {pending ? 'Issuing…' : 'Issue credit note'}
        </button>
      </form>
    </details>
  );
}
