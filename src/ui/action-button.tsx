'use client';

import { useActionState } from 'react';
import { FormError } from './form-error';
import type { FormState } from './form-state';

/** A button that runs a server action and shows an expected failure next to it. */
export function ActionButton({
  action,
  label,
  pendingLabel,
  secondary = false,
}: {
  action: (state: FormState | null) => Promise<FormState | null>;
  label: string;
  pendingLabel: string;
  secondary?: boolean;
}) {
  const [state, submit, pending] = useActionState(action, null);
  return (
    <form action={submit}>
      <FormError state={state} />
      <button className={secondary ? 'button secondary' : 'button'} disabled={pending}>
        {pending ? pendingLabel : label}
      </button>
    </form>
  );
}
