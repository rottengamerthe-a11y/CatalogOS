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
  dialect: 'pglite' | 'postgres';
  close(): Promise<void>;
}

let dbPromise: Promise<Db> | null = null;

export function getDb(): Promise<Db> {
  if (!dbPromise) dbPromise = createDb();
  return dbPromise;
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
    async close() {
      await pglite.close();
    },
  };
}

const MIGRATIONS_DIR = path.resolve(process.cwd(), '..', '..', 'supabase', 'migrations');

export async function migrate(db: Db, log: (msg: string) => void = () => {}): Promise<void> {
  await db.exec(`
    create table if not exists _migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    );
  `);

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
    const applied = await db.one('select 1 as x from _migrations where name = $1', [file]);
    if (applied) continue;
    const sql = readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    await db.exec('begin');
    try {
      await db.exec(sql);
      await db.query('insert into _migrations (name) values ($1)', [file]);
      await db.exec('commit');
      log(`applied migration ${file}`);
    } catch (err) {
      await db.exec('rollback');
      throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
    }
  }
}
