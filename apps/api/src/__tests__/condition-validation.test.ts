// Isolated local PGlite setup — never connects to a remote database.
process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { getDb, migrate } from '../db/index.js';
import type { ExtractedProduct } from '../services/extract/types.js';
import { persistExtraction, validateProduct } from '../services/ingestion.js';

function makeProduct(overrides: Partial<ExtractedProduct> = {}): ExtractedProduct {
  return {
    sku: 'VAL-COND-1',
    name: 'Condition Test MCCB',
    description: 'Molded case circuit breaker with condition-scoped ratings',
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

describe('Phase 2.17-R2-C.2.1 — Condition-Aware validateProduct', () => {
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
      'Test Org R2C21',
      `test-org-r2c21-${orgId.slice(0, 8)}`,
    ]);
    await db.query('insert into users (id, email, full_name, password_hash) values ($1, $2, $3, $4)', [
      userId,
      `r2c21-${userId.slice(0, 8)}@example.com`,
      'R2C21 Tester',
      'hash',
    ]);
    await db.query('insert into catalogue_projects (id, organization_id, name, created_by) values ($1, $2, $3, $4)', [
      projectId,
      orgId,
      'R2C21 Project',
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

  it('produces zero conflicts for distinct conditions (240 V vs 480 V, and 4 condition scopes)', async () => {
    const db = await getDb();
    const { fileId, jobId } = await seedFile('multi-cond-clean.pdf');

    const scopes = [
      { cond: { voltage: '240 V' }, val: '25', raw: '25 kA', cell: 'C1' },
      { cond: { voltage: '415 V' }, val: '20', raw: '20 kA', cell: 'C2' },
      { cond: { voltage: '480 V' }, val: '18', raw: '18 kA', cell: 'C3' },
      { cond: { voltage: '690 V' }, val: '10', raw: '10 kA', cell: 'C4' },
    ];

    const product = makeProduct({
      sku: 'MCCB-4COND',
      attributes: scopes.map((s) => ({
        key: 'breaking_capacity',
        label: 'Breaking capacity',
        group: 'electrical',
        unit: 'kA',
        dataType: 'number',
        value: s.val,
        rawValue: s.raw,
        confidence: 0.95,
        locator: { page: 2, row: 3, cell: s.cell },
        conditions: s.cond,
      })),
      sources: scopes.map((s) => ({
        key: 'breaking_capacity',
        label: 'Breaking capacity',
        group: 'electrical',
        unit: 'kA',
        dataType: 'number',
        value: s.val,
        rawValue: s.raw,
        confidence: 0.95,
        locator: { page: 2, row: 3, cell: s.cell },
        conditions: s.cond,
      })),
    });

    const persisted = await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId,
      userId,
      jobId,
      product,
      bounds: { pages: 10, sheets: new Map() },
    });

    await validateProduct(orgId, persisted.productId);
    await validateProduct(orgId, persisted.productId);

    const conflicts = await db.query(
      `select id, message from validation_issues where product_id = $1 and rule_code = 'CONFLICT_SPEC' and status = 'open'`,
      [persisted.productId],
    );
    expect(conflicts).toHaveLength(0);

    const srcs = await db.query<{ normalized_value: string; evidence_status: string; condition_signature: string }>(
      `select normalized_value, evidence_status, condition_signature
         from product_sources where product_id = $1 and field = 'breaking_capacity' order by normalized_value`,
      [persisted.productId],
    );
    expect(srcs).toHaveLength(4);
    expect(srcs.every((s) => s.evidence_status === 'verified')).toBe(true);
  });

  it('detects same-condition conflict (25 kA vs 18 kA @ 240 V) without tainting 480 V, and stays idempotent across repeated validateProduct', async () => {
    const db = await getDb();
    const { fileId: f1, jobId: j1 } = await seedFile('doc-a.pdf');
    const { fileId: f2, jobId: j2 } = await seedFile('doc-b.pdf');

    const p1 = makeProduct({
      sku: 'MCCB-CONFLICT-240',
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
    });

    const r1 = await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId: f1,
      userId,
      jobId: j1,
      product: p1,
      bounds: { pages: 10, sheets: new Map() },
    });

    const p2 = makeProduct({
      sku: 'MCCB-CONFLICT-240',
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
          locator: { page: 4, row: 2, cell: 'B1' },
          conditions: { voltage: '240v' }, // canonicalizes to voltage=240 V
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
          locator: { page: 4, row: 2, cell: 'B1' },
          conditions: { voltage: '240v' },
        },
      ],
    });

    await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId: f2,
      userId,
      jobId: j2,
      product: p2,
      bounds: { pages: 10, sheets: new Map() },
    });

    await validateProduct(orgId, r1.productId);
    await validateProduct(orgId, r1.productId);

    const issues = await db.query<{ field: string; message: string }>(
      `select field, message from validation_issues
        where product_id = $1 and rule_code = 'CONFLICT_SPEC' and status = 'open'`,
      [r1.productId],
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]!.message).toContain('[voltage=240 V]');

    const srcs = await db.query<{ normalized_value: string; condition_signature: string; evidence_status: string }>(
      `select normalized_value, condition_signature, evidence_status
         from product_sources where product_id = $1 and field = 'breaking_capacity' order by normalized_value`,
      [r1.productId],
    );
    expect(srcs).toEqual([
      { normalized_value: '10', condition_signature: 'voltage=480 V', evidence_status: 'verified' },
      { normalized_value: '18', condition_signature: 'voltage=240 V', evidence_status: 'conflict' },
      { normalized_value: '25', condition_signature: 'voltage=240 V', evidence_status: 'conflict' },
    ]);

    const attrs = await db.query<{ value: string; condition_signature: string; evidence_status: string }>(
      `select value, condition_signature, evidence_status
         from product_attributes where product_id = $1 and key = 'breaking_capacity' order by value`,
      [r1.productId],
    );
    expect(attrs).toEqual([
      { value: '10', condition_signature: 'voltage=480 V', evidence_status: 'verified' },
      { value: '25', condition_signature: 'voltage=240 V', evidence_status: 'conflict' },
    ]);
  });

  it('retains repeated identical 25 kA claims across separate sources without false conflict, and preserves legacy unconditioned conflict detection', async () => {
    const db = await getDb();
    const { fileId: f1, jobId: j1 } = await seedFile('rep-1.pdf');
    const { fileId: f2, jobId: j2 } = await seedFile('rep-2.pdf');

    const pA = makeProduct({
      sku: 'MCCB-REPEAT-25',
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
          locator: { page: 5, row: 1, cell: 'C1' },
          conditions: { voltage: '240 V', frequency: '50 Hz' },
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
          locator: { page: 5, row: 1, cell: 'C2' },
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
          locator: { page: 5, row: 1, cell: 'C1' },
          conditions: { voltage: '240 V', frequency: '50 Hz' },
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
          locator: { page: 5, row: 1, cell: 'C2' },
        },
      ],
    });

    const pB = makeProduct({
      sku: 'MCCB-REPEAT-25',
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
          locator: { page: 12, row: 4, cell: 'D1' },
          conditions: { frequency: '50hz', voltage: '240v' },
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
          locator: { page: 12, row: 4, cell: 'D2' },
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
          locator: { page: 12, row: 4, cell: 'D1' },
          conditions: { frequency: '50hz', voltage: '240v' },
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
          locator: { page: 12, row: 4, cell: 'D2' },
        },
      ],
    });

    const rA = await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId: f1,
      userId,
      jobId: j1,
      product: pA,
      bounds: { pages: 20, sheets: new Map() },
    });
    await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId: f2,
      userId,
      jobId: j2,
      product: pB,
      bounds: { pages: 20, sheets: new Map() },
    });

    await validateProduct(orgId, rA.productId);

    // breaking_capacity (same 25 kA across 2 sources) -> verified, 0 conflicts
    const bcSrcs = await db.query<{ evidence_status: string }>(
      `select evidence_status from product_sources where product_id = $1 and field = 'breaking_capacity'`,
      [rA.productId],
    );
    expect(bcSrcs).toHaveLength(2);
    expect(bcSrcs.every((s) => s.evidence_status === 'verified')).toBe(true);

    // unconditioned current (250 A vs 400 A) -> legacy CONFLICT_SPEC preserved
    const issues = await db.query<{ field: string; message: string }>(
      `select field, message from validation_issues
        where product_id = $1 and rule_code = 'CONFLICT_SPEC' and status = 'open'`,
      [rA.productId],
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]!.field).toBe('current');
    expect(issues[0]!.message).toContain('Rated current has 2 conflicting values');
  });
});
