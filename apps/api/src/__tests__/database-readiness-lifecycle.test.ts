import net from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp, start } from '../app.js';
import {
  attachIdempotentClose,
  checkDatabaseReadiness,
  checkPostgresPoolReadiness,
  createSingleFlightLoader,
  getDb,
  type Db,
} from '../db/index.js';
import { conflict, forbidden, isDbUnavailableError, notFound, unauthorized } from '../lib/errors.js';

function makeStubDb(closeImpl: () => Promise<void> = async () => undefined): Db {
  return attachIdempotentClose(
    {
      dialect: 'postgres',
      async query() {
        return [];
      },
      async one() {
        return null;
      },
      async exec() {},
      async transaction(fn) {
        return fn(this);
      },
      async close() {},
    },
    closeImpl,
  );
}

describe('Phase 3.36 — Database Readiness, Outage Classification & Lifecycle Cleanup', () => {
  const servers: net.Server[] = [];

  afterAll(async () => {
    for (const s of servers) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  it('1, 2 & 3. /api/health remains DB-independent liveness while /api/health/ready probes DB and returns 503 without leaking details on outage', async () => {
    const appHealthy = await buildApp();
    try {
      const liveRes = await appHealthy.inject({ method: 'GET', url: '/api/health' });
      expect(liveRes.statusCode).toBe(200);
      expect(liveRes.json()).toMatchObject({ ok: true, service: 'catalogos-api' });

      const readyRes = await appHealthy.inject({ method: 'GET', url: '/api/health/ready' });
      expect(readyRes.statusCode).toBe(200);
      expect(readyRes.json()).toMatchObject({ ok: true, service: 'catalogos-api', database: 'ready' });
    } finally {
      await appHealthy.close();
    }

    const appBroken = await buildApp({
      checkReadiness: async () => {
        throw new Error('password authentication failed for postgresql://secret:pw@db.internal:5432/prod');
      },
    });
    try {
      const liveRes = await appBroken.inject({ method: 'GET', url: '/api/health' });
      expect(liveRes.statusCode).toBe(200);
      expect(liveRes.json()).toMatchObject({ ok: true });

      const readyRes = await appBroken.inject({ method: 'GET', url: '/api/health/ready' });
      expect(readyRes.statusCode).toBe(503);
      expect(readyRes.json()).toEqual({
        ok: false,
        service: 'catalogos-api',
        database: 'unavailable',
        error: 'Database is not ready',
      });
      expect(readyRes.body).not.toContain('postgresql://');
      expect(readyRes.body).not.toContain('secret');
    } finally {
      await appBroken.close();
    }
  });

  it('4. checkDatabaseReadiness bounds execution via server-side SET LOCAL statement_timeout inside transaction', async () => {
    const executedSql: string[] = [];
    const spyDb: Db = {
      dialect: 'postgres',
      async query() {
        return [];
      },
      async one() {
        return null;
      },
      async exec() {},
      async transaction(fn) {
        const tx: Db = {
          ...spyDb,
          async exec(sql) {
            executedSql.push(sql);
          },
          async one(sql) {
            executedSql.push(sql);
            return { ok: 1 } as never;
          },
        };
        return fn(tx);
      },
      async close() {},
    };

    await checkDatabaseReadiness(1500, spyDb);
    expect(executedSql).toEqual(['set local statement_timeout = 1500', 'select 1 as ok']);

    // Also verify real PGlite executes checkDatabaseReadiness cleanly
    const realDb = await getDb();
    await expect(checkDatabaseReadiness(2000, realDb)).resolves.toBeUndefined();
  });

  it('4b. checkPostgresPoolReadiness bounds delayed pool acquisition, SQL timeouts, and releases/destroys clients cleanly', async () => {
    // 1. Delayed pool acquisition rejects at readiness timeout and releases late client
    let lateReleaseCalls = 0;
    let resolveLateClient!: (client: unknown) => void;
    const delayedPool = {
      connect: () =>
        new Promise((resolve) => {
          resolveLateClient = resolve;
        }),
    };

    const startMs = Date.now();
    await expect(checkPostgresPoolReadiness(delayedPool as never, 120)).rejects.toThrow(
      'Database readiness check timed out waiting for pool connection',
    );
    expect(Date.now() - startMs).toBeLessThan(1500);

    // Late client resolution must immediately release so no connection leaks
    resolveLateClient({
      release: () => {
        lateReleaseCalls += 1;
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(lateReleaseCalls).toBe(1);

    // 2. Query read timeout destroys wedged client via release(true)
    const releaseArgs: Array<boolean | undefined> = [];
    const wedgedPool = {
      connect: async () => ({
        query: async (q: { text: string }) => {
          if (q.text === 'select 1 as ok') {
            throw new Error('Query read timeout');
          }
          return { rows: [] };
        },
        release: (destroy?: boolean) => {
          releaseArgs.push(destroy);
        },
      }),
    };
    await expect(checkPostgresPoolReadiness(wedgedPool as never, 500)).rejects.toThrow('Query read timeout');
    expect(releaseArgs).toEqual([true]);

    // 3. Server-side statement_timeout triggers ROLLBACK and clean release(false)
    const queries: string[] = [];
    const cleanReleaseArgs: Array<boolean | undefined> = [];
    const stmtTimeoutPool = {
      connect: async () => ({
        query: async (q: { text: string; query_timeout?: number }) => {
          queries.push(q.text);
          expect(q.query_timeout).toBeGreaterThan(0);
          if (q.text === 'select 1 as ok') {
            throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
          }
          return { rows: [] };
        },
        release: (destroy?: boolean) => {
          cleanReleaseArgs.push(destroy);
        },
      }),
    };
    await expect(checkPostgresPoolReadiness(stmtTimeoutPool as never, 500)).rejects.toThrow(/statement timeout/i);
    expect(queries[0]).toBe('BEGIN');
    expect(queries[1]).toMatch(/^set local statement_timeout = \d+$/);
    expect(queries[2]).toBe('select 1 as ok');
    expect(queries[3]).toBe('ROLLBACK');
    expect(cleanReleaseArgs).toEqual([false]);

    // 4. Successful pool readiness runs BEGIN -> SET LOCAL -> SELECT 1 -> COMMIT and releases cleanly
    const okQueries: string[] = [];
    const okReleaseArgs: Array<boolean | undefined> = [];
    const healthyPool = {
      connect: async () => ({
        query: async (q: { text: string; query_timeout?: number }) => {
          okQueries.push(q.text);
          expect(q.query_timeout).toBeGreaterThan(0);
          return { rows: [{ ok: 1 }] };
        },
        release: (destroy?: boolean) => {
          okReleaseArgs.push(destroy);
        },
      }),
    };
    await expect(checkPostgresPoolReadiness(healthyPool as never, 500)).resolves.toBeUndefined();
    expect(okQueries[0]).toBe('BEGIN');
    expect(okQueries[1]).toMatch(/^set local statement_timeout = \d+$/);
    expect(okQueries[2]).toBe('select 1 as ok');
    expect(okQueries[3]).toBe('COMMIT');
    expect(okReleaseArgs).toEqual([false]);
  });

  it('5 & 6. classifies explicit DB availability errors as HTTP 503 while preserving 4xx and 500 error semantics', async () => {
    for (const err of [
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }),
      Object.assign(new Error('connection failure'), { code: '08006' }),
      Object.assign(new Error('too many connections'), { code: '53300' }),
      Object.assign(new Error('terminating connection'), { code: '57P01' }),
      Object.assign(new Error('crash shutdown'), { code: '57P02' }),
      Object.assign(new Error('cannot connect now'), { code: '57P03' }),
      new Error('Connection terminated due to connection timeout'),
      new Error('timeout exceeded when trying to connect'),
    ]) {
      expect(isDbUnavailableError(err)).toBe(true);
    }

    // Genuine application / SQL syntax / client errors must NOT be classified as 503
    expect(isDbUnavailableError(Object.assign(new Error('syntax error'), { code: '42601' }))).toBe(false);
    expect(isDbUnavailableError(Object.assign(new Error('duplicate key'), { code: '23505' }))).toBe(false);
    expect(isDbUnavailableError(new Error('unexpected connection logic bug'))).toBe(false);

    const app = await buildApp();
    let injectedError: unknown = null;
    app.get('/api/test-error-probe', async () => {
      throw injectedError;
    });
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'probe@readiness.test',
          password: 'Password123!',
          fullName: 'Probe User',
          organizationName: 'Probe Org',
        },
      });
      expect(reg.statusCode).toBe(201);
      const { token } = reg.json() as { token: string };
      const headers = { authorization: `Bearer ${token}` };

      injectedError = Object.assign(new Error('admin shutdown postgresql://secret@host/db'), { code: '57P01' });
      const res503 = await app.inject({ method: 'GET', url: '/api/test-error-probe', headers });
      expect(res503.statusCode).toBe(503);
      expect(res503.headers['retry-after']).toBe('1');
      expect(res503.body).not.toContain('postgresql://');

      injectedError = unauthorized();
      expect((await app.inject({ method: 'GET', url: '/api/test-error-probe', headers })).statusCode).toBe(401);

      injectedError = forbidden();
      expect((await app.inject({ method: 'GET', url: '/api/test-error-probe', headers })).statusCode).toBe(403);

      injectedError = notFound();
      expect((await app.inject({ method: 'GET', url: '/api/test-error-probe', headers })).statusCode).toBe(404);

      injectedError = conflict('already exists');
      expect((await app.inject({ method: 'GET', url: '/api/test-error-probe', headers })).statusCode).toBe(409);

      injectedError = Object.assign(new Error('syntax error at or near SELECT'), { code: '42601' });
      expect((await app.inject({ method: 'GET', url: '/api/test-error-probe', headers })).statusCode).toBe(500);

      // Zod validation error on auth/login still returns 400
      const zodRes = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'bad' } });
      expect(zodRes.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('7, 8 & 9. db.close() is idempotent across repeated/concurrent calls and safely updates loader state', async () => {
    let closeCalls = 0;
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });

    const db = makeStubDb(async () => {
      closeCalls += 1;
      await closeGate;
    });

    const p1 = db.close();
    const p2 = db.close();
    expect(closeCalls).toBe(1);
    releaseClose();
    await Promise.all([p1, p2]);
    // Subsequent call after completion is a no-op
    await db.close();
    expect(closeCalls).toBe(1);

    // Loader clearIf only clears matching resolved instance and never erases newer initialization
    let idx = 0;
    const loader = createSingleFlightLoader(async () => {
      idx += 1;
      return { id: idx };
    });
    const first = await loader.get();
    expect(first.id).toBe(1);
    expect(loader.clearIf({ id: 999 })).toBe(false);
    expect(loader.clearIf(first)).toBe(true);
    const second = await loader.get();
    expect(second.id).toBe(2);
    expect(loader.clearIf(first)).toBe(false);
    expect((await loader.get()).id).toBe(2);
  });

  it('10, 11 & 12. startup failure during migration or app.listen cleans up resources and preserves original error even if cleanup fails', async () => {
    // 10. Failed migration cleans up acquired db once
    let migCloseCalls = 0;
    const migDb = makeStubDb(async () => {
      migCloseCalls += 1;
    });
    await expect(
      buildApp({
        loadDb: async () => migDb,
        runMigrations: async () => {
          throw new Error('migration-boom');
        },
      }),
    ).rejects.toThrow('migration-boom');
    expect(migCloseCalls).toBe(1);

    // 12a. Cleanup failure during migration does not replace original migration error
    const failingCloseDb = makeStubDb(async () => {
      throw new Error('close-boom');
    });
    await expect(
      buildApp({
        loadDb: async () => failingCloseDb,
        runMigrations: async () => {
          throw new Error('original-migration-error');
        },
      }),
    ).rejects.toThrow('original-migration-error');

    // 11 & 12b. Failed app.listen() (occupied port -> EADDRINUSE) stops worker, closes db, and preserves EADDRINUSE even if db.close() fails
    const blocker = net.createServer();
    servers.push(blocker);
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const occupiedPort = (blocker.address() as net.AddressInfo).port;

    let workerStopped = false;
    let listenCloseCalls = 0;
    const listenDb = makeStubDb(async () => {
      listenCloseCalls += 1;
      throw new Error('listen-cleanup-boom');
    });

    await expect(
      start({
        port: occupiedPort,
        host: '127.0.0.1',
        registerSignalHandlers: false,
        loadDb: async () => listenDb,
        runMigrations: async () => undefined,
        startWorkerFn: () => undefined,
        stopWorkerFn: async () => {
          workerStopped = true;
          return { drained: true, timedOut: false };
        },
      }),
    ).rejects.toThrow(/EADDRINUSE|address already in use/i);
    expect(workerStopped).toBe(true);
    expect(listenCloseCalls).toBe(1);
  });

  it('13. Phase 3.37: coalesces concurrent /api/health/ready requests (healthy and failing) and resets after settlement', async () => {
    let calls = 0;
    let shouldFail = false;
    let gate!: () => void;
    let currentGatePromise: Promise<void> | null = null;

    const app = await buildApp({
      checkReadiness: async () => {
        calls += 1;
        if (currentGatePromise) await currentGatePromise;
        if (shouldFail) throw new Error('db-down');
      },
    });

    try {
      // Concurrent healthy requests share 1 readiness operation
      currentGatePromise = new Promise<void>((r) => {
        gate = r;
      });
      const healthyBatch = Promise.all([
        app.inject({ method: 'GET', url: '/api/health/ready' }),
        app.inject({ method: 'GET', url: '/api/health/ready' }),
        app.inject({ method: 'GET', url: '/api/health/ready' }),
      ]);
      await new Promise((r) => setTimeout(r, 15));
      expect(calls).toBe(1);
      gate();
      const healthyResults = await healthyBatch;
      expect(healthyResults.map((r) => r.statusCode)).toEqual([200, 200, 200]);

      // Later request starts a fresh readiness check after success (no caching)
      currentGatePromise = null;
      const afterSuccess = await app.inject({ method: 'GET', url: '/api/health/ready' });
      expect(afterSuccess.statusCode).toBe(200);
      expect(calls).toBe(2);

      // Concurrent failing requests share 1 readiness operation
      shouldFail = true;
      currentGatePromise = new Promise<void>((r) => {
        gate = r;
      });
      const failingBatch = Promise.all([
        app.inject({ method: 'GET', url: '/api/health/ready' }),
        app.inject({ method: 'GET', url: '/api/health/ready' }),
        app.inject({ method: 'GET', url: '/api/health/ready' }),
      ]);
      await new Promise((r) => setTimeout(r, 15));
      expect(calls).toBe(3);
      gate();
      const failingResults = await failingBatch;
      expect(failingResults.map((r) => r.statusCode)).toEqual([503, 503, 503]);

      // Later request starts a fresh check after failure (not poisoned)
      shouldFail = false;
      currentGatePromise = null;
      const recovered = await app.inject({ method: 'GET', url: '/api/health/ready' });
      expect(recovered.statusCode).toBe(200);
      expect(calls).toBe(4);
    } finally {
      await app.close();
    }
  });

  it('14. Phase 3.37: late underlying pool.connect() prevents a second overlapping readiness acquisition until settled', async () => {
    let connectCalls = 0;
    let releaseClientCalls = 0;
    let resolveFirstConnect!: (client: unknown) => void;

    const pool = {
      connect: () => {
        connectCalls += 1;
        if (connectCalls === 1) {
          return new Promise((resolve) => {
            resolveFirstConnect = resolve;
          });
        }
        return Promise.resolve({
          query: async () => ({ rows: [{ ok: 1 }] }),
          release: () => {
            releaseClientCalls += 1;
          },
        });
      },
    };

    // First readiness call times out at 120ms while pool.connect() #1 is still pending
    await expect(checkPostgresPoolReadiness(pool as never, 120)).rejects.toThrow(
      'Database readiness check timed out waiting for pool connection',
    );
    expect(connectCalls).toBe(1);

    // Second readiness call arriving while #1's underlying pool.connect() is still pending
    // must NOT start a second pool.connect()
    await expect(checkPostgresPoolReadiness(pool as never, 120)).rejects.toThrow(
      'Database readiness check timed out waiting for pool connection',
    );
    expect(connectCalls).toBe(1);

    // Once #1's underlying connect resolves late, it releases cleanly and clears activePoolReadiness
    resolveFirstConnect({
      query: async () => ({ rows: [{ ok: 1 }] }),
      release: () => {
        releaseClientCalls += 1;
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(releaseClientCalls).toBe(1);

    // Now a fresh readiness check starts pool.connect() #2 and succeeds
    await expect(checkPostgresPoolReadiness(pool as never, 500)).resolves.toBeUndefined();
    expect(connectCalls).toBe(2);
    expect(releaseClientCalls).toBe(2);
  });
});
