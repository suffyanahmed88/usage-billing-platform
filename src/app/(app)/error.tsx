'use client';

export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="card" role="alert">
      <h1>Something went wrong</h1>
      <p>
        The page could not be loaded. Please try again.
        {error.digest && <span className="muted"> Reference: {error.digest}</span>}
      </p>
      <button className="button" onClick={reset}>
        Try again
      </button>
    </div>
  );
}
