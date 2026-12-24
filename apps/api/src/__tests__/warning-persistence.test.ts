process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { getDb, migrate } from '../db/index.js';
import { runExport } from '../services/export.js';
import { classifyExtractionWarning, persistExtraction } from '../services/ingestion.js';
import type { ExtractedProduct } from '../services/extract/types.js';

async function seedFixture() {
  const db = await getDb();
  const orgId = randomUUID();
  const projectId = randomUUID();
  const fileId = randomUUID();
  const userId = randomUUID();
  const jobId1 = randomUUID();
  const jobId2 = randomUUID();

  await db.query('insert into organizations (id, name, slug) values ($1, $2, $3)', [orgId, 'Warn Org', `warn-${orgId.slice(0, 8)}`]);
  await db.query('insert into users (id, email, full_name) values ($1, $2, $3)', [userId, `w-${userId.slice(0, 8)}@test.local`, 'Warn User']);
  await db.query('insert into organization_members (organization_id, user_id, role) values ($1, $2, $3)', [orgId, userId, 'owner']);
  await db.query('insert into catalogue_projects (id, organization_id, name, created_by) values ($1, $2, $3, $4)', [projectId, orgId, 'Warn Proj', userId]);
  await db.query(
    "insert into uploaded_files (id, organization_id, project_id, file_name, storage_key, mime_type, size_bytes, checksum, uploaded_by, status) values ($1, $2, $3, 'warn.pdf', $4, 'application/pdf', 100, $5, $6, 'queued')",
    [fileId, orgId, projectId, `warn-${fileId}.pdf`, `chk-${fileId}`, userId],
  );
  await db.query(
    "insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress) values ($1, $2, $3, $4, 'completed', 'completed', 100)",
    [jobId1, orgId, projectId, fileId],
  );
  await db.query(
    "insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress) values ($1, $2, $3, $4, 'queued', 'queued', 0)",
    [jobId2, orgId, projectId, fileId],
  );

  return { db, orgId, projectId, fileId, userId, jobId1, jobId2 };
}

function makeProduct(overrides: Partial<ExtractedProduct> = {}): ExtractedProduct {
  return {
    sku: `SKU-${randomUUID().slice(0, 8)}`,
    name: 'Test Breaker',
    description: 'Molded case circuit breaker',
    brand: 'TestBrand',
    category: 'Circuit Breakers',
    attributes: [],
    sources: [],
    confidence: 0.9,
    locator: { page: 1 },
    warnings: [],
    extractionMethod: 'deterministic',
    ...overrides,
  };
}

describe('Phase 2.15.7.1 — Warning Persistence & Evidence Lifecycle', () => {
  beforeAll(async () => {
    const db = await getDb();
    await migrate(db);
  });

  it('classifies warning categories and downgrades evidence only for assumed/ambiguous warnings', () => {
    expect(classifyExtractionWarning('No unit found; assumed A')).toEqual({
      category: 'assumed_unit',
      downgradesEvidence: true,
      ruleCode: 'NORMALIZATION_WARNING',
    });
    expect(classifyExtractionWarning('Not a recognisable IP rating')).toEqual({
      category: 'ambiguous_normalization',
      downgradesEvidence: true,
      ruleCode: 'NORMALIZATION_WARNING',
    });
    expect(classifyExtractionWarning('Converted from in to mm')).toEqual({
      category: 'verified_conversion',
      downgradesEvidence: false,
      ruleCode: 'NORMALIZATION_WARNING',
    });
    expect(classifyExtractionWarning('SKU source physical cell provenance could not be uniquely determined')).toEqual({
      category: 'general_extraction',
      downgradesEvidence: false,
      ruleCode: 'EXTRACTION_WARNING',
    });
  });

  it('persists assumed-unit and ambiguous warnings as unverified while keeping clean and verified-conversion fields verified', async () => {
    const { db, orgId, projectId, fileId, userId, jobId1 } = await seedFixture();
    const bounds = { pages: 5, sheets: new Map<string, number>() };

    const cleanVoltage = {
      key: 'voltage',
      label: 'Voltage',
      group: 'electrical' as const,
      unit: 'V',
      dataType: 'number' as const,
      value: '480',
      rawValue: '480 V',
      sourceContext: '480 V',
      confidence: 0.95,
      locator: { page: 1 },
      extractionMethod: 'deterministic' as const,
    };
    const assumedCurrent = {
      key: 'current',
      label: 'Current',
      group: 'electrical' as const,
      unit: 'A',
      dataType: 'number' as const,
      value: '100',
      rawValue: '100',
      sourceContext: '100',
      confidence: 0.75,
      locator: { page: 1 },
      extractionMethod: 'deterministic' as const,
      warning: 'No unit found; assumed A',
    };
    const ambiguousIp = {
      key: 'protection_rating',
      label: 'Protection rating',
      group: 'mechanical' as const,
      unit: null,
      dataType: 'string' as const,
      value: 'Class II',
      rawValue: 'Class II',
      sourceContext: 'Class II',
      confidence: 0.4,
      locator: { page: 1 },
      extractionMethod: 'deterministic' as const,
      warning: 'Not a recognisable IP rating',
    };
    const convertedWidth = {
      key: 'width',
      label: 'Width',
      group: 'mechanical' as const,
      unit: 'mm',
      dataType: 'number' as const,
      value: '9.525',
      rawValue: '0.375 in (9.525 mm)',
      sourceContext: '0.375 in (9.525 mm)',
      confidence: 0.92,
      locator: { page: 1 },
      extractionMethod: 'deterministic' as const,
      warning: 'Converted from in to mm',
    };

    const product = makeProduct({
      attributes: [cleanVoltage, assumedCurrent, ambiguousIp, convertedWidth],
      sources: [cleanVoltage, assumedCurrent, ambiguousIp, convertedWidth],
      warnings: ['current: No unit found; assumed A', 'SKU source physical cell provenance could not be uniquely determined'],
    });

    const res = await persistExtraction({ organizationId: orgId, projectId, fileId, userId, jobId: jobId1, product, bounds });
    expect(res.created).toBe(true);

    const sources = await db.query<{ id: string; field: string; evidence_status: string; raw_value: string; normalized_value: string }>(
      'select id, field, evidence_status, raw_value, normalized_value from product_sources where product_id = $1',
      [res.productId],
    );
    const byField = new Map(sources.map((s) => [s.field, s]));
    expect(byField.get('voltage')?.evidence_status).toBe('verified');
    expect(byField.get('width')?.evidence_status).toBe('verified');
    expect(byField.get('current')?.evidence_status).toBe('unverified');
    expect(byField.get('protection_rating')?.evidence_status).toBe('unverified');

    const attrs = await db.query<{ key: string; evidence_status: string }>(
      'select key, evidence_status from product_attributes where product_id = $1',
      [res.productId],
    );
    const attrByKey = new Map(attrs.map((a) => [a.key, a.evidence_status]));
    expect(attrByKey.get('voltage')).toBe('verified');
    expect(attrByKey.get('width')).toBe('verified');
    expect(attrByKey.get('current')).toBe('unverified');
    expect(attrByKey.get('protection_rating')).toBe('unverified');

    const issues = await db.query<{ rule_code: string; severity: string; field: string | null; message: string; source_id: string | null }>(
      'select rule_code, severity, field, message, source_id from validation_issues where product_id = $1 order by rule_code, field',
      [res.productId],
    );
    const normCurrent = issues.find((i) => i.rule_code === 'NORMALIZATION_WARNING' && i.field === 'current');
    expect(normCurrent).toBeDefined();
    expect(normCurrent!.severity).toBe('warning');
    expect(normCurrent!.source_id).toBe(byField.get('current')!.id);

    const prodWarn = issues.find((i) => i.rule_code === 'EXTRACTION_WARNING');
    expect(prodWarn).toBeDefined();
    expect(prodWarn!.field).toBeNull();
    expect(prodWarn!.message).toContain('SKU source physical cell provenance');
  });

  it('handles retry idempotency, reviewer-resolved survival, changed warnings, and stale open warning cleanup', async () => {
    const { db, orgId, projectId, fileId, userId, jobId1, jobId2 } = await seedFixture();
    const bounds = { pages: 5, sheets: new Map<string, number>() };

    const currentField = {
      key: 'current',
      label: 'Current',
      group: 'electrical' as const,
      unit: 'A',
      dataType: 'number' as const,
      value: '100',
      rawValue: '100',
      confidence: 0.75,
      locator: { page: 1 },
      warning: 'No unit found; assumed A',
    };
    const p1 = makeProduct({
      sku: 'RETRY-100',
      attributes: [currentField],
      sources: [currentField],
      warnings: ['Stale product warning'],
    });

    const first = await persistExtraction({ organizationId: orgId, projectId, fileId, userId, jobId: jobId1, product: p1, bounds });

    // Retry with same jobId1: zero duplicate issues
    await persistExtraction({ organizationId: orgId, projectId, fileId, userId, jobId: jobId1, product: p1, bounds });
    const afterRetry = await db.query(
      "select id from validation_issues where product_id = $1 and status = 'open'",
      [first.productId],
    );
    expect(afterRetry).toHaveLength(2);

    // Reviewer resolves the current NORMALIZATION_WARNING
    await db.query(
      "update validation_issues set status = 'resolved', resolved_by = $1, resolved_at = now() where product_id = $2 and rule_code = 'NORMALIZATION_WARNING' and field = 'current'",
      [userId, first.productId],
    );

    // Reprocess with jobId2 (deletes & recreates product_sources):
    // - same current warning stays resolved and re-links to new source_id
    // - stale open product warning is removed
    await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId,
      userId,
      jobId: jobId2,
      product: makeProduct({ sku: 'RETRY-100', attributes: [currentField], sources: [currentField], warnings: [] }),
      bounds,
    });

    const newSrc = await db.one<{ id: string }>(
      "select id from product_sources where product_id = $1 and field = 'current'",
      [first.productId],
    );
    const afterReprocess = await db.query<{ rule_code: string; status: string; source_id: string | null; message: string }>(
      'select rule_code, status, source_id, message from validation_issues where product_id = $1',
      [first.productId],
    );
    expect(afterReprocess).toHaveLength(1);
    expect(afterReprocess[0]!.rule_code).toBe('NORMALIZATION_WARNING');
    expect(afterReprocess[0]!.status).toBe('resolved');
    expect(afterReprocess[0]!.source_id).toBe(newSrc!.id);

    // Reprocess with a DIFFERENT warning message on current -> must NOT inherit old resolved status
    const changedField = { ...currentField, warning: 'No unit found; breaking capacity may be in A or kA' };
    await persistExtraction({
      organizationId: orgId,
      projectId,
      fileId,
      userId,
      jobId: jobId1,
      product: makeProduct({ sku: 'RETRY-100', attributes: [changedField], sources: [changedField], warnings: [] }),
      bounds,
    });

    const afterChange = await db.query<{ status: string; message: string }>(
      "select status, message from validation_issues where product_id = $1 and rule_code = 'NORMALIZATION_WARNING' order by created_at asc",
      [first.productId],
    );
    expect(afterChange).toHaveLength(2);
    expect(afterChange.some((i) => i.status === 'resolved' && i.message === 'No unit found; assumed A')).toBe(true);
    expect(afterChange.some((i) => i.status === 'open' && i.message === 'No unit found; breaking capacity may be in A or kA')).toBe(true);
  });

  it('does not block exports on warning-severity issues and enforces tenant isolation', async () => {
    const { db, orgId, projectId, fileId, userId, jobId1 } = await seedFixture();
    const bounds = { pages: 5, sheets: new Map<string, number>() };

    const cleanVoltage = {
      key: 'voltage',
      label: 'Voltage',
      group: 'electrical' as const,
      unit: 'V',
      dataType: 'number' as const,
      value: '230',
      rawValue: '230 V',
      confidence: 0.95,
      locator: { page: 1 },
    };
    const p = makeProduct({
      sku: 'EXP-WARN-1',
      attributes: [cleanVoltage],
      sources: [cleanVoltage],
      warnings: ['Product-level informational warning only'],
    });
    const persisted = await persistExtraction({ organizationId: orgId, projectId, fileId, userId, jobId: jobId1, product: p, bounds });

    // Approve product & attribute for export
    await db.query("update products set status = 'approved' where id = $1", [persisted.productId]);
    await db.query("update product_attributes set status = 'approved' where product_id = $1", [persisted.productId]);

    const exp = await runExport({
      organizationId: orgId,
      projectId,
      format: 'json',
      userId,
      mapping: [
        { column: 'sku', source: 'sku' },
        { column: 'voltage', source: 'attribute:voltage' },
      ],
    });
    expect(exp.status).toBe('succeeded');
    expect(exp.excludedProducts).toBe(0);
    expect(exp.errors).toBe(0);

    // Tenant isolation check
    const otherOrgId = randomUUID();
    const crossOrgIssues = await db.query(
      'select id from validation_issues where organization_id = $1 and product_id = $2',
      [otherOrgId, persisted.productId],
    );
    expect(crossOrgIssues).toHaveLength(0);
    const policy = await db.one<{ polname: string }>(
      "select polname from pg_policy where polrelid = 'validation_issues'::regclass and polname = 'validation_issues_tenant_access'",
    );
    expect(policy?.polname).toBe('validation_issues_tenant_access');
  });

  it('preserves multi-file EXTRACTION_WARNINGs independently, preserves unattributed legacy warnings, and handles file vs product deletion', async () => {
    const { db, orgId, projectId, fileId: fileA, userId, jobId1 } = await seedFixture();
    const fileB = randomUUID();
    const jobB = randomUUID();
    await db.query(
      "insert into uploaded_files (id, organization_id, project_id, file_name, storage_key, mime_type, size_bytes, checksum, uploaded_by, status) values ($1, $2, $3, 'warnB.pdf', $4, 'application/pdf', 100, $5, $6, 'queued')",
      [fileB, orgId, projectId, `warn-${fileB}.pdf`, `chk-${fileB}`, userId],
    );
    await db.query(
      "insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress) values ($1, $2, $3, $4, 'queued', 'queued', 0)",
      [jobB, orgId, projectId, fileB],
    );
    const bounds = { pages: 5, sheets: new Map<string, number>() };

    // 1. fileA creates EXTRACTION_WARNING + NORMALIZATION_WARNING
    const pA = await persistExtraction({
      organizationId: orgId, projectId, fileId: fileA, userId, jobId: jobId1, bounds,
      product: makeProduct({
        sku: 'MULTI-FILE-100',
        attributes: [{ key: 'current', label: 'Current', group: 'electrical', unit: 'A', dataType: 'number', value: '50', rawValue: '50', confidence: 0.75, locator: { page: 1 }, warning: 'No unit found; assumed A' }],
        sources: [{ key: 'current', label: 'Current', group: 'electrical', unit: 'A', dataType: 'number', value: '50', rawValue: '50', confidence: 0.75, locator: { page: 1 }, warning: 'No unit found; assumed A' }],
        warnings: ['File A product-level warning'],
      }),
    });

    // Insert an unattributed legacy warning (file_id = null) on the same product
    await db.query(
      "insert into validation_issues (organization_id, product_id, file_id, rule_code, severity, field, message) values ($1, $2, null, 'EXTRACTION_WARNING', 'warning', null, 'Legacy unattributed warning')",
      [orgId, pA.productId],
    );

    // 2. fileB contributes to SAME product with warnings: [] -> fileA's warnings & legacy warning MUST survive
    await persistExtraction({
      organizationId: orgId, projectId, fileId: fileB, userId, jobId: jobB, bounds,
      product: makeProduct({
        sku: 'MULTI-FILE-100',
        attributes: [{ key: 'voltage', label: 'Voltage', group: 'electrical', unit: 'V', dataType: 'number', value: '480', rawValue: '480 V', confidence: 0.95, locator: { page: 2 } }],
        sources: [{ key: 'voltage', label: 'Voltage', group: 'electrical', unit: 'V', dataType: 'number', value: '480', rawValue: '480 V', confidence: 0.95, locator: { page: 2 } }],
        warnings: [],
      }),
    });

    // 3. fileB also emits its own distinct EXTRACTION_WARNING -> both fileA and fileB warnings coexist
    await persistExtraction({
      organizationId: orgId, projectId, fileId: fileB, userId, jobId: jobB, bounds,
      product: makeProduct({
        sku: 'MULTI-FILE-100',
        warnings: ['File B product-level warning'],
      }),
    });

    const afterMulti = await db.query<{ file_id: string | null; rule_code: string; message: string }>(
      'select file_id, rule_code, message from validation_issues where product_id = $1 order by message',
      [pA.productId],
    );
    expect(afterMulti.some((r) => r.file_id === fileA && r.message === 'File A product-level warning')).toBe(true);
    expect(afterMulti.some((r) => r.file_id === fileA && r.message === 'No unit found; assumed A')).toBe(true);
    expect(afterMulti.some((r) => r.file_id === fileB && r.message === 'File B product-level warning')).toBe(true);
    expect(afterMulti.some((r) => r.file_id === null && r.message === 'Legacy unattributed warning')).toBe(true);

    // 4. Reviewer resolves fileA warning, then fileA is deleted -> issue history survives with file_id = null
    await db.query(
      "update validation_issues set status = 'resolved', resolved_by = $1, resolved_at = now() where product_id = $2 and file_id = $3 and message = 'File A product-level warning'",
      [userId, pA.productId, fileA],
    );
    await db.query('delete from uploaded_files where id = $1', [fileA]);

    const afterFileDelete = await db.query<{ file_id: string | null; status: string; message: string }>(
      "select file_id, status, message from validation_issues where product_id = $1 and message = 'File A product-level warning'",
      [pA.productId],
    );
    expect(afterFileDelete).toHaveLength(1);
    expect(afterFileDelete[0]!.file_id).toBeNull();
    expect(afterFileDelete[0]!.status).toBe('resolved');

    // 5. Product deletion cascades to validation_issues (consistent with hard-deletion policy)
    await db.query('delete from products where id = $1', [pA.productId]);
    const afterProdDelete = await db.query('select id from validation_issues where product_id = $1', [pA.productId]);
    expect(afterProdDelete).toHaveLength(0);
  });

  it('handles concurrent same-file retries, concurrent different-file ingestion, and rejects cross-tenant FKs at DB level', async () => {
    const { db, orgId, projectId, fileId: fileA, userId, jobId1 } = await seedFixture();
    const fileB = randomUUID();
    const jobB = randomUUID();
    await db.query(
      "insert into uploaded_files (id, organization_id, project_id, file_name, storage_key, mime_type, size_bytes, checksum, uploaded_by, status) values ($1, $2, $3, 'concB.pdf', $4, 'application/pdf', 100, $5, $6, 'queued')",
      [fileB, orgId, projectId, `conc-${fileB}.pdf`, `chk-${fileB}`, userId],
    );
    await db.query(
      "insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress) values ($1, $2, $3, $4, 'queued', 'queued', 0)",
      [jobB, orgId, projectId, fileB],
    );
    const bounds = { pages: 5, sheets: new Map<string, number>() };

    // Seed product first so concurrent retries target the same productId
    const seeded = await persistExtraction({
      organizationId: orgId, projectId, fileId: fileA, userId, jobId: jobId1, bounds,
      product: makeProduct({ sku: 'CONC-100', warnings: ['Concurrent warning A'] }),
    });

    // Concurrent same-file retries
    await Promise.all([
      persistExtraction({
        organizationId: orgId, projectId, fileId: fileA, userId, jobId: jobId1, bounds,
        product: makeProduct({ sku: 'CONC-100', warnings: ['Concurrent warning A'] }),
      }),
      persistExtraction({
        organizationId: orgId, projectId, fileId: fileA, userId, jobId: jobId1, bounds,
        product: makeProduct({ sku: 'CONC-100', warnings: ['Concurrent warning A'] }),
      }),
    ]);

    const sameFileCount = await db.query(
      "select id from validation_issues where product_id = $1 and file_id = $2 and message = 'Concurrent warning A' and status = 'open'",
      [seeded.productId, fileA],
    );
    expect(sameFileCount).toHaveLength(1);

    // Concurrent different-file ingestion on same product
    await Promise.all([
      persistExtraction({
        organizationId: orgId, projectId, fileId: fileA, userId, jobId: jobId1, bounds,
        product: makeProduct({ sku: 'CONC-100', warnings: ['Concurrent warning A'] }),
      }),
      persistExtraction({
        organizationId: orgId, projectId, fileId: fileB, userId, jobId: jobB, bounds,
        product: makeProduct({ sku: 'CONC-100', warnings: ['Concurrent warning B'] }),
      }),
    ]);

    const diffFiles = await db.query<{ file_id: string; message: string }>(
      "select file_id, message from validation_issues where product_id = $1 and rule_code = 'EXTRACTION_WARNING' order by message",
      [seeded.productId],
    );
    expect(diffFiles.some((r) => r.file_id === fileA && r.message === 'Concurrent warning A')).toBe(true);
    expect(diffFiles.some((r) => r.file_id === fileB && r.message === 'Concurrent warning B')).toBe(true);

    // Cross-tenant FK rejection: org2 cannot reference org1's product or file
    const org2 = randomUUID();
    await db.query('insert into organizations (id, name, slug) values ($1, $2, $3)', [org2, 'Org2', `o2-${org2.slice(0, 8)}`]);
    await expect(
      db.query(
        "insert into validation_issues (organization_id, product_id, file_id, rule_code, severity, field, message) values ($1, $2, $3, 'EXTRACTION_WARNING', 'warning', null, 'Cross-tenant')",
        [org2, seeded.productId, fileA],
      ),
    ).rejects.toThrow();
  });
});
