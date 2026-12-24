// Isolated local PGlite setup — never connects to a remote database.
process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { getDb, migrate } from '../db/index.js';
import { extractFromBuffer } from '../services/extract/index.js';
import type { ExtractedProduct, PersistedRowOutcomeRecord } from '../services/extract/types.js';
import { persistExtraction, persistExtractionBatch, persistRowOutcomes } from '../services/ingestion.js';
import { claimNextJob, runIngestionJob } from '../services/jobRunner.js';
import {
  buildConditionSignature,
  buildSourceClaimSignature,
  consolidateExtractedProducts,
} from '../services/persistence-consolidation.js';

function makeProduct(overrides: Partial<ExtractedProduct> = {}): ExtractedProduct {
  return {
    sku: 'SKU-TEST-1',
    name: 'Test Breaker',
    description: null,
    brand: 'Schneider',
    category: 'MCCB',
    attributes: [],
    sources: [],
    confidence: 0.95,
    locator: { page: 1, row: 1 },
    warnings: [],
    ...overrides,
  };
}

function makeOutcome(rowId: string, page = 1, rowIndex = 1): PersistedRowOutcomeRecord {
  return {
    extractorVersion: 'pdf-entity-v2.15.1',
    rowContentHash: `hash-${rowId}`,
    tableId: `P${page}-T0`,
    sectionId: `P${page}-T0-S0`,
    rowId,
    rowIndex,
    page,
    route: 'MODULE_B_MATRIX',
    disposition: 'ACCEPTED_MATRIX_VARIANT',
    attribution: 'MODULE_B',
    reasonCode: 'MATRIX_VARIANT_OK',
    explicitSkus: [],
    rawCells: [],
    provenance: { page, rowId },
    anchorRowId: rowId,
  };
}

describe('Phase 2.17-R2-C.1 — Persistence Integrity', () => {
  let orgId: string;
  let projectId: string;
  let userId: string;

  beforeAll(async () => {
    const db = await getDb();
    await migrate(db);
    orgId = randomUUID();
    projectId = randomUUID();
    userId = randomUUID();
    await db.query('insert into organizations (id, name, slug) values ($1, $2, $3)', [
      orgId,
      'Test Org R2C1',
      `test-org-r2c1-${orgId.slice(0, 8)}`,
    ]);
    await db.query(
      'insert into users (id, email, full_name, password_hash) values ($1, $2, $3, $4)',
      [userId, `r2c1-${userId.slice(0, 8)}@example.com`, 'R2C1 Tester', 'hash'],
    );
    await db.query('insert into catalogue_projects (id, organization_id, name, created_by) values ($1, $2, $3, $4)', [
      projectId,
      orgId,
      'R2C1 Project',
      userId,
    ]);
  });

  async function seedFileAndJob(fileName = 'test.pdf'): Promise<{ fileId: string; jobId: string }> {
    const db = await getDb();
    const fileId = randomUUID();
    const jobId = randomUUID();
    await db.query(
      `insert into uploaded_files (id, organization_id, project_id, file_name, storage_key, format, mime_type, size_bytes, checksum, status, uploaded_by)
       values ($1, $2, $3, $4, $5, 'pdf', 'application/pdf', 1024, $6, 'queued', $7)`,
      [fileId, orgId, projectId, fileName, `test/${fileId}.pdf`, `sha-${fileId}`, userId],
    );
    await db.query(
      `insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress)
       values ($1, $2, $3, $4, 'queued', 'queued', 0)`,
      [jobId, orgId, projectId, fileId],
    );
    return { fileId, jobId };
  }

  it('1 & 13: preserves same attribute key under different conditions without conflict or wrong source_id', async () => {
    const db = await getDb();
    const { fileId, jobId } = await seedFileAndJob('cond.pdf');

    const cond240 = { voltage: '220/240 V', poles: '1P' };
    const cond415 = { voltage: '415 V', poles: '3P' };
    const product = makeProduct({
      sku: 'EZC-COND-1',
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
          conditions: cond240,
        },
        {
          key: 'breaking_capacity',
          label: 'Breaking capacity',
          group: 'electrical',
          unit: 'kA',
          dataType: 'number',
          value: '10',
          rawValue: '10 kA',
          confidence: 0.95,
          locator: { page: 1, row: 1, cell: 'C2' },
          conditions: cond415,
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
          conditions: cond240,
        },
        {
          key: 'breaking_capacity',
          label: 'Breaking capacity',
          group: 'electrical',
          unit: 'kA',
          dataType: 'number',
          value: '10',
          rawValue: '10 kA',
          confidence: 0.95,
          locator: { page: 1, row: 1, cell: 'C2' },
          conditions: cond415,
        },
      ],
    });

    const res = await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId,
      userId,
      jobId,
      product,
      bounds: { pages: 5, sheets: new Map() },
    });

    expect(res.conflicts).toBe(0);
    expect(res.sources).toBe(2);

    const attrs = await db.query<{ value: string; condition_signature: string; source_id: string }>(
      'select value, condition_signature, source_id from product_attributes where product_id = $1 and key = $2 order by value',
      [res.productId, 'breaking_capacity'],
    );
    expect(attrs).toHaveLength(2);
    expect(attrs.map((a) => [a.value, a.condition_signature])).toEqual([
      ['10', buildConditionSignature(cond415)],
      ['25', buildConditionSignature(cond240)],
    ]);

    const srcs = await db.query<{ id: string; normalized_value: string }>(
      'select id, normalized_value from product_sources where product_id = $1 and field = $2',
      [res.productId, 'breaking_capacity'],
    );
    const srcById = new Map(srcs.map((s) => [s.id, s.normalized_value]));
    expect(srcById.get(attrs[0]!.source_id)).toBe('10');
    expect(srcById.get(attrs[1]!.source_id)).toBe('25');
  });

  it('2, 3, 4 & 5: consolidates repeated SKU across pages with different names, attributes, and source cells without losing claims', async () => {
    const db = await getDb();
    const { fileId, jobId } = await seedFileAndJob('repeated.pdf');

    const occ1 = makeProduct({
      sku: 'SNT4860CPK',
      name: 'Product SNT4860CPK',
      anchorRowId: 'P28-T0-R6',
      locator: { page: 28, row: 6 },
      sources: [
        {
          key: 'sku',
          label: 'SKU',
          group: 'identification',
          unit: null,
          dataType: 'string',
          value: 'SNT4860CPK',
          rawValue: 'SNT4860CPK',
          confidence: 0.95,
          locator: { page: 28, row: 6, cell: 'C2' },
        },
      ],
    });
    const occ2 = makeProduct({
      sku: 'SNT4860CPK',
      name: 'Shunt Trip 48 Vdc',
      anchorRowId: 'P480-T0-R21',
      locator: { page: 480, row: 21 },
      attributes: [
        {
          key: 'voltage',
          label: 'Rated voltage',
          group: 'electrical',
          unit: 'V',
          dataType: 'number',
          value: '48',
          rawValue: '48 Vdc',
          confidence: 0.95,
          locator: { page: 480, row: 21, cell: 'C0' },
        },
      ],
      sources: [
        {
          key: 'sku',
          label: 'SKU',
          group: 'identification',
          unit: null,
          dataType: 'string',
          value: 'SNT4860CPK',
          rawValue: 'SNT4860CPK',
          confidence: 0.95,
          locator: { page: 480, row: 21, cell: 'C2' },
        },
        {
          key: 'voltage',
          label: 'Rated voltage',
          group: 'electrical',
          unit: 'V',
          dataType: 'number',
          value: '48',
          rawValue: '48 Vdc',
          confidence: 0.95,
          locator: { page: 480, row: 21, cell: 'C0' },
        },
      ],
    });
    const occ3 = makeProduct({
      sku: 'SNT4860CPK',
      name: 'Shunt Trip Left Pole',
      anchorRowId: 'P516-T0-R15',
      locator: { page: 516, row: 15 },
      attributes: [
        {
          key: 'mounting',
          label: 'Mounting',
          group: 'mechanical',
          unit: null,
          dataType: 'string',
          value: 'Left pole',
          rawValue: 'Left pole',
          confidence: 0.95,
          locator: { page: 516, row: 15, cell: 'C1' },
        },
      ],
      sources: [
        {
          key: 'mounting',
          label: 'Mounting',
          group: 'mechanical',
          unit: null,
          dataType: 'string',
          value: 'Left pole',
          rawValue: 'Left pole',
          confidence: 0.95,
          locator: { page: 516, row: 15, cell: 'C1' },
        },
      ],
    });

    const consolidated = consolidateExtractedProducts([occ1, occ2, occ3], fileId);
    expect(consolidated).toHaveLength(1);
    expect(consolidated[0]!.anchorRowIds).toEqual(['P28-T0-R6', 'P480-T0-R21', 'P516-T0-R15']);
    expect(consolidated[0]!.product.name).toBe('Shunt Trip 48 Vdc');
    expect(consolidated[0]!.product.sources).toHaveLength(4);
    expect(consolidated[0]!.product.attributes).toHaveLength(2);

    const [persisted] = await persistExtractionBatch([
      {
        organizationId: orgId,
        projectId,
        fileId,
        userId,
        jobId,
        product: consolidated[0]!.product,
        bounds: { pages: 550, sheets: new Map() },
      },
    ]);

    expect(persisted!.sources).toBe(4);
    const dbSources = await db.query<{ id: string }>(
      'select id from product_sources where product_id = $1 and file_id = $2',
      [persisted!.productId, fileId],
    );
    expect(dbSources).toHaveLength(4);
  });

  it('6, 7, 8, 9 & 12: same-job retry after partial persistence, before row outcomes, halfway through outcomes, and concurrent claims produce 0 duplicates', async () => {
    const db = await getDb();
    const { fileId, jobId } = await seedFileAndJob('retry.pdf');

    const skuItem = consolidateExtractedProducts(
      [
        makeProduct({
          sku: 'RETRY-SKU-1',
          anchorRowId: 'P1-T0-R1',
          sources: [
            {
              key: 'sku',
              label: 'SKU',
              group: 'identification',
              unit: null,
              dataType: 'string',
              value: 'RETRY-SKU-1',
              rawValue: 'RETRY-SKU-1',
              confidence: 0.95,
              locator: { page: 1, row: 1, cell: 'C0' },
            },
          ],
        }),
        makeProduct({
          sku: '',
          name: 'Provisional Row 2',
          anchorRowId: 'P1-T0-R2',
          sources: [
            {
              key: 'name',
              label: 'Product name',
              group: 'identification',
              unit: null,
              dataType: 'string',
              value: 'Provisional Row 2',
              rawValue: 'Provisional Row 2',
              confidence: 0.7,
              locator: { page: 1, row: 2, cell: 'C0' },
            },
          ],
        }),
      ],
      fileId,
    );

    // Simulate crash after batch 1 (first item committed)
    const batch1 = await persistExtractionBatch([
      {
        organizationId: orgId,
        projectId,
        fileId,
        userId,
        jobId,
        product: skuItem[0]!.product,
        bounds: { pages: 5, sheets: new Map() },
      },
    ]);
    // Simulate retry running all items again with same jobId
    const retryBatch = await persistExtractionBatch(
      skuItem.map((item) => ({
        organizationId: orgId,
        projectId,
        fileId,
        userId,
        jobId,
        product: item.product,
        bounds: { pages: 5, sheets: new Map() },
      })),
    );
    // Simulate second retry (e.g. crash before row outcomes)
    const retryBatch2 = await persistExtractionBatch(
      skuItem.map((item) => ({
        organizationId: orgId,
        projectId,
        fileId,
        userId,
        jobId,
        product: item.product,
        bounds: { pages: 5, sheets: new Map() },
      })),
    );

    expect(retryBatch[0]!.productId).toBe(batch1[0]!.productId);
    expect(retryBatch2[1]!.productId).toBe(retryBatch[1]!.productId);

    const prodRows = await db.query<{ id: string }>(
      `select distinct p.id from products p
        join product_sources s on s.product_id = p.id
       where p.organization_id = $1 and s.file_id = $2`,
      [orgId, fileId],
    );
    expect(prodRows).toHaveLength(2);

    const srcCount = await db.one<{ n: number }>(
      'select count(*)::int as n from product_sources where organization_id = $1 and file_id = $2',
      [orgId, fileId],
    );
    expect(srcCount!.n).toBe(2);

    // Row outcomes retry (partial then full)
    const links = new Map([
      ['P1-T0-R1', [{ productId: retryBatch2[0]!.productId, explicitSku: 'RETRY-SKU-1' }]],
      ['P1-T0-R2', [{ productId: retryBatch2[1]!.productId, explicitSku: null }]],
    ]);
    await persistRowOutcomes({
      organizationId: orgId,
      projectId,
      fileId,
      jobId,
      outcomes: [makeOutcome('P1-T0-R1', 1, 1)],
      productLinksByAnchorRowId: links,
    });
    await persistRowOutcomes({
      organizationId: orgId,
      projectId,
      fileId,
      jobId,
      outcomes: [makeOutcome('P1-T0-R1', 1, 1), makeOutcome('P1-T0-R2', 1, 2)],
      productLinksByAnchorRowId: links,
    });

    const outcomeCount = await db.one<{ n: number }>(
      'select count(*)::int as n from extraction_row_outcomes where organization_id = $1 and file_id = $2',
      [orgId, fileId],
    );
    expect(outcomeCount!.n).toBe(2);

    const linkCount = await db.one<{ n: number }>(
      'select count(*)::int as n from extraction_row_outcome_products where organization_id = $1 and file_id = $2',
      [orgId, fileId],
    );
    expect(linkCount!.n).toBe(2);

    // Concurrent claimNextJob test: only one worker can claim a queued job
    const { jobId: concJobId } = await seedFileAndJob('conc.pdf');
    await db.query("update ingestion_jobs set status = 'completed' where organization_id = $1 and id <> $2", [
      orgId,
      concJobId,
    ]);
    const [claimA, claimB] = await Promise.all([claimNextJob(), claimNextJob()]);
    expect([claimA, claimB].filter(Boolean)).toHaveLength(1);
  });

  it('10: links multi-SKU anchor rows spanning product-batch boundaries', async () => {
    const db = await getDb();
    const { fileId, jobId } = await seedFileAndJob('multi-anchor-batch.pdf');

    const p1 = makeProduct({ sku: 'MULTI-A', anchorRowId: 'P39-T2-R6' });
    const p2 = makeProduct({ sku: 'MULTI-B', anchorRowId: 'P39-T2-R6' });
    const consolidated = consolidateExtractedProducts([p1, p2], fileId);
    expect(consolidated).toHaveLength(2);

    // Persist in separate batches of size 1
    const [r1] = await persistExtractionBatch([
      {
        organizationId: orgId,
        projectId,
        fileId,
        userId,
        jobId,
        product: consolidated[0]!.product,
        bounds: { pages: 40, sheets: new Map() },
      },
    ]);
    const [r2] = await persistExtractionBatch([
      {
        organizationId: orgId,
        projectId,
        fileId,
        userId,
        jobId,
        product: consolidated[1]!.product,
        bounds: { pages: 40, sheets: new Map() },
      },
    ]);

    const links = new Map([
      [
        'P39-T2-R6',
        [
          { productId: r1!.productId, explicitSku: 'MULTI-A' },
          { productId: r2!.productId, explicitSku: 'MULTI-B' },
        ],
      ],
    ]);
    await persistRowOutcomes({
      organizationId: orgId,
      projectId,
      fileId,
      jobId,
      outcomes: [makeOutcome('P39-T2-R6', 39, 6)],
      productLinksByAnchorRowId: links,
    });

    const linked = await db.query<{ explicit_sku: string }>(
      `select p.explicit_sku
         from extraction_row_outcome_products p
         join extraction_row_outcomes o on o.id = p.row_outcome_id
        where o.organization_id = $1 and o.file_id = $2 and o.row_id = 'P39-T2-R6'
        order by p.explicit_sku`,
      [orgId, fileId],
    );
    expect(linked.map((x) => x.explicit_sku)).toEqual(['MULTI-A', 'MULTI-B']);
  });

  it('14: failed batch marks ingestion job failed and never silently completed', async () => {
    const db = await getDb();
    const { fileId, jobId } = await seedFileAndJob('missing-blob.pdf');
    // storage_key does not exist -> runIngestionJob fails cleanly
    await runIngestionJob(jobId, { provider: null, pdfEntityAssemblyMode: 'enabled' });
    const job = await db.one<{ status: string }>('select status from ingestion_jobs where id = $1', [jobId]);
    expect(job?.status).toBe('failed');
    const file = await db.one<{ status: string }>('select status from uploaded_files where id = $1', [fileId]);
    expect(file?.status).toBe('failed');
  });

  it('11: reconciles full Eaton catalogue (4,245 canonical SKUs, 16,046 claims, 560 attrs, 2,998 anchors, 22,518 row outcomes)', async () => {
    const eatonPath = 'C:/Users/dell/AppData/Local/Temp/CatalogOS-GeometryBenchmark-2.4.0/eaton_mccb_catalog.pdf';
    if (!existsSync(eatonPath)) return;
    const buf = readFileSync(eatonPath);
    const res = await extractFromBuffer(buf, 'eaton_mccb_catalog.pdf', false, {
      provider: null,
      pdfEntityAssemblyMode: 'enabled',
    });

    const consolidated = consolidateExtractedProducts(res.products, 'eaton-file');
    const totalSources = consolidated.reduce((n, item) => n + item.product.sources.length, 0);
    const rawAttrs = res.products.reduce((n, p) => n + p.attributes.length, 0);
    const totalAttrs = consolidated.reduce((n, item) => n + item.product.attributes.length, 0);
    const allAnchorIds = new Set(consolidated.flatMap((item) => item.anchorRowIds));

    expect(res.products).toHaveLength(5871);
    expect(consolidated).toHaveLength(4245);
    expect(totalSources).toBe(16046);
    expect(rawAttrs).toBe(560);
    expect(totalAttrs).toBe(480);
    expect(allAnchorIds.size).toBe(2998);
    expect(res.rowOutcomes).toHaveLength(22518);
  }, 60_000);

  it('AUD-01: preserves distinct source_ids and exact CONFLICT_SPEC source_id for same-condition conflicting values and distinct locations', async () => {
    const db = await getDb();
    const { fileId, jobId } = await seedFileAndJob('aud01-conflict.pdf');

    // Case 1 & 5: Same key, same condition, different values (250 A on Cell A vs 400 A on Cell B)
    const conflictProduct = makeProduct({
      sku: 'AUD01-CONFLICT',
      attributes: [
        {
          key: 'current',
          label: 'Rated current',
          group: 'electrical',
          unit: 'A',
          dataType: 'number',
          value: '250',
          rawValue: '250 A',
          confidence: 0.95,
          locator: { page: 10, row: 5, cell: 'CellA' },
        },
        {
          key: 'current',
          label: 'Rated current',
          group: 'electrical',
          unit: 'A',
          dataType: 'number',
          value: '400',
          rawValue: '400 A',
          confidence: 0.95,
          locator: { page: 20, row: 8, cell: 'CellB' },
        },
      ],
      sources: [
        {
          key: 'current',
          label: 'Rated current',
          group: 'electrical',
          unit: 'A',
          dataType: 'number',
          value: '250',
          rawValue: '250 A',
          confidence: 0.95,
          locator: { page: 10, row: 5, cell: 'CellA' },
        },
        {
          key: 'current',
          label: 'Rated current',
          group: 'electrical',
          unit: 'A',
          dataType: 'number',
          value: '400',
          rawValue: '400 A',
          confidence: 0.95,
          locator: { page: 20, row: 8, cell: 'CellB' },
        },
      ],
    });

    const res = await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId,
      userId,
      jobId,
      product: conflictProduct,
      bounds: { pages: 30, sheets: new Map() },
    });

    const srcs = await db.query<{ id: string; normalized_value: string; evidence_status: string }>(
      'select id, normalized_value, evidence_status from product_sources where product_id = $1 and field = $2 order by normalized_value',
      [res.productId, 'current'],
    );
    expect(srcs).toHaveLength(2);
    expect(srcs[0]!.id).not.toBe(srcs[1]!.id);
    const src400 = srcs.find((s) => s.normalized_value === '400')!;

    const conflictIssues = await db.query<{ source_id: string | null; message: string }>(
      `select source_id, message from validation_issues
        where product_id = $1 and rule_code = 'CONFLICT_SPEC' and field = 'current'`,
      [res.productId],
    );
    expect(conflictIssues.some((i) => i.source_id === src400.id)).toBe(true);

    // Case 2 & 4: Same key, same condition, same value (250 A), different locations + retry
    const { fileId: f2, jobId: j2 } = await seedFileAndJob('aud01-sameval.pdf');
    const sameValProduct = makeProduct({
      sku: 'AUD01-SAMEVAL',
      attributes: [
        {
          key: 'current',
          label: 'Rated current',
          group: 'electrical',
          unit: 'A',
          dataType: 'number',
          value: '250',
          rawValue: '250 A',
          confidence: 0.95,
          locator: { page: 10, row: 5, cell: 'CellA' },
        },
      ],
      sources: [
        {
          key: 'current',
          label: 'Rated current',
          group: 'electrical',
          unit: 'A',
          dataType: 'number',
          value: '250',
          rawValue: '250 A',
          confidence: 0.95,
          locator: { page: 10, row: 5, cell: 'CellA' },
        },
        {
          key: 'current',
          label: 'Rated current',
          group: 'electrical',
          unit: 'A',
          dataType: 'number',
          value: '250',
          rawValue: '250 A',
          confidence: 0.95,
          locator: { page: 20, row: 8, cell: 'CellB' },
        },
      ],
    });

    await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId: f2,
      userId,
      jobId: j2,
      product: sameValProduct,
      bounds: { pages: 30, sheets: new Map() },
    });
    const retryRes = await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId: f2,
      userId,
      jobId: j2,
      product: sameValProduct,
      bounds: { pages: 30, sheets: new Map() },
    });

    const sameValSrcs = await db.query<{ id: string; locator: { page?: number } }>(
      'select id, locator from product_sources where product_id = $1 and field = $2 order by id',
      [retryRes.productId, 'current'],
    );
    expect(sameValSrcs).toHaveLength(2);
    expect(sameValSrcs[0]!.id).not.toBe(sameValSrcs[1]!.id);
  });

  it('AUD-03: canonicalizes equivalent units, dashes, whitespace, and key order while preserving distinct conditions and original JSON', async () => {
    const db = await getDb();
    // Positive equivalences
    expect(buildConditionSignature({ voltage: '240v', current: '400A' })).toBe(
      buildConditionSignature({ current: '400 a', voltage: '240\u00a0V' }),
    );
    expect(buildConditionSignature({ voltage: '110–130 V', frequency: '50/60hz' })).toBe(
      buildConditionSignature({ frequency: '50/60 Hz', voltage: '110-130 V' }),
    );
    expect(buildConditionSignature({ poles: '1P', voltage: null, temperature: '' })).toBe(
      buildConditionSignature({ poles: '1P' }),
    );

    // Negative distinctions
    expect(buildConditionSignature({ voltage: '240 V' })).not.toBe(buildConditionSignature({ voltage: '480 V' }));
    expect(buildConditionSignature({ voltage: '240 V' })).not.toBe(buildConditionSignature({ voltage: '240 kV' }));
    expect(buildConditionSignature({ configuration: 'Frame H' })).not.toBe(
      buildConditionSignature({ configuration: 'frame h' }),
    );
    expect(buildConditionSignature({ poles: '1P' })).not.toBe(buildConditionSignature({ poles: '3P' }));

    // Original condition JSON preserved in DB
    const { fileId, jobId } = await seedFileAndJob('aud03-json.pdf');
    const rawCond = { voltage: '110–130v', frequency: '50/60hz' };
    const p = makeProduct({
      sku: 'AUD03-JSON',
      attributes: [
        {
          key: 'voltage',
          label: 'Rated voltage',
          group: 'electrical',
          unit: 'V',
          dataType: 'number',
          value: '110',
          rawValue: '110–130 V',
          confidence: 0.95,
          locator: { page: 1, row: 1, cell: 'C0' },
          conditions: rawCond,
        },
      ],
    });
    const res = await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId,
      userId,
      jobId,
      product: p,
      bounds: { pages: 5, sheets: new Map() },
    });
    const row = await db.one<{ conditions: Record<string, string>; condition_signature: string }>(
      'select conditions, condition_signature from product_attributes where product_id = $1 and key = $2',
      [res.productId, 'voltage'],
    );
    expect(row?.conditions).toEqual(rawCond);
    expect(row?.condition_signature).toBe('frequency=50/60 Hz|voltage=110-130 V');
  });
});
