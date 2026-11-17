import type { AuthClaims } from './auth.js';
import type { Role } from '@catalogos/shared';
import { forbidden, unauthorized } from './errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthClaims;
  }
}

export const ROLE_RANK: Record<Role, number> = { owner: 4, admin: 3, editor: 2, reviewer: 1 };

export function requireAuth(auth: AuthClaims | undefined): AuthClaims {
  if (!auth) throw unauthorized();
  if (!auth.organizationId) throw forbidden('No organization is attached to this session');
  return auth;
}

export function requireRole(auth: AuthClaims | undefined, roles: Role[]): AuthClaims {
  const claims = requireAuth(auth);
  if (!roles.includes(claims.role as Role)) {
    throw forbidden(`This action requires one of these roles: ${roles.join(', ')}`);
  }
  return claims;
}

export function isWritableRole(role: string): boolean {
  return ['owner', 'admin', 'editor'].includes(role);
}

export function requireWritable(auth: AuthClaims | undefined): AuthClaims {
  return requireRole(auth, ['owner', 'admin', 'editor']);
}

export function requireAdmin(auth: AuthClaims | undefined): AuthClaims {
  return requireRole(auth, ['owner', 'admin']);
}
