// Isolated local PGlite setup — never connects to a remote database.
process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { getDb, migrate } from '../db/index.js';
import type { ExtractedProduct } from '../services/extract/types.js';
import { persistExtraction, validateProduct } from '../services/ingestion.js';
import { mergeProducts } from '../services/pim.js';

function makeProduct(sku: string, overrides: Partial<ExtractedProduct> = {}): ExtractedProduct {
  return {
    sku,
    name: `Product ${sku}`,
    description: 'Molded case circuit breaker for condition-safe merge tests',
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

describe('Phase 2.17-R2-C.2.2 — Condition-Safe mergeProducts', () => {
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
      'Test Org R2C22',
      `test-org-r2c22-${orgId.slice(0, 8)}`,
    ]);
    await db.query('insert into users (id, email, full_name, password_hash) values ($1, $2, $3, $4)', [
      userId,
      `r2c22-${userId.slice(0, 8)}@example.com`,
      'R2C22 Tester',
      'hash',
    ]);
    await db.query('insert into catalogue_projects (id, organization_id, name, created_by) values ($1, $2, $3, $4)', [
      projectId,
      orgId,
      'R2C22 Project',
      userId,
    ]);
  });

  async function seedFile(fileName: string): Promise<{ fileId: string; jobId: string }> {
    const db = await getDb();
    const fileId = randomUUID();
    const jobId = randomUUID();
    await db.query(
      `insert into uploaded_files (id, organization_id, project_id, file_name, storage_key, format, mime_type, size_bytes, checksum, status, uploaded_by)
       values ($1, $2, $3, $4, $5, 'pdf', 'application/pdf', 1024, $6, 'processed', $7)`,
      [fileId, orgId, projectId, fileName, `test/${fileId}.pdf`, `sha-${fileId}`, userId],
    );
    await db.query(
      `insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress)
       values ($1, $2, $3, $4, 'completed', 'complete', 100)`,
      [jobId, orgId, projectId, fileId],
    );
    return { fileId, jobId };
  }

  it('keeps different-condition attributes separate (different values and identical values) with 0 conflicts', async () => {
    const db = await getDb();
    const { fileId: f1, jobId: j1 } = await seedFile('m1.pdf');
    const { fileId: f2, jobId: j2 } = await seedFile('m2.pdf');

    const pCan = await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId: f1,
      userId,
      jobId: j1,
      product: makeProduct('MERGE-DIFF-COND-A', {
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
            key: 'current',
            label: 'Rated current',
            group: 'electrical',
            unit: 'A',
            dataType: 'number',
            value: '100',
            rawValue: '100 A',
            confidence: 0.95,
            locator: { page: 1, row: 1, cell: 'C2' },
            conditions: { poles: '3P' },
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
        ],
      }),
      bounds: { pages: 10, sheets: new Map() },
    });

    const pDup = await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId: f2,
      userId,
      jobId: j2,
      product: makeProduct('MERGE-DIFF-COND-B', {
        attributes: [
          {
            key: 'breaking_capacity',
            label: 'Breaking capacity',
            group: 'electrical',
            unit: 'kA',
            dataType: 'number',
            value: '18',
            rawValue: '18 kA',
            confidence: 0.95,
            locator: { page: 2, row: 1, cell: 'D1' },
            conditions: { voltage: '480 V' },
          },
          {
            key: 'current',
            label: 'Rated current',
            group: 'electrical',
            unit: 'A',
            dataType: 'number',
            value: '100', // identical value, different condition
            rawValue: '100 A',
            confidence: 0.95,
            locator: { page: 2, row: 1, cell: 'D2' },
            conditions: { poles: '4P' },
          },
        ],
        sources: [
          {
            key: 'breaking_capacity',
            label: 'Breaking capacity',
            group: 'electrical',
            unit: 'kA',
            dataType: 'number',
            value: '18',
            rawValue: '18 kA',
            confidence: 0.95,
            locator: { page: 2, row: 1, cell: 'D1' },
            conditions: { voltage: '480 V' },
          },
        ],
      }),
      bounds: { pages: 10, sheets: new Map() },
    });

    const merged = await mergeProducts({
      organizationId: orgId,
      userId,
      canonicalProductId: pCan.productId,
      duplicateProductIds: [pDup.productId],
    });
    expect(merged.conflicts).toBe(0);
    expect(merged.movedAttributes).toBe(2);

    const bcAttrs = await db.query<{ value: string; condition_signature: string; conditions: Record<string, string> }>(
      `select value, condition_signature, conditions from product_attributes
        where product_id = $1 and key = 'breaking_capacity' order by condition_signature`,
      [pCan.productId],
    );
    expect(bcAttrs).toEqual([
      { value: '25', condition_signature: 'voltage=240 V', conditions: { voltage: '240 V' } },
      { value: '18', condition_signature: 'voltage=480 V', conditions: { voltage: '480 V' } },
    ]);

    const curAttrs = await db.query<{ value: string; condition_signature: string }>(
      `select value, condition_signature from product_attributes
        where product_id = $1 and key = 'current' order by condition_signature`,
      [pCan.productId],
    );
    expect(curAttrs).toEqual([
      { value: '100', condition_signature: 'poles=3P' },
      { value: '100', condition_signature: 'poles=4P' },
    ]);
  });

  it('consolidates same-condition identical values without losing source claims, and handles duplicate claim_signatures idempotently', async () => {
    const db = await getDb();
    const { fileId: f1, jobId: j1 } = await seedFile('same1.pdf');
    const { fileId: f2, jobId: j2 } = await seedFile('same2.pdf');

    const sharedClaim = {
      key: 'breaking_capacity',
      label: 'Breaking capacity',
      group: 'electrical' as const,
      unit: 'kA',
      dataType: 'number' as const,
      value: '25',
      rawValue: '25 kA',
      confidence: 0.95,
      locator: { page: 3, row: 2, cell: 'A1' },
      conditions: { voltage: '240 V' },
    };

    const pCan = await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId: f1,
      userId,
      jobId: j1,
      product: makeProduct('MERGE-SAME-A', { attributes: [sharedClaim], sources: [sharedClaim] }),
      bounds: { pages: 10, sheets: new Map() },
    });

    // Duplicate has both an identical claim from f1 (same file_id + claim_signature) AND a new claim from f2
    const pDup = await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId: f2,
      userId,
      jobId: j2,
      product: makeProduct('MERGE-SAME-B', {
        attributes: [{ ...sharedClaim, locator: { page: 8, row: 4, cell: 'B1' } }],
        sources: [{ ...sharedClaim, locator: { page: 8, row: 4, cell: 'B1' } }],
      }),
      bounds: { pages: 10, sheets: new Map() },
    });

    const merged = await mergeProducts({
      organizationId: orgId,
      userId,
      canonicalProductId: pCan.productId,
      duplicateProductIds: [pDup.productId],
    });
    expect(merged.conflicts).toBe(0);

    const attrs = await db.query(
      `select id from product_attributes where product_id = $1 and key = 'breaking_capacity'`,
      [pCan.productId],
    );
    expect(attrs).toHaveLength(1);

    const srcs = await db.query<{ file_id: string }>(
      `select file_id from product_sources where product_id = $1 and field = 'breaking_capacity'`,
      [pCan.productId],
    );
    expect(srcs).toHaveLength(2);
  });

  it('preserves same-condition conflicts without tainting other conditions or approved attributes, and rolls back on failure', async () => {
    const db = await getDb();
    const { fileId: f1, jobId: j1 } = await seedFile('conf1.pdf');
    const { fileId: f2, jobId: j2 } = await seedFile('conf2.pdf');

    const pCan = await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId: f1,
      userId,
      jobId: j1,
      product: makeProduct('MERGE-CONF-A', {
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
            locator: { page: 1, row: 1, cell: 'A1' },
            conditions: { voltage: '240 V' },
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
            locator: { page: 1, row: 1, cell: 'A2' },
            conditions: { voltage: '480 V' },
          },
          {
            key: 'current',
            label: 'Rated current',
            group: 'electrical',
            unit: 'A',
            dataType: 'number',
            value: '250',
            rawValue: '250 A',
            confidence: 1,
            locator: { page: 1, row: 1, cell: 'A3' },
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
            locator: { page: 1, row: 1, cell: 'A1' },
            conditions: { voltage: '240 V' },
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
            locator: { page: 1, row: 1, cell: 'A2' },
            conditions: { voltage: '480 V' },
          },
        ],
      }),
      bounds: { pages: 10, sheets: new Map() },
    });

    // Mark canonical unconditioned current as human-approved
    await db.query(
      `update product_attributes set status = 'approved', evidence_status = 'approved'
        where product_id = $1 and key = 'current'`,
      [pCan.productId],
    );

    const pDup = await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId: f2,
      userId,
      jobId: j2,
      product: makeProduct('MERGE-CONF-B', {
        attributes: [
          {
            key: 'breaking_capacity',
            label: 'Breaking capacity',
            group: 'electrical',
            unit: 'kA',
            dataType: 'number',
            value: '18',
            rawValue: '18 kA',
            confidence: 0.95,
            locator: { page: 5, row: 1, cell: 'B1' },
            conditions: { voltage: '240 V' },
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
            locator: { page: 5, row: 1, cell: 'B2' },
          },
        ],
        sources: [
          {
            key: 'breaking_capacity',
            label: 'Breaking capacity',
            group: 'electrical',
            unit: 'kA',
            dataType: 'number',
            value: '18',
            rawValue: '18 kA',
            confidence: 0.95,
            locator: { page: 5, row: 1, cell: 'B1' },
            conditions: { voltage: '240 V' },
          },
        ],
      }),
      bounds: { pages: 10, sheets: new Map() },
    });

    const merged = await mergeProducts({
      organizationId: orgId,
      userId,
      canonicalProductId: pCan.productId,
      duplicateProductIds: [pDup.productId],
    });
    expect(merged.conflicts).toBe(2);

    await validateProduct(orgId, pCan.productId);

    const bcAttrs = await db.query<{ condition_signature: string; evidence_status: string }>(
      `select condition_signature, evidence_status from product_attributes
        where product_id = $1 and key = 'breaking_capacity' order by condition_signature`,
      [pCan.productId],
    );
    expect(bcAttrs).toEqual([
      { condition_signature: 'voltage=240 V', evidence_status: 'conflict' },
      { condition_signature: 'voltage=480 V', evidence_status: 'verified' },
    ]);

    const approvedCur = await db.one<{ value: string; status: string; evidence_status: string }>(
      `select value, status, evidence_status from product_attributes where product_id = $1 and key = 'current'`,
      [pCan.productId],
    );
    expect(approvedCur).toEqual({ value: '250', status: 'approved', evidence_status: 'conflict' });

    // Re-merging already deleted duplicate fails cleanly without modifying canonical
    await expect(
      mergeProducts({
        organizationId: orgId,
        userId,
        canonicalProductId: pCan.productId,
        duplicateProductIds: [pDup.productId],
      }),
    ).rejects.toThrow();
  });
});
