import net from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { createPostgresPool, createSingleFlightLoader, getDb } from '../db/index.js';
import { env } from '../env.js';
import {
  assertEnvironment,
  DEFAULT_DB_CONNECTION_TIMEOUT_MS,
  EnvironmentValidationError,
  parseDbConnectionTimeoutMs,
} from '../lib/env-validation.js';

describe('Phase 3.34 — PostgreSQL Pool Crash & Acquisition Safeguards', () => {
  const servers: net.Server[] = [];

  afterAll(async () => {
    for (const s of servers) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  it('1. registers pool.on("error") on real pg.Pool, handles emitted idle errors, and redacts sensitive strings', async () => {
    const logged: Array<{ errorClass: string; errorCode: string | null; message: string }> = [];
    const pool = createPostgresPool('postgresql://user:pass@127.0.0.1:5432/db', {
      onError: (diag) => logged.push(diag),
    });

    try {
      expect(pool.listenerCount('error')).toBeGreaterThanOrEqual(1);
      const err = Object.assign(
        new Error('Connection failed for postgresql://secretuser:secretpass@db.example.com:5432/prod'),
        { code: '57P01' },
      );
      pool.emit('error', err, {} as never);

      expect(logged).toHaveLength(1);
      expect(logged[0]).toEqual({
        errorClass: 'Error',
        errorCode: '57P01',
        message: 'Connection failed for [REDACTED_DSN]',
      });
    } finally {
      await pool.end();
    }
  });

  it('2. configures bounded connectionTimeoutMillis (default 5000 ms) and rejects invalid overrides', async () => {
    expect(DEFAULT_DB_CONNECTION_TIMEOUT_MS).toBe(5_000);
    expect(env.dbConnectionTimeoutMsValue).toBe(5_000);
    expect(parseDbConnectionTimeoutMs(null)).toBe(5_000);
    expect(parseDbConnectionTimeoutMs('2500')).toBe(2500);
    expect(parseDbConnectionTimeoutMs('0')).toBeNull();
    expect(parseDbConnectionTimeoutMs('-100')).toBeNull();
    expect(parseDbConnectionTimeoutMs('abc')).toBeNull();
    expect(parseDbConnectionTimeoutMs('12.5')).toBeNull();
    expect(parseDbConnectionTimeoutMs('120000')).toBeNull();

    const baseEnv = {
      nodeEnv: 'production',
      authSecret: 'a-very-long-unique-production-secret-32chars',
      authMode: 'local',
      webOrigin: 'https://catalog.example.com',
      databaseUrl: 'postgresql://user:pass@db.example.com:5432/catalogos?sslmode=require',
      supabaseUrl: 'https://example.supabase.co',
      storageDriver: 'supabase',
      supabaseServiceKey: 'service-role-key',
      aiProvider: 'local',
      openaiApiKey: null,
      anthropicApiKey: null,
    };

    expect(() => assertEnvironment({ ...baseEnv, dbConnectionTimeoutMs: '3000' })).not.toThrow();
    expect(() => assertEnvironment({ ...baseEnv, dbConnectionTimeoutMs: '0' })).toThrow(EnvironmentValidationError);
    expect(() => assertEnvironment({ ...baseEnv, dbConnectionTimeoutMs: '-5' })).toThrow(EnvironmentValidationError);

    // Real pg.Pool acquisition timeout against an unresponsive TCP listener
    const blackhole = net.createServer((socket) => {
      socket.resume();
    });
    servers.push(blackhole);
    await new Promise<void>((resolve) => blackhole.listen(0, '127.0.0.1', () => resolve()));
    const address = blackhole.address() as net.AddressInfo;

    const pool = createPostgresPool(`postgresql://user:pass@127.0.0.1:${address.port}/db`, {
      connectionTimeoutMillis: 150,
    });
    expect(pool.options.connectionTimeoutMillis).toBe(150);

    try {
      await expect(pool.connect()).rejects.toThrow(/timeout/i);
    } finally {
      await pool.end();
    }
  });

  it('3. concurrent single-flight loader callers share one initialization attempt', async () => {
    let calls = 0;
    let release!: (val: string) => void;
    const loader = createSingleFlightLoader(
      () =>
        new Promise<string>((resolve) => {
          calls += 1;
          release = resolve;
        }),
    );

    const p1 = loader.get();
    const p2 = loader.get();
    expect(calls).toBe(1);
    release('db-instance');
    await expect(Promise.all([p1, p2])).resolves.toEqual(['db-instance', 'db-instance']);
  });

  it('4. failed initialization clears cached promise and permits subsequent retry', async () => {
    let attempt = 0;
    const loader = createSingleFlightLoader(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('transient startup failure');
      return 'recovered-db';
    });

    await expect(loader.get()).rejects.toThrow('transient startup failure');
    await expect(loader.get()).resolves.toBe('recovered-db');
    expect(attempt).toBe(2);
  });

  it('5. stale failed initialization cannot clear a newer successful promise', async () => {
    let rejectOld!: (err: Error) => void;
    let resolveNew!: (val: string) => void;
    let attempt = 0;

    const loader = createSingleFlightLoader(() => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise<string>((_resolve, reject) => {
          rejectOld = reject;
        });
      }
      return new Promise<string>((resolve) => {
        resolveNew = resolve;
      });
    });

    const oldPromise = loader.get();
    loader.reset();
    const newPromise = loader.get();

    rejectOld(new Error('stale failure'));
    await expect(oldPromise).rejects.toThrow('stale failure');

    resolveNew('new-db');
    await expect(newPromise).resolves.toBe('new-db');
    // Subsequent get() still returns the newer successful promise rather than re-initializing
    await expect(loader.get()).resolves.toBe('new-db');
    expect(attempt).toBe(2);
  });

  it('6 & 7. rejects transactionView operations after commit or rollback while preserving rollback semantics', async () => {
    const db = await getDb();

    let leakedAfterCommit!: Awaited<Parameters<Parameters<typeof db.transaction>[0]>[0]>;
    await db.transaction(async (tx) => {
      leakedAfterCommit = tx;
      await expect(tx.transaction(async () => undefined)).rejects.toThrow('Nested database transactions are not supported');
      const row = await tx.one<{ ok: number }>('select 1 as ok');
      expect(row?.ok).toBe(1);
    });

    await expect(leakedAfterCommit.query('select 1')).rejects.toThrow('Transaction handle is no longer active');
    await expect(leakedAfterCommit.one('select 1')).rejects.toThrow('Transaction handle is no longer active');
    await expect(leakedAfterCommit.exec('select 1')).rejects.toThrow('Transaction handle is no longer active');
    await expect(leakedAfterCommit.transaction(async () => undefined)).rejects.toThrow(
      'Transaction handle is no longer active',
    );

    let leakedAfterRollback!: typeof leakedAfterCommit;
    await expect(
      db.transaction(async (tx) => {
        leakedAfterRollback = tx;
        await tx.exec('create temp table if not exists tx_rollback_probe (id int)');
        throw new Error('force rollback');
      }),
    ).rejects.toThrow('force rollback');

    await expect(leakedAfterRollback.query('select 1')).rejects.toThrow('Transaction handle is no longer active');
  });
});
