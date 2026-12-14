import type { Metadata } from 'next';
import Link from 'next/link';
import { listCustomers } from '@/server/customers/customers';
import { validate } from '@/server/http/json';
import { pageRequestSchema } from '@/server/pagination';
import { requireSession } from '@/ui/session';
import { DataTable } from '@/ui/table';

export const metadata: Metadata = { title: 'Customers' };

export default async function CustomersPage({ searchParams }: PageProps<'/customers'>) {
  const { cursor } = await searchParams;
  const { deps, call } = await requireSession();
  const { items, nextCursor } = await listCustomers(
    deps,
    call,
    validate(pageRequestSchema, { cursor }),
  );
  return (
    <>
      <div className="page-header">
        <h1>Customers</h1>
      </div>
      {items.length === 0 ? (
        <div className="card empty">
          <p>No customers yet.</p>
          <p className="muted">Create them through the API, or run the demo seed.</p>
        </div>
      ) : (
        <div className="card">
          <DataTable label="Customers">
            <thead>
              <tr>
                <th scope="col">Customer</th>
                <th scope="col">External ID</th>
                <th scope="col">Plan</th>
              </tr>
            </thead>
            <tbody>
              {items.map((customer) => (
                <tr key={customer.id}>
                  <th scope="row">
                    <Link href={`/customers/${customer.id}`}>{customer.name}</Link>
                  </th>
                  <td>
                    <code>{customer.externalId}</code>
                  </td>
                  <td>{customer.planName ?? <span className="muted">No subscription</span>}</td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        </div>
      )}
      {nextCursor && <Link href={`/customers?cursor=${nextCursor}`}>Older customers</Link>}
    </>
  );
}
