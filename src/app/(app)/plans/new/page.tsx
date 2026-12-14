import type { Metadata } from 'next';
import Link from 'next/link';
import { can } from '@/domain/access';
import { CURRENCIES } from '@/domain/money/money';
import { listMeters } from '@/server/catalog/meters';
import { requireSession } from '@/ui/session';
import { PlanForm } from './plan-form';

export const metadata: Metadata = { title: 'Create plan' };

export default async function NewPlanPage() {
  const { deps, call } = await requireSession();
  if (!can(call.actor, 'catalog:write')) {
    return (
      <div className="card empty">
        <h1>Create plan</h1>
        <p>Only owners and admins can create plans.</p>
        <Link href="/plans">Back to plans</Link>
      </div>
    );
  }
  const meters = await listMeters(deps, call, { limit: 100 });
  return (
    <>
      <div className="page-header">
        <h1>Create plan</h1>
      </div>
      <PlanForm
        currencies={CURRENCIES}
        meters={meters.items.map(({ id, name, unit }) => ({ id, name, unit }))}
      />
    </>
  );
}
