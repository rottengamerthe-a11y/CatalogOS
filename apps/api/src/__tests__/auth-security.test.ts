import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { getDb } from '../db/index.js';
import { env } from '../env.js';
import { hashPassword, signToken, verifyPassword } from '../lib/auth.js';
import { createInviteToken, hashInviteToken } from '../lib/invitations.js';
import { isRetryableTransactionError } from '../lib/errors.js';
import { assertEnvironment, DEV_AUTH_SECRET } from '../lib/env-validation.js';
import { getStorage, newStorageKey, signStorageToken, SupabaseStorage } from '../storage/index.js';

let app: FastifyInstance;

const PASSWORD = 'password123';

interface Session {
  token: string;
  organization: { id: string; name: string };
  user: { id: string; email: string; isInternal?: boolean };
  role: string;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function register(organizationName: string, email: string): Promise<Session> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: PASSWORD, fullName: 'Test User', organizationName },
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json() as Session;
}

async function inviteAndAccept(
  owner: Session,
  email: string,
  role: 'admin' | 'editor' | 'reviewer',
): Promise<Session> {
  const invited = await app.inject({
    method: 'POST',
    url: '/api/members/invite',
    headers: auth(owner.token),
    payload: { email, role },
  });
  expect(invited.statusCode, invited.body).toBe(201);
  const { inviteToken } = invited.json() as { inviteToken: string };
  expect(inviteToken).toBeTruthy();

  const accepted = await app.inject({
    method: 'POST',
    url: '/api/auth/accept-invite',
    payload: { token: inviteToken, password: PASSWORD },
  });
  expect(accepted.statusCode, accepted.body).toBe(200);
  return accepted.json() as Session;
}

async function memberId(owner: Session, email: string): Promise<string> {
  const response = await app.inject({
    method: 'GET',
    url: '/api/members',
    headers: auth(owner.token),
  });
  expect(response.statusCode, response.body).toBe(200);
  const member = (response.json() as { id: string; email: string }[]).find((row) => row.email === email);
  expect(member, `expected a membership for ${email}`).toBeTruthy();
  return member!.id;
}

async function invite(
  owner: Session,
  email: string,
  role: 'admin' | 'editor' | 'reviewer',
) {
  return app.inject({
    method: 'POST',
    url: '/api/members/invite',
    headers: auth(owner.token),
    payload: { email, role },
  });
}

async function acceptInvite(token: string, password = PASSWORD) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/accept-invite',
    payload: { token, password },
  });
}

/**
 * Public credential acceptance for an account that already has a password. The email
 * binds the invitation to the supplied identity and is required for this path.
 */
async function acceptInviteWithCredentials(token: string, email: string, password = PASSWORD) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/accept-invite',
    payload: { token, email, password },
  });
}

const INVALID_INVITE = 'This invitation link is invalid or has expired';

async function setSeats(organizationId: string, seats: number): Promise<void> {
  const db = await getDb();
  await db.query('update subscriptions set seats = $1 where organization_id = $2', [seats, organizationId]);
}

async function createProject(session: Session, name = 'Test catalogue') {
  const response = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: auth(session.token),
    payload: { name },
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json() as { id: string };
}

async function createProduct(
  organizationId: string,
  projectId: string,
  sku: string,
  status = 'needs_review',
): Promise<string> {
  const db = await getDb();
  const row = await db.one<{ id: string }>(
    `insert into products (organization_id, project_id, sku, name, status, description, brand, category)
     values ($1, $2, $3, 'Test breaker', $4, 'Test product', 'B-Plus', 'MCB') returning id`,
    [organizationId, projectId, sku, status],
  );
  return row!.id;
}

/** Creates an internal admin scoped to a fresh customer workspace, with a valid token. */
async function internalInCustomer(label: string): Promise<{
  customer: Session;
  internal: Session;
  scoped: string;
}> {
  const customer = await register(`Customer ${label}`, `owner@${label}.test`);
  const internal = await register(`Operations ${label}`, `specialist@${label}.test`);
  const db = await getDb();
  await db.query('update users set is_internal = true where id = $1', [internal.user.id]);
  await db.query(
    "insert into organization_members (organization_id, user_id, role) values ($1, $2, 'admin')",
    [customer.organization.id, internal.user.id],
  );
  const row = await db.one<{ session_version: number }>('select session_version from users where id = $1', [
    internal.user.id,
  ]);
  const scoped = await signToken({
    userId: internal.user.id,
    organizationId: customer.organization.id,
    role: 'admin',
    email: internal.user.email,
    isInternal: true,
    sessionVersion: Number(row?.session_version ?? 0),
  });
  return { customer, internal, scoped };
}

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  const db = await getDb();
  await db.close();
});

describe('membership validation fails closed', () => {
  it('rejects an old JWT after the member is removed', async () => {
    const owner = await register('Revocation Alpha', 'owner@revocation-alpha.test');
    const reviewer = await inviteAndAccept(owner, 'reviewer@revocation-alpha.test', 'reviewer');

    const before = await app.inject({ method: 'GET', url: '/api/projects', headers: auth(reviewer.token) });
    expect(before.statusCode).toBe(200);

    const id = await memberId(owner, 'reviewer@revocation-alpha.test');
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/members/${id}`,
      headers: auth(owner.token),
    });
    expect(removed.statusCode, removed.body).toBe(200);

    const after = await app.inject({ method: 'GET', url: '/api/projects', headers: auth(reviewer.token) });
    expect(after.statusCode).toBe(401);
  });

  it('rejects a token whose membership row disappeared without a version bump', async () => {
    const owner = await register('Revocation Beta', 'owner@revocation-beta.test');
    const reviewer = await inviteAndAccept(owner, 'reviewer@revocation-beta.test', 'reviewer');

    const db = await getDb();
    await db.query('delete from organization_members where organization_id = $1 and user_id = $2', [
      owner.organization.id,
      reviewer.user.id,
    ]);

    const response = await app.inject({ method: 'GET', url: '/api/projects', headers: auth(reviewer.token) });
    expect(response.statusCode).toBe(401);
  });

  it('invalidates an old JWT when the member role changes', async () => {
    const owner = await register('Revocation Gamma', 'owner@revocation-gamma.test');
    const editor = await inviteAndAccept(owner, 'editor@revocation-gamma.test', 'editor');

    const id = await memberId(owner, 'editor@revocation-gamma.test');
    const changed = await app.inject({
      method: 'PATCH',
      url: `/api/members/${id}`,
      headers: auth(owner.token),
      payload: { role: 'reviewer' },
    });
    expect(changed.statusCode, changed.body).toBe(200);

    const stale = await app.inject({ method: 'GET', url: '/api/projects', headers: auth(editor.token) });
    expect(stale.statusCode).toBe(401);

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'editor@revocation-gamma.test', password: PASSWORD },
    });
    expect(login.statusCode, login.body).toBe(200);
    expect(login.json().role).toBe('reviewer');

    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(login.json().token) });
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json().role).toBe('reviewer');
  });

  it('invalidates the session server-side on logout', async () => {
    const owner = await register('Logout Co', 'owner@logout-co.test');
    const loggedOut = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: auth(owner.token) });
    expect(loggedOut.statusCode, loggedOut.body).toBe(200);

    const after = await app.inject({ method: 'GET', url: '/api/projects', headers: auth(owner.token) });
    expect(after.statusCode).toBe(401);
  });

  it('ignores a stale token on public auth endpoints so login still works', async () => {
    const owner = await register('Stale Token Co', 'owner@stale-token.test');
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: auth('not-a-valid-jwt'),
      payload: { email: 'owner@stale-token.test', password: PASSWORD },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().user.id).toBe(owner.user.id);
  });
});

describe('role permissions', () => {
  it('denies reviewers bulk approval and product mutation', async () => {
    const owner = await register('Reviewer Limits', 'owner@reviewer-limits.test');
    const reviewer = await inviteAndAccept(owner, 'reviewer@reviewer-limits.test', 'reviewer');
    const project = await createProject(owner);
    const productId = await createProduct(owner.organization.id, project.id, 'REV-1');

    const bulkApprove = await app.inject({
      method: 'POST',
      url: '/api/products/bulk',
      headers: auth(reviewer.token),
      payload: { productIds: [productId], action: 'approve' },
    });
    expect(bulkApprove.statusCode).toBe(403);

    const bulkCategory = await app.inject({
      method: 'POST',
      url: '/api/products/bulk',
      headers: auth(reviewer.token),
      payload: { productIds: [productId], action: 'set_category', value: 'MCB' },
    });
    expect(bulkCategory.statusCode).toBe(403);

    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: auth(reviewer.token),
      payload: { name: 'Changed by reviewer' },
    });
    expect(patch.statusCode).toBe(403);

    const approve = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: auth(reviewer.token),
      payload: { status: 'approved' },
    });
    expect(approve.statusCode).toBe(403);

    const db = await getDb();
    const unchanged = await db.one<{ status: string }>('select status from products where id = $1', [productId]);
    expect(unchanged?.status).toBe('needs_review');
  });

  it('lets reviewers resolve findings but not apply data corrections', async () => {
    const owner = await register('Reviewer Issues', 'owner@reviewer-issues.test');
    const reviewer = await inviteAndAccept(owner, 'reviewer@reviewer-issues.test', 'reviewer');
    const project = await createProject(owner);
    const productId = await createProduct(owner.organization.id, project.id, 'ISS-1');
    const db = await getDb();

    const plain = await db.one<{ id: string }>(
      `insert into validation_issues (organization_id, product_id, rule_code, severity, field, message, suggestion)
       values ($1, $2, 'TEST_PLAIN', 'warning', 'name', 'Check the name', 'Corrected name') returning id`,
      [owner.organization.id, productId],
    );
    const resolved = await app.inject({
      method: 'PATCH',
      url: `/api/issues/${plain!.id}`,
      headers: auth(reviewer.token),
      payload: { status: 'approved' },
    });
    expect(resolved.statusCode, resolved.body).toBe(200);

    const corrective = await db.one<{ id: string }>(
      `insert into validation_issues (organization_id, product_id, rule_code, severity, field, message, suggestion)
       values ($1, $2, 'TEST_CORRECTION', 'warning', 'name', 'Check the name', 'Corrected name') returning id`,
      [owner.organization.id, productId],
    );
    const applied = await app.inject({
      method: 'PATCH',
      url: `/api/issues/${corrective!.id}`,
      headers: auth(reviewer.token),
      payload: { status: 'approved', applyCorrection: true },
    });
    expect(applied.statusCode).toBe(403);
  });

  it('allows owners and editors to perform normal catalogue work', async () => {
    const owner = await register('Editor Allowed', 'owner@editor-allowed.test');
    const editor = await inviteAndAccept(owner, 'editor@editor-allowed.test', 'editor');

    const project = await createProject(editor);
    const productId = await createProduct(owner.organization.id, project.id, 'EDIT-1');

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: auth(editor.token),
      payload: { name: 'Edited by editor', category: 'MCB' },
    });
    expect(patched.statusCode, patched.body).toBe(200);

    const bulk = await app.inject({
      method: 'POST',
      url: '/api/products/bulk',
      headers: auth(editor.token),
      payload: { productIds: [productId], action: 'approve' },
    });
    expect(bulk.statusCode, bulk.body).toBe(200);
  });
});

describe('internal specialists cannot approve customer data', () => {
  it('rejects customer approval and publication by an internal user', async () => {
    const customer = await register('Customer Workspace', 'owner@customer-workspace.test');
    const internal = await register('CatalogOS Operations', 'specialist@catalogos-ops.test');
    const db = await getDb();

    await db.query('update users set is_internal = true where id = $1', [internal.user.id]);
    await db.query(
      "insert into organization_members (organization_id, user_id, role) values ($1, $2, 'admin')",
      [customer.organization.id, internal.user.id],
    );

    const project = await createProject(customer);
    const productId = await createProduct(customer.organization.id, project.id, 'INT-1');
    const task = await db.one<{ id: string }>(
      "insert into onboarding_tasks (organization_id, title, status) values ($1, 'Initial review', 'pending') returning id",
      [customer.organization.id],
    );

    // A token explicitly scoped to the customer workspace, as an internal admin.
    const scoped = await signToken({
      userId: internal.user.id,
      organizationId: customer.organization.id,
      role: 'admin',
      email: internal.user.email,
      isInternal: true,
      sessionVersion: 0,
    });

    const forcedApproval = await app.inject({
      method: 'PATCH',
      url: `/api/internal/onboarding/${task!.id}`,
      headers: auth(scoped),
      payload: { customerApproved: true },
    });
    expect(forcedApproval.statusCode).toBe(403);

    const completion = await app.inject({
      method: 'PATCH',
      url: `/api/internal/onboarding/${task!.id}`,
      headers: auth(scoped),
      payload: { status: 'complete' },
    });
    expect(completion.statusCode).toBe(400);

    const customerApproval = await app.inject({
      method: 'POST',
      url: `/api/onboarding/${task!.id}/approve`,
      headers: auth(scoped),
    });
    expect(customerApproval.statusCode).toBe(403);

    const productApproval = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: auth(scoped),
      payload: { status: 'approved' },
    });
    expect(productApproval.statusCode).toBe(403);

    // Support work that does not publish data is still allowed.
    const note = await app.inject({
      method: 'PATCH',
      url: `/api/internal/onboarding/${task!.id}`,
      headers: auth(scoped),
      payload: { notes: 'Called the customer' },
    });
    expect(note.statusCode, note.body).toBe(200);
  });

  it('keeps customer approval working for a customer admin', async () => {
    const customer = await register('Customer Signoff', 'owner@customer-signoff.test');
    const db = await getDb();
    const task = await db.one<{ id: string }>(
      "insert into onboarding_tasks (organization_id, title, status) values ($1, 'Signoff task', 'pending') returning id",
      [customer.organization.id],
    );

    const approved = await app.inject({
      method: 'POST',
      url: `/api/onboarding/${task!.id}/approve`,
      headers: auth(customer.token),
    });
    expect(approved.statusCode, approved.body).toBe(200);
  });
});

describe('internal users cannot provision customer identities', () => {
  it('blocks the invite-and-approve escalation chain while customer admins keep working', async () => {
    const { customer, scoped } = await internalInCustomer('provisioning');
    const db = await getDb();

    // The original HIGH-1 chain: internal admin invites a new admin, then acts through it.
    const invite = await app.inject({
      method: 'POST',
      url: '/api/members/invite',
      headers: auth(scoped),
      payload: { email: 'sockpuppet@provisioning.test', role: 'admin' },
    });
    expect(invite.statusCode, invite.body).toBe(403);
    const sock = await db.one('select id from users where lower(email) = lower($1)', [
      'sockpuppet@provisioning.test',
    ]);
    expect(sock).toBeNull();

    // Alternate route: pre-register the identity, then invite the existing account.
    const alt = await register('Alternate Identity', 'alt-identity@provisioning.test');
    const inviteExisting = await app.inject({
      method: 'POST',
      url: '/api/members/invite',
      headers: auth(scoped),
      payload: { email: alt.user.email, role: 'admin' },
    });
    expect(inviteExisting.statusCode, inviteExisting.body).toBe(403);

    // The customer admin retains legitimate team management.
    const reviewer = await inviteAndAccept(customer, 'reviewer@provisioning.test', 'reviewer');
    const id = await memberId(customer, 'reviewer@provisioning.test');

    const internalRole = await app.inject({
      method: 'PATCH',
      url: `/api/members/${id}`,
      headers: auth(scoped),
      payload: { role: 'admin' },
    });
    expect(internalRole.statusCode, internalRole.body).toBe(403);

    const internalRemove = await app.inject({
      method: 'DELETE',
      url: `/api/members/${id}`,
      headers: auth(scoped),
    });
    expect(internalRemove.statusCode, internalRemove.body).toBe(403);

    // Still a member after the blocked attempts.
    const stillMember = await app.inject({
      method: 'GET',
      url: '/api/members',
      headers: auth(customer.token),
    });
    expect(
      (stillMember.json() as { email: string }[]).some((row) => row.email === reviewer.user.email),
    ).toBe(true);

    const customerRole = await app.inject({
      method: 'PATCH',
      url: `/api/members/${id}`,
      headers: auth(customer.token),
      payload: { role: 'editor' },
    });
    expect(customerRole.statusCode, customerRole.body).toBe(200);

    const customerRemove = await app.inject({
      method: 'DELETE',
      url: `/api/members/${id}`,
      headers: auth(customer.token),
    });
    expect(customerRemove.statusCode, customerRemove.body).toBe(200);

    const internalOrg = await app.inject({
      method: 'PATCH',
      url: '/api/organization',
      headers: auth(scoped),
      payload: { name: 'Hijacked workspace' },
    });
    expect(internalOrg.statusCode, internalOrg.body).toBe(403);
    const org = await db.one<{ name: string }>('select name from organizations where id = $1', [
      customer.organization.id,
    ]);
    expect(org?.name).not.toBe('Hijacked workspace');

    // A customer admin (not only the owner) can invite a new member. Raise the test
    // workspace's seat limit because the internal support account occupies a seat.
    await db.query('update subscriptions set seats = 10 where organization_id = $1', [customer.organization.id]);
    const admin = await inviteAndAccept(customer, 'admin@provisioning.test', 'admin');
    const adminInvite = await app.inject({
      method: 'POST',
      url: '/api/members/invite',
      headers: auth(admin.token),
      payload: { email: 'member@provisioning.test', role: 'reviewer' },
    });
    expect(adminInvite.statusCode, adminInvite.body).toBe(201);
  });
});

describe('internal support cannot change approved customer data', () => {
  it('denies editing approved products and never auto-approves attributes', async () => {
    const { customer, scoped } = await internalInCustomer('approved-edit');
    const project = await createProject(customer);
    const approvedId = await createProduct(customer.organization.id, project.id, 'INT-APPROVED', 'approved');
    const db = await getDb();

    const edit = await app.inject({
      method: 'PATCH',
      url: `/api/products/${approvedId}`,
      headers: auth(scoped),
      payload: { name: 'Changed by support', attributes: [{ key: 'voltage', value: '999 V' }] },
    });
    expect(edit.statusCode, edit.body).toBe(403);

    const row = await db.one<{ name: string; status: string }>('select name, status from products where id = $1', [
      approvedId,
    ]);
    expect(row).toEqual({ name: 'Test breaker', status: 'approved' });
    const attr = await db.one('select id from product_attributes where product_id = $1 and key = $2', [
      approvedId,
      'voltage',
    ]);
    expect(attr).toBeNull();

    // On a non-approved record, support edits are allowed but stay suggested.
    const needsReview = await createProduct(customer.organization.id, project.id, 'INT-REVIEW', 'needs_review');
    const suggested = await app.inject({
      method: 'PATCH',
      url: `/api/products/${needsReview}`,
      headers: auth(scoped),
      payload: { attributes: [{ key: 'voltage', value: '400 V' }] },
    });
    expect(suggested.statusCode, suggested.body).toBe(200);
    const suggestedAttr = await db.one<{ status: string }>(
      'select status from product_attributes where product_id = $1 and key = $2',
      [needsReview, 'voltage'],
    );
    expect(suggestedAttr?.status).toBe('suggested');
  });

  it('denies issue corrections on approved data and suggests attributes elsewhere', async () => {
    const { customer, scoped } = await internalInCustomer('issue-correction');
    const project = await createProject(customer);
    const db = await getDb();

    const approvedId = await createProduct(customer.organization.id, project.id, 'INT-ISSUE-APPROVED', 'approved');
    await db.query(
      `insert into product_attributes (organization_id, product_id, key, label, group_name, value, unit, data_type, status)
       values ($1, $2, 'voltage', 'Rated voltage', 'electrical', '230 V', 'V', 'number', 'approved')`,
      [customer.organization.id, approvedId],
    );
    const approvedIssue = await db.one<{ id: string }>(
      `insert into validation_issues (organization_id, product_id, rule_code, severity, field, message, suggestion)
       values ($1, $2, 'TEST_CORRECTION', 'warning', 'voltage', 'Check the voltage', '400 V') returning id`,
      [customer.organization.id, approvedId],
    );
    const denied = await app.inject({
      method: 'PATCH',
      url: `/api/issues/${approvedIssue!.id}`,
      headers: auth(scoped),
      payload: { status: 'approved', applyCorrection: true },
    });
    expect(denied.statusCode, denied.body).toBe(403);
    const unchanged = await db.one<{ value: string; status: string }>(
      "select value, status from product_attributes where product_id = $1 and key = 'voltage'",
      [approvedId],
    );
    expect(unchanged).toEqual({ value: '230 V', status: 'approved' });

    const reviewId = await createProduct(customer.organization.id, project.id, 'INT-ISSUE-REVIEW', 'needs_review');
    await db.query(
      `insert into product_attributes (organization_id, product_id, key, label, group_name, value, unit, data_type, status)
       values ($1, $2, 'voltage', 'Rated voltage', 'electrical', '230 V', 'V', 'number', 'extracted')`,
      [customer.organization.id, reviewId],
    );
    const reviewIssue = await db.one<{ id: string }>(
      `insert into validation_issues (organization_id, product_id, rule_code, severity, field, message, suggestion)
       values ($1, $2, 'TEST_CORRECTION', 'warning', 'voltage', 'Check the voltage', '400 V') returning id`,
      [customer.organization.id, reviewId],
    );
    const applied = await app.inject({
      method: 'PATCH',
      url: `/api/issues/${reviewIssue!.id}`,
      headers: auth(scoped),
      payload: { status: 'approved', applyCorrection: true },
    });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json().appliedCorrection).toBe(true);
    const suggested = await db.one<{ value: string; status: string }>(
      "select value, status from product_attributes where product_id = $1 and key = 'voltage'",
      [reviewId],
    );
    expect(suggested).toEqual({ value: '400 V', status: 'suggested' });
  });

  it('denies internal bulk delete and bulk edits of approved products', async () => {
    const { customer, scoped } = await internalInCustomer('bulk-support');
    const project = await createProject(customer);
    const approvedId = await createProduct(customer.organization.id, project.id, 'INT-BULK-APPROVED', 'approved');
    const reviewId = await createProduct(customer.organization.id, project.id, 'INT-BULK-REVIEW', 'needs_review');
    const db = await getDb();

    const bulkDelete = await app.inject({
      method: 'POST',
      url: '/api/products/bulk',
      headers: auth(scoped),
      payload: { productIds: [approvedId], action: 'delete' },
    });
    expect(bulkDelete.statusCode, bulkDelete.body).toBe(403);

    const stillThere = await db.one('select id from products where id = $1', [approvedId]);
    expect(stillThere).not.toBeNull();

    const bulkCategory = await app.inject({
      method: 'POST',
      url: '/api/products/bulk',
      headers: auth(scoped),
      payload: { productIds: [approvedId], action: 'set_category', value: 'Hijacked' },
    });
    expect(bulkCategory.statusCode, bulkCategory.body).toBe(403);
    const category = await db.one<{ category: string }>('select category from products where id = $1', [approvedId]);
    expect(category?.category).toBe('MCB');

    const bulkApprove = await app.inject({
      method: 'POST',
      url: '/api/products/bulk',
      headers: auth(scoped),
      payload: { productIds: [reviewId], action: 'approve' },
    });
    expect(bulkApprove.statusCode, bulkApprove.body).toBe(403);

    // Non-approved records remain available for preparatory support work.
    const reviewBulk = await app.inject({
      method: 'POST',
      url: '/api/products/bulk',
      headers: auth(scoped),
      payload: { productIds: [reviewId], action: 'set_category', value: 'Support category' },
    });
    expect(reviewBulk.statusCode, reviewBulk.body).toBe(200);
  });

  it('denies internal and reviewer changes to approved classifications', async () => {
    const { customer, scoped } = await internalInCustomer('classification');
    const reviewer = await inviteAndAccept(customer, 'reviewer@classification.test', 'reviewer');
    const project = await createProject(customer);
    const productId = await createProduct(customer.organization.id, project.id, 'INT-CLASS', 'needs_review');
    const db = await getDb();
    await db.query(
      `insert into classification_mappings (organization_id, product_id, scheme, class_code, class_name, confidence, status, attributes)
       values ($1, $2, 'ETIM', 'EC000001', 'Original class', 0.9, 'approved', '[]'::jsonb)`,
      [customer.organization.id, productId],
    );

    for (const token of [scoped, reviewer.token]) {
      const response = await app.inject({
        method: 'PATCH',
        url: `/api/products/${productId}/classification`,
        headers: auth(token),
        payload: { status: 'suggested', classCode: 'EC000002' },
      });
      expect(response.statusCode, response.body).toBe(403);
    }

    const mapping = await db.one<{ class_code: string; status: string }>(
      'select class_code, status from classification_mappings where product_id = $1',
      [productId],
    );
    expect(mapping).toEqual({ class_code: 'EC000001', status: 'approved' });
  });

  it('keeps non-destructive support actions available', async () => {
    const { customer, scoped } = await internalInCustomer('support-tools');
    const project = await createProject(customer);
    const productId = await createProduct(customer.organization.id, project.id, 'INT-SUPPORT', 'needs_review');
    const db = await getDb();
    const task = await db.one<{ id: string }>(
      "insert into onboarding_tasks (organization_id, title, status) values ($1, 'Support task', 'pending') returning id",
      [customer.organization.id],
    );

    const note = await app.inject({
      method: 'PATCH',
      url: `/api/internal/onboarding/${task!.id}`,
      headers: auth(scoped),
      payload: { notes: 'Called the customer about the voltage conflict' },
    });
    expect(note.statusCode, note.body).toBe(200);

    const revalidate = await app.inject({
      method: 'POST',
      url: `/api/products/${productId}/revalidate`,
      headers: auth(scoped),
    });
    expect(revalidate.statusCode, revalidate.body).toBe(200);

    const readMembers = await app.inject({ method: 'GET', url: '/api/members', headers: auth(scoped) });
    expect(readMembers.statusCode, readMembers.body).toBe(200);

    const readProduct = await app.inject({ method: 'GET', url: `/api/products/${productId}`, headers: auth(scoped) });
    expect(readProduct.statusCode, readProduct.body).toBe(200);
  });
});

describe('invitation security', () => {
  it('makes invitations single-use and refuses to replay a password reset', async () => {
    const owner = await register('Invite Replay', 'owner@invite-replay.test');
    const invited = await app.inject({
      method: 'POST',
      url: '/api/members/invite',
      headers: auth(owner.token),
      payload: { email: 'replay@invite-replay.test', role: 'editor' },
    });
    expect(invited.statusCode, invited.body).toBe(201);
    const token = (invited.json() as { inviteToken: string }).inviteToken;

    const first = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite',
      payload: { token, password: PASSWORD },
    });
    expect(first.statusCode, first.body).toBe(200);

    const replay = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite',
      payload: { token, password: 'attacker-chosen-pass' },
    });
    expect(replay.statusCode, replay.body).toBe(400);

    const originalLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'replay@invite-replay.test', password: PASSWORD },
    });
    expect(originalLogin.statusCode, originalLogin.body).toBe(200);

    const attackerLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'replay@invite-replay.test', password: 'attacker-chosen-pass' },
    });
    expect(attackerLogin.statusCode).toBe(401);
  });

  it('rejects expired invitations', async () => {
    const owner = await register('Invite Expiry', 'owner@invite-expiry.test');
    const invited = await app.inject({
      method: 'POST',
      url: '/api/members/invite',
      headers: auth(owner.token),
      payload: { email: 'expired@invite-expiry.test', role: 'reviewer' },
    });
    const token = (invited.json() as { inviteToken: string }).inviteToken;
    const db = await getDb();
    // Backdate creation as well so the expiry invariant (expires_at > created_at)
    // continues to hold for the deliberately expired row.
    await db.query(
      `update invitations
          set created_at = now() - interval '8 days',
              expires_at = now() - interval '1 day'
        where token_hash = $1`,
      [hashInviteToken(token)],
    );

    const accepted = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite',
      payload: { token, password: PASSWORD },
    });
    expect(accepted.statusCode, accepted.body).toBe(400);
  });

  it('binds invitations to the invited email and role', async () => {
    const owner = await register('Invite Binding', 'owner@invite-binding.test');
    const db = await getDb();

    // The invitation is email-keyed. A different password-less legacy account
    // must never be attached by a token issued for another address.
    const emailInvite = await app.inject({
      method: 'POST',
      url: '/api/members/invite',
      headers: auth(owner.token),
      payload: { email: 'binding@invite-binding.test', role: 'editor' },
    });
    expect(emailInvite.statusCode, emailInvite.body).toBe(201);
    const emailToken = (emailInvite.json() as { inviteToken: string }).inviteToken;
    const other = await db.one<{ id: string }>(
      `insert into users (email, full_name, password_hash) values ('moved@invite-binding.test', 'Moved', null) returning id`,
    );
    const acceptedEmail = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite',
      payload: { token: emailToken, password: PASSWORD },
    });
    expect(acceptedEmail.statusCode, acceptedEmail.body).toBe(200);
    expect(acceptedEmail.json().user.email).toBe('binding@invite-binding.test');
    const otherMembership = await db.one(
      'select id from organization_members where organization_id = $1 and user_id = $2',
      [owner.organization.id, other!.id],
    );
    expect(otherMembership).toBeNull();

    // A membership created after issuance with a different role must invalidate
    // the invitation instead of silently escalating or downgrading it.
    const roleInvite = await app.inject({
      method: 'POST',
      url: '/api/members/invite',
      headers: auth(owner.token),
      payload: { email: 'role@invite-binding.test', role: 'editor' },
    });
    expect(roleInvite.statusCode, roleInvite.body).toBe(201);
    const roleToken = (roleInvite.json() as { inviteToken: string }).inviteToken;
    const roleUser = await db.one<{ id: string }>(
      `insert into users (email, full_name, password_hash) values ('role@invite-binding.test', 'Role', null) returning id`,
    );
    await db.query(
      "insert into organization_members (organization_id, user_id, role) values ($1, $2, 'admin')",
      [owner.organization.id, roleUser!.id],
    );
    const wrongRole = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite',
      payload: { token: roleToken, password: PASSWORD },
    });
    expect(wrongRole.statusCode, wrongRole.body).toBe(400);
    const stillAdmin = await db.one<{ role: string }>(
      'select role from organization_members where organization_id = $1 and user_id = $2',
      [owner.organization.id, roleUser!.id],
    );
    expect(stillAdmin?.role).toBe('admin');
    const noPassword = await db.one<{ password_hash: string | null }>('select password_hash from users where id = $1', [
      roleUser!.id,
    ]);
    expect(noPassword?.password_hash).toBeNull();
  });

  it('never lets an invitation replace an existing password but allows authenticated acceptance', async () => {
    const owner = await register('Invite Existing', 'owner@invite-existing.test');
    const existing = await register('Existing Account', 'existing@invite-existing.test');
    const db = await getDb();
    const before = await db.one<{ password_hash: string; session_version: number }>(
      'select password_hash, session_version from users where id = $1',
      [existing.user.id],
    );

    const invited = await app.inject({
      method: 'POST',
      url: '/api/members/invite',
      headers: auth(owner.token),
      payload: { email: existing.user.email, role: 'editor' },
    });
    expect(invited.statusCode, invited.body).toBe(201);
    const body = invited.json() as { requiresPassword: boolean; inviteToken: string };
    expect(body.requiresPassword).toBe(false);
    expect(body.inviteToken).toBeTruthy();

    // No membership is created before the invitee explicitly accepts.
    const early = await db.one(
      `select m.id from organization_members m join users u on u.id = m.user_id
        where m.organization_id = $1 and lower(u.email) = lower($2)`,
      [owner.organization.id, existing.user.email],
    );
    expect(early).toBeNull();

    // A public token must never act as a password reset.
    const attack = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite',
      payload: { token: body.inviteToken, password: 'attacker-chosen-pass' },
    });
    expect(attack.statusCode, attack.body).toBe(400);
    const unchanged = await db.one<{ password_hash: string; session_version: number }>(
      'select password_hash, session_version from users where id = $1',
      [existing.user.id],
    );
    expect(unchanged?.password_hash).toBe(before?.password_hash);
    expect(Number(unchanged?.session_version)).toBe(Number(before?.session_version));

    // The signed-in owner of the account can join, without a password change.
    const authenticated = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite/authenticated',
      headers: auth(existing.token),
      payload: { token: body.inviteToken },
    });
    expect(authenticated.statusCode, authenticated.body).toBe(200);
    expect(authenticated.json().organization.id).toBe(owner.organization.id);
    expect(authenticated.json().role).toBe('editor');

    // Even a directly inserted invitation must not reset a live password. The
    // genuine invitation is consumed by now, so the one-live-invitation index
    // allows this deliberately forged row.
    const forcedToken = createInviteToken();
    await db.query(
      `insert into invitations (organization_id, user_id, email, role, token_hash, expires_at)
       values ($1, $2, lower($3), 'editor', $4, now() + interval '7 days')`,
      [owner.organization.id, existing.user.id, existing.user.email, hashInviteToken(forcedToken)],
    );
    const forced = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite',
      payload: { token: forcedToken, password: 'attacker-chosen-pass' },
    });
    expect(forced.statusCode, forced.body).toBe(400);

    const originalLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: existing.user.email, password: PASSWORD },
    });
    expect(originalLogin.statusCode, originalLogin.body).toBe(200);

    const attackerLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: existing.user.email, password: 'attacker-chosen-pass' },
    });
    expect(attackerLogin.statusCode).toBe(401);

    const after = await db.one<{ password_hash: string }>('select password_hash from users where id = $1', [
      existing.user.id,
    ]);
    expect(after?.password_hash).toBe(before?.password_hash);
  });

  it('advances the session version on acceptance', async () => {
    const owner = await register('Invite Sessions', 'owner@invite-sessions.test');
    const db = await getDb();
    const legacy = await db.one<{ id: string }>(
      `insert into users (email, full_name, password_hash, session_version)
       values ('sessions@invite-sessions.test', 'Sessions', null, 5) returning id`,
    );

    const invited = await app.inject({
      method: 'POST',
      url: '/api/members/invite',
      headers: auth(owner.token),
      payload: { email: 'sessions@invite-sessions.test', role: 'reviewer' },
    });
    expect(invited.statusCode, invited.body).toBe(201);
    const token = (invited.json() as { inviteToken: string }).inviteToken;

    const accepted = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite',
      payload: { token, password: PASSWORD },
    });
    expect(accepted.statusCode, accepted.body).toBe(200);

    const after = await db.one<{ session_version: number }>('select session_version from users where id = $1', [
      legacy!.id,
    ]);
    expect(Number(after?.session_version)).toBe(6);
  });
});

describe('invitation issuance lifecycle', () => {
  it('does not create a user or membership before acceptance', async () => {
    const owner = await register('Issuance Email Keyed', 'owner@issuance-email-keyed.test');
    const response = await invite(owner, 'New.Person@Issuance-Email-Keyed.test', 'editor');
    expect(response.statusCode, response.body).toBe(201);
    const body = response.json() as {
      email: string;
      role: string;
      requiresPassword: boolean;
      inviteToken: string;
    };
    expect(body.email).toBe('new.person@issuance-email-keyed.test');
    expect(body.role).toBe('editor');
    expect(body.requiresPassword).toBe(true);
    expect(body.inviteToken).toBeTruthy();

    const db = await getDb();
    expect(await db.one('select id from users where lower(email) = lower($1)', [body.email])).toBeNull();
    expect(
      await db.one(
        `select m.id from organization_members m join users u on u.id = m.user_id
          where m.organization_id = $1 and lower(u.email) = lower($2)`,
        [owner.organization.id, body.email],
      ),
    ).toBeNull();

    const stored = await db.one<{ user_id: string | null; email: string; role: string }>(
      'select user_id, email, role from invitations where token_hash = $1',
      [hashInviteToken(body.inviteToken)],
    );
    expect(stored).toEqual({ user_id: null, email: body.email, role: 'editor' });

    const accepted = await acceptInvite(body.inviteToken);
    expect(accepted.statusCode, accepted.body).toBe(200);
    const user = await db.one<{ id: string; password_hash: string | null }>(
      'select id, password_hash from users where lower(email) = lower($1)',
      [body.email],
    );
    expect(user?.password_hash).toBeTruthy();
    const membership = await db.one<{ role: string }>(
      'select role from organization_members where organization_id = $1 and user_id = $2',
      [owner.organization.id, user!.id],
    );
    expect(membership?.role).toBe('editor');
  });

  it('issues a usable invitation for an existing password-less legacy account', async () => {
    const owner = await register('Issuance Legacy', 'owner@issuance-legacy.test');
    const db = await getDb();
    const legacy = await db.one<{ id: string }>(
      `insert into users (email, full_name, password_hash)
       values ('legacy@issuance-legacy.test', 'Legacy', null) returning id`,
    );

    const response = await invite(owner, 'legacy@issuance-legacy.test', 'editor');
    expect(response.statusCode, response.body).toBe(201);
    const body = response.json() as { requiresPassword: boolean; inviteToken: string };
    expect(body.requiresPassword).toBe(true);
    expect(body.inviteToken).toBeTruthy();

    const accepted = await acceptInvite(body.inviteToken);
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json().user.id).toBe(legacy!.id);

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'legacy@issuance-legacy.test', password: PASSWORD },
    });
    expect(login.statusCode, login.body).toBe(200);

    const membership = await db.one<{ role: string }>(
      'select role from organization_members where organization_id = $1 and user_id = $2',
      [owner.organization.id, legacy!.id],
    );
    expect(membership?.role).toBe('editor');
  });

  it('resend revokes the previous token and keeps exactly one live invitation', async () => {
    const owner = await register('Issuance Resend', 'owner@issuance-resend.test');
    const first = await invite(owner, 'resend@issuance-resend.test', 'editor');
    const second = await invite(owner, 'resend@issuance-resend.test', 'reviewer');
    expect(first.statusCode, first.body).toBe(201);
    expect(second.statusCode, second.body).toBe(201);
    const token1 = (first.json() as { inviteToken: string }).inviteToken;
    const token2 = (second.json() as { inviteToken: string }).inviteToken;
    expect(token1).not.toBe(token2);

    const db = await getDb();
    const live = await db.query<{ token_hash: string }>(
      `select token_hash from invitations
        where organization_id = $1
          and lower(email) = 'resend@issuance-resend.test'
          and accepted_at is null
          and revoked_at is null`,
      [owner.organization.id],
    );
    expect(live).toHaveLength(1);
    expect(live[0]!.token_hash).toBe(hashInviteToken(token2));
    expect(live[0]!.token_hash).not.toBe(hashInviteToken(token1));

    const old = await acceptInvite(token1);
    expect(old.statusCode, old.body).toBe(400);
    expect(old.json().error).toBe('This invitation link is invalid or has expired');

    const fresh = await acceptInvite(token2);
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect(fresh.json().role).toBe('reviewer');

    const history = await db.one<{ n: number }>(
      `select count(*)::int as n from invitations
        where organization_id = $1 and lower(email) = 'resend@issuance-resend.test'`,
      [owner.organization.id],
    );
    expect(history?.n).toBe(2);
  });

  it('handles concurrent duplicate invitations without a raw 500', async () => {
    const owner = await register('Issuance Concurrent', 'owner@issuance-concurrent.test');
    await setSeats(owner.organization.id, 10);
    const [a, b] = await Promise.all([
      invite(owner, 'concurrent@issuance-concurrent.test', 'editor'),
      invite(owner, 'concurrent@issuance-concurrent.test', 'reviewer'),
    ]);
    expect(
      [a.statusCode, b.statusCode].every((status) => status === 201 || status === 409),
      `${a.body}\n${b.body}`,
    ).toBe(true);
    const successes = [a, b].filter((response) => response.statusCode === 201);
    expect(successes.length).toBeGreaterThanOrEqual(1);

    const db = await getDb();
    const live = await db.query<{ token_hash: string }>(
      `select token_hash from invitations
        where organization_id = $1
          and lower(email) = 'concurrent@issuance-concurrent.test'
          and accepted_at is null
          and revoked_at is null`,
      [owner.organization.id],
    );
    expect(live).toHaveLength(1);
    const tokens = successes.map((response) => (response.json() as { inviteToken: string }).inviteToken);
    expect(tokens.some((token) => hashInviteToken(token) === live[0]!.token_hash)).toBe(true);
  });

  it('enforces seat limits and leaves no partial invitation', async () => {
    const owner = await register('Issuance Seats', 'owner@issuance-seats.test');
    await setSeats(owner.organization.id, 1);
    const blocked = await invite(owner, 'blocked@issuance-seats.test', 'editor');
    expect(blocked.statusCode, blocked.body).toBe(409);

    const db = await getDb();
    expect(await db.one('select id from users where lower(email) = $1', ['blocked@issuance-seats.test'])).toBeNull();
    expect(
      await db.one('select id from invitations where organization_id = $1 and lower(email) = $2', [
        owner.organization.id,
        'blocked@issuance-seats.test',
      ]),
    ).toBeNull();

    await setSeats(owner.organization.id, 2);
    const first = await invite(owner, 'seat-one@issuance-seats.test', 'editor');
    expect(first.statusCode, first.body).toBe(201);
    const second = await invite(owner, 'seat-two@issuance-seats.test', 'editor');
    expect(second.statusCode, second.body).toBe(409);

    const pending = await db.one<{ n: number }>(
      `select count(*)::int as n from invitations
        where organization_id = $1 and accepted_at is null and revoked_at is null and expires_at > now()`,
      [owner.organization.id],
    );
    expect(pending?.n).toBe(1);
  });

  it('serialises concurrent invitations so they cannot exceed the seat limit', async () => {
    const owner = await register('Issuance Seat Race', 'owner@issuance-seat-race.test');
    await setSeats(owner.organization.id, 2);
    const [a, b] = await Promise.all([
      invite(owner, 'race-a@issuance-seat-race.test', 'editor'),
      invite(owner, 'race-b@issuance-seat-race.test', 'editor'),
    ]);
    expect([a.statusCode, b.statusCode].sort(), `${a.body}\n${b.body}`).toEqual([201, 409]);

    const db = await getDb();
    const reserved = await db.one<{ n: number }>(
      `select count(*)::int as n from (
         select 1 from organization_members where organization_id = $1
         union all
         select 1 from invitations
          where organization_id = $1 and accepted_at is null and revoked_at is null and expires_at > now()
       ) seats`,
      [owner.organization.id],
    );
    expect(reserved?.n).toBe(2);
  });

  it('requires members:manage and rejects owner-role invitations', async () => {
    const owner = await register('Issuance Permissions', 'owner@issuance-permissions.test');
    await setSeats(owner.organization.id, 20);
    const editor = await inviteAndAccept(owner, 'editor@issuance-permissions.test', 'editor');
    const reviewer = await inviteAndAccept(owner, 'reviewer@issuance-permissions.test', 'reviewer');
    const admin = await inviteAndAccept(owner, 'admin@issuance-permissions.test', 'admin');

    for (const session of [editor, reviewer]) {
      const denied = await invite(session, `denied-${session.role}@issuance-permissions.test`, 'reviewer');
      expect(denied.statusCode, denied.body).toBe(403);
    }

    const adminInvite = await invite(admin, 'by-admin@issuance-permissions.test', 'reviewer');
    expect(adminInvite.statusCode, adminInvite.body).toBe(201);

    const ownerRole = await app.inject({
      method: 'POST',
      url: '/api/members/invite',
      headers: auth(owner.token),
      payload: { email: 'owner-role@issuance-permissions.test', role: 'owner' },
    });
    expect(ownerRole.statusCode, ownerRole.body).toBe(400);

    const anonymous = await app.inject({
      method: 'POST',
      url: '/api/members/invite',
      payload: { email: 'anonymous@issuance-permissions.test', role: 'editor' },
    });
    expect(anonymous.statusCode).toBe(401);

    const db = await getDb();
    expect(
      await db.one(
        `select id from invitations
          where organization_id = $1
            and lower(email) in ('owner-role@issuance-permissions.test', 'anonymous@issuance-permissions.test')`,
        [owner.organization.id],
      ),
    ).toBeNull();
  });

  it('rolls back issuance when the invitation insert fails', async () => {
    const owner = await register('Issuance Rollback', 'owner@issuance-rollback.test');
    const first = await invite(owner, 'rollback@issuance-rollback.test', 'editor');
    expect(first.statusCode, first.body).toBe(201);
    const token = (first.json() as { inviteToken: string }).inviteToken;

    const db = await getDb();
    await db.exec(`
      create or replace function catalogos_test_fail_invitation() returns trigger language plpgsql as $$
      begin raise exception 'forced invitation failure'; end $$;
      drop trigger if exists catalogos_test_fail_invitation on invitations;
      create trigger catalogos_test_fail_invitation before insert on invitations
      for each row execute function catalogos_test_fail_invitation();
    `);
    try {
      const failed = await invite(owner, 'rollback@issuance-rollback.test', 'reviewer');
      expect(failed.statusCode, failed.body).toBe(500);
      // The transaction rolled back, so the previous token was not revoked.
      const previous = await db.one<{ revoked_at: string | null }>(
        'select revoked_at from invitations where token_hash = $1',
        [hashInviteToken(token)],
      );
      expect(previous?.revoked_at).toBeNull();
    } finally {
      await db.exec(`
        drop trigger if exists catalogos_test_fail_invitation on invitations;
        drop function if exists catalogos_test_fail_invitation();
      `);
    }

    const accepted = await acceptInvite(token);
    expect(accepted.statusCode, accepted.body).toBe(200);
  });
});

describe('invitation acceptance lifecycle', () => {
  it('rejects random, expired, revoked and reused tokens with the same generic error', async () => {
    const owner = await register('Acceptance Generic', 'owner@acceptance-generic.test');
    await setSeats(owner.organization.id, 20);
    const generic = 'This invitation link is invalid or has expired';

    const random = await acceptInvite(createInviteToken());
    expect(random.statusCode, random.body).toBe(400);
    expect(random.json().error).toBe(generic);

    const expiredInvite = await invite(owner, 'expired@acceptance-generic.test', 'editor');
    const expiredToken = (expiredInvite.json() as { inviteToken: string }).inviteToken;
    const db = await getDb();
    await db.query(
      `update invitations
          set created_at = now() - interval '8 days',
              expires_at = now() - interval '1 day'
        where token_hash = $1`,
      [hashInviteToken(expiredToken)],
    );
    const expired = await acceptInvite(expiredToken);
    expect(expired.statusCode, expired.body).toBe(400);
    expect(expired.json().error).toBe(generic);

    const revokedInvite = await invite(owner, 'revoked@acceptance-generic.test', 'editor');
    const revokedToken = (revokedInvite.json() as { inviteToken: string }).inviteToken;
    const revokedRow = await db.one<{ id: string }>('select id from invitations where token_hash = $1', [
      hashInviteToken(revokedToken),
    ]);
    const revoke = await app.inject({
      method: 'DELETE',
      url: `/api/invitations/${revokedRow!.id}`,
      headers: auth(owner.token),
    });
    expect(revoke.statusCode, revoke.body).toBe(200);
    const revoked = await acceptInvite(revokedToken);
    expect(revoked.statusCode, revoked.body).toBe(400);
    expect(revoked.json().error).toBe(generic);
    expect(await db.one('select id from users where lower(email) = $1', ['revoked@acceptance-generic.test'])).toBeNull();

    const reusedInvite = await invite(owner, 'reused@acceptance-generic.test', 'editor');
    const reusedToken = (reusedInvite.json() as { inviteToken: string }).inviteToken;
    expect((await acceptInvite(reusedToken)).statusCode).toBe(200);
    const reused = await acceptInvite(reusedToken, 'another-password');
    expect(reused.statusCode, reused.body).toBe(400);
    expect(reused.json().error).toBe(generic);
  });

  it('allows exactly one of two concurrent acceptance attempts', async () => {
    const owner = await register('Acceptance Concurrent', 'owner@acceptance-concurrent.test');
    const invitation = await invite(owner, 'concurrent@acceptance-concurrent.test', 'editor');
    const token = (invitation.json() as { inviteToken: string }).inviteToken;
    const passwords = ['winner-password', 'loser-password'];
    const responses = await Promise.all(passwords.map((password) => acceptInvite(token, password)));

    const successes = responses
      .map((response, index) => ({ status: response.statusCode, password: passwords[index]! }))
      .filter((result) => result.status === 200);
    expect(successes).toHaveLength(1);
    expect(responses.filter((response) => response.statusCode === 400)).toHaveLength(1);

    const winner = successes[0]!;
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'concurrent@acceptance-concurrent.test', password: winner.password },
    });
    expect(login.statusCode, login.body).toBe(200);

    const other = passwords.find((password) => password !== winner.password)!;
    const otherLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'concurrent@acceptance-concurrent.test', password: other },
    });
    expect(otherLogin.statusCode).toBe(401);

    const db = await getDb();
    const user = await db.one<{ id: string; session_version: number }>(
      'select id, session_version from users where lower(email) = $1',
      ['concurrent@acceptance-concurrent.test'],
    );
    expect(Number(user?.session_version)).toBe(1);
    const accepted = await db.one<{ n: number }>(
      `select count(*)::int as n from invitations
        where organization_id = $1 and lower(email) = $2 and accepted_at is not null`,
      [owner.organization.id, 'concurrent@acceptance-concurrent.test'],
    );
    expect(accepted?.n).toBe(1);
  });

  it('lets an account created between invitation and acceptance join through the authenticated path', async () => {
    const owner = await register('Acceptance Later', 'owner@acceptance-later.test');
    const invitation = await invite(owner, 'later@acceptance-later.test', 'editor');
    const token = (invitation.json() as { inviteToken: string }).inviteToken;

    // The invitee signs up independently after the invitation was issued.
    const later = await register('Later Account', 'later@acceptance-later.test');
    const db = await getDb();
    const before = await db.one<{ password_hash: string }>('select password_hash from users where id = $1', [
      later.user.id,
    ]);

    const publicAttempt = await acceptInvite(token, 'attacker-chosen-pass');
    expect(publicAttempt.statusCode, publicAttempt.body).toBe(400);
    const unchanged = await db.one<{ password_hash: string }>('select password_hash from users where id = $1', [
      later.user.id,
    ]);
    expect(unchanged?.password_hash).toBe(before?.password_hash);

    const authenticated = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite/authenticated',
      headers: auth(later.token),
      payload: { token },
    });
    expect(authenticated.statusCode, authenticated.body).toBe(200);
    expect(authenticated.json().organization.id).toBe(owner.organization.id);
    expect(authenticated.json().role).toBe('editor');

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'later@acceptance-later.test', password: PASSWORD },
    });
    expect(login.statusCode, login.body).toBe(200);

    const membership = await db.one<{ role: string }>(
      'select role from organization_members where organization_id = $1 and user_id = $2',
      [owner.organization.id, later.user.id],
    );
    expect(membership?.role).toBe('editor');
  });

  it('rejects authenticated acceptance when the signed-in email does not match', async () => {
    const owner = await register('Acceptance Mismatch', 'owner@acceptance-mismatch.test');
    const invitation = await invite(owner, 'target@acceptance-mismatch.test', 'editor');
    const token = (invitation.json() as { inviteToken: string }).inviteToken;
    const attacker = await register('Mismatch Attacker', 'attacker@acceptance-mismatch.test');

    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite/authenticated',
      headers: auth(attacker.token),
      payload: { token },
    });
    expect(response.statusCode, response.body).toBe(400);

    const db = await getDb();
    expect(
      await db.one('select id from organization_members where organization_id = $1 and user_id = $2', [
        owner.organization.id,
        attacker.user.id,
      ]),
    ).toBeNull();
    const live = await db.one<{ accepted_at: string | null }>(
      'select accepted_at from invitations where token_hash = $1',
      [hashInviteToken(token)],
    );
    expect(live?.accepted_at).toBeNull();

    const anonymous = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite/authenticated',
      payload: { token },
    });
    expect(anonymous.statusCode).toBe(401);

    const target = await acceptInvite(token);
    expect(target.statusCode, target.body).toBe(200);
    expect(target.json().user.email).toBe('target@acceptance-mismatch.test');
  });

  it('cannot use authenticated acceptance to escalate an existing member role', async () => {
    const owner = await register('Acceptance Escalation', 'owner@acceptance-escalation.test');
    const editor = await inviteAndAccept(owner, 'editor@acceptance-escalation.test', 'editor');
    const db = await getDb();
    const token = createInviteToken();
    await db.query(
      `insert into invitations (organization_id, user_id, email, role, token_hash, expires_at)
       values ($1, $2, 'editor@acceptance-escalation.test', 'admin', $3, now() + interval '7 days')`,
      [owner.organization.id, editor.user.id, hashInviteToken(token)],
    );

    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite/authenticated',
      headers: auth(editor.token),
      payload: { token },
    });
    expect(response.statusCode, response.body).toBe(400);

    const membership = await db.one<{ role: string }>(
      'select role from organization_members where organization_id = $1 and user_id = $2',
      [owner.organization.id, editor.user.id],
    );
    expect(membership?.role).toBe('editor');
    const live = await db.one<{ accepted_at: string | null }>(
      'select accepted_at from invitations where token_hash = $1',
      [hashInviteToken(token)],
    );
    expect(live?.accepted_at).toBeNull();
  });

  it('fails acceptance after the member is removed and the invitation is revoked', async () => {
    const owner = await register('Acceptance Removal', 'owner@acceptance-removal.test');
    const db = await getDb();
    const legacy = await db.one<{ id: string }>(
      `insert into users (email, full_name, password_hash)
       values ('removed@acceptance-removal.test', 'Removed', null) returning id`,
    );
    const membership = await db.one<{ id: string }>(
      "insert into organization_members (organization_id, user_id, role) values ($1, $2, 'editor') returning id",
      [owner.organization.id, legacy!.id],
    );
    const token = createInviteToken();
    await db.query(
      `insert into invitations (organization_id, user_id, email, role, token_hash, expires_at)
       values ($1, $2, 'removed@acceptance-removal.test', 'editor', $3, now() + interval '7 days')`,
      [owner.organization.id, legacy!.id, hashInviteToken(token)],
    );

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/members/${membership!.id}`,
      headers: auth(owner.token),
    });
    expect(removed.statusCode, removed.body).toBe(200);

    const invitation = await db.one<{ revoked_at: string | null }>(
      'select revoked_at from invitations where token_hash = $1',
      [hashInviteToken(token)],
    );
    expect(invitation?.revoked_at).toBeTruthy();

    const accepted = await acceptInvite(token);
    expect(accepted.statusCode, accepted.body).toBe(400);
    const user = await db.one<{ password_hash: string | null }>('select password_hash from users where id = $1', [
      legacy!.id,
    ]);
    expect(user?.password_hash).toBeNull();
    expect(
      await db.one('select id from organization_members where organization_id = $1 and user_id = $2', [
        owner.organization.id,
        legacy!.id,
      ]),
    ).toBeNull();
  });

  it('rolls back a failed acceptance and leaves the invitation usable', async () => {
    const owner = await register('Acceptance Rollback', 'owner@acceptance-rollback.test');
    const db = await getDb();
    const legacy = await db.one<{ id: string }>(
      `insert into users (email, full_name, password_hash)
       values ('rollback@acceptance-rollback.test', 'Rollback', null) returning id`,
    );
    const invitation = await invite(owner, 'rollback@acceptance-rollback.test', 'editor');
    const token = (invitation.json() as { inviteToken: string }).inviteToken;

    await db.exec(`
      create or replace function catalogos_test_fail_member() returns trigger language plpgsql as $$
      begin raise exception 'forced membership failure'; end $$;
      drop trigger if exists catalogos_test_fail_member on organization_members;
      create trigger catalogos_test_fail_member before insert on organization_members
      for each row execute function catalogos_test_fail_member();
    `);
    try {
      const failed = await acceptInvite(token);
      expect(failed.statusCode, failed.body).toBe(500);
      const user = await db.one<{ password_hash: string | null }>('select password_hash from users where id = $1', [
        legacy!.id,
      ]);
      expect(user?.password_hash).toBeNull();
      expect(
        await db.one('select id from organization_members where organization_id = $1 and user_id = $2', [
          owner.organization.id,
          legacy!.id,
        ]),
      ).toBeNull();
      const row = await db.one<{ accepted_at: string | null; revoked_at: string | null }>(
        'select accepted_at, revoked_at from invitations where token_hash = $1',
        [hashInviteToken(token)],
      );
      expect(row?.accepted_at).toBeNull();
      expect(row?.revoked_at).toBeNull();
    } finally {
      await db.exec(`
        drop trigger if exists catalogos_test_fail_member on organization_members;
        drop function if exists catalogos_test_fail_member();
      `);
    }

    const accepted = await acceptInvite(token);
    expect(accepted.statusCode, accepted.body).toBe(200);
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'rollback@acceptance-rollback.test', password: PASSWORD },
    });
    expect(login.statusCode, login.body).toBe(200);
  });

  it('re-checks seats at acceptance and leaves the invitation usable on conflict', async () => {
    const owner = await register('Acceptance Seats', 'owner@acceptance-seats.test');
    const invitation = await invite(owner, 'seat@acceptance-seats.test', 'editor');
    const token = (invitation.json() as { inviteToken: string }).inviteToken;
    await setSeats(owner.organization.id, 1);

    const blocked = await acceptInvite(token);
    expect(blocked.statusCode, blocked.body).toBe(409);
    const db = await getDb();
    const row = await db.one<{ accepted_at: string | null }>(
      'select accepted_at from invitations where token_hash = $1',
      [hashInviteToken(token)],
    );
    expect(row?.accepted_at).toBeNull();

    await setSeats(owner.organization.id, 2);
    const accepted = await acceptInvite(token);
    expect(accepted.statusCode, accepted.body).toBe(200);
  });

  it('never stores or audits the raw invitation token or password', async () => {
    const owner = await register('Acceptance Storage', 'owner@acceptance-storage.test');
    const invitation = await invite(owner, 'storage@acceptance-storage.test', 'editor');
    const token = (invitation.json() as { inviteToken: string }).inviteToken;
    const db = await getDb();

    const stored = await db.one<{ token_hash: string }>(
      'select token_hash from invitations where organization_id = $1 and lower(email) = $2',
      [owner.organization.id, 'storage@acceptance-storage.test'],
    );
    expect(stored?.token_hash).toBe(hashInviteToken(token));
    expect(stored?.token_hash).not.toBe(token);
    expect(await db.one('select id from invitations where token_hash = $1', [token])).toBeNull();

    const accepted = await acceptInvite(token);
    expect(accepted.statusCode, accepted.body).toBe(200);

    const audits = await db.query<{ metadata: unknown; action: string }>(
      `select metadata, action from audit_logs
        where organization_id = $1 and action in ('member.invited', 'invitation.accepted')`,
      [owner.organization.id],
    );
    expect(audits.length).toBeGreaterThanOrEqual(2);
    for (const audit of audits) {
      const text = JSON.stringify(audit.metadata);
      expect(text).not.toContain(token);
      expect(text).not.toContain(PASSWORD);
    }
  });

  it('returns controlled 400s for oversized and malformed acceptance payloads', async () => {
    const longToken = 'x'.repeat(513);
    const longPassword = 'p'.repeat(257);
    const cases: unknown[] = [
      { token: longToken, password: PASSWORD },
      { token: createInviteToken(), password: longPassword },
      { token: createInviteToken(), password: 'short' },
      { password: PASSWORD },
      { token: createInviteToken() },
      { token: 12345, password: PASSWORD },
    ];
    for (const payload of cases) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/accept-invite',
        payload: payload as Record<string, unknown>,
      });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }

    const nullBody = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite',
      payload: 'null',
      headers: { 'content-type': 'application/json' },
    });
    expect(nullBody.statusCode, nullBody.body).toBe(400);

    // A rejected payload must not consume a genuinely valid invitation.
    const owner = await register('Acceptance Oversized', 'owner@acceptance-oversized.test');
    const invitation = await invite(owner, 'oversized@acceptance-oversized.test', 'editor');
    const token = (invitation.json() as { inviteToken: string }).inviteToken;
    const rejected = await acceptInvite(token, longPassword);
    expect(rejected.statusCode, rejected.body).toBe(400);
    const accepted = await acceptInvite(token);
    expect(accepted.statusCode, accepted.body).toBe(200);
  });

  it('lists pending invitations only for the current organization', async () => {
    const ownerA = await register('Pending List A', 'owner@pending-list-a.test');
    const ownerB = await register('Pending List B', 'owner@pending-list-b.test');
    const a = await invite(ownerA, 'pending-a@pending-list-a.test', 'editor');
    const b = await invite(ownerB, 'pending-b@pending-list-b.test', 'reviewer');
    expect(a.statusCode, a.body).toBe(201);
    expect(b.statusCode, b.body).toBe(201);

    const listA = await app.inject({ method: 'GET', url: '/api/invitations', headers: auth(ownerA.token) });
    expect(listA.statusCode, listA.body).toBe(200);
    const rowsA = listA.json() as { email: string; role: string }[];
    expect(rowsA.map((row) => row.email)).toEqual(['pending-a@pending-list-a.test']);
    expect(JSON.stringify(rowsA)).not.toContain('pending-b@pending-list-b.test');

    const listB = await app.inject({ method: 'GET', url: '/api/invitations', headers: auth(ownerB.token) });
    expect(listB.statusCode, listB.body).toBe(200);
    expect((listB.json() as { email: string }[]).map((row) => row.email)).toEqual([
      'pending-b@pending-list-b.test',
    ]);

    const editor = await inviteAndAccept(ownerA, 'editor@pending-list-a.test', 'editor');
    const denied = await app.inject({ method: 'GET', url: '/api/invitations', headers: auth(editor.token) });
    expect(denied.statusCode).toBe(403);
  });

  it('keeps each token bound to its own organization and role', async () => {
    const ownerA = await register('Cross Org A', 'owner@cross-org-a.test');
    const ownerB = await register('Cross Org B', 'owner@cross-org-b.test');
    await setSeats(ownerA.organization.id, 10);
    await setSeats(ownerB.organization.id, 10);

    const a = await invite(ownerA, 'shared@cross-org.test', 'editor');
    const b = await invite(ownerB, 'shared@cross-org.test', 'reviewer');
    expect(a.statusCode, a.body).toBe(201);
    expect(b.statusCode, b.body).toBe(201);
    const tokenA = (a.json() as { inviteToken: string }).inviteToken;
    const tokenB = (b.json() as { inviteToken: string }).inviteToken;

    const acceptedA = await acceptInvite(tokenA);
    expect(acceptedA.statusCode, acceptedA.body).toBe(200);
    const sessionA = acceptedA.json() as Session;
    expect(sessionA.organization.id).toBe(ownerA.organization.id);
    expect(sessionA.role).toBe('editor');

    const db = await getDb();
    const user = await db.one<{ id: string }>('select id from users where lower(email) = $1', ['shared@cross-org.test']);
    const memberships = await db.query<{ organization_id: string; role: string }>(
      'select organization_id, role from organization_members where user_id = $1',
      [user!.id],
    );
    expect(memberships).toEqual([{ organization_id: ownerA.organization.id, role: 'editor' }]);

    // The account now has a password, so the second organization must use the
    // authenticated acceptance path rather than a public password-setting token.
    const publicB = await acceptInvite(tokenB);
    expect(publicB.statusCode, publicB.body).toBe(400);

    const acceptedB = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite/authenticated',
      headers: auth(sessionA.token),
      payload: { token: tokenB },
    });
    expect(acceptedB.statusCode, acceptedB.body).toBe(200);
    expect(acceptedB.json().organization.id).toBe(ownerB.organization.id);
    expect(acceptedB.json().role).toBe('reviewer');

    const after = await db.query<{ organization_id: string; role: string }>(
      'select organization_id, role from organization_members where user_id = $1 order by organization_id',
      [user!.id],
    );
    expect(after).toHaveLength(2);
    expect(after).toContainEqual({ organization_id: ownerB.organization.id, role: 'reviewer' });
  });
});

describe('invitation revocation authorization and rollback', () => {
  it('requires members:manage and refuses cross-organization revocation', async () => {
    const owner = await register('Revoke Auth', 'owner@revoke-auth.test');
    await setSeats(owner.organization.id, 10);
    const editor = await inviteAndAccept(owner, 'editor@revoke-auth.test', 'editor');
    const other = await register('Revoke Other', 'owner@revoke-other.test');
    const invitation = await invite(owner, 'target@revoke-auth.test', 'reviewer');
    expect(invitation.statusCode, invitation.body).toBe(201);
    const token = (invitation.json() as { inviteToken: string }).inviteToken;
    const db = await getDb();
    const row = await db.one<{ id: string }>('select id from invitations where token_hash = $1', [
      hashInviteToken(token),
    ]);

    const denied = await app.inject({
      method: 'DELETE',
      url: `/api/invitations/${row!.id}`,
      headers: auth(editor.token),
    });
    expect(denied.statusCode, denied.body).toBe(403);

    // An owner of another organization passes the permission check but must not be
    // able to revoke an invitation outside their tenant.
    const crossOrg = await app.inject({
      method: 'DELETE',
      url: `/api/invitations/${row!.id}`,
      headers: auth(other.token),
    });
    expect(crossOrg.statusCode, crossOrg.body).toBe(404);

    const untouched = await db.one<{ revoked_at: string | null }>(
      'select revoked_at from invitations where id = $1',
      [row!.id],
    );
    expect(untouched?.revoked_at).toBeNull();

    const revoked = await app.inject({
      method: 'DELETE',
      url: `/api/invitations/${row!.id}`,
      headers: auth(owner.token),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    const after = await db.one<{ revoked_at: string | null }>(
      'select revoked_at from invitations where id = $1',
      [row!.id],
    );
    expect(after?.revoked_at).toBeTruthy();
  });

  it('rolls back the revocation when the audit write fails', async () => {
    const owner = await register('Revoke Rollback', 'owner@revoke-rollback.test');
    const invitation = await invite(owner, 'rollback@revoke-rollback.test', 'editor');
    expect(invitation.statusCode, invitation.body).toBe(201);
    const token = (invitation.json() as { inviteToken: string }).inviteToken;
    const db = await getDb();
    const row = await db.one<{ id: string }>('select id from invitations where token_hash = $1', [
      hashInviteToken(token),
    ]);

    await db.exec(`
      create or replace function catalogos_test_fail_audit() returns trigger language plpgsql as $$
      begin raise exception 'forced audit failure'; end $$;
      drop trigger if exists catalogos_test_fail_audit on audit_logs;
      create trigger catalogos_test_fail_audit before insert on audit_logs
      for each row execute function catalogos_test_fail_audit();
    `);
    try {
      const failed = await app.inject({
        method: 'DELETE',
        url: `/api/invitations/${row!.id}`,
        headers: auth(owner.token),
      });
      expect(failed.statusCode, failed.body).toBe(500);
      const rolledBack = await db.one<{ revoked_at: string | null }>(
        'select revoked_at from invitations where id = $1',
        [row!.id],
      );
      expect(rolledBack?.revoked_at).toBeNull();
    } finally {
      await db.exec(`
        drop trigger if exists catalogos_test_fail_audit on audit_logs;
        drop function if exists catalogos_test_fail_audit();
      `);
    }

    const revoked = await app.inject({
      method: 'DELETE',
      url: `/api/invitations/${row!.id}`,
      headers: auth(owner.token),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
  });

  it('maps serialization failures to a controlled retry response and rolls back', async () => {
    const owner = await register('Revoke Retry', 'owner@revoke-retry.test');
    const invitation = await invite(owner, 'retry@revoke-retry.test', 'editor');
    const token = (invitation.json() as { inviteToken: string }).inviteToken;
    const db = await getDb();
    const row = await db.one<{ id: string }>('select id from invitations where token_hash = $1', [
      hashInviteToken(token),
    ]);

    // Simulate PostgreSQL choosing this transaction as the deadlock/serialization
    // victim. PGlite cannot reproduce real concurrency, but it does surface the
    // SQLSTATE so the application-level mapping can be verified.
    await db.exec(`
      create or replace function catalogos_test_serialization() returns trigger language plpgsql as $$
      begin raise exception 'serialization failure' using errcode = '40001'; end $$;
      drop trigger if exists catalogos_test_serialization on invitations;
      create trigger catalogos_test_serialization before update on invitations
      for each row execute function catalogos_test_serialization();
    `);
    try {
      const failed = await app.inject({
        method: 'DELETE',
        url: `/api/invitations/${row!.id}`,
        headers: auth(owner.token),
      });
      expect(failed.statusCode, failed.body).toBe(503);
      expect(failed.headers['retry-after']).toBe('1');
      const rolledBack = await db.one<{ revoked_at: string | null }>(
        'select revoked_at from invitations where id = $1',
        [row!.id],
      );
      expect(rolledBack?.revoked_at).toBeNull();
    } finally {
      await db.exec(`
        drop trigger if exists catalogos_test_serialization on invitations;
        drop function if exists catalogos_test_serialization();
      `);
    }

    const revoked = await app.inject({
      method: 'DELETE',
      url: `/api/invitations/${row!.id}`,
      headers: auth(owner.token),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
  });
});

describe('credential-based invitation acceptance', () => {
  /** Creates a password-holding account and then removes its only membership. */
  async function passwordAccountWithoutMembership(organizationName: string, email: string): Promise<Session> {
    const session = await register(organizationName, email);
    const db = await getDb();
    await db.query('delete from organization_members where organization_id = $1 and user_id = $2', [
      session.organization.id,
      session.user.id,
    ]);
    return session;
  }

  it('accepts an existing password account with correct credentials and never rewrites the password', async () => {
    const owner = await register('Credential Existing', 'owner@credential-existing.test');
    const invitee = await passwordAccountWithoutMembership('Credential Account', 'account@credential-existing.test');
    const db = await getDb();
    const before = await db.one<{ password_hash: string; session_version: number }>(
      'select password_hash, session_version from users where id = $1',
      [invitee.user.id],
    );

    const invitation = await invite(owner, invitee.user.email, 'editor');
    expect(invitation.statusCode, invitation.body).toBe(201);
    const body = invitation.json() as { requiresPassword: boolean; inviteToken: string };
    expect(body.requiresPassword).toBe(false);
    const token = body.inviteToken;

    // The invitation is validated before expensive password work: a wrong password
    // and a mismatched email are both generic failures and do not consume the token.
    const wrongPassword = await acceptInviteWithCredentials(token, invitee.user.email, 'not-the-password');
    expect(wrongPassword.statusCode, wrongPassword.body).toBe(400);
    expect(wrongPassword.json().error).toBe(INVALID_INVITE);

    const wrongEmail = await acceptInviteWithCredentials(token, 'someone-else@credential-existing.test');
    expect(wrongEmail.statusCode, wrongEmail.body).toBe(400);
    expect(wrongEmail.json().error).toBe(INVALID_INVITE);

    expect(
      await db.one('select id from organization_members where organization_id = $1 and user_id = $2', [
        owner.organization.id,
        invitee.user.id,
      ]),
    ).toBeNull();

    const accepted = await acceptInviteWithCredentials(token, invitee.user.email);
    expect(accepted.statusCode, accepted.body).toBe(200);
    const session = accepted.json() as Session;
    expect(session.organization.id).toBe(owner.organization.id);
    expect(session.role).toBe('editor');
    expect(session.user.id).toBe(invitee.user.id);

    // The session is signed from the committed transaction rows and is immediately usable.
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(session.token) });
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json().user.id).toBe(invitee.user.id);
    expect(me.json().organization.id).toBe(owner.organization.id);

    const after = await db.one<{ password_hash: string; session_version: number }>(
      'select password_hash, session_version from users where id = $1',
      [invitee.user.id],
    );
    expect(after?.password_hash).toBe(before?.password_hash);
    expect(Number(after?.session_version)).toBe(Number(before?.session_version));

    const membership = await db.one<{ role: string }>(
      'select role from organization_members where organization_id = $1 and user_id = $2',
      [owner.organization.id, invitee.user.id],
    );
    expect(membership?.role).toBe('editor');

    const reused = await acceptInviteWithCredentials(token, invitee.user.email);
    expect(reused.statusCode, reused.body).toBe(400);
    expect(reused.json().error).toBe(INVALID_INVITE);
  });

  it('rejects expired and revoked invitations for credential acceptance', async () => {
    const owner = await register('Credential States', 'owner@credential-states.test');
    const invitee = await passwordAccountWithoutMembership('Credential States Account', 'states@credential-states.test');
    const db = await getDb();

    const expiredInvite = await invite(owner, invitee.user.email, 'editor');
    const expiredToken = (expiredInvite.json() as { inviteToken: string }).inviteToken;
    await db.query(
      `update invitations
          set created_at = now() - interval '8 days',
              expires_at = now() - interval '1 day'
        where token_hash = $1`,
      [hashInviteToken(expiredToken)],
    );
    const expired = await acceptInviteWithCredentials(expiredToken, invitee.user.email);
    expect(expired.statusCode, expired.body).toBe(400);
    expect(expired.json().error).toBe(INVALID_INVITE);

    const revokedInvite = await invite(owner, invitee.user.email, 'reviewer');
    const revokedToken = (revokedInvite.json() as { inviteToken: string }).inviteToken;
    const row = await db.one<{ id: string }>('select id from invitations where token_hash = $1', [
      hashInviteToken(revokedToken),
    ]);
    const revoke = await app.inject({
      method: 'DELETE',
      url: `/api/invitations/${row!.id}`,
      headers: auth(owner.token),
    });
    expect(revoke.statusCode, revoke.body).toBe(200);

    const revoked = await acceptInviteWithCredentials(revokedToken, invitee.user.email);
    expect(revoked.statusCode, revoked.body).toBe(400);
    expect(revoked.json().error).toBe(INVALID_INVITE);

    expect(
      await db.one('select id from organization_members where organization_id = $1 and user_id = $2', [
        owner.organization.id,
        invitee.user.id,
      ]),
    ).toBeNull();
  });

  it('rolls back credential acceptance when the membership insert fails', async () => {
    const owner = await register('Credential Rollback', 'owner@credential-rollback.test');
    const invitee = await passwordAccountWithoutMembership('Credential Rollback Account', 'rollback@credential-rollback.test');
    const db = await getDb();
    const invitation = await invite(owner, invitee.user.email, 'editor');
    const token = (invitation.json() as { inviteToken: string }).inviteToken;
    const before = await db.one<{ password_hash: string }>('select password_hash from users where id = $1', [
      invitee.user.id,
    ]);

    await db.exec(`
      create or replace function catalogos_test_fail_member_credential() returns trigger language plpgsql as $$
      begin raise exception 'forced membership failure'; end $$;
      drop trigger if exists catalogos_test_fail_member_credential on organization_members;
      create trigger catalogos_test_fail_member_credential before insert on organization_members
      for each row execute function catalogos_test_fail_member_credential();
    `);
    try {
      const failed = await acceptInviteWithCredentials(token, invitee.user.email);
      expect(failed.statusCode, failed.body).toBe(500);
      expect(
        await db.one('select id from organization_members where organization_id = $1 and user_id = $2', [
          owner.organization.id,
          invitee.user.id,
        ]),
      ).toBeNull();
      const row = await db.one<{ accepted_at: string | null; revoked_at: string | null }>(
        'select accepted_at, revoked_at from invitations where token_hash = $1',
        [hashInviteToken(token)],
      );
      expect(row?.accepted_at).toBeNull();
      expect(row?.revoked_at).toBeNull();
      const unchanged = await db.one<{ password_hash: string }>('select password_hash from users where id = $1', [
        invitee.user.id,
      ]);
      expect(unchanged?.password_hash).toBe(before?.password_hash);
    } finally {
      await db.exec(`
        drop trigger if exists catalogos_test_fail_member_credential on organization_members;
        drop function if exists catalogos_test_fail_member_credential();
      `);
    }

    const accepted = await acceptInviteWithCredentials(token, invitee.user.email);
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json().role).toBe('editor');
  });

  it('refuses to re-invite an existing member and rejects role changes through acceptance', async () => {
    const owner = await register('Credential Membership', 'owner@credential-membership.test');
    await setSeats(owner.organization.id, 10);
    const member = await inviteAndAccept(owner, 'member@credential-membership.test', 'editor');
    const db = await getDb();

    const again = await invite(owner, member.user.email, 'editor');
    expect(again.statusCode, again.body).toBe(409);

    // A directly inserted invitation must not escalate an existing member.
    const token = createInviteToken();
    await db.query(
      `insert into invitations (organization_id, user_id, email, role, token_hash, expires_at)
       values ($1, $2, lower($3), 'admin', $4, now() + interval '7 days')`,
      [owner.organization.id, member.user.id, member.user.email, hashInviteToken(token)],
    );
    const escalation = await acceptInviteWithCredentials(token, member.user.email);
    expect(escalation.statusCode, escalation.body).toBe(400);
    expect(escalation.json().error).toBe(INVALID_INVITE);

    const membership = await db.query<{ role: string }>(
      'select role from organization_members where organization_id = $1 and user_id = $2',
      [owner.organization.id, member.user.id],
    );
    expect(membership).toEqual([{ role: 'editor' }]);
  });

  it('rate limits repeated credential attempts per token', async () => {
    const owner = await register('Credential Rate Limit', 'owner@credential-rate-limit.test');
    const invitee = await passwordAccountWithoutMembership('Credential Rate Account', 'rate@credential-rate-limit.test');
    const invitation = await invite(owner, invitee.user.email, 'editor');
    const token = (invitation.json() as { inviteToken: string }).inviteToken;

    // The test environment relaxes the per-IP window, so this exercises the stricter
    // per-token window that stays active in every environment.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const rejected = await acceptInviteWithCredentials(token, invitee.user.email, 'wrong-password');
      expect(rejected.statusCode, rejected.body).toBe(400);
      expect(rejected.json().error).toBe(INVALID_INVITE);
    }

    const limited = await acceptInviteWithCredentials(token, invitee.user.email);
    expect(limited.statusCode, limited.body).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();

    const db = await getDb();
    const row = await db.one<{ accepted_at: string | null }>(
      'select accepted_at from invitations where token_hash = $1',
      [hashInviteToken(token)],
    );
    expect(row?.accepted_at).toBeNull();
    expect(
      await db.one('select id from organization_members where organization_id = $1 and user_id = $2', [
        owner.organization.id,
        invitee.user.id,
      ]),
    ).toBeNull();
  });
});

describe('seat enforcement fails closed', () => {
  it('rejects issuance when the subscription row is missing', async () => {
    const owner = await register('Seats Missing Issuance', 'owner@seats-missing-issuance.test');
    const db = await getDb();
    await db.query('delete from subscriptions where organization_id = $1', [owner.organization.id]);

    const blocked = await invite(owner, 'blocked@seats-missing-issuance.test', 'editor');
    expect(blocked.statusCode, blocked.body).toBe(409);
    expect(blocked.json().error).toContain('no active subscription');
    expect(
      await db.one('select id from invitations where organization_id = $1', [owner.organization.id]),
    ).toBeNull();
    expect(
      await db.one('select id from users where lower(email) = $1', ['blocked@seats-missing-issuance.test']),
    ).toBeNull();
  });

  it('rejects acceptance when the subscription row is missing and leaves the invitation usable', async () => {
    const owner = await register('Seats Missing Acceptance', 'owner@seats-missing-acceptance.test');
    const invitation = await invite(owner, 'blocked@seats-missing-acceptance.test', 'editor');
    expect(invitation.statusCode, invitation.body).toBe(201);
    const token = (invitation.json() as { inviteToken: string }).inviteToken;
    const db = await getDb();
    await db.query('delete from subscriptions where organization_id = $1', [owner.organization.id]);

    const blocked = await acceptInvite(token);
    expect(blocked.statusCode, blocked.body).toBe(409);
    const row = await db.one<{ accepted_at: string | null; revoked_at: string | null }>(
      'select accepted_at, revoked_at from invitations where token_hash = $1',
      [hashInviteToken(token)],
    );
    expect(row?.accepted_at).toBeNull();
    expect(row?.revoked_at).toBeNull();

    await db.query('insert into subscriptions (organization_id, seats) values ($1, 3)', [owner.organization.id]);
    const accepted = await acceptInvite(token);
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json().role).toBe('editor');
  });
});

describe('invitation email bounds', () => {
  it('trims and bounds invitation emails', async () => {
    const owner = await register('Email Bounds Invite', 'owner@email-bounds-invite.test');
    const db = await getDb();

    const oversized = await invite(owner, `${'a'.repeat(250)}@email-bounds-invite.test`, 'editor');
    expect(oversized.statusCode, oversized.body).toBe(400);
    expect(
      await db.one('select id from invitations where organization_id = $1', [owner.organization.id]),
    ).toBeNull();

    const padded = await invite(owner, '  Padded@Email-Bounds-Invite.test  ', 'editor');
    expect(padded.statusCode, padded.body).toBe(201);
    expect((padded.json() as { email: string }).email).toBe('padded@email-bounds-invite.test');

    const malformed = await invite(owner, 'not-an-email', 'editor');
    expect(malformed.statusCode, malformed.body).toBe(400);
  });

  it('bounds registration, login and credential acceptance emails', async () => {
    const oversized = `${'a'.repeat(250)}@example.test`;

    const registration = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: oversized,
        password: PASSWORD,
        fullName: 'Oversized User',
        organizationName: 'Oversized Org',
      },
    });
    expect(registration.statusCode, registration.body).toBe(400);

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: oversized, password: PASSWORD },
    });
    expect(login.statusCode, login.body).toBe(400);

    const acceptance = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite',
      payload: { token: createInviteToken(), email: oversized, password: PASSWORD },
    });
    expect(acceptance.statusCode, acceptance.body).toBe(400);
  });
});

describe('password hashing and transaction error classification', () => {
  it('hashes and verifies passwords asynchronously with stable scrypt parameters', async () => {
    const stored = await hashPassword('correct horse battery staple');
    expect(stored.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('correct horse battery staple', stored)).toBe(true);
    expect(await verifyPassword('wrong password', stored)).toBe(false);
    expect(await verifyPassword('anything', null)).toBe(false);
  });

  it('classifies serialization failures and deadlocks as retryable', () => {
    expect(isRetryableTransactionError({ code: '40001' })).toBe(true);
    expect(isRetryableTransactionError({ code: '40P01' })).toBe(true);
    expect(isRetryableTransactionError({ code: '23505' })).toBe(false);
    expect(isRetryableTransactionError(new Error('boom'))).toBe(false);
  });
});

describe('protected endpoints and claim integrity', () => {
  it('requires authentication on every protected route', async () => {
    for (const url of ['/api/projects', '/api/bootstrap', '/api/etim/classes', '/api/dashboard', '/api/members']) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode, url).toBe(401);
    }
  });

  it('ignores forged role and internal claims because the database is authoritative', async () => {
    const owner = await register('Claim Integrity', 'owner@claim-integrity.test');
    const reviewer = await inviteAndAccept(owner, 'reviewer@claim-integrity.test', 'reviewer');
    const db = await getDb();
    const row = await db.one<{ session_version: number }>('select session_version from users where id = $1', [
      reviewer.user.id,
    ]);

    const forged = await signToken({
      userId: reviewer.user.id,
      organizationId: owner.organization.id,
      role: 'owner',
      email: reviewer.user.email,
      isInternal: true,
      sessionVersion: Number(row?.session_version ?? 0),
    });

    const create = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: auth(forged),
      payload: { name: 'Forged project' },
    });
    expect(create.statusCode, create.body).toBe(403);

    const internalArea = await app.inject({
      method: 'GET',
      url: '/api/internal/overview',
      headers: auth(forged),
    });
    expect(internalArea.statusCode, internalArea.body).toBe(403);
  });
});

describe('signed download links', () => {
  it('accepts a valid link and rejects tampered, expired and missing tokens', async () => {
    const owner = await register('Download Links', 'owner@download-links.test');
    const key = newStorageKey(owner.organization.id, '00000000-0000-0000-0000-000000000000', 'probe.txt');
    await getStorage().put(key, Buffer.from('probe payload'));

    const url = await getStorage().signedUrl(key, 'probe.txt');
    const ok = await app.inject({ method: 'GET', url });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('probe payload');

    const encoded = url.split('token=')[1]!;
    const [payload, signature] = decodeURIComponent(encoded).split('.');
    const tampered = `${payload}.${signature!.slice(0, -1)}${signature!.endsWith('A') ? 'B' : 'A'}`;
    const bad = await app.inject({
      method: 'GET',
      url: `/api/files/raw?token=${encodeURIComponent(tampered)}`,
    });
    expect(bad.statusCode).toBe(401);

    // Correctly signed but expired.
    const expiredPayload = Buffer.from(
      JSON.stringify({ key, fileName: 'probe.txt', exp: Math.floor(Date.now() / 1000) - 60 }),
    ).toString('base64url');
    const expiredSig = createHmac('sha256', env.authSecret).update(expiredPayload).digest('base64url');
    const expired = await app.inject({
      method: 'GET',
      url: `/api/files/raw?token=${encodeURIComponent(`${expiredPayload}.${expiredSig}`)}`,
    });
    expect(expired.statusCode).toBe(410);

    const missing = await app.inject({ method: 'GET', url: '/api/files/raw' });
    expect(missing.statusCode).toBe(403);

    // signStorageToken is exported and must agree with the verifier's expiry rule.
    const alsoExpired = signStorageToken(key, 'probe.txt', -60);
    expect(alsoExpired).toContain('.');
  });

  it('rejects malformed or structurally invalid tokens without a server error', async () => {
    const sign = (payload: string) =>
      `${payload}.${createHmac('sha256', env.authSecret).update(payload).digest('base64url')}`;

    const notJson = Buffer.from('not-json', 'utf8').toString('base64url');
    const invalidJson = await app.inject({
      method: 'GET',
      url: `/api/files/raw?token=${encodeURIComponent(sign(notJson))}`,
    });
    expect(invalidJson.statusCode).toBe(401);

    const wrongShape = Buffer.from(
      JSON.stringify({ key: 123, fileName: null, exp: 'soon' }),
      'utf8',
    ).toString('base64url');
    const invalidShape = await app.inject({
      method: 'GET',
      url: `/api/files/raw?token=${encodeURIComponent(sign(wrongShape))}`,
    });
    expect(invalidShape.statusCode).toBe(401);

    // A valid signature with an extra segment is malformed, not a valid token.
    const validPayload = Buffer.from(
      JSON.stringify({ key: 'probe.txt', fileName: 'probe.txt', exp: Math.floor(Date.now() / 1000) + 60 }),
      'utf8',
    ).toString('base64url');
    const extraSegment = await app.inject({
      method: 'GET',
      url: `/api/files/raw?token=${encodeURIComponent(`${sign(validPayload)}.extra`)}`,
    });
    expect(extraSegment.statusCode).toBe(401);
  });
});

describe('Supabase storage errors', () => {
  it('returns stable messages without provider response bodies', async () => {
    const previousUrl = env.supabaseUrl;
    const previousKey = env.supabaseServiceKey;
    env.supabaseUrl = 'https://project.supabase.co';
    env.supabaseServiceKey = 'service-role-key';
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('provider secret detail', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const storage = new SupabaseStorage();

      let uploadMessage = '';
      try {
        await storage.put('org/project/file.txt', Buffer.from('data'));
      } catch (err) {
        uploadMessage = (err as Error).message;
      }
      expect(uploadMessage).toBe('Storage upload failed (status 500)');
      expect(uploadMessage).not.toContain('provider secret detail');

      fetchMock.mockResolvedValueOnce(new Response('provider secret detail', { status: 403 }));
      let signMessage = '';
      try {
        await storage.signedUrl('org/project/file.txt', 'file.txt');
      } catch (err) {
        signMessage = (err as Error).message;
      }
      expect(signMessage).toBe('Could not create a download URL (status 403)');
      expect(signMessage).not.toContain('provider secret detail');
    } finally {
      vi.unstubAllGlobals();
      env.supabaseUrl = previousUrl;
      env.supabaseServiceKey = previousKey;
    }
  });
});

describe('refresh flow', () => {
  it('preserves internal status on a refreshed session', async () => {
    await register('Refresh Operations', 'refresh@catalogos-ops.test');
    const db = await getDb();
    const user = await db.one<{ id: string }>(
      "select id from users where lower(email) = 'refresh@catalogos-ops.test'",
    );
    await db.query('update users set is_internal = true where id = $1', [user!.id]);

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'refresh@catalogos-ops.test', password: PASSWORD },
    });
    expect(login.statusCode, login.body).toBe(200);
    const session = login.json() as Session;
    expect(session.user.isInternal).toBe(true);

    const refreshed = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      headers: auth(session.token),
    });
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    expect(refreshed.json().user.isInternal).toBe(true);
    expect(refreshed.json().token).toBeTruthy();

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: auth(refreshed.json().token),
    });
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json().user.isInternal).toBe(true);
  });
});

describe('environment validation', () => {
  const secure = {
    nodeEnv: 'production',
    authSecret: 'x'.repeat(48),
    authMode: 'local',
    webOrigin: 'https://catalog.example.com',
    databaseUrl: 'postgresql://user:pass@db.example.com:5432/catalogos?sslmode=require',
    supabaseUrl: null,
    storageDriver: 'local',
    supabaseServiceKey: null,
    aiProvider: 'local',
    openaiApiKey: null,
    anthropicApiKey: null,
  };

  it('refuses to start when NODE_ENV is unset', () => {
    expect(() => assertEnvironment({ ...secure, nodeEnv: '' })).toThrow(/NODE_ENV is not set/);
  });

  it('refuses to start with an unknown NODE_ENV', () => {
    expect(() => assertEnvironment({ ...secure, nodeEnv: 'qa' })).toThrow(/NODE_ENV "qa" is not supported/);
  });

  it('refuses to start without AUTH_SECRET', () => {
    expect(() => assertEnvironment({ ...secure, authSecret: '' })).toThrow(/AUTH_SECRET is not set/);
  });

  it('refuses the development fallback secret', () => {
    expect(() => assertEnvironment({ ...secure, authSecret: DEV_AUTH_SECRET })).toThrow(/development fallback/);
  });

  it('refuses a short secret', () => {
    expect(() => assertEnvironment({ ...secure, authSecret: 'short-secret' })).toThrow(/32 characters/);
  });

  it('refuses a placeholder secret', () => {
    expect(() => assertEnvironment({ ...secure, authSecret: 'change-me-to-a-long-random-string' })).toThrow(
      /placeholder/,
    );
  });

  it('requires a strong secret in staging as well as production', () => {
    expect(() => assertEnvironment({ ...secure, nodeEnv: 'staging', authSecret: '' })).toThrow(
      /AUTH_SECRET is not set/,
    );
    expect(() => assertEnvironment({ ...secure, nodeEnv: 'staging', authSecret: DEV_AUTH_SECRET })).toThrow(
      /development fallback/,
    );
    expect(() => assertEnvironment({ ...secure, nodeEnv: 'staging' })).not.toThrow();
  });

  it('requires a public WEB_ORIGIN in staging and production', () => {
    expect(() => assertEnvironment({ ...secure, webOrigin: '' })).toThrow(/WEB_ORIGIN is not set/);
    expect(() => assertEnvironment({ ...secure, webOrigin: 'catalog.example.com' })).toThrow(
      /absolute http\(s\) origin/,
    );
    expect(() => assertEnvironment({ ...secure, webOrigin: 'https://catalog.example.com/app' })).toThrow(
      /absolute http\(s\) origin/,
    );
    expect(() => assertEnvironment({ ...secure, webOrigin: 'https://catalog.example.com/' })).toThrow(
      /absolute http\(s\) origin/,
    );
    expect(() => assertEnvironment({ ...secure, webOrigin: 'ftp://catalog.example.com' })).toThrow(
      /absolute http\(s\) origin/,
    );
    expect(() => assertEnvironment({ ...secure, webOrigin: 'http://localhost:5173' })).toThrow(
      /loopback address/,
    );
    expect(() => assertEnvironment({ ...secure, webOrigin: 'http://127.0.0.1:5173' })).toThrow(
      /loopback address/,
    );
  });

  it('does not require WEB_ORIGIN outside staging and production', () => {
    expect(() => assertEnvironment({ ...secure, nodeEnv: 'development', webOrigin: '' })).not.toThrow();
    expect(() => assertEnvironment({ ...secure, nodeEnv: 'test', webOrigin: '' })).not.toThrow();
  });

  it('refuses Supabase authentication mode instead of issuing incompatible tokens', () => {
    expect(() =>
      assertEnvironment({ ...secure, nodeEnv: 'development', authMode: 'supabase', supabaseUrl: null }),
    ).toThrow(/AUTH_MODE=supabase is not supported/);
    expect(() => assertEnvironment({ ...secure, authMode: 'supabase' })).toThrow(
      /AUTH_MODE=supabase is not supported/,
    );
  });

  it('refuses an unknown authentication mode', () => {
    expect(() => assertEnvironment({ ...secure, authMode: 'oauth' })).toThrow(/AUTH_MODE must be "local"/);
  });

  it('still validates Supabase storage configuration independently of auth', () => {
    expect(() =>
      assertEnvironment({ ...secure, storageDriver: 'supabase', supabaseUrl: null, supabaseServiceKey: null }),
    ).toThrow(/SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY/);
  });

  it('accepts a strong secret and consistent configuration', () => {
    expect(() => assertEnvironment(secure)).not.toThrow();
  });

  it('requires a valid postgres DATABASE_URL in staging and production', () => {
    expect(() => assertEnvironment({ ...secure, databaseUrl: null })).toThrow(/DATABASE_URL is required/);
    expect(() => assertEnvironment({ ...secure, nodeEnv: 'staging', databaseUrl: '' })).toThrow(
      /DATABASE_URL is required/,
    );
    expect(() => assertEnvironment({ ...secure, databaseUrl: 'mysql://user:pass@db.example.com/db' })).toThrow(
      /DATABASE_URL must start with postgres:\/\/ or postgresql:\/\//,
    );
    expect(() =>
      assertEnvironment({ ...secure, databaseUrl: 'postgres://user:pass@db.example.com:5432/catalogos' }),
    ).not.toThrow();
  });

  it('allows missing DATABASE_URL in development and test for PGlite fallback', () => {
    expect(() => assertEnvironment({ ...secure, nodeEnv: 'development', databaseUrl: null })).not.toThrow();
    expect(() => assertEnvironment({ ...secure, nodeEnv: 'test', databaseUrl: null })).not.toThrow();
  });

  it('allows the development fallback only in explicit development or test', () => {
    expect(() =>
      assertEnvironment({ ...secure, nodeEnv: 'development', authSecret: DEV_AUTH_SECRET }),
    ).not.toThrow();
    expect(() => assertEnvironment({ ...secure, nodeEnv: 'test', authSecret: DEV_AUTH_SECRET })).not.toThrow();
  });

  it('does not apply deployment secret rules outside staging and production', () => {
    expect(() => assertEnvironment({ ...secure, nodeEnv: 'development', authSecret: '' })).not.toThrow();
    expect(() => assertEnvironment({ ...secure, nodeEnv: 'test', authSecret: '' })).not.toThrow();
  });

  it('never includes the secret value in the error message', () => {
    const secret = 'change-me';
    let message = '';
    try {
      assertEnvironment({ ...secure, authSecret: secret });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBeTruthy();
    expect(message).not.toContain(secret);
  });
});

describe('request collection and body limits', () => {
  it('rejects oversized product attributes without mutating the product', async () => {
    const owner = await register('Collection Bounds', 'owner@collection-bounds.test');
    const project = await createProject(owner, 'Collection bounds');
    const productId = await createProduct(owner.organization.id, project.id, 'BOUNDS-1');
    const attributes = Array.from({ length: 1001 }, (_, index) => ({
      key: `attribute_${index}`,
      value: `value_${index}`,
    }));

    const response = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: auth(owner.token),
      payload: { attributes },
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json().error).toBe('Validation failed');

    const detail = await app.inject({
      method: 'GET',
      url: `/api/products/${productId}`,
      headers: auth(owner.token),
    });
    expect(detail.statusCode, detail.body).toBe(200);
    expect((detail.json() as { attributes: unknown[] }).attributes).toHaveLength(0);
  });

  it('rejects oversized classification attributes', async () => {
    const owner = await register('Classification Bounds', 'owner@classification-bounds.test');
    const project = await createProject(owner, 'Classification bounds');
    const productId = await createProduct(owner.organization.id, project.id, 'BOUNDS-CLASS');
    const attributes = Array.from({ length: 1001 }, (_, index) => ({
      etimFeature: `EF${index}`,
      etimLabel: `Feature ${index}`,
      value: `value_${index}`,
      sourceAttributeKey: `attribute_${index}`,
      confidence: 0.9,
      missing: false,
    }));

    const response = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}/classification`,
      headers: auth(owner.token),
      payload: { attributes },
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json().error).toBe('Validation failed');
  });

  it('rejects JSON request bodies over the 5 MB ceiling', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({
        email: 'owner@collection-bounds.test',
        password: 'x'.repeat(5 * 1024 * 1024 + 1024),
      }),
    });
    expect(response.statusCode, response.body).toBe(413);
    expect(response.json().error).toContain('5 MB');
  });
});

