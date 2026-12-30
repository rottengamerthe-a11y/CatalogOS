// Isolated local PGlite setup — never connects to a remote database.
process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

import { describe, expect, it, beforeAll } from 'vitest';
import ExcelJS from 'exceljs';
import { randomUUID } from 'node:crypto';
import { getDb, migrate } from '../db/index.js';
import { getStorage } from '../storage/index.js';
import {
  buildCanonicalLongCsv,
  buildJsonExport,
  buildXlsxExport,
  resolveRow,
  runExport,
  validateExportMapping,
  type ExportProductRow,
} from '../services/export.js';

function parseCsvRows(csvText: string): string[][] {
  const clean = csvText.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && clean[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i++;
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

describe('Phase 2.17-R2-C.2.5 — Condition-Aware Export', () => {
  let orgId: string;
  let projectId: string;
  let userId: string;
  let productId: string;

  beforeAll(async () => {
    const db = await getDb();
    await migrate(db);
    orgId = randomUUID();
    projectId = randomUUID();
    userId = randomUUID();
    productId = randomUUID();

    await db.query(
      `insert into organizations (id, name, slug) values ($1, $2, $3)`,
      [orgId, 'Condition Export Org', `cond-exp-${orgId.slice(0, 8)}`],
    );
    await db.query(
      `insert into users (id, email, full_name, password_hash) values ($1, $2, $3, $4)`,
      [userId, `exp-${userId.slice(0, 8)}@test.local`, 'Exporter', 'hash'],
    );
    await db.query(
      `insert into catalogue_projects (id, organization_id, name, created_by) values ($1, $2, $3, $4)`,
      [projectId, orgId, 'Switchgear Catalogue', userId],
    );
    await db.query(
      `insert into products (id, organization_id, project_id, sku, name, brand, category, status)
       values ($1, $2, $3, $4, $5, $6, $7, 'approved')`,
      [productId, orgId, projectId, 'NSX100F-EXP', 'Compact NSX100F', 'Schneider', 'MCCB'],
    );

    const fileA = randomUUID();
    const fileB = randomUUID();
    await db.query(
      `insert into uploaded_files (id, organization_id, project_id, file_name, storage_key, format, mime_type, size_bytes, checksum, status, uploaded_by)
       values ($1, $2, $3, 'datasheet-a.pdf', 'k1', 'pdf', 'application/pdf', 1024, 'sha-1', 'processed', $5),
              ($4, $2, $3, 'datasheet-b.pdf', 'k2', 'pdf', 'application/pdf', 1024, 'sha-2', 'processed', $5)`,
      [fileA, orgId, projectId, fileB, userId],
    );

    const src240A = randomUUID();
    const src240B = randomUUID();
    const src480 = randomUUID();
    const srcCur = randomUUID();

    await db.query(
      `insert into product_sources (
         id, organization_id, product_id, file_id, locator, raw_value, normalized_value, unit,
         field, field_label, condition_signature, source_context, extraction_method, evidence_status, confidence, claim_signature
       ) values
         ($1, $2, $3, $4, '{"page":10,"row":2}'::jsonb, '25 kA', '25', 'kA', 'breaking_capacity', 'Breaking capacity', 'configuration=Icu|voltage=240 V', '240 V Icu', 'deterministic', 'verified', 0.96, 'sig-240-a'),
         ($5, $2, $3, $6, '{"page":4,"row":7}'::jsonb, '25 kA', '25', 'kA', 'breaking_capacity', 'Breaking capacity', 'configuration=Icu|voltage=240 V', 'Summary 240 V Icu', 'deterministic', 'verified', 0.94, 'sig-240-b'),
         ($7, $2, $3, $4, '{"page":10,"row":3}'::jsonb, '18 kA', '18', 'kA', 'breaking_capacity', 'Breaking capacity', 'configuration=Icu|voltage=480 V', '480 V Icu', 'deterministic', 'verified', 0.95, 'sig-480'),
         ($8, $2, $3, $4, '{"page":10,"row":1}'::jsonb, '100 A', '100', 'A', 'current', 'Rated current', '', 'Rated current 100 A', 'deterministic', 'approved', 0.99, 'sig-cur')`,
      [src240A, orgId, productId, fileA, src240B, fileB, src480, srcCur],
    );

    await db.query(
      `insert into product_attributes (
         id, organization_id, product_id, key, label, group_name, value, unit, data_type,
         conditions, condition_signature, raw_value, source_id, status, evidence_status, value_source, manual_value, confidence
       ) values
         ($1, $2, $3, 'breaking_capacity', 'Breaking capacity', 'electrical', '25', 'kA', 'number',
          '{"voltage":"240 V","configuration":"Icu"}'::jsonb, 'configuration=Icu|voltage=240 V', '25 kA', $4, 'approved', 'verified', 'evidence', null, 0.96),
         ($5, $2, $3, 'breaking_capacity', 'Breaking capacity', 'electrical', '18', 'kA', 'number',
          '{"voltage":"480 V","configuration":"Icu"}'::jsonb, 'configuration=Icu|voltage=480 V', '18 kA', $6, 'approved', 'verified', 'evidence', null, 0.95),
         ($7, $2, $3, 'current', 'Rated current', 'electrical', '125', 'A', 'number',
          null, '', '100 A', $8, 'approved', 'approved', 'manual', '125', 1.0)`,
      [randomUUID(), orgId, productId, src240A, randomUUID(), src480, randomUUID(), srcCur],
    );
  });

  it('exports canonical lossless long-form CSV with distinct condition rows, multi-source claims, manual override, and raw value', async () => {
    const db = await getDb();
    const res = await runExport({
      organizationId: orgId,
      userId,
      projectId,
      format: 'csv',
    });
    expect(res.status).toBe('succeeded');

    const job = await db.one<{ storage_key: string }>('select storage_key from export_jobs where id = $1', [res.jobId]);
    const csvText = (await getStorage().get(job!.storage_key)).toString('utf8');
    const parsed = parseCsvRows(csvText);

    const headers = parsed[0]!;
    expect(headers).toContain('Condition signature');
    expect(headers).toContain('Conditions JSON');
    expect(headers).toContain('Source claims');

    const dataRows = parsed.slice(1);
    expect(dataRows).toHaveLength(3);

    const col = (name: string) => headers.indexOf(name);
    const bc240 = dataRows.find(
      (r) => r[col('Attribute key')] === 'breaking_capacity' && r[col('Condition signature')] === 'configuration=Icu|voltage=240 V',
    );
    const bc480 = dataRows.find(
      (r) => r[col('Attribute key')] === 'breaking_capacity' && r[col('Condition signature')] === 'configuration=Icu|voltage=480 V',
    );
    const cur = dataRows.find((r) => r[col('Attribute key')] === 'current');

    expect(bc240).toBeTruthy();
    expect(bc240![col('Value')]).toBe('25');
    expect(bc240![col('Unit')]).toBe('kA');
    expect(JSON.parse(bc240![col('Conditions JSON')]!)).toEqual({ voltage: '240 V', configuration: 'Icu' });
    expect(bc240![col('Raw value')]).toBe('25 kA');
    expect(bc240![col('Source count')]).toBe('2');
    const claims240 = JSON.parse(bc240![col('Source claims')]!) as { fileName: string }[];
    expect(claims240.map((c) => c.fileName).sort()).toEqual(['datasheet-a.pdf', 'datasheet-b.pdf']);

    expect(bc480).toBeTruthy();
    expect(bc480![col('Value')]).toBe('18');
    expect(bc480![col('Unit')]).toBe('kA');

    expect(cur).toBeTruthy();
    expect(cur![col('Condition signature')]).toBe('');
    expect(cur![col('Conditions JSON')]).toBe('');
    expect(cur![col('Value')]).toBe('125');
    expect(cur![col('Raw value')]).toBe('100 A');
    expect(cur![col('Value source')]).toBe('manual');
    expect(cur![col('Manual value')]).toBe('125');
  });

  it('exports wide-format mapped CSV without silently overwriting same-key condition attributes', async () => {
    const db = await getDb();
    const res = await runExport({
      organizationId: orgId,
      userId,
      projectId,
      format: 'csv',
      mapping: [
        { column: 'SKU', source: 'field', attributeKey: 'sku' },
        { column: 'Breaking capacity (all)', source: 'attribute', attributeKey: 'breaking_capacity' },
        {
          column: 'Breaking capacity @ 240V',
          source: 'attribute',
          attributeKey: 'breaking_capacity',
          conditionSignature: 'configuration=Icu|voltage=240 V',
        },
        { column: 'Specs', source: 'attributes' },
      ],
    });
    expect(res.status).toBe('succeeded');

    const job = await db.one<{ storage_key: string }>('select storage_key from export_jobs where id = $1', [res.jobId]);
    const csvText = (await getStorage().get(job!.storage_key)).toString('utf8');
    const parsed = parseCsvRows(csvText);

    expect(parsed[0]).toEqual(['SKU', 'Breaking capacity (all)', 'Breaking capacity @ 240V', 'Specs']);
    expect(parsed[1]![0]).toBe('NSX100F-EXP');
    expect(parsed[1]![1]).toContain('25 kA');
    expect(parsed[1]![1]).toContain('18 kA');
    expect(parsed[1]![2]).toBe('25 kA');
    expect(parsed[1]![3]).toContain('Breaking capacity (240 V, Icu): 25 kA');
    expect(parsed[1]![3]).toContain('Breaking capacity (480 V, Icu): 18 kA');
  });

  it('exports XLSX workbook with Products, Attributes, and Source evidence worksheets', async () => {
    const db = await getDb();
    const res = await runExport({
      organizationId: orgId,
      userId,
      projectId,
      format: 'xlsx',
    });
    expect(res.status).toBe('succeeded');

    const job = await db.one<{ storage_key: string }>('select storage_key from export_jobs where id = $1', [res.jobId]);
    const buf = await getStorage().get(job!.storage_key);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as unknown as ArrayBuffer);

    const productsSheet = wb.getWorksheet('Catalogue');
    const attrSheet = wb.getWorksheet('Attributes');
    const sourceSheet = wb.getWorksheet('Source evidence');
    expect(productsSheet).toBeTruthy();
    expect(attrSheet).toBeTruthy();
    expect(sourceSheet).toBeTruthy();

    expect(productsSheet!.rowCount).toBe(2);
    expect(attrSheet!.rowCount).toBe(4); // 1 header + 3 condition-scoped attributes
    expect(sourceSheet!.rowCount).toBe(5); // 1 header + 4 source claims

    const attrRows: string[][] = [];
    attrSheet!.eachRow((row, idx) => {
      if (idx > 1) attrRows.push((row.values as unknown[]).slice(1).map((v) => String(v ?? '')));
    });
    expect(attrRows.filter((r) => r[3] === 'breaking_capacity')).toHaveLength(2);
    expect(attrRows.some((r) => r[9] === 'configuration=Icu|voltage=240 V' && r[5] === '25')).toBe(true);
    expect(attrRows.some((r) => r[9] === 'configuration=Icu|voltage=480 V' && r[5] === '18')).toBe(true);
    expect(attrRows.some((r) => r[3] === 'current' && r[13] === 'manual' && r[14] === '125')).toBe(true);
  });

  it('exports lossless JSON with _meta.attributes array, _meta.sources array, and collision-safe _meta.specifications', async () => {
    const db = await getDb();
    const res = await runExport({
      organizationId: orgId,
      userId,
      projectId,
      format: 'json',
    });
    expect(res.status).toBe('succeeded');

    const job = await db.one<{ storage_key: string }>('select storage_key from export_jobs where id = $1', [res.jobId]);
    const json = JSON.parse((await getStorage().get(job!.storage_key)).toString('utf8')) as Array<{
      SKU: string;
      _meta: {
        productId: string;
        specifications: Record<string, { value: string; unit: string | null }>;
        attributes: Array<{
          key: string;
          value: string;
          unit: string | null;
          conditions: Record<string, string> | null;
          conditionSignature: string;
          rawValue: string | null;
          valueSource: string;
          manualValue: string | null;
          sources: Array<{ fileName: string | null }>;
        }>;
        sources: Array<{ field: string; conditionSignature: string; rawValue: string }>;
      };
    }>;

    expect(json).toHaveLength(1);
    const meta = json[0]!._meta;
    expect(meta.productId).toBe(productId);
    expect(meta.attributes).toHaveLength(3);
    expect(meta.sources).toHaveLength(4);

    const a240 = meta.attributes.find((a) => a.conditionSignature === 'configuration=Icu|voltage=240 V');
    const a480 = meta.attributes.find((a) => a.conditionSignature === 'configuration=Icu|voltage=480 V');
    const aCur = meta.attributes.find((a) => a.key === 'current');

    expect(a240?.conditions).toEqual({ voltage: '240 V', configuration: 'Icu' });
    expect(a240?.sources).toHaveLength(2);
    expect(a480?.value).toBe('18');
    expect(aCur?.conditions).toBeNull();
    expect(aCur?.conditionSignature).toBe('');
    expect(aCur?.valueSource).toBe('manual');
    expect(aCur?.manualValue).toBe('125');
    expect(aCur?.rawValue).toBe('100 A');

    expect(meta.specifications['breaking_capacity [configuration=Icu|voltage=240 V]']).toEqual({ value: '25', unit: 'kA' });
    expect(meta.specifications['breaking_capacity [configuration=Icu|voltage=480 V]']).toEqual({ value: '18', unit: 'kA' });
    expect(meta.specifications.current).toEqual({ value: '125', unit: 'A' });
  });

  it('preserves same-condition conflicting claims across CSV, XLSX, and JSON serializers without picking one silently', async () => {
    const productWithConflict: ExportProductRow = {
      id: 'prod-conflict',
      sku: 'CONF-1',
      name: 'Conflicting Breaker',
      description: null,
      brand: 'Eaton',
      category: 'MCCB',
      status: 'needs_review',
      completeness: 50,
      class_code: null,
      class_name: null,
      classification_status: null,
      critical_issues: [],
      open_issues: 1,
      conflict_claims: 2,
      unapproved_attributes: 1,
      unverified_attributes: 1,
      attributes: [
        {
          id: 'attr-conf',
          key: 'breaking_capacity',
          label: 'Breaking capacity',
          value: '25',
          unit: 'kA',
          data_type: 'number',
          conditions: { voltage: '240 V' },
          condition_signature: 'voltage=240 V',
          raw_value: '25 kA',
          status: 'extracted',
          evidence_status: 'conflict',
          value_source: 'evidence',
          manual_value: null,
          source_id: 'src-c1',
        },
      ],
      sources: [
        {
          id: 'src-c1',
          file_id: 'f1',
          file_name: 'doc1.pdf',
          field: 'breaking_capacity',
          field_label: 'Breaking capacity',
          condition_signature: 'voltage=240 V',
          raw_value: '25 kA',
          normalized_value: '25',
          unit: 'kA',
          evidence_status: 'conflict',
          confidence: 0.9,
          extraction_method: 'deterministic',
          provider: null,
          locator: { page: 1 },
          source_context: '240 V: 25 kA',
          reviewed_by: null,
          reviewed_at: null,
        },
        {
          id: 'src-c2',
          file_id: 'f2',
          file_name: 'doc2.pdf',
          field: 'breaking_capacity',
          field_label: 'Breaking capacity',
          condition_signature: 'voltage=240 V',
          raw_value: '36 kA',
          normalized_value: '36',
          unit: 'kA',
          evidence_status: 'conflict',
          confidence: 0.9,
          extraction_method: 'deterministic',
          provider: null,
          locator: { page: 5 },
          source_context: '240 V: 36 kA',
          reviewed_by: null,
          reviewed_at: null,
        },
      ],
    };

    const csv = buildCanonicalLongCsv([productWithConflict]);
    const csvRows = parseCsvRows(csv);
    expect(csvRows[1]![csvRows[0]!.indexOf('Evidence status')]).toBe('conflict');
    expect(csvRows[1]![csvRows[0]!.indexOf('Source count')]).toBe('2');
    expect(csvRows[1]![csvRows[0]!.indexOf('Source claims')]).toContain('36 kA');

    const mapped = resolveRow(productWithConflict, [{ column: 'SKU', source: 'field', attributeKey: 'sku' }]);
    const json = buildJsonExport([productWithConflict], [mapped]);
    expect(json[0]!._meta.sources).toHaveLength(2);
    expect(json[0]!._meta.sources.map((s) => s.rawValue)).toEqual(['25 kA', '36 kA']);

    const xlsxBuf = await buildXlsxExport([productWithConflict], [mapped], ['SKU']);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf as unknown as ArrayBuffer);
    expect(wb.getWorksheet('Source evidence')!.rowCount).toBe(3); // header + both conflicting claims
  });
});

describe('Phase 3.20 — Product Identity Export Integration', () => {
  let orgId: string;
  let projectId: string;
  let userId: string;

  beforeAll(async () => {
    const db = await getDb();
    await migrate(db);
    orgId = randomUUID();
    projectId = randomUUID();
    userId = randomUUID();

    await db.query(
      `insert into organizations (id, name, slug) values ($1, $2, $3)`,
      [orgId, 'Identity Export Org', `id-exp-${orgId.slice(0, 8)}`],
    );
    await db.query(
      `insert into users (id, email, full_name, password_hash) values ($1, $2, $3, $4)`,
      [userId, `id-exp-${userId.slice(0, 8)}@test.local`, 'Exporter', 'hash'],
    );
    await db.query(
      `insert into catalogue_projects (id, organization_id, name, created_by) values ($1, $2, $3, $4)`,
      [projectId, orgId, 'Identity Export Project', userId],
    );

    const products = [
      { sku: 'ID-SRC-1', name: 'Source Breaker 100A', family: 'DPX3 160', status: 'source_name', cat: 'Circuit breakers' },
      { sku: 'ID-FAM-2', name: 'DPX3 250', family: 'DPX3 250', status: 'family_fallback', cat: 'Circuit breakers' },
      { sku: 'ID-PH-3', name: 'Product ID-PH-3', family: null, status: 'placeholder_sku', cat: null },
      { sku: 'ID-MAN-4', name: 'Manual Corrected Breaker 4P', family: 'EasyPact EZC', status: 'manual', cat: 'Molded Case' },
    ];
    for (const p of products) {
      await db.query(
        `insert into products (id, organization_id, project_id, sku, name, product_family, name_resolution_status, category, status)
         values ($1, $2, $3, $4, $5, $6, $7, $8, 'approved')`,
        [randomUUID(), orgId, projectId, p.sku, p.name, p.family, p.status, p.cat],
      );
    }
  });

  it('exports product_family and name_resolution_status across XLSX, JSON, canonical long CSV, and custom templates while preserving all 4 statuses and nulls', async () => {
    const db = await getDb();

    // 1. Default XLSX export includes Product family and Name resolution status
    const xlsxRes = await runExport({ organizationId: orgId, userId, projectId, format: 'xlsx' });
    expect(xlsxRes.status).toBe('succeeded');
    const xlsxJob = await db.one<{ storage_key: string }>('select storage_key from export_jobs where id = $1', [xlsxRes.jobId]);
    const xlsxBuf = await getStorage().get(xlsxJob!.storage_key);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf as unknown as ArrayBuffer);
    const catSheet = wb.getWorksheet('Catalogue')!;
    const headers = (catSheet.getRow(1).values as unknown[]).slice(1).map((v) => String(v ?? ''));
    expect(headers).toContain('Product family');
    expect(headers).toContain('Name resolution status');
    const famIdx = headers.indexOf('Product family') + 1;
    const statusIdx = headers.indexOf('Name resolution status') + 1;
    const skuIdx = headers.indexOf('SKU') + 1;
    const catIdx = headers.indexOf('Category') + 1;
    const xlsxBySku = new Map<string, { family: string; status: string; category: string }>();
    for (let r = 2; r <= catSheet.rowCount; r++) {
      const row = catSheet.getRow(r);
      xlsxBySku.set(String(row.getCell(skuIdx).value ?? ''), {
        family: String(row.getCell(famIdx).value ?? ''),
        status: String(row.getCell(statusIdx).value ?? ''),
        category: String(row.getCell(catIdx).value ?? ''),
      });
    }
    expect(xlsxBySku.get('ID-SRC-1')).toEqual({ family: 'DPX3 160', status: 'source_name', category: 'Circuit breakers' });
    expect(xlsxBySku.get('ID-FAM-2')).toEqual({ family: 'DPX3 250', status: 'family_fallback', category: 'Circuit breakers' });
    expect(xlsxBySku.get('ID-PH-3')).toEqual({ family: '', status: 'placeholder_sku', category: '' });
    expect(xlsxBySku.get('ID-MAN-4')).toEqual({ family: 'EasyPact EZC', status: 'manual', category: 'Molded Case' });

    // 2. Default JSON export includes both fields on records and in _meta (preserving null)
    const jsonRes = await runExport({ organizationId: orgId, userId, projectId, format: 'json' });
    expect(jsonRes.status).toBe('succeeded');
    const jsonJob = await db.one<{ storage_key: string }>('select storage_key from export_jobs where id = $1', [jsonRes.jobId]);
    const jsonPayload = JSON.parse((await getStorage().get(jsonJob!.storage_key)).toString('utf8')) as Array<Record<string, unknown>>;
    const manualJson = jsonPayload.find((r) => r.SKU === 'ID-MAN-4')!;
    const nullFamJson = jsonPayload.find((r) => r.SKU === 'ID-PH-3')!;
    expect(manualJson['Product family']).toBe('EasyPact EZC');
    expect(manualJson['Name resolution status']).toBe('manual');
    expect((manualJson._meta as Record<string, unknown>).productFamily).toBe('EasyPact EZC');
    expect((manualJson._meta as Record<string, unknown>).nameResolutionStatus).toBe('manual');
    expect(nullFamJson['Product family']).toBe('');
    expect((nullFamJson._meta as Record<string, unknown>).productFamily).toBeNull();
    expect((nullFamJson._meta as Record<string, unknown>).nameResolutionStatus).toBe('placeholder_sku');

    // 3. Canonical long CSV (default CSV without template) includes both fields
    const longCsvRes = await runExport({ organizationId: orgId, userId, projectId, format: 'csv' });
    expect(longCsvRes.status).toBe('succeeded');
    const longCsvJob = await db.one<{ storage_key: string }>('select storage_key from export_jobs where id = $1', [longCsvRes.jobId]);
    const longCsvRows = parseCsvRows((await getStorage().get(longCsvJob!.storage_key)).toString('utf8'));
    const longHeaders = longCsvRows[0]!;
    expect(longHeaders).toContain('Product family');
    expect(longHeaders).toContain('Name resolution status');
    const longManRow = longCsvRows.find((r) => r[longHeaders.indexOf('SKU')] === 'ID-MAN-4')!;
    expect(longManRow[longHeaders.indexOf('Product family')]).toBe('EasyPact EZC');
    expect(longManRow[longHeaders.indexOf('Name resolution status')]).toBe('manual');

    // 4. Custom template validation & mapped CSV export support both fields
    const customMapping = [
      { column: 'Part Number', source: 'field' as const, attributeKey: 'sku' },
      { column: 'Family', source: 'field' as const, attributeKey: 'product_family' },
      { column: 'Identity State', source: 'field' as const, attributeKey: 'name_resolution_status' },
    ];
    await expect(validateExportMapping(orgId, customMapping)).resolves.toBeUndefined();
    const tplId = randomUUID();
    await db.query(
      `insert into export_templates (id, organization_id, name, format, mapping, filters, is_default)
       values ($1, $2, 'Identity Template', 'csv', $3::jsonb, '{}'::jsonb, false)`,
      [tplId, orgId, JSON.stringify(customMapping)],
    );
    const customCsvRes = await runExport({ organizationId: orgId, userId, projectId, format: 'csv', templateId: tplId });
    expect(customCsvRes.status).toBe('succeeded');
    const customCsvJob = await db.one<{ storage_key: string }>('select storage_key from export_jobs where id = $1', [customCsvRes.jobId]);
    const customRows = parseCsvRows((await getStorage().get(customCsvJob!.storage_key)).toString('utf8'));
    expect(customRows[0]).toEqual(['Part Number', 'Family', 'Identity State']);
    const customMan = customRows.find((r) => r[0] === 'ID-MAN-4')!;
    expect(customMan).toEqual(['ID-MAN-4', 'EasyPact EZC', 'manual']);

    // 5. Backward compatibility: legacy template without identity columns continues to work
    const legacyTplId = randomUUID();
    await db.query(
      `insert into export_templates (id, organization_id, name, format, mapping, filters, is_default)
       values ($1, $2, 'Legacy Template', 'csv', $3::jsonb, '{}'::jsonb, false)`,
      [legacyTplId, orgId, JSON.stringify([{ column: 'SKU', source: 'field', attributeKey: 'sku' }])],
    );
    const legacyRes = await runExport({ organizationId: orgId, userId, projectId, format: 'csv', templateId: legacyTplId });
    expect(legacyRes.status).toBe('succeeded');
  });
});
