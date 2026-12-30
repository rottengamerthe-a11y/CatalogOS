// Isolated local PGlite setup — never connects to a remote database.
process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { getDb, migrate } from '../db/index.js';
import type { PersistedRowOutcomeRecord } from '../services/extract/types.js';
import { persistRowOutcomes, sanitizeJsonbValue } from '../services/ingestion.js';

function makeOutcome(rowId: string, page = 1, rowIndex = 1): PersistedRowOutcomeRecord {
  return {
    extractorVersion: 'pdf-entity-v2.15.1',
    rowContentHash: `hash-${rowId}`,
    tableId: `P${page}-T0`,
    sectionId: `P${page}-T0-S0`,
    rowId,
    rowIndex,
    page,
    route: 'PASSTHROUGH_ONLY',
    disposition: 'REJECTED',
    attribution: 'ORCHESTRATOR',
    reasonCode: 'NON_PRODUCT_ROW',
    explicitSkus: [],
    rawCells: [],
    provenance: { page, rowId },
    anchorRowId: null,
  };
}

describe('Phase 2.43 — JSONB U+0000 persistence sanitization', () => {
  let orgId: string;
  let projectId: string;
  let productId: string;

  beforeAll(async () => {
    const db = await getDb();
    await migrate(db);
    orgId = randomUUID();
    projectId = randomUUID();
    productId = randomUUID();

    await db.query('insert into organizations (id, name, slug) values ($1, $2, $3)', [
      orgId,
      'Sanitize Org',
      `sanitize-${orgId.slice(0, 8)}`,
    ]);
    await db.query('insert into catalogue_projects (id, organization_id, name) values ($1, $2, $3)', [
      projectId,
      orgId,
      'Sanitize Project',
    ]);
    await db.query('insert into products (id, organization_id, project_id, sku, name) values ($1, $2, $3, $4, $5)', [
      productId,
      orgId,
      projectId,
      'DPX-420000',
      'DPX³ 160 MCCB',
    ]);
  });

  async function createFileAndJob() {
    const db = await getDb();
    const fileId = randomUUID();
    const jobId = randomUUID();
    await db.query(
      `insert into uploaded_files (id, organization_id, project_id, file_name, mime_type, size_bytes, format, storage_key, checksum, status)
       values ($1, $2, $3, 'test.pdf', 'application/pdf', 100, 'pdf', $4, $5, 'processing')`,
      [fileId, orgId, projectId, `test/${fileId}.pdf`, '0'.repeat(64)],
    );
    await db.query(
      `insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress)
       values ($1, $2, $3, $4, 'processing', 'recording row outcomes', 95)`,
      [jobId, orgId, projectId, fileId],
    );
    return { db, fileId, jobId };
  }

  it('replaces U+0000 with U+FFFD recursively, preserves ordinary Unicode, and rejects keys with U+0000', () => {
    const nested = {
      title: 'DPX³ 40°C ø14mm',
      cells: [{ text: 'N\u0000Dimensions' }, ['a\u0000b\u0000c']],
      meta: { deep: { note: 'ok\u0000end' } },
    };
    const res = sanitizeJsonbValue(nested);
    expect(res.replacementCount).toBe(4);
    expect(res.value).toEqual({
      title: 'DPX³ 40°C ø14mm',
      cells: [{ text: 'N\uFFFDDimensions' }, ['a\uFFFDb\uFFFDc']],
      meta: { deep: { note: 'ok\uFFFDend' } },
    });

    expect(() => sanitizeJsonbValue({ ['bad\u0000key']: 'value' })).toThrow(/object key contains unsupported U\+0000/i);
  });

  it('persists raw_cells, explicit_skus, and provenance with U+0000 in PGlite, preserves links, and logs safe count', async () => {
    const { db, fileId, jobId } = await createFileAndJob();
    const outcome = makeOutcome('P56-T0-R0', 56, 0);
    outcome.disposition = 'ACCEPTED_ENTITY_ANCHOR';
    outcome.anchorRowId = 'P56-T0-R0';
    outcome.explicitSkus = ['SKU\u0000123'];
    outcome.rawCells = [{ columnIndex: 0, text: 'N\u0000Dimensions DPX³ 40°C ø14mm' }];
    outcome.provenance = { page: 56, nested: { rawNote: 'val\u0000x' } };

    const links = new Map([['P56-T0-R0', [{ productId, explicitSku: 'DPX-420000' }]]]);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const count = await persistRowOutcomes({
        organizationId: orgId,
        projectId,
        fileId,
        jobId,
        outcomes: [outcome],
        productLinksByAnchorRowId: links,
      });
      expect(count).toBe(1);

      const warnCall = warnSpy.mock.calls.find((c) => c[0] === '[persistence.sanitized_null_chars]');
      expect(warnCall).toBeTruthy();
      const logged = JSON.parse(String(warnCall![1]));
      expect(logged).toEqual({ jobId, fileId, replacementCount: 3 });
      expect(String(warnCall![1])).not.toContain('Dimensions');
    } finally {
      warnSpy.mockRestore();
    }

    const row = await db.one<{
      table_id: string;
      section_id: string;
      row_id: string;
      explicit_skus: string[];
      raw_cells: Array<{ text: string }>;
      provenance: { flaggedIdentifierNullChar?: boolean; nested: { rawNote: string } };
    }>(
      'select table_id, section_id, row_id, explicit_skus, raw_cells, provenance from extraction_row_outcomes where file_id = $1',
      [fileId],
    );
    expect(row).toBeTruthy();
    expect(row!.table_id).toBe('P56-T0');
    expect(row!.section_id).toBe('P56-T0-S0');
    expect(row!.row_id).toBe('P56-T0-R0');
    expect(row!.explicit_skus).toEqual(['SKU\uFFFD123']);
    expect(row!.raw_cells).toEqual([{ columnIndex: 0, text: 'N\uFFFDDimensions DPX³ 40°C ø14mm' }]);
    expect(row!.provenance.flaggedIdentifierNullChar).toBe(true);
    expect(row!.provenance.nested.rawNote).toBe('val\uFFFDx');

    const linkRow = await db.one<{ product_id: string; explicit_sku: string }>(
      'select product_id, explicit_sku from extraction_row_outcome_products where file_id = $1',
      [fileId],
    );
    expect(linkRow).toEqual({ product_id: productId, explicit_sku: 'DPX-420000' });
  });

  it('persists >2000 row outcomes with U+0000 in the fifth batch without SQLSTATE 22P05', async () => {
    const { db, fileId, jobId } = await createFileAndJob();
    const outcomes: PersistedRowOutcomeRecord[] = [];
    for (let i = 0; i < 2150; i++) {
      const o = makeOutcome(`P1-T0-R${i}`, i < 2000 ? 1 : 56, i);
      if (i === 2105) {
        o.rawCells = [{ columnIndex: 0, text: 'N\u0000Dimensions' }];
      }
      outcomes.push(o);
    }

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const persisted = await persistRowOutcomes({
        organizationId: orgId,
        projectId,
        fileId,
        jobId,
        outcomes,
        productLinksByAnchorRowId: new Map(),
      });
      expect(persisted).toBe(2150);
    } finally {
      warnSpy.mockRestore();
    }

    const cntRow = await db.one<{ cnt: number }>('select count(*)::int as cnt from extraction_row_outcomes where file_id = $1', [
      fileId,
    ]);
    expect(cntRow?.cnt).toBe(2150);
  });

  it('leaves behavior unchanged and emits no sanitization warning when no U+0000 is present', async () => {
    const { fileId, jobId } = await createFileAndJob();
    const outcome = makeOutcome('P1-T0-R0', 1, 0);
    outcome.rawCells = [{ columnIndex: 0, text: 'DPX³ 250 40°C' }];

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await persistRowOutcomes({
        organizationId: orgId,
        projectId,
        fileId,
        jobId,
        outcomes: [outcome],
        productLinksByAnchorRowId: new Map(),
      });
      expect(warnSpy.mock.calls.some((c) => c[0] === '[persistence.sanitized_null_chars]')).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
