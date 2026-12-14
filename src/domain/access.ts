import { AppError } from './errors';

export const ROLES = ['owner', 'admin', 'member'] as const;
export type Role = (typeof ROLES)[number];

export type Permission =
  | 'catalog:read'
  | 'catalog:write'
  | 'customers:read'
  | 'customers:write'
  | 'invoices:read'
  | 'invoices:write'
  | 'api_keys:manage'
  | 'usage:write';

const MEMBER: readonly Permission[] = ['catalog:read', 'customers:read', 'invoices:read'];
const ADMIN: readonly Permission[] = [
  ...MEMBER,
  'catalog:write',
  'customers:write',
  'invoices:write',
];
const OWNER: readonly Permission[] = [...ADMIN, 'api_keys:manage'];

const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  member: MEMBER,
  admin: ADMIN,
  owner: OWNER,
};

export type Actor =
  | { type: 'user'; id: string; role: Role }
  | { type: 'api_key'; id: string }
  /** Someone in the customer portal. The portal has its own functions, so no permission applies. */
  | { type: 'customer'; id: string }
  | { type: 'system'; id: string };

export function can(actor: Actor, permission: Permission): boolean {
  switch (actor.type) {
    case 'user':
      return ROLE_PERMISSIONS[actor.role].includes(permission);
    case 'api_key':
      return permission === 'usage:write';
    case 'customer':
      return false;
    case 'system':
      return true;
  }
}

export function authorize(actor: Actor, permission: Permission): void {
  if (!can(actor, permission)) {
    throw new AppError('forbidden', 'forbidden', 'You do not have permission to do this.');
  }
}
