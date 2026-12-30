import type { Organization, Role, Session, User } from '@catalogos/shared';
import { getDb } from '../db/index.js';
import { signToken, slugify } from '../lib/auth.js';
import { HttpError } from '../lib/errors.js';

export interface SessionUserRow {
  id: string;
  email: string;
  full_name: string;
  is_internal: boolean;
  session_version?: number;
  created_at: string;
}

export function mapUser(row: SessionUserRow): User {
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    isInternal: row.is_internal,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export function mapOrganization(row: Record<string, unknown>): Organization {
  return {
    id: row.id as string,
    name: row.name as string,
    slug: row.slug as string,
    industry: (row.industry as string) ?? null,
    productCategory: (row.product_category as string) ?? null,
    country: (row.country as string) ?? null,
    unitSystem: (row.unit_system as 'metric' | 'imperial') ?? 'metric',
    logoUrl: (row.logo_url as string) ?? null,
    plan: row.plan as string,
    productLimit: Number(row.product_limit),
    createdAt: new Date(row.created_at as string).toISOString(),
  };
}

export async function getSession(userId: string, organizationId: string): Promise<Session> {
  const db = await getDb();
  const user = await db.one<SessionUserRow>(
    'select id, email, full_name, is_internal, session_version, created_at from users where id = $1',
    [userId],
  );
  if (!user) throw new HttpError(401, 'Account not found');
  const org = await db.one('select * from organizations where id = $1', [organizationId]);
  if (!org) throw new HttpError(403, 'Organization not found');
  const membership = await db.one<{ role: Role }>(
    'select role from organization_members where user_id = $1 and organization_id = $2',
    [userId, organizationId],
  );
  if (!membership) throw new HttpError(403, 'You are not a member of this organization');

  return issueSession({ user, organization: org, role: membership.role });
}

/**
 * Builds a session from rows that were already validated. Keeping signing separate
 * from the transaction lets acceptance assemble its session from the committed
 * transaction result instead of re-reading the database after commit.
 */
export async function issueSession(input: {
  user: SessionUserRow;
  organization: Record<string, unknown>;
  role: Role;
}): Promise<Session> {
  const token = await signToken({
    userId: input.user.id,
    organizationId: input.organization.id as string,
    role: input.role,
    email: input.user.email,
    isInternal: input.user.is_internal,
    sessionVersion: Number(input.user.session_version ?? 0),
  });

  return {
    token,
    user: mapUser(input.user),
    organization: mapOrganization(input.organization),
    role: input.role,
  };
}

const PLAN_LIMITS: Record<string, { products: number; seats: number }> = {
  starter: { products: 500, seats: 3 },
  growth: { products: 2000, seats: 10 },
  professional: { products: 10000, seats: 25 },
};

/**
 * Creates a user, an isolated organization workspace, ownership, trial subscription and
 * the default export templates. All tenant bootstrap lives here so signup and seeding agree.
 */
export async function createWorkspace(input: {
  email: string;
  fullName: string;
  passwordHash: string | null;
  organizationName: string;
  industry: string | null;
  country: string | null;
  plan?: string;
  isInternal?: boolean;
  seed?: boolean;
}): Promise<{ user: User; organization: Organization; session: Session }> {
  const db = await getDb();
  const plan = input.plan ?? 'starter';
  const limits = PLAN_LIMITS[plan] ?? PLAN_LIMITS.starter!;

  let slug = slugify(input.organizationName);
  const clash = await db.one('select id from organizations where slug = $1', [slug]);
  if (clash) slug = `${slug}-${Math.random().toString(36).slice(2, 6)}`;

  const org = await db.one(
    `insert into organizations (name, slug, industry, country, plan, product_limit)
     values ($1, $2, $3, $4, $5, $6) returning *`,
    [input.organizationName, slug, input.industry, input.country, plan, limits.products],
  );
  if (!org) throw new HttpError(500, 'Could not create the workspace');

  const user = await db.one<SessionUserRow>(
    `insert into users (email, full_name, password_hash, is_internal)
     values (lower($1), $2, $3, $4) returning id, email, full_name, is_internal, created_at`,
    [input.email, input.fullName, input.passwordHash, input.isInternal ?? false],
  );
  if (!user) throw new HttpError(500, 'Could not create the account');

  await db.query('insert into organization_members (organization_id, user_id, role) values ($1, $2, $3)', [
    org.id,
    user.id,
    'owner',
  ]);

  await db.query(
    `insert into subscriptions (organization_id, plan, status, seats, product_limit, current_period_end)
     values ($1, $2, 'trialing', $3, $4, now() + interval '14 days')`,
    [org.id, plan, limits.seats, limits.products],
  );

  await createDefaultTemplates(org.id as string);
  const session = await getSession(user.id, org.id as string);
  return { user: mapUser(user), organization: mapOrganization(org), session };
}

export async function createDefaultTemplates(organizationId: string): Promise<void> {
  const db = await getDb();
  const existing = await db.one('select id from export_templates where organization_id = $1 limit 1', [organizationId]);
  if (existing) return;
  const standard = [
    { column: 'SKU', source: 'field', attributeKey: 'sku' },
    { column: 'Product name', source: 'field', attributeKey: 'name' },
    { column: 'Product family', source: 'field', attributeKey: 'product_family' },
    { column: 'Name resolution status', source: 'field', attributeKey: 'name_resolution_status' },
    { column: 'Description', source: 'field', attributeKey: 'description' },
    { column: 'Brand', source: 'field', attributeKey: 'brand' },
    { column: 'Category', source: 'field', attributeKey: 'category' },
    { column: 'Status', source: 'field', attributeKey: 'status' },
  ];
  await db.query(
    `insert into export_templates (organization_id, name, format, mapping, is_default)
     values ($1, 'Standard catalogue', 'xlsx', $2::jsonb, true)`,
    [organizationId, JSON.stringify(standard)],
  );
  await db.query(
    `insert into export_templates (organization_id, name, format, mapping, is_default)
     values ($1, 'Flat distributor feed', 'csv', $2::jsonb, false)`,
    [
      organizationId,
      JSON.stringify([
        ...standard,
        { column: 'ETIM class', source: 'classification', attributeKey: 'etim_class' },
        { column: 'All specifications', source: 'attributes' },
      ]),
    ],
  );
}
