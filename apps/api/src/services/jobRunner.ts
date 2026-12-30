import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { env } from '../env.js';
import { getDb } from '../db/index.js';
import { getStorage } from '../storage/index.js';
import { HttpError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { ProviderError } from '../providers/llm.js';
import type { ModelProvider } from '../providers/llm.js';
import { documentFormatFromFileName, parseDocumentMetadata } from './documents/index.js';
import { extractFromBuffer } from './extract/index.js';
import { persistExtractionBatch, persistRowOutcomes, validateProduct } from './ingestion.js';
import { consolidateExtractedProducts } from './persistence-consolidation.js';
import { JobOwnershipLostError, type JobFencing } from './job-fencing.js';

export { JobOwnershipLostError };

export const DEFAULT_JOB_LEASE_MS = 60_000;

export class JobShutdownAbortError extends Error {
  constructor(jobId: string) {
    super(`Ingestion job ${jobId} interrupted by worker shutdown timeout`);
    this.name = 'JobShutdownAbortError';
  }
}

export class JobExecutionTimeoutError extends Error {
  constructor(jobId: string, timeoutMs: number) {
    super(`Ingestion job ${jobId} exceeded execution timeout of ${timeoutMs}ms`);
    this.name = 'JobExecutionTimeoutError';
  }
}

export function generateWorkerId(prefix = 'worker'): string {
  const host = os.hostname().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'host';
  return `${prefix}-${host}-${process.pid}-${randomUUID().slice(0, 8)}`;
}

const PROCESS_WORKER_ID = generateWorkerId();

function redactDiagnosticText(input: string): string {
  return input
    .replace(/\b(sk-[a-zA-Z0-9_-]{8,}|Bearer\s+[a-zA-Z0-9._-]+)\b/gi, '[REDACTED]')
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[REDACTED_DSN]')
    .slice(0, 500);
}

function extractSafeErrorDiagnostics(
  err: unknown,
  failingStage: string | null,
): {
  failingStage: string | null;
  errorClass: string;
  errorCode: string | null;
  sqlState: string | null;
  diagnosticMessage: string;
} {
  const rec = err && typeof err === 'object' ? (err as Record<string, unknown>) : {};
  const errorClass =
    err instanceof Error && err.name
      ? err.name
      : typeof rec.name === 'string' && rec.name
        ? rec.name
        : typeof err;
  const rawCode = typeof rec.code === 'string' && rec.code.trim() ? rec.code.trim() : null;
  const sqlState = rawCode && /^[0-9A-Z]{5}$/i.test(rawCode) ? rawCode : null;
  const rawMessage = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  return {
    failingStage,
    errorClass,
    errorCode: rawCode,
    sqlState,
    diagnosticMessage: redactDiagnosticText(rawMessage),
  };
}

export interface RunIngestionOptions {
  /** Test seam; `undefined` uses the configured provider, `null` disables AI. */
  provider?: ModelProvider | null;
  /** Rollout mode override (defaults to `env.pdfEntityAssemblyMode`). */
  pdfEntityAssemblyMode?: 'legacy' | 'shadow' | 'enabled';
  /** Configurable deterministic batch size (defaults to `env.persistenceBatchSize`). */
  batchSize?: number;
  /** Explicit worker identity for ownership fencing and lease renewal. */
  workerId?: string;
  /** Lease duration in milliseconds (defaults to `DEFAULT_JOB_LEASE_MS`). */
  leaseDurationMs?: number;
  /** Heartbeat renewal interval in milliseconds (defaults to `leaseDurationMs / 3`). */
  heartbeatIntervalMs?: number;
  /** Optional abort signal triggered when shutdown grace period expires. */
  signal?: AbortSignal;
  /** Maximum execution duration in milliseconds (defaults to `env.jobExecutionTimeoutMs`). */
  executionTimeoutMs?: number;
  /** Test seam invoked after `assertOwned()` and immediately before `persistExtractionBatch()`. */
  onBeforeBatchPersist?: (batchIndex: number) => Promise<void> | void;
}

/**
 * Phase 3B ingestion:
 *   parse metadata -> deterministic extraction -> optional model fallback ->
 *   evidence persistence -> deterministic validation.
 *
 * Products are created in `needs_review`. Nothing is auto-approved, and a document
 * that contains no recognisable product completes with warnings instead of failing.
 */
export async function runIngestionJob(jobId: string, options: RunIngestionOptions = {}): Promise<void> {
  const db = await getDb();
  const job = await db.one<{
    id: string;
    organization_id: string;
    project_id: string;
    file_id: string;
    attempts: number;
    status: string;
    worker_id: string | null;
  }>('select * from ingestion_jobs where id = $1', [jobId]);
  if (!job) return;

  // Re-running a finished job would duplicate work (and potentially products).
  if (job.status !== 'queued' && job.status !== 'processing') return;

  // Refuse to hijack a processing job actively owned by another worker.
  if (options.workerId && job.status === 'processing' && job.worker_id && job.worker_id !== options.workerId) {
    return;
  }

  const ownerId = options.workerId ?? job.worker_id ?? generateWorkerId('direct');
  const leaseDurationMs = Math.max(100, options.leaseDurationMs ?? DEFAULT_JOB_LEASE_MS);
  const heartbeatIntervalMs = Math.max(25, options.heartbeatIntervalMs ?? Math.floor(leaseDurationMs / 3));

  const file = await db.one<{
    file_name: string;
    storage_key: string;
    uploaded_by: string | null;
    format: string | null;
  }>(
    'select file_name, storage_key, uploaded_by, format from uploaded_files where id = $1 and organization_id = $2',
    [job.file_id, job.organization_id],
  );
  if (!file) {
    await db.query(
      "update ingestion_jobs set status = 'failed', stage = 'failed', error = 'The uploaded file no longer exists', worker_id = null, lease_expires_at = null, heartbeat_at = null, finished_at = now() where id = $1 and organization_id = $2 and status in ('queued', 'processing')",
      [jobId, job.organization_id],
    );
    return;
  }

  const claimed = await db.transaction(async (tx) => {
    const row = await tx.one<{ id: string }>(
      `update ingestion_jobs
          set status = 'processing',
              stage = 'reading file',
              progress = 10,
              worker_id = $1,
              heartbeat_at = clock_timestamp(),
              lease_expires_at = clock_timestamp() + ($2::double precision * interval '1 millisecond'),
              started_at = coalesce(started_at, now())
        where id = $3
          and organization_id = $4
          and (
            status = 'queued'
            or (
              status = 'processing'
              and (worker_id is null or worker_id = $1)
              and (lease_expires_at is null or lease_expires_at > clock_timestamp())
            )
          )
        returning id`,
      [ownerId, leaseDurationMs, jobId, job.organization_id],
    );
    if (!row) return null;
    await tx.query("update uploaded_files set status = 'processing', error_message = null where id = $1 and organization_id = $2", [
      job.file_id,
      job.organization_id,
    ]);
    return row;
  });
  if (!claimed) return;

  const fencing: JobFencing = { jobId, organizationId: job.organization_id, workerId: ownerId };

  let ownershipLost = false;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let heartbeatInFlight = false;
  const stopHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const executionTimeoutMs = Math.max(50, options.executionTimeoutMs ?? env.jobExecutionTimeoutMs);
  const startedMonotonic = performance.now();
  const deadlineMonotonic = startedMonotonic + executionTimeoutMs;
  const executionController = new AbortController();
  let executionTimedOut = false;
  let shutdownAborted = Boolean(options.signal?.aborted);

  const onExternalAbort = () => {
    shutdownAborted = true;
    stopHeartbeat();
    executionController.abort(new JobShutdownAbortError(jobId));
  };

  if (options.signal) {
    if (options.signal.aborted) {
      onExternalAbort();
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const executionTimer = setTimeout(() => {
    if (!shutdownAborted) {
      executionTimedOut = true;
      stopHeartbeat();
      executionController.abort(new JobExecutionTimeoutError(jobId, executionTimeoutMs));
    }
  }, executionTimeoutMs);
  executionTimer.unref?.();

  const throwIfAbortedOrTimedOut = () => {
    if (shutdownAborted || options.signal?.aborted) {
      stopHeartbeat();
      throw new JobShutdownAbortError(jobId);
    }
    if (executionTimedOut || performance.now() >= deadlineMonotonic) {
      executionTimedOut = true;
      stopHeartbeat();
      if (!executionController.signal.aborted) {
        executionController.abort(new JobExecutionTimeoutError(jobId, executionTimeoutMs));
      }
      throw new JobExecutionTimeoutError(jobId, executionTimeoutMs);
    }
  };

  const raceWithExecution = async <T>(promise: Promise<T>): Promise<T> => {
    throwIfAbortedOrTimedOut();
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          onAbort = () => {
            if (shutdownAborted || options.signal?.aborted) {
              reject(new JobShutdownAbortError(jobId));
            } else {
              executionTimedOut = true;
              reject(new JobExecutionTimeoutError(jobId, executionTimeoutMs));
            }
          };
          executionController.signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) executionController.signal.removeEventListener('abort', onAbort);
    }
  };

  heartbeatTimer = setInterval(() => {
    if (heartbeatInFlight || ownershipLost || executionTimedOut || shutdownAborted || options.signal?.aborted) {
      if (executionTimedOut || shutdownAborted || options.signal?.aborted) stopHeartbeat();
      return;
    }
    heartbeatInFlight = true;
    void renewJobLease(jobId, ownerId, leaseDurationMs)
      .then((renewed) => {
        if (!renewed) {
          ownershipLost = true;
          stopHeartbeat();
        }
      })
      .catch(() => {
        // Transient heartbeat errors will retry on the next tick until lease expiry.
      })
      .finally(() => {
        heartbeatInFlight = false;
      });
  }, heartbeatIntervalMs);
  heartbeatTimer.unref?.();

  const assertOwned = async () => {
    throwIfAbortedOrTimedOut();
    if (ownershipLost) {
      stopHeartbeat();
      throw new JobOwnershipLostError(jobId, ownerId);
    }
    const stillOwned = await hasJobOwnership(jobId, ownerId);
    if (!stillOwned) {
      ownershipLost = true;
      stopHeartbeat();
      throw new JobOwnershipLostError(jobId, ownerId);
    }
  };

  const started = Date.now();
  let currentStage: string | null = 'reading file';
  const progress = async (stage: string, value: number) => {
    await assertOwned();
    currentStage = stage;
    const updated = await db.one<{ id: string }>(
      `update ingestion_jobs
          set stage = $1, progress = $2
        where id = $3
          and organization_id = $4
          and status = 'processing'
          and worker_id = $5
          and (lease_expires_at is null or lease_expires_at > clock_timestamp())
        returning id`,
      [stage, value, jobId, job.organization_id, ownerId],
    );
    if (!updated) {
      ownershipLost = true;
      stopHeartbeat();
      throw new JobOwnershipLostError(jobId, ownerId);
    }
  };

  let partialStats: Record<string, unknown> = {
    format: file.format,
  };
  let productsCreated = 0;
  let productsUpdated = 0;
  let productsUnchanged = 0;
  let attributesExtracted = 0;
  let sourcesRecorded = 0;
  let conflicts = 0;
  let unverifiedFields = 0;
  let duplicateCandidates = 0;

  try {
    const buffer = await raceWithExecution(getStorage().get(file.storage_key));
    const storedFormat =
      file.format === 'pdf' || file.format === 'xlsx' || file.format === 'xls' || file.format === 'csv'
        ? file.format
        : null;
    const format = storedFormat ?? documentFormatFromFileName(file.file_name);
    if (!format) throw new HttpError(400, 'The stored document has an unsupported format');

    await progress('parsing document', 35);
    const metadata = await raceWithExecution(parseDocumentMetadata(buffer, format));
    partialStats = {
      ...partialStats,
      format: metadata.format,
      pages: metadata.pages,
      sheetNames: metadata.sheets,
      rowCount: metadata.rows,
      columnCount: metadata.columns,
      delimiter: metadata.delimiter,
      hasText: metadata.hasText,
    };

    await progress('extracting product data', 55);
    const extraction = await raceWithExecution(
      extractFromBuffer(buffer, file.file_name, true, {
        provider: options.provider,
        pdfEntityAssemblyMode: options.pdfEntityAssemblyMode,
      }),
    );

    const consolidated = consolidateExtractedProducts(extraction.products, job.file_id);
    const warnings = [...(metadata.warnings ?? []), ...extraction.warnings];
    partialStats = {
      ...partialStats,
      rowsSeen: extraction.rowsSeen,
      recognized: extraction.recognized,
      sheets: extraction.sheets,
      provider: extraction.provider,
      aiUsed: extraction.aiUsed,
      usage: extraction.usage,
      entityAssembly: extraction.entityAssemblySummary,
    };
    const batchSize = Math.max(1, options.batchSize ?? env.persistenceBatchSize);
    const totalBatches = Math.ceil(consolidated.length / batchSize);

    const productIds: string[] = [];
    const productLinksByAnchorRowId = new Map<string, Array<{ productId: string; explicitSku: string | null }>>();
    const bounds = jobBounds(
      extraction.document.pages ?? metadata.pages,
      extraction.document.sheetNames ?? metadata.sheets,
      extraction.document.sheetRows,
    );

    const totalBatchesUpdated = await db.one<{ id: string }>(
      `update ingestion_jobs
          set total_batches = $1, batch_cursor = 0
        where id = $2
          and organization_id = $3
          and status = 'processing'
          and worker_id = $4
          and (lease_expires_at is null or lease_expires_at > clock_timestamp())
        returning id`,
      [totalBatches, jobId, job.organization_id, ownerId],
    );
    if (!totalBatchesUpdated) {
      throw new JobOwnershipLostError(jobId, ownerId);
    }

    if (consolidated.length > 0) {
      await progress('recording evidence', 65);
      for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
        await assertOwned();
        if (options.onBeforeBatchPersist) {
          await options.onBeforeBatchPersist(batchIndex);
        }
        const batchItems = consolidated.slice(batchIndex * batchSize, (batchIndex + 1) * batchSize);
        const batchResults = await persistExtractionBatch(
          batchItems.map((item) => ({
            organizationId: job.organization_id,
            projectId: job.project_id,
            fileId: job.file_id,
            userId: file.uploaded_by,
            jobId,
            product: item.product,
            bounds,
          })),
          { fencing },
        );

        for (let i = 0; i < batchItems.length; i++) {
          const item = batchItems[i]!;
          const persisted = batchResults[i]!;
          const explicitSku = item.product.sku.trim() || null;
          for (const anchorRowId of item.anchorRowIds) {
            const list = productLinksByAnchorRowId.get(anchorRowId) ?? [];
            if (!list.some((entry) => entry.productId === persisted.productId)) {
              list.push({ productId: persisted.productId, explicitSku });
            }
            productLinksByAnchorRowId.set(anchorRowId, list);
          }
          if (persisted.created) productsCreated++;
          else if (persisted.sources > 0) productsUpdated++;
          else productsUnchanged++;
          attributesExtracted += persisted.attributes;
          sourcesRecorded += persisted.sources;
          conflicts += persisted.conflicts;
          unverifiedFields += persisted.unverified;
          duplicateCandidates += persisted.duplicateCandidates;
          if (!productIds.includes(persisted.productId)) {
            productIds.push(persisted.productId);
          }
        }

        const cursorUpdated = await db.one<{ id: string }>(
          `update ingestion_jobs
              set batch_cursor = $1
            where id = $2
              and organization_id = $3
              and status = 'processing'
              and worker_id = $4
              and (lease_expires_at is null or lease_expires_at > clock_timestamp())
            returning id`,
          [batchIndex + 1, jobId, job.organization_id, ownerId],
        );
        if (!cursorUpdated) {
          throw new JobOwnershipLostError(jobId, ownerId);
        }
        await progress('recording evidence', 65 + Math.round(((batchIndex + 1) / totalBatches) * 20));
      }

      await progress('validating records', 90);
      for (const productId of productIds) {
        await assertOwned();
        await validateProduct(job.organization_id, productId, { fencing });
      }
    } else {
      warnings.push('The document was ingested but no product records were recognised');
    }

    if (extraction.rowOutcomes && extraction.rowOutcomes.length > 0) {
      await assertOwned();
      currentStage = 'recording row outcomes';
      await persistRowOutcomes(
        {
          organizationId: job.organization_id,
          projectId: job.project_id,
          fileId: job.file_id,
          jobId,
          outcomes: extraction.rowOutcomes,
          productLinksByAnchorRowId,
        },
        { fencing },
      );
    }

    currentStage = 'finalizing job';

    const totalProducts = productsCreated + productsUpdated + productsUnchanged;
    const unresolvedCount = extraction.entityAssemblySummary?.unresolvedCount ?? 0;
    const rejectedCount = extraction.entityAssemblySummary?.rejectedCount ?? 0;
    const hasPartialSignals =
      warnings.length > 0 || conflicts > 0 || unverifiedFields > 0 || unresolvedCount > 0 || rejectedCount > 0;
    const outcomeKind: 'completed' | 'partial_with_warnings' | 'zero_products' =
      totalProducts === 0
        ? 'zero_products'
        : hasPartialSignals
          ? 'partial_with_warnings'
          : 'completed';
    const reviewRequired = outcomeKind !== 'completed';

    const stats = {
      format: metadata.format,
      pages: metadata.pages,
      sheetNames: metadata.sheets,
      rowCount: metadata.rows,
      columnCount: metadata.columns,
      delimiter: metadata.delimiter,
      hasText: metadata.hasText,
      durationMs: Date.now() - started,
      warnings: warnings.slice(0, 40),
      rowsSeen: extraction.rowsSeen,
      recognized: extraction.recognized,
      outcomeKind,
      reviewRequired,
      productsCreated,
      productsUpdated,
      productsUnchanged,
      attributesExtracted,
      sourcesRecorded,
      conflicts,
      unverifiedFields,
      duplicateCandidates,
      sheets: extraction.sheets,
      provider: extraction.provider,
      aiUsed: extraction.aiUsed,
      usage: extraction.usage,
      entityAssembly: extraction.entityAssemblySummary,
    };

    await assertOwned();

    await db.transaction(async (tx) => {
      const finalized = await tx.one<{ id: string }>(
        `update ingestion_jobs
            set status = 'completed', stage = 'complete', progress = 100, stats = $1::jsonb,
                error = null, worker_id = null, lease_expires_at = null, heartbeat_at = null, finished_at = now()
          where id = $2
            and organization_id = $3
            and status = 'processing'
            and worker_id = $4
            and (lease_expires_at is null or lease_expires_at > clock_timestamp())
          returning id`,
        [JSON.stringify(stats), jobId, job.organization_id, ownerId],
      );
      if (!finalized) {
        throw new JobOwnershipLostError(jobId, ownerId);
      }
      await tx.query(
        `update uploaded_files
            set status = 'processed', format = $1, mime_type = $2, metadata = $3::jsonb, error_message = null
          where id = $4 and organization_id = $5`,
        [metadata.format, metadata.mimeType, JSON.stringify(metadata), job.file_id, job.organization_id],
      );
      await tx.query('update catalogue_projects set updated_at = now() where id = $1 and organization_id = $2', [
        job.project_id,
        job.organization_id,
      ]);
    });

    stopHeartbeat();

    await recordAudit(null, {
      organizationId: job.organization_id,
      actorId: file.uploaded_by,
      action: 'ingestion.completed',
      entityType: 'ingestion_job',
      entityId: jobId,
      metadata: {
        fileName: file.file_name,
        format: metadata.format,
        rowsSeen: extraction.rowsSeen,
        productsCreated,
        productsUpdated,
        conflicts,
        unverifiedFields,
        aiUsed: extraction.aiUsed,
        durationMs: stats.durationMs,
      },
    });
  } catch (err) {
    stopHeartbeat();

    if (err instanceof JobOwnershipLostError) {
      console.warn('[ingestion.ownership_lost]', JSON.stringify({ jobId, fileId: job.file_id, workerId: ownerId }));
      return;
    }
    if (err instanceof JobShutdownAbortError) {
      console.warn('[ingestion.shutdown_aborted]', JSON.stringify({ jobId, fileId: job.file_id, workerId: ownerId }));
      return;
    }

    // Only stable, safe messages reach the UI. Provider bodies, SQL text and storage
    // keys stay out of the error column and the audit metadata.
    const message =
      err instanceof JobExecutionTimeoutError
        ? 'The ingestion job exceeded the maximum execution time limit'
        : err instanceof ProviderError
          ? err.message
          : err instanceof HttpError
            ? err.message
            : 'The document could not be parsed safely';
    const diag = extractSafeErrorDiagnostics(err, currentStage);
    console.error(
      '[ingestion.failed]',
      JSON.stringify({
        jobId,
        fileId: job.file_id,
        fileName: file.file_name,
        ...diag,
        hasEntityAssembly: Boolean(partialStats.entityAssembly),
      }),
    );

    const failedStats = {
      ...partialStats,
      productsCreated,
      productsUpdated,
      productsUnchanged,
      attributesExtracted,
      sourcesRecorded,
      conflicts,
      unverifiedFields,
      duplicateCandidates,
      failingStage: currentStage,
      durationMs: Date.now() - started,
      outcomeKind: 'failed' as const,
      reviewRequired: true,
      warnings: [message],
      attempts: job.attempts + 1,
      // Provider failures still consumed requests. Record the safe counters so
      // operators can see retry/usage cost without exposing response bodies.
      usage: err instanceof ProviderError ? err.usage : partialStats.usage,
    };
    try {
      const recordedFailure = await db.transaction(async (tx) => {
        const updated = await tx.one<{ id: string }>(
          `update ingestion_jobs
              set status = 'failed', stage = 'failed', error = $1, stats = $2::jsonb,
                  worker_id = null, lease_expires_at = null, heartbeat_at = null, finished_at = now()
            where id = $3
              and organization_id = $4
              and status = 'processing'
              and (worker_id is null or worker_id = $5)
            returning id`,
          [message, JSON.stringify(failedStats), jobId, job.organization_id, ownerId],
        );
        if (!updated) return false;
        await tx.query("update uploaded_files set status = 'failed', error_message = $1 where id = $2 and organization_id = $3", [
          message,
          job.file_id,
          job.organization_id,
        ]);
        return true;
      });
      if (recordedFailure) {
        await recordAudit(null, {
          organizationId: job.organization_id,
          actorId: file.uploaded_by,
          action: 'ingestion.failed',
          entityType: 'ingestion_job',
          entityId: jobId,
          metadata: { fileName: file.file_name, error: message },
        });
      }
    } catch (persistErr) {
      // Preserve the original processing failure in logs and leave the job in
      // 'processing' so lease-expiry recovery can safely handle it once the DB returns.
      const persistDiag = extractSafeErrorDiagnostics(persistErr, 'recording failure');
      console.error(
        '[ingestion.failure_record_failed]',
        JSON.stringify({
          jobId,
          fileId: job.file_id,
          originalError: diag,
          persistenceError: persistDiag,
        }),
      );
    }
  } finally {
    clearTimeout(executionTimer);
    options.signal?.removeEventListener('abort', onExternalAbort);
    stopHeartbeat();
  }
}

function jobBounds(pages: number | undefined, sheets: string[] | undefined, sheetRows: Record<string, number> | undefined) {
  // Extraction is the source of truth for row counts: metadata may omit the
  // synthetic CSV sheet whose name deterministic claims use in their locators.
  const rows = new Map<string, number>();
  for (const name of sheets ?? []) rows.set(name, sheetRows?.[name] ?? Number.MAX_SAFE_INTEGER);
  for (const [name, count] of Object.entries(sheetRows ?? {})) rows.set(name, count);
  return {
    pages: pages ?? 0,
    sheets: rows,
  };
}

export interface ClaimJobOptions {
  workerId?: string;
  leaseDurationMs?: number;
}

export async function claimNextJob(options: ClaimJobOptions = {}): Promise<string | null> {
  const db = await getDb();
  const workerId = options.workerId ?? PROCESS_WORKER_ID;
  const leaseDurationMs = Math.max(100, options.leaseDurationMs ?? DEFAULT_JOB_LEASE_MS);
  const claimed = await db.one<{ id: string }>(
    `with candidate as (
       select id
         from ingestion_jobs
        where status = 'queued'
        order by created_at asc
        limit 1
        for update skip locked
     )
     update ingestion_jobs j
        set status = 'processing',
            stage = 'starting',
            progress = 2,
            worker_id = $1,
            heartbeat_at = clock_timestamp(),
            lease_expires_at = clock_timestamp() + ($2::double precision * interval '1 millisecond'),
            started_at = coalesce(j.started_at, now())
       from candidate c
      where j.id = c.id
        and j.status = 'queued'
      returning j.id`,
    [workerId, leaseDurationMs],
  );
  return claimed?.id ?? null;
}

export async function renewJobLease(
  jobId: string,
  workerId: string,
  leaseDurationMs = DEFAULT_JOB_LEASE_MS,
): Promise<boolean> {
  const db = await getDb();
  const duration = Math.max(100, leaseDurationMs);
  const renewed = await db.one<{ id: string }>(
    `update ingestion_jobs
        set heartbeat_at = clock_timestamp(),
            lease_expires_at = clock_timestamp() + ($3::double precision * interval '1 millisecond')
      where id = $1
        and status = 'processing'
        and worker_id = $2
        and (lease_expires_at is null or lease_expires_at > clock_timestamp())
      returning id`,
    [jobId, workerId, duration],
  );
  return Boolean(renewed?.id);
}

export async function hasJobOwnership(jobId: string, workerId: string): Promise<boolean> {
  const db = await getDb();
  const row = await db.one<{ id: string }>(
    `select id
       from ingestion_jobs
      where id = $1
        and status = 'processing'
        and worker_id = $2
        and (lease_expires_at is null or lease_expires_at > clock_timestamp())`,
    [jobId, workerId],
  );
  return Boolean(row?.id);
}

export interface RecoverExpiredJobsOptions {
  maxAttempts?: number;
}

const MAX_RECOVERY_ERROR_MESSAGE =
  'The document exceeded the maximum processing recovery attempts and could not be completed safely';

/**
 * Reclaims genuinely abandoned jobs whose worker lease has expired (or legacy
 * `processing` rows with no lease). Active jobs held by healthy workers with
 * `lease_expires_at > clock_timestamp()` are never touched.
 *
 * Jobs that have already reached `maxAttempts` are atomically transitioned to
 * `failed` (along with their `uploaded_files` row) instead of looping indefinitely.
 */
export async function recoverExpiredJobs(options: RecoverExpiredJobsOptions = {}): Promise<string[]> {
  const db = await getDb();
  const maxAttempts = Math.max(1, options.maxAttempts ?? env.workerMaxRecoveryAttempts);
  return db.transaction(async (tx) => {
    const expired = await tx.query<{
      id: string;
      organization_id: string;
      file_id: string;
      attempts: number;
      recovery_attempts: number;
    }>(
      `select id, organization_id, file_id, attempts, recovery_attempts
         from ingestion_jobs
        where status = 'processing'
          and (lease_expires_at is null or lease_expires_at <= clock_timestamp())
        for update skip locked`,
    );

    const requeuedIds: string[] = [];
    for (const row of expired) {
      if (Number(row.recovery_attempts ?? 0) >= maxAttempts) {
        const failed = await tx.one<{ id: string }>(
          `update ingestion_jobs
              set status = 'failed',
                  stage = 'failed',
                  error = $1,
                  worker_id = null,
                  heartbeat_at = null,
                  lease_expires_at = null,
                  finished_at = now()
            where id = $2
              and organization_id = $3
              and status = 'processing'
            returning id`,
          [MAX_RECOVERY_ERROR_MESSAGE, row.id, row.organization_id],
        );
        if (failed) {
          await tx.query(
            "update uploaded_files set status = 'failed', error_message = $1 where id = $2 and organization_id = $3",
            [MAX_RECOVERY_ERROR_MESSAGE, row.file_id, row.organization_id],
          );
        }
        continue;
      }

      const requeued = await tx.one<{ id: string }>(
        `update ingestion_jobs
            set status = 'queued',
                stage = 'recovered after lease expiry',
                progress = 0,
                worker_id = null,
                heartbeat_at = null,
                lease_expires_at = null,
                recovery_attempts = recovery_attempts + 1,
                attempts = attempts + 1
          where id = $1
            and organization_id = $2
            and status = 'processing'
          returning id`,
        [row.id, row.organization_id],
      );
      if (requeued) {
        await tx.query(
          "update uploaded_files set status = 'queued', error_message = null where id = $1 and organization_id = $2",
          [row.file_id, row.organization_id],
        );
        requeuedIds.push(requeued.id);
      }
    }
    return requeuedIds;
  });
}
