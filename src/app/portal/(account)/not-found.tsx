import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="card empty">
      <h1>Not found</h1>
      <p className="muted">There is nothing at this address in your account.</p>
      <Link href="/portal">Go to your account</Link>
    </div>
  );
}
