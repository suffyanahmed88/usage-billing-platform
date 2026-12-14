import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { z } from 'zod';
import { getDeps } from '@/server/deps';
import { FAKE_PAYMENT_METHODS, isFakeProvider } from '@/server/payments/fake-provider';
import { chooseFakeMethod } from './actions';

export const metadata: Metadata = { title: 'Fake payment provider' };

/** Plays the part of the provider's hosted page. The unguessable, expiring ID grants access. */
export default async function FakeCheckoutPage({ params }: PageProps<'/fake-checkout/[setupId]'>) {
  await connection();
  const { setupId } = await params;
  const { payments } = getDeps();
  if (!isFakeProvider(payments) || !z.uuid().safeParse(setupId).success) notFound();
  if (!(await payments.findSetup(setupId))) notFound();
  return (
    <main className="narrow">
      <form className="card" action={chooseFakeMethod.bind(null, setupId)}>
        <h1>Fake payment provider</h1>
        <p className="muted">
          This page stands in for a provider&apos;s hosted checkout. No real payment details are
          asked for, and no money moves.
        </p>
        <fieldset>
          <legend>Choose how payments behave</legend>
          {Object.entries(FAKE_PAYMENT_METHODS).map(([id, description], index) => (
            <label className="choice" key={id}>
              <input type="radio" name="method" value={id} defaultChecked={index === 0} />
              {description}
            </label>
          ))}
        </fieldset>
        <button className="button">Save payment method</button>
      </form>
    </main>
  );
}
