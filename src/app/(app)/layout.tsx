import Link from 'next/link';
import type { ReactNode } from 'react';
import { requireSession } from '@/ui/session';
import { signOutAction } from '../sign-in/actions';

export default async function AppLayout({ children }: { children: ReactNode }) {
  const { session } = await requireSession();
  return (
    <>
      <a className="skip-link" href="#content">
        Skip to content
      </a>
      <header className="topbar">
        <strong>{session.organizationName}</strong>
        <nav aria-label="Main">
          <Link href="/revenue">Revenue</Link>
          <Link href="/customers">Customers</Link>
          <Link href="/plans">Plans</Link>
        </nav>
        <span className="muted small">
          {session.userName} ({session.role})
        </span>
        <form action={signOutAction}>
          <button className="button secondary">Sign out</button>
        </form>
      </header>
      <main id="content">{children}</main>
    </>
  );
}
