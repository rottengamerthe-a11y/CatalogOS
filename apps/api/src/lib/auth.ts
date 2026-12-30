import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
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
  /** Users.session_version at the time the token was issued. */
  sessionVersion: number;
}

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: string,
  keylen: number,
) => Promise<Buffer>;

/**
 * Password hashing is deliberately asynchronous. The synchronous scrypt variant blocks
 * the event loop, which made an unauthenticated acceptance probe an inexpensive CPU
 * denial-of-service vector. Parameters are unchanged from the previous implementation.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const hash = await scryptAsync(password, salt, 64);
  return `scrypt$${salt}$${hash.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  if (!stored) return false;
  const [scheme, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const candidate = await scryptAsync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

export async function signToken(claims: AuthClaims): Promise<string> {
  return new SignJWT({
    org: claims.organizationId,
    role: claims.role,
    email: claims.email,
    internal: claims.isInternal,
    sv: claims.sessionVersion,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(claims.userId)
    .setIssuer(ISSUER)
    .setAudience('catalogos-web')
    .setIssuedAt()
    .setExpirationTime('7d')
    .sign(secret);
}

/**
 * Only locally-issued HS256 tokens are accepted. Supabase-issued tokens are refused at
 * startup (AUTH_MODE=supabase), so there is deliberately no JWKS fallback here: an
 * access token from another system must never be mistaken for a CatalogOS session.
 */
export async function verifyToken(token: string): Promise<Record<string, unknown>> {
  try {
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
  const rawVersion = Number(p.sv ?? 0);
  return {
    userId,
    organizationId: (org as string) ?? '',
    role: (p.role as string) ?? 'reviewer',
    email: (p.email as string) ?? '',
    isInternal: Boolean(p.internal),
    // An unparseable version can never match, so treat it as revoked.
    sessionVersion: Number.isInteger(rawVersion) && rawVersion >= 0 ? rawVersion : -1,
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
