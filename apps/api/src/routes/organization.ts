import type { FastifyInstance } from 'fastify';
import { inviteMemberSchema, updateMemberSchema, updateOrganizationSchema } from '@catalogos/shared';
import { getDb, withTransaction } from '../db/index.js';
import { requireAuth } from '../lib/context.js';
import { requirePermission } from '../lib/permissions.js';
import { conflict, isUniqueViolation, notFound } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { mapOrganization } from '../services/workspace.js';
import { createInviteToken, hashInviteToken, INVITE_TTL_DAYS } from '../lib/invitations.js';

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

  /**
   * Creates or replaces an email-keyed invitation.
   *
   * No user or membership row is created before acceptance. A repeat invite for the
   * same organization/email revokes the previous pending token in the same
   * transaction, so only the newest link can be used.
   */
  app.post('/api/members/invite', async (request, reply) => {
    const auth = requirePermission(request.auth, 'members:manage');
    const input = inviteMemberSchema.parse(request.body);
    const email = input.email.trim().toLowerCase();
    const token = createInviteToken();
    const tokenHash = hashInviteToken(token);

    let requiresPassword: boolean;
    try {
      requiresPassword = await withTransaction(async (tx) => {
        // Serialises invitation issuance per organization so the seat count and the
        // one-live-invitation rule cannot be raced by concurrent requests.
        const org = await tx.one('select id from organizations where id = $1 for update', [auth.organizationId]);
        if (!org) throw notFound('Organization not found');

        const existing = await tx.one<{ id: string; password_hash: string | null }>(
          'select id, password_hash from users where lower(email) = $1',
          [email],
        );
        const needsPassword = !existing || existing.password_hash === null;

        if (existing) {
          const already = await tx.one(
            'select id from organization_members where organization_id = $1 and user_id = $2',
            [auth.organizationId, existing.id],
          );
          if (already) throw conflict('This person is already a member of the workspace');
        }

        const sub = await tx.one<{ seats: number }>(
          'select seats from subscriptions where organization_id = $1',
          [auth.organizationId],
        );
        // Fail closed: a missing subscription must never silently disable the seat
        // cap. Seat/subscription mutations must acquire the same organization lock.
        if (!sub) {
          throw conflict('This workspace has no active subscription, so seats cannot be allocated.');
        }
        // Active members and other live pending invitations consume seats. The
        // invitation for this email is about to be replaced, so exclude it.
        const usage = await tx.one<{ n: number }>(
          `select count(*)::int as n from (
             select 1 from organization_members where organization_id = $1
             union all
             select 1 from invitations
              where organization_id = $1
                and accepted_at is null
                and revoked_at is null
                and expires_at > now()
                and lower(email) <> $2
           ) seats`,
          [auth.organizationId, email],
        );
        if (usage && usage.n >= sub.seats) {
          throw conflict(`Your plan includes ${sub.seats} seats. Remove a member or upgrade your plan.`);
        }

        // Resend semantics: revoke the previous live token before issuing a new one.
        await tx.query(
          `update invitations set revoked_at = now()
            where organization_id = $1
              and lower(email) = $2
              and accepted_at is null
              and revoked_at is null`,
          [auth.organizationId, email],
        );

        // Email-keyed invitation. user_id is recorded for an existing account only
        // as history; it is never used to create a row before acceptance.
        const invitation = await tx.one<{ id: string }>(
          `insert into invitations (organization_id, user_id, email, role, token_hash, expires_at, created_by)
           values ($1, $2, $3, $4, $5, now() + ($6::text || ' days')::interval, $7)
           returning id`,
          [auth.organizationId, existing?.id ?? null, email, input.role, tokenHash, INVITE_TTL_DAYS, auth.userId],
        );
        if (!invitation) throw new Error('Could not create the invitation');

        await recordAudit(
          request,
          {
            organizationId: auth.organizationId,
            actorId: auth.userId,
            action: 'member.invited',
            entityType: 'invitation',
            entityId: invitation.id,
            metadata: { email, role: input.role, requiresPassword: needsPassword },
          },
          tx,
        );

        return needsPassword;
      });
    } catch (error) {
      // A concurrent duplicate that slips past the organization lock is still a
      // clean conflict, never a raw database error.
      if (isUniqueViolation(error)) throw conflict('An invitation for this email is already pending');
      throw error;
    }

    // The raw token is returned exactly once, for out-of-band delivery. It is never
    // stored or logged; the database only keeps its SHA-256 hash.
    return reply.code(201).send({ email, role: input.role, requiresPassword, inviteToken: token });
  });

  /** Pending invitations for the current organization (never exposes token hashes). */
  app.get('/api/invitations', async (request) => {
    const auth = requirePermission(request.auth, 'members:manage');
    const db = await getDb();
    const rows = await db.query(
      `select id, email, role, expires_at, created_at
         from invitations
        where organization_id = $1
          and accepted_at is null
          and revoked_at is null
          and expires_at > now()
        order by created_at desc`,
      [auth.organizationId],
    );
    return rows.map((r) => ({
      id: r.id as string,
      email: r.email as string,
      role: r.role as string,
      expiresAt: new Date(r.expires_at as string).toISOString(),
      createdAt: new Date(r.created_at as string).toISOString(),
    }));
  });

  /** Revokes one pending invitation without deleting its history. */
  app.delete('/api/invitations/:id', async (request) => {
    const auth = requirePermission(request.auth, 'members:manage');
    const { id } = request.params as { id: string };

    await withTransaction(async (tx) => {
      // Organization → user → invitation. The audit insert below takes an implicit
      // FK key-share lock on the organization and actor user; acquiring both before
      // touching the invitation prevents a deadlock with acceptance or issuance,
      // which hold the organization lock first.
      const org = await tx.one('select id from organizations where id = $1 for update', [auth.organizationId]);
      if (!org) throw notFound('Organization not found');
      await tx.one('select id from users where id = $1 for key share', [auth.userId]);

      const revoked = await tx.one<{ email: string; role: string }>(
        `update invitations set revoked_at = now()
          where id = $1
            and organization_id = $2
            and accepted_at is null
            and revoked_at is null
          returning email, role`,
        [id, auth.organizationId],
      );
      if (!revoked) throw notFound('Invitation not found');
      await recordAudit(
        request,
        {
          organizationId: auth.organizationId,
          actorId: auth.userId,
          action: 'invitation.revoked',
          entityType: 'invitation',
          entityId: id,
          metadata: { email: revoked.email, role: revoked.role },
        },
        tx,
      );
    });

    return { ok: true };
  });

  app.patch('/api/members/:id', async (request) => {
    const auth = requirePermission(request.auth, 'members:manage');
    const { id } = request.params as { id: string };
    const input = updateMemberSchema.parse(request.body);

    await withTransaction(async (tx) => {
      // Consistent lock order with acceptance: organization, user, membership,
      // invitation. This prevents deadlocks between member management and a
      // concurrent invitation acceptance.
      await tx.one('select id from organizations where id = $1 for update', [auth.organizationId]);
      const member = await tx.one<{ role: string; user_id: string }>(
        'select role, user_id from organization_members where id = $1 and organization_id = $2',
        [id, auth.organizationId],
      );
      if (!member) throw notFound('Member not found');
      if (member.role === 'owner') throw conflict('The owner role cannot be changed here');

      await tx.one('select id from users where id = $1 for update', [member.user_id]);
      const locked = await tx.one(
        'select id from organization_members where id = $1 and organization_id = $2 for update',
        [id, auth.organizationId],
      );
      if (!locked) throw notFound('Member not found');

      await tx.query('update organization_members set role = $1 where id = $2', [input.role, id]);
      // Invalidate every token issued with the previous role.
      await tx.query('update users set session_version = session_version + 1 where id = $1', [member.user_id]);
      await recordAudit(
        request,
        {
          organizationId: auth.organizationId,
          actorId: auth.userId,
          action: 'member.role_changed',
          entityType: 'member',
          entityId: member.user_id,
          metadata: { from: member.role, to: input.role },
        },
        tx,
      );
    });

    return { ok: true };
  });

  app.delete('/api/members/:id', async (request) => {
    const auth = requirePermission(request.auth, 'members:manage');
    const { id } = request.params as { id: string };

    await withTransaction(async (tx) => {
      // Same lock order as acceptance (organization, user, membership, invitation).
      await tx.one('select id from organizations where id = $1 for update', [auth.organizationId]);
      const member = await tx.one<{ role: string; user_id: string; email: string }>(
        `select m.role, m.user_id, u.email
           from organization_members m join users u on u.id = m.user_id
          where m.id = $1 and m.organization_id = $2`,
        [id, auth.organizationId],
      );
      if (!member) throw notFound('Member not found');
      if (member.role === 'owner') throw conflict('The workspace owner cannot be removed');

      await tx.one('select id from users where id = $1 for update', [member.user_id]);
      const locked = await tx.one(
        'select id from organization_members where id = $1 and organization_id = $2 for update',
        [id, auth.organizationId],
      );
      if (!locked) throw notFound('Member not found');

      await tx.query('delete from organization_members where id = $1', [id]);
      // Belt and braces: the membership is gone (fail closed), and old tokens are
      // revoked so a later re-invite cannot revive a previously issued session.
      await tx.query('update users set session_version = session_version + 1 where id = $1', [member.user_id]);
      // A removed member must not be revived by an invitation already in flight.
      await tx.query(
        `update invitations set revoked_at = now()
          where organization_id = $1
            and lower(email) = lower($2)
            and accepted_at is null
            and revoked_at is null`,
        [auth.organizationId, member.email],
      );
      await recordAudit(
        request,
        {
          organizationId: auth.organizationId,
          actorId: auth.userId,
          action: 'member.removed',
          entityType: 'member',
          entityId: member.user_id,
        },
        tx,
      );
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
