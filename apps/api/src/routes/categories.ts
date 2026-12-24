import type { FastifyInstance } from 'fastify';
import {
  applyAttributeTemplateSchema,
  attributeTemplateSchema,
  categoryAttributeInputSchema,
  createCategorySchema,
  updateCategorySchema,
} from '@catalogos/shared';
import { getDb } from '../db/index.js';
import { requireAuth } from '../lib/context.js';
import { requirePermission } from '../lib/permissions.js';
import { badRequest, notFound } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import {
  applyAttributeTemplate,
  assertCategory,
  deleteCategory,
  deleteCategoryAttribute,
  loadCategoryAttributes,
  loadCategoryTree,
  updateCategory,
  upsertCategoryAttribute,
} from '../services/pim.js';

interface TemplateRow {
  id: string;
  organization_id: string;
  name: string;
  description: string | null;
  attributes: unknown;
  created_at: string;
  updated_at: string;
}

function mapTemplate(row: TemplateRow) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    description: row.description,
    attributes: Array.isArray(row.attributes) ? row.attributes : [],
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      ('code' in error ? (error as { code?: string }).code === '23505' : false),
  );
}

async function siblingExists(
  organizationId: string,
  parentId: string | null,
  name: string,
  excludeId?: string,
): Promise<boolean> {
  const db = await getDb();
  const row = await db.one(
    `select id from product_categories
      where organization_id = $1
        and coalesce(parent_id, '00000000-0000-0000-0000-000000000000'::uuid)
            = coalesce($2::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
        and lower(name) = lower($3)
        and ($4::uuid is null or id <> $4)`,
    [organizationId, parentId, name, excludeId ?? null],
  );
  return Boolean(row);
}

async function assertTemplate(organizationId: string, templateId: string): Promise<TemplateRow> {
  const db = await getDb();
  const row = await db.one<TemplateRow>(
    'select * from attribute_templates where id = $1 and organization_id = $2',
    [templateId, organizationId],
  );
  if (!row) throw notFound('Attribute template not found');
  return row;
}

export async function registerCategoryRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/categories', async (request) => {
    const auth = requireAuth(request.auth);
    return { items: await loadCategoryTree(auth.organizationId) };
  });

  app.post('/api/categories', async (request, reply) => {
    const auth = requirePermission(request.auth, 'organization:manage');
    const input = createCategorySchema.parse(request.body);
    if (input.parentId) await assertCategory(auth.organizationId, input.parentId);
    if (input.templateId) await assertTemplate(auth.organizationId, input.templateId);
    if (await siblingExists(auth.organizationId, input.parentId ?? null, input.name)) {
      throw badRequest('A category with that name already exists under the same parent');
    }
    const db = await getDb();
    const row = await db.one<{ id: string }>(
      `insert into product_categories
         (organization_id, parent_id, name, description, scheme, external_code, template_id, sort_order)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [
        auth.organizationId,
        input.parentId ?? null,
        input.name,
        input.description ?? null,
        input.scheme,
        input.externalCode ?? null,
        input.templateId ?? null,
        input.sortOrder ?? 0,
      ],
    );
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'category.created',
      entityType: 'category',
      entityId: row!.id,
      metadata: { name: input.name, parentId: input.parentId ?? null, scheme: input.scheme },
    });
    return reply.code(201).send({ id: row!.id });
  });

  app.patch('/api/categories/:id', async (request) => {
    const auth = requirePermission(request.auth, 'organization:manage');
    const { id } = request.params as { id: string };
    const input = updateCategorySchema.parse(request.body);
    const current = await assertCategory(auth.organizationId, id);
    const nextName = input.name ?? current.name;
    const nextParent = input.parentId !== undefined ? input.parentId : current.parent_id;
    if (await siblingExists(auth.organizationId, nextParent ?? null, nextName, id)) {
      throw badRequest('A category with that name already exists under the same parent');
    }
    await updateCategory(auth.organizationId, id, input);
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'category.updated',
      entityType: 'category',
      entityId: id,
      metadata: { fields: Object.keys(input) },
    });
    return { ok: true };
  });

  app.delete('/api/categories/:id', async (request) => {
    const auth = requirePermission(request.auth, 'organization:manage');
    const { id } = request.params as { id: string };
    await deleteCategory(auth.organizationId, id);
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'category.deleted',
      entityType: 'category',
      entityId: id,
    });
    return { ok: true };
  });

  app.get('/api/categories/:id/attributes', async (request) => {
    const auth = requireAuth(request.auth);
    const { id } = request.params as { id: string };
    await assertCategory(auth.organizationId, id);
    return { items: await loadCategoryAttributes(auth.organizationId, id) };
  });

  app.post('/api/categories/:id/attributes', async (request, reply) => {
    const auth = requirePermission(request.auth, 'organization:manage');
    const { id } = request.params as { id: string };
    const input = categoryAttributeInputSchema.parse(request.body);
    try {
      const row = await upsertCategoryAttribute(auth.organizationId, id, input);
      await recordAudit(request, {
        organizationId: auth.organizationId,
        actorId: auth.userId,
        action: 'category.attribute_updated',
        entityType: 'category',
        entityId: id,
        metadata: { key: input.key, required: Boolean(input.required) },
      });
      return reply.code(201).send(row);
    } catch (error) {
      if (isUniqueViolation(error)) throw badRequest('That attribute key already exists in this category');
      throw error;
    }
  });

  app.delete('/api/categories/:id/attributes/:attributeId', async (request) => {
    const auth = requirePermission(request.auth, 'organization:manage');
    const { id, attributeId } = request.params as { id: string; attributeId: string };
    await deleteCategoryAttribute(auth.organizationId, id, attributeId);
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'category.attribute_deleted',
      entityType: 'category',
      entityId: id,
      metadata: { attributeId },
    });
    return { ok: true };
  });

  app.post('/api/categories/:id/apply-template', async (request) => {
    const auth = requirePermission(request.auth, 'organization:manage');
    const { id } = request.params as { id: string };
    const input = applyAttributeTemplateSchema.parse(request.body);
    const result = await applyAttributeTemplate(auth.organizationId, id, input.templateId, input.overwrite ?? false);
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'category.template_applied',
      entityType: 'category',
      entityId: id,
      metadata: { templateId: input.templateId, ...result },
    });
    return result;
  });

  app.get('/api/attribute-templates', async (request) => {
    const auth = requireAuth(request.auth);
    const db = await getDb();
    const rows = await db.query<TemplateRow>(
      'select * from attribute_templates where organization_id = $1 order by name',
      [auth.organizationId],
    );
    return { items: rows.map(mapTemplate) };
  });

  app.post('/api/attribute-templates', async (request, reply) => {
    const auth = requirePermission(request.auth, 'organization:manage');
    const input = attributeTemplateSchema.parse(request.body);
    const db = await getDb();
    const existing = await db.one('select id from attribute_templates where organization_id = $1 and lower(name) = lower($2)', [
      auth.organizationId,
      input.name,
    ]);
    if (existing) throw badRequest('An attribute template with that name already exists');
    const row = await db.one<TemplateRow>(
      `insert into attribute_templates (organization_id, name, description, attributes)
       values ($1, $2, $3, $4::jsonb) returning *`,
      [auth.organizationId, input.name, input.description ?? null, JSON.stringify(input.attributes)],
    );
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'attribute_template.created',
      entityType: 'attribute_template',
      entityId: row!.id,
      metadata: { name: input.name, attributes: input.attributes.length },
    });
    return reply.code(201).send(mapTemplate(row!));
  });

  app.patch('/api/attribute-templates/:id', async (request) => {
    const auth = requirePermission(request.auth, 'organization:manage');
    const { id } = request.params as { id: string };
    const input = attributeTemplateSchema.partial().parse(request.body);
    await assertTemplate(auth.organizationId, id);
    if (input.name) {
      const db = await getDb();
      const duplicate = await db.one(
        'select id from attribute_templates where organization_id = $1 and lower(name) = lower($2) and id <> $3',
        [auth.organizationId, input.name, id],
      );
      if (duplicate) throw badRequest('An attribute template with that name already exists');
    }
    const db = await getDb();
    await db.query(
      `update attribute_templates
          set name = coalesce($1, name),
              description = case when $2::boolean then $3 else description end,
              attributes = case when $4::boolean then $5::jsonb else attributes end,
              updated_at = now()
        where id = $6 and organization_id = $7`,
      [
        input.name ?? null,
        input.description !== undefined,
        input.description ?? null,
        input.attributes !== undefined,
        input.attributes ? JSON.stringify(input.attributes) : '[]',
        id,
        auth.organizationId,
      ],
    );
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'attribute_template.updated',
      entityType: 'attribute_template',
      entityId: id,
      metadata: { fields: Object.keys(input) },
    });
    return { ok: true };
  });

  app.delete('/api/attribute-templates/:id', async (request) => {
    const auth = requirePermission(request.auth, 'organization:manage');
    const { id } = request.params as { id: string };
    await assertTemplate(auth.organizationId, id);
    const db = await getDb();
    await db.query('delete from attribute_templates where id = $1 and organization_id = $2', [id, auth.organizationId]);
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'attribute_template.deleted',
      entityType: 'attribute_template',
      entityId: id,
    });
    return { ok: true };
  });
}
