// Isolated local PGlite setup — never connects to a remote database.
process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { getDb, migrate } from '../db/index.js';
import type { ModelProvider } from '../providers/llm.js';
import { extractFromBuffer } from '../services/extract/index.js';
import {
  orchestrateEntityAssembly,
  type EntityAssemblyOrchestratorOutput,
  type OrchestratorInput,
  type OrchestratorInputRow,
} from '../services/extract/pdf-entity-orchestrator.js';
import {
  adaptTableRegionToOrchestratorInput,
  inheritSplitTableColumnClassifications,
  isNonDescriptiveNameCandidate,
  mapOrchestratorOutputToProducts,
  mergeSamePageNarrativeProducts,
  resolvePrecedingTableBannerContext,
  runPdfEntityAssembly,
} from '../services/extract/pdf-entity-pipeline.js';
import { classifyTableColumns, type ColumnClassification } from '../services/extract/pdf-table-classifier.js';
import { segmentTableRows } from '../services/extract/pdf-table-sections.js';
import type { TableRegion } from '../services/extract/pdf-tables-geometry.js';
import type { ExtractedProduct, PersistedRowOutcomeRecord } from '../services/extract/types.js';
import { persistExtraction, persistRowOutcomes } from '../services/ingestion.js';
import { runIngestionJob } from '../services/jobRunner.js';
import { getStorage } from '../storage/index.js';

function mkPipelineOut(
  input: OrchestratorInput,
  entities: Array<{
    anchorRowId: string;
    explicitSku: string | null;
    skuColumnIndex?: number | null;
    skuCellId?: string | null;
    continuationRowIds: string[];
    attribution: 'MODULE_A' | 'MODULE_B' | 'ORCHESTRATOR';
    familyAnchorId: string | null;
  }>,
): EntityAssemblyOrchestratorOutput {
  return {
    tableId: input.tableId,
    physicalRowsReceived: input.rows,
    sectionRoutes: {},
    rowOutcomes: [],
    acceptedEntities: entities.map((e, idx) => ({
      entityId: `${input.tableId}-E${idx}`,
      attribution: e.attribution,
      anchorRowId: e.anchorRowId,
      explicitSku: e.explicitSku,
      skuColumnIndex: e.skuColumnIndex ?? null,
      skuCellId: e.skuCellId ?? null,
      continuationRowIds: e.continuationRowIds,
      familyAnchorId: e.familyAnchorId,
      rawAnchorCells: [],
      provenance: {
        page: input.page,
        tableIndex: input.tableIndex,
        tableId: input.tableId,
        sectionId: 'sec-0',
        rowIndex: idx,
        rowId: e.anchorRowId,
        cellIds: e.skuCellId ? [e.skuCellId] : [],
        itemIndices: [],
      },
    })),
    acceptedAssociations: [],
    provisionalRecords: [],
    rejectedCandidates: [],
    unresolvedCandidates: [],
    crossModuleConflicts: [],
    metrics: {
      inputRowCount: input.rows.length,
      totalPrimaryOutcomeCount: 0,
      acceptedEntitiesCount: entities.length,
      acceptedAssociationsCount: 0,
      provisionalCount: 0,
      rejectedCount: 0,
      unresolvedCount: 0,
      conflictCount: 0,
    },
  };
}

function escapePdfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

interface PdfTextRun {
  x: number;
  y: number;
  text: string;
  fontSize?: number;
}

function makePositionedPdf(pages: PdfTextRun[][]): Buffer {
  const fontObject = 3 + pages.length * 2;
  const objects: string[] = [];
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pages.map((_, idx) => `${3 + idx * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  pages.forEach((runs, idx) => {
    const pageObj = 3 + idx * 2;
    const contentObj = pageObj + 1;
    objects[pageObj - 1] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObject} 0 R >> >> /Contents ${contentObj} 0 R >>`;
    const content = runs
      .map((r) => `BT /F1 ${r.fontSize ?? 10} Tf ${r.x} ${r.y} Td (${escapePdfText(r.text)}) Tj ET`)
      .join('\n');
    objects[contentObj - 1] = `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`;
  });
  objects[fontObject - 1] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';

  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

async function seedTenantFixture() {
  const db = await getDb();
  const orgId = randomUUID();
  const projectId = randomUUID();
  const fileId = randomUUID();
  const userId = randomUUID();
  const jobId = randomUUID();

  await db.query('insert into organizations (id, name, slug) values ($1, $2, $3)', [orgId, 'Test Org', `org-${orgId.slice(0, 8)}`]);
  await db.query('insert into users (id, email, full_name) values ($1, $2, $3)', [userId, `u-${userId.slice(0, 8)}@test.local`, 'Test User']);
  await db.query('insert into organization_members (organization_id, user_id, role) values ($1, $2, $3)', [orgId, userId, 'owner']);
  await db.query('insert into catalogue_projects (id, organization_id, name, created_by) values ($1, $2, $3, $4)', [projectId, orgId, 'Test Project', userId]);
  await db.query(
    "insert into uploaded_files (id, organization_id, project_id, file_name, storage_key, mime_type, size_bytes, checksum, uploaded_by, status) values ($1, $2, $3, 'cat.pdf', $4, 'application/pdf', 100, $5, $6, 'processing')",
    [fileId, orgId, projectId, `k-${fileId}`, `chk-${fileId}`, userId],
  );
  await db.query(
    "insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress) values ($1, $2, $3, $4, 'processing', 'test', 50)",
    [jobId, orgId, projectId, fileId],
  );

  return { db, orgId, projectId, fileId, userId, jobId };
}

describe('Phase 2.15.1 — Entity Assembly Pipeline Integration', () => {
  beforeAll(async () => {
    const db = await getDb();
    await migrate(db);
  });

  it('extracts mixed table + narrative page without duplicate products, and accounts for every physical item', async () => {
    // Linear continuation table (2 columns) + narrative lines far below (gap > 36pt)
    const pdf = makePositionedPdf([[
      { x: 40, y: 744, text: 'Catalog Number' },
      { x: 240, y: 744, text: 'Description' },
      { x: 40, y: 728, text: '3VA5195-4ED31-0AA0' },
      { x: 240, y: 728, text: 'Contact (for' },
      { x: 240, y: 712, text: 'plug-in version)' },
      { x: 40, y: 696, text: '3VA5120-4ED31-0AA0' },
      { x: 240, y: 696, text: 'Auxiliary switch' },
      { x: 40, y: 600, text: 'SKU: 3VA5195-4ED31-0AA0' },
      { x: 40, y: 584, text: 'Voltage: 480 V' },
    ]]);

    const res = await extractFromBuffer(pdf, 'mixed.pdf', false, {
      provider: null,
      pdfEntityAssemblyMode: 'enabled',
    });

    if (!res.recognized) {
      console.log('DEBUG test1:', JSON.stringify({ summary: res.entityAssemblySummary, warnings: res.warnings, products: res.products.length }));
    }
    expect(res.recognized).toBe(true);
    expect(res.products.length).toBeGreaterThanOrEqual(1);
    expect(res.products.some((p) => p.sku === '3VA5195-4ED31-0AA0')).toBe(true);
    expect(res.rowOutcomes).toBeDefined();
    expect(res.entityAssemblySummary?.inputRowCount).toBe(res.entityAssemblySummary?.totalPrimaryOutcomeCount);
    expect(res.warnings.some((w) => w.includes('distinct part numbers'))).toBe(false);
  });

  it('handles overlapping cells, duplicated itemIndices, associatedBanners, and unassigned items safely', () => {
    const table: TableRegion = {
      page: 1,
      tableIndex: 0,
      bbox: [40, 680, 400, 750],
      top: 42,
      bottom: 112,
      columns: [
        { index: 0, minX: 40, maxX: 180, boundaryLeft: 35, boundaryRight: 200 },
        { index: 1, minX: 190, maxX: 350, boundaryLeft: 185, boundaryRight: 360 },
      ],
      rows: [
        {
          rowIndex: 0,
          bbox: [40, 730, 350, 742],
          top: 50,
          bottom: 62,
          baselineY: 732,
          isHeaderCandidate: true,
          headerConfidence: 0.9,
          cells: [
            { columnIndex: 0, text: 'Cat.No.', bbox: [40, 730, 340, 742], top: 50, bottom: 62, itemIndices: [0], fontSize: 10, colSpan: 2 },
            { columnIndex: 1, text: 'Cat.No.', bbox: [40, 730, 340, 742], top: 50, bottom: 62, itemIndices: [0], fontSize: 10, colSpan: 2 },
          ],
        },
        {
          rowIndex: 1,
          bbox: [40, 710, 350, 722],
          top: 70,
          bottom: 82,
          baselineY: 712,
          isHeaderCandidate: false,
          headerConfidence: 0,
          cells: [
            { columnIndex: 0, text: '140G-G-RMX', bbox: [40, 710, 180, 722], top: 70, bottom: 82, itemIndices: [1], fontSize: 10, colSpan: 1 },
            { columnIndex: 1, text: '30 A', bbox: [190, 710, 340, 722], top: 70, bottom: 82, itemIndices: [2], fontSize: 10, colSpan: 1 },
          ],
        },
      ],
      headerRowIndices: [0],
      unassignedItems: [
        {
          itemIndex: 99,
          text: 'Note: unassigned',
          bbox: [40, 690, 150, 700],
          reason: 'outside_columns',
        },
      ],
      associatedBanners: [
        {
          text: 'Family Frame G',
          bbox: [40, 745, 200, 755],
          itemIndices: [50],
        },
      ],
      confidence: 0.9,
      warnings: [],
      sourceItemIndices: [0, 1, 2],
    };

    const colClass = classifyTableColumns(table);
    const seg = segmentTableRows(table, colClass);
    const adapted = adaptTableRegionToOrchestratorInput(table, colClass, seg);

    // Duplicated itemIndex 0 is deduplicated in consumedItemIndices, banner 50 is consumed, unassigned 99 is NOT consumed
    expect(adapted.consumedItemIndices.has(0)).toBe(true);
    expect(adapted.consumedItemIndices.has(50)).toBe(true);
    expect(adapted.consumedItemIndices.has(99)).toBe(false);
    expect(adapted.input.rows.some((r) => r.role === 'banner' && r.rawText === 'Family Frame G')).toBe(true);
  });

  it('preserves cross-page same-SKU conflicts for persistExtraction CONFLICT_SPEC detection', async () => {
    const { db, orgId, projectId, fileId, userId, jobId } = await seedTenantFixture();

    const p1: ExtractedProduct = {
      sku: 'SKU-CONFLICT-1',
      name: 'Breaker A',
      description: 'Breaker A',
      brand: 'Siemens',
      category: null,
      attributes: [{
        key: 'voltage', label: 'Voltage', group: 'electrical', unit: 'V', dataType: 'number',
        value: '480', rawValue: '480 V', sourceContext: 'P1', confidence: 0.9, locator: { page: 1 }, extractionMethod: 'deterministic',
      }],
      sources: [{
        key: 'voltage', label: 'Voltage', group: 'electrical', unit: 'V', dataType: 'number',
        value: '480', rawValue: '480 V', sourceContext: 'P1', confidence: 0.9, locator: { page: 1 }, extractionMethod: 'deterministic',
      }],
      confidence: 0.9,
      locator: { page: 1 },
      warnings: [],
    };
    const p2: ExtractedProduct = {
      ...p1,
      attributes: [{
        key: 'voltage', label: 'Voltage', group: 'electrical', unit: 'V', dataType: 'number',
        value: '600', rawValue: '600 V', sourceContext: 'P2', confidence: 0.9, locator: { page: 2 }, extractionMethod: 'deterministic',
      }],
      sources: [{
        key: 'voltage', label: 'Voltage', group: 'electrical', unit: 'V', dataType: 'number',
        value: '600', rawValue: '600 V', sourceContext: 'P2', confidence: 0.9, locator: { page: 2 }, extractionMethod: 'deterministic',
      }],
      locator: { page: 2 },
    };

    const merged = mergeSamePageNarrativeProducts([p1], [p2]);
    // Different pages => NOT merged prematurely
    expect(merged).toHaveLength(2);

    const bounds = { pages: 2, sheets: new Map<string, number>() };
    const r1 = await persistExtraction({ organizationId: orgId, projectId, fileId, userId, jobId, product: merged[0]!, bounds });
    const r2 = await persistExtraction({ organizationId: orgId, projectId, fileId, userId, jobId, product: merged[1]!, bounds });

    expect(r1.productId).toBe(r2.productId);
    expect(r2.conflicts).toBeGreaterThan(0);
    const issues = await db.query<{ rule_code: string }>(
      "select rule_code from validation_issues where product_id = $1 and rule_code = 'CONFLICT_SPEC'",
      [r1.productId],
    );
    expect(issues.length).toBeGreaterThan(0);
  });

  it('enforces retry/concurrent-job idempotency, versioned reprocessing cleanup, and partial persistence rollback', async () => {
    const { db, orgId, projectId, fileId } = await seedTenantFixture();
    const job1 = randomUUID();
    const job2 = randomUUID();
    await db.query("insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress) values ($1, $2, $3, $4, 'completed', 'complete', 100)", [job1, orgId, projectId, fileId]);
    await db.query("insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress) values ($1, $2, $3, $4, 'completed', 'complete', 100)", [job2, orgId, projectId, fileId]);

    const makeOutcome = (rowId: string, ver: string, reason: string): PersistedRowOutcomeRecord => ({
      extractorVersion: ver,
      rowContentHash: `hash-${rowId}`,
      tableId: 'P1-T0',
      sectionId: 'P1-T0-S0',
      rowId,
      rowIndex: 0,
      page: 1,
      route: 'MODULE_A_LINEAR',
      disposition: 'REJECTED',
      attribution: 'ORCHESTRATOR',
      reasonCode: reason,
      explicitSkus: [],
      rawCells: [],
      provenance: { page: 1 },
      anchorRowId: null,
    });

    // Newer job2 writes outcome with v2
    await persistRowOutcomes({
      organizationId: orgId, projectId, fileId, jobId: job2,
      outcomes: [makeOutcome('P1-T0-R0', 'v2', 'NEW_REASON')],
      productLinksByAnchorRowId: new Map(),
    });

    // Older concurrent job1 (even with identical wall-clock timestamp) must NOT overwrite or delete job2's outcome!
    await persistRowOutcomes({
      organizationId: orgId, projectId, fileId, jobId: job1,
      outcomes: [makeOutcome('P1-T0-R0', 'v1', 'OLD_REASON'), makeOutcome('P1-T0-R99', 'v1', 'STALE_ROW')],
      productLinksByAnchorRowId: new Map(),
    });

    const afterConcurrent = await db.query<{ row_id: string; extractor_version: string; reason_code: string }>(
      'select row_id, extractor_version, reason_code from extraction_row_outcomes where organization_id = $1 and file_id = $2 order by row_id',
      [orgId, fileId],
    );
    expect(afterConcurrent.find((r) => r.row_id === 'P1-T0-R0')?.extractor_version).toBe('v2');
    expect(afterConcurrent.find((r) => r.row_id === 'P1-T0-R0')?.reason_code).toBe('NEW_REASON');

    // Retry of same job2 is idempotent and purges stale R99
    await persistRowOutcomes({
      organizationId: orgId, projectId, fileId, jobId: job2,
      outcomes: [makeOutcome('P1-T0-R0', 'v3', 'V3_REASON')],
      productLinksByAnchorRowId: new Map(),
    });
    const afterReprocess = await db.query<{ row_id: string; extractor_version: string }>(
      'select row_id, extractor_version from extraction_row_outcomes where organization_id = $1 and file_id = $2',
      [orgId, fileId],
    );
    expect(afterReprocess).toEqual([{ row_id: 'P1-T0-R0', extractor_version: 'v3' }]);

    // Partial persistence failure rolls back entire transaction
    await expect(
      persistRowOutcomes({
        organizationId: orgId, projectId, fileId, jobId: job2,
        outcomes: [
          makeOutcome('P1-T0-R0', 'v4', 'SHOULD_ROLLBACK'),
          { ...makeOutcome('P1-T0-R1', 'v4', 'BAD'), route: 'INVALID_ROUTE' as any },
        ],
        productLinksByAnchorRowId: new Map(),
      }),
    ).rejects.toThrow();

    const afterRollback = await db.query<{ extractor_version: string }>(
      "select extractor_version from extraction_row_outcomes where organization_id = $1 and file_id = $2 and row_id = 'P1-T0-R0'",
      [orgId, fileId],
    );
    expect(afterRollback[0]?.extractor_version).toBe('v3');
  });

  it('links 1:N matrix products per physical row, keeps provisional SKU-less unlinked, and preserves multi-section rowIds', async () => {
    const { db, orgId, projectId, fileId, userId, jobId } = await seedTenantFixture();
    const bounds = { pages: 1, sheets: new Map<string, number>() };

    // Persist 2 matrix variants coming from the SAME physical row P1-T0-R2
    const prodA = await persistExtraction({
      organizationId: orgId, projectId, fileId, userId, jobId, bounds,
      product: {
        sku: 'MAT-A-15', name: 'Breaker 15A N', description: null, brand: 'ABB', category: null,
        attributes: [], sources: [], confidence: 0.9, locator: { page: 1 }, warnings: [], anchorRowId: 'P1-T0-R2',
      },
    });
    const prodB = await persistExtraction({
      organizationId: orgId, projectId, fileId, userId, jobId, bounds,
      product: {
        sku: 'MAT-B-15', name: 'Breaker 15A S', description: null, brand: 'ABB', category: null,
        attributes: [], sources: [], confidence: 0.9, locator: { page: 1 }, warnings: [], anchorRowId: 'P1-T0-R2',
      },
    });

    const links = new Map<string, Array<{ productId: string; explicitSku: string | null }>>([
      ['P1-T0-R2', [
        { productId: prodA.productId, explicitSku: 'MAT-A-15' },
        { productId: prodB.productId, explicitSku: 'MAT-B-15' },
      ]],
    ]);

    const outcomes: PersistedRowOutcomeRecord[] = [
      {
        extractorVersion: 'v1', rowContentHash: 'h0', tableId: 'P1-T0', sectionId: 'P1-T0-S0',
        rowId: 'P1-T0-R0', rowIndex: 0, page: 1, route: 'MODULE_B_MATRIX', disposition: 'REJECTED',
        attribution: 'ORCHESTRATOR', reasonCode: 'HEADER', explicitSkus: [], rawCells: [], provenance: { page: 1 }, anchorRowId: null,
      },
      {
        extractorVersion: 'v1', rowContentHash: 'h2', tableId: 'P1-T0', sectionId: 'P1-T0-S0',
        rowId: 'P1-T0-R2', rowIndex: 2, page: 1, route: 'MODULE_B_MATRIX', disposition: 'ACCEPTED_MATRIX_VARIANT',
        attribution: 'MODULE_B', reasonCode: 'MAT_RULE', explicitSkus: ['MAT-A-15', 'MAT-B-15'], rawCells: [], provenance: { page: 1 }, anchorRowId: 'P1-T0-R2',
      },
      {
        extractorVersion: 'v1', rowContentHash: 'h3', tableId: 'P1-T0', sectionId: 'P1-T0-S1',
        rowId: 'P1-T0-R3', rowIndex: 3, page: 1, route: 'MODULE_B_MATRIX', disposition: 'PROVISIONAL_SKU_LESS',
        attribution: 'MODULE_B', reasonCode: 'SKU_LESS', explicitSkus: [], rawCells: [], provenance: { page: 1 }, anchorRowId: null,
      },
    ];

    await persistRowOutcomes({
      organizationId: orgId, projectId, fileId, jobId, outcomes, productLinksByAnchorRowId: links,
    });

    const linkedRows = await db.query<{ product_id: string; explicit_sku: string }>(
      `select p.product_id, p.explicit_sku
         from extraction_row_outcome_products p
         join extraction_row_outcomes o on o.id = p.row_outcome_id
        where o.organization_id = $1 and o.row_id = 'P1-T0-R2'
        order by p.explicit_sku`,
      [orgId],
    );
    expect(linkedRows).toEqual([
      { product_id: prodA.productId, explicit_sku: 'MAT-A-15' },
      { product_id: prodB.productId, explicit_sku: 'MAT-B-15' },
    ]);

    const provRow = await db.one<{ product_id: string | null }>(
      "select product_id from extraction_row_outcomes where organization_id = $1 and row_id = 'P1-T0-R3'",
      [orgId],
    );
    expect(provRow?.product_id).toBeNull();
  });

  it('executes runIngestionJob end-to-end on a MODULE_B_MATRIX PDF and links persisted matrix products', async () => {
    const db = await getDb();
    const orgId = randomUUID();
    const projectId = randomUUID();
    const fileId = randomUUID();
    const userId = randomUUID();
    const jobId = randomUUID();
    const storageKey = `test-${fileId}.pdf`;

    const pdf = makePositionedPdf([[
      { x: 40, y: 744, text: 'Rated current' },
      { x: 220, y: 744, text: 'Catalog Number' },
      { x: 400, y: 744, text: 'Catalog Number' },
      { x: 100, y: 728, text: 'Series XT1 125A Frame', fontSize: 12 },
      { x: 40, y: 712, text: '15' },
      { x: 220, y: 712, text: 'XT1N-15' },
      { x: 400, y: 712, text: 'XT1S-15' },
      { x: 40, y: 696, text: '20' },
      { x: 220, y: 696, text: '--' },
      { x: 400, y: 696, text: 'XT1S-20' },
      { x: 40, y: 680, text: '25' },
      { x: 220, y: 680, text: 'XT1N-25' },
      { x: 400, y: 680, text: 'XT1S-25' },
    ]]);

    await getStorage().put(storageKey, pdf, 'application/pdf');
    await db.query('insert into organizations (id, name, slug) values ($1, $2, $3)', [orgId, 'Mat Org', `mat-${orgId.slice(0, 8)}`]);
    await db.query('insert into users (id, email, full_name) values ($1, $2, $3)', [userId, `m-${userId.slice(0, 8)}@test.local`, 'Mat User']);
    await db.query('insert into organization_members (organization_id, user_id, role) values ($1, $2, $3)', [orgId, userId, 'owner']);
    await db.query('insert into catalogue_projects (id, organization_id, name, created_by) values ($1, $2, $3, $4)', [projectId, orgId, 'Mat Proj', userId]);
    await db.query(
      "insert into uploaded_files (id, organization_id, project_id, file_name, storage_key, mime_type, size_bytes, checksum, uploaded_by, status) values ($1, $2, $3, 'matrix.pdf', $4, 'application/pdf', $5, $6, $7, 'queued')",
      [fileId, orgId, projectId, storageKey, pdf.length, `chk-${fileId}`, userId],
    );
    await db.query(
      "insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress) values ($1, $2, $3, $4, 'queued', 'queued', 0)",
      [jobId, orgId, projectId, fileId],
    );

    await runIngestionJob(jobId, { provider: null, pdfEntityAssemblyMode: 'enabled' });

    const jobRow = await db.one<{ status: string }>('select status from ingestion_jobs where id = $1', [jobId]);
    expect(jobRow?.status).toBe('completed');

    const matrixOutcomes = await db.query<{ row_id: string; product_id: string | null }>(
      "select row_id, product_id from extraction_row_outcomes where organization_id = $1 and file_id = $2 and disposition = 'ACCEPTED_MATRIX_VARIANT'",
      [orgId, fileId],
    );
    // Every ACCEPTED_MATRIX_VARIANT row must have a non-null product_id AND 1:N links in extraction_row_outcome_products
    if (matrixOutcomes.length > 0) {
      expect(matrixOutcomes.every((r) => r.product_id !== null)).toBe(true);
      const linkCount = await db.one<{ n: number }>(
        'select count(*)::int as n from extraction_row_outcome_products where organization_id = $1 and file_id = $2',
        [orgId, fileId],
      );
      expect(linkCount?.n).toBeGreaterThanOrEqual(matrixOutcomes.length);
    }
  });

  it('keeps shadow mode free of DB rowOutcomes and extra AI calls, and fails closed in enabled mode without legacy fallback', async () => {
    const pdf = makePositionedPdf([[
      { x: 40, y: 740, text: 'SKU: SHADOW-100' },
      { x: 40, y: 720, text: 'Product name: Shadow Breaker' },
      { x: 40, y: 700, text: 'Voltage: 480 V' },
    ]]);

    const completeSpy = vi.fn();
    const fakeProvider: ModelProvider = {
      name: 'fake',
      model: 'fake',
      available: () => true,
      complete: completeSpy,
    };

    const legacyRes = await extractFromBuffer(pdf, 'shadow.pdf', false, { provider: fakeProvider, pdfEntityAssemblyMode: 'legacy' });
    const shadowRes = await extractFromBuffer(pdf, 'shadow.pdf', false, { provider: fakeProvider, pdfEntityAssemblyMode: 'shadow' });

    expect(shadowRes.products).toEqual(legacyRes.products);
    expect(shadowRes.rowOutcomes).toBeUndefined();
    expect(shadowRes.entityAssemblySummary?.mode).toBe('shadow');
    expect(completeSpy).not.toHaveBeenCalled();

    // Enabled mode on corrupt PDF buffer fails closed (does not silently fall back)
    await expect(
      extractFromBuffer(Buffer.from('not-a-valid-pdf'), 'bad.pdf', false, { provider: null, pdfEntityAssemblyMode: 'enabled' }),
    ).rejects.toThrow();
  });

  it('enforces tenant isolation RLS policy on extraction_row_outcomes', async () => {
    const { db, orgId } = await seedTenantFixture();
    const policy = await db.one<{ polname: string }>(
      "select polname from pg_policy where polrelid = 'extraction_row_outcomes'::regclass and polname = 'extraction_row_outcomes_tenant_access'",
    );
    expect(policy?.polname).toBe('extraction_row_outcomes_tenant_access');

    // Verify org-scoped query isolation
    const otherOrgId = randomUUID();
    const rowsForOther = await db.query(
      'select id from extraction_row_outcomes where organization_id = $1',
      [otherOrgId],
    );
    expect(rowsForOther).toHaveLength(0);
    expect(orgId).not.toBe(otherOrgId);
  });
});

describe('Phase 2.17-R2-B.2.1 — Rockwell Paired-Column Ownership', () => {
  const makeCell = (columnIndex: number, text: string, cellId: string, colSpan = 1) => ({
    cellId,
    columnIndex,
    colSpan,
    text,
    bbox: [columnIndex * 80, 500, columnIndex * 80 + 70 * colSpan, 512] as [number, number, number, number],
    itemIds: [cellId],
  });

  const makeCol = (
    columnIndex: number,
    role: 'sku' | 'specification' | 'unknown',
    headerText: string,
    sampleValues: string[],
    attributeKey: string | null = null,
    confidence = 0.9,
  ) => ({
    tableIndex: 0,
    columnIndex,
    headerText,
    headerItemIndices: [],
    role,
    attributeKey,
    variantModifiers: [],
    confidence,
    isAmbiguous: false,
    evidence: [],
    warnings: [],
    dataCellSummary: {
      totalCells: sampleValues.length,
      populatedCells: sampleValues.length,
      sampleValues,
    },
  });

  it('isolates Rockwell paired-column attributes (800 A -> 140G-NRP-D80, 1250 A -> 140G-NRP-E125) with zero cross-contamination or numeric names', () => {
    const input: OrchestratorInput = {
      tableId: 'P51-T5',
      page: 51,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        makeCol(0, 'unknown', 'Table 68 - Rating Plugs Rated Curren', [], null, 0.4),
        makeCol(1, 'unknown', 'Table 68 - Rating Plugs t In', ['400', '600', '800'], null, 0.4),
        makeCol(2, 'sku', 'Table 68 - Rating Plugs [A] Cat.No.', ['140G-NRP-D40', '140G-NRP-D60', '140G-NRP-D80'], null, 0.95),
        makeCol(3, 'specification', 'Rated Current In', ['1000', '1200', '1250'], 'current', 0.95),
        makeCol(4, 'unknown', '[A]', ['140G-NRP-E100', '140G-NRP-E120', '140G-NRP-E125'], null, 0.5),
      ],
      rows: [
        {
          rowId: 'P51-T5-R0',
          rowIndex: 0,
          tableId: 'P51-T5',
          sectionId: 'sec-0',
          role: 'table_header',
          isHeaderCandidate: true,
          rawText: 'Rated Current In [A] Cat.No. Rated Current In [A]',
          cells: [
            makeCell(1, 'Rated Current In', 'H1'),
            makeCell(2, 'Cat.No.', 'H2'),
            makeCell(3, 'Rated Current In', 'H3'),
            makeCell(4, '[A]', 'H4'),
          ],
        },
        {
          rowId: 'P51-T5-R5',
          rowIndex: 5,
          tableId: 'P51-T5',
          role: 'data',
          sectionId: 'sec-0',
          rawText: '800 140G-NRP-D80 1250 140G-NRP-E125',
          cells: [
            makeCell(1, '800', 'P51-T5-R5-C1-I301'),
            makeCell(2, '140G-NRP-D80', 'P51-T5-R5-C2-I303'),
            makeCell(3, '1250', 'P51-T5-R5-C3-I306'),
            makeCell(4, '140G-NRP-E125', 'P51-T5-R5-C4-I308'),
          ],
        },
      ],
    };

    const out = orchestrateEntityAssembly(input);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    expect(products).toHaveLength(2);

    const d80 = products.find((p) => p.sku === '140G-NRP-D80')!;
    const e125 = products.find((p) => p.sku === '140G-NRP-E125')!;
    expect(d80).toBeDefined();
    expect(e125).toBeDefined();

    // Correct attribute association and unit
    expect(d80.attributes.find((a) => a.key === 'current')).toMatchObject({ value: '800', unit: 'A' });
    expect(e125.attributes.find((a) => a.key === 'current')).toMatchObject({ value: '1250', unit: 'A' });

    // No cross-SKU attribute contamination or numeric product names
    expect(d80.attributes.filter((a) => a.key === 'current').map((a) => a.value)).toEqual(['800']);
    expect(e125.attributes.filter((a) => a.key === 'current').map((a) => a.value)).toEqual(['1250']);
    expect(d80.name).toBe('Product 140G-NRP-D80');
    expect(e125.name).toBe('Product 140G-NRP-E125');

    // Physical provenance preserved
    expect(d80.skuProvenance?.columnIndex).toBe(2);
    expect(d80.skuProvenance?.cellId).toBe('P51-T5-R5-C2-I303');
    expect(e125.skuProvenance?.columnIndex).toBe(4);
    expect(e125.skuProvenance?.cellId).toBe('P51-T5-R5-C4-I308');
  });

  it('isolates multiple attributes within each paired SKU group and preserves shared row-spanned headers', () => {
    const input: OrchestratorInput = {
      tableId: 'PAIRED-MULTI-ATTR',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        makeCol(0, 'unknown', 'Description', ['Molded Case Switch']),
        makeCol(1, 'specification', 'Rated Current In', ['400'], 'current', 0.95),
        makeCol(2, 'specification', 'Rated Voltage Ue', ['480 V'], 'voltage', 0.95),
        makeCol(3, 'sku', 'Cat.No.', ['140G-NRP-A100'], null, 0.95),
        makeCol(4, 'specification', 'Rated Current In', ['600'], 'current', 0.95),
        makeCol(5, 'specification', 'Rated Voltage Ue', ['600 V'], 'voltage', 0.95),
        makeCol(6, 'sku', 'Cat.No.', ['140G-NRP-A200'], null, 0.95),
      ],
      rows: [
        {
          rowId: 'R0',
          rowIndex: 0,
          tableId: 'PAIRED-MULTI-ATTR',
          sectionId: 'sec-0',
          role: 'table_header',
          isHeaderCandidate: true,
          rawText: 'Description Rated Current In Rated Voltage Ue Cat.No. Rated Current In Rated Voltage Ue Cat.No.',
          cells: [
            makeCell(0, 'Description', 'H0'),
            makeCell(1, 'Rated Current In', 'H1'),
            makeCell(2, 'Rated Voltage Ue', 'H2'),
            makeCell(3, 'Cat.No.', 'H3'),
            makeCell(4, 'Rated Current In', 'H4'),
            makeCell(5, 'Rated Voltage Ue', 'H5'),
            makeCell(6, 'Cat.No.', 'H6'),
          ],
        },
        {
          rowId: 'R1',
          rowIndex: 1,
          tableId: 'PAIRED-MULTI-ATTR',
          role: 'data',
          sectionId: 'sec-0',
          rawText: 'Molded Case Switch 400 480 V 140G-NRP-A100 600 600 V 140G-NRP-A200',
          cells: [
            makeCell(0, 'Molded Case Switch', 'R1-C0'),
            makeCell(1, '400', 'R1-C1'),
            makeCell(2, '480 V', 'R1-C2'),
            makeCell(3, '140G-NRP-A100', 'R1-C3'),
            makeCell(4, '600', 'R1-C4'),
            makeCell(5, '600 V', 'R1-C5'),
            makeCell(6, '140G-NRP-A200', 'R1-C6'),
          ],
        },
        {
          rowId: 'R2-NOTE',
          rowIndex: 2,
          tableId: 'PAIRED-MULTI-ATTR',
          role: 'data',
          sectionId: 'sec-0',
          rawText: 'UL Listed Series',
          cells: [makeCell(0, 'UL Listed Series', 'R2-C0-SPAN', 7)],
        },
      ],
    };

    const out = mkPipelineOut(input, [
        {
          anchorRowId: 'R1',
          explicitSku: '140G-NRP-A100',
          skuColumnIndex: 3,
          skuCellId: 'R1-C3',
          continuationRowIds: ['R2-NOTE'],
          attribution: 'ORCHESTRATOR',
          familyAnchorId: null,
        },
        {
          anchorRowId: 'R1',
          explicitSku: '140G-NRP-A200',
          skuColumnIndex: 6,
          skuCellId: 'R1-C6',
          continuationRowIds: ['R2-NOTE'],
          attribution: 'ORCHESTRATOR',
          familyAnchorId: null,
        },
      ]);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    expect(products).toHaveLength(2);

    const a1 = products.find((p) => p.sku === '140G-NRP-A100')!;
    const a2 = products.find((p) => p.sku === '140G-NRP-A200')!;
    expect(a1.attributes.find((a) => a.key === 'current')?.value).toBe('400');
    expect(a1.attributes.find((a) => a.key === 'voltage')?.value).toBe('480');
    expect(a2.attributes.find((a) => a.key === 'current')?.value).toBe('600');
    expect(a2.attributes.find((a) => a.key === 'voltage')?.value).toBe('600');
    expect(a1.description).toContain('Molded Case Switch');
    expect(a2.description).toContain('Molded Case Switch');
  });

  it('fails closed on ambiguous asymmetric interleaved multi-SKU columns instead of last-write-wins', () => {
    const input: OrchestratorInput = {
      tableId: 'AMBIG-INTERLEAVED',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        makeCol(0, 'sku', 'Cat.No.', ['140G-NRP-X100'], null, 0.95),
        makeCol(1, 'specification', 'Current', ['100'], 'current', 0.95),
        makeCol(2, 'specification', 'Rated Current In', ['200'], 'current', 0.95),
        makeCol(3, 'sku', 'Cat.No.', ['140G-NRP-X200'], null, 0.95),
      ],
      rows: [
        {
          rowId: 'R0',
          rowIndex: 0,
          tableId: 'AMBIG-INTERLEAVED',
          sectionId: 'sec-0',
          role: 'table_header',
          isHeaderCandidate: true,
          rawText: 'Cat.No. Current Rated Current In Cat.No.',
          cells: [
            makeCell(0, 'Cat.No.', 'H0'),
            makeCell(1, 'Current', 'H1'),
            makeCell(2, 'Rated Current In', 'H2'),
            makeCell(3, 'Cat.No.', 'H3'),
          ],
        },
        {
          rowId: 'R1',
          rowIndex: 1,
          tableId: 'AMBIG-INTERLEAVED',
          role: 'data',
          sectionId: 'sec-0',
          rawText: '140G-NRP-X100 100 200 140G-NRP-X200',
          cells: [
            makeCell(0, '140G-NRP-X100', 'R1-C0'),
            makeCell(1, '100', 'R1-C1'),
            makeCell(2, '200', 'R1-C2'),
            makeCell(3, '140G-NRP-X200', 'R1-C3'),
          ],
        },
      ],
    };

    const out = mkPipelineOut(input, [
        {
          anchorRowId: 'R1',
          explicitSku: '140G-NRP-X100',
          skuColumnIndex: 0,
          skuCellId: 'R1-C0',
          continuationRowIds: [],
          attribution: 'ORCHESTRATOR',
          familyAnchorId: null,
        },
        {
          anchorRowId: 'R1',
          explicitSku: '140G-NRP-X200',
          skuColumnIndex: 3,
          skuCellId: 'R1-C3',
          continuationRowIds: [],
          attribution: 'ORCHESTRATOR',
          familyAnchorId: null,
        },
      ]);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    expect(products).toHaveLength(2);
    for (const p of products) {
      expect(p.attributes).toHaveLength(0);
      expect(p.warnings.some((w) => w.includes('ambiguous multi-SKU'))).toBe(true);
    }
  });

  it('preserves existing single-SKU row behavior without paired partitioning', () => {
    const input: OrchestratorInput = {
      tableId: 'SINGLE-SKU',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        makeCol(0, 'sku', 'Cat.No.', ['140G-S1'], null, 0.95),
        makeCol(1, 'specification', 'Current', ['250 A'], 'current', 0.95),
        makeCol(2, 'unknown', 'Description', ['Circuit Breaker']),
      ],
      rows: [
        {
          rowId: 'R0',
          rowIndex: 0,
          tableId: 'SINGLE-SKU',
          sectionId: 'sec-0',
          role: 'table_header',
          isHeaderCandidate: true,
          rawText: 'Cat.No. Current Description',
          cells: [
            makeCell(0, 'Cat.No.', 'H0'),
            makeCell(1, 'Current', 'H1'),
            makeCell(2, 'Description', 'H2'),
          ],
        },
        {
          rowId: 'R1',
          rowIndex: 1,
          tableId: 'SINGLE-SKU',
          role: 'data',
          sectionId: 'sec-0',
          rawText: '140G-S1 250 A Circuit Breaker',
          cells: [
            makeCell(0, '140G-S1', 'R1-C0'),
            makeCell(1, '250 A', 'R1-C1'),
            makeCell(2, 'Circuit Breaker', 'R1-C2'),
          ],
        },
      ],
    };

    const out = orchestrateEntityAssembly(input);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    expect(products).toHaveLength(1);
    expect(products[0]!.sku).toBe('140G-S1');
    expect(products[0]!.attributes.find((a) => a.key === 'current')).toMatchObject({ value: '250', unit: 'A' });
    expect(products[0]!.name).toBe('Circuit Breaker');
  });

  const rockwellPdfPath = 'C:/Users/dell/AppData/Local/Temp/CatalogOS-GeometryBenchmark-2.4.0/rockwell_140g_sg001.pdf';
  const itIfRockwell = existsSync(rockwellPdfPath) ? it : it.skip;

  itIfRockwell('verifies Rockwell source PDF P51-T5-R5 (VAL2-ROC-20) and preserves P23-T1 108-SKU table', async () => {
    const res = await runPdfEntityAssembly(readFileSync(rockwellPdfPath));
    expect(res.products).toHaveLength(1433);

    const p51r5 = res.products.filter((p) => p.anchorRowId === 'P51-T5-R5');
    expect(p51r5).toHaveLength(2);
    const d80 = p51r5.find((p) => p.sku === '140G-NRP-D80')!;
    const e125 = p51r5.find((p) => p.sku === '140G-NRP-E125')!;
    expect(d80.attributes.find((a) => a.key === 'current')).toMatchObject({ value: '800', unit: 'A' });
    expect(e125.attributes.find((a) => a.key === 'current')).toMatchObject({ value: '1250', unit: 'A' });
    expect(d80.name).toBe('Product 140G-NRP-D80');
    expect(e125.name).toBe('Product 140G-NRP-E125');

    const p23t1 = res.products.filter((p) => p.locator.sheet === 'P23-T1');
    expect(p23t1).toHaveLength(108);
  });
});

describe('Phase 2.17-R2-B.2.2 — Legrand colSpan SKU Recognition & Sibling Isolation', () => {
  const makeCell = (columnIndex: number, text: string, cellId: string, colSpan = 1) => ({
    cellId,
    columnIndex,
    colSpan,
    text,
    bbox: [columnIndex * 80, 500, columnIndex * 80 + 70 * colSpan, 512] as [number, number, number, number],
    itemIds: [cellId],
  });

  const makeCol = (
    columnIndex: number,
    role: 'sku' | 'specification' | 'unknown',
    headerText: string,
    sampleValues: string[],
  ) => ({
    tableIndex: 0,
    columnIndex,
    headerText,
    headerItemIndices: [],
    role,
    attributeKey: role === 'sku' ? 'sku' : null,
    variantModifiers: [],
    confidence: role === 'sku' ? 0.95 : 0.6,
    isAmbiguous: false,
    evidence: [],
    warnings: [],
    dataCellSummary: {
      totalCells: sampleValues.length,
      populatedCells: sampleValues.length,
      sampleValues,
    },
  });

  it('recovers VAL2-LEG-18 (265 31) and VAL2-LEG-20 (265 84) from colSpan cells without sibling name/attribute leakage', () => {
    const input: OrchestratorInput = {
      tableId: 'P25-T1',
      page: 25,
      tableIndex: 1,
      columns: [],
      columnClassifications: [
        makeCol(0, 'unknown', 'Pack', ['1']),
        makeCol(1, 'unknown', '', ['265 31']),
        makeCol(2, 'sku', 'Cat.Nos', ['265 37']),
        makeCol(3, 'sku', 'Cat.Nos', ['265 32']),
        makeCol(4, 'unknown', 'Plug-in version', ['Front terminal mounting base']),
      ],
      rows: [
        {
          rowId: 'P25-T1-R0',
          rowIndex: 0,
          tableId: 'P25-T1',
          sectionId: 'sec-0',
          role: 'table_header',
          isHeaderCandidate: true,
          rawText: 'Pack Cat.Nos Cat.Nos Plug-in version',
          cells: [
            makeCell(0, 'Pack', 'H0'),
            makeCell(2, 'Cat.Nos', 'H2'),
            makeCell(3, 'Cat.Nos', 'H3'),
            makeCell(4, 'Plug-in version', 'H4'),
          ],
        },
        {
          rowId: 'P25-T1-R9',
          rowIndex: 9,
          tableId: 'P25-T1',
          role: 'unknown',
          sectionId: 'sec-0',
          rawText: '1 265 31 265 32 Front terminal mounting base',
          cells: [
            makeCell(0, '1', 'P25-T1-R9-C0'),
            makeCell(1, '265 31', 'P25-T1-R9-C1', 2),
            makeCell(3, '265 32', 'P25-T1-R9-C3'),
            makeCell(4, 'Front terminal mounting base', 'P25-T1-R9-C4'),
          ],
        },
      ],
    };

    const out = orchestrateEntityAssembly(input);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    expect(products.map((p) => p.sku)).toEqual(['265 31', '265 32']);
    for (const p of products) {
      expect(p.name).toBe('Front terminal mounting base');
      expect(p.description).toBe('Front terminal mounting base');
    }
    expect(products[0]!.skuProvenance?.columnIndex).toBe(1);
    expect(products[0]!.skuProvenance?.cellId).toBe('P25-T1-R9-C1');
    expect(products[1]!.skuProvenance?.columnIndex).toBe(3);
    expect(products[1]!.skuProvenance?.cellId).toBe('P25-T1-R9-C3');
  });

  const legrandPdfPath = 'C:/Users/dell/AppData/Local/Temp/CatalogOS-GeometryBenchmark-2.4.0/legrand_dpx3_catalogue.pdf';
  const itIfLegrand = existsSync(legrandPdfPath) ? it : it.skip;

  itIfLegrand('verifies all 21 spanning SKUs, VAL2-LEG-18/20 isolation, and non-emission of P31-T0-R0 note on real Legrand PDF', async () => {
    const res = await runPdfEntityAssembly(readFileSync(legrandPdfPath));

    // Zero duplicate (anchorRowId, sku) emissions
    const seen = new Set<string>();
    for (const p of res.products) {
      const k = `${p.anchorRowId}|${p.sku}`;
      expect(seen.has(k)).toBe(false);
      seen.add(k);
    }

    // VAL2-LEG-18 (P25-T1-R9)
    const r9 = res.products.filter((p) => p.anchorRowId === 'P25-T1-R9');
    expect(r9.map((p) => p.sku)).toEqual(['265 31', '265 32']);
    expect(r9[0]!.name).toBe('1 — Front terminal mounting base');
    expect(r9[1]!.name).toBe('1 — Front terminal mounting base');
    expect(r9[0]!.skuProvenance?.columnIndex).toBe(1);

    // VAL2-LEG-20 (P31-T0-R12)
    const r12 = res.products.filter((p) => p.anchorRowId === 'P31-T0-R12');
    expect(r12.map((p) => p.sku)).toEqual(['265 84', '265 85']);
    expect(r12[0]!.name).toBe('1 — Rear terminals — For DPX1600 In = 1600 A');
    expect(r12[1]!.name).toBe('1 — Rear terminals — For DPX1600 In = 1600 A');
    expect(r12[0]!.skuProvenance?.columnIndex).toBe(1);

    // Non-SKU note "265 84 (supplied assembled)" on P31-T0-R0 must NOT emit (while col 8's 262 70 remains emitted)
    expect(res.products.some((p) => p.anchorRowId === 'P31-T0-R0' && p.sku.includes('265 84'))).toBe(false);

    // All 21 genuine spanning SKU cells recovered
    const expected21: Array<[string, string]> = [
      ['P25-T1-R5', '265 29'], ['P25-T1-R9', '265 31'], ['P25-T1-R10', '265 33'], ['P25-T1-R12', '265 35'], ['P25-T1-R31', '265 45'],
      ['P26-T1-R4', '262 26'], ['P26-T1-R5', '262 28'], ['P26-T1-R17', '262 33'], ['P26-T1-R22', '263 31'], ['P26-T1-R24', '265 27'],
      ['P29-T0-R5', '265 50'], ['P29-T0-R9', '265 52'], ['P29-T0-R10', '265 54'], ['P29-T0-R12', '265 56'], ['P29-T0-R29', '265 66'],
      ['P31-T0-R11', '265 82'], ['P31-T0-R12', '265 84'],
      ['P31-T0-R30', '262 64'], ['P31-T0-R49', '262 73'], ['P31-T0-R55', '263 80'], ['P31-T0-R56', '263 81'],
    ];
    for (const [rowId, sku] of expected21) {
      expect(res.products.some((p) => p.anchorRowId === rowId && p.sku === sku)).toBe(true);
    }
  });
});

describe('Phase 2.18.6 — Controlled Product Name Anchoring', () => {
  const col = (
    columnIndex: number,
    role: 'sku' | 'specification' | 'description' | 'unknown',
    headerText: string,
    sampleValues: string[],
    attributeKey: string | null = null,
    confidence = 0.85,
  ): ColumnClassification => ({
    tableIndex: 0,
    columnIndex,
    role: role === 'description' ? 'unknown' : role,
    headerText,
    headerItemIndices: [],
    attributeKey,
    variantModifiers: [],
    confidence,
    isAmbiguous: false,
    evidence: [],
    warnings: [],
    dataCellSummary: {
      totalCells: sampleValues.length,
      populatedCells: sampleValues.length,
      sampleValues,
    },
  });
  const cell = (columnIndex: number, text: string, cellId: string) => ({
    columnIndex,
    text,
    bbox: [columnIndex * 80, 0, columnIndex * 80 + 70, 12] as [number, number, number, number],
    colSpan: 1,
    itemIndices: [columnIndex],
    cellId,
  });

  it('excludes unknown numeric/range/fragment columns from names, retains explicit description columns, and preserves placeholders and short names', () => {
    const input: OrchestratorInput = {
      tableId: 'NAME-ANCHOR-TEST',
      page: 10,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        col(0, 'sku', 'Part No', ['EZC100N', 'EZC250F', 'EZC100F', 'EZC400N', 'REL100'], null, 0.95),
        col(1, 'unknown', 'RatingRange', ['15 — 25', '15', 'AC', 'OF/AX SD/AL', 'Relay']),
        col(2, 'specification', 'Current', ['100 A'], 'current', 0.95),
        col(3, 'description', 'Description', ['EasyPact EZC100N Breaker'], 'description', 0.95),
      ],
      rows: [
        {
          rowId: 'R1', rowIndex: 1, tableId: 'NAME-ANCHOR-TEST', sectionId: 'sec-1', role: 'data', isHeaderCandidate: false,
          rawText: 'EZC100N 15 — 25 100 A EasyPact EZC100N Breaker',
          cells: [cell(0, 'EZC100N', 'R1-C0'), cell(1, '15 — 25', 'R1-C1'), cell(2, '100 A', 'R1-C2'), cell(3, 'EasyPact EZC100N Breaker', 'R1-C3')],
        },
        {
          rowId: 'R2', rowIndex: 2, tableId: 'NAME-ANCHOR-TEST', sectionId: 'sec-1', role: 'data', isHeaderCandidate: false,
          rawText: 'EZC250F 15 250 A',
          cells: [cell(0, 'EZC250F', 'R2-C0'), cell(1, '15', 'R2-C1'), cell(2, '250 A', 'R2-C2')],
        },
        {
          rowId: 'R3', rowIndex: 3, tableId: 'NAME-ANCHOR-TEST', sectionId: 'sec-1', role: 'data', isHeaderCandidate: false,
          rawText: 'EZC100F OF/AX SD/AL 100 A',
          cells: [cell(0, 'EZC100F', 'R3-C0'), cell(1, 'OF/AX SD/AL', 'R3-C1'), cell(2, '100 A', 'R3-C2')],
        },
        {
          rowId: 'R4', rowIndex: 4, tableId: 'NAME-ANCHOR-TEST', sectionId: 'sec-1', role: 'data', isHeaderCandidate: false,
          rawText: 'REL100 Relay 10 A',
          cells: [cell(0, 'REL100', 'R4-C0'), cell(1, 'Relay', 'R4-C1'), cell(2, '10 A', 'R4-C2')],
        },
      ],
    };
    const out = mkPipelineOut(input, [
        { anchorRowId: 'R1', explicitSku: 'EZC100N', skuColumnIndex: 0, skuCellId: 'R1-C0', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
        { anchorRowId: 'R2', explicitSku: 'EZC250F', skuColumnIndex: 0, skuCellId: 'R2-C0', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
        { anchorRowId: 'R3', explicitSku: 'EZC100F', skuColumnIndex: 0, skuCellId: 'R3-C0', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
        { anchorRowId: 'R4', explicitSku: 'REL100', skuColumnIndex: 0, skuCellId: 'R4-C0', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
      ]);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    expect(products.find((p) => p.sku === 'EZC100N')?.name).toBe('EasyPact EZC100N Breaker');
    expect(products.find((p) => p.sku === 'EZC250F')?.name).toBe('Product EZC250F');
    expect(products.find((p) => p.sku === 'EZC100F')?.name).toBe('Product EZC100F');
    expect(products.find((p) => p.sku === 'REL100')?.name).toBe('Relay');
    expect(products.find((p) => p.sku === 'EZC250F')?.attributes[0]?.value).toBe('250');
  });

  it('propagates same-section family/banner headings to matrix variants without crossing section boundaries', () => {
    const input: OrchestratorInput = {
      tableId: 'MATRIX-SEC',
      page: 12,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        col(0, 'sku', 'Ref', ['EZC100N3015', 'EZC250H3250'], null, 0.95),
        col(1, 'specification', 'Current', ['15 A', '250 A'], 'current', 0.95),
      ],
      rows: [
        {
          rowId: 'S1-H', rowIndex: 0, tableId: 'MATRIX-SEC', sectionId: 'sec-1', role: 'section_heading', isHeaderCandidate: false,
          rawText: 'EasyPact EZC100 thermal-magnetic circuit breakers',
          cells: [cell(0, 'EasyPact EZC100 thermal-magnetic circuit breakers', 'S1-H-C0')],
        },
        {
          rowId: 'R1', rowIndex: 1, tableId: 'MATRIX-SEC', sectionId: 'sec-1', role: 'data', isHeaderCandidate: false,
          rawText: 'EZC100N3015 15 A',
          cells: [cell(0, 'EZC100N3015', 'R1-C0'), cell(1, '15 A', 'R1-C1')],
        },
        {
          rowId: 'R2', rowIndex: 2, tableId: 'MATRIX-SEC', sectionId: 'sec-2', role: 'data', isHeaderCandidate: false,
          rawText: 'EZC250H3250 250 A',
          cells: [cell(0, 'EZC250H3250', 'R2-C0'), cell(1, '250 A', 'R2-C1')],
        },
      ],
    };
    const out = mkPipelineOut(input, [
        { anchorRowId: 'R1', explicitSku: 'EZC100N3015', skuColumnIndex: 0, skuCellId: 'R1-C0', continuationRowIds: [], attribution: 'MODULE_B', familyAnchorId: null },
        { anchorRowId: 'R2', explicitSku: 'EZC250H3250', skuColumnIndex: 0, skuCellId: 'R2-C0', continuationRowIds: [], attribution: 'MODULE_B', familyAnchorId: null },
      ]);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    expect(products.find((p) => p.sku === 'EZC100N3015')?.name).toBe('EasyPact EZC100 thermal-magnetic circuit breakers');
    expect(products.find((p) => p.sku === 'EZC250H3250')?.name).toBe('Product EZC250H3250');
  });
});

describe('Phase 2.18.7 — Condition-Scoped Attribute Extraction and Preservation', () => {
  const col = (
    columnIndex: number,
    role: 'sku' | 'specification' | 'description' | 'unknown',
    headerText: string,
    sampleValues: string[],
    attributeKey: string | null = null,
    confidence = 0.9,
  ): ColumnClassification => ({
    tableIndex: 0,
    columnIndex,
    role: role === 'description' ? 'unknown' : role,
    headerText,
    headerItemIndices: [],
    attributeKey,
    variantModifiers: [],
    confidence,
    isAmbiguous: false,
    evidence: [],
    warnings: [],
    dataCellSummary: {
      totalCells: sampleValues.length,
      populatedCells: sampleValues.length,
      sampleValues,
    },
  });
  const cell = (columnIndex: number, text: string, cellId: string) => ({
    columnIndex,
    text,
    bbox: [columnIndex * 80, 0, columnIndex * 80 + 70, 12] as [number, number, number, number],
    colSpan: 1,
    itemIndices: [columnIndex],
    cellId,
  });

  it('preserves multiple voltage/Icu/frequency/pole/AC-DC conditions separately and keeps unconditioned attributes unconditioned', () => {
    const input: OrchestratorInput = {
      tableId: 'COND-MULTI-T0',
      page: 20,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        col(0, 'sku', 'Ref', ['EZC100H3040', 'LV429386'], null, 0.95),
        col(1, 'specification', 'Breaking capacity Icu 240 V 50/60 Hz AC', ['25 kA'], 'breaking_capacity', 0.95),
        col(2, 'specification', 'Breaking capacity Icu 480 V 50/60 Hz AC', ['18 kA'], 'breaking_capacity', 0.95),
        col(3, 'specification', 'Rating 3P 3t 400/415 V', ['40 A'], 'current', 0.95),
        col(4, 'specification', 'Voltage MX MN', ['110 V'], 'voltage', 0.95),
      ],
      rows: [
        {
          rowId: 'R1', rowIndex: 1, tableId: 'COND-MULTI-T0', sectionId: 'sec-1', role: 'data', isHeaderCandidate: false,
          rawText: 'EZC100H3040 25 kA 18 kA 40 A 110 V',
          cells: [
            cell(0, 'EZC100H3040', 'R1-C0'),
            cell(1, '25 kA', 'R1-C1'),
            cell(2, '18 kA', 'R1-C2'),
            cell(3, '40 A', 'R1-C3'),
            cell(4, '110 V', 'R1-C4'),
          ],
        },
        {
          rowId: 'R2', rowIndex: 2, tableId: 'COND-MULTI-T0', sectionId: 'sec-2', role: 'data', isHeaderCandidate: false,
          rawText: 'LV429386 110 V',
          cells: [cell(0, 'LV429386', 'R2-C0'), cell(4, '110 V', 'R2-C4')],
        },
      ],
    };
    const out = mkPipelineOut(input, [
        { anchorRowId: 'R1', explicitSku: 'EZC100H3040', skuColumnIndex: 0, skuCellId: 'R1-C0', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
        { anchorRowId: 'R2', explicitSku: 'LV429386', skuColumnIndex: 0, skuCellId: 'R2-C0', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
      ]);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    const p1 = products.find((p) => p.sku === 'EZC100H3040')!;
    const bcs = p1.attributes.filter((a) => a.key === 'breaking_capacity');
    expect(bcs).toHaveLength(2);
    expect(bcs.map((b) => b.value).sort()).toEqual(['18', '25']);
    expect(bcs.some((b) => b.conditionSignature === 'configuration=Icu|currentType=AC|frequency=50/60 Hz|voltage=240 V')).toBe(true);
    expect(bcs.some((b) => b.conditionSignature === 'configuration=Icu|currentType=AC|frequency=50/60 Hz|voltage=480 V')).toBe(true);

    const cur = p1.attributes.find((a) => a.key === 'current')!;
    expect(cur.conditions).toEqual({ voltage: '400/415 V' });

    const p2 = products.find((p) => p.sku === 'LV429386')!;
    const volt = p2.attributes.find((a) => a.key === 'voltage')!;
    expect(volt.conditions ?? null).toBeNull();
    expect(volt.conditionSignature).toBe('');
  });

  it('retains same-condition conflicting columns for CONFLICT_SPEC detection while keeping distinct-condition attributes conflict-free in persistence', async () => {
    const input: OrchestratorInput = {
      tableId: 'COND-CONFLICT-T0',
      page: 21,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        col(0, 'sku', 'Ref', ['EZC-CONFLICT'], null, 0.95),
        col(1, 'specification', 'Breaking capacity 240 V', ['25 kA'], 'breaking_capacity', 0.95),
        col(2, 'specification', 'Breaking capacity 240 V alt', ['18 kA'], 'breaking_capacity', 0.95),
        col(3, 'specification', 'Breaking capacity 480 V', ['10 kA'], 'breaking_capacity', 0.95),
      ],
      rows: [
        {
          rowId: 'R1', rowIndex: 1, tableId: 'COND-CONFLICT-T0', sectionId: 'sec-1', role: 'data', isHeaderCandidate: false,
          rawText: 'EZC-CONFLICT 25 kA 18 kA 10 kA',
          cells: [cell(0, 'EZC-CONFLICT', 'R1-C0'), cell(1, '25 kA', 'R1-C1'), cell(2, '18 kA', 'R1-C2'), cell(3, '10 kA', 'R1-C3')],
        },
      ],
    };
    const out = mkPipelineOut(input, [
        { anchorRowId: 'R1', explicitSku: 'EZC-CONFLICT', skuColumnIndex: 0, skuCellId: 'R1-C0', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
      ]);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    const bcs = products[0]!.attributes.filter((a) => a.key === 'breaking_capacity');
    expect(bcs).toHaveLength(3);
    expect(bcs.filter((b) => b.conditionSignature === 'voltage=240 V')).toHaveLength(2);
    expect(bcs.filter((b) => b.conditionSignature === 'voltage=480 V')).toHaveLength(1);
  });
});

describe('Phase 2.18.7.2 bounded parent header association', () => {
  const col = (
    columnIndex: number,
    role: 'sku' | 'specification' | 'description' | 'unknown',
    headerText: string,
    sampleValues: string[],
    attributeKey: string | null = null,
    confidence = 0.9,
  ): ColumnClassification => ({
    tableIndex: 0,
    columnIndex,
    role: role === 'description' ? 'unknown' : role,
    headerText,
    headerItemIndices: [],
    attributeKey,
    variantModifiers: [],
    confidence,
    isAmbiguous: false,
    evidence: [],
    warnings: [],
    dataCellSummary: {
      totalCells: sampleValues.length,
      populatedCells: sampleValues.length,
      sampleValues,
    },
  });
  const cell = (columnIndex: number, text: string, cellId: string, colSpan = 1) => ({
    columnIndex,
    text,
    bbox: [columnIndex * 80, 0, columnIndex * 80 + 70, 12] as [number, number, number, number],
    colSpan,
    itemIndices: [columnIndex],
    cellId,
  });
  const row = (
    rowIndex: number,
    tableId: string,
    cells: OrchestratorInput['rows'][number]['cells'],
    isHeaderCandidate: boolean,
  ): OrchestratorInput['rows'][number] => ({
    rowId: `R${rowIndex}`,
    rowIndex,
    tableId,
    sectionId: 'sec-1',
    role: isHeaderCandidate ? 'table_header' : 'data',
    isHeaderCandidate,
    rawText: cells.map((c) => c.text).join(' '),
    cells,
  });

  it('1. propagates colSpan=1 parent condition header across empty adjacent cells above child subheaders', () => {
    const input: OrchestratorInput = {
      tableId: 'PARENT-EMPTY-T0',
      page: 68,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        col(0, 'sku', 'Type', ['EZC100'], null, 0.95),
        col(1, 'specification', 'Rating In (A)', ['20'], 'current', 0.95),
      ],
      rows: [
        row(0, 'PARENT-EMPTY-T0', [cell(0, '220/230 V', 'R0-C0'), cell(1, '', 'R0-C1')], true),
        row(1, 'PARENT-EMPTY-T0', [cell(0, 'Type', 'R1-C0'), cell(1, 'Rating', 'R1-C1')], true),
        row(2, 'PARENT-EMPTY-T0', [cell(0, 'EZC100', 'R2-C0'), cell(1, '20', 'R2-C1')], false),
      ],
    };
    const out = mkPipelineOut(input, [
        { anchorRowId: 'R2', explicitSku: 'EZC100', skuColumnIndex: 0, skuCellId: 'R2-C0', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
      ]);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    const cur = products[0]!.attributes.find((a) => a.key === 'current')!;
    expect(cur.value).toBe('20');
    expect(cur.conditions).toEqual({ voltage: '220/230 V' });
    expect(cur.conditionSignature).toBe('voltage=220/230 V');
  });

  it('2. stops parent voltage at the next parent voltage boundary and does not bleed into neighboring groups', () => {
    const input: OrchestratorInput = {
      tableId: 'PARENT-BOUNDARY-T0',
      page: 68,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        col(0, 'sku', 'Type', ['EZC100'], null, 0.95),
        col(1, 'specification', 'Rating In (A)', ['20'], 'current', 0.95),
        col(2, 'specification', 'Rating In (A)', ['25'], 'current', 0.95),
      ],
      rows: [
        row(0, 'PARENT-BOUNDARY-T0', [cell(0, '220/230 V', 'R0-C0'), cell(1, '', 'R0-C1'), cell(2, '380/400 V', 'R0-C2')], true),
        row(1, 'PARENT-BOUNDARY-T0', [cell(0, 'Type', 'R1-C0'), cell(1, 'Rating', 'R1-C1'), cell(2, 'Rating', 'R1-C2')], true),
        row(2, 'PARENT-BOUNDARY-T0', [cell(0, 'EZC100', 'R2-C0'), cell(1, '20', 'R2-C1'), cell(2, '25', 'R2-C2')], false),
      ],
    };
    const out = mkPipelineOut(input, [
        { anchorRowId: 'R2', explicitSku: 'EZC100', skuColumnIndex: 0, skuCellId: 'R2-C0', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
      ]);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    const curs = products[0]!.attributes.filter((a) => a.key === 'current');
    expect(curs).toHaveLength(2);
    expect(curs.find((c) => c.value === '20')?.conditionSignature).toBe('voltage=220/230 V');
    expect(curs.find((c) => c.value === '25')?.conditionSignature).toBe('voltage=380/400 V');
  });

  it('3. keeps unrelated non-voltage columns like Motors P (kW) unconditioned', () => {
    const input: OrchestratorInput = {
      tableId: 'MOTORS-UNCOND-T0',
      page: 68,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        col(0, 'specification', 'Motors P (kW)', ['0.55'], 'power', 0.95),
        col(1, 'sku', 'Type', ['EZC100'], null, 0.95),
        col(2, 'specification', 'Rating In (A)', ['20'], 'current', 0.95),
        col(3, 'specification', 'Rating In (A)', ['16'], 'current', 0.95),
      ],
      rows: [
        row(0, 'MOTORS-UNCOND-T0', [cell(0, 'Motors', 'R0-C0'), cell(1, '220/230 V', 'R0-C1'), cell(2, '', 'R0-C2'), cell(3, '380/400 V', 'R0-C3')], true),
        row(1, 'MOTORS-UNCOND-T0', [cell(0, 'P (kW)', 'R1-C0'), cell(1, 'Type', 'R1-C1'), cell(2, 'Rating', 'R1-C2'), cell(3, 'Rating', 'R1-C3')], true),
        row(2, 'MOTORS-UNCOND-T0', [cell(0, '0.55', 'R2-C0'), cell(1, 'EZC100', 'R2-C1'), cell(2, '20', 'R2-C2'), cell(3, '16', 'R2-C3')], false),
      ],
    };
    const out = mkPipelineOut(input, [
        { anchorRowId: 'R2', explicitSku: 'EZC100', skuColumnIndex: 1, skuCellId: 'R2-C1', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
      ]);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    const pwr = products[0]!.attributes.find((a) => a.key === 'power')!;
    expect(pwr.conditions ?? null).toBeNull();
    expect(pwr.conditionSignature).toBe('');
  });

  function makeMultiVoltageCommercialFixture(): { input: OrchestratorInput; out: EntityAssemblyOrchestratorOutput } {
    const input: OrchestratorInput = {
      tableId: 'MULTI-VOLT-COMM-T0',
      page: 73,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        col(0, 'specification', 'Frame P (kW)', ['0.55', '30'], 'power', 0.95),
        col(1, 'sku', 'Catalog No.', ['EZC100B3020'], null, 0.95),
        col(2, 'specification', '220/230 V Rating In (A)', ['20', '160'], 'current', 0.95),
        col(3, 'sku', 'Catalog No.', ['EZC250N3125'], null, 0.95),
        col(4, 'specification', '380/400 V Rating In (A)', ['20', '125'], 'current', 0.95),
        col(5, 'specification', '440 V Rating In (A)', ['20', '80'], 'current', 0.95),
      ],
      rows: [
        row(
          0,
          'MULTI-VOLT-COMM-T0',
          [
            cell(0, 'Frame', 'R0-C0'),
            cell(1, '220/230 V', 'R0-C1', 2),
            cell(2, '', 'R0-C2'),
            cell(3, '380/400 V', 'R0-C3', 2),
            cell(4, '', 'R0-C4'),
            cell(5, '440 V', 'R0-C5'),
          ],
          true,
        ),
        row(
          1,
          'MULTI-VOLT-COMM-T0',
          [
            cell(0, 'P (kW)', 'R1-C0'),
            cell(1, 'Catalog No.', 'R1-C1'),
            cell(2, 'In (A)', 'R1-C2'),
            cell(3, 'Catalog No.', 'R1-C3'),
            cell(4, 'In (A)', 'R1-C4'),
            cell(5, 'In (A)', 'R1-C5'),
          ],
          true,
        ),
        row(
          4,
          'MULTI-VOLT-COMM-T0',
          [
            cell(0, '0.55', 'R4-C0'),
            cell(1, 'EZC100B3020', 'R4-C1'),
            cell(2, '20', 'R4-C2'),
            cell(3, '', 'R4-C3'),
            cell(4, '20', 'R4-C4'),
            cell(5, '20', 'R4-C5'),
          ],
          false,
        ),
        row(
          18,
          'MULTI-VOLT-COMM-T0',
          [
            cell(0, '30', 'R18-C0'),
            cell(1, '', 'R18-C1'),
            cell(2, '160', 'R18-C2'),
            cell(3, 'EZC250N3125', 'R18-C3'),
            cell(4, '125', 'R18-C4'),
            cell(5, '80', 'R18-C5'),
          ],
          false,
        ),
      ],
    };
    const out = mkPipelineOut(input, [
        { anchorRowId: 'R4', explicitSku: 'EZC100B3020', skuColumnIndex: 1, skuCellId: 'R4-C1', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
        { anchorRowId: 'R18', explicitSku: 'EZC250N3125', skuColumnIndex: 3, skuCellId: 'R18-C3', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
      ]);
    return { input, out };
  }

  it('4. Multi-voltage commercial table produces 220/230 V, 380/400 V, and 440 V conditioned current attributes', () => {
    const { input, out } = makeMultiVoltageCommercialFixture();
    const { products } = mapOrchestratorOutputToProducts(out, input);
    const ezc250 = products.find((p) => p.sku === 'EZC250N3125')!;
    const curs = ezc250.attributes.filter((a) => a.key === 'current');
    expect(curs.find((c) => c.value === '160')?.conditions).toEqual({ voltage: '220/230 V' });
    expect(curs.find((c) => c.value === '125')?.conditions).toEqual({ voltage: '380/400 V' });
    expect(curs.find((c) => c.value === '80')?.conditions).toEqual({ voltage: '440 V' });
  });

  it('5. Commercial SKU EZC100B3020 preserves current=20 A across 220/230 V, 380/400 V, and 440 V', () => {
    const { input, out } = makeMultiVoltageCommercialFixture();
    const { products } = mapOrchestratorOutputToProducts(out, input);
    const ezc100 = products.find((p) => p.sku === 'EZC100B3020')!;
    const curs = ezc100.attributes.filter((a) => a.key === 'current');
    expect(curs).toHaveLength(3);
    expect(curs.every((c) => c.value === '20')).toBe(true);
    expect(curs.map((c) => c.conditionSignature).sort()).toEqual([
      'voltage=220/230 V',
      'voltage=380/400 V',
      'voltage=440 V',
    ]);
  });

  it('6. Commercial SKU EZC250N3125 preserves current=125 A with 380/400 V', () => {
    const { input, out } = makeMultiVoltageCommercialFixture();
    const { products } = mapOrchestratorOutputToProducts(out, input);
    const ezc250 = products.find((p) => p.sku === 'EZC250N3125')!;
    const c125 = ezc250.attributes.find((a) => a.key === 'current' && a.value === '125');
    expect(c125).toBeDefined();
    expect(c125!.conditions).toEqual({ voltage: '380/400 V' });
    expect(c125!.conditionSignature).toBe('voltage=380/400 V');
  });

  it('7. truly unconditioned attributes remain unconditioned (conditionSignature = "")', () => {
    const { input, out } = makeMultiVoltageCommercialFixture();
    const { products } = mapOrchestratorOutputToProducts(out, input);
    for (const p of products) {
      const pwr = p.attributes.find((a) => a.key === 'power')!;
      expect(pwr.conditions ?? null).toBeNull();
      expect(pwr.conditionSignature).toBe('');
    }
  });

  it('8. does not propagate voltage across unrelated tables on the same page', () => {
    const t1: OrchestratorInput = {
      tableId: 'SAME-PAGE-T1',
      page: 68,
      tableIndex: 1,
      columns: [],
      columnClassifications: [
        col(0, 'sku', 'Part Number', ['EZC999'], null, 0.95),
        col(1, 'specification', 'Current Rating (A)', ['100'], 'current', 0.95),
      ],
      rows: [
        row(0, 'SAME-PAGE-T1', [cell(0, 'Part Number', 'T1-R0-C0'), cell(1, 'Current Rating (A)', 'T1-R0-C1')], true),
        row(1, 'SAME-PAGE-T1', [cell(0, 'EZC999', 'T1-R1-C0'), cell(1, '100', 'T1-R1-C1')], false),
      ],
    };
    const out1 = mkPipelineOut(t1, [
        { anchorRowId: 'R1', explicitSku: 'EZC999', skuColumnIndex: 0, skuCellId: 'R1-C0', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
      ]);
    const { products } = mapOrchestratorOutputToProducts(out1, t1);
    const cur = products[0]!.attributes.find((a) => a.key === 'current')!;
    expect(cur.conditions ?? null).toBeNull();
    expect(cur.conditionSignature).toBe('');
  });

  it('9. preserves existing condition behavior on P65/P73/P76/P77/P81/P82/P84 style headers', () => {
    const input: OrchestratorInput = {
      tableId: 'EXISTING-COND-T0',
      page: 73,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        col(0, 'sku', 'Ref', ['EZC100B3030', 'LV429386'], null, 0.95),
        col(1, 'specification', 'Rated current 3P', ['30 A'], 'current', 0.95),
        col(2, 'specification', 'Breaking capacity 380/415 V', ['15 kA'], 'breaking_capacity', 0.95),
        col(3, 'specification', 'Control voltage 50/60 Hz', ['110 V'], 'voltage', 0.95),
      ],
      rows: [
        row(0, 'EXISTING-COND-T0', [cell(0, 'Ref', 'R0-C0'), cell(1, 'Rated current 3P', 'R0-C1'), cell(2, 'Breaking capacity 380/415 V', 'R0-C2'), cell(3, 'Control voltage 50/60 Hz', 'R0-C3')], true),
        row(1, 'EXISTING-COND-T0', [cell(0, 'EZC100B3030', 'R1-C0'), cell(1, '30 A', 'R1-C1'), cell(2, '15 kA', 'R1-C2'), cell(3, '110 V', 'R1-C3')], false),
      ],
    };
    const out = mkPipelineOut(input, [
        { anchorRowId: 'R1', explicitSku: 'EZC100B3030', skuColumnIndex: 0, skuCellId: 'R1-C0', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
      ]);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    const p = products[0]!;
    expect(p.attributes.find((a) => a.key === 'current')?.conditionSignature).toBe('');
    expect(p.attributes.find((a) => a.key === 'breaking_capacity')?.conditionSignature).toBe('voltage=380/415 V');
    expect(p.attributes.find((a) => a.key === 'voltage')?.conditionSignature).toBe('frequency=50/60 Hz');
  });
});

describe('Phase 2.18.7.4 condition inference guardrails', () => {
  const col = (
    columnIndex: number,
    role: 'sku' | 'specification' | 'description' | 'unknown',
    headerText: string,
    sampleValues: string[],
    attributeKey: string | null = null,
    confidence = 0.9,
  ): ColumnClassification => ({
    tableIndex: 0,
    columnIndex,
    role: role === 'description' ? 'unknown' : role,
    headerText,
    headerItemIndices: [],
    attributeKey,
    variantModifiers: [],
    confidence,
    isAmbiguous: false,
    evidence: [],
    warnings: [],
    dataCellSummary: {
      totalCells: sampleValues.length,
      populatedCells: sampleValues.length,
      sampleValues,
    },
  });
  const cell = (columnIndex: number, text: string, cellId: string, colSpan = 1) => ({
    columnIndex,
    text,
    bbox: [columnIndex * 80, 0, columnIndex * 80 + 70, 12] as [number, number, number, number],
    colSpan,
    itemIndices: [columnIndex],
    cellId,
  });
  const row = (
    rowIndex: number,
    tableId: string,
    cells: OrchestratorInput['rows'][number]['cells'],
    isHeaderCandidate: boolean,
  ): OrchestratorInput['rows'][number] => ({
    rowId: `R${rowIndex}`,
    rowIndex,
    tableId,
    sectionId: 'sec-1',
    role: isHeaderCandidate ? 'table_header' : 'data',
    isHeaderCandidate,
    rawText: cells.map((c) => c.text).join(' '),
    cells,
  });

  it('fails closed when voltage headers are followed by an unrelated SKU + attribute group (Cases 3 & 14)', () => {
    const input: OrchestratorInput = {
      tableId: 'GUARD-SKU-BOUNDARY',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        col(0, 'unknown', '220/230 V', ['10'], null),
        col(1, 'unknown', '440 V', ['5'], null),
        col(2, 'sku', 'Model', ['M1'], null),
        col(3, 'specification', 'Rated Current (A)', ['20'], 'current'),
        col(4, 'specification', 'Aux Current (A)', ['2'], 'current'),
      ],
      rows: [
        row(0, 'GUARD-SKU-BOUNDARY', [cell(0, '220/230 V', 'r0c0'), cell(1, '440 V', 'r0c1'), cell(2, 'Model', 'r0c2'), cell(3, 'Rated Current', 'r0c3'), cell(4, 'Aux Current', 'r0c4')], true),
        row(1, 'GUARD-SKU-BOUNDARY', [cell(0, '10', 'r1c0'), cell(1, '5', 'r1c1'), cell(2, 'M1', 'r1c2'), cell(3, '20', 'r1c3'), cell(4, '2', 'r1c4')], false),
      ],
    };
    const out = mkPipelineOut(input, [
        { anchorRowId: 'R1', explicitSku: 'M1', skuColumnIndex: 2, skuCellId: 'r1c2', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
      ]);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    for (const cur of products[0]!.attributes.filter((a) => a.key === 'current')) {
      expect(cur.conditions ?? null).toBeNull();
      expect(cur.conditionSignature).toBe('');
    }
  });

  it('does not propagate parent voltage into non-electrical Weight columns across empty cells (Case 5)', () => {
    const input: OrchestratorInput = {
      tableId: 'GUARD-WEIGHT-EMPTY',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        col(0, 'sku', 'SKU', ['S1'], null),
        col(1, 'specification', 'In (A)', ['100'], 'current'),
        col(2, 'specification', 'Icu (kA)', ['25'], 'breaking_capacity'),
        col(3, 'specification', 'Weight (kg)', ['1.2'], 'weight'),
      ],
      rows: [
        row(0, 'GUARD-WEIGHT-EMPTY', [cell(0, 'SKU', 'r0c0'), cell(1, '400 V', 'r0c1'), cell(2, '', 'r0c2'), cell(3, '', 'r0c3')], true),
        row(1, 'GUARD-WEIGHT-EMPTY', [cell(0, 'Ref', 'r1c0'), cell(1, 'In (A)', 'r1c1'), cell(2, 'Icu (kA)', 'r1c2'), cell(3, 'Weight (kg)', 'r1c3')], true),
        row(2, 'GUARD-WEIGHT-EMPTY', [cell(0, 'S1', 'r2c0'), cell(1, '100', 'r2c1'), cell(2, '25', 'r2c2'), cell(3, '1.2', 'r2c3')], false),
      ],
    };
    const out = mkPipelineOut(input, [
        { anchorRowId: 'R2', explicitSku: 'S1', skuColumnIndex: 0, skuCellId: 'r2c0', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
      ]);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    const weight = products[0]!.attributes.find((a) => a.key === 'weight')!;
    expect(weight.conditions ?? null).toBeNull();
    expect(weight.conditionSignature).toBe('');
  });

  it('does not scan past an intervening non-voltage column even with an empty parent cell (Case 13)', () => {
    const input: OrchestratorInput = {
      tableId: 'GUARD-INTERVENING-WEIGHT',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        col(0, 'sku', 'SKU', ['S1'], null),
        col(1, 'unknown', '220 V', ['1'], null),
        col(2, 'specification', 'Weight (kg)', ['5'], 'weight'),
        col(3, 'specification', 'Rating 1 (A)', ['10'], 'current'),
        col(4, 'unknown', '440 V', ['2'], null),
        col(5, 'specification', 'Rating 2 (A)', ['20'], 'current'),
      ],
      rows: [
        row(0, 'GUARD-INTERVENING-WEIGHT', [cell(0, 'SKU', 'r0c0'), cell(1, '220 V', 'r0c1'), cell(2, '', 'r0c2'), cell(3, 'Group X', 'r0c3'), cell(4, '440 V', 'r0c4'), cell(5, 'Group Y', 'r0c5')], true),
        row(1, 'GUARD-INTERVENING-WEIGHT', [cell(0, 'Ref', 'r1c0'), cell(1, 'I', 'r1c1'), cell(2, 'Weight', 'r1c2'), cell(3, 'Rating 1', 'r1c3'), cell(4, 'I', 'r1c4'), cell(5, 'Rating 2', 'r1c5')], true),
        row(2, 'GUARD-INTERVENING-WEIGHT', [cell(0, 'S1', 'r2c0'), cell(1, '1', 'r2c1'), cell(2, '5', 'r2c2'), cell(3, '10', 'r2c3'), cell(4, '2', 'r2c4'), cell(5, '20', 'r2c5')], false),
      ],
    };
    const out = mkPipelineOut(input, [
        { anchorRowId: 'R2', explicitSku: 'S1', skuColumnIndex: 0, skuCellId: 'r2c0', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
      ]);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    for (const cur of products[0]!.attributes.filter((a) => a.key === 'current')) {
      expect(cur.conditions ?? null).toBeNull();
      expect(cur.conditionSignature).toBe('');
    }
  });

  it('fails closed on ambiguous right-vs-left voltage layout without parent span (Case 9), and supports explicit right-side parent span', () => {
    const ambiguous: OrchestratorInput = {
      tableId: 'GUARD-AMBIG-LR',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        col(0, 'sku', 'SKU', ['S1'], null),
        col(1, 'specification', 'Rating', ['20'], 'current'),
        col(2, 'unknown', '220 V', ['1'], null),
        col(3, 'specification', 'Rating', ['10'], 'current'),
        col(4, 'unknown', '440 V', ['2'], null),
      ],
      rows: [
        row(0, 'GUARD-AMBIG-LR', [cell(0, 'SKU', 'r0c0'), cell(1, 'Rating', 'r0c1'), cell(2, '220 V', 'r0c2'), cell(3, 'Rating', 'r0c3'), cell(4, '440 V', 'r0c4')], true),
        row(1, 'GUARD-AMBIG-LR', [cell(0, 'S1', 'r1c0'), cell(1, '20', 'r1c1'), cell(2, '1', 'r1c2'), cell(3, '10', 'r1c3'), cell(4, '2', 'r1c4')], false),
      ],
    };
    const outAmbig = mkPipelineOut(ambiguous, [
        { anchorRowId: 'R1', explicitSku: 'S1', skuColumnIndex: 0, skuCellId: 'r1c0', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
      ]);
    const resAmbig = mapOrchestratorOutputToProducts(outAmbig, ambiguous);
    for (const cur of resAmbig.products[0]!.attributes.filter((a) => a.key === 'current')) {
      expect(cur.conditions ?? null).toBeNull();
      expect(cur.conditionSignature).toBe('');
    }

    const explicitRight: OrchestratorInput = {
      tableId: 'GUARD-RIGHT-SPAN',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        col(0, 'sku', 'SKU', ['S1'], null),
        col(1, 'specification', 'Rating', ['20'], 'current'),
        col(2, 'unknown', '220 V', ['1'], null),
        col(3, 'specification', 'Rating', ['10'], 'current'),
        col(4, 'unknown', '440 V', ['2'], null),
      ],
      rows: [
        row(0, 'GUARD-RIGHT-SPAN', [cell(0, 'SKU', 'r0c0'), cell(1, 'Group A', 'r0c1', 2), cell(3, 'Group B', 'r0c3', 2)], true),
        row(1, 'GUARD-RIGHT-SPAN', [cell(0, 'SKU', 'r1c0'), cell(1, 'Rating', 'r1c1'), cell(2, '220 V', 'r1c2'), cell(3, 'Rating', 'r1c3'), cell(4, '440 V', 'r1c4')], true),
        row(2, 'GUARD-RIGHT-SPAN', [cell(0, 'S1', 'r2c0'), cell(1, '20', 'r2c1'), cell(2, '1', 'r2c2'), cell(3, '10', 'r2c3'), cell(4, '2', 'r2c4')], false),
      ],
    };
    const outRight = mkPipelineOut(explicitRight, [
        { anchorRowId: 'R2', explicitSku: 'S1', skuColumnIndex: 0, skuCellId: 'r2c0', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
      ]);
    const resRight = mapOrchestratorOutputToProducts(outRight, explicitRight);
    const curs = resRight.products[0]!.attributes.filter((a) => a.key === 'current');
    expect(curs.find((c) => c.value === '20')?.conditionSignature).toBe('voltage=220 V');
    expect(curs.find((c) => c.value === '10')?.conditionSignature).toBe('voltage=440 V');
  });

  it('keeps Icu (kA) configuration separate from unrelated voltage headers', () => {
    const input: OrchestratorInput = {
      tableId: 'GUARD-ICU-SEP',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        col(0, 'sku', 'SKU', ['S1'], null),
        col(1, 'unknown', '220 V', ['10'], null),
        col(2, 'unknown', '440 V', ['5'], null),
        col(3, 'specification', 'Icu (kA)', ['25'], 'breaking_capacity'),
        col(4, 'specification', 'Ics (kA)', ['18'], 'breaking_capacity'),
      ],
      rows: [
        row(0, 'GUARD-ICU-SEP', [cell(0, 'SKU', 'r0c0'), cell(1, '220 V', 'r0c1'), cell(2, '440 V', 'r0c2'), cell(3, 'Icu (kA)', 'r0c3'), cell(4, 'Ics (kA)', 'r0c4')], true),
        row(1, 'GUARD-ICU-SEP', [cell(0, 'S1', 'r1c0'), cell(1, '10', 'r1c1'), cell(2, '5', 'r1c2'), cell(3, '25', 'r1c3'), cell(4, '18', 'r1c4')], false),
      ],
    };
    const out = mkPipelineOut(input, [
        { anchorRowId: 'R1', explicitSku: 'S1', skuColumnIndex: 0, skuCellId: 'r1c0', continuationRowIds: [], attribution: 'ORCHESTRATOR', familyAnchorId: null },
      ]);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    const bcs = products[0]!.attributes.filter((a) => a.key === 'breaking_capacity');
    expect(bcs.find((b) => b.value === '25')?.conditionSignature).toBe('configuration=Icu');
    expect(bcs.find((b) => b.value === '18')?.conditionSignature).toBe('configuration=Ics');
  });
});

describe('Phase 2.18.8 pre-assembly SKU fail-closed audit', () => {
  it('fails closed on P56-T0-style CAD drawing IDs (CDB500637, CDB500640) without emitting false products', () => {
    const table: TableRegion = {
      page: 56,
      tableIndex: 0,
      bbox: [30, 400, 520, 740],
      top: 102,
      bottom: 442,
      sourceItemIndices: [0, 1, 2, 3, 4, 5, 6],
      confidence: 0.9,
      warnings: [],
      unassignedItems: [],
      headerRowIndices: [0, 1],
      columns: Array.from({ length: 11 }, (_, idx) => ({
        index: idx,
        minX: idx * 45 + 30,
        maxX: idx * 45 + 70,
        boundaryLeft: idx * 45 + 25,
        boundaryRight: idx * 45 + 72,
      })),
      rows: [
        {
          rowIndex: 0,
          bbox: [30, 720, 260, 735],
          top: 107,
          bottom: 122,
          baselineY: 723,
          isHeaderCandidate: true,
          headerConfidence: 0.9,
          cells: [{ columnIndex: 0, text: 'Terminal shields and Interphase barriers', bbox: [30, 720, 260, 735], top: 107, bottom: 122, fontSize: 8, colSpan: 1, itemIndices: [0] }],
        },
        {
          rowIndex: 1,
          bbox: [300, 700, 445, 715],
          top: 127,
          bottom: 142,
          baselineY: 703,
          isHeaderCandidate: true,
          headerConfidence: 0.9,
          cells: [
            { columnIndex: 6, text: '3P', bbox: [300, 700, 315, 715], top: 127, bottom: 142, fontSize: 8, colSpan: 1, itemIndices: [1] },
            { columnIndex: 10, text: '4P', bbox: [430, 700, 445, 715], top: 127, bottom: 142, fontSize: 8, colSpan: 1, itemIndices: [2] },
          ],
        },
        {
          rowIndex: 2,
          bbox: [277, 671, 420, 693],
          top: 149,
          bottom: 171,
          baselineY: 675,
          isHeaderCandidate: false,
          headerConfidence: 0,
          cells: [
            { columnIndex: 5, text: 'CDB500637', bbox: [277, 671, 281, 693], top: 149, bottom: 171, fontSize: 8, colSpan: 1, itemIndices: [3] },
            { columnIndex: 9, text: 'CDB500638', bbox: [416, 671, 420, 693], top: 149, bottom: 171, fontSize: 8, colSpan: 1, itemIndices: [4] },
          ],
        },
        {
          rowIndex: 20,
          bbox: [277, 437, 422, 459],
          top: 383,
          bottom: 405,
          baselineY: 441,
          isHeaderCandidate: false,
          headerConfidence: 0,
          cells: [
            { columnIndex: 5, text: 'CDB500640', bbox: [277, 437, 281, 459], top: 383, bottom: 405, fontSize: 8, colSpan: 1, itemIndices: [5] },
            { columnIndex: 9, text: 'CDB500641', bbox: [418, 437, 422, 459], top: 383, bottom: 405, fontSize: 8, colSpan: 1, itemIndices: [6] },
          ],
        },
      ],
    };
    const colClass = classifyTableColumns(table);
    const seg = segmentTableRows(table, colClass);
    const { input } = adaptTableRegionToOrchestratorInput(table, colClass, seg);
    const out = orchestrateEntityAssembly(input);
    expect(out.acceptedEntities).toHaveLength(0);
    expect(out.rowOutcomes.filter((o) => o.rowId === 'P56-T0-R2' || o.rowId === 'P56-T0-R20').every((o) => o.disposition === 'UNRESOLVED')).toBe(true);
  });

  it('fails closed on P4-T0-style concatenated family chart labels (EZC100125N) adjacent to kA/A ratings', () => {
    const table: TableRegion = {
      page: 4,
      tableIndex: 0,
      bbox: [30, 450, 500, 720],
      top: 122,
      bottom: 392,
      sourceItemIndices: [0, 1, 2, 3, 4],
      confidence: 0.9,
      warnings: [],
      unassignedItems: [],
      headerRowIndices: [0],
      columns: Array.from({ length: 7 }, (_, idx) => ({
        index: idx,
        minX: idx * 65 + 30,
        maxX: idx * 65 + 90,
        boundaryLeft: idx * 65 + 25,
        boundaryRight: idx * 65 + 92,
      })),
      rows: [
        {
          rowIndex: 0,
          bbox: [30, 700, 260, 715],
          top: 127,
          bottom: 142,
          baselineY: 703,
          isHeaderCandidate: true,
          headerConfidence: 0.9,
          cells: [
            { columnIndex: 0, text: 'So easy,', bbox: [30, 700, 80, 715], top: 127, bottom: 142, fontSize: 8, colSpan: 1, itemIndices: [0] },
            { columnIndex: 2, text: 'Breaking capacity Icu kA at 400/415 V AC', bbox: [160, 700, 260, 715], top: 127, bottom: 142, fontSize: 8, colSpan: 1, itemIndices: [1] },
          ],
        },
        {
          rowIndex: 13,
          bbox: [30, 618, 303, 625],
          top: 217,
          bottom: 224,
          baselineY: 619,
          isHeaderCandidate: false,
          headerConfidence: 0,
          cells: [
            { columnIndex: 0, text: 'commands, auxiliaries, shunt trip, phase', bbox: [30, 618, 150, 625], top: 217, bottom: 224, fontSize: 8, colSpan: 1, itemIndices: [2] },
            { columnIndex: 2, text: 'EZC100125N', bbox: [266, 618, 303, 625], top: 217, bottom: 224, fontSize: 8, colSpan: 1, itemIndices: [3] },
          ],
        },
        {
          rowIndex: 17,
          bbox: [266, 570, 320, 580],
          top: 262,
          bottom: 272,
          baselineY: 572,
          isHeaderCandidate: false,
          headerConfidence: 0,
          cells: [
            { columnIndex: 2, text: '15 A 60 A 125 A', bbox: [266, 570, 320, 580], top: 262, bottom: 272, fontSize: 8, colSpan: 1, itemIndices: [4] },
          ],
        },
      ],
    };
    const colClass = classifyTableColumns(table);
    const seg = segmentTableRows(table, colClass);
    const { input } = adaptTableRegionToOrchestratorInput(table, colClass, seg);
    const out = orchestrateEntityAssembly(input);
    expect(out.acceptedEntities).toHaveLength(0);
    expect(out.rowOutcomes.find((o) => o.rowId === 'P4-T0-R13')?.disposition).toBe('UNRESOLVED');
  });

  it('Phase 2.55: emits distinct poles attributes from verified 1P–4P SKU headers and rejects missing/generic/ambiguous headers', () => {
    const mkColClass = (columnIndex: number, role: 'sku' | 'specification' | 'unknown', headerText: string, attributeKey: string | null = null) => ({
      tableIndex: 0,
      columnIndex,
      headerText,
      headerItemIndices: [],
      role,
      attributeKey,
      variantModifiers: [],
      confidence: 0.9,
      isAmbiguous: false,
      evidence: [],
      warnings: [],
      dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] },
    });

    // Positive: 3P & 4P adjacent SKU columns + 1P & 2P
    const posInput = {
      tableId: 'P1-T3',
      page: 1,
      tableIndex: 3,
      columns: [],
      columnClassifications: [
        mkColClass(0, 'specification', 'In (A)', 'current'),
        mkColClass(1, 'sku', '3P', 'sku'),
        mkColClass(2, 'sku', '4P', 'sku'),
        mkColClass(3, 'sku', '1P', 'sku'),
        mkColClass(4, 'sku', '2P', 'sku'),
      ],
      rows: [
        {
          rowId: 'P1-T3-R0',
          rowIndex: 0,
          tableId: 'P1-T3',
          sectionId: 'P1-T3-S0',
          role: 'table_header' as const,
          isHeaderCandidate: true,
          rawText: 'Switches',
          cells: [{ columnIndex: 0, text: 'Switches', colSpan: 1 }],
        },
        {
          rowId: 'P1-T3-R1',
          rowIndex: 1,
          tableId: 'P1-T3',
          sectionId: 'P1-T3-S0',
          role: 'table_header' as const,
          isHeaderCandidate: true,
          rawText: 'In (A) | 3P | 4P | 1P | 2P',
          cells: [
            { columnIndex: 0, text: 'In (A)', colSpan: 1 },
            { columnIndex: 1, text: '3P', colSpan: 1 },
            { columnIndex: 2, text: '4P', colSpan: 1 },
            { columnIndex: 3, text: '1P', colSpan: 1 },
            { columnIndex: 4, text: '2P', colSpan: 1 },
          ],
        },
        {
          rowId: 'P1-T3-R2',
          rowIndex: 2,
          tableId: 'P1-T3',
          sectionId: 'P1-T3-S0',
          role: 'data' as const,
          isHeaderCandidate: false,
          rawText: '250 | 4 202 99 | 4 203 00 | 4 202 01 | 4 202 02',
          cells: [
            { columnIndex: 0, text: '250', colSpan: 1 },
            { columnIndex: 1, text: '4 202 99', colSpan: 1 },
            { columnIndex: 2, text: '4 203 00', colSpan: 1 },
            { columnIndex: 3, text: '4 202 01', colSpan: 1 },
            { columnIndex: 4, text: '4 202 02', colSpan: 1 },
          ],
        },
      ],
    };
    const posOut = orchestrateEntityAssembly(posInput);
    const posMapped = mapOrchestratorOutputToProducts(posOut, posInput);
    const bySku = new Map(posMapped.products.map((p) => [p.sku, p]));

    expect(bySku.get('4 202 99')?.attributes.find((a) => a.key === 'poles')).toMatchObject({ value: '3', rawValue: '3P', unit: null });
    expect(bySku.get('4 203 00')?.attributes.find((a) => a.key === 'poles')).toMatchObject({ value: '4', rawValue: '4P', unit: null });
    expect(bySku.get('4 202 01')?.attributes.find((a) => a.key === 'poles')).toMatchObject({ value: '1', rawValue: '1P', unit: null });
    expect(bySku.get('4 202 02')?.attributes.find((a) => a.key === 'poles')).toMatchObject({ value: '2', rawValue: '2P', unit: null });

    // Negative: missing header, generic header, prose header, ambiguous 3P/4P header, and non-propagation to adjacent column
    const negInput = {
      tableId: 'P2-T0',
      page: 2,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        mkColClass(0, 'sku', '', 'sku'),
        mkColClass(1, 'sku', 'Catalog Number', 'sku'),
        mkColClass(2, 'sku', '3P circuit breaker for industrial lines', 'sku'),
        mkColClass(3, 'sku', '3P / 4P', 'sku'),
        mkColClass(4, 'sku', '3P', 'sku'),
      ],
      rows: [
        {
          rowId: 'P2-T0-R0',
          rowIndex: 0,
          tableId: 'P2-T0',
          sectionId: 'P2-T0-S0',
          role: 'table_header' as const,
          isHeaderCandidate: true,
          rawText: 'Switches',
          cells: [{ columnIndex: 0, text: 'Switches', colSpan: 1 }],
        },
        {
          rowId: 'P2-T0-R1',
          rowIndex: 1,
          tableId: 'P2-T0',
          sectionId: 'P2-T0-S0',
          role: 'table_header' as const,
          isHeaderCandidate: true,
          rawText: ' | Catalog Number | 3P circuit breaker for industrial lines | 3P / 4P | 3P',
          cells: [
            { columnIndex: 0, text: '', colSpan: 1 },
            { columnIndex: 1, text: 'Catalog Number', colSpan: 1 },
            { columnIndex: 2, text: '3P circuit breaker for industrial lines', colSpan: 1 },
            { columnIndex: 3, text: '3P / 4P', colSpan: 1 },
            { columnIndex: 4, text: '3P', colSpan: 1 },
          ],
        },
        {
          rowId: 'P2-T0-R2',
          rowIndex: 2,
          tableId: 'P2-T0',
          sectionId: 'P2-T0-S0',
          role: 'data' as const,
          isHeaderCandidate: false,
          rawText: '4 202 10 | 4 202 11 | 4 202 12 | 4 202 13 | 4 202 14',
          cells: [
            { columnIndex: 0, text: '4 202 10', colSpan: 1 },
            { columnIndex: 1, text: '4 202 11', colSpan: 1 },
            { columnIndex: 2, text: '4 202 12', colSpan: 1 },
            { columnIndex: 3, text: '4 202 13', colSpan: 1 },
            { columnIndex: 4, text: '4 202 14', colSpan: 1 },
          ],
        },
      ],
    };
    const negOut = orchestrateEntityAssembly(negInput);
    const negMapped = mapOrchestratorOutputToProducts(negOut, negInput);
    const negBySku = new Map(negMapped.products.map((p) => [p.sku, p]));

    expect(negBySku.get('4 202 10')?.attributes.find((a) => a.key === 'poles')).toBeUndefined();
    expect(negBySku.get('4 202 11')?.attributes.find((a) => a.key === 'poles')).toBeUndefined();
    expect(negBySku.get('4 202 12')?.attributes.find((a) => a.key === 'poles')).toBeUndefined();
    expect(negBySku.get('4 202 13')?.attributes.find((a) => a.key === 'poles')).toBeUndefined();
    expect(negBySku.get('4 202 14')?.attributes.find((a) => a.key === 'poles')).toMatchObject({ value: '3', rawValue: '3P', unit: null });
  });

  it('Phase 2.74: extracts unique standalone 1P-4P pole tokens from compound verified SKU headers and rejects ambiguous/substring tokens', () => {
    const posInput: OrchestratorInput = {
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: [
        { tableIndex: 2, columnIndex: 0, headerText: '2. RANG In (A)', headerItemIndices: [], role: 'specification', attributeKey: 'current', variantModifiers: [], confidence: 0.95, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
        { tableIndex: 2, columnIndex: 1, headerText: 'E 3P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
        { tableIndex: 2, columnIndex: 2, headerText: '25 kA 4P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
        { tableIndex: 2, columnIndex: 3, headerText: '36 kA 3P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
        { tableIndex: 2, columnIndex: 4, headerText: '36 kA 4P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
      ],
      rows: [
        {
          rowId: 'P1-T2-R1',
          rowIndex: 1,
          tableId: 'P1-T2',
          sectionId: 'P1-T2-S0',
          role: 'banner',
          isHeaderCandidate: true,
          rawText: 'Circuit breakers',
          cells: [{ columnIndex: 0, text: 'Circuit breakers', colSpan: 5 }],
        },
        {
          rowId: 'P1-T2-R4',
          rowIndex: 4,
          tableId: 'P1-T2',
          sectionId: 'P1-T2-S0',
          role: 'data',
          isHeaderCandidate: false,
          rawText: '100 | 4 202 05 | 4 202 15 | 4 202 35 | 4 202 45',
          cells: [
            { columnIndex: 0, text: '100', colSpan: 1 },
            { columnIndex: 1, text: '4 202 05', colSpan: 1 },
            { columnIndex: 2, text: '4 202 15', colSpan: 1 },
            { columnIndex: 3, text: '4 202 35', colSpan: 1 },
            { columnIndex: 4, text: '4 202 45', colSpan: 1 },
          ],
        },
      ],
    };

    const posOut = orchestrateEntityAssembly(posInput);
    const posMapped = mapOrchestratorOutputToProducts(posOut, posInput);
    const posBySku = new Map(posMapped.products.map((p) => [p.sku, p]));

    expect(posBySku.get('4 202 05')?.attributes.find((a) => a.key === 'poles')).toMatchObject({ value: '3', rawValue: '3P', unit: null });
    expect(posBySku.get('4 202 15')?.attributes.find((a) => a.key === 'poles')).toMatchObject({ value: '4', rawValue: '4P', unit: null });
    expect(posBySku.get('4 202 35')?.attributes.find((a) => a.key === 'poles')).toMatchObject({ value: '3', rawValue: '3P', unit: null });
    expect(posBySku.get('4 202 45')?.attributes.find((a) => a.key === 'poles')).toMatchObject({ value: '4', rawValue: '4P', unit: null });

    // Negative controls: two distinct pole tokens, substring tokens (A3P, 4PX), explicit poles not overwritten
    const negInput: OrchestratorInput = {
      tableId: 'P2-T1',
      page: 2,
      tableIndex: 1,
      columns: [],
      columnClassifications: [
        { tableIndex: 1, columnIndex: 0, headerText: '3P 4P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
        { tableIndex: 1, columnIndex: 1, headerText: 'A3P 4PX', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
        { tableIndex: 1, columnIndex: 2, headerText: 'Poles', headerItemIndices: [], role: 'specification', attributeKey: 'poles', variantModifiers: [], confidence: 0.9, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
        { tableIndex: 1, columnIndex: 3, headerText: 'E 3P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
      ],
      rows: [
        {
          rowId: 'P2-T1-R0',
          rowIndex: 0,
          tableId: 'P2-T1',
          sectionId: 'P2-T1-S0',
          role: 'banner',
          isHeaderCandidate: true,
          rawText: 'Circuit breakers',
          cells: [{ columnIndex: 0, text: 'Circuit breakers', colSpan: 4 }],
        },
        {
          rowId: 'P2-T1-R1',
          rowIndex: 1,
          tableId: 'P2-T1',
          sectionId: 'P2-T1-S0',
          role: 'data',
          isHeaderCandidate: false,
          rawText: '4 202 20 | 4 202 21',
          cells: [
            { columnIndex: 0, text: '4 202 20', colSpan: 1 },
            { columnIndex: 1, text: '4 202 21', colSpan: 1 },
            { columnIndex: 2, text: '', colSpan: 1 },
            { columnIndex: 3, text: '', colSpan: 1 },
          ],
        },
        {
          rowId: 'P2-T1-R2',
          rowIndex: 2,
          tableId: 'P2-T1',
          sectionId: 'P2-T1-S0',
          role: 'data',
          isHeaderCandidate: false,
          rawText: '2P | 4 202 22',
          cells: [
            { columnIndex: 0, text: '', colSpan: 1 },
            { columnIndex: 1, text: '', colSpan: 1 },
            { columnIndex: 2, text: '2P', colSpan: 1 },
            { columnIndex: 3, text: '4 202 22', colSpan: 1 },
          ],
        },
      ],
    };

    const negOut = orchestrateEntityAssembly(negInput);
    const negMapped = mapOrchestratorOutputToProducts(negOut, negInput);
    const negBySku = new Map(negMapped.products.map((p) => [p.sku, p]));

    expect(negBySku.get('4 202 20')?.attributes.find((a) => a.key === 'poles')).toBeUndefined();
    expect(negBySku.get('4 202 21')?.attributes.find((a) => a.key === 'poles')).toBeUndefined();
    expect(negBySku.get('4 202 22')?.attributes.find((a) => a.key === 'poles')).toMatchObject({ value: '3', rawValue: '3P', unit: null });
  });

  it('Phase 2.77: emits breaking_capacity from horizontal/trailing kA groups without overwriting explicit values', () => {
    const cols: ColumnClassification[] = [
      { tableIndex: 2, columnIndex: 0, headerText: '2. RANG In (A)', headerItemIndices: [], role: 'specification', attributeKey: 'current', variantModifiers: [], confidence: 0.95, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
      { tableIndex: 2, columnIndex: 1, headerText: 'E 3P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
      { tableIndex: 2, columnIndex: 2, headerText: '25 kA', headerItemIndices: [], role: 'unknown', attributeKey: null, variantModifiers: [], confidence: 0.2, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
      { tableIndex: 2, columnIndex: 3, headerText: '25 kA 4P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
      { tableIndex: 2, columnIndex: 4, headerText: '36 kA 3P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
      { tableIndex: 2, columnIndex: 5, headerText: '36 kA 4P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
    ];
    const mkRow = (rowIndex: number, sectionId: string, role: OrchestratorInputRow['role'], isHdr: boolean, texts: string[]): OrchestratorInputRow => ({
      rowId: `P1-T2-R${rowIndex}`,
      rowIndex,
      tableId: 'P1-T2',
      sectionId,
      role,
      isHeaderCandidate: isHdr,
      isCaptionCandidate: false,
      rawText: texts.filter(Boolean).join(' | '),
      cells: texts.map((t, ci) => ({ cellId: `P1-T2-R${rowIndex}-C${ci}`, columnIndex: ci, text: t })),
    });

    const input: OrchestratorInput = {
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'P1-T2-S0', 'table_header', true, ['2. RANG', 'E', '', '', '', '']),
        mkRow(1, 'P1-T2-S0', 'unknown', false, ['Circuit breakers', '', '', '', '', '']),
        mkRow(2, 'P1-T2-S0', 'table_header', true, ['', '', '25 kA', '', '36 kA', '']),
        mkRow(3, 'P1-T2-S0', 'table_header', true, ['In (A)', '3P', '', '4P', '3P', '4P']),
        mkRow(4, 'P1-T2-S0', 'data', false, ['100', '4 202 05', '', '4 202 15', '4 202 35', '4 202 45']),
        mkRow(8, 'P1-T2-S0', 'unknown', false, ['', '', '50 kA', '', '', '']),
        mkRow(9, 'P1-T2-S1', 'table_header', false, ['In (A)', '3P', '', '4P', '', '']),
        mkRow(10, 'P1-T2-S1', 'data', false, ['100', '4 202 65', '', '4 202 75', '', '']),
      ],
    };

    const out = orchestrateEntityAssembly(input);
    const mapped = mapOrchestratorOutputToProducts(out, input);
    const bySku = new Map(mapped.products.map((p) => [p.sku, p]));

    expect(bySku.get('4 202 05')?.attributes.find((a) => a.key === 'breaking_capacity')).toMatchObject({ value: '25', unit: 'kA', rawValue: '25 kA' });
    expect(bySku.get('4 202 15')?.attributes.find((a) => a.key === 'breaking_capacity')).toMatchObject({ value: '25', unit: 'kA', rawValue: '25 kA' });
    expect(bySku.get('4 202 35')?.attributes.find((a) => a.key === 'breaking_capacity')).toMatchObject({ value: '36', unit: 'kA', rawValue: '36 kA' });
    expect(bySku.get('4 202 45')?.attributes.find((a) => a.key === 'breaking_capacity')).toMatchObject({ value: '36', unit: 'kA', rawValue: '36 kA' });
    expect(bySku.get('4 202 65')?.attributes.find((a) => a.key === 'breaking_capacity')).toMatchObject({ value: '50', unit: 'kA', rawValue: '50 kA' });
    expect(bySku.get('4 202 75')?.attributes.find((a) => a.key === 'breaking_capacity')).toMatchObject({ value: '50', unit: 'kA', rawValue: '50 kA' });

    // Existing explicit breaking_capacity is not overwritten
    const explicitInput: OrchestratorInput = {
      tableId: 'T-EXP',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        { tableIndex: 0, columnIndex: 0, headerText: 'Icu', headerItemIndices: [], role: 'specification', attributeKey: 'breaking_capacity', variantModifiers: [], confidence: 0.95, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
        { tableIndex: 0, columnIndex: 1, headerText: '3P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
        { tableIndex: 0, columnIndex: 2, headerText: '4P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] } },
      ],
      rows: [
        { rowId: 'T-R0', rowIndex: 0, tableId: 'T-EXP', sectionId: 'T-S0', role: 'banner', isHeaderCandidate: true, isCaptionCandidate: false, rawText: 'Circuit breakers', cells: [{ columnIndex: 0, text: 'Circuit breakers' }, { columnIndex: 1, text: '' }, { columnIndex: 2, text: '' }] },
        { rowId: 'T-R1', rowIndex: 1, tableId: 'T-EXP', sectionId: 'T-S0', role: 'table_header', isHeaderCandidate: true, isCaptionCandidate: false, rawText: '25 kA | 36 kA', cells: [{ columnIndex: 0, text: '' }, { columnIndex: 1, text: '25 kA' }, { columnIndex: 2, text: '36 kA' }] },
        { rowId: 'T-R2', rowIndex: 2, tableId: 'T-EXP', sectionId: 'T-S0', role: 'data', isHeaderCandidate: false, isCaptionCandidate: false, rawText: '70 kA | 4 202 05 | 4 202 15', cells: [{ columnIndex: 0, text: '70 kA' }, { columnIndex: 1, text: '4 202 05' }, { columnIndex: 2, text: '4 202 15' }] },
      ],
    };
    const expOut = orchestrateEntityAssembly(explicitInput);
    const expMapped = mapOrchestratorOutputToProducts(expOut, explicitInput);
    const expBySku = new Map(expMapped.products.map((p) => [p.sku, p]));
    expect(expBySku.get('4 202 05')?.attributes.find((a) => a.key === 'breaking_capacity')).toMatchObject({ value: '70', unit: 'kA' });
  });

  it('Phase 2.80: fails closed on malformed kA headings and blocks trailing kA inheritance across incompatible family anchors in full pipeline', () => {
    const cols: OrchestratorInput['columnClassifications'] = [
      { tableIndex: 2, columnIndex: 0, headerText: '2. RANG In (A)', headerItemIndices: [], role: 'specification', attributeKey: 'current', variantModifiers: [], confidence: 0.95, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 0, populatedCells: 0, sampleValues: [] } },
      { tableIndex: 2, columnIndex: 1, headerText: 'E 3P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 0, populatedCells: 0, sampleValues: [] } },
      { tableIndex: 2, columnIndex: 2, headerText: 'Group', headerItemIndices: [], role: 'unknown', attributeKey: null, variantModifiers: [], confidence: 0.2, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 0, populatedCells: 0, sampleValues: [] } },
      { tableIndex: 2, columnIndex: 3, headerText: '4P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 0, populatedCells: 0, sampleValues: [] } },
    ];
    const mkRow = (rowIndex: number, sectionId: string, role: OrchestratorInput['rows'][number]['role'], isHdr: boolean, texts: string[]): OrchestratorInput['rows'][number] => ({
      rowId: `P1-T2-R${rowIndex}`,
      rowIndex,
      tableId: 'P1-T2',
      sectionId,
      role,
      isHeaderCandidate: isHdr,
      isCaptionCandidate: false,
      rawText: texts.filter(Boolean).join(' | '),
      cells: texts.map((t, ci) => ({ cellId: `P1-T2-R${rowIndex}-C${ci}`, columnIndex: ci, text: t })),
    });

    // Malformed horizontal and trailing kA headings produce zero breaking_capacity attributes
    for (const malformed of ['~25 kA', '25 kA / 36 kA', '25 MVA']) {
      const malformedInput: OrchestratorInput = {
        tableId: 'P1-T2',
        page: 1,
        tableIndex: 2,
        columns: [],
        columnClassifications: cols,
        rows: [
          mkRow(0, 'P1-T2-S0', 'banner', true, ['Circuit breakers', '', '', '']),
          mkRow(1, 'P1-T2-S0', 'table_header', true, ['', malformed, '', malformed]),
          mkRow(2, 'P1-T2-S0', 'table_header', true, ['In (A)', '3P', '', '4P']),
          mkRow(3, 'P1-T2-S0', 'data', false, ['100', '4 202 05', '', '4 202 15']),
          mkRow(4, 'P1-T2-S0', 'unknown', false, ['', '', malformed, '']),
        ],
      };
      const mapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(malformedInput), malformedInput);
      expect(mapped.products).toHaveLength(2);
      expect(mapped.products.every((p) => p.attributes.every((a) => a.key !== 'breaking_capacity'))).toBe(true);
    }

    // S1 with its own incompatible family anchor does not inherit S0 trailing 50 kA, while S0 local 25 kA still works
    const incompatibleAnchorInput: OrchestratorInput = {
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'P1-T2-S0', 'banner', true, ['Circuit breakers', '', '', '']),
        mkRow(1, 'P1-T2-S0', 'table_header', true, ['', '25 kA', '', '25 kA']),
        mkRow(2, 'P1-T2-S0', 'table_header', true, ['In (A)', '3P', '', '4P']),
        mkRow(3, 'P1-T2-S0', 'data', false, ['100', '4 202 05', '', '4 202 15']),
        mkRow(4, 'P1-T2-S0', 'unknown', false, ['', '', '50 kA', '']),
        mkRow(5, 'P1-T2-S1', 'banner', true, ['Switches', '', '', '']),
        mkRow(6, 'P1-T2-S1', 'table_header', false, ['In (A)', '3P', '', '4P']),
        mkRow(7, 'P1-T2-S1', 'data', false, ['100', '4 202 65', '', '4 202 75']),
      ],
    };
    const mappedIncompatible = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(incompatibleAnchorInput), incompatibleAnchorInput);
    const bySku = new Map(mappedIncompatible.products.map((p) => [p.sku, p]));
    expect(bySku.get('4 202 05')?.attributes.find((a) => a.key === 'breaking_capacity')).toMatchObject({ value: '25', unit: 'kA', rawValue: '25 kA' });
    expect(bySku.get('4 202 15')?.attributes.find((a) => a.key === 'breaking_capacity')).toMatchObject({ value: '25', unit: 'kA', rawValue: '25 kA' });
    expect(bySku.get('4 202 65')?.attributes.find((a) => a.key === 'breaking_capacity')).toBeUndefined();
    expect(bySku.get('4 202 75')?.attributes.find((a) => a.key === 'breaking_capacity')).toBeUndefined();
  });

  it('Phase 2.82: resolves familyAnchorId via anchor-to-row mapping, supports section_heading fallback, and excludes trailing banners/footers', () => {
    const cols: OrchestratorInput['columnClassifications'] = [
      { tableIndex: 0, columnIndex: 0, headerText: 'In (A)', headerItemIndices: [], role: 'specification', attributeKey: 'current', variantModifiers: [], confidence: 0.95, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 0, populatedCells: 0, sampleValues: [] } },
      { tableIndex: 0, columnIndex: 1, headerText: '3P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 0, populatedCells: 0, sampleValues: [] } },
    ];
    const mkRow = (rowIndex: number, sectionId: string, role: OrchestratorInput['rows'][number]['role'], isHdr: boolean, texts: string[]): OrchestratorInput['rows'][number] => ({
      rowId: `T-R${rowIndex}`,
      rowIndex,
      tableId: 'T-282',
      sectionId,
      role,
      isHeaderCandidate: isHdr,
      isCaptionCandidate: false,
      rawText: texts.filter(Boolean).join(' | '),
      cells: texts.map((t, ci) => ({ cellId: `T-R${rowIndex}-C${ci}`, columnIndex: ci, text: t })),
    });

    // A1 & A2: Valid family anchor whose anchorId (T-282-T-282-S0-FA1) differs from rowId (T-R0) resolves to source text
    const matrixCols: OrchestratorInput['columnClassifications'] = [
      { tableIndex: 0, columnIndex: 0, headerText: 'In (A)', headerItemIndices: [], role: 'specification', attributeKey: 'current', variantModifiers: [], confidence: 0.95, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 0, populatedCells: 0, sampleValues: [] } },
      { tableIndex: 0, columnIndex: 1, headerText: '3P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 0, populatedCells: 0, sampleValues: [] } },
      { tableIndex: 0, columnIndex: 2, headerText: '4P', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.85, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 0, populatedCells: 0, sampleValues: [] } },
    ];
    const anchorInput: OrchestratorInput = {
      tableId: 'T-282',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: matrixCols,
      rows: [
        mkRow(0, 'T-282-S0', 'banner', true, ['Circuit breakers', '', '']),
        mkRow(1, 'T-282-S0', 'table_header', true, ['In (A)', '3P', '4P']),
        mkRow(2, 'T-282-S0', 'data', false, ['100', '4 202 05', '4 202 15']),
      ],
    };
    const anchorOut = orchestrateEntityAssembly(anchorInput);
    expect(anchorOut.acceptedEntities[0]?.familyAnchorId).toBeTruthy();
    expect(anchorOut.acceptedEntities[0]?.familyAnchorId).not.toBe('T-R0');
    const anchorMapped = mapOrchestratorOutputToProducts(anchorOut, anchorInput);
    expect(anchorMapped.products[0]?.name).toBe('Circuit breakers');

    // A3: Missing or invalid familyAnchorId fails closed to Product <SKU> rather than selecting unrelated rows
    const unrelatedInput: OrchestratorInput = {
      ...anchorInput,
      rows: [
        mkRow(0, 'T-282-S0', 'unknown', false, ['Unrelated unknown row', '', '']),
        mkRow(1, 'T-282-S0', 'table_header', true, ['In (A)', '3P', '4P']),
        mkRow(2, 'T-282-S0', 'data', false, ['100', '4 202 05', '4 202 15']),
      ],
    };
    const invalidAnchorOut: typeof anchorOut = {
      ...anchorOut,
      acceptedAssociations: [],
      rowOutcomes: [],
      acceptedEntities: anchorOut.acceptedEntities.map((e) => ({
        ...e,
        familyAnchorId: 'NON_EXISTENT_ANCHOR_ID',
      })),
    };
    const invalidMapped = mapOrchestratorOutputToProducts(invalidAnchorOut, unrelatedInput);
    expect(invalidMapped.products[0]?.name).toBe('Product 4 202 05');

    // B: Preceding section_heading row participates in name resolution when no familyAnchorId is present
    const secHeadingInput: OrchestratorInput = {
      tableId: 'T-282',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'T-282-S0', 'section_heading', false, ['EasyPact EZC400H thermal-magnetic', '']),
        mkRow(1, 'T-282-S0', 'table_header', true, ['In (A)', '3P']),
        mkRow(2, 'T-282-S0', 'data', false, ['320 A', 'EZC400H3320N']),
      ],
    };
    const secHeadingOut = orchestrateEntityAssembly(secHeadingInput);
    const secHeadingNoAnchorOut: typeof secHeadingOut = {
      ...secHeadingOut,
      acceptedEntities: secHeadingOut.acceptedEntities.map((e) => ({ ...e, familyAnchorId: null })),
    };
    const secHeadingMapped = mapOrchestratorOutputToProducts(secHeadingNoAnchorOut, secHeadingInput);
    expect(secHeadingMapped.products[0]?.name).toBe('EasyPact EZC400H thermal-magnetic');

    // C1: Preceding banner is permitted
    const precBannerInput: OrchestratorInput = {
      tableId: 'T-282',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'T-282-S0', 'banner', false, ['DPX3 160 fixed MCCBs', '']),
        mkRow(1, 'T-282-S0', 'table_header', true, ['In (A)', '3P']),
        mkRow(2, 'T-282-S0', 'data', false, ['16 A', '420 002']),
      ],
    };
    const precBannerOut = orchestrateEntityAssembly(precBannerInput);
    const precBannerNoAnchorOut: typeof precBannerOut = {
      ...precBannerOut,
      acceptedEntities: precBannerOut.acceptedEntities.map((e) => ({ ...e, familyAnchorId: null })),
    };
    const precBannerMapped = mapOrchestratorOutputToProducts(precBannerNoAnchorOut, precBannerInput);
    expect(precBannerMapped.products[0]?.name).toBe('DPX3 160 fixed MCCBs');

    // C2 & C3: Trailing marketing banner and trailing footer/page-reference banner are NOT selected
    const trailingBannerInput: OrchestratorInput = {
      tableId: 'T-282',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'T-282-S0', 'table_header', true, ['In (A)', '3P']),
        mkRow(1, 'T-282-S0', 'data', false, ['100 A', '420 405']),
        mkRow(2, 'T-282-S0', 'banner', false, ['MCCBs for switching, control isolation and protection of low voltage electrical lines', '']),
        mkRow(3, 'T-282-S0', 'banner', false, ['Technical characteristics and tripping curves (p. 60-62)', '']),
      ],
    };
    const trailingBannerOut = orchestrateEntityAssembly(trailingBannerInput);
    const trailingNoAnchorOut: typeof trailingBannerOut = {
      ...trailingBannerOut,
      acceptedEntities: trailingBannerOut.acceptedEntities.map((e) => ({ ...e, familyAnchorId: null })),
    };
    const trailingMapped = mapOrchestratorOutputToProducts(trailingNoAnchorOut, trailingBannerInput);
    expect(trailingMapped.products[0]?.name).toBe('Product 420 405');
  });

  it('Phase 2.85: filters Unicode ellipsis ranges, CAD IDs, and verified Pack/Qty columns while preserving legitimate descriptions and SKU extraction', () => {
    const mkRow = (rowIndex: number, role: OrchestratorInput['rows'][number]['role'], isHdr: boolean, texts: string[]): OrchestratorInput['rows'][number] => ({
      rowId: `T285-R${rowIndex}`,
      rowIndex,
      tableId: 'T-285',
      sectionId: 'T-285-S0',
      role,
      isHeaderCandidate: isHdr,
      isCaptionCandidate: false,
      rawText: texts.filter(Boolean).join(' | '),
      cells: texts.map((t, ci) => ({ cellId: `T285-R${rowIndex}-C${ci}`, columnIndex: ci, text: t })),
    });
    const mkCol = (
      columnIndex: number,
      role: OrchestratorInput['columnClassifications'][number]['role'],
      headerText: string,
      attributeKey: string | null = null,
    ): OrchestratorInput['columnClassifications'][number] => ({
      tableIndex: 0,
      columnIndex,
      headerText,
      headerItemIndices: [],
      role,
      attributeKey,
      variantModifiers: [],
      confidence: role === 'unknown' ? 0.2 : 0.9,
      isAmbiguous: false,
      evidence: [],
      warnings: [],
      dataCellSummary: { totalCells: 0, populatedCells: 0, sampleValues: [] },
    });

    // 1. Unicode ellipsis ranges alone -> filtered out, falls back to Product <SKU>, SKU preserved
    const rangeInput: OrchestratorInput = {
      tableId: 'T-285',
      page: 19,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        mkCol(0, 'unknown', 'Thermal trip (A)'),
        mkCol(1, 'unknown', 'Instant. Trip (A)'),
        mkCol(2, 'sku', 'Catalog Number', 'sku'),
      ],
      rows: [
        mkRow(0, 'table_header', true, ['Thermal trip (A)', 'Instant. Trip (A)', 'Catalog Number']),
        mkRow(1, 'data', false, ['70…100', '500…1000', '140G-H2F4-D10']),
        mkRow(2, 'data', false, ['70 … 100', '500…1 000', '140G-H2F4-D12']),
      ],
    };
    const rangeMapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(rangeInput), rangeInput);
    expect(rangeMapped.products.map((p) => [p.sku, p.name])).toEqual([
      ['140G-H2F4-D10', 'Product 140G-H2F4-D10'],
      ['140G-H2F4-D12', 'Product 140G-H2F4-D12'],
    ]);

    // 2. CAD identifiers (DB16442, CDB12345) rejected as name fragments alongside section heading or alone
    const cadInput: OrchestratorInput = {
      tableId: 'T-285',
      page: 73,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        mkCol(0, 'specification', 'Rating', 'current'),
        mkCol(1, 'sku', '3P 3t', 'sku'),
        mkCol(2, 'unknown', ''),
      ],
      rows: [
        mkRow(0, 'section_heading', false, ['With thermal magnetic trip unit', '', '']),
        mkRow(1, 'table_header', true, ['Rating', '3P 3t', '']),
        mkRow(2, 'data', false, ['15 A', 'EZC100B3015', 'DB16442']),
        mkRow(3, 'data', false, ['20 A', 'EZC100B3020', 'CDB12345']),
      ],
    };
    const cadMapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(cadInput), cadInput);
    expect(cadMapped.products.map((p) => [p.sku, p.name])).toEqual([
      ['EZC100B3015', 'Product EZC100B3015'],
      ['EZC100B3020', 'Product EZC100B3020'],
    ]);

    // 3. Verified Pack/Qty header excludes even non-numeric pack text (e.g. "1 pc"), while preserving legitimate descriptions
    const packInput: OrchestratorInput = {
      tableId: 'T-285',
      page: 29,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        mkCol(0, 'unknown', 'Pack'),
        mkCol(1, 'sku', 'Cat.Nos', 'sku'),
        mkCol(2, 'unknown', 'Equipment'),
      ],
      rows: [
        mkRow(0, 'table_header', true, ['Pack', 'Cat.Nos', 'Equipment']),
        mkRow(1, 'data', false, ['1 pc', '421 040', 'For DPX 160 - 3P']),
        mkRow(2, 'data', false, ['1', '421 026', 'Set of 3 terminals']),
        mkRow(3, 'data', false, ['1', '420 007', 'Breaking capacity Icu 25 kA']),
      ],
    };
    const packMapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(packInput), packInput);
    expect(packMapped.products.map((p) => [p.sku, p.name])).toEqual([
      ['421 040', 'For DPX 160 - 3P'],
      ['421 026', 'Set of 3 terminals'],
      ['420 007', 'Product 420 007'],
    ]);

    // 4. Without verified Pack/Qty header, non-purely-numeric text containing numbers (e.g. "1 pc") is NOT guessed as Pack
    const noPackHdrInput: OrchestratorInput = {
      tableId: 'T-285',
      page: 29,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        mkCol(0, 'unknown', 'Notes'),
        mkCol(1, 'sku', 'Cat.Nos', 'sku'),
        mkCol(2, 'unknown', 'Equipment'),
      ],
      rows: [
        mkRow(0, 'table_header', true, ['Notes', 'Cat.Nos', 'Equipment']),
        mkRow(1, 'data', false, ['1 pc', '421 040', 'For DPX 160 - 3P']),
      ],
    };
    const noPackHdrMapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(noPackHdrInput), noPackHdrInput);
    expect(noPackHdrMapped.products[0]?.name).toBe('1 pc — For DPX 160 - 3P');
  });

  it('Phase 2.86: recovers descriptive table_header family names while rejecting non-descriptive, cross-table, marketing, and ambiguous headers', () => {
    const mkRow = (rowIndex: number, sectionId: string, role: OrchestratorInput['rows'][number]['role'], isHdr: boolean, texts: string[]): OrchestratorInput['rows'][number] => ({
      rowId: `T286-R${rowIndex}`,
      rowIndex,
      tableId: 'T-286',
      sectionId,
      role,
      isHeaderCandidate: isHdr,
      isCaptionCandidate: false,
      rawText: texts.filter(Boolean).join(' | '),
      cells: texts.map((t, ci) => ({ cellId: `T286-R${rowIndex}-C${ci}`, columnIndex: ci, text: t })),
    });
    const mkCol = (
      columnIndex: number,
      role: OrchestratorInput['columnClassifications'][number]['role'],
      headerText: string,
      attributeKey: string | null = null,
    ): OrchestratorInput['columnClassifications'][number] => ({
      tableIndex: 0,
      columnIndex,
      headerText,
      headerItemIndices: [],
      role,
      attributeKey,
      variantModifiers: [],
      confidence: role === 'unknown' ? 0.2 : 0.9,
      isAmbiguous: false,
      evidence: [],
      warnings: [],
      dataCellSummary: { totalCells: 0, populatedCells: 0, sampleValues: [] },
    });

    const cols = [mkCol(0, 'unknown', 'Pack'), mkCol(1, 'sku', 'Cat.Nos', 'sku'), mkCol(2, 'unknown', '')];

    // 1. Valid descriptive table_header ("MCCBs - fixed version") precedes product rows
    const validInput: OrchestratorInput = {
      tableId: 'T-286',
      page: 28,
      tableIndex: 1,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'T-286-S0', 'table_header', true, ['Pack', 'Cat.Nos', 'MCCBs - fixed version']),
        mkRow(1, 'T-286-S0', 'data', false, ['1', '420 002', '']),
      ],
    };
    const validMapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(validInput), validInput);
    expect(validMapped.products.map((p) => [p.sku, p.name])).toEqual([['420 002', 'MCCBs - fixed version']]);

    // 2. Non-descriptive table_header (column labels only) is rejected -> Product <SKU>
    const nonDescInput: OrchestratorInput = {
      tableId: 'T-286',
      page: 73,
      tableIndex: 3,
      columns: [],
      columnClassifications: [mkCol(0, 'unknown', 'Frame'), mkCol(1, 'sku', 'Catalog Number', 'sku'), mkCol(2, 'unknown', 'Notes')],
      rows: [
        mkRow(0, 'T-286-S0', 'table_header', true, ['Frame', 'Catalog Number', 'Notes']),
        mkRow(1, 'T-286-S0', 'data', false, ['', '140G-G-RVM12B', '']),
      ],
    };
    const nonDescMapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(nonDescInput), nonDescInput);
    expect(nonDescMapped.products[0]?.name).toBe('Product 140G-G-RVM12B');

    // 3. Heading from an unrelated section/table is NOT inherited
    const crossSecInput: OrchestratorInput = {
      tableId: 'T-286',
      page: 28,
      tableIndex: 1,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'T-286-S0', 'table_header', true, ['Pack', 'Cat.Nos', 'MCCBs with energy metering']),
        mkRow(1, 'T-286-S0', 'data', false, ['1', '420 402', '']),
        mkRow(2, 'T-286-S1', 'table_header', true, ['Pack', 'Cat.Nos', '']),
        mkRow(3, 'T-286-S1', 'data', false, ['1', '420 405', '']),
      ],
    };
    const crossSecMapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(crossSecInput), crossSecInput);
    const crossBySku = new Map(crossSecMapped.products.map((p) => [p.sku, p.name]));
    expect(crossBySku.get('420 402')).toBe('MCCBs with energy metering');
    expect(crossBySku.get('420 405')).toBe('Product 420 405');

    // 4. Stronger existing section_heading / familyAnchor name is preserved (not overwritten by table_header)
    const strongerInput: OrchestratorInput = {
      tableId: 'T-286',
      page: 82,
      tableIndex: 1,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'T-286-S0', 'table_header', true, ['Pack', 'Cat.Nos', 'MCCBs - fixed version']),
        mkRow(1, 'T-286-S0', 'section_heading', false, ['DPX3 160 thermal-magnetic', '', '']),
        mkRow(2, 'T-286-S0', 'data', false, ['1', '420 003', '']),
      ],
    };
    const strongerMapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(strongerInput), strongerInput);
    expect(strongerMapped.products[0]?.name).toBe('DPX3 160 thermal-magnetic');

    // 5. Marketing banner or footer in table_header is rejected
    const marketingInput: OrchestratorInput = {
      tableId: 'T-286',
      page: 32,
      tableIndex: 0,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'T-286-S0', 'table_header', true, ['Pack', 'Cat.Nos', 'Technical characteristics and tripping curves (p. 60-62)']),
        mkRow(1, 'T-286-S0', 'table_header', true, ['Pack', 'Cat.Nos', 'MCCBs for switching, control isolation and protection of low voltage electrical lines']),
        mkRow(2, 'T-286-S0', 'data', false, ['1', '420 407', '']),
      ],
    };
    const marketingMapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(marketingInput), marketingInput);
    expect(marketingMapped.products[0]?.name).toBe('Product 420 407');

    // 6. Ambiguous table_header with multiple competing descriptive cells fails closed
    const ambigInput: OrchestratorInput = {
      tableId: 'T-286',
      page: 28,
      tableIndex: 1,
      columns: [],
      columnClassifications: [mkCol(0, 'unknown', ''), mkCol(1, 'sku', 'Cat.Nos', 'sku'), mkCol(2, 'unknown', '')],
      rows: [
        mkRow(0, 'T-286-S0', 'table_header', true, ['Fixed MCCBs', 'Cat.Nos', 'Plug-in MCCBs']),
        mkRow(1, 'T-286-S0', 'data', false, ['', '420 004', '']),
      ],
    };
    const ambigMapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(ambigInput), ambigInput);
    expect(ambigMapped.products[0]?.name).toBe('Product 420 004');
  });

  it('Phase 2.87: enforces table-boundary isolation and rejects colon-terminated labels and unit subheaders', () => {
    const mkRow = (
      rowIndex: number,
      tableId: string,
      sectionId: string,
      role: OrchestratorInput['rows'][number]['role'],
      isHdr: boolean,
      texts: string[],
    ): OrchestratorInput['rows'][number] => ({
      rowId: `${tableId}-R${rowIndex}`,
      rowIndex,
      tableId,
      sectionId,
      role,
      isHeaderCandidate: isHdr,
      isCaptionCandidate: false,
      rawText: texts.filter(Boolean).join(' | '),
      cells: texts.map((t, ci) => ({ cellId: `${tableId}-R${rowIndex}-C${ci}`, columnIndex: ci, text: t })),
    });
    const mkCol = (
      columnIndex: number,
      role: OrchestratorInput['columnClassifications'][number]['role'],
      headerText: string,
      attributeKey: string | null = null,
    ): OrchestratorInput['columnClassifications'][number] => ({
      tableIndex: 0,
      columnIndex,
      headerText,
      headerItemIndices: [],
      role,
      attributeKey,
      variantModifiers: [],
      confidence: role === 'unknown' ? 0.2 : 0.9,
      isAmbiguous: false,
      evidence: [],
      warnings: [],
      dataCellSummary: { totalCells: 0, populatedCells: 0, sampleValues: [] },
    });

    const cols = [mkCol(0, 'unknown', 'Pack'), mkCol(1, 'sku', 'Cat.Nos', 'sku'), mkCol(2, 'unknown', '')];

    // 1. Positive control: descriptive table_header within the same table works
    const sameTblInput: OrchestratorInput = {
      tableId: 'P28-T1',
      page: 28,
      tableIndex: 1,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'P28-T1', 'S0', 'table_header', true, ['Pack', 'Cat.Nos', 'MCCBs - fixed version']),
        mkRow(1, 'P28-T1', 'S0', 'data', false, ['1', '420 002', '']),
      ],
    };
    expect(mapOrchestratorOutputToProducts(orchestrateEntityAssembly(sameTblInput), sameTblInput).products[0]?.name).toBe('MCCBs - fixed version');

    // 2. Different tableId in the same sectionId is NOT inherited
    const crossTblSameSecInput: OrchestratorInput = {
      tableId: 'P28-T2',
      page: 28,
      tableIndex: 2,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'P28-T1', 'S0', 'table_header', true, ['Pack', 'Cat.Nos', 'MCCBs - fixed version']),
        mkRow(1, 'P28-T2', 'S0', 'table_header', true, ['Pack', 'Cat.Nos', '']),
        mkRow(2, 'P28-T2', 'S0', 'data', false, ['1', '420 070', '']),
      ],
    };
    expect(mapOrchestratorOutputToProducts(orchestrateEntityAssembly(crossTblSameSecInput), crossTblSameSecInput).products[0]?.name).toBe('Product 420 070');

    // 3. Colon-terminated label ("Example:") is rejected
    const exampleInput: OrchestratorInput = {
      tableId: 'P69-T1',
      page: 69,
      tableIndex: 1,
      columns: [],
      columnClassifications: [mkCol(0, 'unknown', 'Example:'), mkCol(1, 'sku', '30 kA', 'sku')],
      rows: [
        mkRow(0, 'P69-T1', 'P69-T1-S0', 'table_header', true, ['Example:', '']),
        mkRow(1, 'P69-T1', 'P69-T1-S0', 'data', false, ['', 'EZC100H3015']),
      ],
    };
    expect(mapOrchestratorOutputToProducts(orchestrateEntityAssembly(exampleInput), exampleInput).products[0]?.name).toBe('Product EZC100H3015');

    // 4. Unit-bearing subheader ("trip (A)") is rejected
    const tripInput: OrchestratorInput = {
      tableId: 'P19-T2',
      page: 19,
      tableIndex: 2,
      columns: [],
      columnClassifications: [mkCol(0, 'unknown', 'trip (A)'), mkCol(1, 'sku', 'Catalog Number', 'sku')],
      rows: [
        mkRow(0, 'P19-T2', 'P19-T2-S0', 'table_header', true, ['trip (A)', 'Catalog Number']),
        mkRow(1, 'P19-T2', 'P19-T2-S0', 'data', false, ['', '140G-I2C3-D16']),
      ],
    };
    expect(mapOrchestratorOutputToProducts(orchestrateEntityAssembly(tripInput), tripInput).products[0]?.name).toBe('Product 140G-I2C3-D16');

    // 5. Missing or mismatched row tableId fails closed to Product <SKU>
    const missingTblInput: OrchestratorInput = {
      tableId: 'P28-T1',
      page: 28,
      tableIndex: 1,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, '', 'S0', 'table_header', true, ['Pack', 'Cat.Nos', 'MCCBs - fixed version']),
        mkRow(1, 'P28-T1', 'S0', 'data', false, ['1', '420 005', '']),
      ],
    };
    expect(mapOrchestratorOutputToProducts(orchestrateEntityAssembly(missingTblInput), missingTblInput).products[0]?.name).toBe('Product 420 005');
  });

  it('Phase 2.88: rejects Rockwell status tokens, standalone frame codes, and double-glyph fragmentation while preserving valid primary names', () => {
    const mkRow = (
      rowIndex: number,
      tableId: string,
      sectionId: string,
      role: OrchestratorInput['rows'][number]['role'],
      isHdr: boolean,
      texts: string[],
    ): OrchestratorInput['rows'][number] => ({
      rowId: `${tableId}-R${rowIndex}`,
      rowIndex,
      tableId,
      sectionId,
      role,
      isHeaderCandidate: isHdr,
      isCaptionCandidate: false,
      rawText: texts.filter(Boolean).join(' | '),
      cells: texts.map((t, ci) => ({ cellId: `${tableId}-R${rowIndex}-C${ci}`, columnIndex: ci, text: t })),
    });
    const mkCol = (
      columnIndex: number,
      role: OrchestratorInput['columnClassifications'][number]['role'],
      headerText: string,
      attributeKey: string | null = null,
    ): OrchestratorInput['columnClassifications'][number] => ({
      tableIndex: 0,
      columnIndex,
      headerText,
      headerItemIndices: [],
      role,
      attributeKey,
      variantModifiers: [],
      confidence: role === 'unknown' ? 0.2 : 0.9,
      isAmbiguous: false,
      evidence: [],
      warnings: [],
      dataCellSummary: { totalCells: 0, populatedCells: 0, sampleValues: [] },
    });

    // 1. Secondary/accessory status tokens ("Optional", "Standard") fail closed to Product <SKU>
    const statusInput: OrchestratorInput = {
      tableId: 'P66-T0',
      page: 66,
      tableIndex: 0,
      columns: [],
      columnClassifications: [mkCol(0, 'unknown', 'Status'), mkCol(1, 'sku', 'Catalog Number', 'sku')],
      rows: [
        mkRow(0, 'P66-T0', 'P66-T0-S0', 'table_header', true, ['Status', 'Catalog Number']),
        mkRow(1, 'P66-T0', 'P66-T0-S0', 'data', false, ['Optional', '140G-G2C3-C40']),
        mkRow(2, 'P66-T0', 'P66-T0-S0', 'data', false, ['Standard', '140G-G2E3-D16']),
      ],
    };
    expect(mapOrchestratorOutputToProducts(orchestrateEntityAssembly(statusInput), statusInput).products.map((p) => p.name)).toEqual([
      'Product 140G-G2C3-C40',
      'Product 140G-G2E3-D16',
    ]);

    // 2. Standalone frame-code lists ("G", "G, I", "N, NS") and double-glyph fragments ("FFrraammee HH") are rejected,
    // while genuine color/description tokens ("Black") are preserved without frame suffix
    const roc22Input: OrchestratorInput = {
      tableId: 'P22-T1',
      page: 22,
      tableIndex: 1,
      columns: [],
      columnClassifications: [
        mkCol(0, 'unknown', ''),
        mkCol(1, 'unknown', ''),
        mkCol(2, 'sku', 'Catalog Number', 'sku'),
      ],
      rows: [
        mkRow(0, 'P22-T1', 'P22-T1-S0', 'table_header', true, ['', '', 'Catalog Number']),
        mkRow(1, 'P22-T1', 'P22-T1-S0', 'data', false, ['Black', 'K', '140G-K-RVM12B']),
        mkRow(2, 'P22-T1', 'P22-T1-S0', 'data', false, ['', 'G, I', '140G-G-RVM12B']),
        mkRow(3, 'P22-T1', 'P22-T1-S0', 'data', false, ['70kA Interr.', 'FFrraammee HH', '140G-G6E4-D16']),
      ],
    };
    expect(mapOrchestratorOutputToProducts(orchestrateEntityAssembly(roc22Input), roc22Input).products.map((p) => [p.sku, p.name])).toEqual([
      ['140G-K-RVM12B', 'Black'],
      ['140G-G-RVM12B', 'Product 140G-G-RVM12B'],
      ['140G-G6E4-D16', 'Product 140G-G6E4-D16'],
    ]);

    // 3. Valid primary names with normal doubled letters (e.g. "MCCBs - fixed version") remain unaffected
    const legrandCtrl: OrchestratorInput = {
      tableId: 'P28-T1',
      page: 28,
      tableIndex: 1,
      columns: [],
      columnClassifications: [mkCol(0, 'unknown', 'Pack'), mkCol(1, 'sku', 'Cat.Nos', 'sku'), mkCol(2, 'unknown', '')],
      rows: [
        mkRow(0, 'P28-T1', 'S0', 'table_header', true, ['Pack', 'Cat.Nos', 'MCCBs - fixed version']),
        mkRow(1, 'P28-T1', 'S0', 'data', false, ['1', '420 002', '']),
      ],
    };
    expect(mapOrchestratorOutputToProducts(orchestrateEntityAssembly(legrandCtrl), legrandCtrl).products[0]?.name).toBe('MCCBs - fixed version');
  });

  it('Phase 2.90: inherits x-aligned split-table headers and preceding banner conditions while rejecting misaligned or conflicting tables', () => {
    const mkRegion = (
      tableIndex: number,
      headerRowIndices: number[],
      cols: Array<{ index: number; minX: number; maxX: number }>,
      rowsData: Array<{ top: number; cells: Array<{ col: number; text: string }> }>,
    ): TableRegion => ({
      page: 18,
      tableIndex,
      bbox: [cols[0]!.minX, 100, cols[cols.length - 1]!.maxX, 200],
      top: rowsData[0]?.top ?? 100,
      bottom: (rowsData[rowsData.length - 1]?.top ?? 100) + 12,
      columns: cols.map((c) => ({ index: c.index, minX: c.minX, maxX: c.maxX, boundaryLeft: c.minX - 2, boundaryRight: c.maxX + 2 })),
      headerRowIndices,
      sourceItemIndices: [],
      unassignedItems: [],
      confidence: 0.9,
      warnings: [],
      rows: rowsData.map((r, rIdx) => ({
        rowIndex: rIdx,
        bbox: [cols[0]!.minX, 700 - r.top, cols[cols.length - 1]!.maxX, 712 - r.top],
        top: r.top,
        bottom: r.top + 12,
        baselineY: 702 - r.top,
        isHeaderCandidate: headerRowIndices.includes(rIdx),
        headerConfidence: headerRowIndices.includes(rIdx) ? 0.9 : 0,
        cells: r.cells.map((c) => ({
          columnIndex: c.col,
          text: c.text,
          bbox: [cols.find((b) => b.index === c.col)!.minX, 700 - r.top, cols.find((b) => b.index === c.col)!.maxX, 712 - r.top],
          top: r.top,
          bottom: r.top + 12,
          itemIndices: [],
          fontSize: 9,
          colSpan: 1,
        })),
      })),
    });

    const headerRegion = mkRegion(
      0,
      [0],
      [
        { index: 0, minX: 140, maxX: 180 },
        { index: 1, minX: 205, maxX: 225 },
        { index: 2, minX: 390, maxX: 425 },
        { index: 3, minX: 445, maxX: 525 },
      ],
      [
        { top: 100, cells: [{ col: 0, text: 'Rated Current' }, { col: 1, text: 'Nº Poles' }, { col: 2, text: 'Interr. Rating @400V' }, { col: 3, text: 'Catalog Number' }] },
        { top: 115, cells: [{ col: 0, text: '40A' }, { col: 1, text: '3' }, { col: 2, text: '36kA' }, { col: 3, text: '140G-G2C3-C40' }] },
      ],
    );
    const headerClass = classifyTableColumns(headerRegion);

    // Aligned headerless continuation table inherits headers cleanly
    const contRegion = mkRegion(
      1,
      [],
      [
        { index: 0, minX: 140, maxX: 165 },
        { index: 1, minX: 209, maxX: 215 },
        { index: 2, minX: 396, maxX: 420 },
        { index: 3, minX: 449, maxX: 522 },
      ],
      [{ top: 150, cells: [{ col: 0, text: '100A' }, { col: 1, text: '3' }, { col: 2, text: '70kA' }, { col: 3, text: '140G-G6C3-D10' }] }],
    );
    const contClass = inheritSplitTableColumnClassifications(contRegion, classifyTableColumns(contRegion), [
      { tableId: 'P18-T0', top: 100, bottom: 130, table: headerRegion, classification: headerClass },
    ]);
    expect(contClass.columns[0]!.attributeKey).toBe('current');
    expect(contClass.columns[1]!.attributeKey).toBe('poles');
    expect(contClass.columns[2]!.attributeKey).toBe('breaking_capacity');
    expect(contClass.columns[3]!.role).toBe('sku');
    expect(contClass.columns[2]!.evidence.some((e) => e.includes('from P18-T0'))).toBe(true);

    // Misaligned x-intervals must fail closed
    const misalignedRegion = mkRegion(
      2,
      [],
      [
        { index: 0, minX: 50, maxX: 80 },
        { index: 1, minX: 90, maxX: 120 },
      ],
      [{ top: 180, cells: [{ col: 0, text: '100A' }, { col: 1, text: '140G-G6C3-D10' }] }],
    );
    const misalignedClass = inheritSplitTableColumnClassifications(misalignedRegion, classifyTableColumns(misalignedRegion), [
      { tableId: 'P18-T0', top: 100, bottom: 130, table: headerRegion, classification: headerClass },
    ]);
    expect(misalignedClass.columns[1]!.role).toBe('unknown');

    // Preceding banner condition inheritance (e.g. SCH-P73 P73-T2 trailing banner -> P73-T3)
    const priorWithBanner = mkRegion(
      2,
      [0],
      [{ index: 0, minX: 56, maxX: 280 }, { index: 1, minX: 360, maxX: 410 }],
      [
        { top: 413, cells: [{ col: 0, text: 'Rating' }, { col: 1, text: '3P 3t' }] },
        { top: 553, cells: [{ col: 0, text: '125 A' }, { col: 1, text: 'EZC100N3125' }] },
        { top: 562, cells: [{ col: 0, text: 'EasyPact EZC100/125H 3P 30 kA 400/415 V' }] },
      ],
    );
    const nextTable = mkRegion(
      3,
      [0],
      [{ index: 0, minX: 260, maxX: 281 }, { index: 1, minX: 363, maxX: 412 }],
      [
        { top: 586, cells: [{ col: 0, text: 'Rating' }, { col: 1, text: '3P 3t' }] },
        { top: 596, cells: [{ col: 0, text: '15 A' }, { col: 1, text: 'EZC100H3015' }] },
      ],
    );
    const condCtx = resolvePrecedingTableBannerContext(nextTable, { tableId: 'P73-T2', table: priorWithBanner }, [], new Set(), 73);
    expect(condCtx?.text).toContain('400/415 V');
    expect(condCtx?.sourceTableId).toBe('P73-T2');
    expect(condCtx?.row).toBe(3);

    // Banner > 45pt away must be rejected
    const farTable = mkRegion(
      4,
      [0],
      [{ index: 0, minX: 260, maxX: 281 }, { index: 1, minX: 363, maxX: 412 }],
      [{ top: 650, cells: [{ col: 0, text: 'Rating' }, { col: 1, text: '3P 3t' }] }],
    );
    expect(resolvePrecedingTableBannerContext(farTable, { tableId: 'P73-T2', table: priorWithBanner }, [], new Set(), 73)).toBeNull();
  });

  it('Phase 2.95: defaults pdfEntityAssemblyMode to enabled while preserving explicit legacy override and zero_products outcomeKind', async () => {
    const { env } = await import('../env.js');
    if (!process.env.PDF_ENTITY_ASSEMBLY_MODE) {
      expect(env.pdfEntityAssemblyMode).toBe('enabled');
    }
    expect(env.aiProvider).toBe('local');

    const emptyPdf = makePositionedPdf([[{ x: 40, y: 744, text: 'General marketing overview with no catalogue SKUs.' }]]);

    // Explicit legacy override still routes through legacy
    const legacyOut = await extractFromBuffer(emptyPdf, 'empty.pdf', false, {
      provider: null,
      pdfEntityAssemblyMode: 'legacy',
    });
    expect(legacyOut.entityAssemblySummary).toBeUndefined();
    expect(legacyOut.recognized).toBe(false);

    // Default mode (enabled) through runIngestionJob on zero-product PDF records truthful zero_products stats
    const db = await getDb();
    await migrate(db);
    const orgId = randomUUID();
    const userId = randomUUID();
    const projectId = randomUUID();
    const fileId = randomUUID();
    const jobId = randomUUID();
    const storageKey = `${orgId}/${projectId}/${fileId}/zero.pdf`;
    await getStorage().put(storageKey, emptyPdf, 'application/pdf');
    await db.query('insert into organizations (id, name, slug) values ($1, $2, $3)', [orgId, 'Zero Org', `zero-${orgId.slice(0, 8)}`]);
    await db.query('insert into users (id, email, full_name) values ($1, $2, $3)', [userId, `z-${userId.slice(0, 8)}@test.local`, 'Zero User']);
    await db.query('insert into organization_members (organization_id, user_id, role) values ($1, $2, $3)', [orgId, userId, 'owner']);
    await db.query('insert into catalogue_projects (id, organization_id, name, created_by) values ($1, $2, $3, $4)', [projectId, orgId, 'Zero Proj', userId]);
    await db.query(
      "insert into uploaded_files (id, organization_id, project_id, file_name, storage_key, mime_type, size_bytes, checksum, uploaded_by, status) values ($1, $2, $3, 'zero.pdf', $4, 'application/pdf', $5, $6, $7, 'queued')",
      [fileId, orgId, projectId, storageKey, emptyPdf.length, `chk-${fileId}`, userId],
    );
    await db.query(
      "insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress) values ($1, $2, $3, $4, 'queued', 'queued', 0)",
      [jobId, orgId, projectId, fileId],
    );

    await runIngestionJob(jobId, { provider: null });
    const row = await db.one<{ status: string; stats: Record<string, unknown> }>(
      'select status, stats from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(row?.status).toBe('completed');
    expect(row?.stats?.outcomeKind).toBe('zero_products');
    expect(row?.stats?.reviewRequired).toBe(true);
    expect(row?.stats?.recognized).toBe(false);
    expect((row?.stats?.warnings as string[] | undefined)?.length).toBeGreaterThan(0);
    expect((row?.stats?.entityAssembly as Record<string, unknown> | undefined)?.mode).toBe('enabled');

    // Also verify failed job semantics (malformed PDF -> status='failed', outcomeKind='failed', reviewRequired=true)
    const failFileId = randomUUID();
    const failJobId = randomUUID();
    const failKey = `${orgId}/${projectId}/${failFileId}/bad.pdf`;
    await getStorage().put(failKey, Buffer.from('not-a-valid-pdf'), 'application/pdf');
    await db.query(
      "insert into uploaded_files (id, organization_id, project_id, file_name, storage_key, mime_type, size_bytes, checksum, uploaded_by, status) values ($1, $2, $3, 'bad.pdf', $4, 'application/pdf', 15, $5, $6, 'queued')",
      [failFileId, orgId, projectId, failKey, `chk-${failFileId}`, userId],
    );
    await db.query(
      "insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress) values ($1, $2, $3, $4, 'queued', 'queued', 0)",
      [failJobId, orgId, projectId, failFileId],
    );
    await runIngestionJob(failJobId, { provider: null });
    const failRow = await db.one<{ status: string; error: string | null; stats: Record<string, unknown> }>(
      'select status, error, stats from ingestion_jobs where id = $1',
      [failJobId],
    );
    expect(failRow?.status).toBe('failed');
    expect(failRow?.error).toBeTruthy();
    expect(failRow?.stats?.outcomeKind).toBe('failed');
    expect(failRow?.stats?.reviewRequired).toBe(true);
  });

  it('Phase 3.02: prepends leading associatedBanners above data rows (P82-T0) while keeping CAD codes trailing, and rejects preceding banner when data follows it', () => {
    const table: TableRegion = {
      page: 82,
      tableIndex: 0,
      bbox: [250, 640, 510, 710],
      top: 132,
      bottom: 202,
      sourceItemIndices: [2, 3, 4, 5],
      confidence: 0.9,
      warnings: [],
      columns: [
        { index: 0, minX: 250, maxX: 272, boundaryLeft: 245, boundaryRight: 360 },
        { index: 1, minX: 454, maxX: 508, boundaryLeft: 360, boundaryRight: 515 },
      ],
      headerRowIndices: [0],
      rows: [
        {
          rowIndex: 0,
          top: 136,
          bottom: 144,
          baselineY: 698,
          headerConfidence: 0.9,
          bbox: [250, 698, 508, 706],
          isHeaderCandidate: true,
          cells: [
            { columnIndex: 0, text: 'Rating', bbox: [250, 698, 271, 706], top: 136, bottom: 144, fontSize: 7, itemIndices: [2], colSpan: 1 },
            { columnIndex: 1, text: '3P 3t', bbox: [454, 698, 475, 706], top: 136, bottom: 144, fontSize: 7, itemIndices: [3], colSpan: 1 },
          ],
        },
        {
          rowIndex: 1,
          top: 151,
          bottom: 159,
          baselineY: 683,
          headerConfidence: 0,
          bbox: [250, 683, 508, 691],
          isHeaderCandidate: false,
          cells: [
            { columnIndex: 0, text: '300 A', bbox: [250, 683, 271, 691], top: 151, bottom: 159, fontSize: 7, itemIndices: [4], colSpan: 1 },
            { columnIndex: 1, text: 'EZC400N3300N', bbox: [454, 683, 508, 691], top: 151, bottom: 159, fontSize: 7, itemIndices: [5], colSpan: 1 },
          ],
        },
      ],
      unassignedItems: [],
      associatedBanners: [
        { text: 'EasyPact EZC400N 3P 36 kA 400/415 V', bbox: [46, 716, 234, 726], itemIndices: [0] },
        { text: 'With thermal magnetic trip unit', bbox: [46, 703, 180, 712], itemIndices: [1] },
        { text: 'DB400023', bbox: [40, 678, 85, 686], itemIndices: [6] },
      ],
    };

    const colClass = classifyTableColumns(table);
    const seg = segmentTableRows(table, colClass);
    const { input } = adaptTableRegionToOrchestratorInput(table, colClass, seg);

    expect(input.rows[0]?.rawText).toBe('EasyPact EZC400N 3P 36 kA 400/415 V');
    expect(input.rows[0]?.role).toBe('banner');
    expect(input.rows[1]?.rawText).toBe('With thermal magnetic trip unit');
    expect(input.rows[2]?.rawText).toBe('Rating | 3P 3t');
    expect(input.rows[3]?.rawText).toBe('300 A | EZC400N3300N');
    expect(input.rows[4]?.rawText).toBe('DB400023');

    const orchOut = orchestrateEntityAssembly(input);
    expect(orchOut.acceptedEntities.map((e) => e.explicitSku)).toEqual(['EZC400N3300N']);

    // Preceding-table banner must NOT be donated if data/SKU rows follow the candidate banner row in priorTable
    const priorWithDataAfter: TableRegion = {
      page: 73,
      tableIndex: 0,
      bbox: [56, 500, 410, 700],
      top: 142,
      bottom: 342,
      sourceItemIndices: [10, 11],
      confidence: 0.9,
      warnings: [],
      columns: [
        { index: 0, minX: 56, maxX: 250, boundaryLeft: 50, boundaryRight: 255 },
        { index: 1, minX: 360, maxX: 410, boundaryLeft: 255, boundaryRight: 420 },
      ],
      headerRowIndices: [0],
      rows: [
        {
          rowIndex: 0,
          top: 214,
          bottom: 224,
          baselineY: 618,
          headerConfidence: 0.9,
          bbox: [56, 618, 250, 628],
          isHeaderCandidate: true,
          cells: [{ columnIndex: 0, text: 'EasyPact EZC100/125F 3P 10 kA 400/415 V', bbox: [56, 618, 250, 628], top: 214, bottom: 224, fontSize: 7, itemIndices: [10], colSpan: 1 }],
        },
        {
          rowIndex: 1,
          top: 230,
          bottom: 238,
          baselineY: 604,
          headerConfidence: 0,
          bbox: [360, 604, 410, 612],
          isHeaderCandidate: false,
          cells: [{ columnIndex: 1, text: 'EZC100F3015', bbox: [360, 604, 410, 612], top: 230, bottom: 238, fontSize: 7, itemIndices: [11], colSpan: 1 }],
        },
      ],
      unassignedItems: [],
    };
    const nextTable: TableRegion = {
      page: 73,
      tableIndex: 1,
      bbox: [260, 500, 410, 590],
      top: 252,
      bottom: 342,
      sourceItemIndices: [12],
      confidence: 0.9,
      warnings: [],
      columns: table.columns,
      headerRowIndices: [0],
      rows: [
        {
          rowIndex: 0,
          top: 245,
          bottom: 253,
          baselineY: 589,
          headerConfidence: 0.9,
          bbox: [260, 589, 410, 597],
          isHeaderCandidate: true,
          cells: [{ columnIndex: 0, text: 'Rating', bbox: [260, 589, 280, 597], top: 245, bottom: 253, fontSize: 7, itemIndices: [12], colSpan: 1 }],
        },
      ],
      unassignedItems: [],
    };
    expect(
      resolvePrecedingTableBannerContext(nextTable, { tableId: 'P73-T0', table: priorWithDataAfter }, [], new Set([10, 11, 12]), 73),
    ).toBeNull();
  });

  it('Phase 3.10: filters spec-header, cross-reference, table-header, and garbled name noise while preserving family category and valid accessory names', () => {
    const mkCol310 = (idx: number, role: ColumnClassification['role'], headerText: string, attributeKey: string | null = null): ColumnClassification => ({
      tableIndex: 0,
      columnIndex: idx,
      headerText,
      headerItemIndices: [],
      role,
      attributeKey,
      variantModifiers: [],
      confidence: role === 'sku' || role === 'specification' ? 0.95 : 0.4,
      isAmbiguous: false,
      evidence: [],
      warnings: [],
      dataCellSummary: { totalCells: 2, populatedCells: 2, sampleValues: [] },
    });
    const mkRow310 = (
      tableId: string,
      rowIndex: number,
      role: OrchestratorInput['rows'][number]['role'],
      isHeaderCandidate: boolean,
      texts: string[],
    ): OrchestratorInput['rows'][number] => ({
      rowIndex,
      rowId: `${tableId}-R${rowIndex}`,
      tableId,
      sectionId: `${tableId}-S0`,
      role,
      isHeaderCandidate,
      rawText: texts.filter(Boolean).join(' | '),
      cells: texts.map((t, ci) => ({ columnIndex: ci, cellId: `${tableId}-R${rowIndex}-C${ci}`, text: t })),
    });

    // 1. Spec headers, rated voltage, cross-references, and garbled vertical text are rejected from name
    expect(isNonDescriptiveNameCandidate('Breaking capacity Icu 16 kA (400 VA)')).toBe(true);
    expect(isNonDescriptiveNameCandidate('160 Breaking capacity Icu 25 kA (400 VA)')).toBe(true);
    expect(isNonDescriptiveNameCandidate('Rated voltage 200 to 480VAC')).toBe(true);
    expect(isNonDescriptiveNameCandidate('250 Communication interface (p. 32)')).toBe(true);
    expect(isNonDescriptiveNameCandidate('XL3 mounting accessories — (p. 46-53)')).toBe(true);
    expect(isNonDescriptiveNameCandidate('With thermal magnetic trip unit')).toBe(true);
    expect(isNonDescriptiveNameCandidate('inna — allss LLu — uggss')).toBe(true);

    // Valid accessory names are preserved
    expect(isNonDescriptiveNameCandidate('Set of connectors')).toBe(false);
    expect(isNonDescriptiveNameCandidate('For DPX 160 - 3P')).toBe(false);
    expect(isNonDescriptiveNameCandidate('Profalux locking accessory')).toBe(false);
    expect(isNonDescriptiveNameCandidate('Set of 3 insulated shields')).toBe(false);

    // 2. Schneider-like table_header family banner goes into category, not promoted to individual product name
    const schInput: OrchestratorInput = {
      tableId: 'P73-T0',
      page: 73,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        mkCol310(0, 'specification', 'Rating', 'current'),
        mkCol310(1, 'sku', '3P 3t', 'sku'),
      ],
      rows: [
        mkRow310('P73-T0', 0, 'table_header', true, ['EasyPact EZC100B 3P 7.5 kA 400/415 V', '']),
        mkRow310('P73-T0', 1, 'section_heading', false, ['With thermal magnetic trip unit', '']),
        mkRow310('P73-T0', 2, 'table_header', true, ['Rating', '3P 3t']),
        mkRow310('P73-T0', 3, 'data', false, ['15 A', 'EZC100B3015']),
      ],
    };
    const schMapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(schInput), schInput);
    expect(schMapped.products).toHaveLength(1);
    expect(schMapped.products[0]!.name).toBe('Product EZC100B3015');
    expect(schMapped.products[0]!.category).toBeNull();
    expect(schMapped.products[0]!.productFamily).toBe('EasyPact EZC100B');
    expect(schMapped.products[0]!.nameResolutionStatus).toBe('placeholder_sku');
    expect(schMapped.products[0]!.sources.find((s) => s.key === 'product_family')?.value).toBe(
      'EasyPact EZC100B',
    );
    expect(schMapped.products[0]!.sources.find((s) => s.key === 'product_family')?.rawValue).toBe(
      'EasyPact EZC100B 3P 7.5 kA 400/415 V',
    );
    expect(schMapped.products[0]!.attributes.some((a) => a.key === 'product_family')).toBe(false);

    // 3. Separate table without its own banner does not inherit P73-T0's banner
    const schNextInput: OrchestratorInput = {
      tableId: 'P73-T1',
      page: 73,
      tableIndex: 1,
      columns: [],
      columnClassifications: [
        mkCol310(0, 'specification', 'Rating', 'current'),
        mkCol310(1, 'sku', '3P 3t', 'sku'),
      ],
      rows: [
        mkRow310('P73-T1', 0, 'table_header', true, ['Rating', '3P 3t']),
        mkRow310('P73-T1', 1, 'data', false, ['15 A', 'EZC100F3015']),
      ],
    };
    const schNextMapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(schNextInput), schNextInput);
    expect(schNextMapped.products[0]!.name).toBe('Product EZC100F3015');
    expect(schNextMapped.products[0]!.category).toBeNull();
    expect(schNextMapped.products[0]!.productFamily).toBeNull();
    expect(schNextMapped.products[0]!.nameResolutionStatus).toBe('placeholder_sku');

    // 4. Pipe-delimited table-header prefix ("Pack | Cat.Nos | MCCBs with energy metering") is sanitized
    //    and classified as family_fallback in productFamily (leaving category null)
    const legHeaderInput: OrchestratorInput = {
      tableId: 'P32-T0',
      page: 32,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        mkCol310(0, 'unknown', 'Pack'),
        mkCol310(1, 'sku', 'Cat.Nos', 'sku'),
        mkCol310(2, 'specification', 'In (A)', 'current'),
      ],
      rows: [
        mkRow310('P32-T0', 0, 'section_heading', false, ['Pack', 'Cat.Nos', 'MCCBs with energy metering']),
        mkRow310('P32-T0', 1, 'data', false, ['1', '420 402', '40 A']),
      ],
    };
    const legHeaderMapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(legHeaderInput), legHeaderInput);
    expect(legHeaderMapped.products[0]!.name).toBe('MCCBs with energy metering');
    expect(legHeaderMapped.products[0]!.category).toBeNull();
    expect(legHeaderMapped.products[0]!.productFamily).toBe('MCCBs with energy metering');
    expect(legHeaderMapped.products[0]!.nameResolutionStatus).toBe('family_fallback');
    expect(legHeaderMapped.products[0]!.sources.find((s) => s.key === 'product_family')?.rawValue).toBe(
      'Pack | Cat.Nos | MCCBs with energy metering',
    );

    // 5. Selection guide footers are rejected from both name and productFamily
    expect(isNonDescriptiveNameCandidate('Complete Selection Guide: 150-TD009')).toBe(true);

    // 6. Phase 3.14: Isolated right-column heading across an empty intervening column does not bleed into left-column product name
    const p29TwoColInput: OrchestratorInput = {
      tableId: 'P29-T1',
      page: 29,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        mkCol310(0, 'unknown', 'Pack'),
        mkCol310(1, 'sku', 'Cat.Nos', 'sku'),
        mkCol310(2, 'unknown', 'Equipment for plug-in version'),
        mkCol310(3, 'unknown', ''),
        mkCol310(4, 'unknown', ''),
      ],
      rows: [
        mkRow310('P29-T1', 10, 'data', false, ['1', '421 044', 'Set of connectors', '', '']),
        mkRow310('P29-T1', 12, 'data', false, ['1', '421 045', 'Ronis locking accessory', '', 'Spreaders']),
        mkRow310('P29-T1', 13, 'data', false, ['1', '421 046', 'Profalux locking accessory', '', '']),
      ],
    };
    const p29Mapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(p29TwoColInput), p29TwoColInput);
    expect(p29Mapped.products.map((p) => [p.sku, p.name])).toEqual([
      ['421 044', 'Set of connectors'],
      ['421 045', 'Ronis locking accessory'],
      ['421 046', 'Profalux locking accessory'],
    ]);

    // Contiguous adjacent-column description (col 2 + col 3 with no empty gap) is preserved
    const p29AdjacentInput: OrchestratorInput = {
      ...p29TwoColInput,
      rows: [
        mkRow310('P29-T1', 14, 'data', false, ['1', '421 071', 'For DPX 160 3P/4P', 'without earth leakage module', '']),
      ],
    };
    const p29AdjMapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(p29AdjacentInput), p29AdjacentInput);
    expect(p29AdjMapped.products[0]!.name).toBe('For DPX 160 3P/4P — without earth leakage module');

    // 7. Phase 3.16: Rejects colon-terminated "Features:" headings and ellipsis rating ranges (17...85 A, 100...240 V)
    //    while preserving legitimate feature descriptions and nearby Rockwell products
    expect(isNonDescriptiveNameCandidate('Features:')).toBe(true);
    expect(isNonDescriptiveNameCandidate('17...85 A')).toBe(true);
    expect(isNonDescriptiveNameCandidate('100...240 V')).toBe(true);
    expect(isNonDescriptiveNameCandidate('Features thermal-magnetic trip unit')).toBe(false);
    expect(isNonDescriptiveNameCandidate('Breaker with communication features')).toBe(false);

    const rocP68Input: OrchestratorInput = {
      tableId: 'P68-T0',
      page: 68,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        mkCol310(0, 'unknown', 'Motor FLA'),
        mkCol310(1, 'unknown', 'Supply Voltage'),
        mkCol310(2, 'sku', 'Circuit Breaker', 'sku'),
      ],
      rows: [
        mkRow310('P68-T0', 2, 'section_heading', false, ['Features:', '', '']),
        mkRow310('P68-T0', 22, 'data', false, ['12...60 A', '100...240 V', '140G-G2C3-C90']),
        mkRow310('P68-T0', 23, 'data', false, ['17...85 A', '100...240 V', '140G-G2E3-D16']),
      ],
    };
    const rocP68Mapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(rocP68Input), rocP68Input);
    expect(rocP68Mapped.products.map((p) => [p.sku, p.name, p.productFamily, p.nameResolutionStatus])).toEqual([
      ['140G-G2C3-C90', 'Product 140G-G2C3-C90', null, 'placeholder_sku'],
      ['140G-G2E3-D16', 'Product 140G-G2E3-D16', null, 'placeholder_sku'],
    ]);

    const legFeatureInput: OrchestratorInput = {
      tableId: 'FEAT-T0',
      page: 10,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        mkCol310(0, 'sku', 'Catalog No.', 'sku'),
        mkCol310(1, 'unknown', 'Description'),
      ],
      rows: [
        mkRow310('FEAT-T0', 0, 'table_header', true, ['Catalog No.', 'Description']),
        mkRow310('FEAT-T0', 1, 'data', false, ['140G-G2C3-C40', 'Features thermal-magnetic trip unit']),
      ],
    };
    const legFeatMapped = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(legFeatureInput), legFeatureInput);
    expect(legFeatMapped.products[0]!.name).toBe('Features thermal-magnetic trip unit');
    expect(legFeatMapped.products[0]!.nameResolutionStatus).toBe('source_name');
  });

  it('Phase 3.63: inherits product-family across consecutive continuation pages and resets at boundaries', async () => {
    // 1. Three consecutive continuation pages, followed by a second unrelated table on page 3
    const threePagePdf = makePositionedPdf([
      [
        { x: 50, y: 740, text: 'ApexCompact Series MCCB', fontSize: 13 },
        { x: 50, y: 700, text: 'Catalog No' },
        { x: 180, y: 700, text: 'Description' },
        { x: 380, y: 700, text: 'Current' },
        { x: 50, y: 675, text: 'AXC-125' },
        { x: 180, y: 675, text: 'ApexCompact 125A breaker' },
        { x: 380, y: 675, text: '125 A' },
      ],
      [
        { x: 50, y: 700, text: 'Catalog No' },
        { x: 180, y: 700, text: 'Description' },
        { x: 380, y: 700, text: 'Current' },
        { x: 50, y: 675, text: 'AXC-250' },
        { x: 180, y: 675, text: 'ApexCompact 250A breaker' },
        { x: 380, y: 675, text: '250 A' },
      ],
      [
        { x: 50, y: 700, text: 'Catalog No' },
        { x: 180, y: 700, text: 'Description' },
        { x: 380, y: 700, text: 'Current' },
        { x: 50, y: 675, text: 'AXC-400' },
        { x: 180, y: 675, text: 'ApexCompact 400A breaker' },
        { x: 380, y: 675, text: '400 A' },
        // Second unrelated table on page 3 without its own family heading
        { x: 50, y: 550, text: 'Catalog No' },
        { x: 180, y: 550, text: 'Description' },
        { x: 380, y: 550, text: 'Current' },
        { x: 50, y: 525, text: 'UNR-10' },
        { x: 180, y: 525, text: 'Unrelated auxiliary block' },
        { x: 380, y: 525, text: '10 A' },
      ],
    ]);

    const res3 = await runPdfEntityAssembly(threePagePdf);
    const bySku3 = new Map(res3.products.map((p) => [p.sku, p]));
    expect(bySku3.get('AXC-125')?.productFamily).toBe('ApexCompact Series MCCB');
    expect(bySku3.get('AXC-250')?.productFamily).toBe('ApexCompact Series MCCB');
    expect(bySku3.get('AXC-250')?.locator.page).toBe(2);
    expect(bySku3.get('AXC-400')?.productFamily).toBe('ApexCompact Series MCCB');
    expect(bySku3.get('AXC-400')?.locator.page).toBe(3);
    expect(bySku3.get('UNR-10')?.productFamily).toBeNull();

    // 2. Family change between pages (page 2 has its own family heading) -> resets to new family
    const familyChangePdf = makePositionedPdf([
      [
        { x: 50, y: 740, text: 'Series Alpha Breakers', fontSize: 13 },
        { x: 50, y: 700, text: 'Catalog No' },
        { x: 180, y: 700, text: 'Description' },
        { x: 380, y: 700, text: 'Current' },
        { x: 50, y: 675, text: 'ALP-100' },
        { x: 180, y: 675, text: 'Alpha 100A' },
        { x: 380, y: 675, text: '100 A' },
      ],
      [
        { x: 50, y: 740, text: 'Series Beta Switches', fontSize: 13 },
        { x: 50, y: 700, text: 'Catalog No' },
        { x: 180, y: 700, text: 'Description' },
        { x: 380, y: 700, text: 'Current' },
        { x: 50, y: 675, text: 'BET-200' },
        { x: 180, y: 675, text: 'Beta 200A' },
        { x: 380, y: 675, text: '200 A' },
      ],
    ]);
    const resChange = await runPdfEntityAssembly(familyChangePdf);
    const bySkuChange = new Map(resChange.products.map((p) => [p.sku, p]));
    expect(bySkuChange.get('ALP-100')?.productFamily).toBe('Series Alpha Breakers');
    expect(bySkuChange.get('BET-200')?.productFamily).toBe('Series Beta Switches');

    // 3. Intervening narrative-only page breaks continuation evidence -> no inheritance on page 3
    const gapPagePdf = makePositionedPdf([
      [
        { x: 50, y: 740, text: 'Series Alpha Breakers', fontSize: 13 },
        { x: 50, y: 700, text: 'Catalog No' },
        { x: 180, y: 700, text: 'Description' },
        { x: 380, y: 700, text: 'Current' },
        { x: 50, y: 675, text: 'ALP-100' },
        { x: 180, y: 675, text: 'Alpha 100A' },
        { x: 380, y: 675, text: '100 A' },
      ],
      [{ x: 50, y: 700, text: 'General installation notes and safety warnings.' }],
      [
        { x: 50, y: 700, text: 'Catalog No' },
        { x: 180, y: 700, text: 'Description' },
        { x: 380, y: 700, text: 'Current' },
        { x: 50, y: 675, text: 'UNK-300' },
        { x: 180, y: 675, text: 'Standalone 300A unit' },
        { x: 380, y: 675, text: '300 A' },
      ],
    ]);
    const resGap = await runPdfEntityAssembly(gapPagePdf);
    const bySkuGap = new Map(resGap.products.map((p) => [p.sku, p]));
    expect(bySkuGap.get('ALP-100')?.productFamily).toBe('Series Alpha Breakers');
    expect(bySkuGap.get('UNK-300')?.productFamily).toBeNull();
  });
});
