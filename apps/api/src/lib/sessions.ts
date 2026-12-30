import { getDb } from '../db/index.js';

/**
 * Revokes every session belonging to a user by advancing their session version.
 *
 * Tokens carry the version they were issued with, so advancing it makes all older
 * tokens fail the per-request version check. Used for logout, role changes and
 * membership removal.
 */
export async function revokeUserSessions(userId: string): Promise<void> {
  const db = await getDb();
  await db.query('update users set session_version = session_version + 1 where id = $1', [userId]);
}
