'use client';

import Link from 'next/link';
import { startTransition, useActionState, useEffect, useRef, useSyncExternalStore } from 'react';
import { FormError } from '@/ui/form-error';
import { confirmSignInAction } from '../actions';

const subscribeToNothing = () => () => undefined;

export function ConfirmSignIn() {
  const [state, submit, pending] = useActionState(confirmSignInAction, null);
  const token = useRef('');
  // A click before the script runs would submit the form natively and lose the token.
  const ready = useSyncExternalStore(
    subscribeToNothing,
    () => true,
    () => false,
  );

  useEffect(() => {
    // Keeps the token in memory only, and takes it out of the address bar and the history entry.
    const takeToken = () => {
      if (!window.location.hash) return;
      token.current = window.location.hash.slice(1);
      window.history.replaceState(null, '', window.location.pathname);
    };
    takeToken();
    // Opening another link in the same tab only changes the fragment and does not load the page.
    window.addEventListener('hashchange', takeToken);
    return () => window.removeEventListener('hashchange', takeToken);
  }, []);

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        startTransition(() => submit(token.current));
      }}
    >
      <FormError state={state} />
      <noscript>
        <p>Signing in needs JavaScript.</p>
      </noscript>
      <div className="actions">
        <button className="button" disabled={!ready || pending}>
          {pending ? 'Signing in…' : 'Sign in'}
        </button>
        {state && <Link href="/portal/sign-in">Request a new link</Link>}
      </div>
    </form>
  );
}
