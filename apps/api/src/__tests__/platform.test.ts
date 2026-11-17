import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ATTRIBUTE_BY_KEY } from '@catalogos/shared';
import { buildApp } from '../app.js';
import { getDb } from '../db/index.js';
import { parseValue } from '../services/extract/value.js';
import { extractFromSheet, parseCsv } from '../services/extract/spreadsheet.js';
import { persistExtraction } from '../services/ingestion.js';

let app: FastifyInstance;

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
