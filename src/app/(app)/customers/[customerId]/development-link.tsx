'use client';

import { useActionState } from 'react';
import { FormError } from '@/ui/form-error';
import type { FormAction, FormState } from '@/ui/form-state';

export interface DevelopmentLinkState {
  url?: string;
  error?: FormState;
}

/** Takes the place of the customer's mailbox. It is not rendered in production. */
export function DevelopmentLink({ action }: { action: FormAction<DevelopmentLinkState> }) {
  const [state, submit, pending] = useActionState(action, null);
  return (
    <form action={submit}>
      <FormError state={state?.error ?? null} />
      {state?.url && (
        <p role="status">
          Shown once, works once, for 15 minutes:{' '}
          <a href={state.url} target="_blank" rel="noreferrer">
            portal sign-in link
          </a>
        </p>
      )}
      <button className="button secondary" disabled={pending}>
        {pending ? 'Getting the link…' : 'Show a sign-in link (development only)'}
      </button>
    </form>
  );
}
