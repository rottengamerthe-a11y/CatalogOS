import {
  ATTRIBUTE_BY_KEY,
  DEFAULT_REQUIRED_ATTRIBUTES,
  type EvidenceStatus,
  type ExtractionMethod,
  type ProductStatus,
  type Severity,
  type SourceLocator,
} from '@catalogos/shared';
import { getDb, type Db } from '../db/index.js';
import { classifyLocator, type EvidenceBounds } from './extract/evidence.js';
import type { ExtractedField, ExtractedProduct, PersistedRowOutcomeRecord } from './extract/types.js';
import { effectiveRequiredAttributes, resolveProductCategoryId } from './pim.js';
import { buildSourceClaimSignature, resolveConditionSignature } from './persistence-consolidation.js';
import { assertJobOwnershipInTx, type JobFencing } from './job-fencing.js';

export const BUILTIN_RULE_CODES = [
  'REQUIRED_FIELD',
  'CATEGORY_REQUIRED_ATTRIBUTE',
  'MISSING_IDENTIFIER',
  'DUPLICATE_SKU',
  'DUPLICATE_IDENTIFIER',
  'INVALID_UNIT',
  'NUMERIC_RANGE',
  'INVALID_NUMERIC',
  'CERT_FORMAT',
  'DESCRIPTION_SHORT',
  'NAMING_INCONSISTENT',
  'LOW_CONFIDENCE',
  'MISSING_TECHNICAL_DATA',
  'TOTAL_POLES_MISMATCH',
  'CONFLICT_SPEC',
  'UNVERIFIED_ATTRIBUTE',
] as const;

export interface IssueInput {
  productId: string;
  fileId?: string | null;
  ruleCode: string;
  severity: Severity;
  field: string | null;
  message: string;
  suggestion?: string | null;
  sourceId?: string | null;
}

export async function addIssue(organizationId: string, issue: IssueInput, handle?: Db): Promise<void> {
  const db = handle ?? (await getDb());
  await db.query(
    `insert into validation_issues (organization_id, product_id, file_id, rule_code, severity, field, message, suggestion, source_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (
       organization_id,
       product_id,
       rule_code,
       coalesce(field, ''),
       coalesce(file_id, '00000000-0000-0000-0000-000000000000'::uuid),
       md5(message)
     ) where status = 'open'
     do update set source_id = coalesce(excluded.source_id, validation_issues.source_id)`,
    [
      organizationId,
      issue.productId,
      issue.fileId ?? null,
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
  evidence_status: string;
}

export function computeCompleteness(input: {
  presentKeys: Set<string>;
  technicalCount: number;
  classificationApproved: boolean;
  /** Defaults to the five catalogue-wide required fields. */
  requiredKeys?: string[];
}): number {
  const required = input.requiredKeys?.length ? input.requiredKeys : DEFAULT_REQUIRED_ATTRIBUTES;
  const requiredPresent = required.filter((k) => input.presentKeys.has(k)).length;
  const requiredScore = requiredPresent / required.length;
  const depthScore = Math.min(1, input.technicalCount / 5);
  const classificationScore = input.classificationApproved ? 1 : 0;
  return Math.round((requiredScore * 0.6 + depthScore * 0.25 + classificationScore * 0.15) * 100);
}

export async function refreshProductMetrics(organizationId: string, productId: string, handle?: Db): Promise<void> {
  const db = handle ?? (await getDb());
  const product = await db.one<{
    sku: string;
    name: string;
    description: string | null;
    brand: string | null;
    category: string | null;
    category_id: string | null;
  }>('select sku, name, description, brand, category, category_id from products where id = $1', [productId]);
  if (!product) return;

  // Structured categories are assigned explicitly; the text category is only a
  // conservative fallback for records that predate the taxonomy.
  let categoryId = product.category_id;
  if (!categoryId && product.category) {
    categoryId = await resolveProductCategoryId(organizationId, null, product.category, db);
    if (categoryId) {
      await db.query('update products set category_id = $1 where id = $2 and category_id is null', [categoryId, productId]);
    }
  }
  const required = await effectiveRequiredAttributes(organizationId, categoryId, db);

  const attrs = await db.query<AttributeRow>(
    `select id, key, label, unit, value, data_type, confidence, status, evidence_status from product_attributes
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
    requiredKeys: required.map((item) => item.key),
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
    const missingRequired = required.filter((item) => !presentKeys.has(item.key));
    status = (openIssues?.critical ?? 0) > 0 || missingRequired.length > 0 ? 'needs_review' : 'extracted';
  }

  await db.query('update products set completeness = $1, status = $2 where id = $3', [
    completeness,
    status,
    productId,
  ]);
}

export interface PersistenceFencingOptions {
  fencing?: JobFencing;
  /** Test seam executed inside the fenced transaction after writes and before commit. */
  onBeforeCommit?: (tx: Db) => Promise<void>;
}

export async function validateProduct(
  organizationId: string,
  productId: string,
  options?: PersistenceFencingOptions,
): Promise<void> {
  const db = await getDb();
  await db.transaction(async (tx) => {
    if (options?.fencing) {
      await assertJobOwnershipInTx(tx, options.fencing);
    }
    await validateProductInTx(tx, organizationId, productId);
    if (options?.onBeforeCommit) {
      await options.onBeforeCommit(tx);
    }
  });
}

async function validateProductInTx(db: Db, organizationId: string, productId: string): Promise<void> {
  const recordIssue = (issue: IssueInput) => addIssue(organizationId, issue, db);
  const product = await db.one<{
    id: string;
    sku: string;
    name: string;
    description: string | null;
    brand: string | null;
    category: string | null;
    category_id: string | null;
    confidence: number | string;
  }>('select * from products where id = $1 and organization_id = $2', [productId, organizationId]);
  if (!product) return;
  const categoryId =
    product.category_id ?? (await resolveProductCategoryId(organizationId, null, product.category, db));
  const required = await effectiveRequiredAttributes(organizationId, categoryId, db);
  const defaultRequired = new Set(DEFAULT_REQUIRED_ATTRIBUTES);
  const categoryName = categoryId
    ? (
        await db.one<{ name: string }>('select name from product_categories where id = $1 and organization_id = $2', [
          categoryId,
          organizationId,
        ])
      )?.name ?? null
    : null;

  // Deterministic built-in issues are regenerated; conflict issues are managed per ingestion.
  const placeholders = BUILTIN_RULE_CODES.map((_, i) => `$${i + 2}`).join(', ');
  await db.query(
    `delete from validation_issues
      where product_id = $1 and status = 'open' and rule_code in (${placeholders})`,
    [productId, ...BUILTIN_RULE_CODES],
  );

  const attrs = await db.query<AttributeRow>(
    `select id, key, label, unit, value, data_type, confidence, status, evidence_status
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

  for (const requirement of required) {
    const key = requirement.key;
    const manual = core[key];
    const attr = byKey.get(key);
    const present = (manual && manual.trim() !== '') || (attr && attr.value.trim() !== '');
    if (!present) {
      const categorySpecific = !defaultRequired.has(key);
      await recordIssue({
        productId,
        ruleCode: categorySpecific ? 'CATEGORY_REQUIRED_ATTRIBUTE' : 'REQUIRED_FIELD',
        severity: 'critical',
        field: key,
        message: categorySpecific
          ? `Required attribute "${requirement.label}" is missing for this product's category`
          : `Required field "${ATTRIBUTE_BY_KEY[key]?.label ?? key}" is missing`,
        suggestion: null,
      });
    }
  }

  const sku = (product.sku ?? '').trim();
  const ean = (byKey.get('ean')?.value ?? '').trim();
  if (!sku && !ean) {
    await recordIssue({
      productId,
      ruleCode: 'MISSING_IDENTIFIER',
      severity: 'critical',
      field: 'sku',
      message: 'No manufacturer part number or GTIN is recorded for this product',
      suggestion: null,
    });
  }
  if (sku) {
    const duplicates = await db.query<{ id: string; sku: string }>(
      `select id, sku from products
        where organization_id = $1 and project_id = (select project_id from products where id = $3)
          and lower(trim(sku)) = lower(trim($2)) and id <> $3`,
      [organizationId, sku, productId],
    );
    if (duplicates.length > 0) {
      await recordIssue({
        productId,
        ruleCode: 'DUPLICATE_SKU',
        severity: 'critical',
        field: 'sku',
        message: `Part number "${sku}" is used by ${duplicates.length} other product${duplicates.length > 1 ? 's' : ''} in this workspace`,
        suggestion: null,
      });
    }
  }
  if (ean) {
    const duplicates = await db.query<{ id: string; sku: string }>(
      `select p.id, p.sku from products p
         join product_attributes a on a.product_id = p.id and a.key = 'ean' and a.status <> 'rejected'
        where p.organization_id = $1
          and p.project_id = (select project_id from products where id = $3)
          and lower(trim(a.value)) = lower(trim($2)) and p.id <> $3`,
      [organizationId, ean, productId],
    );
    if (duplicates.length > 0) {
      await recordIssue({
        productId,
        ruleCode: 'DUPLICATE_IDENTIFIER',
        severity: 'critical',
        field: 'ean',
        message: `GTIN "${ean}" is used by ${duplicates.length} other product${duplicates.length > 1 ? 's' : ''} in this catalogue`,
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
          await recordIssue({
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
          await recordIssue({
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
      await recordIssue({
        productId,
        ruleCode: 'INVALID_UNIT',
        severity: 'warning',
        field: attr.key,
        message: `${attr.label} uses unit "${attr.unit}" but the catalogue expects "${def.unit}"`,
        suggestion: def.unit,
      });
    }
  }

  for (const attr of attrs) {
    if (attr.value.trim() !== '' && attr.evidence_status === 'unverified') {
      await recordIssue({
        productId,
        ruleCode: 'UNVERIFIED_ATTRIBUTE',
        severity: 'warning',
        field: attr.key,
        message: `${attr.label} has no verifiable source locator. Confirm it manually or re-import the source.`,
        suggestion: null,
      });
    }
  }

  const claimConflicts = await db.query<{ field: string; condition_signature: string | null; variants: number }>(
    `select field, condition_signature, count(distinct coalesce(normalized_value, raw_value))::int as variants
       from product_sources
      where organization_id = $1 and product_id = $2 and field is not null
        and evidence_status in ('verified', 'unverified', 'conflict')
      group by field, condition_signature
     having count(distinct coalesce(normalized_value, raw_value)) > 1`,
    [organizationId, productId],
  );
  for (const conflict of claimConflicts) {
    if (conflict.condition_signature === null) {
      await db.query(
        `update product_sources set evidence_status = 'conflict'
          where organization_id = $1 and product_id = $2 and field = $3 and condition_signature is null
            and evidence_status in ('verified', 'unverified', 'conflict')`,
        [organizationId, productId, conflict.field],
      );
      await db.query(
        `update product_attributes set evidence_status = 'conflict'
          where organization_id = $1 and product_id = $2 and key = $3 and condition_signature is null and status <> 'approved'`,
        [organizationId, productId, conflict.field],
      );
    } else {
      await db.query(
        `update product_sources set evidence_status = 'conflict'
          where organization_id = $1 and product_id = $2 and field = $3 and condition_signature = $4
            and evidence_status in ('verified', 'unverified', 'conflict')`,
        [organizationId, productId, conflict.field, conflict.condition_signature],
      );
      await db.query(
        `update product_attributes set evidence_status = 'conflict'
          where organization_id = $1 and product_id = $2 and key = $3 and condition_signature = $4 and status <> 'approved'`,
        [organizationId, productId, conflict.field, conflict.condition_signature],
      );
    }
    const def = ATTRIBUTE_BY_KEY[conflict.field];
    const condSuffix = conflict.condition_signature ? ` [${conflict.condition_signature}]` : '';
    await recordIssue({
      productId,
      ruleCode: 'CONFLICT_SPEC',
      severity: 'critical',
      field: conflict.field,
      message: `${def?.label ?? conflict.field}${condSuffix} has ${conflict.variants} conflicting values across source documents. Confirm which value is correct.`,
      suggestion: null,
    });
  }

  const certs = byKey.get('certifications')?.value ?? '';
  if (certs) {
    const known = /\b(CE|UKCA|UL|cULus|CSA|VDE|TÜV|TUV|SEMKO|KEMA|CCC|CQC|EAC|SAA|RCM|CB|ENEC|RoHS|REACH|NF|IMQ)\b/i;
    const tokens = certs.split(/[,;/|]+/).map((t) => t.trim()).filter(Boolean);
    const bad = tokens.filter((t) => !known.test(t) && t.length < 30);
    if (bad.length > 0) {
      await recordIssue({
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
    await recordIssue({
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
      await recordIssue({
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
      await recordIssue({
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
      await recordIssue({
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
    await recordIssue({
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
    category: string | null;
    field: string | null;
    severity: Severity;
    rule_type: string;
    config: Record<string, unknown>;
    message: string;
  }>(
    `select code, category, field, severity, rule_type, config, message from validation_rules
      where active = true and (organization_id is null or organization_id = $1)`,
    [organizationId],
  );

  for (const rule of rules) {
    const field = rule.field;
    if (!field) continue;
    if (rule.category) {
      const scope = rule.category.trim().toLowerCase();
      const matches =
        (product.category ?? '').trim().toLowerCase() === scope ||
        (categoryName ?? '').trim().toLowerCase() === scope;
      if (!matches) continue;
    }
    const attr = byKey.get(field);
    const value = attr?.value ?? core[field] ?? null;
    const config = rule.config ?? {};
    try {
      if (rule.rule_type === 'required') {
        if (!value || value.trim() === '') {
          await recordIssue({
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
          await recordIssue({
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
          await recordIssue({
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
          await recordIssue({
            productId,
            ruleCode: rule.code,
            severity: rule.severity,
            field,
            message: rule.message,
            suggestion: (config['values'] as string[]).join(', '),
          });
        }
      } else if (rule.rule_type === 'numeric_range' && value) {
        const numeric = Number(value);
        const min = config['min'] === undefined ? null : Number(config['min']);
        const max = config['max'] === undefined ? null : Number(config['max']);
        if (
          Number.isFinite(numeric) &&
          ((min !== null && numeric < min) || (max !== null && numeric > max))
        ) {
          await recordIssue({
            productId,
            ruleCode: rule.code,
            severity: rule.severity,
            field,
            message: rule.message,
          });
        }
      } else if (rule.rule_type === 'unit' && value) {
        const expected = typeof config['unit'] === 'string' ? config['unit'] : null;
        const actual = attr?.unit ?? null;
        if (expected && actual !== expected) {
          await recordIssue({
            productId,
            ruleCode: rule.code,
            severity: rule.severity,
            field,
            message: rule.message,
            suggestion: expected,
          });
        }
      }
    } catch {
      // A malformed custom rule must never block product validation.
    }
  }

  await refreshProductMetrics(organizationId, productId, db);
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

const CORE_KEYS = new Set(['sku', 'name', 'description', 'brand', 'category', 'product_family']);

interface ExistingProduct {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  product_family: string | null;
  name_resolution_status: string;
}

export interface PersistStats {
  productsCreated: number;
  productsUpdated: number;
  productsUnchanged: number;
  attributesExtracted: number;
  sourcesRecorded: number;
  conflicts: number;
  unverifiedFields: number;
  duplicateCandidates: number;
  issuesRaised: number;
}

export interface PersistInput {
  organizationId: string;
  projectId: string;
  fileId: string;
  userId: string | null;
  jobId?: string | null;
  product: ExtractedProduct;
  /** Parsed document shape, used to reject locators that point outside the source. */
  bounds?: EvidenceBounds;
}

export interface PersistResult {
  productId: string;
  created: boolean;
  conflicts: number;
  attributes: number;
  sources: number;
  unverified: number;
  duplicateCandidates: number;
  issuesRaised?: number;
}

interface ResolvedEvidence {
  method: ExtractionMethod;
  provider: string | null;
  status: EvidenceStatus;
  locator: SourceLocator;
}

function normaliseIdentity(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

function brandCompatible(existingBrand: string | null, incomingBrand: string | null): boolean {
  if (!existingBrand?.trim() || !incomingBrand?.trim()) return true;
  return normaliseIdentity(existingBrand) === normaliseIdentity(incomingBrand);
}

function structurallyValid(locator: SourceLocator | undefined | null): boolean {
  if (!locator) return false;
  if (typeof locator.page === 'number') return Number.isInteger(locator.page) && locator.page >= 1;
  if (typeof locator.sheet === 'string') {
    return typeof locator.row === 'number' && Number.isInteger(locator.row) && locator.row >= 1;
  }
  return false;
}

/**
 * Evidence is established by the extractor, then re-checked here. A field whose
 * locator cannot be trusted is stored as `unverified` with an empty locator so no
 * fabricated page/cell survives in the database.
 */
export type ExtractionWarningCategory =
  | 'assumed_unit'
  | 'ambiguous_normalization'
  | 'verified_conversion'
  | 'rejected_attribute'
  | 'general_extraction';

export interface ClassifiedExtractionWarning {
  category: ExtractionWarningCategory;
  downgradesEvidence: boolean;
  ruleCode: 'NORMALIZATION_WARNING' | 'EXTRACTION_WARNING';
}

export function classifyExtractionWarning(warning: string | null | undefined): ClassifiedExtractionWarning | null {
  const w = warning?.trim();
  if (!w) return null;
  if (/^Converted from\b/i.test(w)) {
    return { category: 'verified_conversion', downgradesEvidence: false, ruleCode: 'NORMALIZATION_WARNING' };
  }
  if (/^No unit found;/i.test(w)) {
    return { category: 'assumed_unit', downgradesEvidence: true, ruleCode: 'NORMALIZATION_WARNING' };
  }
  if (
    /^Not a recognisable IP rating/i.test(w) ||
    /^Expected a yes\/no value/i.test(w) ||
    /^Could not parse number/i.test(w) ||
    /^Product name inferred from the page heading/i.test(w)
  ) {
    return { category: 'ambiguous_normalization', downgradesEvidence: true, ruleCode: 'NORMALIZATION_WARNING' };
  }
  if (
    /is not a .+ unit$/i.test(w) ||
    /^No numeric value found/i.test(w) ||
    /^No recognized unit found/i.test(w) ||
    /^Poles must be a whole integer|^Poles could not be parsed/i.test(w) ||
    /^Dimensions must contain numeric measurements/i.test(w)
  ) {
    return { category: 'rejected_attribute', downgradesEvidence: true, ruleCode: 'EXTRACTION_WARNING' };
  }
  return { category: 'general_extraction', downgradesEvidence: false, ruleCode: 'EXTRACTION_WARNING' };
}

function resolveEvidence(
  field: ExtractedField,
  fallbackMethod: ExtractionMethod,
  fallbackProvider: string | null,
  bounds: EvidenceBounds | undefined,
): ResolvedEvidence {
  const method = field.extractionMethod ?? fallbackMethod;
  const provider = field.provider ?? (method === 'ai' ? fallbackProvider : null);
  if (field.evidenceStatus === 'unverified') {
    return { method, provider, status: 'unverified', locator: {} };
  }
  const locatorStatus: EvidenceStatus = bounds
    ? classifyLocator(field.locator, bounds)
    : structurallyValid(field.locator)
      ? 'verified'
      : 'unverified';
  const warningClass = classifyExtractionWarning(field.warning);
  const status: EvidenceStatus =
    locatorStatus === 'verified' && warningClass?.downgradesEvidence ? 'unverified' : locatorStatus;
  return { method, provider, status, locator: locatorStatus === 'verified' ? field.locator : {} };
}

async function potentialDuplicates(
  tx: Db,
  organizationId: string,
  projectId: string,
  productId: string,
  sku: string,
  name: string,
): Promise<number> {
  if (!sku && !name) return 0;
  const rows = await tx.query<{ id: string; sku: string; name: string }>(
    `select id, sku, name from products
      where organization_id = $1 and project_id = $2 and id <> $3
        and (($4 <> '' and lower(trim(sku)) = lower(trim($4)))
             or ($5 <> '' and lower(trim(name)) = lower(trim($5))))
      limit 5`,
    [organizationId, projectId, productId, sku, name],
  );
  for (const row of rows) {
    await addIssue(
      organizationId,
      {
        productId,
        ruleCode: 'POTENTIAL_DUPLICATE',
        severity: 'warning',
        field: 'sku',
        message: `Possible duplicate of "${row.sku || row.name}" (${row.id}). Records are kept separate until a reviewer merges them.`,
      },
      tx,
    );
  }
  return rows.length;
}

/**
 * Persist one extracted product as evidence claims plus a canonical product record.
 *
 * - Products merge only on an exact SKU with a compatible or missing brand. Similar
 *   names are flagged, never merged.
 * - Every claim is retained, including conflicting values from other documents.
 * - Reprocessing the same file replaces only that file's claims for this product.
 */
async function persistSingleProductInTx(tx: Db, input: PersistInput): Promise<PersistResult> {
  const { organizationId, projectId, fileId, userId, jobId = null, product, bounds } = input;
  const sku = product.sku.trim();
  const name = product.name.trim();
  const provisionalKey = !sku ? (product.provisionalKey ?? null) : null;
  const method: ExtractionMethod = product.extractionMethod ?? 'deterministic';
  const provider = product.provider ?? null;

  let duplicateCandidates = 0;
  let existing: ExistingProduct | null = null;

  if (sku) {
    const candidates = await tx.query<ExistingProduct>(
      `select id, sku, name, description, brand, category, product_family, name_resolution_status from products
        where organization_id = $1 and project_id = $2 and lower(trim(sku)) = lower(trim($3))
        order by created_at asc limit 10`,
      [organizationId, projectId, sku],
    );
    existing = candidates.find((candidate) => brandCompatible(candidate.brand, product.brand)) ?? null;
    if (!existing && candidates.length > 0) {
      // Same part number but a different manufacturer. Keep the records separate;
      // a reviewer decides whether they are genuinely the same product.
      existing = candidates.find((candidate) => normaliseIdentity(candidate.brand) === normaliseIdentity(product.brand)) ?? null;
      duplicateCandidates += candidates.length;
    }
  } else if (provisionalKey) {
    existing = await tx.one<ExistingProduct>(
      `select id, sku, name, description, brand, category, product_family, name_resolution_status from products
        where organization_id = $1 and provisional_key = $2`,
      [organizationId, provisionalKey],
    );
  } else if (name) {
    // Do not merge separate candidates when SKU and provisionalKey are both missing.
    existing = null;
  }

  let created = false;
  let issuesRaised = 0;
  const incomingFamily = product.productFamily?.trim() || null;
  const incomingNameStatus = product.nameResolutionStatus ?? 'source_name';
  if (!existing) {
    if (provisionalKey) {
      existing = await tx.one<ExistingProduct>(
        `insert into products (organization_id, project_id, sku, name, description, brand, category, product_family, name_resolution_status, status, confidence, created_by, provisional_key)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'needs_review', $10, $11, $12)
         on conflict (organization_id, provisional_key) where provisional_key is not null do nothing
         returning id, sku, name, description, brand, category, product_family, name_resolution_status`,
        [organizationId, projectId, sku, name, product.description, product.brand, product.category, incomingFamily, incomingNameStatus, product.confidence, userId, provisionalKey],
      );
      if (existing) {
        created = true;
      } else {
        existing = await tx.one<ExistingProduct>(
          `select id, sku, name, description, brand, category, product_family, name_resolution_status from products
            where organization_id = $1 and provisional_key = $2`,
          [organizationId, provisionalKey],
        );
      }
    } else {
      existing = await tx.one<ExistingProduct>(
        `insert into products (organization_id, project_id, sku, name, description, brand, category, product_family, name_resolution_status, status, confidence, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'needs_review', $10, $11)
         returning id, sku, name, description, brand, category, product_family, name_resolution_status`,
        [organizationId, projectId, sku, name, product.description, product.brand, product.category, incomingFamily, incomingNameStatus, product.confidence, userId],
      );
      created = true;
    }
  }
  if (!created && existing) {
    const updates: Record<string, string | null> = {};
    const incoming: Record<string, string | null> = {
      sku: sku || null,
      name: name || null,
      description: product.description,
      brand: product.brand,
      category: product.category,
      product_family: incomingFamily,
    };
    for (const [key, value] of Object.entries(incoming)) {
      if (!value || !value.trim()) continue;
      const current = (existing as unknown as Record<string, unknown>)[key] as string | null;
      if (!current || current.trim() === '') {
        updates[key] = value;
      } else if (normaliseIdentity(current) !== normaliseIdentity(value)) {
        issuesRaised++;
        await addIssue(
          organizationId,
          {
            productId: existing.id,
            ruleCode: 'CONFLICT_FIELD',
            severity: 'critical',
            field: key,
            message: `Conflicting ${key} values across source documents: "${current}" vs "${value}". Confirm which is correct.`,
          },
          tx,
        );
      }
    }
    if (Object.keys(updates).length > 0) {
      const sets = Object.keys(updates).map((k, i) => `${k} = $${i + 1}`);
      await tx.query(`update products set ${sets.join(', ')} where id = $${Object.keys(updates).length + 1}`, [
        ...Object.values(updates),
        existing.id,
      ]);
    }
    await tx.query('update products set confidence = greatest(confidence, $1) where id = $2', [
      product.confidence,
      existing.id,
    ]);
  }

  const productId = existing!.id as string;

  // Idempotent reprocessing: close/remove only stale OPEN extraction warnings tied
  // to the old product_sources for this file before deleting those sources; never
  // delete reviewer-resolved issues.
  const oldSources = jobId
    ? await tx.query<{ id: string }>(
        `select id from product_sources
          where organization_id = $1 and product_id = $2 and file_id = $3
            and (job_id is null or job_id <> $4)`,
        [organizationId, productId, fileId, jobId],
      )
    : await tx.query<{ id: string }>(
        'select id from product_sources where organization_id = $1 and product_id = $2 and file_id = $3',
        [organizationId, productId, fileId],
      );
  const oldSourceIds = oldSources.map((s) => s.id);
  if (oldSourceIds.length > 0) {
    await tx.query(
      `delete from validation_issues
        where organization_id = $1 and product_id = $2
          and rule_code = 'NORMALIZATION_WARNING' and status = 'open'
          and source_id = any($3::uuid[])`,
      [organizationId, productId, oldSourceIds],
    );
  }

  // Idempotent reprocessing: drop only claims left by earlier jobs for this file
  // and product. Claims from the current job upsert idempotently by claim_signature.
  if (jobId) {
    await tx.query(
      `delete from product_sources
        where organization_id = $1 and product_id = $2 and file_id = $3
          and (job_id is null or job_id <> $4)`,
      [organizationId, productId, fileId, jobId],
    );
  } else {
    await tx.query('delete from product_sources where organization_id = $1 and product_id = $2 and file_id = $3', [
      organizationId,
      productId,
      fileId,
    ]);
  }

  let sources = 0;
  let unverified = 0;
  const seenClaimSigs = new Set<string>();
  const sourceIdByClaimSig = new Map<string, string>();
  const sourceIdByAttrValueCond = new Map<string, string[]>();
  const persistedFieldWarningMessages = new Set<string>();

  for (const field of product.sources ?? []) {
    const def = ATTRIBUTE_BY_KEY[field.key];
    if (!def && field.key !== 'product_family') continue;
    const condSig = resolveConditionSignature(field);
    const claimSig = buildSourceClaimSignature(field, field.anchorRowId ?? product.anchorRowId);
    if (seenClaimSigs.has(claimSig)) continue;
    seenClaimSigs.add(claimSig);

    const evidence = resolveEvidence(field, method, provider, bounds);
    if (evidence.status === 'unverified') unverified++;
    const inserted = await tx.one<{ id: string }>(
      `insert into product_sources
         (organization_id, product_id, file_id, locator, raw_value, normalized_value, unit, field, field_label,
          source_context, extraction_method, provider, evidence_status, job_id, confidence, condition_signature, claim_signature)
       values ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       on conflict (organization_id, product_id, file_id, claim_signature) where claim_signature is not null
       do update set
         job_id = excluded.job_id,
         locator = excluded.locator,
         raw_value = excluded.raw_value,
         normalized_value = excluded.normalized_value,
         unit = excluded.unit,
         source_context = excluded.source_context,
         extraction_method = excluded.extraction_method,
         provider = excluded.provider,
         evidence_status = excluded.evidence_status,
         confidence = greatest(product_sources.confidence, excluded.confidence)
       returning id`,
      [
        organizationId,
        productId,
        fileId,
        JSON.stringify(evidence.locator),
        field.rawValue,
        field.value,
        field.unit,
        field.key,
        field.label,
        field.sourceContext ?? null,
        evidence.method,
        evidence.provider,
        evidence.status,
        jobId,
        field.confidence,
        condSig,
        claimSig,
      ],
    );
    if (inserted) {
      sourceIdByClaimSig.set(claimSig, inserted.id);
      const valCondKey = `${field.key}\u001f${condSig}\u001f${normaliseIdentity(field.value)}\u001f${normaliseIdentity(field.unit)}`;
      const existingIds = sourceIdByAttrValueCond.get(valCondKey) ?? [];
      existingIds.push(inserted.id);
      sourceIdByAttrValueCond.set(valCondKey, existingIds);
      const warningText = field.warning?.trim();
      if (warningText) {
        persistedFieldWarningMessages.add(`${field.key}: ${warningText}`);
        persistedFieldWarningMessages.add(warningText);
        const resolvedMatch = await tx.one<{ id: string }>(
          `select id from validation_issues
            where organization_id = $1 and product_id = $2
              and rule_code = 'NORMALIZATION_WARNING'
              and coalesce(field, '') = $3 and message = $4
              and coalesce(file_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce($5::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
              and status in ('resolved', 'approved', 'rejected')
            limit 1`,
          [organizationId, productId, field.key, warningText, fileId],
        );
        if (resolvedMatch) {
          await tx.query('update validation_issues set source_id = $1 where id = $2', [inserted.id, resolvedMatch.id]);
        } else {
          await addIssue(
            organizationId,
            {
              productId,
              fileId,
              ruleCode: 'NORMALIZATION_WARNING',
              severity: 'warning',
              field: field.key,
              message: warningText,
              sourceId: inserted.id,
            },
            tx,
          );
          issuesRaised++;
        }
      }
    }
    sources++;
  }

  let attributes = 0;
  for (const field of product.attributes) {
    if (CORE_KEYS.has(field.key)) continue;
    const def = ATTRIBUTE_BY_KEY[field.key];
    if (!def) continue;
    const condSig = resolveConditionSignature(field);
    const condJson = field.conditions ? JSON.stringify(field.conditions) : null;
    const attrClaimSig = buildSourceClaimSignature(field, field.anchorRowId ?? product.anchorRowId);
    const valCondKey = `${field.key}\u001f${condSig}\u001f${normaliseIdentity(field.value)}\u001f${normaliseIdentity(field.unit)}`;
    const sourceId =
      sourceIdByClaimSig.get(attrClaimSig) ?? sourceIdByAttrValueCond.get(valCondKey)?.[0] ?? null;
    const evidence = resolveEvidence(field, method, provider, bounds);
    const incomingStatus = evidence.method === 'ai' || field.confidence < 0.7 ? 'suggested' : 'extracted';

    const current = await tx.one<{
      id: string;
      value: string;
      confidence: number | string;
      status: string;
      unit: string | null;
      evidence_status: string;
    }>(
      'select id, value, confidence, status, unit, evidence_status from product_attributes where product_id = $1 and key = $2 and condition_signature = $3',
      [productId, field.key, condSig],
    );

    if (!current) {
      await tx.query(
        `insert into product_attributes
           (organization_id, product_id, key, label, group_name, value, unit, data_type, confidence, status, source_id,
            raw_value, source_context, extraction_method, provider, evidence_status, conditions, condition_signature)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb, $18)`,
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
          incomingStatus,
          sourceId,
          field.rawValue,
          field.sourceContext ?? null,
          evidence.method,
          evidence.provider,
          evidence.status,
          condJson,
          condSig,
        ],
      );
      attributes++;
      continue;
    }

    attributes++;
    const sameValue = normaliseIdentity(current.value) === normaliseIdentity(field.value);
    const sameUnit = normaliseIdentity(current.unit) === normaliseIdentity(field.unit);
    if (!sameValue || !sameUnit) {
      if (evidence.status === 'verified') {
        await tx.query("update product_sources set evidence_status = 'conflict' where id = $1", [sourceId]);
      }
      if (current.status !== 'approved') {
        await tx.query("update product_attributes set evidence_status = 'conflict' where id = $1", [current.id]);
      }
      issuesRaised++;
      await addIssue(
        organizationId,
        {
          productId,
          ruleCode: 'CONFLICT_SPEC',
          severity: 'critical',
          field: field.key,
          message: `Conflicting ${def.label} values: "${current.value}${current.unit ? ` ${current.unit}` : ''}" vs "${field.value}${field.unit ? ` ${field.unit}` : ''}". Both values are preserved in the source references.`,
          sourceId,
        },
        tx,
      );
    } else if (current.status !== 'approved' && current.status !== 'rejected') {
      await tx.query(
        `update product_attributes
            set confidence = greatest(confidence, $1),
                source_id = coalesce(source_id, $2),
                raw_value = coalesce(raw_value, $3),
                source_context = coalesce(source_context, $4),
                evidence_status = case when evidence_status = 'unverified' and $5 = 'verified' then 'verified' else evidence_status end
          where id = $6`,
        [field.confidence, sourceId, field.rawValue, field.sourceContext ?? null, evidence.status, current.id],
      );
    }
  }

  // Claims from other documents may disagree with this one for the same (field, condition_signature).
  const conflicts = await tx.query<{ field: string; condition_signature: string; variants: number }>(
    `select field, condition_signature, count(distinct coalesce(normalized_value, raw_value))::int as variants
       from product_sources
      where organization_id = $1 and product_id = $2 and field is not null
        and evidence_status <> 'rejected'
      group by field, condition_signature
     having count(distinct coalesce(normalized_value, raw_value)) > 1`,
    [organizationId, productId],
  );
  for (const conflict of conflicts) {
    await tx.query(
      `update product_sources set evidence_status = 'conflict'
        where organization_id = $1 and product_id = $2 and field = $3 and condition_signature = $4
          and evidence_status not in ('approved', 'rejected')`,
      [organizationId, productId, conflict.field, conflict.condition_signature],
    );
    const def = ATTRIBUTE_BY_KEY[conflict.field];
    await tx.query(
      `update product_attributes set evidence_status = 'conflict'
        where organization_id = $1 and product_id = $2 and key = $3 and condition_signature = $4 and status <> 'approved'`,
      [organizationId, productId, conflict.field, conflict.condition_signature],
    );
    issuesRaised++;
    await addIssue(
      organizationId,
      {
        productId,
        ruleCode: 'CONFLICT_SPEC',
        severity: 'critical',
        field: conflict.field,
        message: `${def?.label ?? conflict.field} has ${conflict.variants} conflicting values across source documents. Confirm which value is correct.`,
      },
      tx,
    );
  }

  const productWarnings = [...new Set((product.warnings ?? []).map((w) => w.trim()).filter(Boolean))].filter(
    (w) => !persistedFieldWarningMessages.has(w),
  );
  if (productWarnings.length === 0) {
    await tx.query(
      `delete from validation_issues
        where organization_id = $1 and product_id = $2 and file_id = $3
          and rule_code = 'EXTRACTION_WARNING' and status = 'open'`,
      [organizationId, productId, fileId],
    );
  } else {
    await tx.query(
      `delete from validation_issues
        where organization_id = $1 and product_id = $2 and file_id = $3
          and rule_code = 'EXTRACTION_WARNING' and status = 'open'
          and not (message = any($4::text[]))`,
      [organizationId, productId, fileId, productWarnings],
    );
    for (const w of productWarnings) {
      const resolvedMatch = await tx.one<{ id: string }>(
        `select id from validation_issues
          where organization_id = $1 and product_id = $2 and file_id = $3
            and rule_code = 'EXTRACTION_WARNING' and field is null and message = $4
            and status in ('resolved', 'approved', 'rejected')
          limit 1`,
        [organizationId, productId, fileId, w],
      );
      if (!resolvedMatch) {
        await addIssue(
          organizationId,
          {
            productId,
            fileId,
            ruleCode: 'EXTRACTION_WARNING',
            severity: 'warning',
            field: null,
            message: w,
            sourceId: null,
          },
          tx,
        );
        issuesRaised++;
      }
    }
  }

  duplicateCandidates += await potentialDuplicates(tx, organizationId, projectId, productId, sku, name);
  if (duplicateCandidates > 0) issuesRaised++;

  return {
    productId,
    created,
    conflicts: conflicts.length,
    attributes,
    sources,
    unverified,
    duplicateCandidates,
    issuesRaised,
  };
}

export async function persistExtraction(input: PersistInput): Promise<PersistResult> {
  const db = await getDb();
  const result = await db.transaction(async (tx) => persistSingleProductInTx(tx, input));
  await refreshProductMetrics(input.organizationId, result.productId);
  return result;
}

export async function persistExtractionBatch(
  inputs: PersistInput[],
  options?: PersistenceFencingOptions,
): Promise<PersistResult[]> {
  if (inputs.length === 0) return [];
  const db = await getDb();
  const results = await db.transaction(async (tx) => {
    if (options?.fencing) {
      await assertJobOwnershipInTx(tx, options.fencing);
    }
    const batchResults: PersistResult[] = [];
    for (const item of inputs) {
      const persisted = await persistSingleProductInTx(tx, item);
      await refreshProductMetrics(item.organizationId, persisted.productId, tx);
      batchResults.push(persisted);
    }
    if (options?.onBeforeCommit) {
      await options.onBeforeCommit(tx);
    }
    return batchResults;
  });
  return results;
}

export interface RowProductLink {
  productId: string;
  explicitSku: string | null;
}

export interface PersistRowOutcomesInput {
  organizationId: string;
  projectId: string;
  fileId: string;
  jobId: string;
  outcomes: PersistedRowOutcomeRecord[];
  productLinksByAnchorRowId: Map<string, RowProductLink[]>;
}

/**
 * Idempotently persists 1:1 physical row outcomes and normalized 1:N row-to-product
 * links for PDF entity assembly.
 *
 * Concurrency ownership uses DB-generated monotonic `ingestion_jobs.job_revision`
 * (never wall-clock timestamps), so equal-timestamp jobs and out-of-order completions
 * cannot overwrite or delete newer job outcomes.
 */
const ROW_OUTCOME_BATCH_SIZE = 500;

export interface JsonbSanitizationResult {
  value: unknown;
  replacementCount: number;
}

/**
 * Recursively sanitizes JSON-compatible values before PostgreSQL JSONB binding:
 * - Replaces U+0000 in string values with U+FFFD while preserving all other Unicode.
 * - Rejects object keys containing U+0000 to avoid silent key collisions.
 */
export function sanitizeJsonbValue(input: unknown): JsonbSanitizationResult {
  let replacementCount = 0;

  const visit = (val: unknown): unknown => {
    if (typeof val === 'string') {
      if (!val.includes('\u0000')) return val;
      let count = 0;
      const sanitized = val.replace(/\u0000/g, () => {
        count++;
        return '\uFFFD';
      });
      replacementCount += count;
      return sanitized;
    }
    if (Array.isArray(val)) {
      return val.map((item) => visit(item));
    }
    if (val && typeof val === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(val as Record<string, unknown>)) {
        if (key.includes('\u0000')) {
          throw new Error('JSONB object key contains unsupported U+0000 character');
        }
        out[key] = visit(v);
      }
      return out;
    }
    return val;
  };

  return {
    value: visit(input),
    replacementCount,
  };
}

export async function persistRowOutcomes(
  input: PersistRowOutcomesInput,
  options?: PersistenceFencingOptions,
): Promise<number> {
  if (input.outcomes.length === 0) return 0;
  const db = await getDb();
  let totalNullReplacements = 0;

  const jobRow = await db.one<{ job_revision: string | number }>(
    'select job_revision from ingestion_jobs where id = $1 and organization_id = $2',
    [input.jobId, input.organizationId],
  );
  const jobRevision =
    jobRow?.job_revision != null
      ? String(jobRow.job_revision)
      : String(
          (await db.one<{ rev: string | number }>("select nextval('ingestion_job_revision_seq') as rev"))!.rev,
        );

  for (let start = 0; start < input.outcomes.length; start += ROW_OUTCOME_BATCH_SIZE) {
    const chunk = input.outcomes.slice(start, start + ROW_OUTCOME_BATCH_SIZE);
    const isLastChunk = start + ROW_OUTCOME_BATCH_SIZE >= input.outcomes.length;

    await db.transaction(async (tx) => {
      if (options?.fencing) {
        await assertJobOwnershipInTx(tx, options.fencing);
      }
      for (const o of chunk) {
        const links = o.anchorRowId ? (input.productLinksByAnchorRowId.get(o.anchorRowId) ?? []) : [];
        const primaryProductId = links.length === 1 ? links[0]!.productId : (links[0]?.productId ?? null);

        const sanitizedExplicitSkus = sanitizeJsonbValue(o.explicitSkus);
        const sanitizedRawCells = sanitizeJsonbValue(o.rawCells);
        const rawProvenance =
          sanitizedExplicitSkus.replacementCount > 0 && o.provenance && typeof o.provenance === 'object' && !Array.isArray(o.provenance)
            ? { ...o.provenance, flaggedIdentifierNullChar: true }
            : o.provenance;
        const sanitizedProvenance = sanitizeJsonbValue(rawProvenance);
        totalNullReplacements +=
          sanitizedExplicitSkus.replacementCount +
          sanitizedRawCells.replacementCount +
          sanitizedProvenance.replacementCount;

        const upserted = await tx.one<{ id: string }>(
          `insert into extraction_row_outcomes
             (organization_id, project_id, file_id, job_id, job_revision, product_id, extractor_version, row_content_hash,
              table_id, section_id, row_id, row_index, page, route, disposition, attribution, reason_code,
              explicit_skus, raw_cells, provenance)
           values ($1, $2, $3, $4, $5::bigint, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, $19::jsonb, $20::jsonb)
           on conflict (organization_id, file_id, row_id) do update set
             job_id = excluded.job_id,
             job_revision = excluded.job_revision,
             product_id = excluded.product_id,
             extractor_version = excluded.extractor_version,
             row_content_hash = excluded.row_content_hash,
             table_id = excluded.table_id,
             section_id = excluded.section_id,
             row_index = excluded.row_index,
             page = excluded.page,
             route = excluded.route,
             disposition = excluded.disposition,
             attribution = excluded.attribution,
             reason_code = excluded.reason_code,
             explicit_skus = excluded.explicit_skus,
             raw_cells = excluded.raw_cells,
             provenance = excluded.provenance,
             updated_at = now()
           where extraction_row_outcomes.job_revision <= excluded.job_revision
           returning id`,
          [
            input.organizationId,
            input.projectId,
            input.fileId,
            input.jobId,
            jobRevision,
            primaryProductId,
            o.extractorVersion,
            o.rowContentHash,
            o.tableId,
            o.sectionId,
            o.rowId,
            o.rowIndex,
            o.page,
            o.route,
            o.disposition,
            o.attribution,
            o.reasonCode,
            JSON.stringify(sanitizedExplicitSkus.value),
            JSON.stringify(sanitizedRawCells.value),
            JSON.stringify(sanitizedProvenance.value),
          ],
        );

        // Only update 1:N links if this job won the monotonic revision check
        if (upserted) {
          await tx.query(
            'delete from extraction_row_outcome_products where organization_id = $1 and row_outcome_id = $2',
            [input.organizationId, upserted.id],
          );
          for (const link of links) {
            await tx.query(
              `insert into extraction_row_outcome_products
                 (organization_id, file_id, row_outcome_id, product_id, explicit_sku, job_id)
               values ($1, $2, $3, $4, $5, $6)
               on conflict (organization_id, row_outcome_id, product_id) do nothing`,
              [input.organizationId, input.fileId, upserted.id, link.productId, link.explicitSku, input.jobId],
            );
          }
        }
      }

      if (isLastChunk) {
        // Purge stale row_ids from prior jobs / older extractor versions without touching newer concurrent jobs
        await tx.query(
          `delete from extraction_row_outcomes
            where organization_id = $1 and file_id = $2
              and (job_id is null or job_id <> $3)
              and job_revision <= $4::bigint`,
          [input.organizationId, input.fileId, input.jobId, jobRevision],
        );
        if (options?.onBeforeCommit) {
          await options.onBeforeCommit(tx);
        }
      }
    });
  }

  if (totalNullReplacements > 0) {
    console.warn(
      '[persistence.sanitized_null_chars]',
      JSON.stringify({
        jobId: input.jobId,
        fileId: input.fileId,
        replacementCount: totalNullReplacements,
      }),
    );
  }

  return input.outcomes.length;
}
