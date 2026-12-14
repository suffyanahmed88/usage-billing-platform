import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant, type TenantScope } from '@/server/db/tenant';
import { connectTestDatabase, createOrganization } from '../support/database';

const db = connectTestDatabase();
let orgA: string;
let orgB: string;

beforeAll(async () => {
  orgA = await createOrganization(db);
  orgB = await createOrganization(db);
});
afterAll(() => db.destroy());

const insertKey = (scope: TenantScope, organizationId: string) =>
  scope.tx
    .insertInto('api_keys')
    .values({
      organization_id: organizationId,
      name: 'key',
      display_prefix: 'x',
      key_hash: randomBytes(32),
    })
    .execute();

describe('row-level security', () => {
  it('covers every table that has an organization_id, except the listed identity tables', async () => {
    const { rows } = await sql<{ name: string }>`
      select c.relname as name
      from pg_class c
      join pg_attribute a on a.attrelid = c.oid and a.attname = 'organization_id'
      where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
        and not (c.relrowsecurity and exists (
          select 1 from pg_policy p where p.polrelid = c.oid and p.polname = 'tenant_isolation'))
      order by 1`.execute(db);
    expect(rows.map((row) => row.name)).toEqual(['memberships', 'sessions']);
  });

  it('hides other organisations even from a query without a filter', async () => {
    await withTenant(db, orgA, (scope) => insertKey(scope, orgA));
    const seenByB = await withTenant(db, orgB, ({ tx }) =>
      tx.selectFrom('api_keys').selectAll().execute(),
    );
    expect(seenByB).toEqual([]);
  });

  it('rejects writes for another organisation', async () => {
    await expect(withTenant(db, orgA, (scope) => insertKey(scope, orgB))).rejects.toThrow(
      /row-level security/,
    );
  });

  it('does not let tenant queries read identity tables or change the audit log', async () => {
    await expect(
      withTenant(db, orgA, ({ tx }) => tx.selectFrom('users').selectAll().execute()),
    ).rejects.toThrow(/permission denied/);
    await expect(
      withTenant(db, orgA, ({ tx }) => tx.deleteFrom('audit_log').execute()),
    ).rejects.toThrow(/permission denied/);
  });

  it('does not leak the tenant into the next use of a pooled connection', async () => {
    await withTenant(db, orgA, () => Promise.resolve());
    const { rows } = await sql<{ org: string; role: string }>`
      select coalesce(current_setting('app.organization_id', true), '') as org,
             current_user::text as role`.execute(db);
    expect(rows[0]).toEqual({ org: '', role: 'billing' });
  });
});
