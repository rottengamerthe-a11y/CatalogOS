import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { getDb } from '../db/index.js';
import { getStorage, newStorageKey } from '../storage/index.js';
import { claimNextJob, recoverExpiredJobs, runIngestionJob } from '../services/jobRunner.js';
import {
  computeErrorBackoffMs,
  computeIdleDelayMs,
  getWorkerState,
  startWorker,
  stopWorker,
} from '../services/worker.js';

describe('Phase 3.39 — Worker Scheduling, Retry Policy & Recovery Hardening', () => {
  let app: FastifyInstance;
  const orgA = randomUUID();
  const orgB = randomUUID();
  const projectA = randomUUID();
  const projectB = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();

  beforeAll(async () => {
    app = await buildApp();
    await stopWorker();
    const db = await getDb();
    for (const [orgId, projId, uId, suffix] of [
      [orgA, projectA, userA, 'a'],
      [orgB, projectB, userB, 'b'],
    ] as const) {
      await db.query("insert into organizations (id, name, slug) values ($1, $2, $3)", [
        orgId,
        `Worker339 ${suffix}`,
        `worker339-${suffix}-${orgId.slice(0, 8)}`,
      ]);
      await db.query(
        "insert into users (id, email, full_name, password_hash) values ($1, $2, 'Tester', 'hash')",
        [uId, `w339-${suffix}-${uId.slice(0, 8)}@test.local`],
      );
      await db.query("insert into organization_members (organization_id, user_id, role) values ($1, $2, 'owner')", [
        orgId,
        uId,
      ]);
      await db.query("insert into catalogue_projects (id, organization_id, name) values ($1, $2, 'Proj')", [
        projId,
        orgId,
      ]);
    }
  });

  afterEach(async () => {
    vi.useRealTimers();
    await stopWorker();
  });

  afterAll(async () => {
    await stopWorker();
    await app.close();
  });

  async function seedExpiredProcessingJob(
    orgId: string,
    projectId: string,
    userId: string,
    sku: string,
    attempts: number,
  ): Promise<{ fileId: string; jobId: string }> {
    const db = await getDb();
    const fileId = randomUUID();
    const jobId = randomUUID();
    const key = newStorageKey(orgId, projectId, `${sku}.csv`);
    const csv = Buffer.from(`sku,name,current\n${sku},Breaker ${sku},160 A\n`, 'utf8');
    await getStorage().put(key, csv, 'text/csv');
    await db.query(
      `insert into uploaded_files (id, organization_id, project_id, file_name, format, mime_type, size_bytes, checksum, storage_key, status, uploaded_by)
       values ($1, $2, $3, $4, 'csv', 'text/csv', $5, $6, $7, 'processing', $8)`,
      [fileId, orgId, projectId, `${sku}.csv`, csv.length, `sha-${fileId}`, key, userId],
    );
    await db.query(
      `insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress, worker_id, heartbeat_at, lease_expires_at, attempts, recovery_attempts)
       values ($1, $2, $3, $4, 'processing', 'extracting', 50, 'dead-worker', clock_timestamp() - interval '10 seconds', clock_timestamp() - interval '5 seconds', $5, $5)`,
      [jobId, orgId, projectId, fileId, attempts],
    );
    return { fileId, jobId };
  }

  it('1 & 10. expired poison-pill job reaches maxAttempts, transitions atomically to failed, and preserves tenant isolation', async () => {
    const db = await getDb();
    const { fileId: poisonFile, jobId: poisonJob } = await seedExpiredProcessingJob(orgA, projectA, userA, 'POISON-1', 2);
    const { fileId: healthyFile, jobId: healthyJob } = await seedExpiredProcessingJob(orgB, projectB, userB, 'PEER-B', 0);

    // Make Peer B an active unexpired job
    await db.query(
      "update ingestion_jobs set lease_expires_at = clock_timestamp() + interval '60 seconds', worker_id = 'live-b' where id = $1",
      [healthyJob],
    );

    const requeued = await recoverExpiredJobs({ maxAttempts: 2 });
    expect(requeued).not.toContain(poisonJob);
    expect(requeued).not.toContain(healthyJob);

    const poisonRow = await db.one<{ status: string; stage: string; error: string; worker_id: string | null }>(
      'select status, stage, error, worker_id from ingestion_jobs where id = $1',
      [poisonJob],
    );
    expect(poisonRow?.status).toBe('failed');
    expect(poisonRow?.stage).toBe('failed');
    expect(poisonRow?.error).toContain('maximum processing recovery attempts');
    expect(poisonRow?.worker_id).toBeNull();

    const poisonFileRow = await db.one<{ status: string; error_message: string }>(
      'select status, error_message from uploaded_files where id = $1',
      [poisonFile],
    );
    expect(poisonFileRow?.status).toBe('failed');
    expect(poisonFileRow?.error_message).toContain('maximum processing recovery attempts');

    // Tenant B's active job and file are completely untouched
    const healthyRow = await db.one<{ status: string; worker_id: string }>('select status, worker_id from ingestion_jobs where id = $1', [healthyJob]);
    expect(healthyRow).toEqual({ status: 'processing', worker_id: 'live-b' });
    const healthyFileRow = await db.one<{ status: string }>('select status from uploaded_files where id = $1', [healthyFile]);
    expect(healthyFileRow?.status).toBe('processing');
  });

  it('2 & 3. DB outage triggers exponential backoff and recovery restores normal polling automatically', async () => {
    vi.useFakeTimers();
    expect(computeErrorBackoffMs(100, 1000, 1, 1)).toBe(100);
    expect(computeErrorBackoffMs(100, 1000, 2, 1)).toBe(200);
    expect(computeErrorBackoffMs(100, 1000, 3, 1)).toBe(400);
    expect(computeErrorBackoffMs(100, 1000, 5, 1)).toBe(1000);

    let dbDown = true;
    let polls = 0;

    startWorker(app, {
      intervalMs: 100,
      maxIdleIntervalMs: 500,
      maxErrorBackoffMs: 800,
      jitterFn: () => 1,
      recoverFn: async () => {
        polls += 1;
        if (dbDown) throw new Error('ECONNREFUSED');
        return [];
      },
      claimFn: async () => null,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(polls).toBe(1);
    expect(getWorkerState().errorStreak).toBe(1);

    // Next backoff = 100ms
    await vi.advanceTimersByTimeAsync(99);
    expect(polls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(polls).toBe(2);
    expect(getWorkerState().errorStreak).toBe(2);

    // Next backoff = 200ms -> recover DB before tick 3
    dbDown = false;
    await vi.advanceTimersByTimeAsync(200);
    expect(polls).toBe(3);
    expect(getWorkerState().errorStreak).toBe(0);
    expect(getWorkerState().idleStreak).toBe(1);
  });

  it('4. healthy empty queue uses bounded idle backoff instead of continuous fixed polling', async () => {
    vi.useFakeTimers();
    expect(computeIdleDelayMs(100, 500, 1)).toBe(100);
    expect(computeIdleDelayMs(100, 500, 2)).toBe(150);
    expect(computeIdleDelayMs(100, 500, 3)).toBe(225);
    expect(computeIdleDelayMs(100, 500, 10)).toBe(500);

    let polls = 0;
    startWorker(app, {
      intervalMs: 100,
      maxIdleIntervalMs: 500,
      recoverFn: async () => {
        polls += 1;
        return [];
      },
      claimFn: async () => null,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(polls).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(polls).toBe(2);
    // At idleStreak = 2, next delay is 150ms (does NOT fire at 100ms)
    await vi.advanceTimersByTimeAsync(100);
    expect(polls).toBe(2);
    await vi.advanceTimersByTimeAsync(50);
    expect(polls).toBe(3);
  });

  it('5. completed job drains next queued job promptly without waiting for idle interval', async () => {
    vi.useFakeTimers();
    const queue = ['job-1', 'job-2'];
    const ran: string[] = [];

    startWorker(app, {
      intervalMs: 5_000,
      maxIdleIntervalMs: 10_000,
      drainIntervalMs: 5,
      recoverFn: async () => [],
      claimFn: async () => queue.shift() ?? null,
      runner: async (id) => {
        ran.push(id);
      },
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual(['job-1']);

    // Drains job-2 after 5ms rather than waiting 5,000ms idle interval
    await vi.advanceTimersByTimeAsync(5);
    expect(ran).toEqual(['job-1', 'job-2']);
  });

  it('6 & 7. duplicate startWorker calls do not overlap ticks, and stopWorker during idle backoff prevents future ticks', async () => {
    vi.useFakeTimers();
    let polls = 0;
    startWorker(app, {
      intervalMs: 100,
      maxIdleIntervalMs: 500,
      recoverFn: async () => {
        polls += 1;
        return [];
      },
      claimFn: async () => null,
    });
    // Duplicate startWorker call must be a no-op
    startWorker(app, {
      intervalMs: 100,
      recoverFn: async () => {
        polls += 100;
        return [];
      },
      claimFn: async () => null,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(polls).toBe(1);
    expect(getWorkerState().hasScheduledTimer).toBe(true);

    const stopRes = await stopWorker();
    expect(stopRes).toEqual({ drained: true, timedOut: false });
    expect(getWorkerState().hasScheduledTimer).toBe(false);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(polls).toBe(1);
  });

  it('8. shutdown during active processing drains cleanly and schedules no further ticks', async () => {
    let releaseJob!: () => void;
    const jobDone = new Promise<void>((r) => {
      releaseJob = r;
    });
    let claims = 0;
    let jobStartedResolve!: () => void;
    const jobStarted = new Promise<void>((r) => {
      jobStartedResolve = r;
    });

    startWorker(app, {
      intervalMs: 50,
      recoverFn: async () => [],
      claimFn: async () => {
        claims += 1;
        return claims === 1 ? 'active-job' : null;
      },
      runner: async () => {
        jobStartedResolve();
        await jobDone;
      },
    });

    await jobStarted;
    const stopPromise = stopWorker({ timeoutMs: 2_000 });
    releaseJob();
    const res = await stopPromise;
    expect(res).toEqual({ drained: true, timedOut: false });
    expect(getWorkerState().hasScheduledTimer).toBe(false);
    expect(claims).toBe(1);
  });

  it('9. secondary DB error while recording job failure does not falsely complete or lose the job', async () => {
    const db = await getDb();
    const fileId = randomUUID();
    const jobId = randomUUID();
    await db.query(
      `insert into uploaded_files (id, organization_id, project_id, file_name, format, mime_type, size_bytes, checksum, storage_key, status, uploaded_by)
       values ($1, $2, $3, 'missing-sec.csv', 'csv', 'text/csv', 10, $4, 'nonexistent/key.csv', 'queued', $5)`,
      [fileId, orgA, projectA, `sha-${fileId}`, userA],
    );
    await db.query(
      `insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress)
       values ($1, $2, $3, $4, 'queued', 'queued', 0)`,
      [jobId, orgA, projectA, fileId],
    );

    expect(await claimNextJob({ workerId: 'worker-sec', leaseDurationMs: 60_000 })).toBe(jobId);

    // Simulate secondary DB outage during catch-block failure recording by spying on db.transaction
    const origTx = db.transaction.bind(db);
    let txCalls = 0;
    const txSpy = vi.spyOn(db, 'transaction').mockImplementation(async (fn) => {
      txCalls += 1;
      if (txCalls === 2) {
        // 1st tx is initial claim/uploaded_files update; 2nd tx is catch-block failure recording
        throw new Error('ECONNRESET during failure recording');
      }
      return origTx(fn);
    });

    try {
      await expect(
        runIngestionJob(jobId, { workerId: 'worker-sec', leaseDurationMs: 60_000, provider: null }),
      ).resolves.toBeUndefined();
    } finally {
      txSpy.mockRestore();
    }

    // Job remains in 'processing' (not falsely 'completed') so lease-expiry recovery can handle it
    const row = await db.one<{ status: string }>('select status from ingestion_jobs where id = $1', [jobId]);
    expect(row?.status).toBe('processing');
  });
});
