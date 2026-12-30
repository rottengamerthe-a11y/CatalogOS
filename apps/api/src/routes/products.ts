import type { FastifyInstance } from 'fastify';
import {
  ATTRIBUTE_BY_KEY,
  bulkProductSchema,
  mergeProductsSchema,
  productQuerySchema,
  resolveIssueSchema,
  reviewClaimSchema,
  updateProductSchema,
} from '@catalogos/shared';
import { getDb } from '../db/index.js';
import { requireAuth } from '../lib/context.js';
import { requirePermission } from '../lib/permissions.js';
import { badRequest, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { refreshProductMetrics, validateProduct } from '../services/ingestion.js';
import { parseValue } from '../services/extract/value.js';
import { buildConditionSignature } from '../services/persistence-consolidation.js';
import {
  categoryPath,
  dataQualitySummary,
  effectiveRequiredAttributes,
  loadApprovalReadinessMap,
  mergeProducts,
  resolveProductCategoryId,
} from '../services/pim.js';
import { mapJob } from './files.js';
import { loadProductForClassification, suggestForProduct, upsertSuggestion } from '../services/etim/classify.js';

/**
 * Evidence counters are correlated subqueries rather than a join so a product with
 * many claims still returns one row and the page size stays bounded.
 */
const EVIDENCE_SELECT = `,
  (select count(*)::int from product_sources s where s.product_id = p.id and s.evidence_status = 'verified') as evidence_verified,
  (select count(*)::int from product_sources s where s.product_id = p.id and s.evidence_status = 'unverified') as evidence_unverified,
  (select count(*)::int from product_sources s where s.product_id = p.id and s.evidence_status = 'conflict') as evidence_conflict,
  (select count(*)::int from product_sources s where s.product_id = p.id and s.evidence_status = 'approved') as evidence_approved,
  (select count(*)::int from product_sources s where s.product_id = p.id and s.evidence_status = 'rejected') as evidence_rejected,
  (select count(*)::int from validation_issues i where i.product_id = p.id and i.status = 'open' and i.rule_code = 'REQUIRED_FIELD') as missing_required,
  (exists (select 1 from validation_issues i where i.product_id = p.id and i.status = 'open' and i.rule_code in ('POTENTIAL_DUPLICATE', 'DUPLICATE_SKU'))) as potential_duplicate,
  (select coalesce(array_agg(distinct s.extraction_method), '{}') from product_sources s where s.product_id = p.id) as extraction_methods`;

function evidenceMethods(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  if (typeof value === 'string') {
    return value
      .replace(/^\{|\}$/g, '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

export function mapProduct(row: Record<string, unknown>) {
  const verified = Number(row.evidence_verified ?? 0);
  const unverified = Number(row.evidence_unverified ?? 0);
  const conflict = Number(row.evidence_conflict ?? 0);
  const approved = Number(row.evidence_approved ?? 0);
  const rejected = Number(row.evidence_rejected ?? 0);
  return {
    id: row.id as string,
    organizationId: row.organization_id as string,
    projectId: row.project_id as string,
    sku: row.sku as string,
    name: row.name as string,
    description: (row.description as string) ?? null,
    brand: (row.brand as string) ?? null,
    category: (row.category as string) ?? null,
    productFamily: (row.product_family as string) ?? null,
    nameResolutionStatus: (row.name_resolution_status as string) ?? 'source_name',
    categoryId: (row.category_id as string) ?? null,
    categoryPath: null,
    status: row.status as string,
    completeness: Number(row.completeness ?? 0),
    confidence: Number(row.confidence ?? 0),
    attributeCount: Number(row.attribute_count ?? 0),
    openIssues: Number(row.open_issues ?? 0),
    criticalIssues: Number(row.critical_issues ?? 0),
    classificationCode: (row.class_code as string) ?? null,
    classificationStatus: (row.classification_status as string) ?? null,
    evidence: {
      verified,
      unverified,
      conflict,
      approved,
      rejected,
      missing: Number(row.missing_required ?? 0),
      total: verified + unverified + conflict + approved + rejected,
      potentialDuplicate: Boolean(row.potential_duplicate),
      extractionMethods: evidenceMethods(row.extraction_methods),
    },
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
    approvedAt: row.approved_at ? new Date(row.approved_at as string).toISOString() : null,
  };
}

const SORT_COLUMNS: Record<string, string> = {
  sku: 'lower(p.sku)',
  name: 'lower(p.name)',
  category: 'lower(coalesce(p.category, \'\'))',
  status: 'p.status',
  completeness: 'p.completeness',
  updatedAt: 'p.updated_at',
  openIssues: 'open_issues',
};

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (m) => `\\${m}`);
}

export async function registerProductRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/projects/:id/products', async (request) => {
    const auth = requireAuth(request.auth);
    const { id: projectId } = request.params as { id: string };
    const q = productQuerySchema.parse(request.query);
    const db = await getDb();

    const where: string[] = ['p.organization_id = $1', 'p.project_id = $2'];
    const params: unknown[] = [auth.organizationId, projectId];

    if (q.search) {
      params.push(`%${escapeLike(q.search.trim())}%`);
      where.push(`(p.sku ilike $${params.length} or p.name ilike $${params.length} or p.description ilike $${params.length})`);
    }
    if (q.status) {
      params.push(q.status);
      where.push(`p.status = $${params.length}`);
    }
    if (q.category) {
      params.push(q.category);
      where.push(`p.category = $${params.length}`);
    }
    if (q.categoryId) {
      params.push(q.categoryId);
      where.push(`p.category_id = $${params.length}`);
    }
    if (q.productFamily) {
      params.push(q.productFamily);
      where.push(`p.product_family = $${params.length}`);
    }
    if (q.nameResolutionStatus) {
      params.push(q.nameResolutionStatus);
      where.push(`p.name_resolution_status = $${params.length}`);
    }
    if (q.issue === 'critical') {
      where.push(`exists (select 1 from validation_issues i where i.product_id = p.id and i.status = 'open' and i.severity = 'critical')`);
    } else if (q.issue === 'open') {
      where.push(`exists (select 1 from validation_issues i where i.product_id = p.id and i.status = 'open')`);
    } else if (q.issue === 'missing') {
      where.push(
        "exists (select 1 from validation_issues i where i.product_id = p.id and i.status = 'open' and i.rule_code in ('REQUIRED_FIELD', 'CATEGORY_REQUIRED_ATTRIBUTE'))",
      );
    }
    if (q.classification === 'missing') {
      where.push('not exists (select 1 from classification_mappings c where c.product_id = p.id)');
    } else if (q.classification === 'suggested') {
      where.push("exists (select 1 from classification_mappings c where c.product_id = p.id and c.status = 'suggested')");
    } else if (q.classification === 'approved') {
      where.push("exists (select 1 from classification_mappings c where c.product_id = p.id and c.status = 'approved')");
    }
    if (q.evidence && q.evidence !== 'all') {
      if (q.evidence === 'missing') {
        where.push(
          "exists (select 1 from validation_issues i where i.product_id = p.id and i.status = 'open' and i.rule_code in ('REQUIRED_FIELD', 'CATEGORY_REQUIRED_ATTRIBUTE'))",
        );
      } else {
        params.push(q.evidence);
        where.push(
          `exists (select 1 from product_sources s where s.product_id = p.id and s.evidence_status = $${params.length})`,
        );
      }
    }
    if (q.duplicate === 'potential') {
      where.push(
        "exists (select 1 from validation_issues i where i.product_id = p.id and i.status = 'open' and i.rule_code in ('POTENTIAL_DUPLICATE', 'DUPLICATE_SKU'))",
      );
    }

    const whereSql = where.join(' and ');
    const total = await db.one<{ n: number }>(`select count(*)::int as n from products p where ${whereSql}`, params);
    const sortColumn = SORT_COLUMNS[q.sort] ?? SORT_COLUMNS['updatedAt']!;
    const direction = q.direction === 'asc' ? 'asc' : 'desc';
    const offset = (q.page - 1) * q.pageSize;

    const rows = await db.query(
      `select p.*,
              c.class_code, c.status as classification_status,
              (select count(*) from product_attributes a where a.product_id = p.id and a.status <> 'rejected') as attribute_count,
              (select count(*) from validation_issues i where i.product_id = p.id and i.status = 'open') as open_issues,
              (select count(*) from validation_issues i where i.product_id = p.id and i.status = 'open' and i.severity = 'critical') as critical_issues
              ${EVIDENCE_SELECT}
         from products p
         left join classification_mappings c on c.product_id = p.id
        where ${whereSql}
        order by ${sortColumn} ${direction} nulls last, p.id
        limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, q.pageSize, offset],
    );

    const categories = await db.query<{ category: string }>(
      `select distinct category from products where organization_id = $1 and project_id = $2 and category is not null and category <> '' order by category`,
      [auth.organizationId, projectId],
    );
    const productFamilies = await db.query<{ product_family: string }>(
      `select distinct product_family from products where organization_id = $1 and project_id = $2 and product_family is not null and product_family <> '' order by product_family`,
      [auth.organizationId, projectId],
    );

    return {
      items: rows.map(mapProduct),
      total: total?.n ?? 0,
      page: q.page,
      pageSize: q.pageSize,
      categories: categories.map((c) => c.category),
      productFamilies: productFamilies.map((f) => f.product_family),
    };
  });

  app.get('/api/products/:id', async (request) => {
    const auth = requireAuth(request.auth);
    const { id } = request.params as { id: string };
    const db = await getDb();
    const row = await db.one(
      `select p.*,
              c.class_code, c.status as classification_status,
              (select count(*) from product_attributes a where a.product_id = p.id and a.status <> 'rejected') as attribute_count,
              (select count(*) from validation_issues i where i.product_id = p.id and i.status = 'open') as open_issues,
              (select count(*) from validation_issues i where i.product_id = p.id and i.status = 'open' and i.severity = 'critical') as critical_issues
              ${EVIDENCE_SELECT}
         from products p
         left join classification_mappings c on c.product_id = p.id
        where p.id = $1 and p.organization_id = $2`,
      [id, auth.organizationId],
    );
    if (!row) throw notFound('Product not found');

    const attributes = await db.query(
      `select a.*, s.locator, s.file_id, f.file_name
         from product_attributes a
         left join product_sources s on s.id = a.source_id
         left join uploaded_files f on f.id = s.file_id
        where a.product_id = $1 order by a.group_name, a.label`,
      [id],
    );
    const sources = await db.query(
      `select s.*, f.file_name from product_sources s
        join uploaded_files f on f.id = s.file_id
        where s.product_id = $1 order by s.created_at desc limit 500`,
      [id],
    );
    const issues = await db.query(
      `select i.*, u.full_name as resolved_by_name from validation_issues i
         left join users u on u.id = i.resolved_by
        where i.product_id = $1 order by
          case i.status when 'open' then 0 else 1 end,
          case i.severity when 'critical' then 0 when 'warning' then 1 else 2 end,
          i.created_at desc`,
      [id],
    );
    const classification = await db.one('select * from classification_mappings where product_id = $1', [id]);
    const history = await db.query(
      `select a.*, u.email as actor_email from audit_logs a left join users u on u.id = a.actor_id
        where a.organization_id = $1 and a.entity_type in ('product', 'classification') and a.entity_id = $2
        order by a.created_at desc limit 50`,
      [auth.organizationId, id],
    );
    // Records that may describe the same manufacturer product. They are surfaced for
    // review but never merged automatically.
    const duplicateCandidates = await db.query<{ id: string; sku: string; name: string; brand: string | null }>(
      `select id, sku, name, brand from products
        where organization_id = $1 and project_id = $2 and id <> $3
          and (($4 <> '' and lower(trim(sku)) = lower(trim($4)))
               or ($5 <> '' and lower(trim(name)) = lower(trim($5))))
        order by created_at asc limit 10`,
      [auth.organizationId, row.project_id, id, row.sku ?? '', row.name ?? ''],
    );

    const missing = (
      await effectiveRequiredAttributes(auth.organizationId, (row.category_id as string | null) ?? null)
    )
      .filter((requirement) => {
        const key = requirement.key;
        const value = (['sku', 'name', 'description', 'brand', 'category'] as const).includes(key as never)
          ? (row[key] as string | null)
          : (attributes.find((a) => a.key === key)?.value as string | undefined);
        return !value || String(value).trim() === '';
      })
      .map((requirement) => requirement.key);

    const resolvedPath = row.category_id
      ? await categoryPath(auth.organizationId, row.category_id as string)
      : null;

    return {
      ...mapProduct(row),
      categoryPath: resolvedPath,
      attributes: attributes.map((a) => ({
        id: a.id,
        productId: a.product_id,
        key: a.key,
        label: a.label,
        group: a.group_name,
        value: a.value,
        unit: a.unit,
        dataType: a.data_type,
        conditions: (a.conditions as Record<string, string> | null) ?? null,
        conditionSignature: (a.condition_signature as string) ?? '',
        confidence: Number(a.confidence),
        status: a.status,
        sourceId: a.source_id,
        rawValue: (a.raw_value as string) ?? null,
        sourceContext: (a.source_context as string) ?? null,
        extractionMethod: (a.extraction_method as string) ?? 'deterministic',
        provider: (a.provider as string) ?? null,
        evidenceStatus: (a.evidence_status as string) ?? 'unverified',
        valueSource: (a.value_source as string) ?? 'evidence',
        manualValue: (a.manual_value as string) ?? null,
        manualEditedBy: (a.manual_edited_by as string) ?? null,
        manualEditedAt: a.manual_edited_at ? new Date(a.manual_edited_at as string).toISOString() : null,
        sourceFileName: a.file_name ?? null,
        sourceLocator: a.locator ?? null,
        updatedAt: new Date(a.updated_at as string).toISOString(),
      })),
      sources: sources.map((s) => ({
        id: s.id,
        productId: s.product_id,
        fileId: s.file_id,
        fileName: s.file_name,
        locator: s.locator,
        rawValue: s.raw_value,
        normalizedValue: (s.normalized_value as string) ?? null,
        unit: (s.unit as string) ?? null,
        field: s.field,
        fieldLabel: (s.field_label as string) ?? null,
        sourceContext: (s.source_context as string) ?? null,
        extractionMethod: (s.extraction_method as string) ?? 'deterministic',
        provider: (s.provider as string) ?? null,
        conditionSignature: (s.condition_signature as string) ?? '',
        evidenceStatus: (s.evidence_status as string) ?? 'unverified',
        jobId: (s.job_id as string) ?? null,
        confidence: Number(s.confidence),
        reviewedBy: (s.reviewed_by as string) ?? null,
        reviewedAt: s.reviewed_at ? new Date(s.reviewed_at as string).toISOString() : null,
        createdAt: new Date(s.created_at as string).toISOString(),
        updatedAt: new Date((s.updated_at ?? s.created_at) as string).toISOString(),
      })),
      issues: issues.map(mapIssue),
      classification: classification ? mapClassification(classification) : null,
      history: history.map((h) => ({
        id: h.id,
        organizationId: h.organization_id,
        actorId: h.actor_id,
        actorEmail: h.actor_email,
        action: h.action,
        entityType: h.entity_type,
        entityId: h.entity_id,
        metadata: h.metadata,
        createdAt: new Date(h.created_at as string).toISOString(),
      })),
      missingRequired: missing,
      duplicateCandidates,
      allowedAttributes: Object.values(ATTRIBUTE_BY_KEY).map((d) => ({
        key: d.key,
        label: d.label,
        group: d.group,
        unit: d.unit,
        dataType: d.dataType,
      })),
    };
  });

  app.patch('/api/products/:id', async (request) => {
    const auth = requirePermission(request.auth, 'products:write');
    const { id } = request.params as { id: string };
    if (
      request.body !== null &&
      typeof request.body === 'object' &&
      'nameResolutionStatus' in request.body &&
      (request.body as Record<string, unknown>).nameResolutionStatus !== undefined
    ) {
      throw badRequest('nameResolutionStatus is server-managed and cannot be set directly');
    }
    const input = updateProductSchema.parse(request.body);
    const trimmedName = input.name !== undefined ? input.name.trim() : undefined;
    if (input.name !== undefined && !trimmedName) {
      throw badRequest('Product name cannot be empty');
    }
    const db = await getDb();
    const product = await db.one('select * from products where id = $1 and organization_id = $2', [
      id,
      auth.organizationId,
    ]);
    if (!product) throw notFound('Product not found');

    // Internal support accounts may prepare non-approved records, but they must not
    // alter published customer data (even while leaving the status untouched).
    if (auth.isInternal && product.status === 'approved') {
      throw forbidden(
        'Internal support accounts cannot change approved customer data. Create an onboarding note or ask the customer to make the change.',
      );
    }

    let nextCategoryId = (product.category_id as string | null) ?? null;
    let nextCategory = (product.category as string | null) ?? null;
    if (input.categoryId !== undefined) {
      if (input.categoryId) {
        const category = await db.one<{ id: string; name: string }>(
          'select id, name from product_categories where id = $1 and organization_id = $2',
          [input.categoryId, auth.organizationId],
        );
        if (!category) throw notFound('Category not found');
        nextCategoryId = category.id;
        if (input.category === undefined) nextCategory = category.name;
      } else {
        nextCategoryId = null;
        if (input.category === undefined) nextCategory = null;
      }
    } else if (input.category !== undefined) {
      nextCategory = input.category;
      nextCategoryId = input.category
        ? await resolveProductCategoryId(auth.organizationId, null, input.category)
        : null;
    }

    const currentName = (product.name as string) ?? '';
    const currentResolutionStatus = (product.name_resolution_status as string | null) ?? 'source_name';
    const nameChanged = trimmedName !== undefined && trimmedName !== currentName.trim();
    const next = {
      sku: input.sku ?? (product.sku as string),
      name: trimmedName ?? currentName,
      description: input.description !== undefined ? input.description : (product.description as string | null),
      brand: input.brand !== undefined ? input.brand : (product.brand as string | null),
      category: nextCategory,
      productFamily:
        input.productFamily !== undefined
          ? (input.productFamily?.trim() || null)
          : ((product.product_family as string | null) ?? null),
      nameResolutionStatus: nameChanged ? 'manual' : currentResolutionStatus,
      categoryId: nextCategoryId,
      status: input.status ?? (product.status as string),
    };
    if (
      next.status !== product.status &&
      (next.status === 'approved' || next.status === 'rejected')
    ) {
      // Publishing/rejecting is a separate capability from editing. Editors and
      // admins hold both; internal specialists deliberately do not.
      requirePermission(request.auth, 'products:review');
    }

    // Internal specialists never auto-approve individual attribute values.
    const attributeStatus = auth.isInternal ? 'suggested' : 'approved';
    const manualEvidenceStatus = auth.isInternal ? 'unverified' : 'approved';

    const updatedAttributes: Array<{
      id: string;
      key: string;
      conditionSignature: string;
      conditions: Record<string, string | null | undefined> | null;
      value: string;
      unit: string | null;
    }> = [];

    await db.transaction(async (tx) => {
      await tx.query(
        `update products set sku = $1, name = $2, description = $3, brand = $4, category = $5, category_id = $6,
                product_family = $10, name_resolution_status = $11,
                status = $7,
                approved_by = case when $7 = 'approved' and approved_at is null then $8 else approved_by end,
                approved_at = case when $7 = 'approved' and approved_at is null then now() else approved_at end
          where id = $9`,
        [
          next.sku,
          next.name,
          next.description,
          next.brand,
          next.category,
          next.categoryId,
          next.status,
          auth.userId,
          id,
          next.productFamily,
          next.nameResolutionStatus,
        ],
      );

      const seenTargetIds = new Set<string>();
      const seenKeyConds = new Set<string>();

      for (const attribute of input.attributes ?? []) {
        const def = ATTRIBUTE_BY_KEY[attribute.key];
        if (!def) throw badRequest(`Unknown attribute "${attribute.key}"`);

        let targetId: string | null = null;
        let targetCondSig = '';
        let targetConditions = attribute.conditions ?? null;

        if (attribute.id) {
          const byId = await tx.one<{
            id: string;
            key: string;
            condition_signature: string;
            conditions: Record<string, string | null | undefined> | null;
          }>(
            'select id, key, condition_signature, conditions from product_attributes where id = $1 and product_id = $2 and organization_id = $3',
            [attribute.id, id, auth.organizationId],
          );
          if (!byId) throw notFound(`Attribute "${attribute.id}" not found on this product`);
          if (byId.key !== attribute.key) {
            throw badRequest(`Attribute key "${attribute.key}" does not match attribute "${attribute.id}"`);
          }
          if (attribute.conditionSignature !== undefined && attribute.conditionSignature !== byId.condition_signature) {
            throw badRequest(`Attribute conditionSignature does not match attribute "${attribute.id}"`);
          }
          if (attribute.conditions !== undefined) {
            const expectedSig = buildConditionSignature(attribute.conditions);
            if (expectedSig !== byId.condition_signature) {
              throw badRequest(`Attribute conditions do not match attribute "${attribute.id}"`);
            }
          }
          targetId = byId.id;
          targetCondSig = byId.condition_signature ?? '';
          targetConditions = byId.conditions ?? targetConditions;
        } else if (attribute.conditionSignature !== undefined || attribute.conditions !== undefined) {
          targetCondSig =
            attribute.conditionSignature !== undefined
              ? attribute.conditionSignature
              : buildConditionSignature(attribute.conditions);
          const byKeyCond = await tx.one<{ id: string }>(
            'select id from product_attributes where product_id = $1 and organization_id = $2 and key = $3 and condition_signature = $4',
            [id, auth.organizationId, attribute.key, targetCondSig],
          );
          targetId = byKeyCond?.id ?? null;
        } else {
          const matches = await tx.query<{
            id: string;
            condition_signature: string;
            conditions: Record<string, string | null | undefined> | null;
          }>(
            'select id, condition_signature, conditions from product_attributes where product_id = $1 and organization_id = $2 and key = $3',
            [id, auth.organizationId, attribute.key],
          );
          if (matches.length > 1) {
            throw badRequest(
              `Multiple condition-scoped attributes exist for "${attribute.key}"; specify attribute id or conditionSignature`,
            );
          }
          if (matches.length === 1) {
            targetId = matches[0]!.id;
            targetCondSig = matches[0]!.condition_signature ?? '';
            targetConditions = matches[0]!.conditions ?? null;
          }
        }

        const keyCondToken = `${attribute.key}\u001f${targetCondSig}`;
        if ((targetId && seenTargetIds.has(targetId)) || seenKeyConds.has(keyCondToken)) {
          throw badRequest(`Duplicate attribute target "${attribute.key}" (${targetCondSig || 'default'}) in request`);
        }
        if (targetId) seenTargetIds.add(targetId);
        seenKeyConds.add(keyCondToken);

        const nextUnit = attribute.unit ?? def.unit;
        if (targetId) {
          // A manual edit changes the canonical value but keeps the original claim
          // link (`source_id`), raw value and context for traceability.
          await tx.query(
            `update product_attributes
                set value = $1, unit = $2, status = $3, confidence = 1,
                    value_source = 'manual', manual_value = $1, manual_edited_by = $4,
                    manual_edited_at = now(), evidence_status = $5
              where id = $6`,
            [attribute.value, nextUnit, attributeStatus, auth.userId, manualEvidenceStatus, targetId],
          );
          updatedAttributes.push({
            id: targetId,
            key: attribute.key,
            conditionSignature: targetCondSig,
            conditions: targetConditions,
            value: attribute.value,
            unit: nextUnit,
          });
        } else {
          const inserted = await tx.one<{ id: string }>(
            `insert into product_attributes
               (organization_id, product_id, key, label, group_name, value, unit, data_type, confidence, status,
                value_source, manual_value, manual_edited_by, manual_edited_at, extraction_method, evidence_status,
                conditions, condition_signature)
             values ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9, 'manual', $6, $10, now(), 'manual', $11, $12::jsonb, $13)
             returning id`,
            [
              auth.organizationId,
              id,
              attribute.key,
              def.label,
              def.group,
              attribute.value,
              nextUnit,
              def.dataType,
              attributeStatus,
              auth.userId,
              manualEvidenceStatus,
              targetConditions ? JSON.stringify(targetConditions) : null,
              targetCondSig,
            ],
          );
          updatedAttributes.push({
            id: inserted!.id,
            key: attribute.key,
            conditionSignature: targetCondSig,
            conditions: targetConditions,
            value: attribute.value,
            unit: nextUnit,
          });
        }
      }

      if (next.status === 'approved' && product.status !== 'approved') {
        const readiness = await loadApprovalReadinessMap(auth.organizationId, [id], tx);
        const blockers = readiness.get(id)?.blockers ?? [];
        if (blockers.length > 0) {
          throw unprocessable(blockers.map((b) => b.message).join(' '), { blockers });
        }
      }

      if (input.status === 'approved' && !auth.isInternal) {
        await tx.query(
          "update product_attributes set status = 'approved' where product_id = $1 and status <> 'rejected'",
          [id],
        );
      }
    });

    await refreshProductMetrics(auth.organizationId, id);
    if (
      input.sku !== undefined ||
      input.name !== undefined ||
      input.category !== undefined ||
      input.categoryId !== undefined ||
      input.attributes
    ) {
      await validateProduct(auth.organizationId, id);
    }
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: input.status === 'approved' ? 'product.approved' : 'product.updated',
      entityType: 'product',
      entityId: id,
      metadata: {
        fields: Object.keys(input),
        sku: next.sku,
        manualAttributes: (input.attributes ?? []).map((attribute) => attribute.key),
        updatedAttributeIds: updatedAttributes.map((a) => a.id),
        categoryId: next.categoryId,
        productFamily: next.productFamily,
        nameResolutionStatus: next.nameResolutionStatus,
        ...(nameChanged
          ? { previousName: currentName, previousNameResolutionStatus: currentResolutionStatus }
          : {}),
        ...(input.productFamily !== undefined
          ? { previousProductFamily: (product.product_family as string | null) ?? null }
          : {}),
      },
    });

    return { ok: true, updatedAttributes };
  });

  app.post('/api/products/bulk', async (request) => {
    const input = bulkProductSchema.parse(request.body);
    const actionPermission =
      input.action === 'delete'
        ? 'products:delete'
        : input.action === 'approve' || input.action === 'reject'
          ? 'products:review'
          : 'products:write';
    const auth = requirePermission(request.auth, actionPermission);
    const db = await getDb();

    const ids = input.productIds;
    const owned = await db.query<{ id: string; sku: string; status: string }>(
      'select id, sku, status from products where organization_id = $1 and id = any($2::uuid[])',
      [auth.organizationId, ids],
    );
    const allowed = owned.map((p) => p.id);
    if (allowed.length === 0) throw notFound('No matching products were found in this workspace');

    // Editing an approved record in bulk is the same silent mutation as a single PATCH.
    if (auth.isInternal && (input.action === 'set_category' || input.action === 'set_brand')) {
      const approvedCount = owned.filter((p) => p.status === 'approved').length;
      if (approvedCount > 0) {
        throw forbidden(
          'Internal support accounts cannot change approved customer data in bulk. Create an onboarding note or ask the customer to make the change.',
        );
      }
    }

    if (input.action === 'approve') {
      const readiness = await loadApprovalReadinessMap(auth.organizationId, allowed);
      const blocked = allowed
        .map((productId) => {
          const entry = readiness.get(productId);
          return entry && entry.blockers.length > 0
            ? { productId, sku: entry.sku, blockers: entry.blockers }
            : null;
        })
        .filter((entry): entry is { productId: string; sku: string; blockers: NonNullable<typeof entry>['blockers'] } => Boolean(entry));
      if (blocked.length > 0) {
        throw unprocessable(
          `${blocked.length} selected product${blocked.length === 1 ? '' : 's'} cannot be approved until export-blocking issues and unverified evidence are resolved.`,
          { blockers: blocked },
        );
      }
      await db.query(
        `update products set status = 'approved', approved_by = $1, approved_at = now() where id = any($2::uuid[])`,
        [auth.userId, allowed],
      );
      await db.query(
        "update product_attributes set status = 'approved' where product_id = any($1::uuid[]) and status <> 'rejected'",
        [allowed],
      );
    } else if (input.action === 'reject') {
      await db.query(
        `update products set status = 'rejected', approved_by = $1, approved_at = now() where id = any($2::uuid[])`,
        [auth.userId, allowed],
      );
    } else if (input.action === 'set_category' || input.action === 'set_brand') {
      if (input.action === 'set_brand') {
        if (!input.value) throw badRequest('A value is required for this bulk action');
        await db.query('update products set brand = $1 where id = any($2::uuid[])', [input.value, allowed]);
      } else if (input.categoryId) {
        const category = await db.one<{ id: string; name: string }>(
          'select id, name from product_categories where id = $1 and organization_id = $2',
          [input.categoryId, auth.organizationId],
        );
        if (!category) throw notFound('Category not found');
        await db.query('update products set category = $1, category_id = $2 where id = any($3::uuid[])', [
          input.value?.trim() || category.name,
          category.id,
          allowed,
        ]);
      } else {
        if (!input.value) throw badRequest('A value is required for this bulk action');
        const resolved = await resolveProductCategoryId(auth.organizationId, null, input.value);
        await db.query('update products set category = $1, category_id = $2 where id = any($3::uuid[])', [
          input.value,
          resolved,
          allowed,
        ]);
      }
    } else if (input.action === 'delete') {
      await db.query('delete from products where id = any($1::uuid[])', [allowed]);
    }

    if (input.action !== 'delete') {
      for (const id of allowed) {
        if (input.action === 'set_category' || input.action === 'set_brand') {
          await validateProduct(auth.organizationId, id);
        } else {
          await refreshProductMetrics(auth.organizationId, id);
        }
      }
    }

    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: `product.bulk_${input.action}`,
      entityType: 'product',
      entityId: null,
      metadata: { count: allowed.length, value: input.value ?? null },
    });

    return { updated: allowed.length, skipped: ids.length - allowed.length };
  });

  /**
   * Candidate duplicates for a product. This is read-only: nothing is merged until
   * an authenticated user confirms a canonical record through POST /api/products/merge.
   */
  app.get('/api/products/:id/duplicates', async (request) => {
    const auth = requireAuth(request.auth);
    const { id } = request.params as { id: string };
    const db = await getDb();
    const product = await db.one<{ id: string; project_id: string; sku: string; name: string }>(
      'select id, project_id, sku, name from products where id = $1 and organization_id = $2',
      [id, auth.organizationId],
    );
    if (!product) throw notFound('Product not found');

    const rows = await db.query<{
      id: string;
      sku: string;
      name: string;
      brand: string | null;
      category: string | null;
      status: string;
      completeness: number | string;
      attribute_count: number;
      source_count: number;
      conflict_count: number;
    }>(
      `select p.id, p.sku, p.name, p.brand, p.category, p.status, p.completeness,
              (select count(*)::int from product_attributes a where a.product_id = p.id and a.status <> 'rejected') as attribute_count,
              (select count(*)::int from product_sources s where s.product_id = p.id) as source_count,
              (select count(*)::int from product_sources s where s.product_id = p.id and s.evidence_status = 'conflict') as conflict_count
         from products p
        where p.organization_id = $1 and p.project_id = $2 and p.id <> $3
          and (
            ($4 <> '' and lower(trim(p.sku)) = lower(trim($4)))
            or ($5 <> '' and lower(trim(p.name)) = lower(trim($5)))
            or exists (
              select 1
                from product_attributes a1
                join product_attributes a2 on a2.key = a1.key and a2.product_id = p.id
               where a1.product_id = $3 and a1.key = 'ean' and a1.status <> 'rejected'
                 and a2.status <> 'rejected' and btrim(a1.value) <> ''
                 and lower(btrim(a2.value)) = lower(btrim(a1.value))
            )
          )
        order by p.created_at asc limit 10`,
      [auth.organizationId, product.project_id, id, product.sku ?? '', product.name ?? ''],
    );

    const items = [];
    for (const row of rows) {
      const attributes = await db.query(
        `select a.*, s.locator, s.file_id, f.file_name
           from product_attributes a
           left join product_sources s on s.id = a.source_id
           left join uploaded_files f on f.id = s.file_id
          where a.product_id = $1 and a.status <> 'rejected'
          order by a.group_name, a.label`,
        [row.id],
      );
      const sources = await db.query(
        `select s.*, f.file_name from product_sources s
           join uploaded_files f on f.id = s.file_id
          where s.product_id = $1 order by s.created_at desc limit 50`,
        [row.id],
      );
      const candidateEan = String(attributes.find((a) => a.key === 'ean')?.value ?? '');
      const currentEan = String(
        (
          await db.one<{ value: string }>(
            "select value from product_attributes where product_id = $1 and key = 'ean' and status <> 'rejected' limit 1",
            [id],
          )
        )?.value ?? '',
      );
      const matchingIdentifiers: string[] = [];
      if (product.sku && row.sku && product.sku.trim().toLowerCase() === row.sku.trim().toLowerCase()) {
        matchingIdentifiers.push('sku');
      }
      if (product.name && row.name && product.name.trim().toLowerCase() === row.name.trim().toLowerCase()) {
        matchingIdentifiers.push('name');
      }
      if (currentEan && candidateEan && currentEan.trim().toLowerCase() === candidateEan.trim().toLowerCase()) {
        matchingIdentifiers.push('ean');
      }
      items.push({
        id: row.id,
        sku: row.sku,
        name: row.name,
        brand: row.brand,
        category: row.category,
        status: row.status,
        completeness: Number(row.completeness),
        attributeCount: Number(row.attribute_count),
        sourceCount: Number(row.source_count),
        conflictCount: Number(row.conflict_count),
        matchingIdentifiers,
        attributes: attributes.map((a) => ({
          id: a.id,
          productId: a.product_id,
          key: a.key,
          label: a.label,
          group: a.group_name,
          value: a.value,
          unit: a.unit,
          dataType: a.data_type,
          confidence: Number(a.confidence),
          status: a.status,
          sourceId: a.source_id,
          rawValue: a.raw_value ?? null,
          sourceContext: a.source_context ?? null,
          extractionMethod: a.extraction_method ?? 'deterministic',
          provider: a.provider ?? null,
          evidenceStatus: a.evidence_status ?? 'unverified',
          valueSource: a.value_source ?? 'evidence',
          manualValue: a.manual_value ?? null,
          manualEditedBy: a.manual_edited_by ?? null,
          manualEditedAt: a.manual_edited_at ? new Date(a.manual_edited_at as string).toISOString() : null,
          sourceFileName: a.file_name ?? null,
          sourceLocator: a.locator ?? null,
          updatedAt: new Date(a.updated_at as string).toISOString(),
        })),
        sources: sources.map((s) => ({
          id: s.id,
          productId: s.product_id,
          fileId: s.file_id,
          fileName: s.file_name,
          locator: s.locator,
          rawValue: s.raw_value,
          normalizedValue: s.normalized_value ?? null,
          unit: s.unit ?? null,
          field: s.field,
          fieldLabel: s.field_label ?? null,
          sourceContext: s.source_context ?? null,
          extractionMethod: s.extraction_method ?? 'deterministic',
          provider: s.provider ?? null,
          evidenceStatus: s.evidence_status ?? 'unverified',
          jobId: s.job_id ?? null,
          confidence: Number(s.confidence),
          reviewedBy: s.reviewed_by ?? null,
          reviewedAt: s.reviewed_at ? new Date(s.reviewed_at as string).toISOString() : null,
          createdAt: new Date(s.created_at as string).toISOString(),
          updatedAt: new Date((s.updated_at ?? s.created_at) as string).toISOString(),
        })),
      });
    }
    return { items };
  });

  /**
   * Merge confirmed duplicates. Destructive capabilities (`products:delete`) are
   * required because the duplicate rows are removed after their evidence moves.
   */
  app.post('/api/products/merge', async (request) => {
    const auth = requirePermission(request.auth, 'products:write');
    requirePermission(request.auth, 'products:delete');
    const input = mergeProductsSchema.parse(request.body);
    const result = await mergeProducts({
      organizationId: auth.organizationId,
      userId: auth.userId,
      canonicalProductId: input.canonicalProductId,
      duplicateProductIds: input.duplicateProductIds,
    });
    await validateProduct(auth.organizationId, result.canonicalProductId);
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'product.merged',
      entityType: 'product',
      entityId: result.canonicalProductId,
      metadata: {
        mergedProductIds: input.duplicateProductIds,
        mergeEventIds: result.mergeEventIds,
        movedClaims: result.movedClaims,
        movedAttributes: result.movedAttributes,
        conflicts: result.conflicts,
      },
    });
    return result;
  });

  /**
   * Review one evidence claim.
   *
   * Approving evidence is a publishing decision (`products:review`). Copying the
   * claim into the canonical record also mutates catalogue data (`products:write`).
   * Reviewers keep `issues:resolve` but cannot publish, so they cannot use this route.
   */
  app.patch('/api/products/:id/sources/:sourceId', async (request) => {
    const auth = requirePermission(request.auth, 'products:review');
    const { id, sourceId } = request.params as { id: string; sourceId: string };
    const input = reviewClaimSchema.parse(request.body);
    if (input.applyToProduct) requirePermission(request.auth, 'products:write');
    const db = await getDb();

    const source = await db.one<{
      id: string;
      field: string | null;
      raw_value: string | null;
      normalized_value: string | null;
      unit: string | null;
      source_context: string | null;
      extraction_method: string;
      provider: string | null;
      condition_signature: string | null;
    }>(
      `select id, field, raw_value, normalized_value, unit, source_context, extraction_method, provider, condition_signature
         from product_sources where id = $1 and product_id = $2 and organization_id = $3`,
      [sourceId, id, auth.organizationId],
    );
    if (!source) throw notFound('Evidence claim not found');
    const product = await db.one<Record<string, unknown>>(
      'select * from products where id = $1 and organization_id = $2',
      [id, auth.organizationId],
    );
    if (!product) throw notFound('Product not found');

    const trimmed = input.value?.trim();
    const appliedValue = trimmed || source.normalized_value || source.raw_value;

    await db.transaction(async (tx) => {
      await tx.query(
        `update product_sources
            set evidence_status = $1,
                reviewed_by = $2,
                reviewed_at = now(),
                normalized_value = coalesce($3, normalized_value),
                unit = coalesce($4, unit)
          where id = $5`,
        [input.status, auth.userId, trimmed ?? null, input.unit ?? null, sourceId],
      );

      if (input.status !== 'approved' || !input.applyToProduct || !source.field || !appliedValue) return;

      const coreFields = ['sku', 'name', 'description', 'brand', 'category', 'product_family'];
      if (coreFields.includes(source.field)) {
        await tx.query(`update products set ${source.field} = $1 where id = $2`, [appliedValue, id]);
        return;
      }

      const def = ATTRIBUTE_BY_KEY[source.field];
      if (!def) return;
      if (source.condition_signature === null) {
        throw badRequest('Source claim has an unknown (null) condition signature and cannot be applied unambiguously');
      }
      let finalAttributeValue = appliedValue;
      let unit = input.unit ?? source.unit ?? def.unit;
      if (!trimmed && !source.normalized_value && source.raw_value) {
        const parsed = parseValue(def, source.raw_value);
        if (!parsed.value || (def.dataType === 'number' && !Number.isFinite(Number(parsed.value)))) {
          throw badRequest(
            `Source claim raw value "${source.raw_value}" cannot be normalized to a valid ${def.label} value.`,
          );
        }
        finalAttributeValue = parsed.value;
        unit = input.unit ?? parsed.unit ?? source.unit ?? def.unit;
      }
      const condSig = source.condition_signature;
      const existing = await tx.one<{ id: string }>(
        'select id from product_attributes where product_id = $1 and key = $2 and condition_signature = $3',
        [id, source.field, condSig],
      );
      if (existing) {
        await tx.query(
          `update product_attributes
              set value = $1, unit = $2, status = 'approved', confidence = 1, source_id = $3,
                  raw_value = coalesce(raw_value, $4), source_context = coalesce(source_context, $5),
                  extraction_method = $6, provider = coalesce($7, provider), evidence_status = 'approved',
                  value_source = 'evidence', manual_value = null, manual_edited_by = null, manual_edited_at = null
            where id = $8`,
          [
            finalAttributeValue,
            unit,
            sourceId,
            source.raw_value,
            source.source_context,
            source.extraction_method,
            source.provider,
            existing.id,
          ],
        );
      } else {
        await tx.query(
          `insert into product_attributes
             (organization_id, product_id, key, label, group_name, value, unit, data_type, confidence, status, source_id,
              raw_value, source_context, extraction_method, provider, evidence_status, condition_signature)
           values ($1, $2, $3, $4, $5, $6, $7, $8, 1, 'approved', $9, $10, $11, $12, $13, 'approved', $14)`,
          [
            auth.organizationId,
            id,
            source.field,
            def.label,
            def.group,
            finalAttributeValue,
            unit,
            def.dataType,
            sourceId,
            source.raw_value,
            source.source_context,
            source.extraction_method,
            source.provider,
            condSig,
          ],
        );
      }
    });

    await refreshProductMetrics(auth.organizationId, id);
    if (input.applyToProduct) await validateProduct(auth.organizationId, id);
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: `product.claim_${input.status}`,
      entityType: 'product',
      entityId: id,
      metadata: {
        sourceId,
        field: source.field,
        applied: Boolean(input.applyToProduct),
      },
    });

    return { ok: true, applied: Boolean(input.applyToProduct) };
  });

  /**
   * Verifies an extracted attribute against its supporting source evidence without
   * rewriting value_source to 'manual' or altering the extracted raw provenance.
   */
  app.post('/api/products/:id/attributes/:attributeId/verify', async (request) => {
    const auth = requirePermission(request.auth, 'products:review');
    const { id, attributeId } = request.params as { id: string; attributeId: string };
    const db = await getDb();

    const product = await db.one<{ id: string; status: string }>(
      'select id, status from products where id = $1 and organization_id = $2',
      [id, auth.organizationId],
    );
    if (!product) throw notFound('Product not found');
    if (auth.isInternal && product.status === 'approved') {
      throw forbidden(
        'Internal support accounts cannot change approved customer data. Create an onboarding note or ask the customer to make the change.',
      );
    }

    const attribute = await db.one<{
      id: string;
      key: string;
      condition_signature: string;
      status: string;
      evidence_status: string;
      value_source: string;
      source_id: string | null;
    }>(
      `select id, key, coalesce(condition_signature, '') as condition_signature, status, evidence_status, value_source, source_id
         from product_attributes
        where id = $1 and product_id = $2 and organization_id = $3`,
      [attributeId, id, auth.organizationId],
    );
    if (!attribute) throw notFound('Attribute not found');
    if (attribute.status === 'rejected') {
      throw badRequest('Rejected attributes cannot be verified');
    }

    const conflictRow = await db.one<{ id: string }>(
      `select id from product_sources
        where product_id = $1 and organization_id = $2 and field = $3
          and coalesce(condition_signature, '') = $4 and evidence_status = 'conflict'
        limit 1`,
      [id, auth.organizationId, attribute.key, attribute.condition_signature],
    );
    if (conflictRow) {
      throw unprocessable('Resolve conflicting source claims before verifying this attribute.');
    }

    let hasVerifiedSupport = attribute.value_source === 'manual';
    if (!hasVerifiedSupport && attribute.source_id) {
      const src = await db.one<{ evidence_status: string }>(
        'select evidence_status from product_sources where id = $1 and product_id = $2 and organization_id = $3',
        [attribute.source_id, id, auth.organizationId],
      );
      if (src && (src.evidence_status === 'verified' || src.evidence_status === 'approved')) {
        hasVerifiedSupport = true;
      }
    }
    if (!hasVerifiedSupport) {
      const matchingSrc = await db.one<{ id: string }>(
        `select id from product_sources
          where product_id = $1 and organization_id = $2 and field = $3
            and coalesce(condition_signature, '') = $4 and evidence_status in ('verified', 'approved')
          limit 1`,
        [id, auth.organizationId, attribute.key, attribute.condition_signature],
      );
      if (matchingSrc) hasVerifiedSupport = true;
    }

    if (!hasVerifiedSupport) {
      throw unprocessable('Attribute has no verified supporting source claim to confirm.');
    }

    await db.query(
      `update product_attributes
          set evidence_status = 'approved',
              status = $1
        where id = $2 and product_id = $3 and organization_id = $4`,
      [auth.isInternal ? 'suggested' : 'approved', attributeId, id, auth.organizationId],
    );
    await refreshProductMetrics(auth.organizationId, id);
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'product.attribute_verified',
      entityType: 'product',
      entityId: id,
      metadata: {
        attributeId,
        key: attribute.key,
        conditionSignature: attribute.condition_signature,
        valueSource: attribute.value_source,
      },
    });

    return { ok: true };
  });

  app.patch('/api/issues/:id', async (request) => {
    const auth = requirePermission(request.auth, 'issues:resolve');
    const { id } = request.params as { id: string };
    const input = resolveIssueSchema.parse(request.body);
    // Applying a suggested correction mutates product data, so it needs write access.
    if (input.applyCorrection) requirePermission(request.auth, 'products:write');
    const db = await getDb();
    const issue = await db.one<{
      id: string;
      product_id: string;
      field: string | null;
      suggestion: string | null;
      status: string;
      rule_code: string;
      source_id: string | null;
    }>('select * from validation_issues where id = $1 and organization_id = $2', [id, auth.organizationId]);
    if (!issue) throw notFound('Validation issue not found');

    const product = await db.one<{ status: string }>(
      'select status from products where id = $1 and organization_id = $2',
      [issue.product_id, auth.organizationId],
    );

    let applied = false;
    if (input.status === 'approved' && input.applyCorrection && issue.suggestion && issue.field) {
      // An applied correction changes customer-facing data. Internal support must not
      // do that to an already-approved record, nor approve an attribute on its behalf.
      if (auth.isInternal && product?.status === 'approved') {
        throw forbidden(
          'Internal support accounts cannot change approved customer data. Create an onboarding note or ask the customer to make the change.',
        );
      }

      const coreFields = ['sku', 'name', 'description', 'brand', 'category'];
      if (coreFields.includes(issue.field)) {
        await db.query(`update products set ${issue.field} = $1 where id = $2`, [issue.suggestion, issue.product_id]);
        applied = true;
      } else {
        let targetAttribute: { id: string; unit: string | null } | null = null;
        let verifiedSourceSupported = false;
        if (issue.source_id) {
          const issueSource = await db.one<{
            condition_signature: string | null;
            evidence_status: string;
            normalized_value: string | null;
            raw_value: string;
            unit: string | null;
          }>(
            'select condition_signature, evidence_status, normalized_value, raw_value, unit from product_sources where id = $1 and organization_id = $2',
            [issue.source_id, auth.organizationId],
          );
          if (issueSource?.condition_signature === null) {
            throw badRequest('Issue source claim has an unknown (null) condition signature');
          }
          const condSig = issueSource?.condition_signature ?? '';
          targetAttribute = await db.one<{ id: string; unit: string | null }>(
            'select id, unit from product_attributes where product_id = $1 and key = $2 and condition_signature = $3',
            [issue.product_id, issue.field, condSig],
          );
          if (
            issueSource &&
            (issueSource.evidence_status === 'verified' || issueSource.evidence_status === 'approved') &&
            (issue.suggestion === (issueSource.normalized_value ?? issueSource.raw_value) ||
              issue.suggestion === issueSource.unit)
          ) {
            verifiedSourceSupported = true;
          }
        } else {
          const matches = await db.query<{ id: string; unit: string | null }>(
            'select id, unit from product_attributes where product_id = $1 and key = $2',
            [issue.product_id, issue.field],
          );
          if (matches.length > 1) {
            throw badRequest(
              `Multiple condition-scoped attributes exist for "${issue.field}"; resolve the specific condition manually`,
            );
          }
          targetAttribute = matches[0] ?? null;
        }
        if (targetAttribute) {
          const definition = ATTRIBUTE_BY_KEY[issue.field];
          const isUnitOnly = definition?.unit === issue.suggestion;
          await db.query(
            `update product_attributes set value = case when $1 then value else $2 end,
                    unit = case when $1 then $3 else unit end, status = $5, confidence = 1,
                    evidence_status = case when $6 and not $7 then 'approved' else evidence_status end
              where id = $4`,
            [
              isUnitOnly,
              issue.suggestion,
              issue.suggestion,
              targetAttribute.id,
              auth.isInternal ? 'suggested' : 'approved',
              verifiedSourceSupported,
              auth.isInternal,
            ],
          );
          applied = true;
        }
      }
    }

    await db.query(
      `update validation_issues set status = $1, resolved_by = $2, resolved_at = now() where id = $3`,
      [input.status, auth.userId, id],
    );
    await refreshProductMetrics(auth.organizationId, issue.product_id);
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: `issue.${input.status}`,
      entityType: 'product',
      entityId: issue.product_id,
      metadata: { issueId: id, ruleCode: issue.rule_code, appliedCorrection: applied },
    });

    return { ok: true, appliedCorrection: applied };
  });

  app.post('/api/products/:id/revalidate', async (request) => {
    const auth = requirePermission(request.auth, 'products:write');
    const { id } = request.params as { id: string };
    const db = await getDb();
    const product = await db.one('select id from products where id = $1 and organization_id = $2', [
      id,
      auth.organizationId,
    ]);
    if (!product) throw notFound('Product not found');
    await validateProduct(auth.organizationId, id);
    const issues = await db.query('select * from validation_issues where product_id = $1 order by created_at desc', [id]);
    return { issues: issues.map(mapIssue) };
  });

  app.get('/api/projects/:id/validation-summary', async (request) => {
    const auth = requireAuth(request.auth);
    const { id: projectId } = request.params as { id: string };
    const db = await getDb();
    const rows = await db.query<{ severity: string; rule_code: string; n: number }>(
      `select i.severity, i.rule_code, count(*)::int as n from validation_issues i
        where i.organization_id = $1 and i.status = 'open'
          and i.product_id in (select id from products where project_id = $2)
        group by i.severity, i.rule_code order by n desc`,
      [auth.organizationId, projectId],
    );
    const jobs = await db.query(
      `select * from ingestion_jobs where organization_id = $1 and project_id = $2 order by created_at desc limit 10`,
      [auth.organizationId, projectId],
    );
    const evidence = await db.one<{
      verified: number;
      unverified: number;
      conflict: number;
      approved: number;
      rejected: number;
    }>(
      `select
         sum(case when s.evidence_status = 'verified' then 1 else 0 end)::int as verified,
         sum(case when s.evidence_status = 'unverified' then 1 else 0 end)::int as unverified,
         sum(case when s.evidence_status = 'conflict' then 1 else 0 end)::int as conflict,
         sum(case when s.evidence_status = 'approved' then 1 else 0 end)::int as approved,
         sum(case when s.evidence_status = 'rejected' then 1 else 0 end)::int as rejected
       from product_sources s
        join products p on p.id = s.product_id
       where s.organization_id = $1 and p.project_id = $2`,
      [auth.organizationId, projectId],
    );
    const productCounts = await db.one<{ total: number; needs_review: number; approved: number; potential_duplicates: number }>(
      `select count(*)::int as total,
              sum(case when p.status = 'needs_review' then 1 else 0 end)::int as needs_review,
              sum(case when p.status = 'approved' then 1 else 0 end)::int as approved,
              sum(case when exists (
                select 1 from validation_issues i
                 where i.product_id = p.id and i.status = 'open'
                   and i.rule_code in ('POTENTIAL_DUPLICATE', 'DUPLICATE_SKU')
              ) then 1 else 0 end)::int as potential_duplicates
         from products p
        where p.organization_id = $1 and p.project_id = $2`,
      [auth.organizationId, projectId],
    );
    return {
      issues: rows,
      recentJobs: jobs.map(mapJob),
      products: productCounts ?? { total: 0, needs_review: 0, approved: 0, potential_duplicates: 0 },
      evidence: evidence ?? { verified: 0, unverified: 0, conflict: 0, approved: 0, rejected: 0 },
    };
  });

  app.get('/api/projects/:id/data-quality', async (request) => {
    const auth = requireAuth(request.auth);
    const { id: projectId } = request.params as { id: string };
    const db = await getDb();
    const project = await db.one('select id from catalogue_projects where id = $1 and organization_id = $2', [
      projectId,
      auth.organizationId,
    ]);
    if (!project) throw notFound('Catalogue project not found');
    return dataQualitySummary(auth.organizationId, projectId);
  });

  app.get('/api/projects/:id/issues', async (request) => {
    const auth = requireAuth(request.auth);
    const { id: projectId } = request.params as { id: string };
    const query = request.query as {
      status?: string;
      severity?: string;
      ruleCode?: string;
      search?: string;
      page?: string;
      pageSize?: string;
    };
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(query.pageSize) || 25));
    const db = await getDb();

    const where = ['i.organization_id = $1', 'p.project_id = $2'];
    const params: unknown[] = [auth.organizationId, projectId];
    if (query.status && query.status !== 'all') {
      params.push(query.status);
      where.push(`i.status = $${params.length}`);
    }
    if (query.severity && query.severity !== 'all') {
      params.push(query.severity);
      where.push(`i.severity = $${params.length}`);
    }
    if (query.ruleCode && query.ruleCode !== 'all') {
      params.push(query.ruleCode);
      where.push(`i.rule_code = $${params.length}`);
    }
    if (query.search?.trim()) {
      params.push(`%${escapeLike(query.search.trim())}%`);
      where.push(`(p.sku ilike $${params.length} or p.name ilike $${params.length})`);
    }
    const whereSql = where.join(' and ');
    const total = await db.one<{ n: number }>(
      `select count(*)::int as n from validation_issues i join products p on p.id = i.product_id where ${whereSql}`,
      params,
    );
    const rows = await db.query(
      `select i.*, p.sku, p.name as product_name from validation_issues i
         join products p on p.id = i.product_id
        where ${whereSql}
        order by case i.status when 'open' then 0 else 1 end,
                 case i.severity when 'critical' then 0 when 'warning' then 1 else 2 end,
                 i.created_at desc
        limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, pageSize, (page - 1) * pageSize],
    );
    const ruleCodes = await db.query<{ rule_code: string; n: number }>(
      `select i.rule_code, count(*)::int as n from validation_issues i join products p on p.id = i.product_id
        where i.organization_id = $1 and p.project_id = $2 and i.status = 'open'
        group by 1 order by n desc`,
      [auth.organizationId, projectId],
    );
    return {
      items: rows.map((r) => ({ ...mapIssue(r), sku: r.sku, productName: r.product_name })),
      total: total?.n ?? 0,
      page,
      pageSize,
      ruleCodes,
    };
  });

  app.post('/api/projects/:id/classify-batch', async (request, reply) => {
    const auth = requirePermission(request.auth, 'classification:suggest');
    const { id: projectId } = request.params as { id: string };
    const body = (request.body ?? {}) as { productIds?: string[] };
    const db = await getDb();
    const rows = body.productIds?.length
      ? await db.query<{ id: string }>(
          'select id from products where organization_id = $1 and project_id = $2 and id = any($3::uuid[])',
          [auth.organizationId, projectId, body.productIds],
        )
      : await db.query<{ id: string }>(
          `select p.id from products p
            left join classification_mappings c on c.product_id = p.id
            where p.organization_id = $1 and p.project_id = $2
              and (c.id is null or c.status <> 'approved')`,
          [auth.organizationId, projectId],
        );

    let suggested = 0;
    let skipped = 0;
    for (const row of rows) {
      const loaded = await loadProductForClassification(auth.organizationId, row.id);
      if (!loaded) {
        skipped++;
        continue;
      }
      const suggestion = suggestForProduct({
        name: loaded.product.name,
        description: loaded.product.description,
        category: loaded.product.category,
        brand: loaded.product.brand,
        attributes: loaded.attributes,
      });
      if (!suggestion) {
        skipped++;
        continue;
      }
      await upsertSuggestion({
        organizationId: auth.organizationId,
        productId: row.id,
        klass: suggestion.klass,
        confidence: suggestion.confidence,
        attributes: suggestion.attributes,
      });
      suggested++;
    }
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'classification.batch_suggested',
      entityType: 'catalogue_project',
      entityId: projectId,
      metadata: { suggested, skipped },
    });
    return reply.code(200).send({ suggested, skipped, total: rows.length });
  });
}

export function mapIssue(row: Record<string, unknown>) {
  return {
    id: row.id as string,
    organizationId: row.organization_id as string,
    productId: row.product_id as string,
    ruleCode: row.rule_code as string,
    severity: row.severity as string,
    field: (row.field as string) ?? null,
    message: row.message as string,
    suggestion: (row.suggestion as string) ?? null,
    status: row.status as string,
    resolvedBy: (row.resolved_by as string) ?? null,
    resolvedByName: (row.resolved_by_name as string) ?? null,
    resolvedAt: row.resolved_at ? new Date(row.resolved_at as string).toISOString() : null,
    sourceId: (row.source_id as string) ?? null,
    fileId: (row.file_id as string) ?? null,
    createdAt: new Date(row.created_at as string).toISOString(),
  };
}

export function mapClassification(row: Record<string, unknown>) {
  return {
    id: row.id as string,
    organizationId: row.organization_id as string,
    productId: row.product_id as string,
    scheme: row.scheme as string,
    classCode: row.class_code as string,
    className: row.class_name as string,
    confidence: Number(row.confidence),
    status: row.status as string,
    attributes: (row.attributes as unknown[]) ?? [],
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}
