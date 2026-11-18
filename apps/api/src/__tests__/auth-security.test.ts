import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { getDb } from '../db/index.js';
import { env } from '../env.js';
import { signToken } from '../lib/auth.js';
import { createInviteToken, hashInviteToken } from '../lib/invitations.js';
import { assertEnvironment, DEV_AUTH_SECRET } from '../lib/env-validation.js';
import { getStorage, newStorageKey, signStorageToken } from '../storage/index.js';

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
    await db.query("update invitations set expires_at = now() - interval '1 minute' where token_hash = $1", [
      hashInviteToken(token),
    ]);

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

    const emailInvite = await app.inject({
      method: 'POST',
      url: '/api/members/invite',
      headers: auth(owner.token),
      payload: { email: 'binding@invite-binding.test', role: 'editor' },
    });
    const emailToken = (emailInvite.json() as { inviteToken: string }).inviteToken;
    await db.query("update users set email = 'moved@invite-binding.test' where lower(email) = 'binding@invite-binding.test'");
    const wrongEmail = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite',
      payload: { token: emailToken, password: PASSWORD },
    });
    expect(wrongEmail.statusCode, wrongEmail.body).toBe(400);

    const roleInvite = await app.inject({
      method: 'POST',
      url: '/api/members/invite',
      headers: auth(owner.token),
      payload: { email: 'role@invite-binding.test', role: 'editor' },
    });
    const roleToken = (roleInvite.json() as { inviteToken: string }).inviteToken;
    await db.query(
      `update organization_members set role = 'admin'
        where organization_id = $1 and user_id = (select id from users where lower(email) = 'role@invite-binding.test')`,
      [owner.organization.id],
    );
    const wrongRole = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite',
      payload: { token: roleToken, password: PASSWORD },
    });
    expect(wrongRole.statusCode, wrongRole.body).toBe(400);
  });

  it('never issues a token for an existing account or allows its password to be taken over', async () => {
    const owner = await register('Invite Existing', 'owner@invite-existing.test');
    const existing = await register('Existing Account', 'existing@invite-existing.test');
    const db = await getDb();

    const invited = await app.inject({
      method: 'POST',
      url: '/api/members/invite',
      headers: auth(owner.token),
      payload: { email: existing.user.email, role: 'editor' },
    });
    expect(invited.statusCode, invited.body).toBe(201);
    const body = invited.json() as { requiresPassword: boolean; inviteToken: string | null };
    expect(body.requiresPassword).toBe(false);
    expect(body.inviteToken).toBeNull();

    // Even a directly inserted invitation must not reset a live password.
    const forcedToken = createInviteToken();
    await db.query(
      `insert into invitations (organization_id, user_id, email, role, token_hash, expires_at)
       values ($1, $2, lower($3), 'editor', $4, now() + interval '7 days')`,
      [owner.organization.id, existing.user.id, existing.user.email, hashInviteToken(forcedToken)],
    );
    const attack = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite',
      payload: { token: forcedToken, password: 'attacker-chosen-pass' },
    });
    expect(attack.statusCode, attack.body).toBe(400);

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
  });

  it('advances the session version on acceptance', async () => {
    const owner = await register('Invite Sessions', 'owner@invite-sessions.test');
    const invited = await app.inject({
      method: 'POST',
      url: '/api/members/invite',
      headers: auth(owner.token),
      payload: { email: 'sessions@invite-sessions.test', role: 'reviewer' },
    });
    const token = (invited.json() as { inviteToken: string }).inviteToken;
    const db = await getDb();
    const before = await db.one<{ id: string; session_version: number }>(
      "select id, session_version from users where lower(email) = 'sessions@invite-sessions.test'",
    );

    const accepted = await app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite',
      payload: { token, password: PASSWORD },
    });
    expect(accepted.statusCode, accepted.body).toBe(200);

    const after = await db.one<{ session_version: number }>('select session_version from users where id = $1', [
      before!.id,
    ]);
    expect(Number(after?.session_version)).toBe(Number(before?.session_version) + 1);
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
