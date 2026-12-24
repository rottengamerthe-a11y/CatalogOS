import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { getDb } from '../db/index.js';
import { getStorage, newStorageKey } from '../storage/index.js';
import {
  persistExtractionBatch,
  persistRowOutcomes,
  validateProduct,
} from '../services/ingestion.js';
import { JobOwnershipLostError, assertJobOwnershipInTx } from '../services/job-fencing.js';
import {
  claimNextJob,
  recoverExpiredJobs,
  runIngestionJob,
} from '../services/jobRunner.js';
import { stopWorker } from '../services/worker.js';

describe('Phase 3.31 — Atomic Persistence Ownership Fencing', () => {
  let app: FastifyInstance;
  const orgId = randomUUID();
  const projectId = randomUUID();
  const userId = randomUUID();

  beforeAll(async () => {
    app = await buildApp();
    await stopWorker();
    const db = await getDb();
    await db.query("insert into organizations (id, name, slug) values ($1, 'Fencing Test Org', $2)", [
      orgId,
      `fencing-org-${orgId.slice(0, 8)}`,
    ]);
    await db.query(
      "insert into users (id, email, full_name, password_hash) values ($1, $2, 'Fencing Tester', 'hash')",
      [userId, `fencing-${userId.slice(0, 8)}@test.local`],
    );
    await db.query("insert into organization_members (organization_id, user_id, role) values ($1, $2, 'owner')", [
      orgId,
      userId,
    ]);
    await db.query("insert into catalogue_projects (id, organization_id, name) values ($1, $2, 'Fencing Project')", [
      projectId,
      orgId,
    ]);
  });

  afterAll(async () => {
    await stopWorker();
    await app.close();
  });

  async function seedCsvJob(sku: string): Promise<{ fileId: string; jobId: string }> {
    const db = await getDb();
    const fileId = randomUUID();
    const jobId = randomUUID();
    const fileName = `${sku}.csv`;
    const key = newStorageKey(orgId, projectId, fileName);
    const csv = Buffer.from(`sku,name,current\n${sku},Breaker ${sku},160 A\n`, 'utf8');
    await getStorage().put(key, csv, 'text/csv');
    await db.query(
      `insert into uploaded_files (id, organization_id, project_id, file_name, format, mime_type, size_bytes, checksum, storage_key, status, uploaded_by)
       values ($1, $2, $3, $4, 'csv', 'text/csv', $5, $6, $7, 'queued', $8)`,
      [fileId, orgId, projectId, fileName, csv.length, `sha-${fileId}`, key, userId],
    );
    await db.query(
      `insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress)
       values ($1, $2, $3, $4, 'queued', 'queued', 0)`,
      [jobId, orgId, projectId, fileId],
    );
    return { fileId, jobId };
  }

  async function clearJobs(): Promise<void> {
    const db = await getDb();
    await db.query(
      "update ingestion_jobs set status = 'completed', worker_id = null, lease_expires_at = null where organization_id = $1 and status in ('queued', 'processing')",
      [orgId],
    );
  }

  it('1. closes the exact TOCTOU window: Worker A pauses after assertOwned, Worker B reclaims, Worker A persists nothing', async () => {
    await clearJobs();
    const { fileId, jobId } = await seedCsvJob('FENCE-TOCTOU-1');
    expect(await claimNextJob({ workerId: 'worker-a', leaseDurationMs: 60_000 })).toBe(jobId);

    const db = await getDb();
    let releaseWorkerA!: () => void;
    const workerAPaused = new Promise<void>((resolve) => {
      releaseWorkerA = resolve;
    });
    let workerAAtBoundary!: () => void;
    const boundaryReached = new Promise<void>((resolve) => {
      workerAAtBoundary = resolve;
    });

    const workerAPromise = runIngestionJob(jobId, {
      workerId: 'worker-a',
      leaseDurationMs: 60_000,
      provider: null,
      onBeforeBatchPersist: async () => {
        workerAAtBoundary();
        await workerAPaused;
      },
    });

    // 1 & 2. Worker A passed assertOwned() and paused right before persistExtractionBatch()
    await boundaryReached;

    // 3. Lease expires and Worker B reclaims + claims the job
    await db.query("update ingestion_jobs set lease_expires_at = now() - interval '5 seconds' where id = $1", [jobId]);
    const recovered = await recoverExpiredJobs();
    expect(recovered).toContain(jobId);
    expect(await claimNextJob({ workerId: 'worker-b', leaseDurationMs: 60_000 })).toBe(jobId);

    // 4. Worker A resumes and attempts persistExtractionBatch()
    releaseWorkerA();
    await workerAPromise;

    // 5. Verify DB state: Worker A wrote zero products/sources/attributes, did not touch batch_cursor or Worker B's ownership
    const prodCount = await db.one<{ n: number }>(
      "select count(*)::int as n from products where organization_id = $1 and sku = 'FENCE-TOCTOU-1'",
      [orgId],
    );
    expect(prodCount?.n).toBe(0);

    const jobRow = await db.one<{ status: string; worker_id: string; batch_cursor: number }>(
      'select status, worker_id, batch_cursor from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(jobRow).toEqual({
      status: 'processing',
      worker_id: 'worker-b',
      batch_cursor: 0,
    });

    const fileRow = await db.one<{ status: string }>('select status from uploaded_files where id = $1', [fileId]);
    expect(fileRow?.status).toBe('queued');
  });

  it('2. persistExtractionBatch rolls back completely on stale ownership', async () => {
    await clearJobs();
    const { fileId, jobId } = await seedCsvJob('FENCE-BATCH-2');
    await claimNextJob({ workerId: 'worker-owner', leaseDurationMs: 60_000 });

    await expect(
      persistExtractionBatch(
        [
          {
            organizationId: orgId,
            projectId,
            fileId,
            userId,
            jobId,
            product: {
              sku: 'FENCE-BATCH-2',
              name: 'Stale Product',
              description: null,
              brand: null,
              category: null,
              attributes: [
                {
                  key: 'current',
                  label: 'Rated current',
                  group: 'electrical',
                  value: '160',
                  unit: 'A',
                  dataType: 'number',
                  rawValue: '160 A',
                  confidence: 0.9,
                  locator: { page: 1 },
                },
              ],
              sources: [],
              extractionMethod: 'deterministic',
              locator: { page: 1 },
              warnings: [],
              confidence: 0.9,
            },
            bounds: { pages: 1, sheets: new Map() },
          },
        ],
        { fencing: { jobId, organizationId: orgId, workerId: 'worker-stale' } },
      ),
    ).rejects.toThrow(JobOwnershipLostError);

    const db = await getDb();
    const prod = await db.one<{ id: string }>(
      "select id from products where organization_id = $1 and sku = 'FENCE-BATCH-2'",
      [orgId],
    );
    expect(prod).toBeNull();
  });

  it('3. validateProduct rolls back validation issues on stale ownership', async () => {
    await clearJobs();
    const { fileId, jobId } = await seedCsvJob('FENCE-VAL-3');
    await claimNextJob({ workerId: 'worker-owner', leaseDurationMs: 60_000 });

    const [persisted] = await persistExtractionBatch(
      [
        {
          organizationId: orgId,
          projectId,
          fileId,
          userId,
          jobId,
          product: {
            sku: 'FENCE-VAL-3',
            name: 'Valid Owned Product',
            description: null,
            brand: null,
            category: null,
            attributes: [],
            sources: [],
            extractionMethod: 'deterministic',
            locator: { page: 1 },
            warnings: [],
            confidence: 0.9,
          },
          bounds: { pages: 1, sheets: new Map() },
        },
      ],
      { fencing: { jobId, organizationId: orgId, workerId: 'worker-owner' } },
    );
    expect(persisted?.productId).toBeTruthy();

    await expect(
      validateProduct(orgId, persisted!.productId, {
        fencing: { jobId, organizationId: orgId, workerId: 'worker-stale' },
      }),
    ).rejects.toThrow(JobOwnershipLostError);

    const db = await getDb();
    const issues = await db.one<{ n: number }>(
      'select count(*)::int as n from validation_issues where product_id = $1',
      [persisted!.productId],
    );
    expect(issues?.n).toBe(0);
  });

  it('4. persistRowOutcomes rolls back row outcomes on stale ownership', async () => {
    await clearJobs();
    const { fileId, jobId } = await seedCsvJob('FENCE-ROW-4');
    await claimNextJob({ workerId: 'worker-owner', leaseDurationMs: 60_000 });

    await expect(
      persistRowOutcomes(
        {
          organizationId: orgId,
          projectId,
          fileId,
          jobId,
          outcomes: [
            {
              extractorVersion: 'pdf-entity-v2.15.1',
              rowContentHash: 'hash-1',
              tableId: 'P1-T0',
              sectionId: 'P1-T0-S0',
              rowId: 'P1-T0-R0',
              rowIndex: 0,
              page: 1,
              route: 'MODULE_A_LINEAR',
              disposition: 'UNRESOLVED',
              attribution: 'ORCHESTRATOR',
              reasonCode: 'NO_SKU',
              explicitSkus: [],
              rawCells: ['text'],
              provenance: {},
              anchorRowId: 'P1-T0-R0',
            },
          ],
          productLinksByAnchorRowId: new Map(),
        },
        { fencing: { jobId, organizationId: orgId, workerId: 'worker-stale' } },
      ),
    ).rejects.toThrow(JobOwnershipLostError);

    const db = await getDb();
    const count = await db.one<{ n: number }>(
      'select count(*)::int as n from extraction_row_outcomes where file_id = $1',
      [fileId],
    );
    expect(count?.n).toBe(0);
  });

  it('5. valid fenced persistence transaction succeeds and completes normal ingestion', async () => {
    await clearJobs();
    const { fileId, jobId } = await seedCsvJob('FENCE-OK-5');
    expect(await claimNextJob({ workerId: 'worker-valid', leaseDurationMs: 60_000 })).toBe(jobId);

    await runIngestionJob(jobId, { workerId: 'worker-valid', leaseDurationMs: 60_000, provider: null });

    const db = await getDb();
    const jobRow = await db.one<{ status: string; worker_id: string | null; batch_cursor: number }>(
      'select status, worker_id, batch_cursor from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(jobRow).toEqual({ status: 'completed', worker_id: null, batch_cursor: 1 });

    const fileRow = await db.one<{ status: string }>('select status from uploaded_files where id = $1', [fileId]);
    expect(fileRow?.status).toBe('processed');

    const prod = await db.one<{ id: string; status: string }>(
      "select id, status from products where organization_id = $1 and sku = 'FENCE-OK-5'",
      [orgId],
    );
    expect(prod?.id).toBeTruthy();
  });

  it('6. assertJobOwnershipInTx uses clock_timestamp() and rejects a lease that expired after BEGIN', async () => {
    await clearJobs();
    const { jobId } = await seedCsvJob('FENCE-CLOCK-6');
    expect(await claimNextJob({ workerId: 'worker-clock', leaseDurationMs: 120 })).toBe(jobId);

    const db = await getDb();
    await expect(
      db.transaction(async (tx) => {
        // Transaction began while lease was valid; wait until wall-clock time passes expiry.
        await new Promise((r) => setTimeout(r, 180));
        await assertJobOwnershipInTx(tx, {
          jobId,
          organizationId: orgId,
          workerId: 'worker-clock',
        });
      }),
    ).rejects.toThrow(JobOwnershipLostError);
  });
});
