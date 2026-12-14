import type { Metadata } from 'next';
import { connection } from 'next/server';
import { getDeps } from '@/server/deps';
import { canDeliverLinks } from '@/server/portal/link-delivery';
import { RequestLinkForm } from './request-link-form';

export const metadata: Metadata = { title: 'Customer portal' };

export default async function PortalSignInPage() {
  await connection();
  return (
    <main className="narrow">
      <div className="card">
        <h1>Customer portal</h1>
        {canDeliverLinks(getDeps().env) ? (
          <RequestLinkForm />
        ) : (
          <p>
            Signing in is not available, because this installation cannot send email. Contact the
            company that bills you.
          </p>
        )}
      </div>
    </main>
  );
}
