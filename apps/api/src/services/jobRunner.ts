import { getDb } from '../db/index.js';
import { getStorage } from '../storage/index.js';
import { extractFromBuffer } from './extract/index.js';
import { persistExtraction, validateProduct } from './ingestion.js';
import { recordAudit } from '../lib/audit.js';

export async function runIngestionJob(jobId: string): Promise<void> {
  const db = await getDb();
  const job = await db.one<{
    id: string;
    organization_id: string;
    project_id: string;
    file_id: string;
    attempts: number;
  }>('select * from ingestion_jobs where id = $1', [jobId]);
  if (!job) return;

  const file = await db.one<{ file_name: string; storage_key: string; uploaded_by: string | null }>(
    'select file_name, storage_key, uploaded_by from uploaded_files where id = $1',
    [job.file_id],
  );
  if (!file) {
    await db.query("update ingestion_jobs set status = 'failed', error = 'The uploaded file no longer exists', finished_at = now() where id = $1", [jobId]);
    return;
  }

  const started = Date.now();
  await db.query(
    "update ingestion_jobs set status = 'running', stage = 'reading file', progress = 8, started_at = now() where id = $1",
    [jobId],
  );
  await db.query("update uploaded_files set status = 'processing', error_message = null where id = $1", [job.file_id]);

  try {
    const buffer = await getStorage().get(file.storage_key);
    const extraction = await extractFromBuffer(buffer, file.file_name);

    await db.query(
      "update ingestion_jobs set stage = 'structuring products', progress = 25 where id = $1",
      [jobId],
    );

    const createdIds: string[] = [];
    let created = 0;
    let updated = 0;
    let attributes = 0;
    let conflicts = 0;

    for (let i = 0; i < extraction.products.length; i++) {
      const product = extraction.products[i]!;
      const res = await persistExtraction({
        organizationId: job.organization_id,
        projectId: job.project_id,
        fileId: job.file_id,
        userId: file.uploaded_by,
        product,
      });
      createdIds.push(res.productId);
      if (res.created) created++;
      else updated++;
      attributes += res.attributes;
      conflicts += res.conflicts;
      if (i % 5 === 0 || i === extraction.products.length - 1) {
        const progress = 25 + Math.round(((i + 1) / extraction.products.length) * 55);
        await db.query('update ingestion_jobs set progress = $1, stage = $2 where id = $3', [
          progress,
          `structuring products (${i + 1}/${extraction.products.length})`,
          jobId,
        ]);
      }
    }

    await db.query("update ingestion_jobs set stage = 'validating', progress = 85 where id = $1", [jobId]);
    const uniqueIds = [...new Set(createdIds)];
    for (const id of uniqueIds) {
      await validateProduct(job.organization_id, id);
    }

    const issues = await db.one<{ n: number }>(
      `select count(*)::int as n from validation_issues
        where product_id = any($1::uuid[]) and status = 'open' and created_at > now() - interval '10 minutes'`,
      [uniqueIds],
    );

    const warnings = [...new Set(extraction.warnings)].slice(0, 40);
    const stats = {
      rowsSeen: extraction.rowsSeen,
      productsCreated: created,
      productsUpdated: updated,
      attributesExtracted: attributes,
      issuesRaised: issues?.n ?? 0,
      sheets: extraction.sheets.slice(0, 30),
      durationMs: Date.now() - started,
      provider: extraction.provider,
      warnings,
      conflicts,
    };

    await db.query(
      `update ingestion_jobs
          set status = 'succeeded', stage = 'complete', progress = 100, stats = $1::jsonb, finished_at = now()
        where id = $2`,
      [JSON.stringify(stats), jobId],
    );
    await db.query("update uploaded_files set status = 'processed', error_message = null where id = $1", [
      job.file_id,
    ]);
    await db.query('update catalogue_projects set updated_at = now() where id = $1', [job.project_id]);

    await recordAudit(null, {
      organizationId: job.organization_id,
      actorId: file.uploaded_by,
      action: 'ingestion.succeeded',
      entityType: 'ingestion_job',
      entityId: jobId,
      metadata: { fileName: file.file_name, ...stats },
    });
  } catch (err) {
    const message = (err as Error).message || 'Unknown processing failure';
    const failedStats = {
      durationMs: Date.now() - started,
      warnings: [message],
      attempts: job.attempts + 1,
    };
    await db.query(
      `update ingestion_jobs
          set status = 'failed', stage = 'failed', error = $1, stats = $2::jsonb, finished_at = now()
        where id = $3`,
      [message, JSON.stringify(failedStats), jobId],
    );
    await db.query("update uploaded_files set status = 'failed', error_message = $1 where id = $2", [
      message,
      job.file_id,
    ]);
    await recordAudit(null, {
      organizationId: job.organization_id,
      actorId: file.uploaded_by,
      action: 'ingestion.failed',
      entityType: 'ingestion_job',
      entityId: jobId,
      metadata: { fileName: file.file_name, error: message },
    });
  }
}

export async function claimNextJob(): Promise<string | null> {
  const db = await getDb();
  const candidate = await db.one<{ id: string }>(
    "select id from ingestion_jobs where status = 'queued' order by created_at asc limit 1",
  );
  if (!candidate) return null;
  const claimed = await db.one<{ id: string }>(
    "update ingestion_jobs set status = 'running', stage = 'starting', progress = 2 where id = $1 and status = 'queued' returning id",
    [candidate.id],
  );
  return claimed?.id ?? null;
}
