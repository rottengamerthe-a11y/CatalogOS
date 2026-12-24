import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { getDb } from '../db/index.js';
import { getStorage } from '../storage/index.js';
import { validateProduct } from '../services/ingestion.js';

let app: FastifyInstance;

const PASSWORD = 'password123';

interface Session {
  token: string;
  organization: { id: string; name: string };
  user: { id: string; email: string };
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function register(organizationName: string, email: string): Promise<Session> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: PASSWORD, fullName: 'Test Owner', organizationName },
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
  const accepted = await app.inject({
    method: 'POST',
    url: '/api/auth/accept-invite',
    payload: { token: inviteToken, password: PASSWORD },
  });
  expect(accepted.statusCode, accepted.body).toBe(200);
  return accepted.json() as Session;
}

async function createProject(session: Session, name = 'Test catalogue') {
  const response = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: auth(session.token),
    payload: { name },
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json() as { id: string; name: string };
}

async function createFile(session: Session, projectId: string, fileName: string): Promise<string> {
  const db = await getDb();
  const row = await db.one<{ id: string }>(
    `insert into uploaded_files
       (organization_id, project_id, file_name, mime_type, size_bytes, checksum, storage_key, status)
     values ($1, $2, $3, 'text/csv', 128, $4, $5, 'processed') returning id`,
    [session.organization.id, projectId, fileName, `checksum-${fileName}`, `uploads/${fileName}`],
  );
  return row!.id;
}

async function createProduct(
  session: Session,
  projectId: string,
  sku: string,
  overrides: {
    name?: string;
    status?: string;
    description?: string | null;
    brand?: string | null;
    category?: string | null;
    categoryId?: string | null;
  } = {},
): Promise<string> {
  const db = await getDb();
  const row = await db.one<{ id: string }>(
    `insert into products (organization_id, project_id, sku, name, status, description, brand, category, category_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
    [
      session.organization.id,
      projectId,
      sku,
      overrides.name ?? `Product ${sku}`,
      overrides.status ?? 'approved',
      overrides.description ?? 'A complete industrial product description for export.',
      overrides.brand ?? 'B-Plus',
      overrides.category ?? null,
      overrides.categoryId ?? null,
    ],
  );
  return row!.id;
}

async function addAttribute(
  session: Session,
  productId: string,
  key: string,
  label: string,
  value: string,
  status = 'approved',
  options: {
    unit?: string | null;
    dataType?: string;
    evidenceStatus?: string;
    sourceId?: string | null;
    rawValue?: string | null;
    sourceContext?: string | null;
  } = {},
): Promise<string> {
  const db = await getDb();
  const row = await db.one<{ id: string }>(
    `insert into product_attributes
       (organization_id, product_id, key, label, group_name, value, unit, data_type, confidence, status,
        evidence_status, source_id, raw_value, source_context, extraction_method)
     values ($1, $2, $3, $4, 'technical', $5, $6, $7, 0.9, $8, $9, $10, $11, $12, 'deterministic')
     returning id`,
    [
      session.organization.id,
      productId,
      key,
      label,
      value,
      options.unit ?? null,
      options.dataType ?? 'string',
      status,
      options.evidenceStatus ?? 'verified',
      options.sourceId ?? null,
      options.rawValue ?? null,
      options.sourceContext ?? null,
    ],
  );
  return row!.id;
}

async function addClaim(
  session: Session,
  productId: string,
  fileId: string,
  field: string,
  rawValue: string,
  normalizedValue: string,
  evidenceStatus = 'verified',
): Promise<string> {
  const db = await getDb();
  const row = await db.one<{ id: string }>(
    `insert into product_sources
       (organization_id, product_id, file_id, locator, raw_value, normalized_value, field, field_label,
        source_context, evidence_status)
     values ($1, $2, $3, '{"page":4,"table":2}'::jsonb, $4, $5, $6, $6, 'Datasheet page 4', $7)
     returning id`,
    [session.organization.id, productId, fileId, rawValue, normalizedValue, field, evidenceStatus],
  );
  return row!.id;
}

async function createCategory(
  session: Session,
  payload: Record<string, unknown>,
): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/categories',
    headers: auth(session.token),
    payload,
  });
  expect(response.statusCode, response.body).toBe(201);
  return (response.json() as { id: string }).id;
}

async function patchProduct(session: Session, productId: string, payload: Record<string, unknown>) {
  return app.inject({
    method: 'PATCH',
    url: `/api/products/${productId}`,
    headers: auth(session.token),
    payload,
  });
}

async function requestExport(session: Session, projectId: string, payload: Record<string, unknown> = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/exports',
    headers: auth(session.token),
    payload: { projectId, format: 'csv', ...payload },
  });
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

describe('manual edits preserve the evidence trail', () => {
  it('records a manual value without deleting the original source claim or locator', async () => {
    const owner = await register('Manual Override Elektro', 'owner@manual-override.test');
    const project = await createProject(owner, 'Manual catalogue');
    const fileId = await createFile(owner, project.id, 'manual-datasheet.csv');
    const productId = await createProduct(owner, project.id, 'MAN-1', { status: 'needs_review' });
    const claimId = await addClaim(owner, productId, fileId, 'voltage', '230 V', '230');
    await addAttribute(owner, productId, 'voltage', 'Rated voltage', '230', 'approved', {
      unit: 'V',
      dataType: 'number',
      sourceId: claimId,
      rawValue: '230 V',
      sourceContext: 'Datasheet page 4',
    });

    const response = await patchProduct(owner, productId, {
      status: 'approved',
      attributes: [{ key: 'voltage', value: '240', unit: 'V' }],
    });
    expect(response.statusCode, response.body).toBe(200);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/products/${productId}`,
      headers: auth(owner.token),
    });
    expect(detail.statusCode, detail.body).toBe(200);
    const body = detail.json() as {
      status: string;
      attributes: Record<string, unknown>[];
      sources: Record<string, unknown>[];
      history: { action: string; metadata: Record<string, unknown> }[];
    };
    expect(body.status).toBe('approved');
    const attribute = body.attributes.find((row) => row.key === 'voltage')!;
    expect(attribute.value).toBe('240');
    expect(attribute.valueSource).toBe('manual');
    expect(attribute.manualValue).toBe('240');
    expect(attribute.manualEditedBy).toBe(owner.user.id);
    expect(attribute.manualEditedAt).toBeTruthy();
    // The evidence link and the manufacturer's original wording survive the edit.
    expect(attribute.sourceId).toBe(claimId);
    expect(attribute.rawValue).toBe('230 V');
    expect(attribute.sourceContext).toBe('Datasheet page 4');
    expect(attribute.sourceFileName).toBe('manual-datasheet.csv');

    const claim = body.sources.find((row) => row.id === claimId)!;
    expect(claim.rawValue).toBe('230 V');
    expect(claim.normalizedValue).toBe('230');
    expect(claim.evidenceStatus).toBe('verified');

    const audit = body.history.find((row) => row.action === 'product.approved');
    expect(audit).toBeTruthy();
    expect(audit!.metadata.manualAttributes).toEqual(['voltage']);
  });

  it('rejects an unknown attribute key and keeps a manual value on a new attribute', async () => {
    const owner = await register('Manual New Elektro', 'owner@manual-new.test');
    const project = await createProject(owner, 'Manual new catalogue');
    const productId = await createProduct(owner, project.id, 'MAN-2');

    const rejected = await patchProduct(owner, productId, {
      attributes: [{ key: 'not_a_real_attribute', value: '1' }],
    });
    expect(rejected.statusCode).toBe(400);

    const response = await patchProduct(owner, productId, {
      attributes: [{ key: 'voltage', value: '400', unit: 'V' }],
    });
    expect(response.statusCode, response.body).toBe(200);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/products/${productId}`,
      headers: auth(owner.token),
    });
    const attribute = (detail.json().attributes as Record<string, unknown>[]).find((row) => row.key === 'voltage')!;
    expect(attribute.valueSource).toBe('manual');
    expect(attribute.sourceId).toBeNull();
    expect(attribute.evidenceStatus).toBe('approved');
  });
});

describe('bulk product operations', () => {
  it('approves, re-categorises and brands a selection, then deletes it', async () => {
    const owner = await register('Bulk Elektro', 'owner@bulk.test');
    const project = await createProject(owner, 'Bulk catalogue');
    const categoryId = await createCategory(owner, { name: 'Bulk breakers' });
    const first = await createProduct(owner, project.id, 'BULK-1', { status: 'needs_review' });
    const second = await createProduct(owner, project.id, 'BULK-2', { status: 'needs_review' });

    const approved = await app.inject({
      method: 'POST',
      url: '/api/products/bulk',
      headers: auth(owner.token),
      payload: { productIds: [first, second], action: 'approve' },
    });
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json().updated).toBe(2);

    const categorised = await app.inject({
      method: 'POST',
      url: '/api/products/bulk',
      headers: auth(owner.token),
      payload: { productIds: [first, second], action: 'set_category', categoryId },
    });
    expect(categorised.statusCode, categorised.body).toBe(200);

    const branded = await app.inject({
      method: 'POST',
      url: '/api/products/bulk',
      headers: auth(owner.token),
      payload: { productIds: [first], action: 'set_brand', value: 'Bulk Brand' },
    });
    expect(branded.statusCode, branded.body).toBe(200);

    const db = await getDb();
    const rows = await db.query<{ id: string; status: string; category: string; category_id: string; brand: string }>(
      'select id, status, category, category_id, brand from products where id = any($1::uuid[]) order by sku',
      [[first, second]],
    );
    expect(rows.map((row) => row.status)).toEqual(['approved', 'approved']);
    expect(rows.every((row) => row.category === 'Bulk breakers')).toBe(true);
    expect(rows.every((row) => row.category_id === categoryId)).toBe(true);
    expect(rows[0]!.brand).toBe('Bulk Brand');

    const deleted = await app.inject({
      method: 'POST',
      url: '/api/products/bulk',
      headers: auth(owner.token),
      payload: { productIds: [first, second], action: 'delete' },
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(deleted.json().updated).toBe(2);
    expect(await db.one('select 1 as x from products where id = $1', [first])).toBeFalsy();
  });

  it('scopes bulk actions to the caller and enforces role permissions', async () => {
    const alpha = await register('Bulk Scope Alpha', 'owner@bulk-scope-alpha.test');
    const beta = await register('Bulk Scope Beta', 'owner@bulk-scope-beta.test');
    const reviewer = await inviteAndAccept(alpha, 'reviewer@bulk-scope-alpha.test', 'reviewer');
    const alphaProject = await createProject(alpha, 'Alpha bulk');
    const betaProject = await createProject(beta, 'Beta bulk');
    const alphaProduct = await createProduct(alpha, alphaProject.id, 'SCOPE-A', { status: 'needs_review' });
    const betaProduct = await createProduct(beta, betaProject.id, 'SCOPE-B', { status: 'needs_review' });

    const foreignOnly = await app.inject({
      method: 'POST',
      url: '/api/products/bulk',
      headers: auth(alpha.token),
      payload: { productIds: [betaProduct], action: 'approve' },
    });
    expect(foreignOnly.statusCode).toBe(404);

    const mixed = await app.inject({
      method: 'POST',
      url: '/api/products/bulk',
      headers: auth(alpha.token),
      payload: { productIds: [alphaProduct, betaProduct], action: 'approve' },
    });
    expect(mixed.statusCode, mixed.body).toBe(200);
    expect(mixed.json()).toEqual({ updated: 1, skipped: 1 });

    const db = await getDb();
    expect((await db.one<{ status: string }>('select status from products where id = $1', [betaProduct]))?.status).toBe(
      'needs_review',
    );

    const denied = await app.inject({
      method: 'POST',
      url: '/api/products/bulk',
      headers: auth(reviewer.token),
      payload: { productIds: [alphaProduct], action: 'approve' },
    });
    expect(denied.statusCode).toBe(403);
  });
});

describe('validation, completeness and configurable rules', () => {
  it('raises a category-specific required attribute and clears it once supplied', async () => {
    const owner = await register('Category Validation Elektro', 'owner@category-validation.test');
    const project = await createProject(owner, 'Category validation catalogue');
    const categoryId = await createCategory(owner, { name: 'Validated breakers' });
    await app.inject({
      method: 'POST',
      url: `/api/categories/${categoryId}/attributes`,
      headers: auth(owner.token),
      payload: {
        key: 'breaking_capacity',
        label: 'Breaking capacity',
        dataType: 'number',
        unit: 'kA',
        required: true,
      },
    });
    const productId = await createProduct(owner, project.id, 'VAL-1', {
      category: 'Validated breakers',
      categoryId,
    });

    const response = await patchProduct(owner, productId, { name: 'Validated breaker' });
    expect(response.statusCode, response.body).toBe(200);
    const detail = await app.inject({
      method: 'GET',
      url: `/api/products/${productId}`,
      headers: auth(owner.token),
    });
    const body = detail.json() as {
      missingRequired: string[];
      issues: { ruleCode: string; field: string | null }[];
      completeness: number;
    };
    expect(body.missingRequired).toContain('breaking_capacity');
    expect(body.issues.some((issue) => issue.ruleCode === 'CATEGORY_REQUIRED_ATTRIBUTE')).toBe(true);

    await addAttribute(owner, productId, 'breaking_capacity', 'Breaking capacity', '6', 'approved', {
      unit: 'kA',
      dataType: 'number',
    });
    await patchProduct(owner, productId, { name: 'Validated breaker' });

    const after = await app.inject({
      method: 'GET',
      url: `/api/products/${productId}`,
      headers: auth(owner.token),
    });
    const afterBody = after.json() as {
      missingRequired: string[];
      issues: { ruleCode: string }[];
      completeness: number;
    };
    expect(afterBody.missingRequired).not.toContain('breaking_capacity');
    expect(afterBody.issues.some((issue) => issue.ruleCode === 'CATEGORY_REQUIRED_ATTRIBUTE')).toBe(false);
    expect(afterBody.completeness).toBeGreaterThan(body.completeness);
  });

  it('flags missing and duplicate identifiers, unverified evidence and conflicting claims', async () => {
    const owner = await register('Identifier Validation Elektro', 'owner@identifier-validation.test');
    const project = await createProject(owner, 'Identifier validation catalogue');
    const fileId = await createFile(owner, project.id, 'identifier.csv');

    const missing = await createProduct(owner, project.id, '', { name: 'No part number' });
    await validateProduct(owner.organization.id, missing);

    const first = await createProduct(owner, project.id, 'ID-1');
    const second = await createProduct(owner, project.id, 'ID-2');
    await addAttribute(owner, first, 'ean', 'GTIN', '4006381333931', 'approved');
    await addAttribute(owner, second, 'ean', 'GTIN', '4006381333931', 'approved');
    await addAttribute(owner, second, 'voltage', 'Rated voltage', '230', 'approved', {
      unit: 'V',
      dataType: 'number',
      evidenceStatus: 'unverified',
    });
    await addClaim(owner, first, fileId, 'voltage', '230 V', '230');
    await addClaim(owner, first, fileId, 'voltage', '400 V', '400');

    await validateProduct(owner.organization.id, first);
    await validateProduct(owner.organization.id, second);

    const db = await getDb();
    const missingIssues = await db.query<{ rule_code: string }>(
      'select rule_code from validation_issues where product_id = $1 and status = $2',
      [missing, 'open'],
    );
    expect(missingIssues.map((row) => row.rule_code)).toContain('MISSING_IDENTIFIER');

    const firstIssues = await db.query<{ rule_code: string }>(
      'select rule_code from validation_issues where product_id = $1 and status = $2',
      [first, 'open'],
    );
    expect(firstIssues.map((row) => row.rule_code)).toEqual(
      expect.arrayContaining(['DUPLICATE_IDENTIFIER', 'CONFLICT_SPEC']),
    );

    const secondIssues = await db.query<{ rule_code: string }>(
      'select rule_code from validation_issues where product_id = $1 and status = $2',
      [second, 'open'],
    );
    expect(secondIssues.map((row) => row.rule_code)).toEqual(
      expect.arrayContaining(['DUPLICATE_IDENTIFIER', 'UNVERIFIED_ATTRIBUTE']),
    );

    const claims = await db.query<{ evidence_status: string }>(
      'select evidence_status from product_sources where product_id = $1 and field = $2',
      [first, 'voltage'],
    );
    expect(claims.every((claim) => claim.evidence_status === 'conflict')).toBe(true);
  });

  it('applies numeric-range and unit rules only to the matching category', async () => {
    const owner = await register('Custom Rule Elektro', 'owner@custom-rule.test');
    const project = await createProject(owner, 'Custom rule catalogue');
    const db = await getDb();
    await db.query(
      `insert into validation_rules (organization_id, code, category, field, severity, rule_type, config, message)
       values ($1, 'CAT_VOLTAGE_RANGE', $2, 'voltage', 'warning', 'numeric_range', '{"min":200,"max":250}'::jsonb, 'Voltage is outside the category range')`,
      [owner.organization.id, 'Scoped breakers'],
    );
    await db.query(
      `insert into validation_rules (organization_id, code, category, field, severity, rule_type, config, message)
       values ($1, 'CAT_UNIT', $2, 'voltage', 'warning', 'unit', '{"unit":"V"}'::jsonb, 'Voltage must use volts')`,
      [owner.organization.id, 'Scoped breakers'],
    );

    const inScope = await createProduct(owner, project.id, 'RULE-1', { category: 'Scoped breakers' });
    await addAttribute(owner, inScope, 'voltage', 'Rated voltage', '120', 'approved', {
      unit: 'kV',
      dataType: 'number',
    });
    const outOfScope = await createProduct(owner, project.id, 'RULE-2', { category: 'Other breakers' });
    await addAttribute(owner, outOfScope, 'voltage', 'Rated voltage', '120', 'approved', {
      unit: 'kV',
      dataType: 'number',
    });

    await validateProduct(owner.organization.id, inScope);
    await validateProduct(owner.organization.id, outOfScope);

    const inScopeIssues = await db.query<{ rule_code: string }>(
      'select rule_code from validation_issues where product_id = $1 and status = $2',
      [inScope, 'open'],
    );
    expect(inScopeIssues.map((row) => row.rule_code)).toEqual(expect.arrayContaining(['CAT_VOLTAGE_RANGE', 'CAT_UNIT']));

    const outOfScopeIssues = await db.query<{ rule_code: string }>(
      'select rule_code from validation_issues where product_id = $1 and status = $2',
      [outOfScope, 'open'],
    );
    expect(outOfScopeIssues.map((row) => row.rule_code)).not.toContain('CAT_VOLTAGE_RANGE');
    expect(outOfScopeIssues.map((row) => row.rule_code)).not.toContain('CAT_UNIT');
  });

  it('treats a bodyless validation-rule toggle as a no-op instead of a server error', async () => {
    const owner = await register('Rule Toggle Elektro', 'owner@rule-toggle.test');
    const db = await getDb();
    const rule = await db.one<{ id: string }>(
      `insert into validation_rules (organization_id, code, category, field, severity, rule_type, config, message)
       values ($1, 'TOGGLE_RULE', null, 'voltage', 'warning', 'required', '{}'::jsonb, 'Toggle rule')
       returning id`,
      [owner.organization.id],
    );

    const bodyless = await app.inject({
      method: 'PATCH',
      url: `/api/validation-rules/${rule!.id}`,
      headers: auth(owner.token),
    });
    expect(bodyless.statusCode, bodyless.body).toBe(200);
    const stillActive = await db.one<{ active: boolean }>(
      'select active from validation_rules where id = $1',
      [rule!.id],
    );
    expect(stillActive?.active).toBe(true);

    const invalid = await app.inject({
      method: 'PATCH',
      url: `/api/validation-rules/${rule!.id}`,
      headers: auth(owner.token),
      payload: { active: 'nope' },
    });
    expect(invalid.statusCode, invalid.body).toBe(400);

    const disabled = await app.inject({
      method: 'PATCH',
      url: `/api/validation-rules/${rule!.id}`,
      headers: auth(owner.token),
      payload: { active: false },
    });
    expect(disabled.statusCode, disabled.body).toBe(200);
    const nowInactive = await db.one<{ active: boolean }>(
      'select active from validation_rules where id = $1',
      [rule!.id],
    );
    expect(nowInactive?.active).toBe(false);
  });
});

describe('duplicate detection and explicit merge', () => {
  it('suggests candidates without merging them automatically', async () => {
    const owner = await register('Duplicate Detect Elektro', 'owner@duplicate-detect.test');
    const project = await createProject(owner, 'Duplicate detection catalogue');
    const otherProject = await createProject(owner, 'Other project');

    const canonical = await createProduct(owner, project.id, 'DUP-1', { name: 'Breaker X' });
    await addAttribute(owner, canonical, 'ean', 'GTIN', '1111111111111', 'approved');
    const sameSku = await createProduct(owner, project.id, 'DUP-1', { name: 'Breaker X variant' });
    await addAttribute(owner, sameSku, 'ean', 'GTIN', '1111111111111', 'approved');
    const sameName = await createProduct(owner, project.id, 'DUP-2', { name: 'Breaker X' });
    const sameEan = await createProduct(owner, project.id, 'DUP-3', { name: 'Different breaker' });
    await addAttribute(owner, sameEan, 'ean', 'GTIN', '1111111111111', 'approved');
    await createProduct(owner, otherProject.id, 'DUP-4', { name: 'Breaker X' });

    const response = await app.inject({
      method: 'GET',
      url: `/api/products/${canonical}/duplicates`,
      headers: auth(owner.token),
    });
    expect(response.statusCode, response.body).toBe(200);
    const items = response.json().items as { id: string; matchingIdentifiers: string[] }[];
    expect(items.map((item) => item.id).sort()).toEqual([sameSku, sameName, sameEan].sort());
    expect(items.find((item) => item.id === sameSku)!.matchingIdentifiers).toEqual(
      expect.arrayContaining(['sku', 'ean']),
    );
    expect(items.find((item) => item.id === sameName)!.matchingIdentifiers).toContain('name');
    expect(items.find((item) => item.id === sameEan)!.matchingIdentifiers).toContain('ean');

    const db = await getDb();
    const count = await db.one<{ n: number }>(
      'select count(*)::int as n from products where organization_id = $1 and project_id = $2',
      [owner.organization.id, project.id],
    );
    expect(count?.n).toBe(4);
    const events = await db.one<{ n: number }>(
      'select count(*)::int as n from product_merge_events where organization_id = $1',
      [owner.organization.id],
    );
    expect(events?.n).toBe(0);
  });

  it('merges confirmed duplicates, preserves claims and records the ledger', async () => {
    const owner = await register('Merge Elektro', 'owner@merge.test');
    const project = await createProject(owner, 'Merge catalogue');
    const fileId = await createFile(owner, project.id, 'merge.csv');

    const canonical = await createProduct(owner, project.id, 'MERGE-1', { name: 'Merge breaker' });
    await addAttribute(owner, canonical, 'voltage', 'Rated voltage', '400', 'approved', {
      unit: 'V',
      dataType: 'number',
    });
    const duplicate = await createProduct(owner, project.id, 'MERGE-1', { name: 'Merge breaker copy' });
    await addAttribute(owner, duplicate, 'voltage', 'Rated voltage', '230', 'approved', {
      unit: 'V',
      dataType: 'number',
    });
    await addAttribute(owner, duplicate, 'current', 'Rated current', '16', 'approved', {
      unit: 'A',
      dataType: 'number',
    });
    await addClaim(owner, duplicate, fileId, 'voltage', '230 V', '230');
    const third = await createProduct(owner, project.id, 'MERGE-2', { name: 'Merge breaker' });
    await addClaim(owner, third, fileId, 'name', 'Merge breaker', 'Merge breaker');

    const response = await app.inject({
      method: 'POST',
      url: '/api/products/merge',
      headers: auth(owner.token),
      payload: { canonicalProductId: canonical, duplicateProductIds: [duplicate, third], confirm: true },
    });
    expect(response.statusCode, response.body).toBe(200);
    const result = response.json() as {
      canonicalProductId: string;
      merged: number;
      movedClaims: number;
      movedAttributes: number;
      conflicts: number;
      mergeEventIds: string[];
    };
    expect(result.canonicalProductId).toBe(canonical);
    expect(result.merged).toBe(2);
    expect(result.movedClaims).toBe(2);
    expect(result.movedAttributes).toBe(1);
    expect(result.conflicts).toBe(1);
    expect(result.mergeEventIds).toHaveLength(2);

    const db = await getDb();
    expect(await db.one('select 1 as x from products where id = $1', [duplicate])).toBeFalsy();
    expect(await db.one('select 1 as x from products where id = $1', [third])).toBeFalsy();

    const attributes = await db.query<{ key: string; value: string; evidence_status: string }>(
      'select key, value, evidence_status from product_attributes where product_id = $1 order by key',
      [canonical],
    );
    expect(attributes).toEqual([
      { key: 'current', value: '16', evidence_status: 'verified' },
      { key: 'voltage', value: '400', evidence_status: 'conflict' },
    ]);
    const claims = await db.query<{ field: string; evidence_status: string }>(
      'select field, evidence_status from product_sources where product_id = $1 order by field',
      [canonical],
    );
    expect(claims).toHaveLength(2);
    expect(claims.find((claim) => claim.field === 'voltage')!.evidence_status).toBe('conflict');
    expect(claims.find((claim) => claim.field === 'name')!.evidence_status).toBe('verified');

    const events = await db.query<{
      canonical_sku: string;
      merged_sku: string;
      moved_claims: number;
      moved_attributes: number;
      conflict_claims: number;
      performed_by: string;
    }>('select * from product_merge_events where canonical_product_id = $1 order by merged_sku', [canonical]);
    expect(events).toHaveLength(2);
    expect(events.every((event) => event.canonical_sku === 'MERGE-1')).toBe(true);
    expect(events.every((event) => event.performed_by === owner.user.id)).toBe(true);
    expect(events.find((event) => event.merged_sku === 'MERGE-1')).toMatchObject({
      moved_claims: 1,
      moved_attributes: 1,
      conflict_claims: 1,
    });

    const detail = await app.inject({
      method: 'GET',
      url: `/api/products/${canonical}`,
      headers: auth(owner.token),
    });
    expect(
      (detail.json().history as { action: string }[]).some((entry) => entry.action === 'product.merged'),
    ).toBe(true);
  });

  it('refuses unconfirmed, cross-project, cross-tenant and self merges', async () => {
    const alpha = await register('Merge Safety Alpha', 'owner@merge-safety-alpha.test');
    const beta = await register('Merge Safety Beta', 'owner@merge-safety-beta.test');
    const reviewer = await inviteAndAccept(alpha, 'reviewer@merge-safety-alpha.test', 'reviewer');
    const project = await createProject(alpha, 'Merge safety');
    const otherProject = await createProject(alpha, 'Merge safety other');
    const betaProject = await createProject(beta, 'Beta merge');

    const canonical = await createProduct(alpha, project.id, 'SAFE-1');
    const duplicate = await createProduct(alpha, project.id, 'SAFE-1');
    const otherProjectProduct = await createProduct(alpha, otherProject.id, 'SAFE-1');
    const foreignProduct = await createProduct(beta, betaProject.id, 'SAFE-1');

    const unconfirmed = await app.inject({
      method: 'POST',
      url: '/api/products/merge',
      headers: auth(alpha.token),
      payload: { canonicalProductId: canonical, duplicateProductIds: [duplicate], confirm: false },
    });
    expect(unconfirmed.statusCode).toBe(400);

    const self = await app.inject({
      method: 'POST',
      url: '/api/products/merge',
      headers: auth(alpha.token),
      payload: { canonicalProductId: canonical, duplicateProductIds: [canonical], confirm: true },
    });
    expect(self.statusCode).toBe(400);

    const crossProject = await app.inject({
      method: 'POST',
      url: '/api/products/merge',
      headers: auth(alpha.token),
      payload: { canonicalProductId: canonical, duplicateProductIds: [otherProjectProduct], confirm: true },
    });
    expect(crossProject.statusCode).toBe(400);

    const crossTenant = await app.inject({
      method: 'POST',
      url: '/api/products/merge',
      headers: auth(alpha.token),
      payload: { canonicalProductId: canonical, duplicateProductIds: [foreignProduct], confirm: true },
    });
    expect(crossTenant.statusCode).toBe(404);

    const denied = await app.inject({
      method: 'POST',
      url: '/api/products/merge',
      headers: auth(reviewer.token),
      payload: { canonicalProductId: canonical, duplicateProductIds: [duplicate], confirm: true },
    });
    expect(denied.statusCode).toBe(403);

    const db = await getDb();
    expect(await db.one('select 1 as x from products where id = $1', [duplicate])).toBeTruthy();
    expect(await db.one('select 1 as x from products where id = $1', [foreignProduct])).toBeTruthy();
  });
});

describe('categories, attributes and templates', () => {
  it('builds a hierarchy, inherits attributes and applies templates', async () => {
    const owner = await register('Category Tree Elektro', 'owner@category-tree.test');
    const reviewer = await inviteAndAccept(owner, 'reviewer@category-tree.test', 'reviewer');
    const editor = await inviteAndAccept(owner, 'editor@category-tree.test', 'editor');

    const deniedReviewer = await app.inject({
      method: 'POST',
      url: '/api/categories',
      headers: auth(reviewer.token),
      payload: { name: 'Forbidden' },
    });
    expect(deniedReviewer.statusCode).toBe(403);
    const deniedEditor = await app.inject({
      method: 'POST',
      url: '/api/categories',
      headers: auth(editor.token),
      payload: { name: 'Forbidden too' },
    });
    expect(deniedEditor.statusCode).toBe(403);

    const root = await createCategory(owner, { name: 'Electrical', scheme: 'custom' });
    const child = await createCategory(owner, { name: 'Circuit breakers', parentId: root });

    const duplicateSibling = await app.inject({
      method: 'POST',
      url: '/api/categories',
      headers: auth(owner.token),
      payload: { name: 'circuit breakers', parentId: root },
    });
    expect(duplicateSibling.statusCode).toBe(400);

    const selfParent = await app.inject({
      method: 'PATCH',
      url: `/api/categories/${root}`,
      headers: auth(owner.token),
      payload: { parentId: root },
    });
    expect(selfParent.statusCode).toBe(400);
    const cycle = await app.inject({
      method: 'PATCH',
      url: `/api/categories/${root}`,
      headers: auth(owner.token),
      payload: { parentId: child },
    });
    expect(cycle.statusCode).toBe(400);

    await app.inject({
      method: 'POST',
      url: `/api/categories/${root}/attributes`,
      headers: auth(owner.token),
      payload: { key: 'voltage', label: 'Rated voltage', dataType: 'number', unit: 'V', required: true },
    });
    await app.inject({
      method: 'POST',
      url: `/api/categories/${child}/attributes`,
      headers: auth(owner.token),
      payload: {
        key: 'breaking_capacity',
        label: 'Breaking capacity',
        dataType: 'number',
        unit: 'kA',
        required: true,
      },
    });

    const inherited = await app.inject({
      method: 'GET',
      url: `/api/categories/${child}/attributes`,
      headers: auth(owner.token),
    });
    expect(inherited.statusCode, inherited.body).toBe(200);
    const inheritedItems = inherited.json().items as { key: string; inherited: boolean }[];
    expect(inheritedItems.find((item) => item.key === 'voltage')!.inherited).toBe(true);
    expect(inheritedItems.find((item) => item.key === 'breaking_capacity')!.inherited).toBe(false);

    // The nearest category wins when both define the same key.
    await app.inject({
      method: 'POST',
      url: `/api/categories/${child}/attributes`,
      headers: auth(owner.token),
      payload: { key: 'voltage', label: 'Rated voltage', dataType: 'number', unit: 'kV', required: true },
    });
    const overridden = await app.inject({
      method: 'GET',
      url: `/api/categories/${child}/attributes`,
      headers: auth(owner.token),
    });
    const voltage = (overridden.json().items as { key: string; unit: string; inherited: boolean }[]).find(
      (item) => item.key === 'voltage',
    )!;
    expect(voltage.unit).toBe('kV');
    expect(voltage.inherited).toBe(false);

    const enumWithoutValues = await app.inject({
      method: 'POST',
      url: `/api/categories/${child}/attributes`,
      headers: auth(owner.token),
      payload: { key: 'trip_curve', label: 'Trip curve', dataType: 'enum' },
    });
    expect(enumWithoutValues.statusCode).toBe(400);

    const template = await app.inject({
      method: 'POST',
      url: '/api/attribute-templates',
      headers: auth(owner.token),
      payload: {
        name: 'Breaker essentials',
        attributes: [{ key: 'ip_rating', label: 'IP rating', dataType: 'string', required: true }],
      },
    });
    expect(template.statusCode, template.body).toBe(201);
    const templateId = template.json().id as string;

    const applied = await app.inject({
      method: 'POST',
      url: `/api/categories/${child}/apply-template`,
      headers: auth(owner.token),
      payload: { templateId },
    });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toEqual({ applied: 1, skipped: 0 });

    const reapplied = await app.inject({
      method: 'POST',
      url: `/api/categories/${child}/apply-template`,
      headers: auth(owner.token),
      payload: { templateId },
    });
    expect(reapplied.json()).toEqual({ applied: 0, skipped: 1 });

    const overwritten = await app.inject({
      method: 'POST',
      url: `/api/categories/${child}/apply-template`,
      headers: auth(owner.token),
      payload: { templateId, overwrite: true },
    });
    expect(overwritten.json()).toEqual({ applied: 1, skipped: 0 });

    const tree = await app.inject({ method: 'GET', url: '/api/categories', headers: auth(owner.token) });
    expect(tree.statusCode, tree.body).toBe(200);
    const nodes = tree.json().items as { id: string; path: string; templateId: string | null; children: unknown[] }[];
    expect(nodes).toHaveLength(1);
    expect(nodes[0]!.path).toBe('Electrical');
    const childNode = (nodes[0]!.children as { id: string; path: string; templateId: string | null }[])[0]!;
    expect(childNode.path).toBe('Electrical / Circuit breakers');
    expect(childNode.templateId).toBe(templateId);

    const deleteWithChild = await app.inject({
      method: 'DELETE',
      url: `/api/categories/${root}`,
      headers: auth(owner.token),
    });
    expect(deleteWithChild.statusCode).toBe(400);

    const detachProject = await createProject(owner, 'Detach catalogue');
    const productId = await createProduct(owner, detachProject.id, 'CAT-1', {
      category: 'Circuit breakers',
      categoryId: child,
    });
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/categories/${child}`,
      headers: auth(owner.token),
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    const db = await getDb();
    expect((await db.one<{ category_id: string | null }>('select category_id from products where id = $1', [productId]))?.category_id).toBeNull();
  });

  it('assigns a structured category to a product and isolates it by tenant', async () => {
    const alpha = await register('Category Assign Alpha', 'owner@category-assign-alpha.test');
    const beta = await register('Category Assign Beta', 'owner@category-assign-beta.test');
    const project = await createProject(alpha, 'Assign catalogue');
    const productId = await createProduct(alpha, project.id, 'ASSIGN-1');
    const categoryId = await createCategory(alpha, { name: 'Assigned breakers' });
    const foreignCategory = await createCategory(beta, { name: 'Foreign breakers' });

    const assigned = await patchProduct(alpha, productId, { categoryId });
    expect(assigned.statusCode, assigned.body).toBe(200);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/products/${productId}`,
      headers: auth(alpha.token),
    });
    const body = detail.json() as { category: string; categoryId: string; categoryPath: string };
    expect(body.category).toBe('Assigned breakers');
    expect(body.categoryId).toBe(categoryId);
    expect(body.categoryPath).toBe('Assigned breakers');

    const crossTenant = await patchProduct(alpha, productId, { categoryId: foreignCategory });
    expect(crossTenant.statusCode).toBe(404);

    const foreignAttributes = await app.inject({
      method: 'GET',
      url: `/api/categories/${foreignCategory}/attributes`,
      headers: auth(alpha.token),
    });
    expect(foreignAttributes.statusCode).toBe(404);
  });
});

describe('data quality summary', () => {
  it('summarises completeness, missing requirements and conflicts per project', async () => {
    const owner = await register('Quality Elektro', 'owner@quality.test');
    const project = await createProject(owner, 'Quality catalogue');
    const categoryId = await createCategory(owner, { name: 'Quality breakers' });
    await app.inject({
      method: 'POST',
      url: `/api/categories/${categoryId}/attributes`,
      headers: auth(owner.token),
      payload: { key: 'breaking_capacity', label: 'Breaking capacity', dataType: 'number', unit: 'kA', required: true },
    });
    const fileId = await createFile(owner, project.id, 'quality.csv');

    const complete = await createProduct(owner, project.id, 'QUAL-1', {
      category: 'Quality breakers',
      categoryId,
    });
    await addAttribute(owner, complete, 'breaking_capacity', 'Breaking capacity', '6', 'approved', {
      unit: 'kA',
      dataType: 'number',
    });
    await addAttribute(owner, complete, 'voltage', 'Rated voltage', '230', 'approved', {
      unit: 'V',
      dataType: 'number',
    });

    const missing = await createProduct(owner, project.id, 'QUAL-2', {
      category: 'Quality breakers',
      categoryId,
      description: 'Short',
    });
    const conflicting = await createProduct(owner, project.id, 'QUAL-3');
    await addClaim(owner, conflicting, fileId, 'voltage', '230 V', '230');
    await addClaim(owner, conflicting, fileId, 'voltage', '400 V', '400');

    for (const id of [complete, missing, conflicting]) await validateProduct(owner.organization.id, id);

    const response = await app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}/data-quality`,
      headers: auth(owner.token),
    });
    expect(response.statusCode, response.body).toBe(200);
    const summary = response.json() as {
      totalProducts: number;
      averageCompleteness: number;
      completeProducts: number;
      buckets: { complete: number; good: number; partial: number; weak: number };
      missingRequiredProducts: number;
      conflictingSpecProducts: number;
      unverifiedAttributeProducts: number;
      shortDescriptionProducts: number;
      categorizedProducts: number;
      uncategorizedProducts: number;
      issuesByRule: { ruleCode: string; count: number }[];
      categories: { name: string; products: number }[];
    };
    expect(summary.totalProducts).toBe(3);
    expect(summary.buckets.complete + summary.buckets.good + summary.buckets.partial + summary.buckets.weak).toBe(3);
    expect(summary.missingRequiredProducts).toBeGreaterThanOrEqual(1);
    expect(summary.conflictingSpecProducts).toBeGreaterThanOrEqual(1);
    expect(summary.shortDescriptionProducts).toBeGreaterThanOrEqual(1);
    expect(summary.categorizedProducts).toBe(2);
    expect(summary.uncategorizedProducts).toBe(1);
    expect(summary.issuesByRule.some((issue) => issue.ruleCode === 'CONFLICT_SPEC')).toBe(true);
    expect(summary.categories.find((row) => row.name === 'Quality breakers')?.products).toBe(2);

    const foreign = await app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}/data-quality`,
      headers: auth((await register('Quality Foreign', 'owner@quality-foreign.test')).token),
    });
    expect(foreign.statusCode).toBe(404);
  });
});

describe('export configuration, selection and evidence gates', () => {
  it('validates mappings and templates server-side', async () => {
    const owner = await register('Export Mapping Elektro', 'owner@export-mapping.test');
    const project = await createProject(owner, 'Export mapping catalogue');
    const categoryId = await createCategory(owner, { name: 'Mapping breakers' });
    await app.inject({
      method: 'POST',
      url: `/api/categories/${categoryId}/attributes`,
      headers: auth(owner.token),
      payload: { key: 'breaking_capacity', label: 'Breaking capacity', dataType: 'number', unit: 'kA' },
    });

    const unknownField = await requestExport(owner, project.id, {
      mapping: [{ column: 'X', source: 'field', attributeKey: 'not_a_field' }],
    });
    expect(unknownField.statusCode).toBe(400);

    const unknownAttribute = await requestExport(owner, project.id, {
      mapping: [{ column: 'X', source: 'attribute', attributeKey: 'not_an_attribute' }],
    });
    expect(unknownAttribute.statusCode).toBe(400);

    const duplicateColumn = await requestExport(owner, project.id, {
      mapping: [
        { column: 'SKU', source: 'field', attributeKey: 'sku' },
        { column: 'sku', source: 'field', attributeKey: 'name' },
      ],
    });
    expect(duplicateColumn.statusCode).toBe(400);

    const emptyConstant = await requestExport(owner, project.id, {
      mapping: [{ column: 'Source', source: 'constant' }],
    });
    expect(emptyConstant.statusCode).toBe(400);

    const mappedProduct = await createProduct(owner, project.id, 'MAP-1', { category: 'Mapping breakers', categoryId });
    await addAttribute(owner, mappedProduct, 'breaking_capacity', 'Breaking capacity', '6', 'approved', {
      unit: 'kA',
      dataType: 'number',
    });

    const categoryAttribute = await requestExport(owner, project.id, {
      mapping: [
        { column: 'SKU', source: 'field', attributeKey: 'sku' },
        { column: 'Breaking capacity', source: 'attribute', attributeKey: 'breaking_capacity' },
      ],
    });
    expect(categoryAttribute.statusCode, categoryAttribute.body).toBe(201);

    const badTemplate = await app.inject({
      method: 'POST',
      url: '/api/export-templates',
      headers: auth(owner.token),
      payload: {
        name: 'Bad template',
        format: 'csv',
        mapping: [{ column: 'X', source: 'attribute', attributeKey: 'missing_key' }],
      },
    });
    expect(badTemplate.statusCode).toBe(400);

    const goodTemplate = await app.inject({
      method: 'POST',
      url: '/api/export-templates',
      headers: auth(owner.token),
      payload: {
        name: 'Good template',
        format: 'csv',
        mapping: [
          { column: 'SKU', source: 'field', attributeKey: 'sku' },
          { column: 'Breaking capacity', source: 'attribute', attributeKey: 'breaking_capacity' },
        ],
      },
    });
    expect(goodTemplate.statusCode, goodTemplate.body).toBe(201);

    const foreignOwner = await register('Export Mapping Foreign', 'owner@export-mapping-foreign.test');
    const foreignProject = await createProject(foreignOwner, 'Foreign mapping catalogue');
    const foreignTemplate = await app.inject({
      method: 'POST',
      url: '/api/export-templates',
      headers: auth(foreignOwner.token),
      payload: { name: 'Foreign template', format: 'csv', mapping: [{ column: 'SKU', source: 'field', attributeKey: 'sku' }] },
    });
    const crossTenant = await requestExport(owner, project.id, { templateId: foreignTemplate.json().id });
    expect(crossTenant.statusCode).toBe(400);
    expect(foreignProject.id).toBeTruthy();
  });

  it('honours selected products, status and structured category filters', async () => {
    const owner = await register('Export Selection Elektro', 'owner@export-selection.test');
    const project = await createProject(owner, 'Export selection catalogue');
    const categoryA = await createCategory(owner, { name: 'Selection A' });
    const categoryB = await createCategory(owner, { name: 'Selection B' });

    const first = await createProduct(owner, project.id, 'SEL-1', { category: 'Selection A', categoryId: categoryA });
    await addAttribute(owner, first, 'voltage', 'Rated voltage', '230', 'approved', {
      unit: 'V',
      dataType: 'number',
    });
    const second = await createProduct(owner, project.id, 'SEL-2', { category: 'Selection B', categoryId: categoryB });
    await addAttribute(owner, second, 'voltage', 'Rated voltage', '400', 'approved', {
      unit: 'V',
      dataType: 'number',
    });
    await createProduct(owner, project.id, 'SEL-3', { status: 'needs_review', category: 'Selection A', categoryId: categoryA });

    const mapping = [
      { column: 'SKU', source: 'field', attributeKey: 'sku' },
      { column: 'Voltage', source: 'attribute', attributeKey: 'voltage' },
    ];

    const byCategory = await requestExport(owner, project.id, { mapping, filters: { categoryId: categoryA } });
    expect(byCategory.statusCode, byCategory.body).toBe(201);
    expect(byCategory.json().productCount).toBe(1);

    const byProduct = await requestExport(owner, project.id, { mapping, productIds: [second] });
    expect(byProduct.statusCode, byProduct.body).toBe(201);
    expect(byProduct.json().productCount).toBe(1);

    const byStatus = await requestExport(owner, project.id, { mapping, filters: { status: 'approved' } });
    expect(byStatus.statusCode, byStatus.body).toBe(201);
    expect(byStatus.json().productCount).toBe(2);

    const json = await requestExport(owner, project.id, {
      format: 'json',
      mapping,
      productIds: [first],
    });
    expect(json.statusCode, json.body).toBe(201);
    const job = await (await getDb()).one<{ storage_key: string }>('select storage_key from export_jobs where id = $1', [
      json.json().id,
    ]);
    const stored = JSON.parse((await getStorage().get(job!.storage_key)).toString('utf8')) as {
      SKU: string;
      Voltage: string;
      _meta: { specifications: Record<string, { value: string; unit: string }> };
    }[];
    expect(stored[0]!.Voltage).toBe('230 V');
    expect(stored[0]!._meta.specifications.voltage).toEqual({ value: '230', unit: 'V' });
  });

  it('blocks conflicting, unapproved and unverified evidence', async () => {
    const owner = await register('Export Evidence Elektro', 'owner@export-evidence.test');
    const project = await createProject(owner, 'Export evidence catalogue');
    const fileId = await createFile(owner, project.id, 'evidence.csv');

    const conflicting = await createProduct(owner, project.id, 'EVID-1');
    await addClaim(owner, conflicting, fileId, 'voltage', '230 V', '230', 'conflict');

    const unapproved = await createProduct(owner, project.id, 'EVID-2');
    await addAttribute(owner, unapproved, 'voltage', 'Rated voltage', '230', 'extracted', {
      unit: 'V',
      dataType: 'number',
    });

    const unverified = await createProduct(owner, project.id, 'EVID-3');
    await addAttribute(owner, unverified, 'voltage', 'Rated voltage', '230', 'approved', {
      unit: 'V',
      dataType: 'number',
      evidenceStatus: 'unverified',
    });

    const mapping = [{ column: 'SKU', source: 'field', attributeKey: 'sku' }];

    const conflictResponse = await requestExport(owner, project.id, { mapping, productIds: [conflicting] });
    expect(conflictResponse.statusCode).toBe(422);
    expect(conflictResponse.json().errors[0].message).toContain('conflict');

    const unapprovedResponse = await requestExport(owner, project.id, { mapping, productIds: [unapproved] });
    expect(unapprovedResponse.statusCode).toBe(422);
    expect(unapprovedResponse.json().errors[0].message).toContain('not approved');

    const unverifiedResponse = await requestExport(owner, project.id, { mapping, productIds: [unverified] });
    expect(unverifiedResponse.statusCode).toBe(422);
    expect(unverifiedResponse.json().errors[0].message).toContain('unverified evidence');
  });

  it('requires export permission', async () => {
    const owner = await register('Export Permission Elektro', 'owner@export-permission.test');
    const reviewer = await inviteAndAccept(owner, 'reviewer@export-permission.test', 'reviewer');
    const project = await createProject(owner, 'Export permission catalogue');
    const denied = await requestExport(reviewer, project.id, {
      mapping: [{ column: 'SKU', source: 'field', attributeKey: 'sku' }],
    });
    expect(denied.statusCode).toBe(403);
  });
});
