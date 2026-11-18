import type { FastifyInstance } from 'fastify';
import { createProjectSchema, updateProjectSchema } from '@catalogos/shared';
import { getDb } from '../db/index.js';
import { requireAuth } from '../lib/context.js';
import { requirePermission } from '../lib/permissions.js';
import { notFound } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';

export function mapProject(row: Record<string, unknown>) {
  return {
    id: row.id as string,
    organizationId: row.organization_id as string,
    name: row.name as string,
    description: (row.description as string) ?? null,
    status: (row.status as 'active' | 'archived') ?? 'active',
    fileCount: Number(row.file_count ?? 0),
    productCount: Number(row.product_count ?? 0),
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

export async function registerProjectRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/projects', async (request) => {
    const auth = requireAuth(request.auth);
    const db = await getDb();
    const rows = await db.query(
      `select p.*,
              (select count(*) from uploaded_files f where f.project_id = p.id and f.status <> 'failed') as file_count,
              (select count(*) from products pr where pr.project_id = p.id) as product_count
         from catalogue_projects p
        where p.organization_id = $1
        order by p.status = 'active' desc, p.updated_at desc`,
      [auth.organizationId],
    );
    return rows.map(mapProject);
  });

  app.post('/api/projects', async (request, reply) => {
    const auth = requirePermission(request.auth, 'projects:write');
    const input = createProjectSchema.parse(request.body);
    const db = await getDb();
    const row = await db.one(
      `insert into catalogue_projects (organization_id, name, description, created_by)
       values ($1, $2, $3, $4) returning *`,
      [auth.organizationId, input.name, input.description ?? null, auth.userId],
    );
    const project = mapProject(row!);

    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'project.created',
      entityType: 'catalogue_project',
      entityId: project.id,
      metadata: { name: project.name },
    });
    return reply.code(201).send(project);
  });

  app.get('/api/projects/:id', async (request) => {
    const auth = requireAuth(request.auth);
    const { id } = request.params as { id: string };
    const db = await getDb();
    const row = await db.one(
      `select p.*,
              (select count(*) from uploaded_files f where f.project_id = p.id and f.status <> 'failed') as file_count,
              (select count(*) from products pr where pr.project_id = p.id) as product_count
         from catalogue_projects p where p.id = $1 and p.organization_id = $2`,
      [id, auth.organizationId],
    );
    if (!row) throw notFound('Catalogue project not found');
    return mapProject(row);
  });

  app.patch('/api/projects/:id', async (request) => {
    const auth = requirePermission(request.auth, 'projects:write');
    const { id } = request.params as { id: string };
    const input = updateProjectSchema.parse(request.body);
    const db = await getDb();
    const row = await db.one(
      `update catalogue_projects set
         name = coalesce($1, name),
         description = coalesce($2, description),
         status = coalesce($3, status)
       where id = $4 and organization_id = $5 returning *`,
      [input.name ?? null, input.description ?? null, input.status ?? null, id, auth.organizationId],
    );
    if (!row) throw notFound('Catalogue project not found');
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'project.updated',
      entityType: 'catalogue_project',
      entityId: id,
      metadata: input,
    });
    return mapProject(row);
  });

  app.delete('/api/projects/:id', async (request) => {
    const auth = requirePermission(request.auth, 'projects:write');
    const { id } = request.params as { id: string };
    const db = await getDb();
    const row = await db.one(
      "update catalogue_projects set status = 'archived' where id = $1 and organization_id = $2 returning id",
      [id, auth.organizationId],
    );
    if (!row) throw notFound('Catalogue project not found');
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'project.archived',
      entityType: 'catalogue_project',
      entityId: id,
    });
    return { ok: true };
  });
}
