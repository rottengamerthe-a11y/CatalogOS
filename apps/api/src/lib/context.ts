import type { AuthClaims } from './auth.js';
import { forbidden, unauthorized } from './errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthClaims;
  }
}

/**
 * Ensures the request carries an authenticated, organization-scoped session.
 *
 * Role/capability checks live in `permissions.ts` so authorization rules are defined
 * once rather than duplicated per route.
 */
export function requireAuth(auth: AuthClaims | undefined): AuthClaims {
  if (!auth) throw unauthorized();
  if (!auth.organizationId) throw forbidden('No organization is attached to this session');
  return auth;
}
