import {
  ATTRIBUTE_BY_KEY,
  DEFAULT_REQUIRED_ATTRIBUTES,
  type CategoryAttributeRecord,
  type CategoryTreeNode,
  type DataQualitySummary,
  type ProductCategory,
  type ProductMergeResult,
} from '@catalogos/shared';
import { getDb, type Db } from '../db/index.js';
import { badRequest, notFound } from '../lib/errors.js';

export interface EffectiveAttributeDefinition {
  key: string;
  label: string;
  dataType: string;
  unit: string | null;
  required: boolean;
  enumValues: string[];
  helpText: string | null;
  categoryId: string;
  inherited: boolean;
}

interface CategoryRow {
  id: string;
  organization_id: string;
  parent_id: string | null;
  name: string;
  description: string | null;
  scheme: string;
  external_code: string | null;
  template_id: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
  product_count?: number;
  required_attribute_count?: number;
}

interface CategoryAttributeRow {
  id: string;
  organization_id: string;
  category_id: string;
  key: string;
  label: string;
  data_type: string;
  unit: string | null;
  required: boolean;
  enum_values: unknown;
  help_text: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

function enumValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  return [];
}

function mapCategoryAttribute(row: CategoryAttributeRow, inherited = false): CategoryAttributeRecord {
  return {
    id: row.id,
    organizationId: row.organization_id,
    categoryId: row.category_id,
    key: row.key,
    label: row.label,
    dataType: row.data_type as CategoryAttributeRecord['dataType'],
    unit: row.unit,
    required: Boolean(row.required),
    enumValues: enumValues(row.enum_values),
    helpText: row.help_text,
    sortOrder: Number(row.sort_order),
    inherited,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/** Ancestors of a category, nearest first. */
async function categoryChain(db: Db, organizationId: string, categoryId: string): Promise<{ id: string; name: string; depth: number }[]> {
  return db.query<{ id: string; name: string; depth: number }>(
    `with recursive chain as (
       select id, parent_id, name, 0 as depth
         from product_categories
        where id = $1 and organization_id = $2
       union all
       select c.id, c.parent_id, c.name, chain.depth + 1
         from product_categories c
         join chain on c.id = chain.parent_id
        where c.organization_id = $2
     )
     select id, name, depth from chain order by depth asc`,
    [categoryId, organizationId],
  );
}

export async function categoryPath(organizationId: string, categoryId: string): Promise<string | null> {
  const db = await getDb();
  const chain = await categoryChain(db, organizationId, categoryId);
  if (chain.length === 0) return null;
  return chain
    .slice()
    .reverse()
    .map((node) => node.name)
    .join(' / ');
}

export async function assertCategory(organizationId: string, categoryId: string, handle?: Db): Promise<CategoryRow> {
  const db = handle ?? (await getDb());
  const row = await db.one<CategoryRow>(
    'select * from product_categories where id = $1 and organization_id = $2',
    [categoryId, organizationId],
  );
  if (!row) throw notFound('Category not found');
  return row;
}

/**
 * Find the structured category for a product. The text column is still the
 * manufacturer's wording, so it is only used as a conservative fallback when the
 * product predates the taxonomy.
 */
export async function resolveProductCategoryId(
  organizationId: string,
  categoryId: string | null | undefined,
  categoryText: string | null | undefined,
  handle?: Db,
): Promise<string | null> {
  if (categoryId) {
    const category = await assertCategory(organizationId, categoryId, handle);
    return category.id;
  }
  const text = (categoryText ?? '').trim();
  if (!text) return null;
  const db = handle ?? (await getDb());
  const row = await db.one<{ id: string }>(
    `select id from product_categories
      where organization_id = $1 and lower(name) = lower($2)
      order by parent_id nulls first, created_at asc limit 1`,
    [organizationId, text],
  );
  return row?.id ?? null;
}

export async function loadCategoryAttributes(
  organizationId: string,
  categoryId: string,
  handle?: Db,
): Promise<CategoryAttributeRecord[]> {
  const db = handle ?? (await getDb());
  const chain = await categoryChain(db, organizationId, categoryId);
  if (chain.length === 0) throw notFound('Category not found');
  const byId = new Map(chain.map((node) => [node.id, node.depth]));
  const rows = await db.query<CategoryAttributeRow>(
    `select * from category_attributes
      where organization_id = $1 and category_id = any($2::uuid[])
      order by sort_order, label`,
    [organizationId, chain.map((node) => node.id)],
  );
  // The nearest category wins for a duplicated key; ancestors are inherited.
  const seen = new Set<string>();
  const result: CategoryAttributeRecord[] = [];
  for (const row of rows.sort((a, b) => (byId.get(a.category_id) ?? 0) - (byId.get(b.category_id) ?? 0))) {
    const key = row.key.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(mapCategoryAttribute(row, (byId.get(row.category_id) ?? 0) > 0));
  }
  return result;
}

export async function effectiveRequiredAttributes(
  organizationId: string,
  categoryId: string | null,
  handle?: Db,
): Promise<{ key: string; label: string; source: 'default' | 'category' }[]> {
  const required: { key: string; label: string; source: 'default' | 'category' }[] = DEFAULT_REQUIRED_ATTRIBUTES.map(
    (key) => ({
      key,
      label: ATTRIBUTE_BY_KEY[key]?.label ?? key,
      source: 'default' as const,
    }),
  );
  if (!categoryId) return required;
  const categoryAttributes = await loadCategoryAttributes(organizationId, categoryId, handle);
  const present = new Set(required.map((item) => item.key));
  for (const attribute of categoryAttributes) {
    if (!attribute.required) continue;
    if (present.has(attribute.key)) continue;
    present.add(attribute.key);
    required.push({ key: attribute.key, label: attribute.label, source: 'category' });
  }
  return required;
}

export async function loadCategoryTree(organizationId: string): Promise<CategoryTreeNode[]> {
  const db = await getDb();
  const rows = await db.query<CategoryRow>(
    `select c.*,
            (select count(*)::int from products p where p.category_id = c.id and p.organization_id = c.organization_id) as product_count,
            (select count(*)::int from category_attributes a where a.category_id = c.id and a.required = true) as required_attribute_count
       from product_categories c
      where c.organization_id = $1
      order by c.sort_order, c.name`,
    [organizationId],
  );

  const pathCache = new Map<string, string>();
  const pathOf = (row: CategoryRow): string => {
    const cached = pathCache.get(row.id);
    if (cached) return cached;
    const parent = row.parent_id ? rows.find((candidate) => candidate.id === row.parent_id) : null;
    const value = parent ? `${pathOf(parent)} / ${row.name}` : row.name;
    pathCache.set(row.id, value);
    return value;
  };

  const nodes = new Map<string, CategoryTreeNode>();
  for (const row of rows) {
    nodes.set(row.id, {
      id: row.id,
      organizationId: row.organization_id,
      parentId: row.parent_id,
      name: row.name,
      description: row.description,
      scheme: row.scheme as ProductCategory['scheme'],
      externalCode: row.external_code,
      templateId: row.template_id,
      sortOrder: Number(row.sort_order),
      path: pathOf(row),
      productCount: Number(row.product_count ?? 0),
      requiredAttributeCount: Number(row.required_attribute_count ?? 0),
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
      children: [],
    });
  }
  const roots: CategoryTreeNode[] = [];
  for (const node of nodes.values()) {
    const parent = node.parentId ? nodes.get(node.parentId) : null;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

export async function updateCategory(
  organizationId: string,
  categoryId: string,
  input: {
    name?: string;
    parentId?: string | null;
    description?: string | null;
    scheme?: string;
    externalCode?: string | null;
    templateId?: string | null;
    sortOrder?: number;
  },
): Promise<void> {
  const db = await getDb();
  const current = await assertCategory(organizationId, categoryId);
  if (input.parentId !== undefined && input.parentId !== null) {
    if (input.parentId === categoryId) throw badRequest('A category cannot be its own parent');
    await assertCategory(organizationId, input.parentId);
    const chain = await categoryChain(db, organizationId, input.parentId);
    if (chain.some((node) => node.id === categoryId)) {
      throw badRequest('That parent would create a category cycle');
    }
  }
  if (input.templateId !== undefined && input.templateId !== null) {
    const template = await db.one('select id from attribute_templates where id = $1 and organization_id = $2', [
      input.templateId,
      organizationId,
    ]);
    if (!template) throw notFound('Attribute template not found');
  }
  await db.query(
    `update product_categories
        set name = coalesce($1, name),
            parent_id = case when $2::boolean then $3 else parent_id end,
            description = case when $4::boolean then $5 else description end,
            scheme = coalesce($6, scheme),
            external_code = case when $7::boolean then $8 else external_code end,
            template_id = case when $9::boolean then $10 else template_id end,
            sort_order = coalesce($11, sort_order),
            updated_at = now()
      where id = $12 and organization_id = $13`,
    [
      input.name ?? null,
      input.parentId !== undefined,
      input.parentId ?? null,
      input.description !== undefined,
      input.description ?? null,
      input.scheme ?? null,
      input.externalCode !== undefined,
      input.externalCode ?? null,
      input.templateId !== undefined,
      input.templateId ?? null,
      input.sortOrder ?? null,
      categoryId,
      organizationId,
    ],
  );
  if (input.name && current.parent_id) {
    // Descendant paths are derived at read time, so no denormalised path needs updating.
  }
}

export async function deleteCategory(organizationId: string, categoryId: string): Promise<void> {
  const db = await getDb();
  await assertCategory(organizationId, categoryId);
  const children = await db.one<{ n: number }>(
    'select count(*)::int as n from product_categories where organization_id = $1 and parent_id = $2',
    [organizationId, categoryId],
  );
  if ((children?.n ?? 0) > 0) {
    throw badRequest('Move or delete the child categories first');
  }
  await db.transaction(async (tx) => {
    await tx.query('update products set category_id = null where organization_id = $1 and category_id = $2', [
      organizationId,
      categoryId,
    ]);
    await tx.query('delete from product_categories where id = $1 and organization_id = $2', [categoryId, organizationId]);
  });
}

export async function upsertCategoryAttribute(
  organizationId: string,
  categoryId: string,
  input: {
    key: string;
    label: string;
    dataType?: string;
    unit?: string | null;
    required?: boolean;
    enumValues?: string[];
    helpText?: string | null;
    sortOrder?: number;
  },
): Promise<CategoryAttributeRecord> {
  const db = await getDb();
  await assertCategory(organizationId, categoryId);
  if (input.dataType === 'enum' && (input.enumValues ?? []).length === 0) {
    throw badRequest('An enum attribute needs at least one allowed value');
  }
  if (input.dataType === 'number' && input.unit === '') {
    throw badRequest('A numeric attribute cannot have a blank unit');
  }
  const row = await db.one<CategoryAttributeRow>(
    `insert into category_attributes
       (organization_id, category_id, key, label, data_type, unit, required, enum_values, help_text, sort_order)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
     on conflict (category_id, lower(key)) do update
       set label = excluded.label,
           data_type = excluded.data_type,
           unit = excluded.unit,
           required = excluded.required,
           enum_values = excluded.enum_values,
           help_text = excluded.help_text,
           sort_order = excluded.sort_order,
           updated_at = now()
     returning *`,
    [
      organizationId,
      categoryId,
      input.key,
      input.label,
      input.dataType ?? 'string',
      input.unit ?? null,
      input.required ?? false,
      JSON.stringify(input.enumValues ?? []),
      input.helpText ?? null,
      input.sortOrder ?? 0,
    ],
  );
  return mapCategoryAttribute(row!);
}

export async function deleteCategoryAttribute(
  organizationId: string,
  categoryId: string,
  attributeId: string,
): Promise<void> {
  const db = await getDb();
  const row = await db.one(
    'select id from category_attributes where id = $1 and category_id = $2 and organization_id = $3',
    [attributeId, categoryId, organizationId],
  );
  if (!row) throw notFound('Category attribute not found');
  await db.query('delete from category_attributes where id = $1', [attributeId]);
}

export async function applyAttributeTemplate(
  organizationId: string,
  categoryId: string,
  templateId: string,
  overwrite = false,
): Promise<{ applied: number; skipped: number }> {
  const db = await getDb();
  await assertCategory(organizationId, categoryId);
  const template = await db.one<{ attributes: unknown }>(
    'select attributes from attribute_templates where id = $1 and organization_id = $2',
    [templateId, organizationId],
  );
  if (!template) throw notFound('Attribute template not found');
  const attributes = Array.isArray(template.attributes) ? template.attributes : [];
  let applied = 0;
  let skipped = 0;
  for (const raw of attributes) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const key = typeof item.key === 'string' ? item.key : '';
    const label = typeof item.label === 'string' ? item.label : '';
    if (!key || !label) continue;
    const existing = await db.one('select id from category_attributes where category_id = $1 and lower(key) = lower($2)', [
      categoryId,
      key,
    ]);
    if (existing && !overwrite) {
      skipped += 1;
      continue;
    }
    await upsertCategoryAttribute(organizationId, categoryId, {
      key,
      label,
      dataType: typeof item.dataType === 'string' ? item.dataType : 'string',
      unit: typeof item.unit === 'string' ? item.unit : null,
      required: Boolean(item.required),
      enumValues: Array.isArray(item.enumValues)
        ? item.enumValues.filter((value): value is string => typeof value === 'string')
        : [],
      helpText: typeof item.helpText === 'string' ? item.helpText : null,
      sortOrder: typeof item.sortOrder === 'number' ? item.sortOrder : 0,
    });
    applied += 1;
  }
  await db.query('update product_categories set template_id = $1, updated_at = now() where id = $2 and organization_id = $3', [
    templateId,
    categoryId,
    organizationId,
  ]);
  return { applied, skipped };
}

interface MergeRow {
  id: string;
  sku: string;
  name: string;
  brand: string | null;
  category: string | null;
  project_id: string;
  status: string;
}

/**
 * Merge explicitly-confirmed duplicates into one canonical product.
 *
 * Safety rules:
 *   - every record must belong to the caller's organization and the same project;
 *   - the canonical record cannot also be a duplicate;
 *   - evidence claims are moved, never deleted;
 *   - differing attribute values keep the canonical value and mark the competing
 *     claims as conflicts;
 *   - the merge is recorded in `product_merge_events` before the duplicate row is
 *     removed.
 */
export async function mergeProducts(input: {
  organizationId: string;
  userId: string | null;
  canonicalProductId: string;
  duplicateProductIds: string[];
  projectId?: string;
}): Promise<ProductMergeResult & { projectId: string }> {
  const db = await getDb();
  const uniqueDuplicates = [...new Set(input.duplicateProductIds)];
  if (uniqueDuplicates.includes(input.canonicalProductId)) {
    throw badRequest('The canonical product cannot also be in the duplicate list');
  }
  const ids = [input.canonicalProductId, ...uniqueDuplicates];
  const rows = await db.query<MergeRow>(
    'select id, sku, name, brand, category, project_id, status from products where organization_id = $1 and id = any($2::uuid[])',
    [input.organizationId, ids],
  );
  if (rows.length !== ids.length) throw notFound('One or more products were not found in this workspace');
  const canonical = rows.find((row) => row.id === input.canonicalProductId)!;
  if (input.projectId && canonical.project_id !== input.projectId) {
    throw badRequest('The canonical product is not in the selected catalogue project');
  }
  const duplicates = rows.filter((row) => row.id !== input.canonicalProductId);
  for (const duplicate of duplicates) {
    if (duplicate.project_id !== canonical.project_id) {
      throw badRequest('Products from different catalogue projects cannot be merged');
    }
  }

  let movedClaims = 0;
  let movedAttributes = 0;
  let conflicts = 0;
  const mergeEventIds: string[] = [];

  await db.transaction(async (tx) => {
    for (const duplicate of duplicates) {
      let duplicateMoved = 0;
      let duplicateConflicts = 0;
      // Deduplicate identical (file_id, claim_signature) claims already on canonical before moving
      await tx.query(
        `delete from product_sources d
          where d.product_id = $1 and d.organization_id = $2 and d.claim_signature is not null
            and exists (
              select 1 from product_sources c
               where c.product_id = $3 and c.organization_id = $2
                 and c.file_id = d.file_id and c.claim_signature = d.claim_signature
            )`,
        [duplicate.id, input.organizationId, canonical.id],
      );

      const remainingClaims = await tx.query<{ id: string }>(
        'select id from product_sources where product_id = $1 and organization_id = $2',
        [duplicate.id, input.organizationId],
      );
      const attributes = await tx.query<{
        id: string;
        key: string;
        value: string;
        unit: string | null;
        data_type: string;
        condition_signature: string | null;
      }>(
        `select id, key, value, unit, data_type, condition_signature from product_attributes
          where product_id = $1 and status <> 'rejected'`,
        [duplicate.id],
      );

      if (remainingClaims.length > 0) {
        await tx.query(
          'update product_sources set product_id = $1, updated_at = now() where product_id = $2 and organization_id = $3',
          [canonical.id, duplicate.id, input.organizationId],
        );
        movedClaims += remainingClaims.length;
      }

      for (const attribute of attributes) {
        const existing =
          attribute.condition_signature === null
            ? await tx.one<{ id: string; value: string; unit: string | null; status: string; value_source: string }>(
                `select id, value, unit, status, value_source from product_attributes
                  where product_id = $1 and key = $2 and condition_signature is null`,
                [canonical.id, attribute.key],
              )
            : await tx.one<{ id: string; value: string; unit: string | null; status: string; value_source: string }>(
                `select id, value, unit, status, value_source from product_attributes
                  where product_id = $1 and key = $2 and condition_signature = $3`,
                [canonical.id, attribute.key, attribute.condition_signature],
              );

        if (!existing) {
          await tx.query('update product_attributes set product_id = $1 where id = $2', [canonical.id, attribute.id]);
          movedAttributes += 1;
          duplicateMoved += 1;
          continue;
        }
        const sameValue = existing.value.trim().toLowerCase() === attribute.value.trim().toLowerCase();
        const sameUnit = (existing.unit ?? '').trim().toLowerCase() === (attribute.unit ?? '').trim().toLowerCase();
        if (sameValue && sameUnit) {
          await tx.query('delete from product_attributes where id = $1', [attribute.id]);
          continue;
        }

        // Canonical wins; the duplicate's claim survives as conflicting evidence within the same condition scope.
        await tx.query('delete from product_attributes where id = $1', [attribute.id]);
        if (attribute.condition_signature === null) {
          await tx.query(
            `update product_sources set evidence_status = 'conflict', updated_at = now()
              where product_id = $1 and organization_id = $2 and field = $3 and condition_signature is null
                and evidence_status not in ('approved', 'rejected')`,
            [canonical.id, input.organizationId, attribute.key],
          );
        } else {
          await tx.query(
            `update product_sources set evidence_status = 'conflict', updated_at = now()
              where product_id = $1 and organization_id = $2 and field = $3 and condition_signature = $4
                and evidence_status not in ('approved', 'rejected')`,
            [canonical.id, input.organizationId, attribute.key, attribute.condition_signature],
          );
        }
        // Canonical value (and any human-approved/manual value) is never overwritten;
        // mark evidence_status = 'conflict' on this condition scope so reviewers can see the disagreement.
        await tx.query(
          `update product_attributes set evidence_status = 'conflict', updated_at = now()
            where id = $1`,
          [existing.id],
        );
        conflicts += 1;
        duplicateConflicts += 1;
      }

      const canonicalClassification = await tx.one(
        'select id from classification_mappings where product_id = $1',
        [canonical.id],
      );
      const duplicateClassification = await tx.one<{ id: string; class_code: string; status: string }>(
        'select id, class_code, status from classification_mappings where product_id = $1',
        [duplicate.id],
      );
      if (!canonicalClassification && duplicateClassification) {
        await tx.query('update classification_mappings set product_id = $1, updated_at = now() where id = $2', [
          canonical.id,
          duplicateClassification.id,
        ]);
      }

      await tx.query('delete from products where id = $1 and organization_id = $2', [duplicate.id, input.organizationId]);

      const event = await tx.one<{ id: string }>(
        `insert into product_merge_events
           (organization_id, project_id, canonical_product_id, canonical_sku, merged_product_id, merged_sku,
            merged_name, moved_claims, moved_attributes, conflict_claims, performed_by, metadata)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
         returning id`,
        [
          input.organizationId,
          canonical.project_id,
          canonical.id,
          canonical.sku,
          duplicate.id,
          duplicate.sku,
          duplicate.name,
          remainingClaims.length,
          duplicateMoved,
          duplicateConflicts,
          input.userId,
          JSON.stringify({
            duplicateBrand: duplicate.brand,
            duplicateCategory: duplicate.category,
            duplicateClassification: duplicateClassification?.class_code ?? null,
            duplicateClassificationStatus: duplicateClassification?.status ?? null,
          }),
        ],
      );
      if (event?.id) mergeEventIds.push(event.id);
    }
    await tx.query('update products set updated_at = now() where id = $1 and organization_id = $2', [
      canonical.id,
      input.organizationId,
    ]);
  });

  return {
    canonicalProductId: canonical.id,
    projectId: canonical.project_id,
    merged: duplicates.length,
    movedClaims,
    movedAttributes,
    conflicts,
    mergeEventIds,
  };
}

export async function dataQualitySummary(organizationId: string, projectId: string): Promise<DataQualitySummary> {
  const db = await getDb();
  const totals = await db.one<{
    total: number;
    average: number | null;
    complete: number;
    good: number;
    partial: number;
    weak: number;
    missing_required: number;
    missing_identifier: number;
    duplicate_identifier: number;
    conflicting: number;
    unverified: number;
    awaiting_evidence: number;
    short_description: number;
    categorized: number;
  }>(
    `select
       count(*)::int as total,
       avg(p.completeness)::float8 as average,
       count(*) filter (where p.completeness >= 90 and not exists (
         select 1 from validation_issues i where i.product_id = p.id and i.status = 'open' and i.severity = 'critical'
       ))::int as complete,
       count(*) filter (where p.completeness >= 70 and p.completeness < 90)::int as good,
       count(*) filter (where p.completeness >= 40 and p.completeness < 70)::int as partial,
       count(*) filter (where p.completeness < 40)::int as weak,
       count(*) filter (where exists (
         select 1 from validation_issues i where i.product_id = p.id and i.status = 'open'
           and i.rule_code in ('REQUIRED_FIELD', 'CATEGORY_REQUIRED_ATTRIBUTE')
       ))::int as missing_required,
       count(*) filter (where exists (
         select 1 from validation_issues i where i.product_id = p.id and i.status = 'open'
           and i.rule_code = 'MISSING_IDENTIFIER'
       ))::int as missing_identifier,
       count(*) filter (where exists (
         select 1 from validation_issues i where i.product_id = p.id and i.status = 'open'
           and i.rule_code in ('DUPLICATE_SKU', 'DUPLICATE_IDENTIFIER')
       ))::int as duplicate_identifier,
       count(*) filter (where exists (
         select 1 from validation_issues i where i.product_id = p.id and i.status = 'open'
           and i.rule_code = 'CONFLICT_SPEC'
       ))::int as conflicting,
       count(*) filter (where exists (
         select 1 from validation_issues i where i.product_id = p.id and i.status = 'open'
           and i.rule_code = 'UNVERIFIED_ATTRIBUTE'
       ))::int as unverified,
       count(*) filter (where exists (
         select 1 from product_sources s where s.product_id = p.id and s.evidence_status = 'unverified'
       ))::int as awaiting_evidence,
       count(*) filter (where p.description is null or length(btrim(p.description)) < 30)::int as short_description,
       count(*) filter (where p.category_id is not null)::int as categorized
     from products p
     where p.organization_id = $1 and p.project_id = $2`,
    [organizationId, projectId],
  );

  const issues = await db.query<{ rule_code: string; severity: string; n: number }>(
    `select i.rule_code, i.severity, count(*)::int as n
       from validation_issues i
       join products p on p.id = i.product_id
      where i.organization_id = $1 and p.project_id = $2 and i.status = 'open'
      group by i.rule_code, i.severity order by n desc`,
    [organizationId, projectId],
  );

  const categories = await db.query<{
    category_id: string | null;
    name: string;
    products: number;
    average_completeness: number | null;
    missing_required: number;
  }>(
    `select p.category_id, coalesce(c.name, p.category, 'Uncategorised') as name,
            count(*)::int as products,
            avg(p.completeness)::float8 as average_completeness,
            count(*) filter (where exists (
              select 1 from validation_issues i where i.product_id = p.id and i.status = 'open'
                and i.rule_code in ('REQUIRED_FIELD', 'CATEGORY_REQUIRED_ATTRIBUTE')
            ))::int as missing_required
       from products p
       left join product_categories c on c.id = p.category_id
      where p.organization_id = $1 and p.project_id = $2
      group by p.category_id, coalesce(c.name, p.category, 'Uncategorised')
      order by products desc, name
      limit 25`,
    [organizationId, projectId],
  );

  const total = Number(totals?.total ?? 0);
  const categorized = Number(totals?.categorized ?? 0);
  return {
    totalProducts: total,
    averageCompleteness: Math.round(Number(totals?.average ?? 0)),
    completeProducts: Number(totals?.complete ?? 0),
    buckets: {
      complete: Number(totals?.complete ?? 0),
      good: Number(totals?.good ?? 0),
      partial: Number(totals?.partial ?? 0),
      weak: Number(totals?.weak ?? 0),
    },
    missingRequiredProducts: Number(totals?.missing_required ?? 0),
    missingIdentifierProducts: Number(totals?.missing_identifier ?? 0),
    duplicateIdentifierProducts: Number(totals?.duplicate_identifier ?? 0),
    conflictingSpecProducts: Number(totals?.conflicting ?? 0),
    unverifiedAttributeProducts: Number(totals?.unverified ?? 0),
    awaitingEvidenceReviewProducts: Number(totals?.awaiting_evidence ?? 0),
    shortDescriptionProducts: Number(totals?.short_description ?? 0),
    categorizedProducts: categorized,
    uncategorizedProducts: Math.max(0, total - categorized),
    issuesByRule: issues.map((row) => ({
      ruleCode: row.rule_code,
      severity: row.severity as DataQualitySummary['issuesByRule'][number]['severity'],
      count: Number(row.n),
    })),
    categories: categories.map((row) => ({
      categoryId: row.category_id,
      name: row.name,
      products: Number(row.products),
      averageCompleteness: Math.round(Number(row.average_completeness ?? 0)),
      missingRequired: Number(row.missing_required),
    })),
  };
}

export interface ProductReadinessBlocker {
  code:
    | 'UNAPPROVED_PRODUCT'
    | 'CRITICAL_ISSUE'
    | 'CONFLICT_CLAIMS'
    | 'UNAPPROVED_ATTRIBUTES'
    | 'UNVERIFIED_ATTRIBUTES'
    | 'UNAPPROVED_CLASSIFICATION';
  field: string | null;
  message: string;
  severity: string;
  count?: number;
}

export interface ProductReadinessInput {
  status?: string;
  criticalIssues: { field: string | null; message: string; severity: string }[];
  conflictClaims: number;
  unapprovedAttributes?: number;
  unverifiedAttributes: number;
  classificationStatus?: string | null;
  wantsClassification?: boolean;
}

/**
 * Single source of truth for product approval and export readiness checks.
 * - `approval` blocks on open critical issues, conflicting claims, and unverified attributes.
 * - `export` additionally requires `status === 'approved'`, zero unapproved attributes, and
 *   an approved classification when classification columns are exported.
 */
export function evaluateProductReadiness(
  input: ProductReadinessInput,
  mode: 'approval' | 'export',
): ProductReadinessBlocker[] {
  const blockers: ProductReadinessBlocker[] = [];
  if (mode === 'export' && input.status !== 'approved') {
    const label = (input.status ?? 'needs_review').replace('_', ' ');
    blockers.push({
      code: 'UNAPPROVED_PRODUCT',
      field: 'status',
      message: `Product is ${label}. Approve it before exporting.`,
      severity: 'critical',
    });
  }
  for (const issue of input.criticalIssues) {
    blockers.push({
      code: 'CRITICAL_ISSUE',
      field: issue.field,
      message: issue.message,
      severity: issue.severity,
    });
  }
  if (input.conflictClaims > 0) {
    blockers.push({
      code: 'CONFLICT_CLAIMS',
      field: null,
      message: `${input.conflictClaims} source claim${input.conflictClaims === 1 ? '' : 's'} still conflict. Resolve them before ${mode === 'approval' ? 'approving' : 'publishing technical values'}.`,
      severity: 'critical',
      count: input.conflictClaims,
    });
  }
  const unapproved = input.unapprovedAttributes ?? 0;
  if (mode === 'export' && unapproved > 0) {
    blockers.push({
      code: 'UNAPPROVED_ATTRIBUTES',
      field: null,
      message: `${unapproved} technical attribute${unapproved === 1 ? '' : 's'} are not approved. Approve or reject them before export.`,
      severity: 'critical',
      count: unapproved,
    });
  }
  if (input.unverifiedAttributes > 0) {
    blockers.push({
      code: 'UNVERIFIED_ATTRIBUTES',
      field: null,
      message: `${input.unverifiedAttributes} technical attribute${input.unverifiedAttributes === 1 ? '' : 's'} have unverified evidence. Confirm a source or enter a manual value.`,
      severity: 'critical',
      count: input.unverifiedAttributes,
    });
  }
  if (mode === 'export' && input.wantsClassification && input.classificationStatus === 'suggested') {
    blockers.push({
      code: 'UNAPPROVED_CLASSIFICATION',
      field: 'classification',
      message: 'The classification is suggested but not approved.',
      severity: 'critical',
    });
  }
  return blockers;
}

export async function loadApprovalReadinessMap(
  organizationId: string,
  productIds: string[],
  handle?: Db,
): Promise<Map<string, { sku: string; blockers: ProductReadinessBlocker[] }>> {
  const result = new Map<string, { sku: string; blockers: ProductReadinessBlocker[] }>();
  if (productIds.length === 0) return result;
  const db = handle ?? (await getDb());
  const rows = await db.query<{
    id: string;
    sku: string;
    critical_issues: { field: string | null; message: string; severity: string }[] | null;
    conflict_claims: number | string;
    unverified_attributes: number | string;
  }>(
    `select p.id, p.sku,
            coalesce((select jsonb_agg(jsonb_build_object('field', i.field, 'message', i.message, 'severity', i.severity))
                        from validation_issues i
                       where i.product_id = p.id and i.status = 'open' and i.severity = 'critical'), '[]'::jsonb) as critical_issues,
            (select count(*)::int from product_sources s where s.product_id = p.id and s.evidence_status = 'conflict') as conflict_claims,
            (select count(*)::int from product_attributes a
              where a.product_id = p.id and a.status <> 'rejected' and btrim(a.value) <> ''
                and a.evidence_status in ('unverified', 'conflict')) as unverified_attributes
       from products p
      where p.organization_id = $1 and p.id = any($2::uuid[])`,
    [organizationId, productIds],
  );
  for (const row of rows) {
    const blockers = evaluateProductReadiness(
      {
        criticalIssues: Array.isArray(row.critical_issues) ? row.critical_issues : [],
        conflictClaims: Number(row.conflict_claims ?? 0),
        unverifiedAttributes: Number(row.unverified_attributes ?? 0),
      },
      'approval',
    );
    result.set(row.id, { sku: row.sku, blockers });
  }
  return result;
}
