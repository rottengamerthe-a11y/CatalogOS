import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { createPostgresPool, getDb, migrate, type Db } from '../db/index.js';
import { env } from '../env.js';
import { isStatementTimeoutError } from '../lib/errors.js';
import { runIngestionJob } from '../services/jobRunner.js';
import { setStorageForTest, type StorageDriver } from '../storage/index.js';

describe('Phase 3.49 — Bounded Worker Execution & Database Execution Safety', () => {
  afterEach(() => {
    setStorageForTest(null);
    vi.restoreAllMocks();
  });

  it('1. times out hung ingestion jobs cleanly, preserves recovery_attempts, and leaves job manually retryable', async () => {
    const app = await buildApp();
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'timeout-worker@example.com',
          password: 'Password123!',
          fullName: 'Timeout User',
          organizationName: 'Timeout Org',
        },
      });
      const { token } = reg.json() as { token: string };

      const proj = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { authorization: `Bearer ${token}` },
        payload: { name: 'Timeout Project' },
      });
      const projectId = (proj.json() as { id: string }).id;

      const db = await getDb();
      const fileRow = await db.one<{ id: string }>(
        `insert into uploaded_files
           (organization_id, project_id, file_name, format, mime_type, size_bytes, checksum, storage_key, status, metadata)
         values (
           (select id from organizations limit 1), $1, 'hung.pdf', 'pdf', 'application/pdf', 100, 'abc', 'org/proj/hung.pdf', 'queued', '{}'::jsonb
         ) returning id`,
        [projectId],
      );
      const jobRow = await db.one<{ id: string }>(
        `insert into ingestion_jobs (organization_id, project_id, file_id, status, stage, progress)
         values ((select id from organizations limit 1), $1, $2, 'queued', 'queued', 0) returning id`,
        [projectId, fileRow!.id],
      );

      const hungStorage: StorageDriver = {
        kind: 'supabase',
        put: vi.fn(),
        get: vi.fn(() => new Promise<Buffer>(() => undefined)),
        remove: vi.fn(),
        signedUrl: vi.fn(),
      };
      setStorageForTest(hungStorage);

      await runIngestionJob(jobRow!.id, {
        workerId: 'worker-timeout-1',
        executionTimeoutMs: 60,
        leaseDurationMs: 30_000,
      });

      const after = await db.one<{
        status: string;
        error: string | null;
        worker_id: string | null;
        recovery_attempts: number;
      }>('select status, error, worker_id, recovery_attempts from ingestion_jobs where id = $1', [jobRow!.id]);
      expect(after?.status).toBe('failed');
      expect(after?.error).toBe('The ingestion job exceeded the maximum execution time limit');
      expect(after?.worker_id).toBeNull();
      expect(after?.recovery_attempts).toBe(0);

      const retryRes = await app.inject({
        method: 'POST',
        url: `/api/jobs/${jobRow!.id}/retry`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(retryRes.statusCode).toBe(202);
    } finally {
      await app.close();
    }
  });

  it('2. distinguishes shutdown abort from execution timeout and leaves job recoverable without marking failed', async () => {
    const app = await buildApp();
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'shutdown-vs-timeout@example.com',
          password: 'Password123!',
          fullName: 'Shutdown User',
          organizationName: 'Shutdown Org',
        },
      });
      const { token } = reg.json() as { token: string };

      const proj = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { authorization: `Bearer ${token}` },
        payload: { name: 'Shutdown Project' },
      });
      const projectId = (proj.json() as { id: string }).id;

      const db = await getDb();
      const fileRow = await db.one<{ id: string }>(
        `insert into uploaded_files
           (organization_id, project_id, file_name, format, mime_type, size_bytes, checksum, storage_key, status, metadata)
         values (
           (select id from organizations where name = 'Shutdown Org'), $1, 'shutdown.pdf', 'pdf', 'application/pdf', 100, 'def', 'org/proj/shutdown.pdf', 'queued', '{}'::jsonb
         ) returning id`,
        [projectId],
      );
      const jobRow = await db.one<{ id: string }>(
        `insert into ingestion_jobs (organization_id, project_id, file_id, status, stage, progress)
         values ((select id from organizations where name = 'Shutdown Org'), $1, $2, 'queued', 'queued', 0) returning id`,
        [projectId, fileRow!.id],
      );

      const controller = new AbortController();
      const hungStorage: StorageDriver = {
        kind: 'supabase',
        put: vi.fn(),
        get: vi.fn(() => {
          setTimeout(() => controller.abort(), 20);
          return new Promise<Buffer>(() => undefined);
        }),
        remove: vi.fn(),
        signedUrl: vi.fn(),
      };
      setStorageForTest(hungStorage);

      await runIngestionJob(jobRow!.id, {
        workerId: 'worker-shutdown-1',
        executionTimeoutMs: 5_000,
        signal: controller.signal,
      });

      const after = await db.one<{ status: string; worker_id: string | null }>(
        'select status, worker_id from ingestion_jobs where id = $1',
        [jobRow!.id],
      );
      expect(after?.status).toBe('processing');
      expect(after?.worker_id).toBe('worker-shutdown-1');
    } finally {
      await app.close();
    }
  });

  it('3. configures PostgreSQL pool server-side statement_timeout, idle_in_transaction_session_timeout, and idleTimeoutMillis', async () => {
    const pool = createPostgresPool('postgres://user:pass@127.0.0.1:5432/catalogos_test');
    try {
      expect(pool.options.statement_timeout).toBe(env.dbStatementTimeoutMs);
      expect(pool.options.idle_in_transaction_session_timeout).toBe(env.dbIdleInTransactionTimeoutMs);
      expect(pool.options.idleTimeoutMillis).toBe(env.dbPoolIdleTimeoutMs);
      expect(pool.options.connectionTimeoutMillis).toBe(env.dbConnectionTimeoutMsValue);
    } finally {
      await pool.end();
    }
  });

  it('4. maps PostgreSQL 57014 statement_timeout errors to HTTP 504 without leaking SQL details', async () => {
    expect(isStatementTimeoutError({ code: '57014' })).toBe(true);
    expect(isStatementTimeoutError({ cause: { code: '57014' } })).toBe(true);
    expect(isStatementTimeoutError({ code: '23505' })).toBe(false);

    const app = await buildApp();
    try {
      app.get('/api/test-statement-timeout', async () => {
        throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      });

      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'stmt-timeout@example.com',
          password: 'Password123!',
          fullName: 'Stmt User',
          organizationName: 'Stmt Org',
        },
      });
      const { token } = reg.json() as { token: string };

      const res = await app.inject({
        method: 'GET',
        url: '/api/test-statement-timeout',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(504);
      expect(res.json()).toEqual({ error: 'The database query exceeded the maximum execution time limit.' });
    } finally {
      await app.close();
    }
  });

  it('5. exempts DDL migrations from query statement_timeout via SET LOCAL statement_timeout = 0', async () => {
    const executedSql: string[] = [];
    const stubTx: Db = {
      dialect: 'postgres',
      async query<T>(sql: string) {
        executedSql.push(sql);
        return [{ x: 1 }] as T[];
      },
      async one<T>(sql: string) {
        executedSql.push(sql);
        return { x: 1 } as T;
      },
      async exec(sql: string) {
        executedSql.push(sql);
      },
      async transaction() {
        throw new Error('nested');
      },
      async close() {},
    };
    const stubDb: Db = {
      dialect: 'postgres',
      query: stubTx.query,
      one: stubTx.one,
      exec: stubTx.exec,
      async transaction(fn) {
        return fn(stubTx);
      },
      async close() {},
    };

    await migrate(stubDb);
    expect(executedSql.some((s) => s.includes('set local statement_timeout = 0'))).toBe(true);
  });
});
