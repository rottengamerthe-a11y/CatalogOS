import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Role } from '@catalogos/shared';
import {
  acceptInviteAuthenticatedSchema,
  acceptInviteSchema,
  loginSchema,
  registerSchema,
} from '@catalogos/shared';
import { getDb, withTransaction, type Db } from '../db/index.js';
import { hashPassword, verifyPassword } from '../lib/auth.js';
import { hashInviteToken } from '../lib/invitations.js';
import { badRequest, conflict, isUniqueViolation, tooManyRequests, unauthorized } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { createWorkspace, getSession, issueSession, type SessionUserRow } from '../services/workspace.js';
import { requireAuth } from '../lib/context.js';
import { env } from '../env.js';
import { FixedWindowRateLimiter } from '../lib/rate-limit.js';

interface InvitationRow {
  id: string;
  user_id: string | null;
  organization_id: string;
  email: string;
  role: string;
}

interface AccountRow extends SessionUserRow {
  password_hash: string | null;
}

interface AcceptedSession {
  user: AccountRow;
  organization: Record<string, unknown>;
  role: Role;
}

const INVALID_INVITE = 'This invitation link is invalid or has expired';
const CREDENTIAL_CHANGED = 'ACCEPTANCE_CREDENTIAL_CHANGED';

/**
 * Acceptance has a stricter budget than the global limiter. The per-IP window is
 * deliberately relaxed only in the test environment so unrelated acceptance tests do
 * not exhaust a shared bucket; the production window is enforced by the route-level
 * rate limit below as well. The per-token window stays active in every environment and
 * is the last line of defence against password guessing with a leaked token.
 */
const acceptancePerIp = new FixedWindowRateLimiter(env.nodeEnv === 'test' ? 10_000 : 30, 60_000);
const acceptancePerToken = new FixedWindowRateLimiter(5, 60_000);

const DEFAULT_LOGIN_PER_IP = env.nodeEnv === 'test' ? 10_000 : 10;
const DEFAULT_LOGIN_PER_ACCOUNT_IP = env.nodeEnv === 'test' ? 10_000 : 5;
const DEFAULT_REGISTER_PER_IP = env.nodeEnv === 'test' ? 10_000 : 5;

let loginPerIp = new FixedWindowRateLimiter(DEFAULT_LOGIN_PER_IP, 60_000);
let loginPerAccountIp = new FixedWindowRateLimiter(DEFAULT_LOGIN_PER_ACCOUNT_IP, 60_000);
let registerPerIp = new FixedWindowRateLimiter(DEFAULT_REGISTER_PER_IP, 60_000);

export function configureAuthRateLimitersForTest(limits?: {
  loginPerIp?: number;
  loginPerAccountIp?: number;
  registerPerIp?: number;
  windowMs?: number;
}): void {
  const windowMs = limits?.windowMs ?? 60_000;
  loginPerIp = new FixedWindowRateLimiter(limits?.loginPerIp ?? DEFAULT_LOGIN_PER_IP, windowMs);
  loginPerAccountIp = new FixedWindowRateLimiter(limits?.loginPerAccountIp ?? DEFAULT_LOGIN_PER_ACCOUNT_IP, windowMs);
  registerPerIp = new FixedWindowRateLimiter(limits?.registerPerIp ?? DEFAULT_REGISTER_PER_IP, windowMs);
}

function enforceFixedLimit(reply: FastifyReply, limiter: FixedWindowRateLimiter, key: string): void {
  const decision = limiter.consume(key);
  if (!decision.allowed) {
    reply.header('Retry-After', String(decision.retryAfterSeconds));
    throw tooManyRequests();
  }
}

function hashAccountIpKey(email: string, ip: string): string {
  return createHash('sha256').update(`${email.trim().toLowerCase()}|${ip}`).digest('hex');
}

function invalidInvite() {
  return badRequest(INVALID_INVITE);
}

function enforceAcceptanceRateLimit(reply: FastifyReply, ip: string, tokenHash: string): void {
  const perIp = acceptancePerIp.consume(ip);
  if (!perIp.allowed) {
    reply.header('Retry-After', String(perIp.retryAfterSeconds));
    throw tooManyRequests();
  }
  const perToken = acceptancePerToken.consume(tokenHash);
  if (!perToken.allowed) {
    reply.header('Retry-After', String(perToken.retryAfterSeconds));
    throw tooManyRequests();
  }
}

const LIVE_INVITATION_WHERE = `
  token_hash = $1
    and accepted_at is null
    and revoked_at is null
    and expires_at > now()
`;

/**
 * Re-checks seat availability at the point of acceptance. Active members and other
 * live pending invitations reserve seats; the invitation being accepted is excluded
 * because its reservation becomes the new membership.
 *
 * A missing subscription row fails closed. Subscription and seat mutations must take
 * the same organization row lock; otherwise a future plan change could race this check.
 */
async function assertSeatAvailable(tx: Db, organizationId: string, invitationId: string): Promise<void> {
  const sub = await tx.one<{ seats: number }>('select seats from subscriptions where organization_id = $1', [
    organizationId,
  ]);
  if (!sub) {
    throw conflict('This workspace has no active subscription, so seats cannot be allocated.');
  }
  const usage = await tx.one<{ n: number }>(
    `select count(*)::int as n from (
       select 1 from organization_members where organization_id = $1
       union all
       select 1 from invitations
        where organization_id = $1
          and id <> $2
          and accepted_at is null
          and revoked_at is null
          and expires_at > now()
     ) seats`,
    [organizationId, invitationId],
  );
  if (usage && usage.n >= sub.seats) {
    throw conflict(
      `Your plan includes ${sub.seats} seats. This invitation cannot be accepted until a seat is available.`,
    );
  }
}

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/auth/register',
    {
      config: {
        rateLimit: {
          max: env.nodeEnv === 'test' ? 10_000 : 5,
          timeWindow: '1 minute',
          keyGenerator: (request) => request.ip,
        },
      },
    },
    async (request, reply) => {
      enforceFixedLimit(reply, registerPerIp, request.ip);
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
    },
  );

  app.post(
    '/api/auth/login',
    {
      config: {
        rateLimit: {
          max: env.nodeEnv === 'test' ? 10_000 : 10,
          timeWindow: '1 minute',
          keyGenerator: (request) => request.ip,
        },
      },
    },
    async (request, reply) => {
      enforceFixedLimit(reply, loginPerIp, request.ip);
      const input = loginSchema.parse(request.body);
      enforceFixedLimit(reply, loginPerAccountIp, hashAccountIpKey(input.email, request.ip));
      const db = await getDb();
      const user = await db.one<{ id: string; password_hash: string | null; email: string }>(
        'select id, password_hash, email from users where lower(email) = lower($1)',
        [input.email],
      );
      if (!user || !(await verifyPassword(input.password, user.password_hash))) {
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
    },
  );

  app.get('/api/auth/me', async (request) => {
    const auth = requireAuth(request.auth);
    return getSession(auth.userId, auth.organizationId);
  });

  /**
   * Public invitation acceptance.
   *
   * `email` is optional for the token-only flow used by a new or password-less
   * account. When the invited account already has a password, `email` is required and
   * the supplied password is verified against the existing hash: the invitation can
   * never reset or overwrite that password.
   *
   * The live-invitation check runs before any password hashing or verification, so
   * random, expired, revoked and already-used tokens do not trigger scrypt work. All
   * state is re-checked under the organization lock inside the transaction. The
   * session is assembled from the committed transaction result and signed only after
   * commit.
   */
  app.post(
    '/api/auth/accept-invite',
    {
      config: {
        rateLimit: {
          max: env.nodeEnv === 'test' ? 10_000 : 10,
          timeWindow: '1 minute',
          keyGenerator: (request) => request.ip,
        },
      },
    },
    async (request, reply) => {
      const input = acceptInviteSchema.parse(request.body);
      const tokenHash = hashInviteToken(input.token);
      enforceAcceptanceRateLimit(reply, request.ip, tokenHash);

      const suppliedEmail = input.email?.trim().toLowerCase() ?? null;
      const db = await getDb();

      // Cheap, state-aware preflight. This must reject unusable tokens before the
      // expensive scrypt path. The transaction repeats every check authoritatively.
      const preview = await db.one<InvitationRow>(
        `select id, user_id, organization_id, email, role
           from invitations
          where ${LIVE_INVITATION_WHERE}`,
        [tokenHash],
      );
      if (!preview) throw invalidInvite();
      if (suppliedEmail && suppliedEmail !== preview.email.toLowerCase()) throw invalidInvite();

      const account = await db.one<AccountRow>(
        `select id, email, full_name, is_internal, session_version, created_at, password_hash
           from users
          where lower(email) = lower($1)`,
        [preview.email],
      );
      const existingHash = account?.password_hash ?? null;
      if (existingHash && !suppliedEmail) throw invalidInvite();

      let verifiedHash: string | null = null;
      let preparedPasswordHash: string | null = null;
      if (existingHash) {
        if (!(await verifyPassword(input.password, existingHash))) throw invalidInvite();
        verifiedHash = existingHash;
      } else {
        preparedPasswordHash = await hashPassword(input.password);
      }

      let accepted: AcceptedSession;
      try {
        accepted = await withTransaction(async (tx) => {
          // Organization → user → membership → invitation. Audit inserts take an
          // implicit FK key-share lock on the organization and actor user; both are
          // already held here, so no inverse lock is introduced.
          const org = await tx.one<Record<string, unknown>>(
            'select * from organizations where id = $1 for update',
            [preview.organization_id],
          );
          if (!org) throw invalidInvite();

          const invitation = await tx.one<InvitationRow>(
            `select id, user_id, organization_id, email, role
               from invitations
              where ${LIVE_INVITATION_WHERE}`,
            [tokenHash],
          );
          if (!invitation || invitation.organization_id !== preview.organization_id) throw invalidInvite();
          if (suppliedEmail && suppliedEmail !== invitation.email.toLowerCase()) throw invalidInvite();

          // A user bound at issuance must still be the exact invited address.
          if (invitation.user_id) {
            const bound = await tx.one<AccountRow>(
              `select id, email, full_name, is_internal, session_version, created_at, password_hash
                 from users
                where id = $1
                for update`,
              [invitation.user_id],
            );
            if (bound && bound.email.toLowerCase() !== invitation.email.toLowerCase()) throw invalidInvite();
            if (bound && bound.password_hash !== null && bound.password_hash !== verifiedHash) {
              throw new Error(CREDENTIAL_CHANGED);
            }
          }

          // The invitation email is authoritative; no client-supplied identity is used.
          const existing = await tx.one<AccountRow>(
            `select id, email, full_name, is_internal, session_version, created_at, password_hash
               from users
              where lower(email) = lower($1)
              for update`,
            [invitation.email],
          );
          if (existing && existing.password_hash !== null) {
            if (!suppliedEmail) throw invalidInvite();
            if (existing.password_hash !== verifiedHash) throw new Error(CREDENTIAL_CHANGED);
          }

          let sessionUser: AccountRow;
          let passwordWasSet = false;
          if (existing) {
            sessionUser = existing;
          } else {
            if (!preparedPasswordHash) throw new Error(CREDENTIAL_CHANGED);
            const created = await tx.one<AccountRow>(
              `insert into users (email, full_name, password_hash, is_internal)
               values (lower($1), $2, $3, false)
               returning id, email, full_name, is_internal, session_version, created_at, password_hash`,
              [invitation.email, invitation.email.split('@')[0], preparedPasswordHash],
            );
            if (!created) throw new Error('Could not create the invited account');
            sessionUser = created;
            passwordWasSet = true;
          }

          if (sessionUser.password_hash === null) {
            if (!preparedPasswordHash) throw new Error(CREDENTIAL_CHANGED);
            // Set a password only where none exists. The row is locked, and the SQL
            // condition is a second guard against a concurrent password write.
            const updated = await tx.one<AccountRow>(
              `update users set password_hash = $1
                where id = $2 and password_hash is null
                returning id, email, full_name, is_internal, session_version, created_at, password_hash`,
              [preparedPasswordHash, sessionUser.id],
            );
            if (!updated) throw new Error(CREDENTIAL_CHANGED);
            sessionUser = updated;
            passwordWasSet = true;
          } else if (!passwordWasSet && (!verifiedHash || sessionUser.password_hash !== verifiedHash)) {
            throw new Error(CREDENTIAL_CHANGED);
          }

          // Role binding: an invitation can never re-add an existing member with a
          // different role, which would otherwise be a privilege escalation.
          const membership = await tx.one<{ role: Role }>(
            'select role from organization_members where organization_id = $1 and user_id = $2 for update',
            [invitation.organization_id, sessionUser.id],
          );
          if (membership && membership.role !== invitation.role) throw invalidInvite();

          const role = (membership?.role ?? (invitation.role as Role)) as Role;
          if (!membership) {
            await assertSeatAvailable(tx, invitation.organization_id, invitation.id);
            await tx.query(
              'insert into organization_members (organization_id, user_id, role) values ($1, $2, $3)',
              [invitation.organization_id, sessionUser.id, invitation.role],
            );
          }

          // Consume the invitation at the point of mutation.
          const claimed = await tx.one<{ id: string }>(
            `update invitations set accepted_at = now(), user_id = $1
              where id = $2
                and accepted_at is null
                and revoked_at is null
                and expires_at > now()
              returning id`,
            [sessionUser.id, invitation.id],
          );
          if (!claimed) throw invalidInvite();

          // A newly set password invalidates any earlier session for the account
          // before the new one exists. Credential acceptance leaves the existing
          // password (and an existing session in another organization) untouched.
          if (passwordWasSet) {
            const bumped = await tx.one<{ session_version: number }>(
              'update users set session_version = session_version + 1 where id = $1 returning session_version',
              [sessionUser.id],
            );
            sessionUser = { ...sessionUser, session_version: Number(bumped?.session_version ?? 0) };
          }

          await recordAudit(
            request,
            {
              organizationId: invitation.organization_id,
              actorId: sessionUser.id,
              action: 'invitation.accepted',
              entityType: 'user',
              entityId: sessionUser.id,
              metadata: { role, mode: passwordWasSet ? 'password' : 'credentials' },
            },
            tx,
          );

          return { user: sessionUser, organization: org, role };
        });
      } catch (error) {
        if ((error as Error).message === CREDENTIAL_CHANGED) {
          throw conflict('The account changed while accepting the invitation. Please try again.');
        }
        // Two invitations for the same new email can be accepted concurrently in
        // different organizations. One user insert wins; the other is a clean conflict
        // and its transaction (including the invitation) rolls back.
        if (isUniqueViolation(error)) {
          throw conflict(
            'An account with this email already exists. Sign in and accept the invitation from your account.',
          );
        }
        throw error;
      }

      // Never issue a session before the database transaction has committed, and
      // never re-read the rows the transaction already validated.
      return issueSession(accepted);
    },
  );

  /**
   * Authenticated acceptance for an account that already has a password.
   *
   * Possessing the token is not enough: the caller must already be signed in as the
   * exact invited email. The password is never read or changed, and the membership
   * is created before the invitation is consumed.
   */
  app.post('/api/auth/accept-invite/authenticated', async (request) => {
    const auth = requireAuth(request.auth);
    const input = acceptInviteAuthenticatedSchema.parse(request.body);
    const tokenHash = hashInviteToken(input.token);

    const accepted = await withTransaction(async (tx) => {
      const probe = await tx.one<{ organization_id: string }>(
        'select organization_id from invitations where token_hash = $1',
        [tokenHash],
      );
      if (!probe) throw invalidInvite();
      const org = await tx.one<Record<string, unknown>>(
        'select * from organizations where id = $1 for update',
        [probe.organization_id],
      );
      if (!org) throw invalidInvite();

      const invitation = await tx.one<InvitationRow>(
        `select id, user_id, organization_id, email, role
           from invitations
          where ${LIVE_INVITATION_WHERE}`,
        [tokenHash],
      );
      if (!invitation) throw invalidInvite();

      // auth.email was re-read from the database by the request hook, so a forged
      // token claim cannot satisfy this binding.
      if (invitation.email.toLowerCase() !== auth.email.toLowerCase()) {
        throw badRequest('This invitation is not valid for the signed-in account');
      }

      const user = await tx.one<AccountRow>(
        `select id, email, full_name, is_internal, session_version, created_at, password_hash
           from users
          where id = $1
          for update`,
        [auth.userId],
      );
      if (!user || user.email.toLowerCase() !== invitation.email.toLowerCase()) throw invalidInvite();
      if (user.password_hash === null) {
        throw badRequest('Open the invitation link and set a password to finish joining.');
      }

      const membership = await tx.one<{ role: Role }>(
        'select role from organization_members where organization_id = $1 and user_id = $2 for update',
        [invitation.organization_id, user.id],
      );
      if (membership && membership.role !== invitation.role) {
        throw badRequest('This invitation is no longer valid for this account');
      }

      const role = (membership?.role ?? (invitation.role as Role)) as Role;
      if (!membership) {
        await assertSeatAvailable(tx, invitation.organization_id, invitation.id);
        await tx.query(
          'insert into organization_members (organization_id, user_id, role) values ($1, $2, $3)',
          [invitation.organization_id, user.id, invitation.role],
        );
      }

      const claimed = await tx.one<{ id: string }>(
        `update invitations set accepted_at = now(), user_id = $1
          where id = $2
            and accepted_at is null
            and revoked_at is null
            and expires_at > now()
          returning id`,
        [user.id, invitation.id],
      );
      if (!claimed) throw invalidInvite();

      await recordAudit(
        request,
        {
          organizationId: invitation.organization_id,
          actorId: user.id,
          action: 'invitation.accepted',
          entityType: 'user',
          entityId: user.id,
          metadata: { role, mode: 'authenticated' },
        },
        tx,
      );

      return { user, organization: org, role };
    });

    return issueSession(accepted);
  });

  app.post('/api/auth/refresh', async (request) => {
    // The request hook has already verified the token, membership and session version.
    const auth = requireAuth(request.auth);
    return getSession(auth.userId, auth.organizationId);
  });

  app.post('/api/auth/logout', async (request) => {
    const auth = requireAuth(request.auth);
    const db = await getDb();
    await db.query('update users set session_version = session_version + 1 where id = $1', [auth.userId]);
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
