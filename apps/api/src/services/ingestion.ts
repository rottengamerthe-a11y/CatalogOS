import {
  ATTRIBUTE_BY_KEY,
  DEFAULT_REQUIRED_ATTRIBUTES,
  type ProductStatus,
  type Severity,
} from '@catalogos/shared';
import { getDb } from '../db/index.js';
import type { ExtractedProduct } from './extract/types.js';

export const BUILTIN_RULE_CODES = [
  'REQUIRED_FIELD',
  'DUPLICATE_SKU',
  'INVALID_UNIT',
  'NUMERIC_RANGE',
  'INVALID_NUMERIC',
  'CERT_FORMAT',
  'DESCRIPTION_SHORT',
  'NAMING_INCONSISTENT',
  'LOW_CONFIDENCE',
  'MISSING_TECHNICAL_DATA',
  'TOTAL_POLES_MISMATCH',
] as const;

export interface IssueInput {
  productId: string;
  ruleCode: string;
  severity: Severity;
  field: string | null;
  message: string;
  suggestion?: string | null;
  sourceId?: string | null;
}

export async function addIssue(organizationId: string, issue: IssueInput): Promise<void> {
  const db = await getDb();
  const existing = await db.one(
    `select id from validation_issues
      where product_id = $1 and rule_code = $2 and coalesce(field, '') = coalesce($3, '')
        and message = $4 and status = 'open'`,
    [issue.productId, issue.ruleCode, issue.field, issue.message],
  );
  if (existing) return;
  await db.query(
    `insert into validation_issues (organization_id, product_id, rule_code, severity, field, message, suggestion, source_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      organizationId,
      issue.productId,
      issue.ruleCode,
      issue.severity,
      issue.field,
      issue.message,
      issue.suggestion ?? null,
      issue.sourceId ?? null,
    ],
  );
}

interface AttributeRow {
  id: string;
  key: string;
  label: string;
  unit: string | null;
  value: string;
  data_type: string;
  confidence: number | string;
  status: string;
}

export function computeCompleteness(input: {
  presentKeys: Set<string>;
  technicalCount: number;
  classificationApproved: boolean;
}): number {
  const required = DEFAULT_REQUIRED_ATTRIBUTES;
  const requiredPresent = required.filter((k) => input.presentKeys.has(k)).length;
  const requiredScore = requiredPresent / required.length;
  const depthScore = Math.min(1, input.technicalCount / 5);
  const classificationScore = input.classificationApproved ? 1 : 0;
  return Math.round((requiredScore * 0.6 + depthScore * 0.25 + classificationScore * 0.15) * 100);
}

export async function refreshProductMetrics(organizationId: string, productId: string): Promise<void> {
  const db = await getDb();
  const product = await db.one<{
    sku: string;
    name: string;
    description: string | null;
    brand: string | null;
    category: string | null;
  }>('select sku, name, description, brand, category from products where id = $1', [productId]);
  if (!product) return;
  const attrs = await db.query<AttributeRow>(
    `select id, key, label, unit, value, data_type, confidence, status from product_attributes
      where product_id = $1 and status <> 'rejected'`,
    [productId],
  );
  const classification = await db.one<{ status: string }>(
    'select status from classification_mappings where product_id = $1',
    [productId],
  );

  const presentKeys = new Set<string>(attrs.filter((a) => a.value.trim() !== '').map((a) => a.key));
  for (const [key, value] of Object.entries(product)) {
    if (value && String(value).trim() !== '') presentKeys.add(key);
  }
  const technicalCount = attrs.filter((a) => {
    const def = ATTRIBUTE_BY_KEY[a.key];
    return def && def.group !== 'identification' && def.group !== 'commercial' && a.value.trim() !== '';
  }).length;

  const completeness = computeCompleteness({
    presentKeys,
    technicalCount,
    classificationApproved: classification?.status === 'approved',
  });

  const openIssues = await db.one<{ critical: number; total: number }>(
    `select
       sum(case when severity = 'critical' then 1 else 0 end)::int as critical,
       count(*)::int as total
     from validation_issues where product_id = $1 and status = 'open'`,
    [productId],
  );

  const current = await db.one<{ status: ProductStatus }>('select status from products where id = $1', [productId]);
  let status = current?.status ?? 'extracted';
  if (status !== 'approved' && status !== 'rejected') {
    const missingRequired = DEFAULT_REQUIRED_ATTRIBUTES.filter((k) => !presentKeys.has(k));
    status = (openIssues?.critical ?? 0) > 0 || missingRequired.length > 0 ? 'needs_review' : 'extracted';
  }

  await db.query('update products set completeness = $1, status = $2 where id = $3', [
    completeness,
    status,
    productId,
  ]);

  void organizationId;
}

export async function validateProduct(organizationId: string, productId: string): Promise<void> {
  const db = await getDb();
  const product = await db.one<{
    id: string;
    sku: string;
    name: string;
    description: string | null;
    brand: string | null;
    category: string | null;
    confidence: number | string;
  }>('select * from products where id = $1 and organization_id = $2', [productId, organizationId]);
  if (!product) return;

  // Deterministic built-in issues are regenerated; conflict issues are managed per ingestion.
  const placeholders = BUILTIN_RULE_CODES.map((_, i) => `$${i + 2}`).join(', ');
  await db.query(
    `delete from validation_issues
      where product_id = $1 and status = 'open' and rule_code in (${placeholders})`,
    [productId, ...BUILTIN_RULE_CODES],
  );

  const attrs = await db.query<AttributeRow>(
    `select id, key, label, unit, value, data_type, confidence, status
       from product_attributes where product_id = $1 and status <> 'rejected'`,
    [productId],
  );
  const byKey = new Map(attrs.map((a) => [a.key, a]));
  const core: Record<string, string | null> = {
    sku: product.sku,
    name: product.name,
    description: product.description,
    brand: product.brand,
    category: product.category,
  };

  for (const key of DEFAULT_REQUIRED_ATTRIBUTES) {
    const manual = core[key];
    const attr = byKey.get(key);
    const present = (manual && manual.trim() !== '') || (attr && attr.value.trim() !== '');
    if (!present) {
      await addIssue(organizationId, {
        productId,
        ruleCode: 'REQUIRED_FIELD',
        severity: 'critical',
        field: key,
        message: `Required field "${ATTRIBUTE_BY_KEY[key]?.label ?? key}" is missing`,
        suggestion: null,
      });
    }
  }

  const sku = (product.sku ?? '').trim();
  if (sku) {
    const duplicates = await db.query<{ id: string; sku: string }>(
      `select id, sku from products
        where organization_id = $1 and project_id = (select project_id from products where id = $3)
          and lower(trim(sku)) = lower(trim($2)) and id <> $3`,
      [organizationId, sku, productId],
    );
    if (duplicates.length > 0) {
      await addIssue(organizationId, {
        productId,
        ruleCode: 'DUPLICATE_SKU',
        severity: 'critical',
        field: 'sku',
        message: `Part number "${sku}" is used by ${duplicates.length} other product${duplicates.length > 1 ? 's' : ''} in this workspace`,
        suggestion: null,
      });
    }
  }

  for (const attr of attrs) {
    const def = ATTRIBUTE_BY_KEY[attr.key];
    if (!def) continue;
    const value = attr.value.trim();
    if (!value) continue;

    if (def.dataType === 'number') {
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) {
        const multi = /^\d+(\.\d+)?\s*[/±]\s*\d+(\.\d+)?$/.test(value);
        if (!multi) {
          await addIssue(organizationId, {
            productId,
            ruleCode: 'INVALID_NUMERIC',
            severity: 'warning',
            field: attr.key,
            message: `${attr.label} contains "${value}", which is not a number`,
            suggestion: value.replace(/[^\d.,/-]/g, '').trim() || null,
            sourceId: null,
          });
        }
      } else if (def.range) {
        const [min, max] = def.range;
        if (numeric < min || numeric > max) {
          await addIssue(organizationId, {
            productId,
            ruleCode: 'NUMERIC_RANGE',
            severity: 'warning',
            field: attr.key,
            message: `${attr.label} value ${value}${attr.unit ? ` ${attr.unit}` : ''} is outside the expected range ${min}–${max}${def.unit ? ` ${def.unit}` : ''}`,
            suggestion: null,
          });
        }
      }
    }

    if (def.unit && attr.unit && attr.unit !== def.unit) {
      await addIssue(organizationId, {
        productId,
        ruleCode: 'INVALID_UNIT',
        severity: 'warning',
        field: attr.key,
        message: `${attr.label} uses unit "${attr.unit}" but the catalogue expects "${def.unit}"`,
        suggestion: def.unit,
      });
    }
  }

  const certs = byKey.get('certifications')?.value ?? '';
  if (certs) {
    const known = /\b(CE|UKCA|UL|cULus|CSA|VDE|TÜV|TUV|SEMKO|KEMA|CCC|CQC|EAC|SAA|RCM|CB|ENEC|RoHS|REACH|NF|IMQ)\b/i;
    const tokens = certs.split(/[,;/|]+/).map((t) => t.trim()).filter(Boolean);
    const bad = tokens.filter((t) => !known.test(t) && t.length < 30);
    if (bad.length > 0) {
      await addIssue(organizationId, {
        productId,
        ruleCode: 'CERT_FORMAT',
        severity: 'warning',
        field: 'certifications',
        message: `Unrecognised certification/standard format: ${bad.join(', ')}`,
        suggestion: tokens.filter((t) => known.test(t)).join(', ') || null,
      });
    }
  }

  const description = (product.description ?? '').trim();
  if (description && description.length > 0 && description.length < 30) {
    await addIssue(organizationId, {
      productId,
      ruleCode: 'DESCRIPTION_SHORT',
      severity: 'info',
      field: 'description',
      message: 'The product description is too short for distributor listings (under 30 characters)',
      suggestion: null,
    });
  }

  const name = (product.name ?? '').trim();
  if (name) {
    if (name === name.toUpperCase() && name.length > 8 && /[A-Z]{3}/.test(name)) {
      await addIssue(organizationId, {
        productId,
        ruleCode: 'NAMING_INCONSISTENT',
        severity: 'info',
        field: 'name',
        message: 'The product name is entirely upper case, which is inconsistent with catalogue style',
        suggestion: name
          .toLowerCase()
          .replace(/\b[a-z]/g, (c) => c.toUpperCase()),
      });
    } else if (/\s{2,}/.test(product.name ?? '') || /^[a-z]/.test(name)) {
      await addIssue(organizationId, {
        productId,
        ruleCode: 'NAMING_INCONSISTENT',
        severity: 'info',
        field: 'name',
        message: 'The product name has inconsistent spacing or capitalisation',
        suggestion: name.replace(/\s+/g, ' ').replace(/^[a-z]/, (c) => c.toUpperCase()),
      });
    }
  }

  for (const attr of attrs) {
    const confidence = Number(attr.confidence);
    if (confidence > 0 && confidence < 0.6 && attr.value.trim() !== '') {
      await addIssue(organizationId, {
        productId,
        ruleCode: 'LOW_CONFIDENCE',
        severity: 'warning',
        field: attr.key,
        message: `"${attr.value}" was extracted with low confidence (${Math.round(confidence * 100)}%). Verify it against the source document.`,
        suggestion: null,
      });
    }
  }

  const technical = attrs.filter((a) => {
    const def = ATTRIBUTE_BY_KEY[a.key];
    return def && ['electrical', 'mechanical'].includes(def.group) && a.value.trim() !== '';
  });
  if (technical.length === 0) {
    await addIssue(organizationId, {
      productId,
      ruleCode: 'MISSING_TECHNICAL_DATA',
      severity: 'warning',
      field: null,
      message: 'No electrical or mechanical specifications were found for this product',
      suggestion: null,
    });
  }

  // Configurable rules stored in validation_rules (global or organization specific).
  const rules = await db.query<{
    code: string;
    field: string | null;
    severity: Severity;
    rule_type: string;
    config: Record<string, unknown>;
    message: string;
  }>(
    `select code, field, severity, rule_type, config, message from validation_rules
      where active = true and (organization_id is null or organization_id = $1)`,
    [organizationId],
  );

  for (const rule of rules) {
    const field = rule.field;
    if (!field) continue;
    const attr = byKey.get(field);
    const value = attr?.value ?? core[field] ?? null;
    const config = rule.config ?? {};
    try {
      if (rule.rule_type === 'required') {
        if (!value || value.trim() === '') {
          await addIssue(organizationId, {
            productId,
            ruleCode: rule.code,
            severity: rule.severity,
            field,
            message: rule.message,
          });
        }
      } else if (rule.rule_type === 'regex' && value) {
        const pattern = new RegExp(String(config['pattern'] ?? ''), String(config['flags'] ?? 'i'));
        if (!pattern.test(value)) {
          await addIssue(organizationId, {
            productId,
            ruleCode: rule.code,
            severity: rule.severity,
            field,
            message: rule.message,
            suggestion: config['example'] ? String(config['example']) : null,
          });
        }
      } else if (rule.rule_type === 'length' && value) {
        const min = Number(config['min'] ?? 0);
        if (value.length < min) {
          await addIssue(organizationId, {
            productId,
            ruleCode: rule.code,
            severity: rule.severity,
            field,
            message: rule.message,
          });
        }
      } else if (rule.rule_type === 'enum' && value && Array.isArray(config['values'])) {
        const allowed = (config['values'] as string[]).map((v) => v.toLowerCase());
        if (!allowed.includes(value.toLowerCase())) {
          await addIssue(organizationId, {
            productId,
            ruleCode: rule.code,
            severity: rule.severity,
            field,
            message: rule.message,
            suggestion: (config['values'] as string[]).join(', '),
          });
        }
      }
    } catch {
      // A malformed custom rule must never block product validation.
    }
  }

  await refreshProductMetrics(organizationId, productId);
}

export async function validateProject(organizationId: string, projectId: string): Promise<number> {
  const db = await getDb();
  const rows = await db.query<{ id: string }>(
    'select id from products where organization_id = $1 and project_id = $2',
    [organizationId, projectId],
  );
  for (const row of rows) await validateProduct(organizationId, row.id);
  return rows.length;
}

const CORE_KEYS = new Set(['sku', 'name', 'description', 'brand', 'category']);

interface ExistingProduct {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  brand: string | null;
  category: string | null;
}

export interface PersistStats {
  productsCreated: number;
  productsUpdated: number;
  attributesExtracted: number;
  sourcesRecorded: number;
  conflicts: number;
  issuesRaised: number;
}

export async function persistExtraction(input: {
  organizationId: string;
  projectId: string;
  fileId: string;
  userId: string | null;
  product: ExtractedProduct;
}): Promise<{ productId: string; created: boolean; conflicts: number; attributes: number }> {
  const db = await getDb();
  const { organizationId, projectId, fileId, userId, product } = input;
  const sku = product.sku.trim();
  const name = product.name.trim();

  let existing = sku
    ? await db.one<ExistingProduct>(
        'select id, sku, name, description, brand, category from products where organization_id = $1 and project_id = $2 and lower(trim(sku)) = lower(trim($3)) limit 1',
        [organizationId, projectId, sku],
      )
    : await db.one<ExistingProduct>(
        'select id, sku, name, description, brand, category from products where organization_id = $1 and project_id = $2 and sku = $3 and lower(name) = lower($4) limit 1',
        [organizationId, projectId, '', name],
      );

  let conflicts = 0;
  let created = false;

  if (!existing) {
    existing = await db.one(
      `insert into products (organization_id, project_id, sku, name, description, brand, category, status, confidence, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id, sku, name, description, brand, category`,      [
        organizationId,
        projectId,
        sku,
        name,
        product.description,
        product.brand,
        product.category,
        'needs_review',
        product.confidence,
        userId,
      ],
    );
    created = true;
  } else {
    const updates: Record<string, string | null> = {};
    const incoming: Record<string, string | null> = {
      sku: sku || null,
      name: name || null,
      description: product.description,
      brand: product.brand,
      category: product.category,
    };
    for (const [key, value] of Object.entries(incoming)) {
      if (!value || !value.trim()) continue;
      const current = (existing as unknown as Record<string, unknown>)[key] as string | null;
      if (!current || current.trim() === '') {
        updates[key] = value;
      } else if (current.trim().toLowerCase() !== value.trim().toLowerCase()) {
        conflicts++;
        await addIssue(organizationId, {
          productId: existing.id,
          ruleCode: 'CONFLICT_FIELD',
          severity: 'critical',
          field: key,
          message: `Conflicting ${key} values across source documents: "${current}" vs "${value}". Confirm which is correct.`,
        });
      }
    }
    if (Object.keys(updates).length > 0) {
      const sets = Object.keys(updates).map((k, i) => `${k} = $${i + 1}`);
      await db.query(`update products set ${sets.join(', ')} where id = $${Object.keys(updates).length + 1}`, [
        ...Object.values(updates),
        existing.id,
      ]);
    }
    await db.query('update products set confidence = greatest(confidence, $1) where id = $2', [
      product.confidence,
      existing.id,
    ]);
  }

  const productId = existing!.id as string;

  // Re-processing the same file replaces its prior source references rather than duplicating them.
  await db.query('delete from product_sources where product_id = $1 and file_id = $2', [productId, fileId]);

  let sourceCount = 0;
  let attributeCount = 0;
  const sourceIdByKey = new Map<string, string>();

  for (const field of product.sources) {
    const source = await db.one<{ id: string }>(
      `insert into product_sources (organization_id, product_id, file_id, locator, raw_value, field, confidence)
       values ($1, $2, $3, $4::jsonb, $5, $6, $7) returning id`,
      [organizationId, productId, fileId, JSON.stringify(field.locator), field.rawValue, field.key, field.confidence],
    );
    sourceIdByKey.set(field.key, source!.id);
    sourceCount++;
  }

  for (const field of product.attributes) {
    if (CORE_KEYS.has(field.key)) continue;
    const def = ATTRIBUTE_BY_KEY[field.key];
    if (!def) continue;
    const sourceId = sourceIdByKey.get(field.key) ?? null;
    const current = await db.one<{
      id: string;
      value: string;
      confidence: number | string;
      status: string;
      unit: string | null;
    }>('select id, value, confidence, status, unit from product_attributes where product_id = $1 and key = $2', [
      productId,
      field.key,
    ]);

    if (!current) {
      await db.query(
        `insert into product_attributes
           (organization_id, product_id, key, label, group_name, value, unit, data_type, confidence, status, source_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          organizationId,
          productId,
          field.key,
          def.label,
          def.group,
          field.value,
          field.unit,
          def.dataType,
          field.confidence,
          field.confidence < 0.7 ? 'suggested' : 'extracted',
          sourceId,
        ],
      );
      attributeCount++;
    } else {
      attributeCount++;
      const same = current.value.trim().toLowerCase() === field.value.trim().toLowerCase();
      if (!same) {
        conflicts++;
        await addIssue(organizationId, {
          productId,
          ruleCode: 'CONFLICT_SPEC',
          severity: 'critical',
          field: field.key,
          message: `Conflicting ${def.label} values: "${current.value}${current.unit ? ` ${current.unit}` : ''}" vs "${field.value}${field.unit ? ` ${field.unit}` : ''}". Both values are preserved in the source references.`,
          sourceId,
        });
      } else if (field.confidence > Number(current.confidence) && current.status !== 'approved') {
        await db.query('update product_attributes set confidence = $1, source_id = coalesce(source_id, $2) where id = $3', [
          field.confidence,
          sourceId,
          current.id,
        ]);
      }
    }
  }

  await refreshProductMetrics(organizationId, productId);
  return { productId, created, conflicts, attributes: attributeCount };
}
