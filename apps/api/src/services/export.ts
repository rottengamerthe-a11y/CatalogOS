import ExcelJS from 'exceljs';
import { randomUUID } from 'node:crypto';
import { ATTRIBUTE_BY_KEY, type ExportFieldMapping, type ExportFormat } from '@catalogos/shared';
import { getDb } from '../db/index.js';
import { getStorage } from '../storage/index.js';
import { recordAudit } from '../lib/audit.js';

export interface ExportRequest {
  organizationId: string;
  userId: string | null;
  projectId: string;
  format: ExportFormat;
  templateId?: string | null;
  productIds?: string[];
  filters?: { status?: string; category?: string; search?: string };
  mapping?: ExportFieldMapping[];
}

interface ProductRow {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  status: string;
  completeness: number | string;
  attributes: { key: string; label: string; value: string; unit: string | null }[];
  class_code: string | null;
  class_name: string | null;
  critical_issues: { field: string | null; message: string; severity: string }[];
  open_issues: number | string;
}

const DEFAULT_MAPPING: ExportFieldMapping[] = [
  { column: 'SKU', source: 'field', attributeKey: 'sku' },
  { column: 'Product name', source: 'field', attributeKey: 'name' },
  { column: 'Description', source: 'field', attributeKey: 'description' },
  { column: 'Brand', source: 'field', attributeKey: 'brand' },
  { column: 'Category', source: 'field', attributeKey: 'category' },
  { column: 'ETIM class', source: 'classification', attributeKey: 'etim_class' },
  { column: 'Specifications', source: 'attributes' },
  { column: 'Status', source: 'field', attributeKey: 'status' },
];

function escapeCsv(value: unknown): string {
  const text = value == null ? '' : String(value);
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function toCsv(rows: Record<string, string>[], columns: string[]): string {
  const header = columns.map(escapeCsv).join(',');
  const body = rows.map((row) => columns.map((c) => escapeCsv(row[c])).join(',')).join('\r\n');
  return `\uFEFF${header}\r\n${body}`;
}

export function resolveRow(product: ProductRow, mapping: ExportFieldMapping[]): Record<string, string> {
  const output: Record<string, string> = {};
  const attributes = new Map(product.attributes.map((a) => [a.key, a]));
  for (const field of mapping) {
    let value = '';
    if (field.source === 'field') {
      const key = field.attributeKey ?? field.source;
      const direct = (product as unknown as Record<string, unknown>)[key];
      value = direct == null ? '' : String(direct);
    } else if (field.source === 'attribute') {
      const attr = attributes.get(field.attributeKey ?? '');
      value = attr ? `${attr.value}${attr.unit ? ` ${attr.unit}` : ''}` : '';
    } else if (field.source === 'attributes') {
      value = product.attributes
        .map((a) => `${a.label}: ${a.value}${a.unit ? ` ${a.unit}` : ''}`)
        .join('; ');
    } else if (field.source === 'classification') {
      value = product.class_code ? `${product.class_code} ${product.class_name ?? ''}`.trim() : '';
    } else if (field.source === 'constant') {
      value = field.attributeKey ?? '';
    }
    output[field.column] = value;
  }
  return output;
}

export async function runExport(
  request: ExportRequest,
): Promise<{ jobId: string; status: string; errors: number; excludedProducts: number }> {
  const db = await getDb();
  const mapping = request.mapping ?? (await resolveTemplateMapping(request));
  const columns = mapping.map((m) => m.column);
  if (columns.length === 0) throw new Error('The export requires at least one mapped column');

  const job = await db.one<{ id: string }>(
    `insert into export_jobs (organization_id, project_id, template_id, format, status, created_by)
     values ($1, $2, $3, $4, 'running', $5) returning id`,
    [request.organizationId, request.projectId, request.templateId ?? null, request.format, request.userId],
  );
  const jobId = job!.id;

  const products = await loadProducts(request);
  const errors: { entityId: string; sku: string; field: string | null; message: string; severity: string }[] = [];
  const exportable: ProductRow[] = [];
  const blockedProducts = new Set<string>();

  for (const product of products) {
    let blocked = false;
    if (product.status !== 'approved') {
      blocked = true;
      errors.push({
        entityId: product.id,
        sku: product.sku || '(no SKU)',
        field: 'status',
        message: `Product is ${product.status.replace('_', ' ')}. Approve it before exporting.`,
        severity: 'critical',
      });
    }
    for (const issue of product.critical_issues) {
      blocked = true;
      errors.push({
        entityId: product.id,
        sku: product.sku || '(no SKU)',
        field: issue.field,
        message: issue.message,
        severity: issue.severity,
      });
    }
    if (!blocked) exportable.push(product);
    else blockedProducts.add(product.id);
  }

  const rows = exportable.map((p) => resolveRow(p, mapping));
  const errorReportJob = errors.length > 0 ? await writeErrorReport(request, jobId, errors) : null;

  if (exportable.length === 0) {
    await db.query(
      `update export_jobs set status = 'failed', product_count = 0,
              error_message = $1, errors = $2::jsonb, error_report_key = $3, finished_at = now()
        where id = $4`,
      [
        `Export blocked: none of the ${products.length} selected products passed validation. Resolve the reported issues and try again.`,
        JSON.stringify(errors.slice(0, 1000)),
        errorReportJob,
        jobId,
      ],
    );
    await recordAudit(null, {
      organizationId: request.organizationId,
      actorId: request.userId,
      action: 'export.failed',
      entityType: 'export_job',
      entityId: jobId,
      metadata: { format: request.format, errors: errors.length },
    });
    return { jobId, status: 'failed', errors: errors.length, excludedProducts: blockedProducts.size };
  }

  let buffer: Buffer;
  let extension: string;
  let mimeType: string;
  if (request.format === 'csv') {
    buffer = Buffer.from(toCsv(rows, columns), 'utf8');
    extension = 'csv';
    mimeType = 'text/csv';
  } else if (request.format === 'json') {
    const json = exportable.map((product, index) => ({
      ...rows[index],
      _meta: {
        productId: product.id,
        category: product.category,
        specifications: Object.fromEntries(
          product.attributes.map((a) => [a.key, { value: a.value, unit: a.unit }]),
        ),
        etim: product.class_code ? { code: product.class_code, name: product.class_name } : null,
      },
    }));
    buffer = Buffer.from(JSON.stringify(json, null, 2), 'utf8');
    extension = 'json';
    mimeType = 'application/json';
  } else {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'CatalogOS';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('Catalogue');
    sheet.addRow(columns);
    sheet.getRow(1).font = { bold: true };
    for (const row of rows) sheet.addRow(columns.map((c) => row[c] ?? ''));
    sheet.columns.forEach((col) => {
      col.width = Math.min(60, Math.max(12, ...(col.values ?? []).map((v) => String(v ?? '').length + 2)));
    });
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    extension = 'xlsx';
    mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }

  const storageKey = `exports/${request.organizationId}/${jobId}/catalogue-${Date.now()}.${extension}`;
  await getStorage().put(storageKey, buffer, mimeType);

  await db.query(
    `update export_jobs
        set status = 'succeeded', product_count = $1, errors = $2::jsonb,
            storage_key = $3, file_name = $4, error_report_key = $5, finished_at = now()
      where id = $6`,
    [
      exportable.length,
      JSON.stringify(errors.slice(0, 1000)),
      storageKey,
      `catalogue-export-${new Date().toISOString().slice(0, 10)}.${extension}`,
      errorReportJob,
      jobId,
    ],
  );

  await recordAudit(null, {
    organizationId: request.organizationId,
    actorId: request.userId,
    action: 'export.succeeded',
    entityType: 'export_job',
    entityId: jobId,
    metadata: { format: request.format, products: exportable.length, excluded: blockedProducts.size },
  });

  return { jobId, status: 'succeeded', errors: errors.length, excludedProducts: blockedProducts.size };
}

async function resolveTemplateMapping(request: ExportRequest): Promise<ExportFieldMapping[]> {
  const db = await getDb();
  if (request.templateId) {
    const template = await db.one<{ mapping: ExportFieldMapping[] }>(
      'select mapping from export_templates where id = $1 and organization_id = $2',
      [request.templateId, request.organizationId],
    );
    if (template?.mapping) return template.mapping;
  }
  const defaultTemplate = await db.one<{ mapping: ExportFieldMapping[] }>(
    'select mapping from export_templates where organization_id = $1 and is_default = true limit 1',
    [request.organizationId],
  );
  return defaultTemplate?.mapping?.length ? defaultTemplate.mapping : DEFAULT_MAPPING;
}

async function loadProducts(request: ExportRequest): Promise<ProductRow[]> {
  const db = await getDb();
  const where = ['p.organization_id = $1', 'p.project_id = $2'];
  const params: unknown[] = [request.organizationId, request.projectId];
  if (request.productIds?.length) {
    params.push(request.productIds);
    where.push(`p.id = any($${params.length}::uuid[])`);
  }
  if (request.filters?.category) {
    params.push(request.filters.category);
    where.push(`p.category = $${params.length}`);
  }
  if (request.filters?.search) {
    params.push(`%${request.filters.search}%`);
    where.push(`(p.sku ilike $${params.length} or p.name ilike $${params.length})`);
  }

  const rows = await db.query<ProductRow>(
    `select p.id, p.sku, p.name, p.description, p.brand, p.category, p.status, p.completeness,
            c.class_code, c.class_name,
            coalesce((select jsonb_agg(jsonb_build_object('field', i.field, 'message', i.message, 'severity', i.severity))
                       from validation_issues i
                      where i.product_id = p.id and i.status = 'open' and i.severity = 'critical'), '[]'::jsonb) as critical_issues,
            (select count(*)::int from validation_issues i where i.product_id = p.id and i.status = 'open') as open_issues
       from products p
       left join classification_mappings c on c.product_id = p.id
      where ${where.join(' and ')}
      order by p.sku`,
    params,
  );

  for (const row of rows) {
    const attributes = await db.query<{ key: string; label: string; value: string; unit: string | null }>(
      `select key, label, value, unit from product_attributes
        where product_id = $1 and status <> 'rejected' and value <> '' order by group_name, label`,
      [row.id],
    );
    row.attributes = attributes;
    row.critical_issues = Array.isArray(row.critical_issues) ? row.critical_issues : [];
  }
  return rows;
}

async function writeErrorReport(
  request: ExportRequest,
  jobId: string,
  errors: { entityId: string; sku: string; field: string | null; message: string; severity: string }[],
): Promise<string> {
  const csv = toCsv(
    errors.map((e) => ({
      'Product ID': e.entityId,
      SKU: e.sku,
      Field: e.field ?? '',
      Severity: e.severity,
      Message: e.message,
    })),
    ['Product ID', 'SKU', 'Field', 'Severity', 'Message'],
  );
  const key = `exports/${request.organizationId}/${jobId}/validation-errors.csv`;
  await getStorage().put(key, Buffer.from(csv, 'utf8'), 'text/csv');
  return key;
}

export function newExportFileName(format: ExportFormat): string {
  return `catalogue-export-${randomUUID().slice(0, 8)}.${format}`;
}

export { ATTRIBUTE_BY_KEY };
