'use client';

import { useActionState } from 'react';
import { FormError } from '@/ui/form-error';
import { requestLinkAction } from '../actions';

export function RequestLinkForm() {
  const [state, action, pending] = useActionState(requestLinkAction, null);
  if (state === 'sent') {
    return (
      <p role="status">
        If this address belongs to a customer, a sign-in link is on its way. It works once and for
        15 minutes.
      </p>
    );
  }
  return (
    <form action={action}>
      <p className="muted">See your usage, invoices and payments. You sign in with a link.</p>
      <FormError state={state} />
      <div className="field">
        <label htmlFor="email">Email</label>
        <input id="email" name="email" type="email" autoComplete="email" maxLength={320} required />
      </div>
      <button className="button" disabled={pending}>
        {pending ? 'Sending…' : 'Send sign-in link'}
      </button>
    </form>
  );
}
