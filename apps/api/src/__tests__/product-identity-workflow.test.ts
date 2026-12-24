// Isolated local PGlite setup — never connects to a remote database.
process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { getDb, migrate } from '../db/index.js';
import { getStorage } from '../storage/index.js';
import { persistExtraction } from '../services/ingestion.js';
import type { ExtractedProduct } from '../services/extract/types.js';

describe('Phase 3.21 — Product Identity Filtering & End-to-End Workflow Verification', () => {
  let app: FastifyInstance;
  let db: Awaited<ReturnType<typeof getDb>>;

  let tokenA: string;
  let orgA: string;
  let userA: string;
  let projectA: string;
  let fileA: string;

  let tokenB: string;
  let orgB: string;
  let projectB: string;

  beforeAll(async () => {
    db = await getDb();
    await migrate(db);
    app = await buildApp();
    await app.ready();

    const regA = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        organizationName: 'Workflow Org A',
        email: `wf-a-${randomUUID().slice(0, 8)}@example.com`,
        password: 'Password123!',
        fullName: 'Reviewer A',
      },
    });
    expect(regA.statusCode, regA.body).toBe(201);
    const bodyA = regA.json() as { token: string; organization: { id: string }; user: { id: string } };
    tokenA = bodyA.token;
    orgA = bodyA.organization.id;
    userA = bodyA.user.id;

    const projARes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { name: 'Switchgear Workflow' },
    });
    expect(projARes.statusCode, projARes.body).toBe(201);
    projectA = (projARes.json() as { id: string }).id;

    fileA = randomUUID();
    await db.query(
      `insert into uploaded_files (id, organization_id, project_id, file_name, mime_type, size_bytes, format, storage_key, checksum, status)
       values ($1, $2, $3, 'dpx3.pdf', 'application/pdf', 2048, 'pdf', $4, 'sha-wf-a', 'processed')`,
      [fileA, orgA, projectA, `local/${fileA}/dpx3.pdf`],
    );

    const regB = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        organizationName: 'Workflow Org B',
        email: `wf-b-${randomUUID().slice(0, 8)}@example.com`,
        password: 'Password123!',
        fullName: 'Reviewer B',
      },
    });
    expect(regB.statusCode, regB.body).toBe(201);
    const bodyB = regB.json() as { token: string; organization: { id: string } };
    tokenB = bodyB.token;
    orgB = bodyB.organization.id;

    const projBRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { authorization: `Bearer ${tokenB}` },
      payload: { name: 'Tenant B Project' },
    });
    expect(projBRes.statusCode, projBRes.body).toBe(201);
    projectB = (projBRes.json() as { id: string }).id;
  });

  afterAll(async () => {
    await app.close();
  });

  function makeExtracted(overrides: Partial<ExtractedProduct> & { sku: string; name: string }): ExtractedProduct {
    return {
      description: null,
      brand: 'Legrand',
      category: 'Circuit breakers',
      productFamily: null,
      nameResolutionStatus: 'source_name',
      attributes: [],
      sources: [
        {
          key: 'sku',
          label: 'SKU / Part Number',
          group: 'identification',
          unit: null,
          dataType: 'string',
          value: overrides.sku,
          rawValue: overrides.sku,
          confidence: 0.96,
          locator: { page: 1, row: 2, sheet: 'P1-T2' },
        },
      ],
      confidence: 0.94,
      locator: { page: 1, row: 2, sheet: 'P1-T2' },
      warnings: [],
      ...overrides,
    };
  }

  it('verifies extraction -> review -> family/manual edit -> re-ingestion -> identity filtering -> tenant isolation -> export', async () => {
    // 1. Persist extracted products covering source_name, family_fallback, placeholder_sku, and null family.
    const { productId: targetId } = await persistExtraction({
      organizationId: orgA,
      projectId: projectA,
      fileId: fileA,
      userId: userA,
      product: makeExtracted({
        sku: '420299',
        name: 'Product 420299',
        productFamily: 'DPX3 250',
        nameResolutionStatus: 'placeholder_sku',
        sources: [
          {
            key: 'sku',
            label: 'SKU / Part Number',
            group: 'identification',
            unit: null,
            dataType: 'string',
            value: '420299',
            rawValue: '420299',
            confidence: 0.96,
            locator: { page: 1, row: 2, sheet: 'P1-T3' },
          },
          {
            key: 'product_family',
            label: 'Product family',
            group: 'identification',
            unit: null,
            dataType: 'string',
            value: 'DPX3 250',
            rawValue: 'DPX3 250 Switches',
            confidence: 0.91,
            locator: { page: 1, row: 0, sheet: 'P1-T3' },
          },
        ],
      }),
    });

    await persistExtraction({
      organizationId: orgA,
      projectId: projectA,
      fileId: fileA,
      userId: userA,
      product: makeExtracted({
        sku: '420300',
        name: 'DPX3 250 Trip-Free Switch 4P',
        productFamily: 'DPX3 250 TM',
        nameResolutionStatus: 'source_name',
      }),
    });

    await persistExtraction({
      organizationId: orgA,
      projectId: projectA,
      fileId: fileA,
      userId: userA,
      product: makeExtracted({
        sku: '420301',
        name: 'DPX3 160',
        productFamily: 'DPX3 160',
        nameResolutionStatus: 'family_fallback',
      }),
    });

    await persistExtraction({
      organizationId: orgA,
      projectId: projectA,
      fileId: fileA,
      userId: userA,
      product: makeExtracted({
        sku: '420302',
        name: 'Product 420302',
        productFamily: null,
        nameResolutionStatus: 'placeholder_sku',
      }),
    });

    // 2. Retrieve initial product via API
    const getInitial = await app.inject({
      method: 'GET',
      url: `/api/products/${targetId}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(getInitial.statusCode).toBe(200);
    const initialBody = getInitial.json() as { name: string; productFamily: string | null; nameResolutionStatus: string };
    expect(initialBody.name).toBe('Product 420299');
    expect(initialBody.productFamily).toBe('DPX3 250');
    expect(initialBody.nameResolutionStatus).toBe('placeholder_sku');

    // 3. Edit productFamily independently -> nameResolutionStatus stays 'placeholder_sku'
    const editFamily = await app.inject({
      method: 'PATCH',
      url: `/api/products/${targetId}`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { productFamily: 'DPX3 250 TM' },
    });
    expect(editFamily.statusCode, editFamily.body).toBe(200);
    const afterFamily = await db.one<{ name_resolution_status: string; product_family: string }>(
      'select name_resolution_status, product_family from products where id = $1',
      [targetId],
    );
    expect(afterFamily?.product_family).toBe('DPX3 250 TM');
    expect(afterFamily?.name_resolution_status).toBe('placeholder_sku');

    // 4. Manually correct product name -> status transitions to 'manual'
    const editName = await app.inject({
      method: 'PATCH',
      url: `/api/products/${targetId}`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { name: 'DPX3 250 Isolating Switch 3P 250A' },
    });
    expect(editName.statusCode, editName.body).toBe(200);

    // 5. Verify audit log records actor and before/after identity fields
    const audit = await db.one<{ actor_id: string; metadata: Record<string, unknown> }>(
      `select actor_id, metadata from audit_logs where entity_id = $1 and action = 'product.updated' order by created_at desc limit 1`,
      [targetId],
    );
    expect(audit?.actor_id).toBe(userA);
    expect(audit?.metadata.previousName).toBe('Product 420299');
    expect(audit?.metadata.previousNameResolutionStatus).toBe('placeholder_sku');
    expect(audit?.metadata.nameResolutionStatus).toBe('manual');
    expect(audit?.metadata.productFamily).toBe('DPX3 250 TM');

    // 6. Re-ingest conflicting extraction data from a new file -> manual name, family, and 'manual' status survive; original product_sources preserved
    const fileA2 = randomUUID();
    await db.query(
      `insert into uploaded_files (id, organization_id, project_id, file_name, mime_type, size_bytes, format, storage_key, checksum, status)
       values ($1, $2, $3, 'dpx3-rev2.pdf', 'application/pdf', 2048, 'pdf', $4, 'sha-wf-a2', 'processed')`,
      [fileA2, orgA, projectA, `local/${fileA2}/dpx3-rev2.pdf`],
    );
    await persistExtraction({
      organizationId: orgA,
      projectId: projectA,
      fileId: fileA2,
      userId: userA,
      product: makeExtracted({
        sku: '420299',
        name: 'Conflicting Extracted Name',
        productFamily: 'Conflicting Family',
        nameResolutionStatus: 'family_fallback',
      }),
    });

    const getAfterReingest = await app.inject({
      method: 'GET',
      url: `/api/products/${targetId}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(getAfterReingest.statusCode).toBe(200);
    const reingestedBody = getAfterReingest.json() as {
      name: string;
      productFamily: string | null;
      nameResolutionStatus: string;
      sources: Array<{ field: string; rawValue: string }>;
    };
    expect(reingestedBody.name).toBe('DPX3 250 Isolating Switch 3P 250A');
    expect(reingestedBody.productFamily).toBe('DPX3 250 TM');
    expect(reingestedBody.nameResolutionStatus).toBe('manual');
    expect(reingestedBody.sources.some((s) => s.field === 'product_family' && s.rawValue === 'DPX3 250 Switches')).toBe(true);

    // 7. Identity-aware filtering via GET /api/projects/:id/products
    const invalidFilter = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA}/products?nameResolutionStatus=bogus`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(invalidFilter.statusCode).toBe(400);

    const byManual = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA}/products?nameResolutionStatus=manual`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(byManual.statusCode).toBe(200);
    const manualList = byManual.json() as { total: number; items: Array<{ sku: string; nameResolutionStatus: string }>; productFamilies: string[] };
    expect(manualList.total).toBe(1);
    expect(manualList.items.map((p) => p.sku)).toEqual(['420299']);
    expect(manualList.productFamilies).toEqual(['DPX3 160', 'DPX3 250 TM']);

    const byFallback = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA}/products?nameResolutionStatus=family_fallback`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect((byFallback.json() as { items: Array<{ sku: string }> }).items.map((p) => p.sku)).toEqual(['420301']);

    const byPlaceholder = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA}/products?nameResolutionStatus=placeholder_sku`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect((byPlaceholder.json() as { items: Array<{ sku: string }> }).items.map((p) => p.sku)).toEqual(['420302']);

    // Filter by productFamily combined with search + pagination
    const byFamilyPaginated = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA}/products?productFamily=${encodeURIComponent('DPX3 250 TM')}&sort=sku&direction=asc&page=1&pageSize=1`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(byFamilyPaginated.statusCode).toBe(200);
    const familyPage1 = byFamilyPaginated.json() as { total: number; items: Array<{ sku: string }> };
    expect(familyPage1.total).toBe(2);
    expect(familyPage1.items.map((p) => p.sku)).toEqual(['420299']);

    // 8. Tenant isolation: Org B cannot retrieve Org A's products via identity filters
    const tenantBLeakCheck = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA}/products?nameResolutionStatus=manual&productFamily=${encodeURIComponent('DPX3 250 TM')}`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(tenantBLeakCheck.statusCode).toBe(200);
    const tenantBBody = tenantBLeakCheck.json() as { total: number; items: unknown[]; productFamilies: string[] };
    expect(tenantBBody.total).toBe(0);
    expect(tenantBBody.items).toEqual([]);
    expect(tenantBBody.productFamilies).toEqual([]);

    const tenantBOwnCheck = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectB}/products?nameResolutionStatus=manual`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect((tenantBOwnCheck.json() as { total: number }).total).toBe(0);

    // 9. Resolve conflict issues, approve product, and export via POST /api/exports
    await db.query(`update validation_issues set status = 'resolved', resolved_by = $1, resolved_at = now() where product_id = $2`, [
      userA,
      targetId,
    ]);
    const approveRes = await app.inject({
      method: 'PATCH',
      url: `/api/products/${targetId}`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { status: 'approved' },
    });
    expect(approveRes.statusCode, approveRes.body).toBe(200);

    const exportRes = await app.inject({
      method: 'POST',
      url: '/api/exports',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { projectId: projectA, format: 'json', productIds: [targetId] },
    });
    expect(exportRes.statusCode, exportRes.body).toBe(201);
    const exportJob = exportRes.json() as { id: string; status: string };
    expect(exportJob.status).toBe('succeeded');

    const jobRow = await db.one<{ storage_key: string }>('select storage_key from export_jobs where id = $1', [exportJob.id]);
    const exported = JSON.parse((await getStorage().get(jobRow!.storage_key)).toString('utf8')) as Array<Record<string, unknown>>;
    expect(exported).toHaveLength(1);
    expect(exported[0]!.SKU).toBe('420299');
    expect(exported[0]!['Product name']).toBe('DPX3 250 Isolating Switch 3P 250A');
    expect(exported[0]!['Product family']).toBe('DPX3 250 TM');
    expect(exported[0]!['Name resolution status']).toBe('manual');
    expect((exported[0]!._meta as Record<string, unknown>).productFamily).toBe('DPX3 250 TM');
    expect((exported[0]!._meta as Record<string, unknown>).nameResolutionStatus).toBe('manual');
  });
});
