import type { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import path from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { env, ensureDataDir } from '../env.js';

/**
 * Database abstraction.
 *
 * - Production / Supabase: set DATABASE_URL and the API uses node-postgres.
 * - Local / zero-setup: an embedded Postgres (PGlite) is created in .var/pglite.
 *
 * Both paths speak the same PostgreSQL dialect, so migrations and queries are shared.
 */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
  exec(sql: string): Promise<void>;
  /**
   * Runs the callback inside one database transaction. Every query made through the
   * supplied handle uses the same connection; the handle rejects nested transactions.
   */
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  dialect: 'pglite' | 'postgres';
  close(): Promise<void>;
}

let dbPromise: Promise<Db> | null = null;

export function getDb(): Promise<Db> {
  if (!dbPromise) dbPromise = createDb();
  return dbPromise;
}

/** Convenience wrapper around the active adapter's transaction primitive. */
export async function withTransaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
  const db = await getDb();
  return db.transaction(fn);
}

/**
 * A transaction-scoped database handle. It shares the caller's connection and does
 * not own that connection, so closing it is a no-op and nesting is rejected.
 */
function transactionView(
  dialect: 'pglite' | 'postgres',
  run: (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>,
  exec: (sql: string) => Promise<void>,
): Db {
  return {
    dialect,
    async query<T>(sql: string, params: unknown[] = []) {
      return (await run(sql, params)) as T[];
    },
    async one<T>(sql: string, params: unknown[] = []) {
      const rows = await run(sql, params);
      return (rows[0] as T) ?? null;
    },
    exec,
    transaction() {
      return Promise.reject(new Error('Nested database transactions are not supported'));
    },
    async close() {
      // The owning adapter closes the real connection.
    },
  };
}

async function createDb(): Promise<Db> {
  ensureDataDir();
  if (env.databaseUrl) {
    const pool = new pg.Pool({ connectionString: env.databaseUrl, max: 10 });
    return {
      dialect: 'postgres',
      async query<T>(sql: string, params: unknown[] = []) {
        const res = await pool.query(sql, params as never[]);
        return res.rows as T[];
      },
      async one<T>(sql: string, params: unknown[] = []) {
        const res = await pool.query(sql, params as never[]);
        return (res.rows[0] as T) ?? null;
      },
      async exec(sql: string) {
        await pool.query(sql);
      },
      async transaction<T>(fn: (tx: Db) => Promise<T>) {
        // A pooled query may run on any connection. A transaction must pin one.
        const client = await pool.connect();
        const tx = transactionView(
          'postgres',
          async (sql, params) => (await client.query(sql, params as never[])).rows as Record<string, unknown>[],
          async (sql) => {
            await client.query(sql);
          },
        );
        try {
          await client.query('BEGIN');
          const result = await fn(tx);
          await client.query('COMMIT');
          return result;
        } catch (error) {
          try {
            await client.query('ROLLBACK');
          } catch {
            // The original error is more useful than a rollback failure.
          }
          throw error;
        } finally {
          client.release();
        }
      },
      async close() {
        await pool.end();
      },
    };
  }

  const { PGlite: PgLite } = await import('@electric-sql/pglite');
  const pglite: PGlite = new PgLite({ dataDir: path.join(env.dataDir, 'pglite') });
  await pglite.waitReady;

  const run = async (sql: string, params: unknown[] = []) => {
    const res = await pglite.query(sql, params as never[]);
    return res.rows as Record<string, unknown>[];
  };

  return {
    dialect: 'pglite',
    async query<T>(sql: string, params: unknown[] = []) {
      return (await run(sql, params)) as T[];
    },
    async one<T>(sql: string, params: unknown[] = []) {
      const rows = await run(sql, params);
      return (rows[0] as T) ?? null;
    },
    async exec(sql: string) {
      await pglite.exec(sql);
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>) {
      // PGlite owns a single connection. Its built-in transaction primitive also
      // serialises concurrent transactions through a mutex, unlike ad-hoc BEGIN
      // statements issued around ordinary queries.
      return pglite.transaction(async (inner) => {
        const tx = transactionView(
          'pglite',
          async (sql, params) => (await inner.query(sql, params as never[])).rows as Record<string, unknown>[],
          async (sql) => {
            await inner.exec(sql);
          },
        );
        return fn(tx);
      });
    },
    async close() {
      await pglite.close();
    },
  };
}

const MIGRATIONS_DIR = path.resolve(process.cwd(), '..', '..', 'supabase', 'migrations');

/**
 * Serializes migration attempts across API instances. `pg_advisory_xact_lock` is
 * available in both node-postgres and PGlite (verified against the bundled PGlite
 * version) and is released automatically when the surrounding transaction ends.
 */
async function acquireMigrationLock(tx: Db): Promise<void> {
  await tx.query('select pg_advisory_xact_lock(hashtext($1))', ['catalogos:migrations']);
}

export async function migrate(db: Db, log: (msg: string) => void = () => {}): Promise<void> {
  await db.transaction(async (tx) => {
    await acquireMigrationLock(tx);
    await tx.exec(`
      create table if not exists _migrations (
        name text primary key,
        applied_at timestamptz not null default now()
      );
    `);
  });

  if (env.authMode !== 'supabase') {
    // Local stand-in for Supabase's auth.uid(); policies are identical.
    await db.exec(`
      create schema if not exists auth;
      create or replace function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
    `);
  }

  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    try {
      const applied = await db.transaction(async (tx) => {
        // The check and the DDL run under the same advisory lock, so two instances
        // starting together cannot both decide a migration is unapplied.
        await acquireMigrationLock(tx);
        const existing = await tx.one('select 1 as x from _migrations where name = $1', [file]);
        if (existing) return false;
        const sql = readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
        await tx.exec(sql);
        await tx.query('insert into _migrations (name) values ($1)', [file]);
        return true;
      });
      if (applied) log(`applied migration ${file}`);
    } catch (err) {
      throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
    }
  }
}
