import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { getDb } from '../db/index.js';
import { getStorage, newStorageKey } from '../storage/index.js';
import {
  claimNextJob,
  hasJobOwnership,
  recoverExpiredJobs,
  renewJobLease,
  runIngestionJob,
} from '../services/jobRunner.js';
import { getWorkerState, startWorker, stopWorker } from '../services/worker.js';

describe('Phase 3.29 — Background Worker Reliability & Lifecycle Hardening', () => {
  let app: FastifyInstance;
  const orgId = randomUUID();
  const projectId = randomUUID();
  const userId = randomUUID();

  beforeAll(async () => {
    app = await buildApp();
    await stopWorker();
    const db = await getDb();
    await db.query("insert into organizations (id, name, slug) values ($1, 'Worker Test Org', $2)", [
      orgId,
      `worker-org-${orgId.slice(0, 8)}`,
    ]);
    await db.query(
      "insert into users (id, email, full_name, password_hash) values ($1, $2, 'Worker Tester', 'hash')",
      [userId, `worker-${userId.slice(0, 8)}@test.local`],
    );
    await db.query("insert into organization_members (organization_id, user_id, role) values ($1, $2, 'owner')", [
      orgId,
      userId,
    ]);
    await db.query("insert into catalogue_projects (id, organization_id, name) values ($1, $2, 'Worker Project')", [
      projectId,
      orgId,
    ]);
  });

  afterAll(async () => {
    await stopWorker();
    await app.close();
  });

  async function seedCsvJob(sku: string, fileName = `${sku}.csv`): Promise<{ fileId: string; jobId: string }> {
    const db = await getDb();
    const fileId = randomUUID();
    const jobId = randomUUID();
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

  async function clearQueuedJobs(): Promise<void> {
    const db = await getDb();
    await db.query(
      "update ingestion_jobs set status = 'completed', worker_id = null, lease_expires_at = null where organization_id = $1 and status in ('queued', 'processing')",
      [orgId],
    );
  }

  it('1. two workers attempting to claim the same queued job result in exactly one owner', async () => {
    await clearQueuedJobs();
    const { jobId } = await seedCsvJob('W-CLAIM-1');
    const [claimA, claimB] = await Promise.all([
      claimNextJob({ workerId: 'worker-a', leaseDurationMs: 30_000 }),
      claimNextJob({ workerId: 'worker-b', leaseDurationMs: 30_000 }),
    ]);

    const winners = [claimA, claimB].filter(Boolean);
    expect(winners).toEqual([jobId]);

    const db = await getDb();
    const row = await db.one<{ status: string; worker_id: string; lease_expires_at: string | null }>(
      'select status, worker_id, lease_expires_at from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(row?.status).toBe('processing');
    expect(['worker-a', 'worker-b']).toContain(row?.worker_id);
    expect(row?.lease_expires_at).not.toBeNull();
  });

  it('2. a worker starting while another worker owns an active processing job does not reset or steal it', async () => {
    await clearQueuedJobs();
    const { jobId } = await seedCsvJob('W-ACTIVE-2');
    const claimed = await claimNextJob({ workerId: 'worker-healthy', leaseDurationMs: 60_000 });
    expect(claimed).toBe(jobId);

    const recovered = await recoverExpiredJobs();
    expect(recovered).not.toContain(jobId);

    startWorker(app, { intervalMs: 50, workerId: 'worker-second', leaseDurationMs: 60_000 });
    await new Promise((r) => setTimeout(r, 150));
    await stopWorker();

    const db = await getDb();
    const row = await db.one<{ status: string; worker_id: string; attempts: number }>(
      'select status, worker_id, attempts from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(row?.status).toBe('processing');
    expect(row?.worker_id).toBe('worker-healthy');
    expect(row?.attempts).toBe(0);
  });

  it('3. recovers an expired worker lease back to queued and increments attempts', async () => {
    await clearQueuedJobs();
    const { jobId } = await seedCsvJob('W-EXPIRED-3');
    await claimNextJob({ workerId: 'worker-dead', leaseDurationMs: 30_000 });

    const db = await getDb();
    await db.query(
      "update ingestion_jobs set lease_expires_at = now() - interval '5 seconds' where id = $1",
      [jobId],
    );

    const recovered = await recoverExpiredJobs();
    expect(recovered).toContain(jobId);

    const row = await db.one<{
      status: string;
      stage: string;
      worker_id: string | null;
      lease_expires_at: string | null;
      attempts: number;
    }>('select status, stage, worker_id, lease_expires_at, attempts from ingestion_jobs where id = $1', [jobId]);
    expect(row?.status).toBe('queued');
    expect(row?.stage).toBe('recovered after lease expiry');
    expect(row?.worker_id).toBeNull();
    expect(row?.lease_expires_at).toBeNull();
    expect(row?.attempts).toBe(1);
  });

  it('4. a healthy worker renews its lease and extends lease_expires_at', async () => {
    await clearQueuedJobs();
    const { jobId } = await seedCsvJob('W-RENEW-4');
    await claimNextJob({ workerId: 'worker-renew', leaseDurationMs: 5_000 });

    const db = await getDb();
    const before = await db.one<{ lease_expires_at: string; heartbeat_at: string }>(
      'select lease_expires_at, heartbeat_at from ingestion_jobs where id = $1',
      [jobId],
    );
    await new Promise((r) => setTimeout(r, 30));

    const ok = await renewJobLease(jobId, 'worker-renew', 30_000);
    expect(ok).toBe(true);

    const after = await db.one<{ lease_expires_at: string; heartbeat_at: string }>(
      'select lease_expires_at, heartbeat_at from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(new Date(after!.lease_expires_at).getTime()).toBeGreaterThan(new Date(before!.lease_expires_at).getTime());
    expect(await hasJobOwnership(jobId, 'worker-renew')).toBe(true);
    expect(await renewJobLease(jobId, 'worker-other', 30_000)).toBe(false);
  });

  it('5. an old worker stops safely after losing ownership and cannot overwrite the new owner', async () => {
    await clearQueuedJobs();
    const { jobId } = await seedCsvJob('W-FENCE-5');
    await claimNextJob({ workerId: 'worker-new', leaseDurationMs: 60_000 });

    // Stale worker-old attempts to run the job now owned by worker-new
    await runIngestionJob(jobId, { workerId: 'worker-old', provider: null });

    const db = await getDb();
    const row = await db.one<{ status: string; worker_id: string }>(
      'select status, worker_id from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(row?.status).toBe('processing');
    expect(row?.worker_id).toBe('worker-new');
  });

  it('6. worker shutdown while idle completes immediately and cleanly', async () => {
    await clearQueuedJobs();
    startWorker(app, { intervalMs: 500, workerId: 'worker-idle' });
    expect(getWorkerState().running).toBe(true);

    const result = await stopWorker({ timeoutMs: 1000 });
    expect(result).toEqual({ drained: true, timedOut: false });
    expect(getWorkerState().running).toBe(false);
  });

  it('7. worker shutdown while an ingestion job is active waits for completion before returning', async () => {
    await clearQueuedJobs();
    const { jobId } = await seedCsvJob('W-DRAIN-7');

    let releaseRunner!: () => void;
    const runnerStarted = new Promise<void>((resolveStarted) => {
      startWorker(app, {
        intervalMs: 25,
        workerId: 'worker-drain',
        leaseDurationMs: 10_000,
        runner: async (id, opts) => {
          resolveStarted();
          await new Promise<void>((resolve) => {
            releaseRunner = resolve;
          });
          await runIngestionJob(id, { ...opts, provider: null });
        },
      });
    });

    await runnerStarted;
    const stopPromise = stopWorker({ timeoutMs: 5000 });
    expect(getWorkerState().stopping).toBe(true);

    releaseRunner();
    const result = await stopPromise;
    expect(result).toEqual({ drained: true, timedOut: false });

    const db = await getDb();
    const row = await db.one<{ status: string; worker_id: string | null }>(
      'select status, worker_id from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(row?.status).toBe('completed');
    expect(row?.worker_id).toBeNull();
  });

  it('8. shutdown timeout aborts lease renewal without marking completed, allowing recovery after lease expiry', async () => {
    await clearQueuedJobs();
    const { jobId } = await seedCsvJob('W-TIMEOUT-8');

    let releaseHungRunner!: () => void;
    const runnerStarted = new Promise<void>((resolveStarted) => {
      startWorker(app, {
        intervalMs: 25,
        workerId: 'worker-hung',
        leaseDurationMs: 120,
        heartbeatIntervalMs: 30,
        runner: async (_id, opts) => {
          resolveStarted();
          await new Promise<void>((resolve) => {
            releaseHungRunner = resolve;
            opts.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          // Simulate a hung worker that never finishes within shutdown grace period
          await new Promise((r) => setTimeout(r, 200));
        },
      });
    });

    await runnerStarted;
    const stopResult = await stopWorker({ timeoutMs: 30 });
    expect(stopResult).toEqual({ drained: false, timedOut: true });
    releaseHungRunner?.();

    const db = await getDb();
    const midRow = await db.one<{ status: string }>(
      'select status from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(midRow?.status).toBe('processing');

    // Wait for the 120ms lease to expire, then recover and process cleanly with a new worker
    await new Promise((r) => setTimeout(r, 180));
    const recovered = await recoverExpiredJobs();
    expect(recovered).toContain(jobId);

    const reclaimed = await claimNextJob({ workerId: 'worker-recovery', leaseDurationMs: 10_000 });
    expect(reclaimed).toBe(jobId);
    await runIngestionJob(jobId, { workerId: 'worker-recovery', provider: null });

    const finalRow = await db.one<{ status: string; attempts: number }>(
      'select status, attempts from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(finalRow?.status).toBe('completed');
    expect(finalRow?.attempts).toBe(1);

    const productCount = await db.one<{ n: number }>(
      "select count(*)::int as n from products where organization_id = $1 and sku = 'W-TIMEOUT-8'",
      [orgId],
    );
    expect(productCount?.n).toBe(1);
  });

  it('9. repeated shutdown calls are idempotent', async () => {
    await clearQueuedJobs();
    startWorker(app, { intervalMs: 500, workerId: 'worker-idempotent' });
    const [r1, r2, r3] = await Promise.all([
      stopWorker({ timeoutMs: 500 }),
      stopWorker({ timeoutMs: 500 }),
      stopWorker({ timeoutMs: 500 }),
    ]);
    expect(r1).toEqual({ drained: true, timedOut: false });
    expect(r2).toEqual({ drained: true, timedOut: false });
    expect(r3).toEqual({ drained: true, timedOut: false });
  });

  it('10. normal ingestion transitions queued -> processing -> completed and clears lease metadata', async () => {
    await clearQueuedJobs();
    const { fileId, jobId } = await seedCsvJob('W-NORMAL-10');
    const claimed = await claimNextJob({ workerId: 'worker-normal', leaseDurationMs: 30_000 });
    expect(claimed).toBe(jobId);

    await runIngestionJob(jobId, { workerId: 'worker-normal', provider: null });

    const db = await getDb();
    const row = await db.one<{
      status: string;
      stage: string;
      progress: number;
      worker_id: string | null;
      lease_expires_at: string | null;
      heartbeat_at: string | null;
    }>(
      'select status, stage, progress, worker_id, lease_expires_at, heartbeat_at from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(row).toEqual({
      status: 'completed',
      stage: 'complete',
      progress: 100,
      worker_id: null,
      lease_expires_at: null,
      heartbeat_at: null,
    });

    const fileRow = await db.one<{ status: string }>('select status from uploaded_files where id = $1', [fileId]);
    expect(fileRow?.status).toBe('processed');
  });

  it('11. lease renewal cannot revive a job already reclaimed by recoverExpiredJobs', async () => {
    await clearQueuedJobs();
    const { jobId } = await seedCsvJob('W-RACE-11');
    await claimNextJob({ workerId: 'worker-stale', leaseDurationMs: 100 });

    const db = await getDb();
    await db.query(
      "update ingestion_jobs set lease_expires_at = now() - interval '5 seconds' where id = $1",
      [jobId],
    );

    const [recovered, renewed] = await Promise.all([
      recoverExpiredJobs(),
      renewJobLease(jobId, 'worker-stale', 30_000),
    ]);
    expect(recovered).toContain(jobId);
    expect(renewed).toBe(false);

    const row = await db.one<{ status: string; worker_id: string | null }>(
      'select status, worker_id from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(row?.status).toBe('queued');
    expect(row?.worker_id).toBeNull();
  });

  it('12. long-running async extraction keeps its lease alive via periodic heartbeat', async () => {
    await clearQueuedJobs();
    const db = await getDb();
    const fileId = randomUUID();
    const jobId = randomUUID();
    const key = newStorageKey(orgId, projectId, 'slow-hb.pdf');
    const content = 'BT /F1 12 Tf 20 100 Td (Hello catalogue) Tj ET';
    const objects: (string | null)[] = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      null,
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ];
    let body = '%PDF-1.4\n';
    const offsets: number[] = [];
    objects.forEach((object, index) => {
      offsets.push(Buffer.byteLength(body, 'latin1'));
      if (index === 3) {
        body += `4 0 obj\n<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream\nendobj\n`;
      } else {
        body += `${index + 1} 0 obj\n${object}\nendobj\n`;
      }
    });
    const xref = Buffer.byteLength(body, 'latin1');
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
    body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const pdf = Buffer.from(body, 'latin1');

    await getStorage().put(key, pdf, 'application/pdf');
    await db.query(
      `insert into uploaded_files (id, organization_id, project_id, file_name, format, mime_type, size_bytes, checksum, storage_key, status, uploaded_by)
       values ($1, $2, $3, 'slow-hb.pdf', 'pdf', 'application/pdf', $4, $5, $6, 'queued', $7)`,
      [fileId, orgId, projectId, pdf.length, `sha-${fileId}`, key, userId],
    );
    await db.query(
      `insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress)
       values ($1, $2, $3, $4, 'queued', 'queued', 0)`,
      [jobId, orgId, projectId, fileId],
    );
    await claimNextJob({ workerId: 'worker-hb', leaseDurationMs: 5_000 });

    let markStarted!: () => void;
    const extractionStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let releaseExtraction!: () => void;
    const extractionDone = new Promise<void>((resolve) => {
      releaseExtraction = resolve;
    });

    const slowProvider = {
      name: 'slow-test',
      model: 'slow',
      available: () => true,
      complete: async () => {
        markStarted();
        await extractionDone;
        return {
          text: JSON.stringify({ products: [] }),
          usage: {
            provider: 'slow-test',
            model: 'slow',
            promptTokens: 1,
            completionTokens: 1,
            totalTokens: 2,
            requests: 1,
            retries: 0,
            latencyMs: 400,
          },
        };
      },
    };

    const runPromise = runIngestionJob(jobId, {
      workerId: 'worker-hb',
      leaseDurationMs: 5_000,
      heartbeatIntervalMs: 80,
      provider: slowProvider,
      pdfEntityAssemblyMode: 'legacy',
    });

    await extractionStarted;
    const before = await db.one<{ lease_expires_at: string; heartbeat_at: string }>(
      'select lease_expires_at, heartbeat_at from ingestion_jobs where id = $1',
      [jobId],
    );
    await new Promise((r) => setTimeout(r, 350));
    const after = await db.one<{ lease_expires_at: string; heartbeat_at: string }>(
      'select lease_expires_at, heartbeat_at from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(new Date(after!.lease_expires_at).getTime()).toBeGreaterThan(new Date(before!.lease_expires_at).getTime());
    expect(await recoverExpiredJobs()).not.toContain(jobId);
    expect(await hasJobOwnership(jobId, 'worker-hb')).toBe(true);

    releaseExtraction();
    await runPromise;

    const row = await db.one<{ status: string }>(
      'select status from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(row?.status).toBe('completed');
  });

  it('13. shutdown timeout with an uncooperative runner resolves timedOut without hanging or falsely completing', async () => {
    await clearQueuedJobs();
    const { jobId } = await seedCsvJob('W-UNCOOP-13');

    let finishUncooperative!: () => void;
    const runnerStarted = new Promise<void>((resolveStarted) => {
      startWorker(app, {
        intervalMs: 25,
        workerId: 'worker-uncoop',
        leaseDurationMs: 5_000,
        runner: async () => {
          resolveStarted();
          await new Promise<void>((resolve) => {
            finishUncooperative = resolve;
          });
        },
      });
    });

    await runnerStarted;
    const result = await stopWorker({ timeoutMs: 30 });
    expect(result).toEqual({ drained: false, timedOut: true });
    finishUncooperative();

    const db = await getDb();
    const row = await db.one<{ status: string }>(
      'select status from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(row?.status).toBe('processing');
  });
});
