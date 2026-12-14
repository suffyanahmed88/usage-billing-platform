import { afterAll, describe, expect, it } from 'vitest';
import {
  authenticateApiKey,
  createApiKey,
  listApiKeys,
  revokeApiKey,
} from '@/server/auth/api-keys';
import { findSession, SESSION_LIFETIME_MS, signIn, signOut } from '@/server/auth/sessions';
import { createTenant, createTestApp, TEST_PASSWORD } from '../support/app';

const app = createTestApp({ SIGN_IN_RATE_LIMIT: 3 });
const { deps } = app;
afterAll(() => app.close());

const code = (value: string) => expect.objectContaining({ code: value }) as Error;

describe('sessions', () => {
  it('signs in, resolves the session and signs out', async () => {
    const tenant = await createTenant(deps, 'admin');
    const { token } = await signIn(deps, {
      email: ` ${tenant.email.toUpperCase()} `,
      password: TEST_PASSWORD,
    });
    expect(await findSession(deps, token)).toMatchObject({
      userId: tenant.userId,
      organizationId: tenant.organizationId,
      role: 'admin',
    });
    await signOut(deps, token);
    expect(await findSession(deps, token)).toBeUndefined();
  });

  it('stores only a hash of the token', async () => {
    const tenant = await createTenant(deps);
    const { token } = await signIn(deps, { email: tenant.email, password: TEST_PASSWORD });
    const row = await deps.db
      .selectFrom('sessions')
      .select('token_hash')
      .where('user_id', '=', tenant.userId)
      .executeTakeFirstOrThrow();
    expect(row.token_hash.toString('utf8')).not.toContain(token);
    expect(row.token_hash).toHaveLength(32);
  });

  it('gives the same error for a wrong password and an unknown address', async () => {
    const tenant = await createTenant(deps);
    for (const email of [tenant.email, `nobody-${tenant.email}`]) {
      await expect(signIn(deps, { email, password: 'wrong' })).rejects.toThrow(
        code('invalid_credentials'),
      );
    }
  });

  it('expires sessions and applies role changes and removals immediately', async () => {
    const tenant = await createTenant(deps, 'owner');
    const { token } = await signIn(deps, { email: tenant.email, password: TEST_PASSWORD });
    const membership = { organization_id: tenant.organizationId, user_id: tenant.userId };

    await deps.db
      .updateTable('memberships')
      .set({ role: 'member' })
      .where('user_id', '=', membership.user_id)
      .execute();
    expect((await findSession(deps, token))?.role).toBe('member');

    const later = { ...deps, now: () => new Date(Date.now() + SESSION_LIFETIME_MS + 1000) };
    expect(await findSession(later, token)).toBeUndefined();

    await deps.db.deleteFrom('memberships').where('user_id', '=', membership.user_id).execute();
    expect(await findSession(deps, token)).toBeUndefined();
  });

  it('limits sign-in attempts per address, even with the right password', async () => {
    const tenant = await createTenant(deps);
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(signIn(deps, { email: tenant.email, password: 'wrong' })).rejects.toThrow(
        code('invalid_credentials'),
      );
    }
    await expect(signIn(deps, { email: tenant.email, password: TEST_PASSWORD })).rejects.toThrow(
      code('rate_limited'),
    );
  });
});

describe('API keys', () => {
  it('authenticate until they are revoked', async () => {
    const tenant = await createTenant(deps);
    const { id, key } = await createApiKey(deps, tenant.call, { name: 'ingest' });
    expect(await authenticateApiKey(deps, key)).toEqual({
      id,
      organizationId: tenant.organizationId,
    });
    await revokeApiKey(deps, tenant.call, id);
    await expect(authenticateApiKey(deps, key)).rejects.toThrow(code('invalid_api_key'));
  });

  it('are never shown again after creation', async () => {
    const tenant = await createTenant(deps);
    const { key } = await createApiKey(deps, tenant.call, { name: 'ingest' });
    expect(JSON.stringify(await listApiKeys(deps, tenant.call))).not.toContain(key);
  });

  it('cannot be listed or revoked by another organisation', async () => {
    const [a, b] = [await createTenant(deps), await createTenant(deps)];
    const { id, key } = await createApiKey(deps, a.call, { name: 'ingest' });
    expect(await listApiKeys(deps, b.call)).toEqual([]);
    await expect(revokeApiKey(deps, b.call, id)).rejects.toThrow(code('not_found'));
    await expect(authenticateApiKey(deps, key)).resolves.toMatchObject({ id });
  });

  it('can only be managed by owners', async () => {
    const admin = await createTenant(deps, 'admin');
    await expect(createApiKey(deps, admin.call, { name: 'x' })).rejects.toThrow(code('forbidden'));
  });

  it('leave an audit trail', async () => {
    const tenant = await createTenant(deps);
    const { id } = await createApiKey(deps, tenant.call, { name: 'ingest' });
    await revokeApiKey(deps, tenant.call, id);
    const entries = await deps.db
      .selectFrom('audit_log')
      .select(['action', 'actor_id', 'request_id'])
      .where('entity_id', '=', id)
      .orderBy('id')
      .execute();
    expect(entries).toEqual(
      ['api_key.created', 'api_key.revoked'].map((action) => ({
        action,
        actor_id: tenant.userId,
        request_id: tenant.call.requestId,
      })),
    );
  });
});
