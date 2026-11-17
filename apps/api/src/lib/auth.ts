import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { SignJWT, jwtVerify, createRemoteJWKSet, type JWTPayload } from 'jose';
import { env } from '../env.js';
import { HttpError } from './errors.js';

const secret = new TextEncoder().encode(env.authSecret);
const ISSUER = 'catalogos';

export interface AuthClaims {
  userId: string;
  organizationId: string;
  role: string;
  email: string;
  isInternal: boolean;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password: string, stored: string | null): boolean {
  if (!stored) return false;
  const [scheme, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const candidate = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

export async function signToken(claims: AuthClaims): Promise<string> {
  return new SignJWT({
    org: claims.organizationId,
    role: claims.role,
    email: claims.email,
    internal: claims.isInternal,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(claims.userId)
    .setIssuer(ISSUER)
    .setAudience('catalogos-web')
    .setIssuedAt()
    .setExpirationTime('7d')
    .sign(secret);
}

export async function signInviteToken(userId: string, organizationId: string): Promise<string> {
  return new SignJWT({ org: organizationId, purpose: 'invite' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience('catalogos-invite')
    .setIssuedAt()
    .setExpirationTime('7d')
    .sign(secret);
}

export async function verifyInviteToken(token: string): Promise<{ userId: string; organizationId: string }> {
  try {
    const { payload } = await jwtVerify(token, secret, { issuer: ISSUER, audience: 'catalogos-invite' });
    if (payload.purpose !== 'invite' || typeof payload.sub !== 'string') throw new Error('bad token');
    return { userId: payload.sub, organizationId: String(payload.org ?? '') };
  } catch {
    throw new HttpError(400, 'This invitation link is invalid or has expired');
  }
}

const remoteJwks = env.supabaseUrl
  ? createRemoteJWKSet(new URL(`${env.supabaseUrl}/auth/v1/.well-known/jwks.json`))
  : null;

export async function verifyToken(token: string): Promise<Record<string, unknown>> {
  try {
    if (env.authMode === 'supabase' && remoteJwks) {
      const { payload } = await jwtVerify(token, remoteJwks, {
        audience: 'authenticated',
        issuer: `${env.supabaseUrl}/auth/v1`,
      });
      return payload as Record<string, unknown>;
    }
    const { payload } = await jwtVerify(token, secret, { issuer: ISSUER, audience: 'catalogos-web' });
    return payload as Record<string, unknown>;
  } catch {
    throw new HttpError(401, 'Invalid or expired session. Please sign in again.');
  }
}

export function claimsFromPayload(payload: JWTPayload | Record<string, unknown>): AuthClaims {
  const p = payload as Record<string, unknown>;
  const userId = (p.sub as string) ?? (p.userId as string);
  const org = (p.org as string) ?? (p.organizationId as string) ?? (p.app_metadata as Record<string, unknown>)?.organization_id;
  if (!userId) throw new HttpError(401, 'Session is missing a user id');
  return {
    userId,
    organizationId: (org as string) ?? '',
    role: (p.role as string) ?? 'editor',
    email: (p.email as string) ?? '',
    isInternal: Boolean(p.internal),
  };
}

const SLUG_MAX = 48;
export function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/[\s_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, SLUG_MAX) || 'workspace'
  );
}
