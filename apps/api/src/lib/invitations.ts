import { createHash, randomBytes } from 'node:crypto';

/**
 * Invitations use an opaque, high-entropy token that is stored only as a SHA-256
 * hash. The raw token is returned once to the inviter for out-of-band delivery; the
 * database never contains a usable token, so a database read cannot mint invitations.
 */
export const INVITE_TTL_DAYS = 7;

export function createInviteToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
