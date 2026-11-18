import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { getDb } from '../db/index.js';
import { env } from '../env.js';
import { requireAuth } from '../lib/context.js';
import { requirePermission } from '../lib/permissions.js';
import { badRequest, forbidden, notFound, tooLarge } from '../lib/errors.js';
import { getStorage, newStorageKey, verifyStorageToken } from '../storage/index.js';
import { recordAudit } from '../lib/audit.js';

export function mapFile(row: Record<string, unknown>) {
  return {
    id: row.id as string,
    organizationId: row.organization_id as string,
    projectId: row.project_id as string,
    fileName: row.file_name as string,
    mimeType: row.mime_type as string,
    sizeBytes: Number(row.size_bytes),
    checksum: row.checksum as string,
    status: row.status as string,
    errorMessage: (row.error_message as string) ?? null,
    storageKey: row.storage_key as string,
    uploadedBy: (row.uploaded_by as string) ?? null,
    createdAt: new Date(row.created_at as string).toISOString(),
  };
}

export function mapJob(row: Record<string, unknown>) {
  return {
    id: row.id as string,
    organizationId: row.organization_id as string,
    projectId: row.project_id as string,
    fileId: row.file_id as string,
    status: row.status as string,
    stage: row.stage as string,
    progress: Number(row.progress),
    error: (row.error as string) ?? null,
    stats: (row.stats as Record<string, unknown>) ?? {},
    startedAt: row.started_at ? new Date(row.started_at as string).toISOString() : null,
    finishedAt: row.finished_at ? new Date(row.finished_at as string).toISOString() : null,
    createdAt: new Date(row.created_at as string).toISOString(),
  };
}

const EXTENSION_MIME: Record<string, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  csv: 'text/csv',
  pdf: 'application/pdf',
  zip: 'application/zip',
};

function validateMagic(fileName: string, buffer: Buffer): string | null {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  if (buffer.length === 0) return 'The file is empty';
  if (ext === 'pdf' && buffer.subarray(0, 5).toString() !== '%PDF-') {
    return 'This file has a .pdf extension but does not contain a valid PDF header';
  }
  if (['xlsx', 'zip', 'xls'].includes(ext) && !(buffer[0] === 0x50 && buffer[1] === 0x4b)) {
    if (ext === 'xls') return 'Legacy .xls (BIFF) files are not supported. Re-save as .xlsx and upload again.';
    return `This ${ext} file is not a valid ZIP container and appears to be corrupt`;
  }
  return null;
}

export async function registerFileRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/projects/:id/files', async (request, reply) => {
    const auth = requirePermission(request.auth, 'files:write');
    const { id: projectId } = request.params as { id: string };
    const db = await getDb();
    const project = await db.one('select id from catalogue_projects where id = $1 and organization_id = $2', [
      projectId,
      auth.organizationId,
    ]);
    if (!project) throw notFound('Catalogue project not found');

    if (!request.isMultipart()) throw badRequest('Upload must be multipart/form-data');
    const storage = getStorage();
    const accepted: ReturnType<typeof mapFile>[] = [];
    const rejected: { fileName: string; reason: string }[] = [];

    for await (const part of request.parts()) {
      if (part.type !== 'file') continue;
      const fileName = part.filename ?? 'unnamed';
      const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
      if (!env.allowedExtensions.includes(ext)) {
        rejected.push({ fileName, reason: `Unsupported file type .${ext}` });
        part.file.resume();
        continue;
      }
      let buffer: Buffer;
      try {
        buffer = await part.toBuffer();
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === 'FST_REQ_FILE_TOO_LARGE') throw tooLarge(`"${fileName}" exceeds the ${env.maxUploadMb} MB limit`);
        throw badRequest(`Could not read "${fileName}"`);
      }

      const magicError = validateMagic(fileName, buffer);
      if (magicError) {
        rejected.push({ fileName, reason: magicError });
        continue;
      }

      const checksum = createHash('sha256').update(buffer).digest('hex');
      const storageKey = newStorageKey(auth.organizationId, projectId, fileName);
      await storage.put(storageKey, buffer, EXTENSION_MIME[ext] ?? 'application/octet-stream');

      const row = await db.one(
        `insert into uploaded_files
           (organization_id, project_id, file_name, mime_type, size_bytes, checksum, storage_key, status, uploaded_by)
         values ($1, $2, $3, $4, $5, $6, $7, 'queued', $8) returning *`,
        [auth.organizationId, projectId, fileName, EXTENSION_MIME[ext] ?? 'application/octet-stream', buffer.length, checksum, storageKey, auth.userId],
      );
      const job = await db.one(
        `insert into ingestion_jobs (organization_id, project_id, file_id, status, stage, progress)
         values ($1, $2, $3, 'queued', 'queued', 0) returning *`,
        [auth.organizationId, projectId, row!.id],
      );
      accepted.push(mapFile(row!));
      await recordAudit(request, {
        organizationId: auth.organizationId,
        actorId: auth.userId,
        action: 'file.uploaded',
        entityType: 'uploaded_file',
        entityId: row!.id as string,
        metadata: { fileName, sizeBytes: buffer.length, jobId: job!.id },
      });
    }

    if (accepted.length === 0) {
      return reply.code(400).send({
        error: rejected[0]?.reason ?? 'No files were uploaded',
        rejected,
      });
    }
    return reply.code(201).send({ files: accepted, rejected });
  });

  app.get('/api/projects/:id/files', async (request) => {
    const auth = requireAuth(request.auth);
    const { id: projectId } = request.params as { id: string };
    const db = await getDb();
    const rows = await db.query(
      `select * from uploaded_files where project_id = $1 and organization_id = $2 order by created_at desc`,
      [projectId, auth.organizationId],
    );
    return rows.map(mapFile);
  });

  app.get('/api/files/:id/download', async (request) => {
    const auth = requireAuth(request.auth);
    const { id } = request.params as { id: string };
    const db = await getDb();
    const row = await db.one(
      'select file_name, storage_key from uploaded_files where id = $1 and organization_id = $2',
      [id, auth.organizationId],
    );
    if (!row) throw notFound('File not found');
    const url = await getStorage().signedUrl(row.storage_key as string, row.file_name as string);
    return { url, fileName: row.file_name };
  });

  /** Signed, short-lived download endpoint for the local storage driver. */
  app.get('/api/files/raw', async (request, reply) => {
    const { token } = request.query as { token?: string };
    if (!token) throw forbidden('A signed download token is required');
    const { key, fileName } = verifyStorageToken(token);
    const data = await getStorage().get(key);
    return reply
      .header('Content-Type', 'application/octet-stream')
      .header('Content-Disposition', `attachment; filename="${fileName.replace(/"/g, '')}"`)
      .send(data);
  });

  app.get('/api/projects/:id/jobs', async (request) => {
    const auth = requireAuth(request.auth);
    const { id: projectId } = request.params as { id: string };
    const db = await getDb();
    const rows = await db.query(
      `select j.*, f.file_name from ingestion_jobs j join uploaded_files f on f.id = j.file_id
        where j.project_id = $1 and j.organization_id = $2 order by j.created_at desc limit 100`,
      [projectId, auth.organizationId],
    );
    return rows.map((r) => ({ ...mapJob(r), fileName: r.file_name as string }));
  });

  app.get('/api/jobs/:id', async (request) => {
    const auth = requireAuth(request.auth);
    const { id } = request.params as { id: string };
    const db = await getDb();
    const row = await db.one('select * from ingestion_jobs where id = $1 and organization_id = $2', [
      id,
      auth.organizationId,
    ]);
    if (!row) throw notFound('Ingestion job not found');
    return mapJob(row);
  });

  app.post('/api/files/:id/process', async (request, reply) => {
    const auth = requirePermission(request.auth, 'files:write');
    const { id } = request.params as { id: string };
    const db = await getDb();
    const file = await db.one('select * from uploaded_files where id = $1 and organization_id = $2', [
      id,
      auth.organizationId,
    ]);
    if (!file) throw notFound('File not found');
    const job = await db.one(
      `insert into ingestion_jobs (organization_id, project_id, file_id, status, stage, progress)
       values ($1, $2, $3, 'queued', 'queued', 0) returning *`,
      [auth.organizationId, file.project_id, id],
    );
    await db.query("update uploaded_files set status = 'queued', error_message = null where id = $1", [id]);
    return reply.code(202).send(mapJob(job!));
  });

  app.post('/api/jobs/:id/retry', async (request, reply) => {
    const auth = requirePermission(request.auth, 'files:write');
    const { id } = request.params as { id: string };
    const db = await getDb();
    const job = await db.one(
      `select * from ingestion_jobs where id = $1 and organization_id = $2`,
      [id, auth.organizationId],
    );
    if (!job) throw notFound('Ingestion job not found');
    if (job.status === 'queued' || job.status === 'running') {
      throw badRequest('This job is already in progress');
    }
    const updated = await db.one(
      `update ingestion_jobs
          set status = 'queued', stage = 'queued', progress = 0, error = null,
              attempts = attempts + 1, started_at = null, finished_at = null
        where id = $1 returning *`,
      [id],
    );
    await db.query("update uploaded_files set status = 'queued', error_message = null where id = $1", [job.file_id]);
    return reply.code(202).send(mapJob(updated!));
  });

  app.delete('/api/files/:id', async (request) => {
    const auth = requirePermission(request.auth, 'files:write');
    const { id } = request.params as { id: string };
    const db = await getDb();
    const file = await db.one('select storage_key from uploaded_files where id = $1 and organization_id = $2', [
      id,
      auth.organizationId,
    ]);
    if (!file) throw notFound('File not found');
    await db.query('delete from uploaded_files where id = $1', [id]);
    await getStorage()
      .remove(file.storage_key as string)
      .catch(() => undefined);
    return { ok: true };
  });
}
