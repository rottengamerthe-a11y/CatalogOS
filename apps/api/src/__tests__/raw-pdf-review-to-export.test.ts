// Isolated local PGlite setup — never connects to a remote database.
process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';
process.env.AI_PROVIDER = 'local';
process.env.STORAGE_DRIVER = 'local';

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { getDb, migrate } from '../db/index.js';
import { startWorker, stopWorker } from '../services/worker.js';

const SOURCE_PDF_PATH = fileURLToPath(new URL('./fixtures/F01364EN06_DPX3_250TM.pdf', import.meta.url));
const EXPECTED_PDF_SHA256 = 'aea95f2c74c42e5fcacdfaca935d5454dcda69ce94200d612c5a268596441334';

function buildPdfMultipart(filename: string, data: Buffer): { payload: Buffer; contentType: string } {
  const boundary = `----catalogos-review-e2e-${Math.random().toString(16).slice(2)}`;
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="files"; filename="${filename}"\r\n` +
      `Content-Type: application/pdf\r\n\r\n`,
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    payload: Buffer.concat([header, data, footer]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

describe('Phase 3.27 — API-Only Raw PDF Review-to-Export End-to-End', () => {
  let app: FastifyInstance;
  let db: Awaited<ReturnType<typeof getDb>>;
  let tokenA: string;
  let projectA: string;
  let tokenB: string;

  beforeAll(async () => {
    db = await getDb();
    await migrate(db);
    app = await buildApp();
    await app.ready();

    const regA = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        organizationName: 'Review E2E Org A',
        email: `rev-e2e-a-${randomUUID().slice(0, 8)}@example.com`,
        password: 'Password123!',
        fullName: 'Review E2E Owner',
      },
    });
    expect(regA.statusCode, regA.body).toBe(201);
    tokenA = (regA.json() as { token: string }).token;

    const projRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { name: 'Raw PDF Review Loop' },
    });
    expect(projRes.statusCode, projRes.body).toBe(201);
    projectA = (projRes.json() as { id: string }).id;

    const regB = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        organizationName: 'Review E2E Org B',
        email: `rev-e2e-b-${randomUUID().slice(0, 8)}@example.com`,
        password: 'Password123!',
        fullName: 'Review E2E Tenant B',
      },
    });
    expect(regB.statusCode, regB.body).toBe(201);
    tokenB = (regB.json() as { token: string }).token;
  });

  afterAll(async () => {
    stopWorker();
    await app.close();
  });

  it('completes upload -> worker extraction -> API-only review/issue/claim/verify -> approval -> JSON & XLSX export without direct SQL review edits', async () => {
    expect(existsSync(SOURCE_PDF_PATH)).toBe(true);
    const pdfBytes = readFileSync(SOURCE_PDF_PATH);
    expect(createHash('sha256').update(pdfBytes).digest('hex')).toBe(EXPECTED_PDF_SHA256);

    const { payload, contentType } = buildPdfMultipart('F01364EN06_DPX3_250TM.pdf', pdfBytes);
    const uploadRes = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectA}/files`,
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': contentType },
      payload,
    });
    expect(uploadRes.statusCode, uploadRes.body).toBe(201);

    const jobsRes = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA}/jobs`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    const jobId = (jobsRes.json() as Array<{ id: string }>)[0]!.id;

    startWorker(app, 100);
    let finalJobStatus = '';
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const poll = await app.inject({
        method: 'GET',
        url: `/api/jobs/${jobId}`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      const job = poll.json() as { status: string };
      if (job.status !== 'queued' && job.status !== 'processing') {
        finalJobStatus = job.status;
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    stopWorker();
    expect(finalJobStatus).toBe('completed');

    const listRes = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA}/products?pageSize=100`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(listRes.statusCode).toBe(200);
    const items = (listRes.json() as { items: Array<{ id: string; sku: string; productFamily: string | null; attributeCount: number }> }).items;
    expect(items.length).toBeGreaterThan(0);

    const targetSummary = items.find((p) => p.productFamily && p.attributeCount > 0) ?? items[0]!;
    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/products/${targetSummary.id}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(detailRes.statusCode).toBe(200);
    const detail = detailRes.json() as {
      id: string;
      sku: string;
      name: string;
      status: string;
      brand: string | null;
      category: string | null;
      description: string | null;
      productFamily: string | null;
      nameResolutionStatus: string;
      attributes: Array<{ id: string; key: string; status: string; evidenceStatus: string; valueSource: string; sourceId: string | null }>;
      sources: Array<{ id: string; field: string | null; evidenceStatus: string; normalizedValue: string | null; rawValue: string | null }>;
      issues: Array<{ id: string; status: string; severity: string }>;
    };

    // If unready (e.g. critical issues or unverified attributes), approval and export must both fail closed (422)
    const hasInitialBlockers =
      detail.issues.some((i) => i.status === 'open' && i.severity === 'critical') ||
      detail.sources.some((s) => s.evidenceStatus === 'conflict') ||
      detail.attributes.some((a) => a.status !== 'rejected' && (a.evidenceStatus === 'unverified' || a.evidenceStatus === 'conflict'));
    if (hasInitialBlockers) {
      const blockedApprove = await app.inject({
        method: 'PATCH',
        url: `/api/products/${detail.id}`,
        headers: { authorization: `Bearer ${tokenA}` },
        payload: { status: 'approved' },
      });
      expect(blockedApprove.statusCode).toBe(422);
      const blockedJson = blockedApprove.json() as { details?: { blockers?: unknown[] } };
      expect((blockedJson.details?.blockers ?? []).length).toBeGreaterThan(0);
    }

    const blockedExport = await app.inject({
      method: 'POST',
      url: '/api/exports',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { projectId: projectA, format: 'json', productIds: [detail.id] },
    });
    expect(blockedExport.statusCode).toBe(422);

    // Fill missing required core fields via PATCH /api/products/:id (customer completing required metadata)
    if (!detail.brand || !detail.category || !detail.description) {
      const fillCoreRes = await app.inject({
        method: 'PATCH',
        url: `/api/products/${detail.id}`,
        headers: { authorization: `Bearer ${tokenA}` },
        payload: {
          brand: detail.brand ?? 'Legrand',
          category: detail.category ?? 'Circuit breakers',
          description: detail.description ?? `${detail.productFamily ?? 'DPX3 250'} ${detail.sku}`.trim(),
        },
      });
      expect(fillCoreRes.statusCode, fillCoreRes.body).toBe(200);
    }

    // Approve & apply any unverified/conflict attribute claims via PATCH /api/products/:id/sources/:sourceId
    for (const src of detail.sources.filter((s) => s.evidenceStatus === 'unverified' || s.evidenceStatus === 'conflict')) {
      const resClaim = await app.inject({
        method: 'PATCH',
        url: `/api/products/${detail.id}/sources/${src.id}`,
        headers: { authorization: `Bearer ${tokenA}` },
        payload: { status: 'approved', applyToProduct: Boolean(src.normalizedValue || src.rawValue?.trim()) },
      });
      expect(resClaim.statusCode, resClaim.body).toBe(200);
    }

    // Re-fetch and resolve any remaining open critical issues and unverified attributes via API
    const refreshedRes = await app.inject({
      method: 'GET',
      url: `/api/products/${detail.id}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    const refreshed = refreshedRes.json() as typeof detail;
    for (const issue of refreshed.issues.filter((i) => i.status === 'open' && i.severity === 'critical')) {
      const resIssue = await app.inject({
        method: 'PATCH',
        url: `/api/issues/${issue.id}`,
        headers: { authorization: `Bearer ${tokenA}` },
        payload: { status: 'rejected' },
      });
      expect(resIssue.statusCode, resIssue.body).toBe(200);
    }
    for (const attr of refreshed.attributes.filter((a) => a.status !== 'rejected' && a.evidenceStatus === 'unverified')) {
      const verifyRes = await app.inject({
        method: 'POST',
        url: `/api/products/${detail.id}/attributes/${attr.id}/verify`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      expect(verifyRes.statusCode, verifyRes.body).toBe(200);
    }

    // Tenant B isolation check
    const tenantBVerify = await app.inject({
      method: 'POST',
      url: `/api/products/${detail.id}/attributes/${detail.attributes[0]!.id}/verify`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(tenantBVerify.statusCode).toBe(404);

    // Approve product via PATCH /api/products/:id (succeeds now that blockers are resolved via API)
    const approveRes = await app.inject({
      method: 'PATCH',
      url: `/api/products/${detail.id}`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { status: 'approved' },
    });
    expect(approveRes.statusCode, approveRes.body).toBe(200);

    // Export JSON & XLSX and download through signed URLs
    const jsonExp = await app.inject({
      method: 'POST',
      url: '/api/exports',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { projectId: projectA, format: 'json', productIds: [detail.id] },
    });
    expect(jsonExp.statusCode, jsonExp.body).toBe(201);
    const jsonDl = await app.inject({
      method: 'GET',
      url: `/api/exports/${(jsonExp.json() as { id: string }).id}/download`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    const jsonRaw = await app.inject({ method: 'GET', url: (jsonDl.json() as { url: string }).url });
    const exportedJson = JSON.parse(jsonRaw.body) as Array<Record<string, unknown>>;
    expect(exportedJson).toHaveLength(1);
    expect(exportedJson[0]!.SKU).toBe(detail.sku);
    expect(exportedJson[0]!['Product family']).toBe(detail.productFamily ?? '');
    expect(exportedJson[0]!['Name resolution status']).toBe(detail.nameResolutionStatus);

    const xlsxExp = await app.inject({
      method: 'POST',
      url: '/api/exports',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { projectId: projectA, format: 'xlsx', productIds: [detail.id] },
    });
    expect(xlsxExp.statusCode, xlsxExp.body).toBe(201);
    const xlsxDl = await app.inject({
      method: 'GET',
      url: `/api/exports/${(xlsxExp.json() as { id: string }).id}/download`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    const xlsxRaw = await app.inject({ method: 'GET', url: (xlsxDl.json() as { url: string }).url });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxRaw.rawPayload as unknown as ArrayBuffer);
    const catSheet = wb.getWorksheet('Catalogue')!;
    const headers = (catSheet.getRow(1).values as unknown[]).slice(1).map((v) => String(v ?? ''));
    expect(String(catSheet.getRow(2).getCell(headers.indexOf('SKU') + 1).value ?? '')).toBe(detail.sku);
    expect(String(catSheet.getRow(2).getCell(headers.indexOf('Name resolution status') + 1).value ?? '')).toBe(detail.nameResolutionStatus);
  }, 120_000);
});

describe('Phase 3.27 — Focused Approval, Issue Evidence & Claim Semantics (Fixture Tests)', () => {
  let app: FastifyInstance;
  let db: Awaited<ReturnType<typeof getDb>>;
  let token: string;
  let orgId: string;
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
        organizationName: 'Review Fixture Org',
        email: `rev-fix-${randomUUID().slice(0, 8)}@example.com`,
        password: 'Password123!',
        fullName: 'Fixture Reviewer',
      },
    });
    const regBody = reg.json() as { token: string; organization: { id: string } };
    token = regBody.token;
    orgId = regBody.organization.id;

    const projRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Fixture Review Project' },
    });
    projectId = (projRes.json() as { id: string }).id;

    fileId = randomUUID();
    await db.query(
      `insert into uploaded_files (id, organization_id, project_id, file_name, mime_type, size_bytes, format, storage_key, checksum, status)
       values ($1, $2, $3, 'fixture.pdf', 'application/pdf', 100, 'pdf', $4, 'sha-fix', 'processed')`,
      [fileId, orgId, projectId, `local/${fileId}/fixture.pdf`],
    );
  });

  afterAll(async () => {
    await app.close();
  });

  it('enforces bulk approval gating, preserves evidence semantics on issue correction, supports product_family claims, and verifies attributes without changing value_source', async () => {
    const prodId = randomUUID();
    const srcVerifiedId = randomUUID();
    const srcUnverifiedId = randomUUID();
    const srcFamilyId = randomUUID();
    const srcBadNumId = randomUUID();
    const attrVerifiedSupportedId = randomUUID();
    const attrUnsupportedId = randomUUID();
    const issueSupportedId = randomUUID();
    const issueUnsupportedId = randomUUID();

    await db.query(
      `insert into products (id, organization_id, project_id, sku, name, brand, category, description, product_family, name_resolution_status, status)
       values ($1, $2, $3, 'FIX-1', 'Fixture Breaker', 'Legrand', 'Circuit breakers', '3P 160A MCCB', 'Old Family', 'placeholder_sku', 'needs_review')`,
      [prodId, orgId, projectId],
    );
    await db.query(
      `insert into product_sources (id, organization_id, product_id, file_id, field, raw_value, normalized_value, unit, evidence_status, confidence, extraction_method, condition_signature)
       values
         ($1, $2, $3, $4, 'current', '160 A', '160', 'A', 'verified', 0.95, 'deterministic', ''),
         ($5, $2, $3, $4, 'voltage', '400 V', '400', 'V', 'unverified', 0.8, 'deterministic', ''),
         ($6, $2, $3, $4, 'product_family', 'DPX3 250', null, null, 'verified', 0.92, 'deterministic', ''),
         ($7, $2, $3, $4, 'poles', 'invalid-poles', null, null, 'unverified', 0.5, 'deterministic', '')`,
      [srcVerifiedId, orgId, prodId, fileId, srcUnverifiedId, srcFamilyId, srcBadNumId],
    );
    await db.query(
      `insert into product_attributes (id, organization_id, product_id, key, label, group_name, value, unit, data_type, confidence, status, source_id, raw_value, extraction_method, evidence_status, value_source, condition_signature)
       values
         ($1, $2, $3, 'current', 'Rated current', 'electrical', '150', 'A', 'number', 0.85, 'extracted', $4, '160 A', 'deterministic', 'unverified', 'evidence', ''),
         ($5, $2, $3, 'voltage', 'Rated voltage', 'electrical', '380', 'V', 'number', 0.75, 'extracted', $6, '400 V', 'deterministic', 'unverified', 'evidence', '')`,
      [attrVerifiedSupportedId, orgId, prodId, srcVerifiedId, attrUnsupportedId, srcUnverifiedId],
    );
    await db.query(
      `insert into validation_issues (id, organization_id, product_id, file_id, rule_code, severity, field, message, suggestion, source_id, status)
       values
         ($1, $2, $3, $4, 'NORMALIZATION_WARNING', 'warning', 'current', 'Verify current 160 A', '160', $5, 'open'),
         ($6, $2, $3, $4, 'RANGE_CHECK', 'critical', 'voltage', 'Unverified voltage suggestion', '400', $7, 'open')`,
      [issueSupportedId, orgId, prodId, fileId, srcVerifiedId, issueUnsupportedId, srcUnverifiedId],
    );

    // 1. Bulk approval fails closed with 422 while blockers remain, preserving previous status
    const bulkBlocked = await app.inject({
      method: 'POST',
      url: '/api/products/bulk',
      headers: { authorization: `Bearer ${token}` },
      payload: { productIds: [prodId], action: 'approve' },
    });
    expect(bulkBlocked.statusCode).toBe(422);
    expect((await db.one<{ status: string }>('select status from products where id = $1', [prodId]))?.status).toBe('needs_review');

    // 2. Applying issue backed by verified source marks evidence approved; applying issue backed by unverified source keeps evidence unverified
    const resSupportedIssue = await app.inject({
      method: 'PATCH',
      url: `/api/issues/${issueSupportedId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { status: 'approved', applyCorrection: true },
    });
    expect(resSupportedIssue.statusCode).toBe(200);
    expect((await db.one<{ evidence_status: string }>('select evidence_status from product_attributes where id = $1', [attrVerifiedSupportedId]))?.evidence_status).toBe('approved');

    const resUnsupportedIssue = await app.inject({
      method: 'PATCH',
      url: `/api/issues/${issueUnsupportedId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { status: 'approved', applyCorrection: true },
    });
    expect(resUnsupportedIssue.statusCode).toBe(200);
    expect((await db.one<{ evidence_status: string }>('select evidence_status from product_attributes where id = $1', [attrUnsupportedId]))?.evidence_status).toBe('unverified');

    // 3. Standalone verify fails closed when supporting source is still unverified
    const verifyFail = await app.inject({
      method: 'POST',
      url: `/api/products/${prodId}/attributes/${attrUnsupportedId}/verify`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(verifyFail.statusCode).toBe(422);

    // 4. Approve only on voltage source does not auto-certify attribute; then standalone verify succeeds and preserves value_source = 'evidence'
    const approveOnly = await app.inject({
      method: 'PATCH',
      url: `/api/products/${prodId}/sources/${srcUnverifiedId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { status: 'approved', applyToProduct: false },
    });
    expect(approveOnly.statusCode).toBe(200);
    expect((await db.one<{ evidence_status: string }>('select evidence_status from product_attributes where id = $1', [attrUnsupportedId]))?.evidence_status).toBe('unverified');

    const verifyOk = await app.inject({
      method: 'POST',
      url: `/api/products/${prodId}/attributes/${attrUnsupportedId}/verify`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(verifyOk.statusCode, verifyOk.body).toBe(200);
    const verifiedAttr = await db.one<{ evidence_status: string; value_source: string; status: string }>(
      'select evidence_status, value_source, status from product_attributes where id = $1',
      [attrUnsupportedId],
    );
    expect(verifiedAttr).toEqual({ evidence_status: 'approved', value_source: 'evidence', status: 'approved' });

    // 5. Approve & apply on product_family updates product_family without altering name or name_resolution_status
    const applyFamily = await app.inject({
      method: 'PATCH',
      url: `/api/products/${prodId}/sources/${srcFamilyId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { status: 'approved', applyToProduct: true },
    });
    expect(applyFamily.statusCode, applyFamily.body).toBe(200);
    const prodAfterFamily = await db.one<{ product_family: string; name: string; name_resolution_status: string }>(
      'select product_family, name, name_resolution_status from products where id = $1',
      [prodId],
    );
    expect(prodAfterFamily).toEqual({ product_family: 'DPX3 250', name: 'Fixture Breaker', name_resolution_status: 'placeholder_sku' });

    // 6. Approve & apply on invalid un-normalized numeric raw_value rejects with 400
    const badRawApply = await app.inject({
      method: 'PATCH',
      url: `/api/products/${prodId}/sources/${srcBadNumId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { status: 'approved', applyToProduct: true },
    });
    expect(badRawApply.statusCode).toBe(400);

    // 7. Now bulk approve succeeds cleanly
    const bulkOk = await app.inject({
      method: 'POST',
      url: '/api/products/bulk',
      headers: { authorization: `Bearer ${token}` },
      payload: { productIds: [prodId], action: 'approve' },
    });
    expect(bulkOk.statusCode, bulkOk.body).toBe(200);
    expect((await db.one<{ status: string }>('select status from products where id = $1', [prodId]))?.status).toBe('approved');
  });
});
