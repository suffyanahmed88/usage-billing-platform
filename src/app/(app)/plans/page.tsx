import type { Metadata } from 'next';
import Link from 'next/link';
import { can } from '@/domain/access';
import { listPlans } from '@/server/catalog/plans';
import { validate } from '@/server/http/json';
import { pageRequestSchema } from '@/server/pagination';
import { describePricing } from '@/ui/format';
import { orNotFound, requireSession } from '@/ui/session';
import { DataTable } from '@/ui/table';

export const metadata: Metadata = { title: 'Plans' };

export default async function PlansPage({ searchParams }: PageProps<'/plans'>) {
  const { cursor } = await searchParams;
  const { deps, call } = await requireSession();
  const { items, nextCursor } = await orNotFound(
    listPlans(deps, call, validate(pageRequestSchema, { cursor })),
  );
  const canCreate = can(call.actor, 'catalog:write');
  return (
    <>
      <div className="page-header">
        <h1>Plans</h1>
        {canCreate && (
          <Link className="button" href="/plans/new">
            Create plan
          </Link>
        )}
      </div>
      {items.length === 0 ? (
        <div className="card empty">
          <p>No plans yet.</p>
          <p className="muted">A plan combines a fixed fee with prices for metered usage.</p>
        </div>
      ) : (
        <div className="card">
          <DataTable label="Plans">
            <thead>
              <tr>
                <th scope="col">Plan</th>
                <th scope="col">Billed</th>
                <th scope="col">Prices</th>
              </tr>
            </thead>
            <tbody>
              {items.map(({ id, name, latestVersion }) => (
                <tr key={id}>
                  <th scope="row">
                    {name}
                    <div className="muted small">version {latestVersion.version}</div>
                  </th>
                  <td>
                    {latestVersion.interval === 'month' ? 'Monthly' : 'Yearly'}, in{' '}
                    {latestVersion.currency}
                  </td>
                  <td>
                    <ul>
                      {latestVersion.prices.map((price) => (
                        <li key={price.id}>
                          {price.name}:{' '}
                          {describePricing(price.pricing, latestVersion.currency, price.unit).join(
                            '; ',
                          )}
                        </li>
                      ))}
                    </ul>
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        </div>
      )}
      {nextCursor && <Link href={`/plans?cursor=${nextCursor}`}>Older plans</Link>}
    </>
  );
}
