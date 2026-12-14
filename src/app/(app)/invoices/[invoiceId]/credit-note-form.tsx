'use client';

import { startTransition, useActionState } from 'react';
import { FormError } from '@/ui/form-error';
import { issueCreditNoteAction } from './actions';

export function CreditNoteForm({
  invoiceId,
  idempotencyKey,
  currency,
  lines,
}: {
  invoiceId: string;
  /** Created with the page, so sending the form twice issues one credit note. */
  idempotencyKey: string;
  currency: string;
  lines: { id: string; label: string; available: string }[];
}) {
  const [state, submit, pending] = useActionState(
    issueCreditNoteAction.bind(null, invoiceId, idempotencyKey),
    null,
  );
  return (
    <details>
      <summary>Issue a credit note</summary>
      <form
        onSubmit={(event) => {
          // Passing the action to the form instead would clear every field after an error.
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
