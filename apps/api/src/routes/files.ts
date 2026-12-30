import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import type { DocumentFormat, DocumentMetadata } from '@catalogos/shared';
import { getDb } from '../db/index.js';
import { env } from '../env.js';
import { requireAuth } from '../lib/context.js';
import { requirePermission } from '../lib/permissions.js';
import {
  badRequest,
  conflict,
  forbidden,
  HttpError,
  isUniqueViolation,
  notFound,
  tooLarge,
} from '../lib/errors.js';
import { getStorage, newStorageKey, verifyStorageToken } from '../storage/index.js';
import { recordAudit } from '../lib/audit.js';
import {
  DOCUMENT_MIME,
  assertDocumentContent,
  documentFormatFromFileName,
  sanitizeFileName,
} from '../services/documents/index.js';

function asMetadata(value: unknown): DocumentMetadata | Record<string, never> {
  if (value == null) return {};
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as DocumentMetadata;
    } catch {
      return {};
    }
  }
  return value as DocumentMetadata;
}

export function mapFile(row: Record<string, unknown>) {
  return {
    id: row.id as string,
    organizationId: row.organization_id as string,
    projectId: row.project_id as string,
    fileName: row.file_name as string,
    format: (row.format as DocumentFormat | null) ?? null,
    mimeType: row.mime_type as string,
    sizeBytes: Number(row.size_bytes),
    checksum: row.checksum as string,
    status: row.status as string,
    errorMessage: (row.error_message as string) ?? null,
    metadata: asMetadata(row.metadata),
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
    attempts: Number(row.attempts ?? 0),
    recoveryAttempts: Number(row.recovery_attempts ?? 0),
    manualRetryAttempts: Number(row.manual_retry_attempts ?? 0),
    startedAt: row.started_at ? new Date(row.started_at as string).toISOString() : null,
    finishedAt: row.finished_at ? new Date(row.finished_at as string).toISOString() : null,
    createdAt: new Date(row.created_at as string).toISOString(),
  };
}

function hasActiveJob(status: unknown): boolean {
  return status === 'queued' || status === 'processing';
}

export async function registerFileRoutes(app: FastifyInstance): Promise<void> {
  // Uploads keep the larger ceiling; only JSON APIs use the global 5 MB limit.
  const uploadBodyLimit = Math.round(env.maxUploadMb * 1024 * 1024) + 1024 * 256;
  const maxFileBytes = Math.round(env.maxUploadMb * 1024 * 1024);

  app.post('/api/projects/:id/files', { bodyLimit: uploadBodyLimit }, async (request, reply) => {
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
      const rawName = part.filename ?? 'unnamed';

      let fileName: string;
      try {
        fileName = sanitizeFileName(rawName);
      } catch (error) {
        rejected.push({ fileName: rawName, reason: (error as Error).message });
        part.file.resume();
        continue;
      }

      // The extension selects the parser, but the declared multipart MIME type is
      // deliberately ignored: only the bytes decide whether the document is valid.
      const format = documentFormatFromFileName(fileName);
      if (!format || !env.allowedExtensions.includes(format)) {
        rejected.push({ fileName, reason: 'Unsupported file type. Upload a PDF, XLSX, XLS or CSV file.' });
        part.file.resume();
        continue;
      }

      let buffer: Buffer;
      try {
        buffer = await part.toBuffer();
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === 'FST_REQ_FILE_TOO_LARGE') {
          throw tooLarge(`"${fileName}" exceeds the ${env.maxUploadMb} MB limit`);
        }
        throw badRequest(`Could not read "${fileName}"`);
      }

      try {
        assertDocumentContent(buffer, format, maxFileBytes);
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        rejected.push({ fileName, reason: error.message });
        continue;
      }

      const checksum = createHash('sha256').update(buffer).digest('hex');
      const storageKey = newStorageKey(auth.organizationId, projectId, fileName);
      const mimeType = DOCUMENT_MIME[format];
      let storageWritten = false;
      await storage.put(storageKey, buffer, mimeType);
      storageWritten = true;

      let file: Record<string, unknown>;
      let job: Record<string, unknown>;
      try {
        const persisted = await db.transaction(async (tx) => {
          const insertedFile = await tx.one(
            `insert into uploaded_files
               (organization_id, project_id, file_name, format, mime_type, size_bytes, checksum, storage_key, status, metadata, uploaded_by)
             values ($1, $2, $3, $4, $5, $6, $7, $8, 'queued', '{}'::jsonb, $9) returning *`,
            [
              auth.organizationId,
              projectId,
              fileName,
              format,
              mimeType,
              buffer.length,
              checksum,
              storageKey,
              auth.userId,
            ],
          );
          const insertedJob = await tx.one(
            `insert into ingestion_jobs (organization_id, project_id, file_id, status, stage, progress)
             values ($1, $2, $3, 'queued', 'queued', 0) returning *`,
            [auth.organizationId, projectId, insertedFile!.id],
          );
          return { file: insertedFile!, job: insertedJob! };
        });
        file = persisted.file;
        job = persisted.job;
      } catch (dbErr) {
        if (storageWritten) {
          try {
            await storage.remove(storageKey);
          } catch (cleanupErr) {
            request.log.error(
              {
                err: cleanupErr,
                organizationId: auth.organizationId,
                projectId,
                storageKey,
              },
              'failed to remove orphaned storage object after upload database failure',
            );
          }
        }
        throw dbErr;
      }

      accepted.push(mapFile(file));
      await recordAudit(request, {
        organizationId: auth.organizationId,
        actorId: auth.userId,
        action: 'file.uploaded',
        entityType: 'uploaded_file',
        entityId: file.id as string,
        metadata: { fileName, format, sizeBytes: buffer.length, jobId: job.id },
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
    const auth = requirePermission(request.auth, 'files:read');
    const { id: projectId } = request.params as { id: string };
    const db = await getDb();
    const rows = await db.query(
      `select * from uploaded_files where project_id = $1 and organization_id = $2 order by created_at desc`,
      [projectId, auth.organizationId],
    );
    return rows.map(mapFile);
  });

  app.get('/api/files/:id', async (request) => {
    const auth = requirePermission(request.auth, 'files:read');
    const { id } = request.params as { id: string };
    const db = await getDb();
    const row = await db.one('select * from uploaded_files where id = $1 and organization_id = $2', [
      id,
      auth.organizationId,
    ]);
    if (!row) throw notFound('File not found');
    return mapFile(row);
  });

  app.get('/api/files/:id/download', async (request) => {
    const auth = requirePermission(request.auth, 'files:read');
    const { id } = request.params as { id: string };
    const db = await getDb();
    const row = await db.one(
      'select file_name, storage_key from uploaded_files where id = $1 and organization_id = $2',
      [id, auth.organizationId],
    );
    if (!row) throw notFound('File not found');
    // The storage key is never serialized to the client; only a short-lived,
    // signed URL is returned.
    const url = await getStorage().signedUrl(row.storage_key as string, row.file_name as string);
    return { url, fileName: row.file_name };
  });

  /** Signed, short-lived download endpoint for the local storage driver. */
  app.get('/api/files/raw', async (request, reply) => {
    const { token } = request.query as { token?: string };
    if (!token) throw forbidden('A signed download token is required');
    const { key, fileName } = verifyStorageToken(token);
    const data = await getStorage().get(key);
    // Strip quotes and control characters so a legacy file name can never inject a
    // header or break the Content-Disposition value.
    const safeName = fileName.replace(/["\r\n\u0000-\u001f\u007f]/g, '');
    return reply
      .header('Content-Type', 'application/octet-stream')
      .header('Content-Disposition', `attachment; filename="${safeName}"`)
      .send(data);
  });

  app.get('/api/projects/:id/jobs', async (request) => {
    const auth = requirePermission(request.auth, 'files:read');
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
    const auth = requirePermission(request.auth, 'files:read');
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

    const active = await db.one<{ id: string }>(
      "select id from ingestion_jobs where file_id = $1 and status in ('queued', 'processing') limit 1",
      [id],
    );
    if (active) throw badRequest('This file already has an ingestion job in progress');

    let job: Record<string, unknown>;
    try {
      job = await db.transaction(async (tx) => {
        const inserted = await tx.one(
          `insert into ingestion_jobs (organization_id, project_id, file_id, status, stage, progress)
           values ($1, $2, $3, 'queued', 'queued', 0) returning *`,
          [auth.organizationId, file.project_id, id],
        );
        await tx.query("update uploaded_files set status = 'queued', error_message = null where id = $1", [id]);
        return inserted!;
      });
    } catch (error) {
      // The partial unique index is the authoritative guard for concurrent requests.
      if (isUniqueViolation(error)) throw conflict('This file already has an ingestion job in progress');
      throw error;
    }
    return reply.code(202).send(mapJob(job));
  });

  app.post('/api/jobs/:id/retry', async (request, reply) => {
    const auth = requirePermission(request.auth, 'files:write');
    const { id } = request.params as { id: string };
    const db = await getDb();

    let updated: Record<string, unknown>;
    try {
      updated = await db.transaction(async (tx) => {
        const job = await tx.one<{
          id: string;
          organization_id: string;
          file_id: string;
          status: string;
          manual_retry_attempts: number;
        }>(
          `select id, organization_id, file_id, status, manual_retry_attempts
             from ingestion_jobs
            where id = $1 and organization_id = $2
            for update`,
          [id, auth.organizationId],
        );
        if (!job) throw notFound('Ingestion job not found');

        if (hasActiveJob(job.status)) {
          throw conflict('This job is already in progress');
        }
        if (job.status !== 'completed' && job.status !== 'failed') {
          throw conflict('This job cannot be retried in its current state');
        }
        if (Number(job.manual_retry_attempts ?? 0) >= env.workerMaxManualRetries) {
          throw conflict('This job has reached the maximum manual retry limit');
        }

        const activeSibling = await tx.one<{ id: string }>(
          `select id
             from ingestion_jobs
            where file_id = $1
              and organization_id = $2
              and status in ('queued', 'processing')
              and id <> $3
            limit 1`,
          [job.file_id, auth.organizationId, id],
        );
        if (activeSibling) throw conflict('This file already has another ingestion job in progress');

        const row = await tx.one(
          `update ingestion_jobs
              set status = 'queued',
                  stage = 'queued',
                  progress = 0,
                  error = null,
                  worker_id = null,
                  heartbeat_at = null,
                  lease_expires_at = null,
                  manual_retry_attempts = manual_retry_attempts + 1,
                  attempts = attempts + 1,
                  started_at = null,
                  finished_at = null
            where id = $1
              and organization_id = $2
              and status in ('completed', 'failed')
            returning *`,
          [id, auth.organizationId],
        );
        if (!row) {
          throw conflict('This job state changed concurrently and could not be retried');
        }
        await tx.query(
          "update uploaded_files set status = 'queued', error_message = null where id = $1 and organization_id = $2",
          [job.file_id, auth.organizationId],
        );
        return row;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw conflict('This file already has an ingestion job in progress');
      throw error;
    }
    return reply.code(202).send(mapJob(updated));
  });

  app.delete('/api/files/:id', async (request) => {
    const auth = requirePermission(request.auth, 'files:write');
    const { id } = request.params as { id: string };
    const db = await getDb();
    const file = await db.one('select storage_key, file_name from uploaded_files where id = $1 and organization_id = $2', [
      id,
      auth.organizationId,
    ]);
    if (!file) throw notFound('File not found');
    await db.query('delete from uploaded_files where id = $1 and organization_id = $2', [id, auth.organizationId]);
    // Storage cleanup is best-effort: the database row is the source of truth and
    // the random storage key is never reused.
    await getStorage()
      .remove(file.storage_key as string)
      .catch(() => undefined);
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'file.deleted',
      entityType: 'uploaded_file',
      entityId: id,
      metadata: { fileName: file.file_name },
    });
    return { ok: true };
  });
}
