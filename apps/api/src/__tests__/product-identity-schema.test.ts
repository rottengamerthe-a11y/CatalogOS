// Isolated local PGlite setup — never connects to a remote database.
process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NAME_RESOLUTION_STATUSES, updateProductSchema } from '@catalogos/shared';
import { buildApp } from '../app.js';
import { getDb, migrate } from '../db/index.js';
import { mapProduct } from '../routes/products.js';
import { persistExtraction, validateProduct } from '../services/ingestion.js';
import type { ExtractedProduct } from '../services/extract/types.js';

describe('Phase 3.12 — Additive Product Identity Schema & Compatibility Layer', () => {
  let db: Awaited<ReturnType<typeof getDb>>;
  let orgId: string;
  let projectId: string;
  let fileId: string;

  beforeAll(async () => {
    db = await getDb();
    await migrate(db);

    orgId = randomUUID();
    projectId = randomUUID();
    fileId = randomUUID();
    await db.query('insert into organizations (id, name, slug) values ($1, $2, $3)', [
      orgId,
      'Identity Org',
      `identity-${orgId.slice(0, 8)}`,
    ]);
    await db.query('insert into catalogue_projects (id, organization_id, name) values ($1, $2, $3)', [
      projectId,
      orgId,
      'Identity Project',
    ]);
    await db.query(
      `insert into uploaded_files (id, organization_id, project_id, file_name, mime_type, size_bytes, format, storage_key, checksum, status)
       values ($1, $2, $3, $4, 'application/pdf', 100, 'pdf', $5, 'abc', 'queued')`,
      [fileId, orgId, projectId, 'catalog.pdf', `local/${fileId}/catalog.pdf`],
    );
  });

  it('1. preserves backward compatibility with existing products and defaults name_resolution_status to source_name with null product_family', async () => {
    const prodId = randomUUID();
    await db.query(
      `insert into products (id, organization_id, project_id, sku, name, category)
       values ($1, $2, $3, $4, $5, $6)`,
      [prodId, orgId, projectId, 'LEGACY-001', 'Legacy Breaker', 'Circuit breakers'],
    );
    const row = await db.one<Record<string, unknown>>('select * from products where id = $1', [prodId]);
    expect(row).toBeTruthy();
    expect(row!.product_family).toBeNull();
    expect(row!.name_resolution_status).toBe('source_name');

    const mapped = mapProduct(row!);
    expect(mapped.productFamily).toBeNull();
    expect(mapped.nameResolutionStatus).toBe('source_name');
    expect(mapped.category).toBe('Circuit breakers');
  });

  it('2. accepts all valid name_resolution_status values at DB layer and rejects client-submitted status in updateProductSchema', async () => {
    expect(NAME_RESOLUTION_STATUSES).toEqual(['source_name', 'family_fallback', 'placeholder_sku', 'manual']);
    for (const status of NAME_RESOLUTION_STATUSES) {
      expect(updateProductSchema.safeParse({ nameResolutionStatus: status }).success).toBe(false);
      const pid = randomUUID();
      await db.query(
        `insert into products (id, organization_id, project_id, sku, name, product_family, name_resolution_status)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [pid, orgId, projectId, `VALID-${status}`, `Name ${status}`, null, status],
      );
      const row = await db.one<{ name_resolution_status: string; product_family: string | null }>(
        'select name_resolution_status, product_family from products where id = $1',
        [pid],
      );
      expect(row?.name_resolution_status).toBe(status);
      expect(row?.product_family).toBeNull();
    }

    expect(updateProductSchema.safeParse({ nameResolutionStatus: 'invalid_status' }).success).toBe(false);
    await expect(
      db.query(
        `insert into products (id, organization_id, project_id, sku, name, name_resolution_status)
         values ($1, $2, $3, 'BAD-1', 'Bad', 'invalid_status')`,
        [randomUUID(), orgId, projectId],
      ),
    ).rejects.toThrow();
  });

  it('3. round-trips productFamily, nameResolutionStatus, and product_sources.field=product_family without mapping productFamily into category', async () => {
    const product: ExtractedProduct = {
      sku: 'EZC100B3015',
      name: 'Product EZC100B3015',
      description: null,
      brand: 'Schneider Electric',
      category: 'Circuit breakers',
      productFamily: 'EasyPact EZC100B',
      nameResolutionStatus: 'placeholder_sku',
      attributes: [],
      sources: [
        {
          key: 'sku',
          label: 'SKU / Part Number',
          group: 'identification',
          unit: null,
          dataType: 'string',
          value: 'EZC100B3015',
          rawValue: 'EZC100B3015',
          confidence: 0.95,
          locator: { page: 73, row: 4, sheet: 'P73-T0' },
        },
        {
          key: 'product_family',
          label: 'Product family',
          group: 'identification',
          unit: null,
          dataType: 'string',
          value: 'EasyPact EZC100B',
          rawValue: 'EasyPact EZC100B 3P 7.5 kA 400/415 V',
          confidence: 0.9,
          locator: { page: 73, row: 1, sheet: 'P73-T0' },
        },
      ],
      confidence: 0.92,
      locator: { page: 73, row: 4, sheet: 'P73-T0' },
      warnings: [],
    };

    const stats = await persistExtraction({
      organizationId: organizationIdOr(orgId),
      projectId,
      fileId,
      userId: null,
      product,
    });
    expect(stats.created).toBe(true);

    const row = await db.one<Record<string, unknown>>(
      'select * from products where organization_id = $1 and sku = $2',
      [orgId, 'EZC100B3015'],
    );
    expect(row!.product_family).toBe('EasyPact EZC100B');
    expect(row!.name_resolution_status).toBe('placeholder_sku');
    expect(row!.category).toBe('Circuit breakers');

    const familySource = await db.one<{ field: string; raw_value: string; normalized_value: string }>(
      `select field, raw_value, normalized_value from product_sources where product_id = $1 and field = 'product_family'`,
      [row!.id],
    );
    expect(familySource).toBeTruthy();
    expect(familySource!.raw_value).toBe('EasyPact EZC100B 3P 7.5 kA 400/415 V');
    expect(familySource!.normalized_value).toBe('EasyPact EZC100B');

    // Also verify productFamily without category does NOT silently populate category
    const noCatProduct: ExtractedProduct = {
      ...product,
      sku: 'EZC400N3300N',
      name: 'Product EZC400N3300N',
      category: null,
      productFamily: 'EasyPact EZC400N',
      sources: [
        { ...product.sources[0]!, value: 'EZC400N3300N', rawValue: 'EZC400N3300N' },
      ],
    };
    await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId,
      userId: null,
      product: noCatProduct,
    });
    const noCatRow = await db.one<Record<string, unknown>>(
      'select * from products where organization_id = $1 and sku = $2',
      [orgId, 'EZC400N3300N'],
    );
    expect(noCatRow!.product_family).toBe('EasyPact EZC400N');
    expect(noCatRow!.category).toBeNull();
    expect(noCatRow!.category_id).toBeNull();
  });

  it('4. keeps existing taxonomy resolution and category-scoped validation intact when product_family is present', async () => {
    const catId = randomUUID();
    await db.query(
      'insert into product_categories (id, organization_id, name) values ($1, $2, $3)',
      [catId, orgId, 'Molded Case Breakers'],
    );
    await db.query(
      `insert into validation_rules (id, organization_id, code, category, field, severity, rule_type, message, active)
       values ($1, $2, 'REQ_MCCB_BRAND', 'Molded Case Breakers', 'brand', 'warning', 'required', 'Brand required for MCCB', true)`,
      [randomUUID(), orgId],
    );

    const pid = randomUUID();
    await db.query(
      `insert into products (id, organization_id, project_id, sku, name, category, product_family, name_resolution_status)
       values ($1, $2, $3, 'MCCB-1', 'MCCB-1', 'Molded Case Breakers', 'DPX3 160', 'family_fallback')`,
      [pid, orgId, projectId],
    );

    await validateProduct(orgId, pid);
    const updated = await db.one<{ category_id: string | null; product_family: string | null }>(
      'select category_id, product_family from products where id = $1',
      [pid],
    );
    expect(updated?.category_id).toBe(catId);
    expect(updated?.product_family).toBe('DPX3 160');

    const issue = await db.one<{ rule_code: string }>(
      `select rule_code from validation_issues where product_id = $1 and rule_code = 'REQ_MCCB_BRAND' and status = 'open'`,
      [pid],
    );
    expect(issue?.rule_code).toBe('REQ_MCCB_BRAND');
  });
});

function organizationIdOr(id: string): string {
  return id;
}

describe('Phase 3.19 — Safe Manual Product Identity Editing & API Safeguards', () => {
  let app: FastifyInstance;
  let db: Awaited<ReturnType<typeof getDb>>;
  let token: string;
  let orgId: string;
  let userId: string;
  let projectId: string;
  let fileId: string;

  beforeAll(async () => {
    db = await getDb();
    await migrate(db);
    app = await buildApp();
    await app.ready();

    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        organizationName: 'Phase 3.19 Org',
        email: `p319-${randomUUID().slice(0, 8)}@example.com`,
        password: 'Password123!',
        fullName: 'Identity Editor',
      },
    });
    expect(reg.statusCode, reg.body).toBe(201);
    const regBody = reg.json() as { token: string; organization: { id: string }; user: { id: string } };
    token = regBody.token;
    orgId = regBody.organization.id;
    userId = regBody.user.id;

    const projRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Phase 3.19 Project' },
    });
    expect(projRes.statusCode, projRes.body).toBe(201);
    projectId = (projRes.json() as { id: string }).id;

    fileId = randomUUID();
    await db.query(
      `insert into uploaded_files (id, organization_id, project_id, file_name, mime_type, size_bytes, format, storage_key, checksum, status)
       values ($1, $2, $3, 'legrand.pdf', 'application/pdf', 100, 'pdf', $4, 'sha-p319', 'processed')`,
      [fileId, orgId, projectId, `local/${fileId}/legrand.pdf`],
    );
  });

  afterAll(async () => {
    await app.close();
  });

  it('transitions nameResolutionStatus to manual on name edit, records audit log, preserves product_sources, and survives re-ingestion', async () => {
    const initial: ExtractedProduct = {
      sku: '420001',
      name: 'Product 420001',
      description: null,
      brand: 'Legrand',
      category: 'Circuit breakers',
      productFamily: 'DPX3 250',
      nameResolutionStatus: 'placeholder_sku',
      attributes: [],
      sources: [
        {
          key: 'sku',
          label: 'SKU / Part Number',
          group: 'identification',
          unit: null,
          dataType: 'string',
          value: '420001',
          rawValue: '420001',
          confidence: 0.96,
          locator: { page: 1, row: 1, sheet: 'P1-T2' },
        },
        {
          key: 'product_family',
          label: 'Product family',
          group: 'identification',
          unit: null,
          dataType: 'string',
          value: 'DPX3 250',
          rawValue: 'DPX3 250',
          confidence: 0.92,
          locator: { page: 1, row: 1, sheet: 'P1-T2' },
        },
      ],
      confidence: 0.94,
      locator: { page: 1, row: 1, sheet: 'P1-T2' },
      warnings: [],
    };

    const { productId } = await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId,
      userId,
      product: initial,
    });

    // Arbitrary client nameResolutionStatus must be rejected with 400.
    const badStatusRes = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { nameResolutionStatus: 'source_name' },
    });
    expect(badStatusRes.statusCode).toBe(400);

    // Clearing name (empty or whitespace) must be rejected with 400.
    const emptyNameRes = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { name: '   ' },
    });
    expect(emptyNameRes.statusCode).toBe(400);

    // Manual name + family edit succeeds and sets nameResolutionStatus = 'manual'.
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'DPX3 250 Thermal-Magnetic MCCB 160A', productFamily: 'DPX3 250 TM' },
    });
    expect(patchRes.statusCode, patchRes.body).toBe(200);

    const updated = await db.one<Record<string, unknown>>('select * from products where id = $1', [productId]);
    expect(updated!.name).toBe('DPX3 250 Thermal-Magnetic MCCB 160A');
    expect(updated!.product_family).toBe('DPX3 250 TM');
    expect(updated!.name_resolution_status).toBe('manual');

    // Original product_sources remain intact.
    const familySource = await db.one<{ raw_value: string }>(
      `select raw_value from product_sources where product_id = $1 and field = 'product_family'`,
      [productId],
    );
    expect(familySource?.raw_value).toBe('DPX3 250');

    // Audit log records actor, new status, and previous values.
    const audit = await db.one<{ actor_id: string; metadata: Record<string, unknown> }>(
      `select actor_id, metadata from audit_logs where entity_id = $1 and action = 'product.updated' order by created_at desc limit 1`,
      [productId],
    );
    expect(audit?.actor_id).toBe(userId);
    expect(audit?.metadata.nameResolutionStatus).toBe('manual');
    expect(audit?.metadata.productFamily).toBe('DPX3 250 TM');
    expect(audit?.metadata.previousName).toBe('Product 420001');
    expect(audit?.metadata.previousNameResolutionStatus).toBe('placeholder_sku');

    // Editing another field (e.g. description) never relabels 'manual' back to 'source_name'.
    const descPatch = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { description: 'Updated manual description' },
    });
    expect(descPatch.statusCode).toBe(200);
    const afterDesc = await db.one<{ name_resolution_status: string }>(
      'select name_resolution_status from products where id = $1',
      [productId],
    );
    expect(afterDesc?.name_resolution_status).toBe('manual');

    // Re-ingestion with a different extracted name/family does NOT overwrite manual values or status.
    await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId,
      userId,
      product: {
        ...initial,
        name: 'DPX3 250 Re-extracted',
        productFamily: 'DPX3 250 New',
        nameResolutionStatus: 'family_fallback',
      },
    });
    const afterReingest = await db.one<{ name: string; product_family: string; name_resolution_status: string }>(
      'select name, product_family, name_resolution_status from products where id = $1',
      [productId],
    );
    expect(afterReingest?.name).toBe('DPX3 250 Thermal-Magnetic MCCB 160A');
    expect(afterReingest?.product_family).toBe('DPX3 250 TM');
    expect(afterReingest?.name_resolution_status).toBe('manual');

    const conflict = await db.one<{ rule_code: string }>(
      `select rule_code from validation_issues where product_id = $1 and rule_code = 'CONFLICT_FIELD' and status = 'open'`,
      [productId],
    );
    expect(conflict?.rule_code).toBe('CONFLICT_FIELD');

    // Clearing productFamily sets product_family to null cleanly.
    const clearFamilyRes = await app.inject({
      method: 'PATCH',
      url: `/api/products/${productId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { productFamily: null },
    });
    expect(clearFamilyRes.statusCode).toBe(200);
    const cleared = await db.one<{ product_family: string | null; name_resolution_status: string }>(
      'select product_family, name_resolution_status from products where id = $1',
      [productId],
    );
    expect(cleared?.product_family).toBeNull();
    expect(cleared?.name_resolution_status).toBe('manual');
  });
});
