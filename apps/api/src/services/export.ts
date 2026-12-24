import ExcelJS from 'exceljs';
import { randomUUID } from 'node:crypto';
import { ATTRIBUTE_BY_KEY, type ExportFieldMapping, type ExportFormat } from '@catalogos/shared';
import { getDb } from '../db/index.js';
import { getStorage } from '../storage/index.js';
import { recordAudit } from '../lib/audit.js';
import { badRequest } from '../lib/errors.js';
import { evaluateProductReadiness } from './pim.js';

export interface ExportRequest {
  organizationId: string;
  userId: string | null;
  projectId: string;
  format: ExportFormat;
  templateId?: string | null;
  productIds?: string[];
  filters?: { status?: string; category?: string; categoryId?: string; search?: string };
  mapping?: ExportFieldMapping[];
}

export interface ExportAttributeRow {
  id: string;
  key: string;
  label: string;
  value: string;
  unit: string | null;
  data_type: string;
  conditions: Record<string, string | null | undefined> | null;
  condition_signature: string;
  raw_value: string | null;
  status: string;
  evidence_status: string;
  value_source: string;
  manual_value: string | null;
  source_id: string | null;
}

export interface ExportSourceRow {
  id: string;
  file_id: string;
  file_name: string | null;
  field: string;
  field_label: string | null;
  condition_signature: string;
  raw_value: string;
  normalized_value: string | null;
  unit: string | null;
  evidence_status: string;
  confidence: number | null;
  extraction_method: string;
  provider: string | null;
  locator: Record<string, unknown> | null;
  source_context: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
}

export interface ExportProductRow {
  id: string;
  sku: string;
  name: string;
  product_family?: string | null;
  name_resolution_status?: string | null;
  description: string | null;
  brand: string | null;
  category: string | null;
  status: string;
  completeness: number | string;
  attributes: ExportAttributeRow[];
  sources: ExportSourceRow[];
  class_code: string | null;
  class_name: string | null;
  classification_status: string | null;
  critical_issues: { field: string | null; message: string; severity: string }[];
  open_issues: number | string;
  conflict_claims: number | string;
  unapproved_attributes: number | string;
  unverified_attributes: number | string;
}

const CORE_EXPORT_FIELDS = new Set([
  'sku',
  'name',
  'product_family',
  'name_resolution_status',
  'description',
  'brand',
  'category',
  'status',
  'completeness',
  'confidence',
]);

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (match) => `\\${match}`);
}

/**
 * Server-side validation of a stored or supplied column mapping. The client schema
 * caps shape and length; this check rejects unknown field/attribute keys and duplicate
 * columns so a template cannot reference data the export will never contain.
 */
export async function validateExportMapping(
  organizationId: string,
  mapping: ExportFieldMapping[],
): Promise<void> {
  const db = await getDb();
  const categoryKeys = await db.query<{ key: string }>(
    'select distinct key from category_attributes where organization_id = $1',
    [organizationId],
  );
  const allowedAttributes = new Set([
    ...Object.keys(ATTRIBUTE_BY_KEY),
    ...categoryKeys.map((row) => row.key),
  ]);
  const columns = new Set<string>();
  for (const entry of mapping) {
    const column = entry.column.trim();
    if (!column) throw badRequest('Every export column needs a heading');
    const normalisedColumn = column.toLowerCase();
    if (columns.has(normalisedColumn)) {
      throw badRequest(`Export column "${column}" is used more than once`);
    }
    columns.add(normalisedColumn);
    if (entry.source === 'field') {
      const key = entry.attributeKey ?? '';
      if (!CORE_EXPORT_FIELDS.has(key) && !allowedAttributes.has(key)) {
        throw badRequest(`Unknown export field "${key}"`);
      }
    } else if (entry.source === 'attribute') {
      const key = entry.attributeKey ?? '';
      if (!allowedAttributes.has(key)) throw badRequest(`Unknown export attribute "${key}"`);
    } else if (entry.source === 'constant' && !entry.attributeKey) {
      throw badRequest('A constant export column needs a value');
    }
  }
}


const DEFAULT_MAPPING: ExportFieldMapping[] = [
  { column: 'SKU', source: 'field', attributeKey: 'sku' },
  { column: 'Product name', source: 'field', attributeKey: 'name' },
  { column: 'Product family', source: 'field', attributeKey: 'product_family' },
  { column: 'Name resolution status', source: 'field', attributeKey: 'name_resolution_status' },
  { column: 'Description', source: 'field', attributeKey: 'description' },
  { column: 'Brand', source: 'field', attributeKey: 'brand' },
  { column: 'Category', source: 'field', attributeKey: 'category' },
  { column: 'ETIM class', source: 'classification', attributeKey: 'etim_class' },
  { column: 'Specifications', source: 'attributes' },
  { column: 'Status', source: 'field', attributeKey: 'status' },
];

// A value that is exactly a plain decimal number. This is only used for cells the
// export can prove are validated numeric attribute values; it is never inferred
// from arbitrary text such as SKUs, names or unit-bearing values.
const PLAIN_NUMBER = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

// Leading characters a spreadsheet may ignore before interpreting a formula:
// Unicode whitespace, C0/C1 controls (including DEL and NEL) and format
// characters such as U+200B. They are skipped for detection only and are kept
// verbatim in the exported value.
const LEADING_IGNORABLE = /^[\s\p{Cc}\p{Cf}]+/u;

function isPlainNumber(text: string): boolean {
  return PLAIN_NUMBER.test(text) && Number.isFinite(Number(text));
}

function isFormulaLike(text: string, numericSafe: boolean): boolean {
  if (!text) return false;
  // A leading tab, CR or LF can be stripped by spreadsheet importers.
  if (/^[\t\r\n]/.test(text)) return true;
  const first = text.replace(LEADING_IGNORABLE, '').charAt(0);
  if (first === '=' || first === '@') return true;
  if (first === '+' || first === '-') {
    // Only a cell that is provably a validated numeric attribute value keeps its
    // sign. Everything else (SKUs, text, unit-bearing values, malformed numbers)
    // is treated as a potential formula.
    return !(numericSafe && isPlainNumber(text));
  }
  return false;
}

function escapeCsv(value: unknown, numericSafe = false): string {
  const raw = value == null ? '' : String(value);
  const text = isFormulaLike(raw, numericSafe) ? `'${raw}` : raw;
  if (/[",\n\r\t]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

interface ResolvedRow {
  values: Record<string, string>;
  /** Columns whose value is a validated, unit-less numeric attribute. */
  numericColumns: Set<string>;
}

function toCsv(rows: ResolvedRow[], columns: string[]): string {
  const header = columns.map((c) => escapeCsv(c)).join(',');
  const body = rows
    .map((row) => columns.map((c) => escapeCsv(row.values[c], row.numericColumns.has(c))).join(','))
    .join('\r\n');
  return `\uFEFF${header}\r\n${body}`;
}

function formatConditionQualifier(
  conditions: Record<string, string | null | undefined> | null | undefined,
  conditionSignature?: string | null,
): string {
  if (conditions && typeof conditions === 'object') {
    const entries = Object.entries(conditions)
      .filter(([, v]) => typeof v === 'string' && v.trim() !== '')
      .map(([, v]) => v!.trim());
    if (entries.length > 0) return entries.join(', ');
  }
  const sig = (conditionSignature ?? '').trim();
  if (!sig) return '';
  return sig
    .split('|')
    .map((part) => {
      const idx = part.indexOf('=');
      return idx >= 0 ? part.slice(idx + 1).trim() : part.trim();
    })
    .filter(Boolean)
    .join(', ');
}

function formatAttributeScalar(attribute: ExportAttributeRow): string {
  return `${attribute.value}${attribute.unit ? ` ${attribute.unit}` : ''}`;
}

function isNumericAttributeValue(attribute: ExportAttributeRow): boolean {
  return attribute.data_type === 'number' && !attribute.unit && isPlainNumber(attribute.value);
}

export function resolveRow(product: ExportProductRow, mapping: ExportFieldMapping[]): ResolvedRow {
  const values: Record<string, string> = {};
  const numericColumns = new Set<string>();
  const attributesByKey = new Map<string, ExportAttributeRow[]>();
  for (const attr of product.attributes) {
    const list = attributesByKey.get(attr.key) ?? [];
    list.push(attr);
    attributesByKey.set(attr.key, list);
  }
  for (const field of mapping) {
    let value = '';
    if (field.source === 'field') {
      const key = field.attributeKey ?? field.source;
      const direct = (product as unknown as Record<string, unknown>)[key];
      value = direct == null ? '' : String(direct);
    } else if (field.source === 'attribute') {
      const matches = attributesByKey.get(field.attributeKey ?? '') ?? [];
      if (field.conditionSignature !== undefined) {
        const target = matches.find((a) => (a.condition_signature ?? '') === field.conditionSignature);
        if (target) {
          value = formatAttributeScalar(target);
          if (isNumericAttributeValue(target)) numericColumns.add(field.column);
        }
      } else if (matches.length === 1) {
        const only = matches[0]!;
        const qual = formatConditionQualifier(only.conditions, only.condition_signature);
        if (!qual) {
          value = formatAttributeScalar(only);
          if (isNumericAttributeValue(only)) numericColumns.add(field.column);
        } else {
          value = `${formatAttributeScalar(only)} [@ ${qual}]`;
        }
      } else if (matches.length > 1) {
        value = matches
          .map((a) => {
            const qual = formatConditionQualifier(a.conditions, a.condition_signature);
            return qual ? `${formatAttributeScalar(a)} [@ ${qual}]` : formatAttributeScalar(a);
          })
          .join('; ');
      }
    } else if (field.source === 'attributes') {
      value = product.attributes
        .map((a) => {
          const qual = formatConditionQualifier(a.conditions, a.condition_signature);
          const label = qual ? `${a.label} (${qual})` : a.label;
          return `${label}: ${formatAttributeScalar(a)}`;
        })
        .join('; ');
    } else if (field.source === 'classification') {
      value = product.class_code ? `${product.class_code} ${product.class_name ?? ''}`.trim() : '';
    } else if (field.source === 'constant') {
      value = field.attributeKey ?? '';
    }
    values[field.column] = value;
  }
  return { values, numericColumns };
}

const CANONICAL_LONG_CSV_COLUMNS = [
  'Product ID',
  'SKU',
  'Product name',
  'Product family',
  'Name resolution status',
  'Brand',
  'Category',
  'Status',
  'ETIM class',
  'Attribute ID',
  'Attribute key',
  'Attribute label',
  'Value',
  'Unit',
  'Conditions JSON',
  'Condition signature',
  'Raw value',
  'Attribute status',
  'Evidence status',
  'Value source',
  'Manual value',
  'Source count',
  'Source claims',
];

function matchingSourcesForAttribute(
  product: ExportProductRow,
  attr: ExportAttributeRow,
): ExportSourceRow[] {
  const sig = attr.condition_signature ?? '';
  return product.sources.filter(
    (s) => s.field === attr.key && (s.condition_signature ?? '') === sig,
  );
}

export function buildCanonicalLongCsv(products: ExportProductRow[]): string {
  const rows: ResolvedRow[] = [];
  for (const product of products) {
    const etim =
      product.class_code && product.classification_status === 'approved'
        ? `${product.class_code} ${product.class_name ?? ''}`.trim()
        : '';
    const baseValues = {
      'Product ID': product.id,
      SKU: product.sku,
      'Product name': product.name,
      'Product family': product.product_family ?? '',
      'Name resolution status': product.name_resolution_status ?? '',
      Brand: product.brand ?? '',
      Category: product.category ?? '',
      Status: product.status,
      'ETIM class': etim,
    };
    if (product.attributes.length === 0) {
      rows.push({
        values: {
          ...baseValues,
          'Attribute ID': '',
          'Attribute key': '',
          'Attribute label': '',
          Value: '',
          Unit: '',
          'Conditions JSON': '',
          'Condition signature': '',
          'Raw value': '',
          'Attribute status': '',
          'Evidence status': '',
          'Value source': '',
          'Manual value': '',
          'Source count': String(product.sources.length),
          'Source claims': product.sources.length > 0 ? JSON.stringify(product.sources) : '',
        },
        numericColumns: new Set<string>(),
      });
      continue;
    }
    for (const attr of product.attributes) {
      const claims = matchingSourcesForAttribute(product, attr);
      const numericColumns = new Set<string>();
      if (isNumericAttributeValue(attr)) numericColumns.add('Value');
      rows.push({
        values: {
          ...baseValues,
          'Attribute ID': attr.id,
          'Attribute key': attr.key,
          'Attribute label': attr.label,
          Value: attr.value,
          Unit: attr.unit ?? '',
          'Conditions JSON': attr.conditions ? JSON.stringify(attr.conditions) : '',
          'Condition signature': attr.condition_signature ?? '',
          'Raw value': attr.raw_value ?? '',
          'Attribute status': attr.status,
          'Evidence status': attr.evidence_status,
          'Value source': attr.value_source,
          'Manual value': attr.manual_value ?? '',
          'Source count': String(claims.length),
          'Source claims':
            claims.length > 0
              ? JSON.stringify(
                  claims.map((c) => ({
                    id: c.id,
                    rawValue: c.raw_value,
                    normalizedValue: c.normalized_value,
                    unit: c.unit,
                    evidenceStatus: c.evidence_status,
                    fileName: c.file_name,
                    locator: c.locator,
                  })),
                )
              : '',
        },
        numericColumns,
      });
    }
  }
  return toCsv(rows, CANONICAL_LONG_CSV_COLUMNS);
}

export function buildJsonExport(products: ExportProductRow[], rows: ResolvedRow[]) {
  return products.map((product, index) => {
    const keyCounts = new Map<string, number>();
    for (const attr of product.attributes) {
      keyCounts.set(attr.key, (keyCounts.get(attr.key) ?? 0) + 1);
    }
    const specifications: Record<string, { value: string; unit: string | null }> = {};
    for (const attr of product.attributes) {
      const count = keyCounts.get(attr.key) ?? 0;
      const specKey =
        count > 1 && (attr.condition_signature ?? '') !== ''
          ? `${attr.key} [${attr.condition_signature}]`
          : attr.key;
      specifications[specKey] = { value: attr.value, unit: attr.unit };
    }
    return {
      ...rows[index]!.values,
      _meta: {
        productId: product.id,
        productFamily: product.product_family ?? null,
        nameResolutionStatus: product.name_resolution_status ?? null,
        category: product.category,
        specifications,
        attributes: product.attributes.map((attr) => {
          const claims = matchingSourcesForAttribute(product, attr);
          return {
            id: attr.id,
            key: attr.key,
            label: attr.label,
            value: attr.value,
            unit: attr.unit,
            dataType: attr.data_type,
            conditions: attr.conditions ?? null,
            conditionSignature: attr.condition_signature ?? '',
            rawValue: attr.raw_value ?? null,
            status: attr.status,
            evidenceStatus: attr.evidence_status,
            valueSource: attr.value_source,
            manualValue: attr.manual_value ?? null,
            sourceId: attr.source_id ?? null,
            sources: claims.map((c) => ({
              id: c.id,
              fileId: c.file_id,
              fileName: c.file_name,
              rawValue: c.raw_value,
              normalizedValue: c.normalized_value,
              unit: c.unit,
              evidenceStatus: c.evidence_status,
              confidence: c.confidence,
              extractionMethod: c.extraction_method,
              locator: c.locator,
              sourceContext: c.source_context,
            })),
          };
        }),
        sources: product.sources.map((s) => ({
          id: s.id,
          fileId: s.file_id,
          fileName: s.file_name,
          field: s.field,
          fieldLabel: s.field_label,
          conditionSignature: s.condition_signature ?? '',
          rawValue: s.raw_value,
          normalizedValue: s.normalized_value,
          unit: s.unit,
          evidenceStatus: s.evidence_status,
          confidence: s.confidence,
          extractionMethod: s.extraction_method,
          provider: s.provider,
          locator: s.locator,
          sourceContext: s.source_context,
          reviewedBy: s.reviewed_by,
          reviewedAt: s.reviewed_at,
        })),
        etim:
          product.class_code && product.classification_status === 'approved'
            ? { code: product.class_code, name: product.class_name }
            : null,
      },
    };
  });
}

function finalizeSheet(sheet: ExcelJS.Worksheet) {
  sheet.getRow(1).font = { bold: true };
  sheet.columns.forEach((col) => {
    col.width = Math.min(60, Math.max(12, ...(col.values ?? []).map((v) => String(v ?? '').length + 2)));
  });
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
}

export async function buildXlsxExport(
  products: ExportProductRow[],
  rows: ResolvedRow[],
  columns: string[],
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'CatalogOS';
  workbook.created = new Date();

  const productSheet = workbook.addWorksheet('Catalogue');
  const productHeaders = ['Product ID', ...columns];
  productSheet.addRow(productHeaders);
  products.forEach((product, idx) => {
    productSheet.addRow([product.id, ...columns.map((c) => rows[idx]!.values[c] ?? '')]);
  });
  finalizeSheet(productSheet);

  const attrSheet = workbook.addWorksheet('Attributes');
  attrSheet.addRow([
    'Product ID',
    'SKU',
    'Attribute ID',
    'Attribute key',
    'Attribute label',
    'Value',
    'Unit',
    'Data type',
    'Conditions JSON',
    'Condition signature',
    'Raw value',
    'Status',
    'Evidence status',
    'Value source',
    'Manual value',
    'Primary source ID',
  ]);
  for (const product of products) {
    for (const attr of product.attributes) {
      attrSheet.addRow([
        product.id,
        product.sku,
        attr.id,
        attr.key,
        attr.label,
        attr.value,
        attr.unit ?? '',
        attr.data_type,
        attr.conditions ? JSON.stringify(attr.conditions) : '',
        attr.condition_signature ?? '',
        attr.raw_value ?? '',
        attr.status,
        attr.evidence_status,
        attr.value_source,
        attr.manual_value ?? '',
        attr.source_id ?? '',
      ]);
    }
  }
  finalizeSheet(attrSheet);

  const sourceSheet = workbook.addWorksheet('Source evidence');
  sourceSheet.addRow([
    'Source ID',
    'Product ID',
    'SKU',
    'Field',
    'Field label',
    'Condition signature',
    'Raw value',
    'Normalized value',
    'Unit',
    'Evidence status',
    'Confidence',
    'Extraction method',
    'Provider',
    'File name',
    'Locator',
    'Source context',
    'Reviewed by',
    'Reviewed at',
  ]);
  for (const product of products) {
    for (const src of product.sources) {
      sourceSheet.addRow([
        src.id,
        product.id,
        product.sku,
        src.field,
        src.field_label ?? '',
        src.condition_signature ?? '',
        src.raw_value,
        src.normalized_value ?? '',
        src.unit ?? '',
        src.evidence_status,
        src.confidence ?? '',
        src.extraction_method,
        src.provider ?? '',
        src.file_name ?? '',
        src.locator ? JSON.stringify(src.locator) : '',
        src.source_context ?? '',
        src.reviewed_by ?? '',
        src.reviewed_at ?? '',
      ]);
    }
  }
  finalizeSheet(sourceSheet);

  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export async function runExport(
  request: ExportRequest,
): Promise<{ jobId: string; status: string; errors: number; excludedProducts: number }> {
  const db = await getDb();
  const hasExplicitMapping = Boolean(request.mapping || request.templateId);
  const mapping = request.mapping ?? (await resolveTemplateMapping(request));
  await validateExportMapping(request.organizationId, mapping);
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
  const exportable: ExportProductRow[] = [];
  const blockedProducts = new Set<string>();
  const wantsClassification = mapping.some((entry) => entry.source === 'classification');

  for (const product of products) {
    const blockers = evaluateProductReadiness(
      {
        status: product.status,
        criticalIssues: product.critical_issues,
        conflictClaims: Number(product.conflict_claims ?? 0),
        unapprovedAttributes: Number(product.unapproved_attributes ?? 0),
        unverifiedAttributes: Number(product.unverified_attributes ?? 0),
        classificationStatus: product.classification_status,
        wantsClassification,
      },
      'export',
    );
    if (blockers.length > 0) {
      for (const b of blockers) {
        errors.push({
          entityId: product.id,
          sku: product.sku || '(no SKU)',
          field: b.field,
          message: b.message,
          severity: b.severity,
        });
      }
      blockedProducts.add(product.id);
    } else {
      exportable.push(product);
    }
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
    const csvContent = hasExplicitMapping ? toCsv(rows, columns) : buildCanonicalLongCsv(exportable);
    buffer = Buffer.from(csvContent, 'utf8');
    extension = 'csv';
    mimeType = 'text/csv';
  } else if (request.format === 'json') {
    const json = buildJsonExport(exportable, rows);
    buffer = Buffer.from(JSON.stringify(json, null, 2), 'utf8');
    extension = 'json';
    mimeType = 'application/json';
  } else {
    buffer = await buildXlsxExport(exportable, rows, columns);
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

async function loadProducts(request: ExportRequest): Promise<ExportProductRow[]> {
  const db = await getDb();
  const where = ['p.organization_id = $1', 'p.project_id = $2'];
  const params: unknown[] = [request.organizationId, request.projectId];
  if (request.productIds?.length) {
    params.push(request.productIds);
    where.push(`p.id = any($${params.length}::uuid[])`);
  }
  if (request.filters?.status) {
    params.push(request.filters.status);
    where.push(`p.status = $${params.length}`);
  }
  if (request.filters?.categoryId) {
    params.push(request.filters.categoryId);
    where.push(`p.category_id = $${params.length}`);
  } else if (request.filters?.category) {
    params.push(request.filters.category);
    where.push(`p.category = $${params.length}`);
  }
  if (request.filters?.search) {
    params.push(`%${escapeLike(request.filters.search)}%`);
    where.push(`(p.sku ilike $${params.length} or p.name ilike $${params.length})`);
  }

  const rows = await db.query<ExportProductRow>(
    `select p.id, p.sku, p.name, p.product_family, p.name_resolution_status, p.description, p.brand, p.category, p.status, p.completeness,
            case when c.status = 'approved' then c.class_code end as class_code,
            case when c.status = 'approved' then c.class_name end as class_name,
            c.status as classification_status,
            coalesce((select jsonb_agg(jsonb_build_object('field', i.field, 'message', i.message, 'severity', i.severity))
                       from validation_issues i
                      where i.product_id = p.id and i.status = 'open' and i.severity = 'critical'), '[]'::jsonb) as critical_issues,
            (select count(*)::int from validation_issues i where i.product_id = p.id and i.status = 'open') as open_issues,
            (select count(*)::int from product_sources s where s.product_id = p.id and s.evidence_status = 'conflict') as conflict_claims,
            (select count(*)::int from product_attributes a
              where a.product_id = p.id and a.status not in ('approved', 'rejected') and btrim(a.value) <> '') as unapproved_attributes,
            (select count(*)::int from product_attributes a
              where a.product_id = p.id and a.status <> 'rejected' and btrim(a.value) <> ''
                and a.evidence_status in ('unverified', 'conflict')) as unverified_attributes
       from products p
       left join classification_mappings c on c.product_id = p.id
      where ${where.join(' and ')}
      order by p.sku`,
    params,
  );

  for (const row of rows) {
    const attributes = await db.query<ExportAttributeRow>(
      `select id, key, label, value, unit, data_type,
              conditions, coalesce(condition_signature, '') as condition_signature,
              raw_value, status, evidence_status, value_source, manual_value, source_id
         from product_attributes
        where product_id = $1 and status = 'approved' and btrim(value) <> ''
          and evidence_status in ('approved', 'verified')
        order by group_name, label, condition_signature`,
      [row.id],
    );
    const sources = await db.query<ExportSourceRow>(
      `select s.id, s.file_id, f.file_name, s.field, s.field_label,
              coalesce(s.condition_signature, '') as condition_signature,
              s.raw_value, s.normalized_value, s.unit, s.evidence_status,
              s.confidence, s.extraction_method, s.provider, s.locator,
              s.source_context, s.reviewed_by, s.reviewed_at
         from product_sources s
         left join uploaded_files f on f.id = s.file_id
        where s.product_id = $1
        order by s.field, s.condition_signature, s.created_at`,
      [row.id],
    );
    row.attributes = attributes;
    row.sources = sources;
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
      values: {
        'Product ID': e.entityId,
        SKU: e.sku,
        Field: e.field ?? '',
        Severity: e.severity,
        Message: e.message,
      },
      numericColumns: new Set<string>(),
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
