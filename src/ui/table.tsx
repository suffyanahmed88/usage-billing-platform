import type { ReactNode } from 'react';

/** A table that scrolls on small screens and can be scrolled with the keyboard. */
export function DataTable({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="table-scroll" role="region" aria-label={label} tabIndex={0}>
      <table>{children}</table>
    </div>
  );
}
