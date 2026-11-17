import type { FastifyInstance } from 'fastify';
import { loginSchema, registerSchema } from '@catalogos/shared';
import { getDb } from '../db/index.js';
import { claimsFromPayload, hashPassword, signToken, verifyPassword } from '../lib/auth.js';
import { conflict, unauthorized } from '../lib/errors.js';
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
    const { verifyInviteToken } = await import('../lib/auth.js');
    const { userId, organizationId } = await verifyInviteToken(body.token);
    const db = await getDb();
    await db.query('update users set password_hash = $1 where id = $2', [await hashPassword(body.password), userId]);
    return getSession(userId, organizationId);
  });

  app.post('/api/auth/refresh', async (request) => {
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw unauthorized();
    const { verifyToken } = await import('../lib/auth.js');
    const payload = await verifyToken(header.slice(7));
    const claims = claimsFromPayload(payload);
    const session = await getSession(claims.userId, claims.organizationId);
    const token = await signToken({
      userId: session.user.id,
      organizationId: session.organization.id,
      role: session.role,
      email: session.user.email,
      isInternal: false,
    });
    return { ...session, token };
  });
}
