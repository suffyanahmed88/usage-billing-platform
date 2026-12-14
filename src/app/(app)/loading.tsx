export default function Loading() {
  return (
    <div className="card" role="status">
      <span className="muted">Loading…</span>
      <div aria-hidden="true">
        <div className="skeleton" />
        <div className="skeleton" />
        <div className="skeleton" />
      </div>
    </div>
  );
}
