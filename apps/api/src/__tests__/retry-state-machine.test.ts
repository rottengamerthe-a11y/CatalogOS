import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { getDb } from '../db/index.js';
import { env } from '../env.js';
import { claimNextJob, recoverExpiredJobs } from '../services/jobRunner.js';
import { stopWorker } from '../services/worker.js';

interface Session {
  token: string;
  organization: { id: string; name: string };
  user: { id: string };
}

describe('Phase 3.41 — Retry State-Machine Separation & Atomic Manual Retry', () => {
  let app: FastifyInstance;
  let ownerA: Session;
  let ownerB: Session;
  let projectA: string;
  let projectB: string;

  const auth = (session: Session) => ({ authorization: `Bearer ${session.token}` });

  async function register(orgName: string, email: string): Promise<Session> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, password: 'password123', fullName: 'Retry Tester', organizationName: orgName },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json() as Session;
  }

  async function createProject(session: Session, name: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: auth(session),
      payload: { name },
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { id: string }).id;
  }

  async function seedJob(
    session: Session,
    projectId: string,
    opts: {
      status?: 'queued' | 'processing' | 'completed' | 'failed';
      attempts?: number;
      recoveryAttempts?: number;
      manualRetryAttempts?: number;
      expiredLease?: boolean;
      workerId?: string | null;
    } = {},
  ): Promise<{ fileId: string; jobId: string }> {
    const db = await getDb();
    const fileId = randomUUID();
    const jobId = randomUUID();
    const status = opts.status ?? 'failed';
    const fileStatus = status === 'completed' ? 'processed' : status;
    await db.query(
      `insert into uploaded_files (id, organization_id, project_id, file_name, format, mime_type, size_bytes, checksum, storage_key, status, uploaded_by)
       values ($1, $2, $3, $4, 'csv', 'text/csv', 10, $5, $6, $7, $8)`,
      [fileId, session.organization.id, projectId, `f-${fileId.slice(0, 6)}.csv`, `sha-${fileId}`, `k/${fileId}.csv`, fileStatus, session.user.id],
    );
    await db.query(
      `insert into ingestion_jobs (
         id, organization_id, project_id, file_id, status, stage, progress,
         worker_id, heartbeat_at, lease_expires_at, attempts, recovery_attempts, manual_retry_attempts
       )
       values (
         $1, $2, $3, $4, $5, $5, $6,
         $7,
         ${opts.expiredLease ? "clock_timestamp() - interval '10 seconds'" : opts.status === 'processing' ? 'clock_timestamp()' : 'null'},
         ${opts.expiredLease ? "clock_timestamp() - interval '5 seconds'" : opts.status === 'processing' ? "clock_timestamp() + interval '60 seconds'" : 'null'},
         $8, $9, $10
       )`,
      [
        jobId,
        session.organization.id,
        projectId,
        fileId,
        status,
        status === 'completed' ? 100 : 0,
        opts.workerId ?? (status === 'processing' ? 'worker-test' : null),
        opts.attempts ?? 0,
        opts.recoveryAttempts ?? 0,
        opts.manualRetryAttempts ?? 0,
      ],
    );
    return { fileId, jobId };
  }

  beforeAll(async () => {
    app = await buildApp();
    await stopWorker();
    const suffix = randomUUID().slice(0, 8);
    ownerA = await register(`RetryOrgA-${suffix}`, `retry-a-${suffix}@test.local`);
    ownerB = await register(`RetryOrgB-${suffix}`, `retry-b-${suffix}@test.local`);
    projectA = await createProject(ownerA, 'ProjA');
    projectB = await createProject(ownerB, 'ProjB');
  });

  afterAll(async () => {
    await stopWorker();
    await app.close();
  });

  it('1 & 3. manual retries do not consume automatic recovery budget, and recovery stops at configured limit', async () => {
    const db = await getDb();
    const { jobId } = await seedJob(ownerA, projectA, { status: 'failed' });

    // Perform 3 manual retries (equal to default workerMaxRecoveryAttempts = 3)
    for (let i = 1; i <= 3; i += 1) {
      const res = await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/retry`, headers: auth(ownerA) });
      expect(res.statusCode, res.body).toBe(202);
      const body = res.json() as { manualRetryAttempts: number; recoveryAttempts: number; attempts: number };
      expect(body.manualRetryAttempts).toBe(i);
      expect(body.recoveryAttempts).toBe(0);
      expect(body.attempts).toBe(i);
      // Transition to failed so we can manually retry again
      await db.query("update ingestion_jobs set status = 'failed' where id = $1", [jobId]);
    }

    // Re-queue via a 4th manual retry, claim it, expire its lease, and verify full recovery budget remains
    const res4 = await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/retry`, headers: auth(ownerA) });
    expect(res4.statusCode).toBe(202);

    for (let rec = 1; rec <= 2; rec += 1) {
      expect(await claimNextJob({ workerId: `w-rec-${rec}`, leaseDurationMs: 60_000 })).toBe(jobId);
      await db.query("update ingestion_jobs set lease_expires_at = clock_timestamp() - interval '5 seconds' where id = $1", [jobId]);
      const requeued = await recoverExpiredJobs({ maxAttempts: 2 });
      expect(requeued).toContain(jobId);
    }

    // Claim once more and expire lease: now recovery_attempts === 2 === maxAttempts -> terminal failure
    expect(await claimNextJob({ workerId: 'w-rec-final', leaseDurationMs: 60_000 })).toBe(jobId);
    await db.query("update ingestion_jobs set lease_expires_at = clock_timestamp() - interval '5 seconds' where id = $1", [jobId]);
    const finalRequeued = await recoverExpiredJobs({ maxAttempts: 2 });
    expect(finalRequeued).not.toContain(jobId);

    const row = await db.one<{ status: string; recovery_attempts: number; manual_retry_attempts: number; attempts: number }>(
      'select status, recovery_attempts, manual_retry_attempts, attempts from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(row).toEqual({
      status: 'failed',
      recovery_attempts: 2,
      manual_retry_attempts: 4,
      attempts: 6,
    });
  });

  it('2 & 4. automatic recovery does not consume manual retry budget, and manual retries stop at independent limit', async () => {
    const db = await getDb();
    const { jobId } = await seedJob(ownerA, projectA, {
      status: 'processing',
      expiredLease: true,
      recoveryAttempts: 2,
      attempts: 2,
    });

    // Exhaust recovery budget -> terminal failed, manual_retry_attempts still 0
    await recoverExpiredJobs({ maxAttempts: 2 });
    const afterRec = await db.one<{ status: string; recovery_attempts: number; manual_retry_attempts: number }>(
      'select status, recovery_attempts, manual_retry_attempts from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(afterRec).toEqual({ status: 'failed', recovery_attempts: 2, manual_retry_attempts: 0 });

    // Exhaust independent manual retry budget (env.workerMaxManualRetries)
    for (let i = 1; i <= env.workerMaxManualRetries; i += 1) {
      const res = await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/retry`, headers: auth(ownerA) });
      expect(res.statusCode, res.body).toBe(202);
      expect((res.json() as { manualRetryAttempts: number }).manualRetryAttempts).toBe(i);
      await db.query("update ingestion_jobs set status = 'failed' where id = $1", [jobId]);
    }

    const exhausted = await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/retry`, headers: auth(ownerA) });
    expect(exhausted.statusCode).toBe(409);
    expect(exhausted.body).toContain('maximum manual retry limit');
  });

  it('5. database outages consume neither recovery nor manual retry budget', async () => {
    const db = await getDb();
    const { jobId } = await seedJob(ownerA, projectA, {
      status: 'processing',
      expiredLease: true,
      recoveryAttempts: 1,
      manualRetryAttempts: 1,
      attempts: 2,
    });

    const origTx = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockRejectedValueOnce(Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    try {
      await expect(recoverExpiredJobs({ maxAttempts: 3 })).rejects.toThrow('ECONNREFUSED');
    } finally {
      spy.mockRestore();
      expect(db.transaction).toBeDefined();
    }

    const row = await db.one<{ recovery_attempts: number; manual_retry_attempts: number; attempts: number }>(
      'select recovery_attempts, manual_retry_attempts, attempts from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(row).toEqual({ recovery_attempts: 1, manual_retry_attempts: 1, attempts: 2 });
    void origTx;
  });

  it('6. two concurrent manual retry requests cannot both succeed or double-increment counters', async () => {
    const db = await getDb();
    const { jobId } = await seedJob(ownerA, projectA, { status: 'failed' });

    const [r1, r2] = await Promise.all([
      app.inject({ method: 'POST', url: `/api/jobs/${jobId}/retry`, headers: auth(ownerA) }),
      app.inject({ method: 'POST', url: `/api/jobs/${jobId}/retry`, headers: auth(ownerA) }),
    ]);

    const statuses = [r1.statusCode, r2.statusCode].sort();
    expect(statuses).toEqual([202, 409]);

    const row = await db.one<{ status: string; manual_retry_attempts: number; attempts: number }>(
      'select status, manual_retry_attempts, attempts from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(row).toEqual({ status: 'queued', manual_retry_attempts: 1, attempts: 1 });
  });

  it('7. a retry request racing with active processing cannot re-queue the job', async () => {
    const db = await getDb();
    const { jobId } = await seedJob(ownerA, projectA, { status: 'processing', workerId: 'live-worker' });

    const res = await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/retry`, headers: auth(ownerA) });
    expect(res.statusCode).toBe(409);

    const row = await db.one<{ status: string; worker_id: string | null; manual_retry_attempts: number }>(
      'select status, worker_id, manual_retry_attempts from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(row).toEqual({ status: 'processing', worker_id: 'live-worker', manual_retry_attempts: 0 });
  });

  it('8. a retry request racing with expired-lease recovery preserves a valid state', async () => {
    const db = await getDb();
    const { jobId } = await seedJob(ownerA, projectA, {
      status: 'processing',
      expiredLease: true,
      recoveryAttempts: 0,
    });

    const [recovered, retryRes] = await Promise.all([
      recoverExpiredJobs({ maxAttempts: 3 }),
      app.inject({ method: 'POST', url: `/api/jobs/${jobId}/retry`, headers: auth(ownerA) }),
    ]);

    expect(recovered).toContain(jobId);
    expect(retryRes.statusCode).toBe(409);

    const row = await db.one<{ status: string; recovery_attempts: number; manual_retry_attempts: number }>(
      'select status, recovery_attempts, manual_retry_attempts from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(row).toEqual({ status: 'queued', recovery_attempts: 1, manual_retry_attempts: 0 });
  });

  it('9. cross-tenant job IDs cannot update another organization job or uploaded file', async () => {
    const db = await getDb();
    const { fileId, jobId } = await seedJob(ownerA, projectA, { status: 'failed' });

    const res = await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/retry`, headers: auth(ownerB) });
    expect(res.statusCode).toBe(404);

    const jobRow = await db.one<{ status: string; manual_retry_attempts: number }>(
      'select status, manual_retry_attempts from ingestion_jobs where id = $1',
      [jobId],
    );
    const fileRow = await db.one<{ status: string }>('select status from uploaded_files where id = $1', [fileId]);
    expect(jobRow).toEqual({ status: 'failed', manual_retry_attempts: 0 });
    expect(fileRow?.status).toBe('failed');
  });

  it('10. uploaded_files and ingestion_jobs state changes roll back together on transaction failure', async () => {
    const db = await getDb();
    const { fileId, jobId } = await seedJob(ownerA, projectA, { status: 'failed' });

    const origTx = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) => {
      return origTx(async (tx) => {
        const origQuery = tx.query.bind(tx);
        let qCount = 0;
        const qSpy = vi.spyOn(tx, 'query').mockImplementation(async (sql, params) => {
          qCount += 1;
          if (typeof sql === 'string' && sql.includes('update uploaded_files')) {
            throw new Error('simulated uploaded_files update failure');
          }
          return origQuery(sql, params);
        });
        try {
          return await fn(tx);
        } finally {
          qSpy.mockRestore();
          void qCount;
        }
      });
    });

    try {
      const res = await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/retry`, headers: auth(ownerA) });
      expect(res.statusCode).toBe(500);
    } finally {
      spy.mockRestore();
    }

    const jobRow = await db.one<{ status: string; manual_retry_attempts: number; attempts: number }>(
      'select status, manual_retry_attempts, attempts from ingestion_jobs where id = $1',
      [jobId],
    );
    const fileRow = await db.one<{ status: string }>('select status from uploaded_files where id = $1', [fileId]);
    expect(jobRow).toEqual({ status: 'failed', manual_retry_attempts: 0, attempts: 0 });
    expect(fileRow?.status).toBe('failed');
  });

  it('11. existing API behavior for permitted retry states (completed and failed) remains intact and clears lease fields', async () => {
    const db = await getDb();
    const { jobId } = await seedJob(ownerA, projectA, {
      status: 'completed',
      workerId: 'stale-worker',
    });

    const res = await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/retry`, headers: auth(ownerA) });
    expect(res.statusCode, res.body).toBe(202);
    const body = res.json() as { status: string; manualRetryAttempts: number; attempts: number };
    expect(body.status).toBe('queued');
    expect(body.manualRetryAttempts).toBe(1);
    expect(body.attempts).toBe(1);

    const row = await db.one<{ worker_id: string | null; heartbeat_at: string | null; lease_expires_at: string | null }>(
      'select worker_id, heartbeat_at, lease_expires_at from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(row).toEqual({ worker_id: null, heartbeat_at: null, lease_expires_at: null });
  });
});
