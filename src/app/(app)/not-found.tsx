import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="card empty">
      <h1>Not found</h1>
      <p className="muted">This page does not exist, or it belongs to another organisation.</p>
      <Link href="/customers">Go to customers</Link>
    </div>
  );
}
