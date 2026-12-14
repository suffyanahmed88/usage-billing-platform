import type { Metadata } from 'next';
import { ConfirmSignIn } from './confirm-sign-in';

export const metadata: Metadata = { title: 'Customer portal' };

/** Opening a link changes nothing, because mail scanners open links too. Only the button signs in. */
export default function ConfirmPage() {
  return (
    <main className="narrow">
      <div className="card">
        <h1>Customer portal</h1>
        <p>Continue to see your usage, invoices and payments.</p>
        <ConfirmSignIn />
      </div>
    </main>
  );
}
