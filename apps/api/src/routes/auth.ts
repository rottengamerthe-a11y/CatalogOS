import type { FastifyInstance } from 'fastify';
import { loginSchema, registerSchema } from '@catalogos/shared';
import { getDb } from '../db/index.js';
import { hashPassword, verifyPassword } from '../lib/auth.js';
import { revokeUserSessions } from '../lib/sessions.js';
import { hashInviteToken } from '../lib/invitations.js';
import { badRequest, conflict, unauthorized } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { createWorkspace, getSession } from '../services/workspace.js';
import { requireAuth } from '../lib/context.js';

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/auth/register', async (request, reply) => {
    const input = registerSchema.parse(request.body);
    const db = await getDb();
    const existing = await db.one('select id from users where lower(email) = lower($1)', [input.email]);
    if (existing) throw conflict('An account with this email already exists. Sign in instead.');

    const passwordHash = await hashPassword(input.password);
    const created = await createWorkspace({
      email: input.email.toLowerCase(),
      fullName: input.fullName,
      passwordHash,
      organizationName: input.organizationName,
      industry: input.industry ?? 'Electrical components',
      country: input.country ?? null,
    });

    await recordAudit(request, {
      organizationId: created.organization.id,
      actorId: created.user.id,
      action: 'organization.created',
      entityType: 'organization',
      entityId: created.organization.id,
      metadata: { name: input.organizationName },
    });

    return reply.code(201).send(created.session);
  });

  app.post('/api/auth/login', async (request) => {
    const input = loginSchema.parse(request.body);
    const db = await getDb();
    const user = await db.one<{ id: string; password_hash: string | null; email: string }>(
      'select id, password_hash, email from users where lower(email) = lower($1)',
      [input.email],
    );
    if (!user || !verifyPassword(input.password, user.password_hash)) {
      throw unauthorized('Incorrect email or password');
    }
    const member = await db.one<{ organization_id: string; role: string }>(
      `select organization_id, role from organization_members where user_id = $1
        order by case role when 'owner' then 0 when 'admin' then 1 else 2 end, created_at limit 1`,
      [user.id],
    );
    if (!member) throw unauthorized('This account is not linked to an organization yet.');

    const session = await getSession(user.id, member.organization_id);
    return session;
  });

  app.get('/api/auth/me', async (request) => {
    const auth = requireAuth(request.auth);
    return getSession(auth.userId, auth.organizationId);
  });

  app.post('/api/auth/accept-invite', async (request) => {
    const body = request.body as { token?: string; password?: string };
    if (!body.token || !body.password || body.password.length < 8) {
      throw unauthorized('A password of at least 8 characters is required');
    }

    const db = await getDb();
    const invitation = await db.one<{
      id: string;
      user_id: string;
      organization_id: string;
      email: string;
      role: string;
      user_email: string;
      password_hash: string | null;
    }>(
      `select i.id, i.user_id, i.organization_id, i.email, i.role,
              u.email as user_email, u.password_hash
         from invitations i
         join users u on u.id = i.user_id
        where i.token_hash = $1 and i.accepted_at is null and i.expires_at > now()`,
      [hashInviteToken(body.token)],
    );
    if (!invitation) throw badRequest('This invitation link is invalid or has expired');

    // Existing accounts keep their credentials. An invitation must never become a
    // password-reset token for an account that already has a password.
    if (invitation.password_hash) {
      throw badRequest('This account already has a password. Sign in instead.');
    }
    if (invitation.user_email.toLowerCase() !== invitation.email.toLowerCase()) {
      throw badRequest('This invitation is not valid for the current account email');
    }

    // The role must still match the invitation: a later role change must not be
    // silently reverted (or escalated) by accepting an older invitation.
    const membership = await db.one<{ role: string }>(
      'select role from organization_members where organization_id = $1 and user_id = $2',
      [invitation.organization_id, invitation.user_id],
    );
    if (!membership || membership.role !== invitation.role) {
      throw badRequest('This invitation is no longer valid for this account');
    }

    // Claim the invitation atomically so concurrent replays can only succeed once.
    const claimed = await db.one<{ id: string }>(
      `update invitations set accepted_at = now()
        where id = $1 and accepted_at is null and expires_at > now()
          and exists (
            select 1 from users u where u.id = invitations.user_id and u.password_hash is null
          )
        returning id`,
      [invitation.id],
    );
    if (!claimed) throw badRequest('This invitation link is invalid or has expired');

    await db.query('update users set password_hash = $1 where id = $2', [
      await hashPassword(body.password),
      invitation.user_id,
    ]);
    // Invalidate any session that might exist for the account (defence in depth).
    await revokeUserSessions(invitation.user_id);
    await recordAudit(request, {
      organizationId: invitation.organization_id,
      actorId: invitation.user_id,
      action: 'invitation.accepted',
      entityType: 'user',
      entityId: invitation.user_id,
      metadata: { role: invitation.role },
    });
    return getSession(invitation.user_id, invitation.organization_id);
  });

  app.post('/api/auth/refresh', async (request) => {
    // The request hook has already verified the token, membership and session version.
    const auth = requireAuth(request.auth);
    return getSession(auth.userId, auth.organizationId);
  });

  app.post('/api/auth/logout', async (request) => {
    const auth = requireAuth(request.auth);
    await revokeUserSessions(auth.userId);
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'auth.logout',
      entityType: 'user',
      entityId: auth.userId,
    });
    return { ok: true };
  });
}
