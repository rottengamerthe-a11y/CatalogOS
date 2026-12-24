import type { FastifyInstance } from 'fastify';
import { createExportSchema, createTemplateSchema } from '@catalogos/shared';
import { getDb } from '../db/index.js';
import { requireAuth } from '../lib/context.js';
import { requirePermission } from '../lib/permissions.js';
import { badRequest, notFound } from '../lib/errors.js';
import { getStorage } from '../storage/index.js';
import { runExport, validateExportMapping } from '../services/export.js';
import { recordAudit } from '../lib/audit.js';

function mapExport(row: Record<string, unknown>) {
  return {
    id: row.id as string,
    organizationId: row.organization_id as string,
    projectId: row.project_id as string,
    templateId: (row.template_id as string) ?? null,
    format: row.format as string,
    status: row.status as string,
    productCount: Number(row.product_count ?? 0),
    errorMessage: (row.error_message as string) ?? null,
    errors: (row.errors as unknown[]) ?? [],
    createdBy: (row.created_by as string) ?? null,
    createdAt: new Date(row.created_at as string).toISOString(),
    finishedAt: row.finished_at ? new Date(row.finished_at as string).toISOString() : null,
    fileName: (row.file_name as string) ?? null,
    errorReportFileName: row.error_report_key ? 'validation-errors.csv' : null,
  };
}

function mapTemplate(row: Record<string, unknown>) {
  return {
    id: row.id as string,
    organizationId: row.organization_id as string,
    name: row.name as string,
    format: row.format as string,
    mapping: row.mapping,
    filters: row.filters,
    isDefault: Boolean(row.is_default),
    createdAt: new Date(row.created_at as string).toISOString(),
  };
}

export async function registerExportRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/export-templates', async (request) => {
    const auth = requireAuth(request.auth);
    const db = await getDb();
    const rows = await db.query('select * from export_templates where organization_id = $1 order by is_default desc, name', [
      auth.organizationId,
    ]);
    return rows.map(mapTemplate);
  });

  app.post('/api/export-templates', async (request, reply) => {
    const auth = requirePermission(request.auth, 'exports:write');
    const input = createTemplateSchema.parse(request.body);
    await validateExportMapping(auth.organizationId, input.mapping);
    const db = await getDb();
    if (input.isDefault) {
      await db.query('update export_templates set is_default = false where organization_id = $1', [auth.organizationId]);
    }
    const row = await db.one(
      `insert into export_templates (organization_id, name, format, mapping, filters, is_default)
       values ($1, $2, $3, $4::jsonb, $5::jsonb, $6) returning *`,
      [
        auth.organizationId,
        input.name,
        input.format,
        JSON.stringify(input.mapping),
        JSON.stringify(input.filters ?? {}),
        input.isDefault ?? false,
      ],
    );
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'export_template.created',
      entityType: 'export_template',
      entityId: row!.id as string,
      metadata: { name: input.name, format: input.format },
    });
    return reply.code(201).send(mapTemplate(row!));
  });

  app.delete('/api/export-templates/:id', async (request) => {
    const auth = requirePermission(request.auth, 'exports:write');
    const { id } = request.params as { id: string };
    const db = await getDb();
    const row = await db.one('select id from export_templates where id = $1 and organization_id = $2', [
      id,
      auth.organizationId,
    ]);
    if (!row) throw notFound('Export template not found');
    await db.query('delete from export_templates where id = $1', [id]);
    return { ok: true };
  });

  app.get('/api/exports', async (request) => {
    const auth = requireAuth(request.auth);
    const { projectId } = request.query as { projectId?: string };
    const db = await getDb();
    const rows = projectId
      ? await db.query('select * from export_jobs where organization_id = $1 and project_id = $2 order by created_at desc limit 50', [
          auth.organizationId,
          projectId,
        ])
      : await db.query('select * from export_jobs where organization_id = $1 order by created_at desc limit 50', [
          auth.organizationId,
        ]);
    return rows.map(mapExport);
  });

  app.get('/api/exports/:id', async (request) => {
    const auth = requireAuth(request.auth);
    const { id } = request.params as { id: string };
    const db = await getDb();
    const row = await db.one('select * from export_jobs where id = $1 and organization_id = $2', [
      id,
      auth.organizationId,
    ]);
    if (!row) throw notFound('Export not found');
    return mapExport(row);
  });

  app.post('/api/exports', async (request, reply) => {
    const auth = requirePermission(request.auth, 'exports:write');
    const input = createExportSchema.parse(request.body);
    const db = await getDb();
    const project = await db.one('select id, name from catalogue_projects where id = $1 and organization_id = $2', [
      input.projectId,
      auth.organizationId,
    ]);
    if (!project) throw notFound('Catalogue project not found');

    if (input.templateId) {
      const template = await db.one('select id from export_templates where id = $1 and organization_id = $2', [
        input.templateId,
        auth.organizationId,
      ]);
      if (!template) throw badRequest('The selected export template does not exist');
    }
    if (input.mapping) await validateExportMapping(auth.organizationId, input.mapping);

    const result = await runExport({
      organizationId: auth.organizationId,
      userId: auth.userId,
      projectId: input.projectId,
      format: input.format,
      templateId: input.templateId ?? null,
      productIds: input.productIds,
      filters: input.filters,
      mapping: input.mapping,
    });

    const job = await db.one('select * from export_jobs where id = $1', [result.jobId]);
    return reply.code(result.status === 'succeeded' ? 201 : 422).send({
      ...mapExport(job!),
      message:
        result.status === 'failed'
          ? 'The export was blocked by validation errors. Download the error report for details.'
          : `${result.excludedProducts > 0 ? `${result.excludedProducts} product(s) were excluded and listed in the error report. ` : ''}Export ready.`,
    });
  });

  app.get('/api/exports/:id/download', async (request) => {
    const auth = requireAuth(request.auth);
    const { id } = request.params as { id: string };
    const db = await getDb();
    const row = await db.one<{ storage_key: string; file_name: string; status: string }>(
      'select storage_key, file_name, status from export_jobs where id = $1 and organization_id = $2',
      [id, auth.organizationId],
    );
    if (!row) throw notFound('Export not found');
    if (row.status !== 'succeeded' || !row.storage_key) throw badRequest('This export did not produce a file');
    const url = await getStorage().signedUrl(row.storage_key, row.file_name);
    return { url, fileName: row.file_name };
  });

  app.get('/api/exports/:id/error-report', async (request) => {
    const auth = requireAuth(request.auth);
    const { id } = request.params as { id: string };
    const db = await getDb();
    const row = await db.one<{ error_report_key: string | null }>(
      'select error_report_key from export_jobs where id = $1 and organization_id = $2',
      [id, auth.organizationId],
    );
    if (!row) throw notFound('Export not found');
    if (!row.error_report_key) throw notFound('This export has no error report');
    const url = await getStorage().signedUrl(row.error_report_key, 'validation-errors.csv');
    return { url, fileName: 'validation-errors.csv' };
  });
}
