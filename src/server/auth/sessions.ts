import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Role } from '@/domain/access';
import { AppError } from '@/domain/errors';
import type { AppDeps } from '../context';
import { enforceRateLimit } from '../redis/rate-limit';
import { hashPassword, MAX_PASSWORD_LENGTH, verifyPassword } from './password';
import { hashToken, randomToken } from './tokens';

export const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

export const signInSchema = z.strictObject({
  email: z.string().min(1).max(320),
  password: z.string().min(1).max(MAX_PASSWORD_LENGTH),
});

export interface Session {
  userId: string;
  userName: string;
  organizationId: string;
  organizationName: string;
  role: Role;
}

let decoyHash: Promise<string> | undefined;

/**
 * Checks credentials and starts a session in the user's oldest organisation. Unknown addresses do
 * the same password work and get the same error, so responses do not reveal who has an account.
 */
export async function signIn(
  deps: AppDeps,
  input: z.infer<typeof signInSchema>,
): Promise<{ token: string; expiresAt: Date }> {
  const email = input.email.trim().toLowerCase();
  await enforceRateLimit(deps.redis, {
    // Hashed so that email addresses are not readable in Redis.
    key: `sign-in:${createHash('sha256').update(email).digest('hex')}`,
    limit: deps.env.SIGN_IN_RATE_LIMIT,
    windowSeconds: 15 * 60,
  });

  const user = await deps.db
    .selectFrom('users as u')
    .innerJoin('memberships as m', 'm.user_id', 'u.id')
    .select(['u.id', 'u.password_hash', 'm.organization_id'])
    .where('u.email', '=', email)
    .orderBy('m.created_at')
    .orderBy('m.organization_id')
    .limit(1)
    .executeTakeFirst();

  decoyHash ??= hashPassword(randomToken());
  const matches = await verifyPassword(input.password, user?.password_hash ?? (await decoyHash));
  if (!user || !matches) {
    throw new AppError('unauthenticated', 'invalid_credentials', 'Email or password is incorrect.');
  }

  const token = randomToken();
  const now = deps.now();
  const expiresAt = new Date(now.getTime() + SESSION_LIFETIME_MS);
  // Clean up this user's expired sessions here, so the table needs no separate job.
  await deps.db
    .deleteFrom('sessions')
    .where('user_id', '=', user.id)
    .where('expires_at', '<=', now)
    .execute();
  await deps.db
    .insertInto('sessions')
    .values({
      token_hash: hashToken(token),
      user_id: user.id,
      organization_id: user.organization_id,
      created_at: now,
      expires_at: expiresAt,
    })
    .execute();
  return { token, expiresAt };
}

/** The role is read from the membership every time, so a role change applies immediately. */
export async function findSession(deps: AppDeps, token: string): Promise<Session | undefined> {
  const row = await deps.db
    .selectFrom('sessions as s')
    .innerJoin('memberships as m', (join) =>
      join
        .onRef('m.user_id', '=', 's.user_id')
        .onRef('m.organization_id', '=', 's.organization_id'),
    )
    .innerJoin('users as u', 'u.id', 's.user_id')
    .innerJoin('organizations as o', 'o.id', 's.organization_id')
    .select([
      'u.id as userId',
      'u.name as userName',
      'm.role',
      'o.id as orgId',
      'o.name as orgName',
    ])
    .where('s.token_hash', '=', hashToken(token))
    .where('s.expires_at', '>', deps.now())
    .executeTakeFirst();
  return (
    row && {
      userId: row.userId,
      userName: row.userName,
      organizationId: row.orgId,
      organizationName: row.orgName,
      role: row.role as Role,
    }
  );
}

export async function signOut(deps: AppDeps, token: string): Promise<void> {
  await deps.db.deleteFrom('sessions').where('token_hash', '=', hashToken(token)).execute();
}
