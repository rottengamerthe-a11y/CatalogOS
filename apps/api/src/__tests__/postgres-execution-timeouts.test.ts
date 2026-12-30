import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { createPostgresPool, type Db } from '../db/index.js';
import { isStatementTimeoutError } from '../lib/errors.js';
import { resolvePostgresTestUrl } from '../test/postgres-test-url.js';

const PG_URL = resolvePostgresTestUrl();

function makePoolDb(pool: pg.Pool): Db {
  return {
    dialect: 'postgres',
    async query<T>(sql: string, params: unknown[] = []) {
      return (await pool.query(sql, params as never[])).rows as T[];
    },
    async one<T>(sql: string, params: unknown[] = []) {
      const res = await pool.query(sql, params as never[]);
      return (res.rows[0] as T) ?? null;
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>) {
      const client = await pool.connect();
      let destroyClient = false;
      const onClientError = () => {
        destroyClient = true;
      };
      client.on('error', onClientError);
      const tx: Db = {
        dialect: 'postgres',
        async query<R>(sql: string, params: unknown[] = []) {
          return (await client.query(sql, params as never[])).rows as R[];
        },
        async one<R>(sql: string, params: unknown[] = []) {
          const res = await client.query(sql, params as never[]);
          return (res.rows[0] as R) ?? null;
        },
        async exec(sql: string) {
          await client.query(sql);
        },
        transaction() {
          return Promise.reject(new Error('Nested database transactions are not supported'));
        },
        async close() {},
      };
      try {
        await client.query('BEGIN');
        const result = await fn(tx);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          destroyClient = true;
        }
        throw error;
      } finally {
        client.removeListener('error', onClientError);
        client.release(destroyClient);
      }
    },
    async close() {
      await pool.end();
    },
  };
}

describe.skipIf(!PG_URL)('Phase 3.49.1 — Real PostgreSQL 17 Execution Timeout & Recovery', () => {
  let probeClient: pg.Client;

  beforeAll(async () => {
    probeClient = new pg.Client({ connectionString: PG_URL });
    await probeClient.connect();
    const { rows } = await probeClient.query<{ version: string; version_num: string }>(
      "select current_setting('server_version') as version, current_setting('server_version_num') as version_num",
    );
    expect(rows[0]?.version ?? '').toMatch(/^17\./);
    expect(Number(rows[0]?.version_num ?? 0)).toBeGreaterThanOrEqual(170000);
  });

  afterAll(async () => {
    await probeClient?.end().catch(() => undefined);
  });

  it('1. terminates slow query via PostgreSQL server-side statement_timeout with SQLSTATE 57014', async () => {
    const pool = createPostgresPool(PG_URL!, { statementTimeoutMs: 120, max: 2 });
    try {
      const started = performance.now();
      let caught: unknown;
      try {
        await pool.query('select pg_sleep(1.5)');
      } catch (err) {
        caught = err;
      }
      const elapsed = performance.now() - started;
      expect(caught).toBeDefined();
      expect((caught as { code?: string }).code).toBe('57014');
      expect(isStatementTimeoutError(caught)).toBe(true);
      expect(elapsed).toBeLessThan(1_200);
    } finally {
      await pool.end();
    }
  });

  it('2. maps real PostgreSQL 57014 statement_timeout to HTTP 504 without leaking SQL and keeps unrelated DB errors as 500', async () => {
    const pool = createPostgresPool(PG_URL!, { statementTimeoutMs: 120, max: 2 });
    const app = await buildApp();
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'pg-timeout-http@example.com',
          password: 'Password123!',
          fullName: 'PG Timeout HTTP',
          organizationName: 'PG Timeout Org',
        },
      });
      expect(reg.statusCode).toBe(201);
      const { token } = reg.json() as { token: string };

      app.get('/api/test-pg-timeout', async () => {
        await pool.query('select pg_sleep(1.5)');
        return { ok: true };
      });
      app.get('/api/test-pg-other-error', async () => {
        await pool.query('select * from non_existent_table_phase_3_49_1');
        return { ok: true };
      });

      const timeoutRes = await app.inject({
        method: 'GET',
        url: '/api/test-pg-timeout',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(timeoutRes.statusCode).toBe(504);
      expect(timeoutRes.json()).toEqual({ error: 'The database query exceeded the maximum execution time limit.' });

      const otherRes = await app.inject({
        method: 'GET',
        url: '/api/test-pg-other-error',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(otherRes.statusCode).toBe(500);
      expect(otherRes.json()).toEqual({ error: 'Something went wrong. The failure has been logged.' });

      const ok = await pool.query<{ ok: number }>('select 1 as ok');
      expect(ok.rows[0]?.ok).toBe(1);
    } finally {
      await app.close();
      await pool.end();
    }
  });

  it('3. rolls back transaction on statement_timeout and keeps single-connection pool usable without aborted state', async () => {
    const pool = createPostgresPool(PG_URL!, { statementTimeoutMs: 120, max: 1 });
    const db = makePoolDb(pool);
    try {
      await expect(
        db.transaction(async (tx) => {
          await tx.one('select 1 as ok');
          await tx.query('select pg_sleep(1.5)');
        }),
      ).rejects.toMatchObject({ code: '57014' });

      const next = await db.one<{ ok: number }>('select 1 as ok');
      expect(next?.ok).toBe(1);

      const txNext = await db.transaction(async (tx) => tx.one<{ ok: number }>('select 2 as ok'));
      expect(txNext?.ok).toBe(2);
    } finally {
      await pool.end();
    }
  });

  it('4. enforces PostgreSQL idle_in_transaction_session_timeout and recovers pool on subsequent queries', async () => {
    const poolErrors: Array<{ errorClass: string; errorCode: string | null; message: string }> = [];
    const pool = createPostgresPool(PG_URL!, {
      idleInTransactionSessionTimeoutMs: 150,
      statementTimeoutMs: 10_000,
      max: 1,
      onError: (diag) => poolErrors.push(diag),
    });

    try {
      const client = await pool.connect();
      let destroyClient = false;
      const onClientError = () => {
        destroyClient = true;
      };
      client.on('error', onClientError);
      try {
        await client.query('BEGIN');
        await new Promise((resolve) => setTimeout(resolve, 350));
        let termErr: unknown;
        try {
          await client.query('select 1 as ok');
        } catch (err) {
          termErr = err;
          destroyClient = true;
        }
        expect(termErr).toBeDefined();
        const code = (termErr as { code?: string }).code;
        expect(['25P03', '57P01', undefined].includes(code)).toBe(true);
      } finally {
        client.removeListener('error', onClientError);
        client.release(destroyClient);
      }

      const recovered = await pool.query<{ ok: number }>('select 1 as ok');
      expect(recovered.rows[0]?.ok).toBe(1);
    } finally {
      await pool.end();
    }
  });

  it('5. destroys dead connection when rollback fails after backend termination and recovers pool', async () => {
    const poolErrors: Array<{ errorClass: string; errorCode: string | null; message: string }> = [];
    const pool = createPostgresPool(PG_URL!, {
      statementTimeoutMs: 10_000,
      max: 1,
      onError: (diag) => poolErrors.push(diag),
    });
    const db = makePoolDb(pool);

    try {
      await expect(
        db.transaction(async (tx) => {
          const pidRow = await tx.one<{ pid: number }>('select pg_backend_pid() as pid');
          await probeClient.query('select pg_terminate_backend($1)', [pidRow!.pid]);
          await tx.one('select 1 as ok');
        }),
      ).rejects.toBeDefined();

      const recovered = await db.one<{ ok: number }>('select 1 as ok');
      expect(recovered?.ok).toBe(1);
    } finally {
      await pool.end();
    }
  });
});
