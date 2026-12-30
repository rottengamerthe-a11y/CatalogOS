// Isolated local PGlite setup — never connects to a remote database.
process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../app.js';
import { getDb, migrate } from '../db/index.js';
import { persistExtraction } from '../services/ingestion.js';

describe('Phase 2.17-R2-C.2.3 — Condition-Scoped API Mutation Identity', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    const db = await getDb();
    await migrate(db);
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  async function registerOwner(orgName: string, email: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { organizationName: orgName, email, password: 'Password123!', fullName: 'Owner' },
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as { token: string; organization: { id: string }; user: { id: string } };
    return { token: body.token, orgId: body.organization.id, userId: body.user.id };
  }

  async function createProject(token: string, name: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { authorization: `Bearer ${token}` },
      payload: { name },
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { id: string }).id;
  }

  async function seedMultiConditionProduct(orgId: string, projectId: string, userId: string, sku = 'API-MUT-1') {
    const db = await getDb();
    const fileId = randomUUID();
    const jobId = randomUUID();
    await db.query(
      `insert into uploaded_files (id, organization_id, project_id, file_name, storage_key, format, mime_type, size_bytes, checksum, status, uploaded_by)
       values ($1, $2, $3, 'mccb.pdf', $4, 'pdf', 'application/pdf', 1024, $5, 'processed', $6)`,
      [fileId, orgId, projectId, `test/${fileId}.pdf`, `sha-${fileId}`, userId],
    );
    await db.query(
      `insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress)
       values ($1, $2, $3, $4, 'completed', 'complete', 100)`,
      [jobId, orgId, projectId, fileId],
    );

    const persisted = await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId,
      userId,
      jobId,
      product: {
        sku,
        name: 'API Mutation MCCB',
        description: 'Molded case circuit breaker',
        brand: 'Schneider',
        category: 'MCCB',
        confidence: 0.95,
        locator: { page: 1, row: 1 },
        warnings: [],
        attributes: [
          {
            key: 'breaking_capacity',
            label: 'Breaking capacity',
            group: 'electrical',
            unit: 'kA',
            dataType: 'number',
            value: '25',
            rawValue: '25 kA',
            confidence: 0.95,
            locator: { page: 1, row: 1, cell: 'C1' },
            conditions: { voltage: '240 V' },
          },
          {
            key: 'breaking_capacity',
            label: 'Breaking capacity',
            group: 'electrical',
            unit: 'kA',
            dataType: 'number',
            value: '18',
            rawValue: '18 kA',
            confidence: 0.95,
            locator: { page: 1, row: 1, cell: 'C2' },
            conditions: { voltage: '480 V' },
          },
          {
            key: 'current',
            label: 'Rated current',
            group: 'electrical',
            unit: 'A',
            dataType: 'number',
            value: '100',
            rawValue: '100 A',
            confidence: 0.95,
            locator: { page: 1, row: 1, cell: 'C3' },
          },
        ],
        sources: [
          {
            key: 'breaking_capacity',
            label: 'Breaking capacity',
            group: 'electrical',
            unit: 'kA',
            dataType: 'number',
            value: '25',
            rawValue: '25 kA',
            confidence: 0.95,
            locator: { page: 1, row: 1, cell: 'C1' },
            conditions: { voltage: '240 V' },
          },
          {
            key: 'breaking_capacity',
            label: 'Breaking capacity',
            group: 'electrical',
            unit: 'kA',
            dataType: 'number',
            value: '18',
            rawValue: '18 kA',
            confidence: 0.95,
            locator: { page: 1, row: 1, cell: 'C2' },
            conditions: { voltage: '480 V' },
          },
        ],
      },
      bounds: { pages: 5, sheets: new Map() },
    });

    const attrs = await db.query<{ id: string; key: string; condition_signature: string; source_id: string | null }>(
      'select id, key, condition_signature, source_id from product_attributes where product_id = $1 order by key, condition_signature',
      [persisted.productId],
    );
    return { productId: persisted.productId, fileId, attrs };
  }

  it('edits exact condition by id and by (key, conditionSignature), rejects ambiguous legacy edit with rollback, and enforces tenant/id checks', async () => {
    const db = await getDb();
    const owner = await registerOwner('Org Mut 1', `mut1-${randomUUID().slice(0, 8)}@test.com`);
    const other = await registerOwner('Org Mut 2', `mut2-${randomUUID().slice(0, 8)}@test.com`);
    const projectId = await createProject(owner.token, 'Mut Project');
    const { productId, attrs } = await seedMultiConditionProduct(owner.orgId, projectId, owner.userId);

    const attr240 = attrs.find((a) => a.key === 'breaking_capacity' && a.condition_signature === 'voltage=240 V')!;
    const attr480 = attrs.find((a) => a.key === 'breaking_capacity' && a.condition_signature === 'voltage=480 V')!;

    // 1. Edit 240 V by attribute id
    const patchById = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: {
        attributes: [{ id: attr240.id, key: 'breaking_capacity', value: '36', unit: 'kA' }],
      },
    });
    expect(patchById.statusCode, patchById.body).toBe(200);
    const bodyById = patchById.json() as { ok: boolean; updatedAttributes: Array<{ id: string; conditionSignature: string }> };
    expect(bodyById.updatedAttributes[0]).toMatchObject({ id: attr240.id, conditionSignature: 'voltage=240 V' });

    // 2. Edit 480 V by (key, conditionSignature)
    const patchByCond = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: {
        attributes: [{ key: 'breaking_capacity', conditionSignature: 'voltage=480 V', value: '22', unit: 'kA' }],
      },
    });
    expect(patchByCond.statusCode, patchByCond.body).toBe(200);

    // 3. Ambiguous legacy request rejected with 400 and rolls back product name change in same PATCH
    const ambiguous = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: {
        name: 'Should Rollback Name',
        attributes: [{ key: 'breaking_capacity', value: '99', unit: 'kA' }],
      },
    });
    expect(ambiguous.statusCode).toBe(400);

    // 4. Invalid/stale attribute id rejected with 404
    const staleId = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: {
        attributes: [{ id: randomUUID(), key: 'breaking_capacity', value: '50', unit: 'kA' }],
      },
    });
    expect(staleId.statusCode).toBe(404);

    // 5. Cross-organization mutation rejected with 404
    const crossOrg = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: { authorization: `Bearer ${other.token}` },
      payload: {
        attributes: [{ id: attr240.id, key: 'breaking_capacity', value: '50', unit: 'kA' }],
      },
    });
    expect(crossOrg.statusCode).toBe(404);

    // 6. Unambiguous legacy edit on single-row 'current' succeeds
    const legacyOk = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: {
        attributes: [{ key: 'current', value: '125', unit: 'A' }],
      },
    });
    expect(legacyOk.statusCode, legacyOk.body).toBe(200);

    const dbProd = await db.one<{ name: string }>('select name from products where id = $1', [productId]);
    expect(dbProd?.name).toBe('API Mutation MCCB'); // rolled back

    const dbAttrs = await db.query<{
      id: string;
      key: string;
      condition_signature: string;
      value: string;
      raw_value: string | null;
      source_id: string | null;
      value_source: string;
    }>(
      'select id, key, condition_signature, value, raw_value, source_id, value_source from product_attributes where product_id = $1 order by key, condition_signature',
      [productId],
    );
    expect(dbAttrs).toEqual([
      expect.objectContaining({
        id: attr240.id,
        value: '36',
        raw_value: '25 kA',
        source_id: attr240.source_id,
        value_source: 'manual',
      }),
      expect.objectContaining({
        id: attr480.id,
        value: '22',
        raw_value: '18 kA',
        source_id: attr480.source_id,
        value_source: 'manual',
      }),
      expect.objectContaining({
        key: 'current',
        condition_signature: '',
        value: '125',
        value_source: 'manual',
      }),
    ]);
  });

  it('targets exact condition on claim application and issue correction, and rejects ambiguous issue correction', async () => {
    const db = await getDb();
    const owner = await registerOwner('Org Claim Issue', `ci-${randomUUID().slice(0, 8)}@test.com`);
    const projectId = await createProject(owner.token, 'Claim Issue Project');
    const { productId, attrs } = await seedMultiConditionProduct(owner.orgId, projectId, owner.userId);

    const attr240 = attrs.find((a) => a.key === 'breaking_capacity' && a.condition_signature === 'voltage=240 V')!;
    const attr480 = attrs.find((a) => a.key === 'breaking_capacity' && a.condition_signature === 'voltage=480 V')!;

    // Claim application on 480 V source only
    const claimRes = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}/sources/${attr480.source_id}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { status: 'approved', applyToProduct: true, value: '20', unit: 'kA' },
    });
    expect(claimRes.statusCode, claimRes.body).toBe(200);

    // Issue correction tied to 240 V source_id
    const issueWithSourceId = randomUUID();
    await db.query(
      `insert into validation_issues (id, organization_id, product_id, rule_code, severity, field, message, suggestion, source_id, status)
       values ($1, $2, $3, 'CONFLICT_SPEC', 'critical', 'breaking_capacity', 'Conflict at 240 V', '30', $4, 'open')`,
      [issueWithSourceId, owner.orgId, productId, attr240.source_id],
    );

    const issueRes = await app.inject({
      method: 'PATCH',
      url: `/api/issues/${issueWithSourceId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { status: 'approved', applyCorrection: true },
    });
    expect(issueRes.statusCode, issueRes.body).toBe(200);

    // Ambiguous issue without source_id when multiple condition scopes exist -> 400
    const ambigIssueId = randomUUID();
    await db.query(
      `insert into validation_issues (id, organization_id, product_id, rule_code, severity, field, message, suggestion, source_id, status)
       values ($1, $2, $3, 'INVALID_UNIT', 'warning', 'breaking_capacity', 'Ambiguous unit', 'kA', null, 'open')`,
      [ambigIssueId, owner.orgId, productId],
    );
    const ambigIssueRes = await app.inject({
      method: 'PATCH',
      url: `/api/issues/${ambigIssueId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { status: 'approved', applyCorrection: true },
    });
    expect(ambigIssueRes.statusCode).toBe(400);

    const final240 = await db.one<{ value: string }>('select value from product_attributes where id = $1', [attr240.id]);
    const final480 = await db.one<{ value: string }>('select value from product_attributes where id = $1', [attr480.id]);
    expect(final240?.value).toBe('30');
    expect(final480?.value).toBe('20');
  });

  it('R2-C.2.3.1: rejects duplicate targets, mismatched id/key/conditionSignature, cross-product ids, keeps repeated claim apply idempotent, and exposes condition identity on GET', async () => {
    const db = await getDb();
    const owner = await registerOwner('Org R2C231', `r2c231-${randomUUID().slice(0, 8)}@test.com`);
    const projectId = await createProject(owner.token, 'R2C231 Project');
    const { productId, attrs } = await seedMultiConditionProduct(owner.orgId, projectId, owner.userId, 'API-MUT-A');
    const otherProd = await seedMultiConditionProduct(owner.orgId, projectId, owner.userId, 'API-MUT-B');
    expect(otherProd.productId).not.toBe(productId);

    const attr240 = attrs.find((a) => a.key === 'breaking_capacity' && a.condition_signature === 'voltage=240 V')!;

    // 1. Duplicate targets in one PATCH rejected with 400 and rolled back
    const dupPatch = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: {
        name: 'Should Rollback Dup',
        attributes: [
          { id: attr240.id, key: 'breaking_capacity', value: '31', unit: 'kA' },
          { key: 'breaking_capacity', conditionSignature: 'voltage=240 V', value: '32', unit: 'kA' },
        ],
      },
    });
    expect(dupPatch.statusCode).toBe(400);
    const prodAfterDup = await db.one<{ name: string }>('select name from products where id = $1', [productId]);
    expect(prodAfterDup?.name).toBe('API Mutation MCCB');

    // 2. Mismatched key or conditionSignature with id rejected with 400
    const mismatchKey = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { attributes: [{ id: attr240.id, key: 'current', value: '99' }] },
    });
    expect(mismatchKey.statusCode).toBe(400);

    const mismatchCond = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: {
        attributes: [{ id: attr240.id, key: 'breaking_capacity', conditionSignature: 'voltage=480 V', value: '99' }],
      },
    });
    expect(mismatchCond.statusCode).toBe(400);

    // 3. Cross-product attribute id rejected with 404
    const crossProd = await app.inject({
      method: 'PATCH',
      url: `/api/products/${otherProd.productId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { attributes: [{ id: attr240.id, key: 'breaking_capacity', value: '99' }] },
    });
    expect(crossProd.statusCode).toBe(404);

    // 4. Repeated claim application is idempotent and does not create a second attribute row
    for (const val of ['26', '27']) {
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/products/${productId}/sources/${attr240.source_id}`,
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { status: 'approved', applyToProduct: true, value: val, unit: 'kA' },
      });
      expect(res.statusCode).toBe(200);
    }
    const rows240 = await db.query<{ value: string }>(
      `select value from product_attributes
        where product_id = $1 and key = 'breaking_capacity' and condition_signature = 'voltage=240 V'`,
      [productId],
    );
    expect(rows240).toEqual([{ value: '27' }]);

    // 5. GET /api/products/:id exposes conditions and conditionSignature
    const getRes = await app.inject({
      method: 'GET',
      url: `/api/products/${productId}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(getRes.statusCode).toBe(200);
    const detail = getRes.json() as {
      attributes: Array<{ key: string; conditionSignature: string; conditions: Record<string, string> | null }>;
      sources: Array<{ conditionSignature: string }>;
    };
    expect(detail.attributes.some((a) => a.key === 'breaking_capacity' && a.conditionSignature === 'voltage=240 V' && a.conditions?.voltage === '240 V')).toBe(true);
    expect(detail.sources.some((s) => s.conditionSignature === 'voltage=240 V')).toBe(true);
  });
});
