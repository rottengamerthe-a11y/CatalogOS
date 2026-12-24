import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { getDb, resetDbLoaderForTest, type Db } from '../db/index.js';
import { env } from '../env.js';
import { claimNextJob, recoverExpiredJobs } from '../services/jobRunner.js';
import { stopWorker } from '../services/worker.js';
import { resolvePostgresTestUrl } from '../test/postgres-test-url.js';

const PG_URL = resolvePostgresTestUrl();

interface Session {
  token: string;
  organization: { id: string; name: string };
  user: { id: string };
}

interface JobRow {
  id: string;
  organization_id: string;
  project_id: string;
  file_id: string;
  status: string;
  stage: string;
  progress: number;
  error: string | null;
  attempts: number;
  recovery_attempts: number;
  manual_retry_attempts: number;
  worker_id: string | null;
  heartbeat_at: Date | null;
  lease_expires_at: Date | null;
  started_at: Date | null;
  finished_at: Date | null;
  job_revision: string;
  [key: string]: unknown;
}

interface FileRow {
  id: string;
  organization_id: string;
  project_id: string;
  status: string;
  error_message: string | null;
  [key: string]: unknown;
}

interface ActivityRow {
  pid: number;
  query: string;
  wait_event_type: string | null;
  wait_event: string | null;
  state: string | null;
}

async function waitFor<T>(
  label: string,
  probe: () => Promise<T | null | undefined | false>,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function openClient(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: PG_URL });
  await client.connect();
  return client;
}

async function safeRollback(client: pg.Client | null | undefined): Promise<void> {
  if (!client) return;
  await client.query('ROLLBACK').catch(() => undefined);
}

async function safeEnd(client: pg.Client | null | undefined): Promise<void> {
  if (!client) return;
  await client.end().catch(() => undefined);
}

describe.skipIf(!PG_URL)('Phase 3.42B — Real PostgreSQL Retry State-Machine Concurrency', () => {
  let app: FastifyInstance;
  let prodDb: Db;
  let admin: pg.Client;
  let adminPid: number;
  let originalNodeEnv: string;
  let originalDatabaseUrl: string | null;
  let ownerA: Session;
  let ownerB: Session;
  let projectA: string;
  let projectB: string;

  const auth = (session: Session) => ({ authorization: `Bearer ${session.token}` });

  async function adminQuery<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    const res = await admin.query(sql, params as never[]);
    return res.rows as T[];
  }

  async function adminOne<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T | null> {
    const rows = await adminQuery<T>(sql, params);
    return (rows[0] as T | undefined) ?? null;
  }

  async function getJob(jobId: string): Promise<JobRow | null> {
    return adminOne<JobRow>('select * from ingestion_jobs where id = $1', [jobId]);
  }

  async function getFile(fileId: string): Promise<FileRow | null> {
    return adminOne<FileRow>('select * from uploaded_files where id = $1', [fileId]);
  }

  async function countJobsForFile(fileId: string): Promise<number> {
    const row = await adminOne<{ count: number }>(
      'select count(*)::int as count from ingestion_jobs where file_id = $1',
      [fileId],
    );
    return Number(row?.count ?? 0);
  }

  async function countQueuedJobsForFile(fileId: string): Promise<number> {
    const row = await adminOne<{ count: number }>(
      "select count(*)::int as count from ingestion_jobs where file_id = $1 and status = 'queued'",
      [fileId],
    );
    return Number(row?.count ?? 0);
  }

  async function waitForBlockedSessions(
    label: string,
    predicate: (row: ActivityRow) => boolean,
    expectedCount: number,
  ): Promise<ActivityRow[]> {
    return waitFor(label, async () => {
      const rows = await adminQuery<ActivityRow>(
        `select pid, query, wait_event_type, wait_event, state
           from pg_stat_activity
          where datname = current_database()
            and pid <> pg_backend_pid()
            and wait_event_type = 'Lock'`,
      );
      const matched = rows.filter(predicate);
      const pids = new Set(matched.map((row) => row.pid));
      return pids.size >= expectedCount ? matched : null;
    });
  }

  async function register(orgName: string, email: string): Promise<Session> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, password: 'password123', fullName: 'Retry PG Tester', organizationName: orgName },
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
      fileStatus?: string;
      fileErrorMessage?: string | null;
      jobErrorMessage?: string | null;
      backdateCreatedAt?: boolean;
    } = {},
  ): Promise<{ fileId: string; jobId: string }> {
    const fileId = randomUUID();
    const jobId = randomUUID();
    const status = opts.status ?? 'failed';
    const fileStatus = opts.fileStatus ?? (status === 'completed' ? 'processed' : status);
    const createdAtSql = opts.backdateCreatedAt
      ? "clock_timestamp() - interval '1 day'"
      : 'clock_timestamp()';
    const heartbeatSql = opts.expiredLease
      ? "clock_timestamp() - interval '10 seconds'"
      : status === 'processing'
        ? 'clock_timestamp()'
        : 'null';
    const leaseSql = opts.expiredLease
      ? "clock_timestamp() - interval '5 seconds'"
      : status === 'processing'
        ? "clock_timestamp() + interval '60 seconds'"
        : 'null';
    const workerId = opts.workerId ?? (status === 'processing' ? 'worker-test' : null);

    await adminQuery(
      `insert into uploaded_files (
         id, organization_id, project_id, file_name, format, mime_type, size_bytes,
         checksum, storage_key, status, error_message, uploaded_by
       )
       values ($1, $2, $3, $4, 'csv', 'text/csv', 10, $5, $6, $7, $8, $9)`,
      [
        fileId,
        session.organization.id,
        projectId,
        `f-${fileId.slice(0, 6)}.csv`,
        `sha-${fileId}`,
        `k/${fileId}.csv`,
        fileStatus,
        opts.fileErrorMessage ?? null,
        session.user.id,
      ],
    );

    await adminQuery(
      `insert into ingestion_jobs (
         id, organization_id, project_id, file_id, status, stage, progress, error,
         worker_id, heartbeat_at, lease_expires_at, attempts, recovery_attempts,
         manual_retry_attempts, created_at
       )
       values (
         $1, $2, $3, $4, $5, $5, $6, $7, $8, ${heartbeatSql}, ${leaseSql},
         $9, $10, $11, ${createdAtSql}
       )`,
      [
        jobId,
        session.organization.id,
        projectId,
        fileId,
        status,
        status === 'completed' ? 100 : 0,
        opts.jobErrorMessage ?? null,
        workerId,
        opts.attempts ?? 0,
        opts.recoveryAttempts ?? 0,
        opts.manualRetryAttempts ?? 0,
      ],
    );

    return { fileId, jobId };
  }

  beforeAll(async () => {
    originalNodeEnv = env.nodeEnv;
    originalDatabaseUrl = env.databaseUrl;

    admin = await openClient();
    const identity = await adminOne<{ version: string; version_num: string; database: string }>(
      "select current_setting('server_version') as version, current_setting('server_version_num') as version_num, current_database() as database",
    );
    expect(identity?.version ?? '').toMatch(/^17\./);
    expect(Number(identity?.version_num ?? 0)).toBeGreaterThanOrEqual(170000);
    expect(Number(identity?.version_num ?? 0)).toBeLessThan(180000);
    const adminPidRow = await adminOne<{ pid: number }>('select pg_backend_pid() as pid');
    adminPid = Number(adminPidRow?.pid);

    // Route the real production getDb()/pool adapter at the disposable PostgreSQL URL.
    // createDb() intentionally refuses DATABASE_URL under NODE_ENV=test, so bootstrap
    // the pool as production would, then restore the test-mode runtime flags before
    // building the Fastify app (logger/rate-limit behaviour stays test-only).
    env.nodeEnv = 'production';
    env.databaseUrl = PG_URL!;
    resetDbLoaderForTest();
    try {
      prodDb = await getDb();
      expect(prodDb.dialect).toBe('postgres');
      const prodIdentity = await prodDb.one<{ version: string; database: string }>(
        "select current_setting('server_version') as version, current_database() as database",
      );
      expect(prodIdentity).toEqual({ version: identity?.version, database: identity?.database });
    } finally {
      env.nodeEnv = originalNodeEnv;
    }

    app = await buildApp();
    await stopWorker();

    const migration = await adminOne<{ name: string }>(
      "select name from _migrations where name = '0014_retry_attempt_counters.sql'",
    );
    expect(migration?.name).toBe('0014_retry_attempt_counters.sql');

    const suffix = randomUUID().slice(0, 8);
    ownerA = await register(`RetryPGOrgA-${suffix}`, `retry-pg-a-${suffix}@test.local`);
    ownerB = await register(`RetryPGOrgB-${suffix}`, `retry-pg-b-${suffix}@test.local`);
    projectA = await createProject(ownerA, 'ProjA');
    projectB = await createProject(ownerB, 'ProjB');
  });

  afterEach(async () => {
    if (!admin || !ownerA || !ownerB) return;
    const orgIds = [ownerA.organization.id, ownerB.organization.id];
    // Remove scenario rows even if an assertion failed so tests stay isolated and
    // global job selection (claimNextJob/recoverExpiredJobs) cannot leak across tests.
    await adminQuery('delete from ingestion_jobs where organization_id = any($1::uuid[])', [orgIds]);
    await adminQuery('delete from uploaded_files where organization_id = any($1::uuid[])', [orgIds]);
  });

  afterAll(async () => {
    await stopWorker().catch(() => undefined);
    if (app) await app.close().catch(() => undefined);
    if (prodDb) await prodDb.close().catch(() => undefined);
    resetDbLoaderForTest();
    env.nodeEnv = originalNodeEnv;
    env.databaseUrl = originalDatabaseUrl;
    await safeEnd(admin);
  });

  it('A. concurrent manual retries: exactly one succeeds and increments both counters once', async () => {
    const { fileId, jobId } = await seedJob(ownerA, projectA, {
      status: 'failed',
      attempts: 0,
      recoveryAttempts: 0,
      manualRetryAttempts: 0,
      jobErrorMessage: 'seed failure',
      fileStatus: 'failed',
      fileErrorMessage: 'seed failure',
    });
    const jobBefore = await getJob(jobId);
    const fileBefore = await getFile(fileId);
    expect(jobBefore).toMatchObject({
      status: 'failed',
      attempts: 0,
      recovery_attempts: 0,
      manual_retry_attempts: 0,
    });
    expect(fileBefore).toMatchObject({ status: 'failed', error_message: 'seed failure' });

    const blocker = await openClient();
    let txOpen = false;
    let p1: Promise<{ statusCode: number; body: string; json: () => unknown }> | undefined;
    let p2: Promise<{ statusCode: number; body: string; json: () => unknown }> | undefined;
    try {
      await blocker.query('BEGIN');
      txOpen = true;
      const blockerPidRow = await blocker.query<{ pid: number }>('select pg_backend_pid() as pid');
      const blockerPid = Number(blockerPidRow.rows[0]?.pid);
      const lock = await blocker.query('select id from ingestion_jobs where id = $1 for update', [jobId]);
      expect(lock.rowCount).toBe(1);

      p1 = app.inject({ method: 'POST', url: `/api/jobs/${jobId}/retry`, headers: auth(ownerA) });
      p2 = app.inject({ method: 'POST', url: `/api/jobs/${jobId}/retry`, headers: auth(ownerA) });

      const blocked = await waitForBlockedSessions(
        'two concurrent retry transactions waiting on ingestion_jobs row lock',
        (row) => /from\s+ingestion_jobs[\s\S]*for\s+update/i.test(row.query),
        2,
      );
      const blockedPids = [...new Set(blocked.map((row) => row.pid))];
      expect(blockedPids).toHaveLength(2);
      expect(blockedPids).not.toContain(blockerPid);
      expect(blockedPids).not.toContain(adminPid);
      console.info(
        `[Phase 3.42B] A concurrent retry blocked backend pids=${blockedPids.join(',')} blocker=${blockerPid} observer=${adminPid}`,
      );

      await blocker.query('ROLLBACK');
      txOpen = false;

      const [r1, r2] = await Promise.all([p1, p2]);
      const responses = [r1, r2];
      const statuses = responses.map((r) => r.statusCode).sort((a, b) => a - b);
      expect(statuses).toEqual([202, 409]);
      const success = responses.find((r) => r.statusCode === 202)!;
      const conflict = responses.find((r) => r.statusCode === 409)!;
      expect(success.json()).toMatchObject({
        status: 'queued',
        manualRetryAttempts: 1,
        recoveryAttempts: 0,
        attempts: 1,
      });
      expect(conflict.body).toMatch(/already in progress/i);

      const jobAfter = await getJob(jobId);
      const fileAfter = await getFile(fileId);
      expect(jobAfter).toMatchObject({
        status: 'queued',
        stage: 'queued',
        progress: 0,
        error: null,
        worker_id: null,
        heartbeat_at: null,
        lease_expires_at: null,
        started_at: null,
        finished_at: null,
        manual_retry_attempts: 1,
        recovery_attempts: 0,
        attempts: 1,
      });
      expect(fileAfter).toMatchObject({ status: 'queued', error_message: null });
      expect(await countJobsForFile(fileId)).toBe(1);
      expect(await countQueuedJobsForFile(fileId)).toBe(1);
    } finally {
      if (txOpen) await safeRollback(blocker);
      await safeEnd(blocker);
      await Promise.allSettled([p1, p2].filter(Boolean) as Promise<unknown>[]);
    }
  });

  it('B. manual retry racing active processing: production claim wins and retry is rejected with 409', async () => {
    const { fileId, jobId } = await seedJob(ownerA, projectA, {
      status: 'queued',
      attempts: 0,
      recoveryAttempts: 0,
      manualRetryAttempts: 0,
      fileStatus: 'queued',
      backdateCreatedAt: true,
    });
    const jobBefore = await getJob(jobId);
    const fileBefore = await getFile(fileId);
    expect(jobBefore).toMatchObject({
      status: 'queued',
      worker_id: null,
      attempts: 0,
      recovery_attempts: 0,
      manual_retry_attempts: 0,
    });
    expect(fileBefore).toMatchObject({ status: 'queued', error_message: null });

    const blocker = await openClient();
    let txOpen = false;
    let retryPromise:
      | Promise<{ statusCode: number; body: string; json: () => unknown }>
      | undefined;
    try {
      await blocker.query('BEGIN');
      txOpen = true;
      // Hold an ACCESS EXCLUSIVE lock on organization_members so the production
      // auth hook for the retry request blocks before reaching the route handler.
      await blocker.query('LOCK TABLE organization_members IN ACCESS EXCLUSIVE MODE');

      retryPromise = app.inject({
        method: 'POST',
        url: `/api/jobs/${jobId}/retry`,
        headers: auth(ownerA),
      });

      const blocked = await waitForBlockedSessions(
        'retry request auth lookup waiting on organization_members lock',
        (row) => /from\s+organization_members/i.test(row.query),
        1,
      );
      const retryPid = blocked[0]?.pid;
      expect(retryPid).toBeGreaterThan(0);
      expect(retryPid).not.toBe(adminPid);
      const blockerPidRow = await blocker.query<{ pid: number }>('select pg_backend_pid() as pid');
      const blockerPid = Number(blockerPidRow.rows[0]?.pid);
      expect(retryPid).not.toBe(blockerPid);

      // While the manual retry request is paused, the real production worker claim
      // transitions the job to actively processing on a separate pool connection.
      const claimedId = await claimNextJob({ workerId: 'retry-race-worker', leaseDurationMs: 60_000 });
      expect(claimedId).toBe(jobId);

      const jobDuring = await getJob(jobId);
      expect(jobDuring).toMatchObject({
        status: 'processing',
        stage: 'starting',
        progress: 2,
        worker_id: 'retry-race-worker',
        attempts: 0,
        recovery_attempts: 0,
        manual_retry_attempts: 0,
      });
      expect(jobDuring?.heartbeat_at).not.toBeNull();
      expect(jobDuring?.lease_expires_at).not.toBeNull();
      expect(await getFile(fileId)).toEqual(fileBefore);

      await blocker.query('ROLLBACK');
      txOpen = false;

      const res = await retryPromise;
      expect(res.statusCode, res.body).toBe(409);
      expect(res.body).toMatch(/already in progress/i);
      console.info(
        `[Phase 3.42B] B retry request blocked pid=${retryPid} while claimNextJob transitioned job to processing`,
      );

      // No mutation from the rejected retry, including lease/worker ownership fields.
      expect(await getJob(jobId)).toEqual(jobDuring);
      expect(await getFile(fileId)).toEqual(fileBefore);
      expect(await countJobsForFile(fileId)).toBe(1);
      expect(await countQueuedJobsForFile(fileId)).toBe(0);
    } finally {
      if (txOpen) await safeRollback(blocker);
      await safeEnd(blocker);
      if (retryPromise) await retryPromise.catch(() => undefined);
    }
  });

  it('C. recovery vs manual retry on an expired lease: recovery requeues once and retry conflicts without corrupting state', async () => {
    const { fileId, jobId } = await seedJob(ownerA, projectA, {
      status: 'processing',
      expiredLease: true,
      workerId: 'stale-worker',
      attempts: 2,
      recoveryAttempts: 0,
      manualRetryAttempts: 0,
      fileStatus: 'processing',
      fileErrorMessage: 'stale file failure',
    });
    const jobBefore = await getJob(jobId);
    const fileBefore = await getFile(fileId);
    expect(jobBefore).toMatchObject({
      status: 'processing',
      worker_id: 'stale-worker',
      attempts: 2,
      recovery_attempts: 0,
      manual_retry_attempts: 0,
    });
    expect(fileBefore).toMatchObject({ status: 'processing', error_message: 'stale file failure' });

    const blocker = await openClient();
    let txOpen = false;
    let recoveryPromise: Promise<string[]> | undefined;
    let retryPromise:
      | Promise<{ statusCode: number; body: string; json: () => unknown }>
      | undefined;
    try {
      await blocker.query('BEGIN');
      txOpen = true;
      const blockerPidRow = await blocker.query<{ pid: number }>('select pg_backend_pid() as pid');
      const blockerPid = Number(blockerPidRow.rows[0]?.pid);
      const fileLock = await blocker.query('select id from uploaded_files where id = $1 for update', [
        fileId,
      ]);
      expect(fileLock.rowCount).toBe(1);

      recoveryPromise = recoverExpiredJobs();
      const recoveryBlocked = await waitForBlockedSessions(
        'recovery transaction waiting on uploaded_files row lock after locking job',
        (row) => /update\s+uploaded_files/i.test(row.query),
        1,
      );
      const recoveryPid = recoveryBlocked[0]?.pid;
      expect(recoveryPid).toBeGreaterThan(0);
      expect(recoveryPid).not.toBe(adminPid);
      expect(recoveryPid).not.toBe(blockerPid);

      retryPromise = app.inject({
        method: 'POST',
        url: `/api/jobs/${jobId}/retry`,
        headers: auth(ownerA),
      });
      const retryBlocked = await waitForBlockedSessions(
        'manual retry transaction waiting on ingestion_jobs row lock held by recovery',
        (row) => /from\s+ingestion_jobs[\s\S]*for\s+update/i.test(row.query),
        1,
      );
      const retryPid = retryBlocked[0]?.pid;
      expect(retryPid).toBeGreaterThan(0);
      expect(retryPid).not.toBe(adminPid);
      expect(retryPid).not.toBe(blockerPid);
      expect(retryPid).not.toBe(recoveryPid);
      console.info(
        `[Phase 3.42B] C recovery pid=${recoveryPid} retry pid=${retryPid} blocker=${blockerPid} observer=${adminPid}`,
      );

      await blocker.query('ROLLBACK');
      txOpen = false;

      const [recovered, retryRes] = await Promise.all([recoveryPromise, retryPromise]);
      expect(recovered.filter((id) => id === jobId)).toHaveLength(1);
      expect(retryRes.statusCode, retryRes.body).toBe(409);
      expect(retryRes.body).toMatch(/already in progress/i);

      const jobAfter = await getJob(jobId);
      const fileAfter = await getFile(fileId);
      expect(jobAfter).toMatchObject({
        status: 'queued',
        stage: 'recovered after lease expiry',
        progress: 0,
        error: null,
        worker_id: null,
        heartbeat_at: null,
        lease_expires_at: null,
        finished_at: null,
        attempts: 3,
        recovery_attempts: 1,
        manual_retry_attempts: 0,
      });
      expect(fileAfter).toMatchObject({ status: 'queued', error_message: null });
      expect(await countJobsForFile(fileId)).toBe(1);
      expect(await countQueuedJobsForFile(fileId)).toBe(1);
    } finally {
      if (txOpen) await safeRollback(blocker);
      await safeEnd(blocker);
      await Promise.allSettled([recoveryPromise, retryPromise].filter(Boolean) as Promise<unknown>[]);
    }
  });

  it('D. exhausted manual retry budget: 409 and no state, counter, file, or queued-row changes', async () => {
    const limit = env.workerMaxManualRetries;
    const { fileId, jobId } = await seedJob(ownerA, projectA, {
      status: 'failed',
      attempts: limit + 2,
      recoveryAttempts: 2,
      manualRetryAttempts: limit,
      jobErrorMessage: 'prior manual failure',
      fileStatus: 'failed',
      fileErrorMessage: 'prior file failure',
    });
    const jobBefore = await getJob(jobId);
    const fileBefore = await getFile(fileId);
    expect(jobBefore).toMatchObject({
      status: 'failed',
      attempts: limit + 2,
      recovery_attempts: 2,
      manual_retry_attempts: limit,
      error: 'prior manual failure',
    });
    expect(fileBefore).toMatchObject({ status: 'failed', error_message: 'prior file failure' });

    const res = await app.inject({
      method: 'POST',
      url: `/api/jobs/${jobId}/retry`,
      headers: auth(ownerA),
    });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.body).toMatch(/maximum manual retry limit/i);

    expect(await getJob(jobId)).toEqual(jobBefore);
    expect(await getFile(fileId)).toEqual(fileBefore);
    expect(await countJobsForFile(fileId)).toBe(1);
    expect(await countQueuedJobsForFile(fileId)).toBe(0);
  });

  it('E. exhausted recovery budget: expired job moves to failed with file failed and counters/attempts consistent', async () => {
    const limit = env.workerMaxRecoveryAttempts;
    const { fileId, jobId } = await seedJob(ownerA, projectA, {
      status: 'processing',
      expiredLease: true,
      workerId: 'exhausted-worker',
      attempts: 5,
      recoveryAttempts: limit,
      manualRetryAttempts: 2,
      jobErrorMessage: 'old job failure',
      fileStatus: 'processing',
      fileErrorMessage: 'old file failure',
    });
    const jobBefore = await getJob(jobId);
    const fileBefore = await getFile(fileId);
    expect(jobBefore).toMatchObject({
      status: 'processing',
      attempts: 5,
      recovery_attempts: limit,
      manual_retry_attempts: 2,
      finished_at: null,
    });
    expect(fileBefore).toMatchObject({ status: 'processing', error_message: 'old file failure' });

    const recovered = await recoverExpiredJobs();
    expect(recovered).not.toContain(jobId);

    const jobAfter = await getJob(jobId);
    const fileAfter = await getFile(fileId);
    expect(jobAfter?.status).toBe('failed');
    expect(jobAfter?.stage).toBe('failed');
    expect(jobAfter?.error).toMatch(/maximum processing recovery attempts/i);
    expect(jobAfter?.worker_id).toBeNull();
    expect(jobAfter?.heartbeat_at).toBeNull();
    expect(jobAfter?.lease_expires_at).toBeNull();
    expect(jobAfter?.finished_at).not.toBeNull();
    expect(Number(jobAfter?.recovery_attempts)).toBe(limit);
    expect(Number(jobAfter?.recovery_attempts)).toBeLessThanOrEqual(env.workerMaxRecoveryAttempts);
    expect(Number(jobAfter?.manual_retry_attempts)).toBe(2);
    expect(Number(jobAfter?.attempts)).toBe(5);
    expect(fileAfter?.status).toBe('failed');
    expect(fileAfter?.error_message).toBe(jobAfter?.error);
    expect(await countJobsForFile(fileId)).toBe(1);
    expect(await countQueuedJobsForFile(fileId)).toBe(0);
  });

  it('F. cross-tenant isolation: retry from another organization returns 404 and mutates nothing', async () => {
    const { fileId, jobId } = await seedJob(ownerA, projectA, {
      status: 'failed',
      attempts: 2,
      recoveryAttempts: 0,
      manualRetryAttempts: 1,
      jobErrorMessage: 'tenant failure',
      fileStatus: 'failed',
      fileErrorMessage: 'tenant file failure',
    });
    const jobBefore = await getJob(jobId);
    const fileBefore = await getFile(fileId);
    expect(ownerA.organization.id).not.toBe(ownerB.organization.id);

    const res = await app.inject({
      method: 'POST',
      url: `/api/jobs/${jobId}/retry`,
      headers: auth(ownerB),
    });
    expect(res.statusCode, res.body).toBe(404);
    expect(res.body).toMatch(/Ingestion job not found/i);

    expect(await getJob(jobId)).toEqual(jobBefore);
    expect(await getFile(fileId)).toEqual(fileBefore);
    expect(await countJobsForFile(fileId)).toBe(1);
    expect(await countQueuedJobsForFile(fileId)).toBe(0);
  });

  it('G. transaction rollback: real uploaded_files update failure rolls back job update, counters, and attempts', async () => {
    const { fileId, jobId } = await seedJob(ownerA, projectA, {
      status: 'failed',
      attempts: 0,
      recoveryAttempts: 0,
      manualRetryAttempts: 0,
      jobErrorMessage: 'rollback seed job',
      fileStatus: 'failed',
      fileErrorMessage: 'rollback seed file',
    });
    const jobBefore = await getJob(jobId);
    const fileBefore = await getFile(fileId);
    expect(jobBefore).toMatchObject({
      status: 'failed',
      attempts: 0,
      recovery_attempts: 0,
      manual_retry_attempts: 0,
    });
    expect(fileBefore).toMatchObject({ status: 'failed', error_message: 'rollback seed file' });

    const suffix = randomUUID().replace(/-/g, '').slice(0, 10);
    const probeSeq = `retry_probe_seq_${suffix}`;
    const jobFn = `retry_probe_job_fn_${suffix}`;
    const jobTrig = `retry_probe_job_trg_${suffix}`;
    const fileFn = `retry_probe_file_fn_${suffix}`;
    const fileTrig = `retry_probe_file_trg_${suffix}`;

    try {
      await admin.query(`create sequence ${probeSeq}`);
      await admin.query(
        `create or replace function ${jobFn}() returns trigger language plpgsql as $$
         begin
           if NEW.id = '${jobId}'::uuid then
             perform nextval('${probeSeq}');
           end if;
           return NEW;
         end;
         $$`,
      );
      await admin.query(
        `create trigger ${jobTrig} before update on ingestion_jobs
           for each row execute function ${jobFn}()`,
      );
      await admin.query(
        `create or replace function ${fileFn}() returns trigger language plpgsql as $$
         begin
           if NEW.id = '${fileId}'::uuid then
             raise exception 'simulated uploaded_files update failure' using errcode = 'P0001';
           end if;
           return NEW;
         end;
         $$`,
      );
      await admin.query(
        `create trigger ${fileTrig} before update on uploaded_files
           for each row execute function ${fileFn}()`,
      );

      const res = await app.inject({
        method: 'POST',
        url: `/api/jobs/${jobId}/retry`,
        headers: auth(ownerA),
      });
      expect(res.statusCode, res.body).toBe(500);

      // Sequences are non-transactional: this proves the ingestion_jobs UPDATE
      // actually executed inside the transaction before the uploaded_files failure.
      const probe = await adminOne<{ last_value: string; is_called: boolean }>(
        `select last_value::text as last_value, is_called from ${probeSeq}`,
      );
      expect(probe).toEqual({ last_value: '1', is_called: true });

      expect(await getJob(jobId)).toEqual(jobBefore);
      expect(await getFile(fileId)).toEqual(fileBefore);
      expect(await countJobsForFile(fileId)).toBe(1);
      expect(await countQueuedJobsForFile(fileId)).toBe(0);
    } finally {
      await admin.query(`drop trigger if exists ${fileTrig} on uploaded_files`).catch(() => undefined);
      await admin.query(`drop function if exists ${fileFn}()`).catch(() => undefined);
      await admin.query(`drop trigger if exists ${jobTrig} on ingestion_jobs`).catch(() => undefined);
      await admin.query(`drop function if exists ${jobFn}()`).catch(() => undefined);
      await admin.query(`drop sequence if exists ${probeSeq}`).catch(() => undefined);
    }
  });
});
