import type { FastifyInstance } from 'fastify';
import { inviteMemberSchema, updateMemberSchema, updateOrganizationSchema } from '@catalogos/shared';
import { getDb } from '../db/index.js';
import { requireAuth } from '../lib/context.js';
import { requirePermission } from '../lib/permissions.js';
import { conflict, notFound } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { mapOrganization } from '../services/workspace.js';
import { createInviteToken, hashInviteToken, INVITE_TTL_DAYS } from '../lib/invitations.js';
import { revokeUserSessions } from '../lib/sessions.js';

export async function registerOrganizationRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/organization', async (request) => {
    const auth = requireAuth(request.auth);
    const db = await getDb();
    const org = await db.one('select * from organizations where id = $1', [auth.organizationId]);
    if (!org) throw notFound('Organization not found');
    return mapOrganization(org);
  });

  app.patch('/api/organization', async (request) => {
    const auth = requirePermission(request.auth, 'organization:manage');
    const input = updateOrganizationSchema.parse(request.body);
    const db = await getDb();
    const current = await db.one('select * from organizations where id = $1', [auth.organizationId]);
    if (!current) throw notFound('Organization not found');

    const updated = await db.one(
      `update organizations set
         name = coalesce($1, name),
         industry = $2,
         product_category = $3,
         country = $4,
         unit_system = coalesce($5, unit_system),
         logo_url = $6
       where id = $7 returning *`,
      [
        input.name ?? null,
        input.industry !== undefined ? input.industry : (current.industry as string | null),
        input.productCategory !== undefined ? input.productCategory : (current.product_category as string | null),
        input.country !== undefined ? input.country : (current.country as string | null),
        input.unitSystem ?? null,
        input.logoUrl !== undefined ? input.logoUrl : (current.logo_url as string | null),
        auth.organizationId,
      ],
    );

    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'organization.updated',
      entityType: 'organization',
      entityId: auth.organizationId,
      metadata: input,
    });
    return mapOrganization(updated!);
  });

  app.get('/api/members', async (request) => {
    const auth = requireAuth(request.auth);
    const db = await getDb();
    const rows = await db.query(
      `select m.id, m.organization_id, m.user_id, m.role, m.created_at, u.email, u.full_name
         from organization_members m join users u on u.id = m.user_id
        where m.organization_id = $1
        order by case m.role when 'owner' then 0 when 'admin' then 1 else 2 end, u.full_name`,
      [auth.organizationId],
    );
    return rows.map((r) => ({
      id: r.id as string,
      organizationId: r.organization_id as string,
      userId: r.user_id as string,
      role: r.role as string,
      email: r.email as string,
      fullName: r.full_name as string,
      createdAt: new Date(r.created_at as string).toISOString(),
    }));
  });

  app.post('/api/members/invite', async (request, reply) => {
    const auth = requirePermission(request.auth, 'members:manage');
    const input = inviteMemberSchema.parse(request.body);
    const db = await getDb();

    const sub = await db.one<{ seats: number }>('select seats from subscriptions where organization_id = $1', [
      auth.organizationId,
    ]);
    const count = await db.one<{ n: number }>(
      'select count(*)::int as n from organization_members where organization_id = $1',
      [auth.organizationId],
    );
    if (sub && count && count.n >= sub.seats) {
      throw conflict(`Your plan includes ${sub.seats} seats. Remove a member or upgrade your plan.`);
    }

    const existing = await db.one<{ id: string; full_name: string }>(
      'select id, full_name from users where lower(email) = lower($1)',
      [input.email],
    );

    let userId = existing?.id;
    let requiresPassword = false;
    if (!userId) {
      const created = await db.one<{ id: string }>(
        `insert into users (email, full_name, password_hash) values (lower($1), $2, null) returning id`,
        [input.email, input.email.split('@')[0]],
      );
      userId = created!.id;
      requiresPassword = true;
    }

    const already = await db.one('select id from organization_members where organization_id = $1 and user_id = $2', [
      auth.organizationId,
      userId,
    ]);
    if (already) throw conflict('This person is already a member of the workspace');

    await db.query('insert into organization_members (organization_id, user_id, role) values ($1, $2, $3)', [
      auth.organizationId,
      userId,
      input.role,
    ]);

    // Only a newly created, password-less account receives an invitation token. An
    // existing account already has credentials and must sign in; it is never handed a
    // token that could reset its password.
    let inviteToken: string | null = null;
    if (requiresPassword) {
      const token = createInviteToken();
      await db.query(
        `update invitations set accepted_at = now()
          where organization_id = $1 and user_id = $2 and accepted_at is null`,
        [auth.organizationId, userId],
      );
      await db.query(
        `insert into invitations (organization_id, user_id, email, role, token_hash, expires_at, created_by)
         values ($1, $2, lower($3), $4, $5, now() + ($6::text || ' days')::interval, $7)`,
        [auth.organizationId, userId, input.email, input.role, hashInviteToken(token), INVITE_TTL_DAYS, auth.userId],
      );
      inviteToken = token;
    }

    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'member.invited',
      entityType: 'member',
      entityId: userId,
      metadata: { email: input.email, role: input.role, invitationIssued: requiresPassword },
    });

    return reply.code(201).send({ email: input.email, role: input.role, requiresPassword, inviteToken });
  });

  app.patch('/api/members/:id', async (request) => {
    const auth = requirePermission(request.auth, 'members:manage');
    const { id } = request.params as { id: string };
    const input = updateMemberSchema.parse(request.body);
    const db = await getDb();
    const member = await db.one<{ role: string; user_id: string }>(
      'select role, user_id from organization_members where id = $1 and organization_id = $2',
      [id, auth.organizationId],
    );
    if (!member) throw notFound('Member not found');
    if (member.role === 'owner') throw conflict('The owner role cannot be changed here');
    await db.query('update organization_members set role = $1 where id = $2', [input.role, id]);
    // Invalidate every token issued with the previous role.
    await revokeUserSessions(member.user_id);
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'member.role_changed',
      entityType: 'member',
      entityId: member.user_id,
      metadata: { from: member.role, to: input.role },
    });
    return { ok: true };
  });

  app.delete('/api/members/:id', async (request) => {
    const auth = requirePermission(request.auth, 'members:manage');
    const { id } = request.params as { id: string };
    const db = await getDb();
    const member = await db.one<{ role: string; user_id: string }>(
      'select role, user_id from organization_members where id = $1 and organization_id = $2',
      [id, auth.organizationId],
    );
    if (!member) throw notFound('Member not found');
    if (member.role === 'owner') throw conflict('The workspace owner cannot be removed');
    await db.query('delete from organization_members where id = $1', [id]);
    // Belt and braces: the membership is gone (fail closed), and old tokens are revoked
    // so a later re-invite cannot revive a previously issued session.
    await revokeUserSessions(member.user_id);
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'member.removed',
      entityType: 'member',
      entityId: member.user_id,
    });
    return { ok: true };
  });

  app.get('/api/usage', async (request) => {
    const auth = requireAuth(request.auth);
    const db = await getDb();
    const sub = await db.one<{
      plan: string;
      status: string;
      seats: number;
      product_limit: number;
      current_period_end: string | null;
    }>('select * from subscriptions where organization_id = $1', [auth.organizationId]);
    const products = await db.one<{ n: number }>(
      'select count(*)::int as n from products where organization_id = $1',
      [auth.organizationId],
    );
    const members = await db.one<{ n: number }>(
      'select count(*)::int as n from organization_members where organization_id = $1',
      [auth.organizationId],
    );
    const projects = await db.one<{ n: number }>(
      "select count(*)::int as n from catalogue_projects where organization_id = $1 and status = 'active'",
      [auth.organizationId],
    );
    return {
      subscription: {
        plan: sub?.plan ?? 'starter',
        status: sub?.status ?? 'trialing',
        seats: sub?.seats ?? 3,
        productLimit: sub?.product_limit ?? 500,
        productsUsed: products?.n ?? 0,
        currentPeriodEnd: sub?.current_period_end ? new Date(sub.current_period_end).toISOString() : null,
      },
      members: members?.n ?? 0,
      projects: projects?.n ?? 0,
    };
  });
}
