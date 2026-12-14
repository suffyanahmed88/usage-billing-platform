import Link from 'next/link';
import type { ReactNode } from 'react';
import { requirePortalSession } from '@/ui/portal-session';
import { portalSignOutAction } from '../actions';

export default async function PortalLayout({ children }: { children: ReactNode }) {
  const { session } = await requirePortalSession();
  return (
    <>
      <a className="skip-link" href="#content">
        Skip to content
      </a>
      <header className="topbar">
        <strong>{session.organizationName}</strong>
        <nav aria-label="Main">
          <Link href="/portal">Your account</Link>
        </nav>
        <span className="muted small">{session.customerName}</span>
        <form action={portalSignOutAction}>
          <button className="button secondary">Sign out</button>
        </form>
      </header>
      <main id="content">{children}</main>
    </>
  );
}
