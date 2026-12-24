import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import ExcelJS from 'exceljs';
import { ATTRIBUTE_BY_KEY } from '@catalogos/shared';
import { buildApp } from '../app.js';
import { getDb } from '../db/index.js';
import { parseValue } from '../services/extract/value.js';
import { extractFromSheet, parseCsv } from '../services/extract/spreadsheet.js';
import { persistExtraction } from '../services/ingestion.js';
import { getStorage } from '../storage/index.js';

let app: FastifyInstance;

const FULL_MAPPING = [
  { column: 'SKU', source: 'field', attributeKey: 'sku' },
  { column: 'Product name', source: 'field', attributeKey: 'name' },
  { column: 'Description', source: 'field', attributeKey: 'description' },
  { column: 'Brand', source: 'field', attributeKey: 'brand' },
  { column: 'Category', source: 'field', attributeKey: 'category' },
  { column: 'ETIM class', source: 'classification', attributeKey: 'etim_class' },
  { column: 'Specifications', source: 'attributes' },
  { column: 'Status', source: 'field', attributeKey: 'status' },
];

interface Session {
  token: string;
  organization: { id: string; name: string };
  user: { id: string };
}

async function register(organizationName: string, email: string): Promise<Session> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password123', fullName: 'Test Owner', organizationName },
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json() as Session;
}

async function createProject(session: Session, name = 'Test catalogue') {
  const response = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { authorization: `Bearer ${session.token}` },
    payload: { name },
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json() as { id: string; name: string };
}

async function createFile(session: Session, projectId: string, fileName: string) {
  const db = await getDb();
  const row = await db.one<{ id: string }>(
    `insert into uploaded_files
       (organization_id, project_id, file_name, mime_type, size_bytes, checksum, storage_key, status)
     values ($1, $2, $3, 'text/csv', 128, $4, $5, 'processed') returning id`,
    [session.organization.id, projectId, fileName, `checksum-${fileName}`, `uploads/${fileName}`],
  );
  return row!.id;
}

function sheetFromCsv(csv: string) {
  return { name: 'Products', rows: parseCsv(csv), sourceType: 'spreadsheet' as const };
}

async function createProduct(
  session: Session,
  projectId: string,
  sku: string,
  overrides: {
    name?: string;
    status?: string;
    description?: string | null;
    brand?: string | null;
    category?: string | null;
  } = {},
): Promise<string> {
  const db = await getDb();
  const row = await db.one<{ id: string }>(
    `insert into products (organization_id, project_id, sku, name, status, description, brand, category)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
    [
      session.organization.id,
      projectId,
      sku,
      overrides.name ?? `Product ${sku}`,
      overrides.status ?? 'approved',
      overrides.description ?? null,
      overrides.brand ?? null,
      overrides.category ?? null,
    ],
  );
  return row!.id;
}

async function addAttribute(
  session: Session,
  productId: string,
  key: string,
  label: string,
  value: string,
  status: string,
  unit: string | null = null,
  dataType = 'string',
  evidenceStatus = 'verified',
): Promise<void> {
  const db = await getDb();
  await db.query(
    `insert into product_attributes
       (organization_id, product_id, key, label, group_name, value, unit, data_type, confidence, status, evidence_status)
     values ($1, $2, $3, $4, 'technical', $5, $6, $7, 0.9, $8, $9)`,
    [session.organization.id, productId, key, label, value, unit, dataType, status, evidenceStatus],
  );
}

async function addClassification(
  session: Session,
  productId: string,
  classCode: string,
  className: string,
  status: string,
): Promise<void> {
  const db = await getDb();
  await db.query(
    `insert into classification_mappings
       (organization_id, product_id, scheme, class_code, class_name, confidence, status)
     values ($1, $2, 'ETIM', $3, $4, 0.8, $5)`,
    [session.organization.id, productId, classCode, className, status],
  );
}

async function requestExport(session: Session, projectId: string, payload: Record<string, unknown> = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/exports',
    headers: { authorization: `Bearer ${session.token}` },
    payload: { projectId, format: 'csv', ...payload },
  });
}

async function readExportArtifactBuffer(session: Session, jobId: string, kind: 'catalogue' | 'errors'): Promise<Buffer> {
  const db = await getDb();
  const column = kind === 'catalogue' ? 'storage_key' : 'error_report_key';
  const row = await db.one<Record<string, string | null>>(
    `select ${column} from export_jobs where id = $1 and organization_id = $2`,
    [jobId, session.organization.id],
  );
  const key = row?.[column];
  expect(key, `missing ${column} for export ${jobId}`).toBeTruthy();
  return getStorage().get(key!);
}

async function readExportArtifact(session: Session, jobId: string, kind: 'catalogue' | 'errors'): Promise<string> {
  return (await readExportArtifactBuffer(session, jobId, kind)).toString('utf8');
}

function parseCsvOutput(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const char = clean[i]!;
    if (quoted) {
      if (char === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\r' && clean[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i++;
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += char;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function rowsByColumn(csv: string, keyColumn: string): { header: string[]; rows: Map<string, string[]> } {
  const parsed = parseCsvOutput(csv);
  const header = parsed[0]!;
  const keyIndex = header.indexOf(keyColumn);
  expect(keyIndex, `missing ${keyColumn} column`).toBeGreaterThanOrEqual(0);
  const rows = new Map<string, string[]>();
  for (const row of parsed.slice(1)) rows.set(row[keyIndex]!, row);
  return { header, rows };
}

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  const db = await getDb();
  await db.close();
});

describe('tenant isolation', () => {
  it('never exposes another organization\'s projects or products', async () => {
    const alpha = await register('Alpha Elektro', 'owner@alpha.test');
    const beta = await register('Beta Components', 'owner@beta.test');
    const project = await createProject(alpha, 'Alpha catalogue');
    const db = await getDb();
    const product = await db.one<{ id: string }>(
      `insert into products (organization_id, project_id, sku, name, status)
       values ($1, $2, 'ALPHA-1', 'Alpha breaker', 'needs_review') returning id`,
      [alpha.organization.id, project.id],
    );

    const foreignProject = await app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}`,
      headers: { authorization: `Bearer ${beta.token}` },
    });
    expect(foreignProject.statusCode).toBe(404);

    const foreignProduct = await app.inject({
      method: 'GET',
      url: `/api/products/${product!.id}`,
      headers: { authorization: `Bearer ${beta.token}` },
    });
    expect(foreignProduct.statusCode).toBe(404);

    const foreignList = await app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}/products`,
      headers: { authorization: `Bearer ${beta.token}` },
    });
    expect(foreignList.statusCode).toBe(200);
    expect(foreignList.json().total).toBe(0);

    const ownList = await app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}/products`,
      headers: { authorization: `Bearer ${alpha.token}` },
    });
    expect(ownList.json().total).toBe(1);
  });
});

describe('no fabricated technical values', () => {
  it('keeps blank source cells empty instead of inventing values', () => {
    const csv = [
      'SKU;Product name;Description;Brand;Category;Rated voltage;Rated current',
      'MCB-100;Miniature circuit breaker;1-pole 10 A;B-Plus;MCB;230 V;',
      'MCB-101;Miniature circuit breaker;1-pole 16 A;B-Plus;MCB;;16 A',
    ].join('\n');

    const { products } = extractFromSheet(sheetFromCsv(csv));
    expect(products).toHaveLength(2);

    const first = products[0]!;
    expect(first.sku).toBe('MCB-100');
    expect(first.attributes.find((attribute) => attribute.key === 'voltage')?.value).toBe('230');
    expect(first.attributes.some((attribute) => attribute.key === 'current')).toBe(false);

    const second = products[1]!;
    expect(second.attributes.some((attribute) => attribute.key === 'voltage')).toBe(false);
    expect(second.attributes.find((attribute) => attribute.key === 'current')?.value).toBe('16');
  });

  it('preserves the raw source value alongside the normalised value', () => {
    const parsed = parseValue(ATTRIBUTE_BY_KEY['current']!, '0,5 A');
    expect(parsed.value).toBe('0.5');
    expect(parsed.unit).toBe('A');

    const converted = parseValue(ATTRIBUTE_BY_KEY['current']!, '0.5 kA');
    expect(converted.value).toBe('500');
    expect(converted.unit).toBe('A');
    expect(converted.warning).toContain('Converted');
  });

  it('does not accept a value that is only a bare unit as a technical value', () => {
    const parsed = parseValue(ATTRIBUTE_BY_KEY['voltage']!, 'V');
    expect(parsed.value).toBe('');
    expect(parsed.warning).toBeTruthy();

    const { products } = extractFromSheet(
      sheetFromCsv(
        ['SKU;Product name;Description;Brand;Category;Rated voltage', 'MCB-200;Breaker;1-pole;B-Plus;MCB;V'].join('\n'),
      ),
    );
    expect(products).toHaveLength(1);
    expect(products[0]!.attributes.some((attribute) => attribute.key === 'voltage')).toBe(false);
  });
});

describe('cross-document conflicts', () => {
  it('flags contradictory values from two source documents and keeps both references', async () => {
    const session = await register('Conflict Elektro', 'owner@conflict.test');
    const project = await createProject(session, 'Conflict catalogue');
    const firstFile = await createFile(session, project.id, 'price-list.csv');
    const secondFile = await createFile(session, project.id, 'datasheet.csv');

    const base = sheetFromCsv(
      [
        'SKU;Product name;Description;Brand;Category;Rated voltage',
        'MCB-500;Miniature circuit breaker;1-pole breaker;B-Plus;MCB;230 V',
      ].join('\n'),
    );
    const other = sheetFromCsv(
      [
        'SKU;Product name;Description;Brand;Category;Rated voltage',
        'MCB-500;Miniature circuit breaker;1-pole breaker;B-Plus;MCB;400 V',
      ].join('\n'),
    );

    const firstProduct = extractFromSheet(base).products[0]!;
    const secondProduct = extractFromSheet(other).products[0]!;

    const created = await persistExtraction({
      organizationId: session.organization.id,
      projectId: project.id,
      fileId: firstFile,
      userId: session.user.id,
      product: firstProduct,
    });
    expect(created.created).toBe(true);

    const updated = await persistExtraction({
      organizationId: session.organization.id,
      projectId: project.id,
      fileId: secondFile,
      userId: session.user.id,
      product: secondProduct,
    });
    expect(updated.conflicts).toBeGreaterThan(0);

    const db = await getDb();
    const issues = await db.query<{ rule_code: string; severity: string; status: string }>(
      "select rule_code, severity, status from validation_issues where product_id = $1 and rule_code = 'CONFLICT_SPEC'",
      [updated.productId],
    );
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0]!.severity).toBe('critical');
    expect(issues[0]!.status).toBe('open');

    const sources = await db.query(
      'select id from product_sources where product_id = $1 and field = $2',
      [updated.productId, 'voltage'],
    );
    expect(sources.length).toBe(2);
  });
});

describe('export gate', () => {
  it('blocks unapproved products, then exports once they are approved', async () => {
    const session = await register('Export Elektro', 'owner@export.test');
    const project = await createProject(session, 'Export catalogue');
    const db = await getDb();
    const product = await db.one<{ id: string }>(
      `insert into products (organization_id, project_id, sku, name, status, description, brand, category)
       values ($1, $2, 'EXP-1', 'Export breaker', 'needs_review', 'Test product', 'B-Plus', 'MCB') returning id`,
      [session.organization.id, project.id],
    );

    const blocked = await app.inject({
      method: 'POST',
      url: '/api/exports',
      headers: { authorization: `Bearer ${session.token}` },
      payload: { projectId: project.id, format: 'csv' },
    });
    expect(blocked.statusCode, blocked.body).toBe(422);
    expect(blocked.json().status).toBe('failed');
    expect(blocked.json().errorReportFileName).toBe('validation-errors.csv');

    const approve = await app.inject({
      method: 'PATCH',
      url: `/api/products/${product!.id}`,
      headers: { authorization: `Bearer ${session.token}` },
      payload: { status: 'approved' },
    });
    expect(approve.statusCode, approve.body).toBe(200);

    const exported = await app.inject({
      method: 'POST',
      url: '/api/exports',
      headers: { authorization: `Bearer ${session.token}` },
      payload: { projectId: project.id, format: 'csv' },
    });
    expect(exported.statusCode, exported.body).toBe(201);
    expect(exported.json().status).toBe('succeeded');
    expect(exported.json().productCount).toBe(1);

    const download = await app.inject({
      method: 'GET',
      url: `/api/exports/${exported.json().id}/download`,
      headers: { authorization: `Bearer ${session.token}` },
    });
    expect(download.statusCode).toBe(200);
    expect(download.json().url).toContain('/api/files/raw');
  });

  it('counts each excluded product once even when it has several findings', async () => {
    const session = await register('Export Count Elektro', 'owner@export-count.test');
    const project = await createProject(session, 'Export count catalogue');
    const db = await getDb();
    await db.one<{ id: string }>(
      `insert into products (organization_id, project_id, sku, name, status, description, brand, category)
       values ($1, $2, 'CLEAN-1', 'Clean breaker', 'approved', 'Exports fine', 'B-Plus', 'MCB') returning id`,
      [session.organization.id, project.id],
    );
    const blockedProduct = await db.one<{ id: string }>(
      `insert into products (organization_id, project_id, sku, name, status, description, brand, category)
       values ($1, $2, 'BLOCK-1', 'Blocked breaker', 'approved', 'Has findings', 'B-Plus', 'MCB') returning id`,
      [session.organization.id, project.id],
    );
    for (const [code, field] of [
      ['CONFLICT_FIELD', 'description'],
      ['CONFLICT_SPEC', 'voltage'],
    ]) {
      await db.query(
        `insert into validation_issues (organization_id, product_id, rule_code, severity, field, message)
         values ($1, $2, $3, 'critical', $4, $5)`,
        [session.organization.id, blockedProduct!.id, code, field, `Blocking finding on ${field}`],
      );
    }

    const exported = await app.inject({
      method: 'POST',
      url: '/api/exports',
      headers: { authorization: `Bearer ${session.token}` },
      payload: { projectId: project.id, format: 'csv' },
    });
    expect(exported.statusCode, exported.body).toBe(201);
    expect(exported.json().productCount).toBe(1);
    expect(exported.json().errors).toHaveLength(2);
    expect(exported.json().message).toContain('1 product(s) were excluded');
  });
});

describe('export attribute approval', () => {
  it('blocks unapproved attributes, then exports only explicitly approved values', async () => {
    const session = await register('Attribute Export Elektro', 'owner@attribute-export.test');
    const project = await createProject(session, 'Attribute export catalogue');
    const productId = await createProduct(session, project.id, 'ATTR-1', { name: 'Attribute breaker' });

    await addAttribute(session, productId, 'voltage', 'Rated voltage', '230', 'approved', 'V');
    await addAttribute(session, productId, 'current', 'Rated current', '16', 'extracted', 'A');
    await addAttribute(session, productId, 'power', 'Rated power', '3.5', 'suggested', 'kW');
    await addAttribute(session, productId, 'weight', 'Weight', '1.2', 'rejected', 'kg');

    // Unapproved technical values must block the export instead of being dropped silently.
    const blocked = await requestExport(session, project.id, { mapping: FULL_MAPPING });
    expect(blocked.statusCode, blocked.body).toBe(422);
    expect(blocked.json().errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ message: expect.stringContaining('2 technical attributes are not approved') }),
      ]),
    );

    const db = await getDb();
    await db.query(
      "update product_attributes set status = 'approved' where product_id = $1 and key in ('current', 'power')",
      [productId],
    );

    const response = await requestExport(session, project.id, { mapping: FULL_MAPPING });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json().productCount).toBe(1);

    const csv = await readExportArtifact(session, response.json().id, 'catalogue');
    expect(csv).toContain('Rated voltage: 230 V');
    expect(csv).toContain('Rated current: 16 A');
    expect(csv).toContain('Rated power: 3.5 kW');
    // A rejected value is never published, even after the others are approved.
    expect(csv).not.toContain('Weight:');
  });

  it('blocks a value extracted after approval until a reviewer approves it explicitly', async () => {
    const session = await register('Late Attribute Elektro', 'owner@late-attribute.test');
    const project = await createProject(session, 'Late attribute catalogue');
    const productId = await createProduct(session, project.id, 'LATE-1', { name: 'Already approved' });
    await addAttribute(session, productId, 'voltage', 'Rated voltage', '400', 'approved', 'V');

    // The product is already approved; this new extraction must stay unpublished.
    await addAttribute(session, productId, 'current', 'Rated current', '32', 'extracted', 'A');

    const blocked = await requestExport(session, project.id, { mapping: FULL_MAPPING });
    expect(blocked.statusCode, blocked.body).toBe(422);

    const db = await getDb();
    await db.query("update product_attributes set status = 'approved' where product_id = $1 and key = 'current'", [
      productId,
    ]);

    const response = await requestExport(session, project.id, { mapping: FULL_MAPPING });
    expect(response.statusCode, response.body).toBe(201);
    const csv = await readExportArtifact(session, response.json().id, 'catalogue');
    expect(csv).toContain('Rated voltage: 400 V');
    expect(csv).toContain('Rated current: 32 A');
  });

  it('applies the approved-attribute policy to JSON and XLSX exports too', async () => {
    const session = await register('Multi Format Elektro', 'owner@multi-format.test');
    const project = await createProject(session, 'Multi format catalogue');
    const productId = await createProduct(session, project.id, 'MULTI-1', { name: 'Multi format breaker' });
    await addAttribute(session, productId, 'voltage', 'Rated voltage', '230', 'approved', 'V');
    await addAttribute(session, productId, 'current', 'Rated current', '10', 'extracted', 'A');
    await addAttribute(session, productId, 'power', 'Rated power', '2.3', 'rejected', 'kW');

    const jsonResponse = await requestExport(session, project.id, { format: 'json', mapping: FULL_MAPPING });
    expect(jsonResponse.statusCode, jsonResponse.body).toBe(422);

    const db = await getDb();
    await db.query("update product_attributes set status = 'approved' where product_id = $1 and key = 'current'", [
      productId,
    ]);

    const approvedJson = await requestExport(session, project.id, { format: 'json', mapping: FULL_MAPPING });
    expect(approvedJson.statusCode, approvedJson.body).toBe(201);
    const json = JSON.parse(await readExportArtifact(session, approvedJson.json().id, 'catalogue')) as {
      _meta: { specifications: Record<string, { value: string; unit: string | null }> };
    }[];
    expect(json).toHaveLength(1);
    expect(json[0]!._meta.specifications).toEqual({
      voltage: { value: '230', unit: 'V' },
      current: { value: '10', unit: 'A' },
    });
    expect(JSON.stringify(json)).not.toContain('power');

    const xlsxResponse = await requestExport(session, project.id, { format: 'xlsx', mapping: FULL_MAPPING });
    expect(xlsxResponse.statusCode, xlsxResponse.body).toBe(201);
    const buffer = await readExportArtifactBuffer(session, xlsxResponse.json().id, 'catalogue');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
    const sheet = workbook.getWorksheet('Catalogue')!;
    const headerValues = sheet.getRow(1).values as unknown[];
    const specificationsColumn = headerValues.indexOf('Specifications');
    expect(specificationsColumn).toBeGreaterThan(0);
    const specifications = String(sheet.getRow(2).getCell(specificationsColumn).value ?? '');
    expect(specifications).toContain('Rated voltage: 230 V');
    expect(specifications).toContain('Rated current: 10 A');
    expect(specifications).not.toContain('Rated power');
  });
});

describe('export classification approval', () => {
  it('exports approved classifications only and tolerates missing classifications', async () => {
    const session = await register('Classification Export Elektro', 'owner@classification-export.test');
    const project = await createProject(session, 'Classification export catalogue');

    const approvedProduct = await createProduct(session, project.id, 'CLS-APPROVED');
    await addClassification(session, approvedProduct, 'ETIM-APP', 'Approved class', 'approved');
    const suggestedProduct = await createProduct(session, project.id, 'CLS-SUGGESTED');
    await addClassification(session, suggestedProduct, 'ETIM-SUGGESTED', 'Suggested class', 'suggested');
    const rejectedProduct = await createProduct(session, project.id, 'CLS-REJECTED');
    await addClassification(session, rejectedProduct, 'ETIM-REJECTED', 'Rejected class', 'rejected');
    await createProduct(session, project.id, 'CLS-MISSING');

    const response = await requestExport(session, project.id, { mapping: FULL_MAPPING });
    expect(response.statusCode, response.body).toBe(201);
    // The suggested classification blocks its product because the mapping requests
    // classification; a rejected classification is omitted rather than published.
    expect(response.json().productCount).toBe(3);
    expect(response.json().errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sku: 'CLS-SUGGESTED', message: expect.stringContaining('suggested') }),
      ]),
    );

    const csv = await readExportArtifact(session, response.json().id, 'catalogue');
    const { header, rows } = rowsByColumn(csv, 'SKU');
    const etimColumn = header.indexOf('ETIM class');
    expect(etimColumn).toBeGreaterThanOrEqual(0);

    expect(rows.get('CLS-APPROVED')![etimColumn]).toBe('ETIM-APP Approved class');
    expect(rows.has('CLS-SUGGESTED')).toBe(false);
    expect(rows.get('CLS-REJECTED')![etimColumn]).toBe('');
    expect(rows.get('CLS-MISSING')![etimColumn]).toBe('');
    expect(csv).not.toContain('ETIM-SUGGESTED');
    expect(csv).not.toContain('ETIM-REJECTED');

    const jsonResponse = await requestExport(session, project.id, { format: 'json', mapping: FULL_MAPPING });
    expect(jsonResponse.statusCode, jsonResponse.body).toBe(201);
    const json = JSON.parse(await readExportArtifact(session, jsonResponse.json().id, 'catalogue')) as {
      SKU: string;
      _meta: { etim: { code: string; name: string } | null };
    }[];
    const bySku = new Map(json.map((product) => [product.SKU, product]));
    expect(bySku.get('CLS-APPROVED')!._meta.etim).toEqual({ code: 'ETIM-APP', name: 'Approved class' });
    expect(bySku.has('CLS-SUGGESTED')).toBe(false);
    expect(bySku.get('CLS-REJECTED')!._meta.etim).toBeNull();
    expect(bySku.get('CLS-MISSING')!._meta.etim).toBeNull();
  });

  it('applies the approved-classification policy to XLSX exports', async () => {
    const session = await register('Classification XLSX Elektro', 'owner@classification-xlsx.test');
    const project = await createProject(session, 'Classification xlsx catalogue');

    const approvedProduct = await createProduct(session, project.id, 'XLSX-APPROVED');
    await addClassification(session, approvedProduct, 'ETIM-XLSX', 'Approved XLSX class', 'approved');
    const suggestedProduct = await createProduct(session, project.id, 'XLSX-SUGGESTED');
    await addClassification(session, suggestedProduct, 'ETIM-XLSX-SUGGESTED', 'Suggested XLSX class', 'suggested');
    const rejectedProduct = await createProduct(session, project.id, 'XLSX-REJECTED');
    await addClassification(session, rejectedProduct, 'ETIM-XLSX-REJECTED', 'Rejected XLSX class', 'rejected');

    const response = await requestExport(session, project.id, { format: 'xlsx', mapping: FULL_MAPPING });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json().productCount).toBe(2);

    const buffer = await readExportArtifactBuffer(session, response.json().id, 'catalogue');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
    const sheet = workbook.getWorksheet('Catalogue')!;
    const headerValues = sheet.getRow(1).values as unknown[];
    const skuColumn = headerValues.indexOf('SKU');
    const etimColumn = headerValues.indexOf('ETIM class');
    expect(skuColumn).toBeGreaterThan(0);
    expect(etimColumn).toBeGreaterThan(0);

    const exported = new Map<string, string>();
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const sku = String(row.getCell(skuColumn).value ?? '');
      exported.set(sku, String(row.getCell(etimColumn).value ?? ''));
    });

    expect(exported.get('XLSX-APPROVED')).toBe('ETIM-XLSX Approved XLSX class');
    expect(exported.has('XLSX-SUGGESTED')).toBe(false);
    expect(exported.get('XLSX-REJECTED')).toBe('');
  });
});

describe('export tenant scoping', () => {
  it('cannot expose another organization\'s product through product IDs', async () => {
    const alpha = await register('Cross Export Alpha', 'owner@cross-export-alpha.test');
    const alphaProject = await createProject(alpha, 'Alpha cross export catalogue');
    const alphaProduct = await createProduct(alpha, alphaProject.id, 'ALPHA-SECRET', { name: 'Alpha secret' });

    const beta = await register('Cross Export Beta', 'owner@cross-export-beta.test');
    const betaProject = await createProject(beta, 'Beta cross export catalogue');
    const betaProduct = await createProduct(beta, betaProject.id, 'BETA-1', { name: 'Beta product' });

    const response = await requestExport(beta, betaProject.id, { productIds: [alphaProduct, betaProduct] });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json().productCount).toBe(1);
    const csv = await readExportArtifact(beta, response.json().id, 'catalogue');
    expect(csv).toContain('BETA-1');
    expect(csv).not.toContain('ALPHA-SECRET');

    const foreignProject = await requestExport(beta, alphaProject.id);
    expect(foreignProject.statusCode).toBe(404);
  });

  it('does not export products from another project in the same organization', async () => {
    const session = await register('Cross Project Elektro', 'owner@cross-project.test');
    const projectA = await createProject(session, 'Cross project A');
    const projectB = await createProject(session, 'Cross project B');
    const productA = await createProduct(session, projectA.id, 'PROJECT-A-1', { name: 'Project A product' });
    const productB = await createProduct(session, projectB.id, 'PROJECT-B-1', { name: 'Project B product' });

    const response = await requestExport(session, projectB.id, { productIds: [productA, productB] });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json().productCount).toBe(1);
    const csv = await readExportArtifact(session, response.json().id, 'catalogue');
    expect(csv).toContain('PROJECT-B-1');
    expect(csv).not.toContain('PROJECT-A-1');
  });
});

describe('CSV formula injection protection', () => {
  it('neutralises dangerous prefixes while preserving quoting, multiline text and negative numbers', async () => {
    const session = await register('CSV Safety Elektro', 'owner@csv-safety.test');
    const project = await createProject(session, 'CSV safety catalogue');

    const dangerous = await createProduct(session, project.id, '=1+1', {
      name: '+SUM(1,1)',
      description: '@SUM(1,1)',
      brand: '-2+3',
      category: '\t=1+1',
    });
    await addClassification(session, dangerous, '=ETIM-1', 'Class', 'approved');
    await addAttribute(session, dangerous, 'formula', '=Formula', '1+1', 'approved');
    await addAttribute(session, dangerous, 'voltage', 'Rated voltage', '-12.5', 'approved', 'V');

    const textProduct = await createProduct(session, project.id, 'TEXT-1', {
      name: 'He said "hi", then left',
      description: 'First line\nSecond line, with comma',
      brand: '   +SUM(1,1)',
      category: 'A, B',
    });
    await addAttribute(session, textProduct, 'cr', '\r=CR', '1', 'approved');

    const numericProduct = await createProduct(session, project.id, 'NUM-1', { name: 'Numeric product' });
    await addAttribute(session, numericProduct, 'temperature', 'Operating temperature', '-40', 'approved', '°C');

    const response = await requestExport(session, project.id, { mapping: FULL_MAPPING });
    expect(response.statusCode, response.body).toBe(201);
    const csv = await readExportArtifact(session, response.json().id, 'catalogue');
    const { header, rows } = rowsByColumn(csv, 'SKU');
    const column = (name: string) => {
      const index = header.indexOf(name);
      expect(index).toBeGreaterThanOrEqual(0);
      return index;
    };

    const dangerousRow = rows.get("'=1+1");
    expect(dangerousRow, csv).toBeTruthy();
    expect(dangerousRow![column('Product name')]).toBe("'+SUM(1,1)");
    expect(dangerousRow![column('Description')]).toBe("'@SUM(1,1)");
    expect(dangerousRow![column('Brand')]).toBe("'-2+3");
    expect(dangerousRow![column('Category')]).toBe("'\t=1+1");
    expect(dangerousRow![column('ETIM class')]).toBe("'=ETIM-1 Class");
    expect(dangerousRow![column('Specifications')]).toContain("'=Formula: 1+1");
    expect(dangerousRow![column('Specifications')]).toContain('Rated voltage: -12.5 V');

    const textRow = rows.get('TEXT-1');
    expect(textRow, csv).toBeTruthy();
    expect(textRow![column('Product name')]).toBe('He said "hi", then left');
    expect(textRow![column('Description')]).toBe('First line\nSecond line, with comma');
    expect(textRow![column('Brand')]).toBe("'   +SUM(1,1)");
    expect(textRow![column('Category')]).toBe('A, B');
    expect(textRow![column('Specifications')]).toBe("'\r=CR: 1");

    expect(rows.get('NUM-1')![column('Specifications')]).toBe('Operating temperature: -40 °C');

    // The stored CSV itself must use standard quoting for quotes, commas and newlines.
    expect(csv).toContain('"He said ""hi"", then left"');
    expect(csv).toContain('"First line\nSecond line, with comma"');
    expect(csv).toContain('"A, B"');
  });

  it('keeps signed values only for validated unit-less numeric attributes', async () => {
    const session = await register('Numeric Scope Elektro', 'owner@numeric-scope.test');
    const project = await createProject(session, 'Numeric scope catalogue');
    const productId = await createProduct(session, project.id, 'NUMERIC-1', {
      name: 'Numeric product',
      description: '-40 °C',
    });
    await addAttribute(session, productId, 'poles', 'Number of poles', '-40', 'approved', null, 'number');
    await addAttribute(session, productId, 'frequency', 'Frequency', '-1e3', 'approved', null, 'number');
    await addAttribute(session, productId, 'operating_temperature', 'Operating temperature', '-40', 'approved', '°C', 'number');
    await addAttribute(session, productId, 'material', 'Material', '-1e3', 'approved', null, 'string');
    await addAttribute(session, productId, 'height', 'Height', '-12.5', 'approved', null, 'number');
    await addAttribute(session, productId, 'width', 'Width', '+3.5', 'approved', null, 'number');

    await createProduct(session, project.id, '-1e3', { name: 'Text SKU product' });

    const mapping = [
      { column: 'SKU', source: 'field', attributeKey: 'sku' },
      { column: 'Product name', source: 'field', attributeKey: 'name' },
      { column: 'Description', source: 'field', attributeKey: 'description' },
      { column: 'Poles', source: 'attribute', attributeKey: 'poles' },
      { column: 'Frequency', source: 'attribute', attributeKey: 'frequency' },
      { column: 'Temperature', source: 'attribute', attributeKey: 'operating_temperature' },
      { column: 'Material', source: 'attribute', attributeKey: 'material' },
      { column: 'Height', source: 'attribute', attributeKey: 'height' },
      { column: 'Width', source: 'attribute', attributeKey: 'width' },
    ];

    const response = await requestExport(session, project.id, { mapping });
    expect(response.statusCode, response.body).toBe(201);
    const csv = await readExportArtifact(session, response.json().id, 'catalogue');
    const { header, rows } = rowsByColumn(csv, 'SKU');
    const column = (name: string) => {
      const index = header.indexOf(name);
      expect(index).toBeGreaterThanOrEqual(0);
      return index;
    };

    const numericRow = rows.get('NUMERIC-1');
    expect(numericRow, csv).toBeTruthy();
    // Unit-bearing text is sanitised even when it contains a valid number.
    expect(numericRow![column('Description')]).toBe("'-40 °C");
    // Unit-less numeric attributes keep their sign.
    expect(numericRow![column('Poles')]).toBe('-40');
    expect(numericRow![column('Frequency')]).toBe('-1e3');
    expect(numericRow![column('Height')]).toBe('-12.5');
    expect(numericRow![column('Width')]).toBe('+3.5');
    // A unit-bearing numeric attribute is still sanitised.
    expect(numericRow![column('Temperature')]).toBe("'-40 °C");
    // A string attribute never receives the numeric exemption.
    expect(numericRow![column('Material')]).toBe("'-1e3");

    const textSkuRow = rows.get("'-1e3");
    expect(textSkuRow, csv).toBeTruthy();
    expect(textSkuRow![column('Product name')]).toBe('Text SKU product');

    expect(csv).toContain("'-40 °C");
    expect(csv).toContain("'-1e3");
  });

  it('neutralises malformed signed formulas even in numeric attribute columns', async () => {
    const session = await register('Malformed Formula Elektro', 'owner@malformed-formula.test');
    const project = await createProject(session, 'Malformed formula catalogue');
    const productId = await createProduct(session, project.id, 'MALFORMED-1', {
      name: '-1+CMD(1)',
      description: '+1-2',
      brand: '-12.5=1+1',
    });
    await addAttribute(session, productId, 'poles', 'Number of poles', '-1+CMD(1)', 'approved', null, 'number');
    await addAttribute(session, productId, 'frequency', 'Frequency', '+1-2', 'approved', null, 'number');
    await addAttribute(session, productId, 'height', 'Height', '-12.5=...', 'approved', null, 'number');
    await addAttribute(session, productId, 'width', 'Width', '-1e3+...', 'approved', null, 'number');

    const mapping = [
      { column: 'SKU', source: 'field', attributeKey: 'sku' },
      { column: 'Product name', source: 'field', attributeKey: 'name' },
      { column: 'Description', source: 'field', attributeKey: 'description' },
      { column: 'Brand', source: 'field', attributeKey: 'brand' },
      { column: 'Poles', source: 'attribute', attributeKey: 'poles' },
      { column: 'Frequency', source: 'attribute', attributeKey: 'frequency' },
      { column: 'Height', source: 'attribute', attributeKey: 'height' },
      { column: 'Width', source: 'attribute', attributeKey: 'width' },
    ];

    const response = await requestExport(session, project.id, { mapping });
    expect(response.statusCode, response.body).toBe(201);
    const csv = await readExportArtifact(session, response.json().id, 'catalogue');
    const { header, rows } = rowsByColumn(csv, 'SKU');
    const column = (name: string) => {
      const index = header.indexOf(name);
      expect(index).toBeGreaterThanOrEqual(0);
      return index;
    };

    const row = rows.get('MALFORMED-1');
    expect(row, csv).toBeTruthy();
    expect(row![column('Product name')]).toBe("'-1+CMD(1)");
    expect(row![column('Description')]).toBe("'+1-2");
    expect(row![column('Brand')]).toBe("'-12.5=1+1");
    expect(row![column('Poles')]).toBe("'-1+CMD(1)");
    expect(row![column('Frequency')]).toBe("'+1-2");
    expect(row![column('Height')]).toBe("'-12.5=...");
    expect(row![column('Width')]).toBe("'-1e3+...");
  });

  it('detects dangerous prefixes behind Unicode controls and whitespace without removing them', async () => {
    const session = await register('Unicode Prefix Elektro', 'owner@unicode-prefix.test');
    const project = await createProject(session, 'Unicode prefix catalogue');
    await createProduct(session, project.id, 'UNICODE-1');

    const values: Record<string, string> = {
      LF: '\n=1+1',
      Controls: '\u0000 \t\r=1+1',
      DEL: '\u007f=1+1',
      NEL: '\u0085=1+1',
      ZWSP: '\u200b=1+1',
      NBSP: '\u00a0=1+1',
    };
    const mapping = Object.entries(values).map(([column, value]) => ({
      column,
      source: 'constant',
      attributeKey: value,
    }));

    const response = await requestExport(session, project.id, { mapping });
    expect(response.statusCode, response.body).toBe(201);
    const csv = await readExportArtifact(session, response.json().id, 'catalogue');
    const parsed = parseCsvOutput(csv);
    expect(parsed[0]).toEqual(Object.keys(values));

    const row = parsed[1]!;
    for (const [index, value] of Object.values(values).entries()) {
      expect(row[index]).toBe(`'${value}`);
    }
  });

  it('quotes tab-containing fields and headers', async () => {
    const session = await register('Tab Quoting Elektro', 'owner@tab-quoting.test');
    const project = await createProject(session, 'Tab quoting catalogue');
    const productId = await createProduct(session, project.id, 'TAB-1', { name: 'Tab\there' });
    await addAttribute(session, productId, 'material', 'Material\tgrade', 'PA\t6', 'approved');

    const mapping = [
      { column: 'SKU', source: 'field', attributeKey: 'sku' },
      { column: 'Head\tTab', source: 'field', attributeKey: 'name' },
      { column: 'Material\tcol', source: 'attribute', attributeKey: 'material' },
    ];

    const response = await requestExport(session, project.id, { mapping });
    expect(response.statusCode, response.body).toBe(201);
    const csv = await readExportArtifact(session, response.json().id, 'catalogue');
    expect(csv).toContain('"Head\tTab"');
    expect(csv).toContain('"Tab\there"');
    expect(csv).toContain('"PA\t6"');

    const parsed = parseCsvOutput(csv);
    expect(parsed[0]).toEqual(['SKU', 'Head\tTab', 'Material\tcol']);
    expect(parsed[1]).toEqual(['TAB-1', 'Tab\there', 'PA\t6']);
  });

  it('sanitises user-controlled column headers', async () => {
    const session = await register('CSV Header Elektro', 'owner@csv-header.test');
    const project = await createProject(session, 'CSV header catalogue');
    await createProduct(session, project.id, 'HEADER-1');

    const response = await requestExport(session, project.id, {
      mapping: [{ column: '=Header', source: 'constant', attributeKey: 'value' }],
    });
    expect(response.statusCode, response.body).toBe(201);
    const csv = await readExportArtifact(session, response.json().id, 'catalogue');
    const parsed = parseCsvOutput(csv);
    expect(parsed[0]).toEqual(["'=Header"]);
    expect(parsed[1]).toEqual(['value']);
  });

  it('sanitises the validation error report', async () => {
    const session = await register('CSV Error Elektro', 'owner@csv-error.test');
    const project = await createProject(session, 'CSV error catalogue');
    const productId = await createProduct(session, project.id, '=sku', { name: 'Blocked product' });
    const db = await getDb();
    await db.query(
      `insert into validation_issues (organization_id, product_id, rule_code, severity, field, message)
       values ($1, $2, 'CONFLICT_SPEC', 'critical', '@field', '=HYPERLINK("http://evil","click")')`,
      [session.organization.id, productId],
    );
    await db.query(
      `insert into validation_issues (organization_id, product_id, rule_code, severity, field, message)
       values ($1, $2, 'CONFLICT_FIELD', 'critical', '+field', 'Details, with "quotes"
and a newline')`,
      [session.organization.id, productId],
    );

    const response = await requestExport(session, project.id);
    expect(response.statusCode, response.body).toBe(422);
    const csv = await readExportArtifact(session, response.json().id, 'errors');
    const parsed = parseCsvOutput(csv);
    expect(parsed[0]).toEqual(['Product ID', 'SKU', 'Field', 'Severity', 'Message']);

    const hyperlinkRow = parsed.slice(1).find((row) => row[4]!.startsWith("'=HYPERLINK"));
    expect(hyperlinkRow, csv).toBeTruthy();
    expect(hyperlinkRow![1]).toBe("'=sku");
    expect(hyperlinkRow![2]).toBe("'@field");
    expect(hyperlinkRow![4]).toBe("'=HYPERLINK(\"http://evil\",\"click\")");

    const multilineRow = parsed.slice(1).find((row) => row[2] === "'+field");
    expect(multilineRow, csv).toBeTruthy();
    expect(multilineRow![4]).toBe('Details, with "quotes"\nand a newline');
  });
});
