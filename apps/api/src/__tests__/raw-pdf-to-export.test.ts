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
  const boundary = `----catalogos-raw-pdf-${Math.random().toString(16).slice(2)}`;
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

describe('Phase 3.25 — Raw PDF-to-Export End-to-End Workflow Verification', () => {
  let app: FastifyInstance;
  let db: Awaited<ReturnType<typeof getDb>>;

  let tokenA: string;
  let userA: string;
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
        organizationName: 'Raw PDF Org A',
        email: `raw-pdf-a-${randomUUID().slice(0, 8)}@example.com`,
        password: 'Password123!',
        fullName: 'Raw PDF Owner A',
      },
    });
    expect(regA.statusCode, regA.body).toBe(201);
    const bodyA = regA.json() as { token: string; user: { id: string } };
    tokenA = bodyA.token;
    userA = bodyA.user.id;

    const projARes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { name: 'Legrand DPX3 250TM Raw PDF' },
    });
    expect(projARes.statusCode, projARes.body).toBe(201);
    projectA = (projARes.json() as { id: string }).id;

    const regB = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        organizationName: 'Raw PDF Org B',
        email: `raw-pdf-b-${randomUUID().slice(0, 8)}@example.com`,
        password: 'Password123!',
        fullName: 'Raw PDF Owner B',
      },
    });
    expect(regB.statusCode, regB.body).toBe(201);
    tokenB = (regB.json() as { token: string }).token;
  });

  afterAll(async () => {
    stopWorker();
    await app.close();
  });

  it('uploads raw PDF bytes, runs real worker & extraction pipeline, retrieves persisted products with provenance, enforces tenant isolation, and exports JSON & XLSX', async () => {
    expect(existsSync(SOURCE_PDF_PATH)).toBe(true);
    const pdfBytes = readFileSync(SOURCE_PDF_PATH);
    const sha256 = createHash('sha256').update(pdfBytes).digest('hex');
    expect(sha256).toBe(EXPECTED_PDF_SHA256);

    // 1. Upload real PDF bytes via multipart POST /api/projects/:id/files
    const { payload, contentType } = buildPdfMultipart('F01364EN06_DPX3_250TM.pdf', pdfBytes);
    const uploadRes = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectA}/files`,
      headers: {
        authorization: `Bearer ${tokenA}`,
        'content-type': contentType,
      },
      payload,
    });
    expect(uploadRes.statusCode, uploadRes.body).toBe(201);
    const uploadJson = uploadRes.json() as {
      files: Array<{ id: string; fileName: string; sizeBytes: number; checksum: string; status: string }>;
      rejected: unknown[];
    };
    expect(uploadJson.rejected).toHaveLength(0);
    expect(uploadJson.files).toHaveLength(1);
    const uploadedFile = uploadJson.files[0]!;
    expect(uploadedFile.checksum).toBe(EXPECTED_PDF_SHA256);
    expect(uploadedFile.sizeBytes).toBe(pdfBytes.length);
    expect(uploadedFile.status).toBe('queued');

    // Verify queued ingestion job exists
    const initialJobsRes = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA}/jobs`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(initialJobsRes.statusCode).toBe(200);
    const initialJobs = initialJobsRes.json() as Array<{ id: string; fileId: string; status: string }>;
    expect(initialJobs).toHaveLength(1);
    expect(initialJobs[0]!.fileId).toBe(uploadedFile.id);
    expect(initialJobs[0]!.status).toBe('queued');
    const jobId = initialJobs[0]!.id;

    // 2. Start the real background worker and poll until terminal status (bounded timeout)
    const startedAt = Date.now();
    startWorker(app, 100);
    let finalJob: { id: string; status: string; stage: string; error: string | null; stats: Record<string, unknown> } | null = null;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const pollRes = await app.inject({
        method: 'GET',
        url: `/api/jobs/${jobId}`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      expect(pollRes.statusCode).toBe(200);
      const job = pollRes.json() as { id: string; status: string; stage: string; error: string | null; stats: Record<string, unknown> };
      if (job.status !== 'queued' && job.status !== 'processing') {
        finalJob = job;
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    stopWorker();
    const elapsedMs = Date.now() - startedAt;

    expect(finalJob).not.toBeNull();
    expect(finalJob!.status).toBe('completed');
    expect(finalJob!.error).toBeNull();
    expect(Number(finalJob!.stats.productsCreated ?? 0)).toBeGreaterThan(0);

    // 3. Retrieve persisted products via API
    const listRes = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA}/products?pageSize=100`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json() as {
      total: number;
      items: Array<{
        id: string;
        sku: string;
        name: string;
        productFamily: string | null;
        nameResolutionStatus: string;
        attributeCount: number;
      }>;
    };
    expect(listBody.total).toBeGreaterThan(0);
    expect(listBody.items.length).toBeGreaterThan(0);

    // Pick a deterministic product that has extracted attributes and family context
    const sampleSummary =
      listBody.items.find((p) => p.productFamily && p.attributeCount > 0) ?? listBody.items[0]!;

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/products/${sampleSummary.id}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(detailRes.statusCode).toBe(200);
    const detail = detailRes.json() as {
      id: string;
      sku: string;
      name: string;
      productFamily: string | null;
      nameResolutionStatus: string;
      attributes: Array<{ id: string; key: string; value: string; evidenceStatus: string; status: string }>;
      sources: Array<{ id: string; field: string; rawValue: string; fileName: string | null; locator: Record<string, unknown> | null }>;
    };
    expect(detail.sku.length).toBeGreaterThan(0);
    expect(detail.sources.length).toBeGreaterThan(0);
    expect(detail.sources.every((s) => s.fileName === 'F01364EN06_DPX3_250TM.pdf')).toBe(true);

    // 4. Tenant isolation: Org B cannot access Org A's project products, jobs, or product detail
    const tenantBList = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA}/products`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(tenantBList.statusCode).toBe(200);
    expect((tenantBList.json() as { total: number }).total).toBe(0);

    const tenantBDetail = await app.inject({
      method: 'GET',
      url: `/api/products/${sampleSummary.id}`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(tenantBDetail.statusCode).toBe(404);

    // 5. Export gate blocks unapproved product with 422
    const blockedExport = await app.inject({
      method: 'POST',
      url: '/api/exports',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { projectId: projectA, format: 'json', productIds: [sampleSummary.id] },
    });
    expect(blockedExport.statusCode).toBe(422);

    // 6. Review/approve the product so it passes publishing gates cleanly
    await db.query(
      `update validation_issues set status = 'resolved', resolved_by = $1, resolved_at = now()
        where product_id = $2 and status = 'open' and severity = 'critical'`,
      [userA, sampleSummary.id],
    );
    await db.query(
      `update product_sources set evidence_status = 'verified'
        where product_id = $1 and evidence_status in ('unverified', 'conflict')`,
      [sampleSummary.id],
    );
    await db.query(
      `update product_attributes set evidence_status = 'verified', status = 'approved'
        where product_id = $1 and status <> 'rejected'`,
      [sampleSummary.id],
    );
    const approveRes = await app.inject({
      method: 'PATCH',
      url: `/api/products/${sampleSummary.id}`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { status: 'approved' },
    });
    expect(approveRes.statusCode, approveRes.body).toBe(200);

    // 7. Export JSON & XLSX through real export endpoints and download via signed URL
    const jsonExportRes = await app.inject({
      method: 'POST',
      url: '/api/exports',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { projectId: projectA, format: 'json', productIds: [sampleSummary.id] },
    });
    expect(jsonExportRes.statusCode, jsonExportRes.body).toBe(201);
    const jsonJob = jsonExportRes.json() as { id: string; status: string };
    expect(jsonJob.status).toBe('succeeded');

    const jsonDlMeta = await app.inject({
      method: 'GET',
      url: `/api/exports/${jsonJob.id}/download`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(jsonDlMeta.statusCode).toBe(200);
    const jsonSignedUrl = (jsonDlMeta.json() as { url: string }).url;
    const jsonRaw = await app.inject({ method: 'GET', url: jsonSignedUrl });
    expect(jsonRaw.statusCode).toBe(200);
    const exportedJson = JSON.parse(jsonRaw.body) as Array<Record<string, unknown>>;
    expect(exportedJson).toHaveLength(1);
    expect(exportedJson[0]!.SKU).toBe(detail.sku);
    expect(exportedJson[0]!['Product name']).toBe(detail.name);
    expect(exportedJson[0]!['Product family']).toBe(detail.productFamily ?? '');
    expect(exportedJson[0]!['Name resolution status']).toBe(detail.nameResolutionStatus);
    expect((exportedJson[0]!._meta as Record<string, unknown>).productFamily).toBe(detail.productFamily ?? null);
    expect((exportedJson[0]!._meta as Record<string, unknown>).nameResolutionStatus).toBe(detail.nameResolutionStatus);

    const xlsxExportRes = await app.inject({
      method: 'POST',
      url: '/api/exports',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { projectId: projectA, format: 'xlsx', productIds: [sampleSummary.id] },
    });
    expect(xlsxExportRes.statusCode, xlsxExportRes.body).toBe(201);
    const xlsxJob = xlsxExportRes.json() as { id: string; status: string };
    expect(xlsxJob.status).toBe('succeeded');

    const xlsxDlMeta = await app.inject({
      method: 'GET',
      url: `/api/exports/${xlsxJob.id}/download`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    const xlsxRaw = await app.inject({
      method: 'GET',
      url: (xlsxDlMeta.json() as { url: string }).url,
    });
    expect(xlsxRaw.statusCode).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxRaw.rawPayload as unknown as ArrayBuffer);
    const catSheet = wb.getWorksheet('Catalogue')!;
    const headers = (catSheet.getRow(1).values as unknown[]).slice(1).map((v) => String(v ?? ''));
    expect(headers).toContain('Product family');
    expect(headers).toContain('Name resolution status');
    const dataRow = catSheet.getRow(2);
    expect(String(dataRow.getCell(headers.indexOf('SKU') + 1).value ?? '')).toBe(detail.sku);
    expect(String(dataRow.getCell(headers.indexOf('Product family') + 1).value ?? '')).toBe(detail.productFamily ?? '');
    expect(String(dataRow.getCell(headers.indexOf('Name resolution status') + 1).value ?? '')).toBe(detail.nameResolutionStatus);

    // Log factual execution summary for Phase 3.25 report
    console.info(
      JSON.stringify({
        phase: '3.25',
        pdf: 'F01364EN06_DPX3_250TM.pdf',
        bytes: pdfBytes.length,
        sha256,
        jobStatus: finalJob!.status,
        elapsedMs,
        stats: finalJob!.stats,
        persistedProducts: listBody.total,
        sampleSku: detail.sku,
        sampleFamily: detail.productFamily,
        sampleResolutionStatus: detail.nameResolutionStatus,
        sampleAttributeCount: detail.attributes.length,
        sampleSourceCount: detail.sources.length,
      }),
    );
  }, 120_000);
});
