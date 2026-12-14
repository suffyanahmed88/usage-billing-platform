import type { Metadata } from 'next';
import { SignInForm } from './sign-in-form';

export const metadata: Metadata = { title: 'Sign in' };

export default function SignInPage() {
  return (
    <main className="narrow">
      <div className="card">
        <h1>Sign in</h1>
        <p className="muted">Usage Billing</p>
        <SignInForm />
      </div>
    </main>
  );
}
