import type { FastifyInstance } from 'fastify';
import {
  ATTRIBUTE_BY_KEY,
  DEFAULT_REQUIRED_ATTRIBUTES,
  bulkProductSchema,
  productQuerySchema,
  resolveIssueSchema,
  updateProductSchema,
} from '@catalogos/shared';
import { getDb } from '../db/index.js';
import { requireAuth } from '../lib/context.js';
import { requirePermission } from '../lib/permissions.js';
import { badRequest, forbidden, notFound } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { refreshProductMetrics, validateProduct } from '../services/ingestion.js';
import { mapJob } from './files.js';
import { loadProductForClassification, suggestForProduct, upsertSuggestion } from '../services/etim/classify.js';

export function mapProduct(row: Record<string, unknown>) {
  return {
    id: row.id as string,
    organizationId: row.organization_id as string,
    projectId: row.project_id as string,
    sku: row.sku as string,
    name: row.name as string,
    description: (row.description as string) ?? null,
    brand: (row.brand as string) ?? null,
    category: (row.category as string) ?? null,
    status: row.status as string,
    completeness: Number(row.completeness ?? 0),
    confidence: Number(row.confidence ?? 0),
    attributeCount: Number(row.attribute_count ?? 0),
    openIssues: Number(row.open_issues ?? 0),
    criticalIssues: Number(row.critical_issues ?? 0),
    classificationCode: (row.class_code as string) ?? null,
    classificationStatus: (row.classification_status as string) ?? null,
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
    if (q.issue === 'critical') {
      where.push(`exists (select 1 from validation_issues i where i.product_id = p.id and i.status = 'open' and i.severity = 'critical')`);
    } else if (q.issue === 'open') {
      where.push(`exists (select 1 from validation_issues i where i.product_id = p.id and i.status = 'open')`);
    } else if (q.issue === 'missing') {
      where.push(`exists (select 1 from validation_issues i where i.product_id = p.id and i.status = 'open' and i.rule_code = 'REQUIRED_FIELD')`);
    }
    if (q.classification === 'missing') {
      where.push('not exists (select 1 from classification_mappings c where c.product_id = p.id)');
    } else if (q.classification === 'suggested') {
      where.push("exists (select 1 from classification_mappings c where c.product_id = p.id and c.status = 'suggested')");
    } else if (q.classification === 'approved') {
      where.push("exists (select 1 from classification_mappings c where c.product_id = p.id and c.status = 'approved')");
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

    return {
      items: rows.map(mapProduct),
      total: total?.n ?? 0,
      page: q.page,
      pageSize: q.pageSize,
      categories: categories.map((c) => c.category),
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

    const missing = DEFAULT_REQUIRED_ATTRIBUTES.filter((key) => {
      const value = (['sku', 'name', 'description', 'brand', 'category'] as const).includes(key as never)
        ? (row[key] as string | null)
        : (attributes.find((a) => a.key === key)?.value as string | undefined);
      return !value || String(value).trim() === '';
    });

    return {
      ...mapProduct(row),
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
        field: s.field,
        confidence: Number(s.confidence),
        createdAt: new Date(s.created_at as string).toISOString(),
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
    const input = updateProductSchema.parse(request.body);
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

    const next = {
      sku: input.sku ?? (product.sku as string),
      name: input.name ?? (product.name as string),
      description: input.description !== undefined ? input.description : (product.description as string | null),
      brand: input.brand !== undefined ? input.brand : (product.brand as string | null),
      category: input.category !== undefined ? input.category : (product.category as string | null),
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

    await db.query(
      `update products set sku = $1, name = $2, description = $3, brand = $4, category = $5, status = $6,
              approved_by = case when $6 = 'approved' and approved_at is null then $7 else approved_by end,
              approved_at = case when $6 = 'approved' and approved_at is null then now() else approved_at end
        where id = $8`,
      [next.sku, next.name, next.description, next.brand, next.category, next.status, auth.userId, id],
    );

    for (const attribute of input.attributes ?? []) {
      const def = ATTRIBUTE_BY_KEY[attribute.key];
      if (!def) throw badRequest(`Unknown attribute "${attribute.key}"`);
      const existing = await db.one('select id from product_attributes where product_id = $1 and key = $2', [
        id,
        attribute.key,
      ]);
      if (existing) {
        await db.query(
          `update product_attributes set value = $1, unit = $2, status = $3, confidence = 1, source_id = null
            where id = $4`,
          [attribute.value, attribute.unit ?? def.unit, attributeStatus, existing.id],
        );
      } else {
        await db.query(
          `insert into product_attributes
             (organization_id, product_id, key, label, group_name, value, unit, data_type, confidence, status)
           values ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9)`,
          [
            auth.organizationId,
            id,
            attribute.key,
            def.label,
            def.group,
            attribute.value,
            attribute.unit ?? def.unit,
            def.dataType,
            attributeStatus,
          ],
        );
      }
    }

    if (input.status === 'approved' && !auth.isInternal) {
      await db.query(
        "update product_attributes set status = 'approved' where product_id = $1 and status <> 'rejected'",
        [id],
      );
    }

    await refreshProductMetrics(auth.organizationId, id);
    if (input.sku !== undefined || input.name !== undefined || input.attributes) {
      await validateProduct(auth.organizationId, id);
    }
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: input.status === 'approved' ? 'product.approved' : 'product.updated',
      entityType: 'product',
      entityId: id,
      metadata: { fields: Object.keys(input), sku: next.sku },
    });

    return { ok: true };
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
      if (!input.value) throw badRequest('A value is required for this bulk action');
      const column = input.action === 'set_category' ? 'category' : 'brand';
      await db.query(`update products set ${column} = $1 where id = any($2::uuid[])`, [input.value, allowed]);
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
        const attribute = await db.one<{ id: string; unit: string | null }>(
          'select id, unit from product_attributes where product_id = $1 and key = $2',
          [issue.product_id, issue.field],
        );
        if (attribute) {
          const definition = ATTRIBUTE_BY_KEY[issue.field];
          const isUnitOnly = definition?.unit === issue.suggestion;
          await db.query(
            `update product_attributes set value = case when $1 then value else $2 end,
                    unit = case when $1 then $3 else unit end, status = $5, confidence = 1
              where id = $4`,
            [isUnitOnly, issue.suggestion, issue.suggestion, attribute.id, auth.isInternal ? 'suggested' : 'approved'],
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
    return { issues: rows, recentJobs: jobs.map(mapJob) };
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
