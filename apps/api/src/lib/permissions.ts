import type { Role } from '@catalogos/shared';
import type { AuthClaims } from './auth.js';
import { requireAuth } from './context.js';
import { forbidden } from './errors.js';

/**
 * Single source of truth for role capabilities.
 *
 * Routes must call `requirePermission` instead of listing roles ad hoc, so a role
 * change only has to be made here. Unknown roles receive no permissions.
 */
export type Permission =
  | 'projects:write'
  | 'files:read'
  | 'files:write'
  | 'products:write'
  | 'products:review'
  | 'products:delete'
  | 'issues:resolve'
  | 'classification:suggest'
  | 'classification:approve'
  | 'exports:write'
  | 'members:manage'
  | 'organization:manage'
  | 'customer:approve'
  | 'internal:access';

const EDITOR_PERMISSIONS: readonly Permission[] = [
  'projects:write',
  'files:read',
  'files:write',
  'products:write',
  'products:review',
  'products:delete',
  'issues:resolve',
  'classification:suggest',
  'classification:approve',
  'exports:write',
];

const ADMIN_PERMISSIONS: readonly Permission[] = [
  ...EDITOR_PERMISSIONS,
  'members:manage',
  'organization:manage',
  'customer:approve',
];

/**
 * Reviewers review findings and need to inspect the source documents, but they do
 * not publish or mutate catalogue data.
 */
const REVIEWER_PERMISSIONS: readonly Permission[] = [
  'files:read',
  'issues:resolve',
  'classification:suggest',
];

const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  owner: new Set(ADMIN_PERMISSIONS),
  admin: new Set(ADMIN_PERMISSIONS),
  editor: new Set(EDITOR_PERMISSIONS),
  reviewer: new Set(REVIEWER_PERMISSIONS),
};

/**
 * Internal specialists must never approve customer-facing data on the customer's
 * behalf, provision identities inside a customer workspace, or destroy customer
 * records. They keep support access (reads, notes, non-destructive troubleshooting)
 * but lose publishing, member-management and destructive capabilities.
 */
const INTERNAL_BLOCKED: ReadonlySet<Permission> = new Set([
  'products:review',
  'products:delete',
  'classification:approve',
  'customer:approve',
  'members:manage',
  'organization:manage',
]);

export function can(auth: AuthClaims | undefined, permission: Permission): boolean {
  if (!auth) return false;
  if (permission === 'internal:access') return auth.isInternal === true;
  if (auth.isInternal && INTERNAL_BLOCKED.has(permission)) return false;
  const role = auth.role as Role;
  return ROLE_PERMISSIONS[role]?.has(permission) ?? false;
}

export function requirePermission(auth: AuthClaims | undefined, permission: Permission): AuthClaims {
  const claims = requireAuth(auth);
  if (!can(claims, permission)) {
    throw forbidden('You do not have permission to perform this action');
  }
  return claims;
}
