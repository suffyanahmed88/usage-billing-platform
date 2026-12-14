import { createHash, randomBytes } from 'node:crypto';

export function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Session tokens and API keys are 256-bit random values, so a fast hash is enough: there is nothing
 * to guess. Lookups use the hash, so a leaked database does not reveal usable credentials.
 */
export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}
