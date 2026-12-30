import type { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import path from 'node:path';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
  checkReadiness?(timeoutMs?: number): Promise<void>;
  dialect: 'pglite' | 'postgres';
  close(): Promise<void>;
}

export function createSingleFlightLoader<T>(factory: () => Promise<T>): {
  get(): Promise<T>;
  reset(): void;
  clearIf(value: T): boolean;
} {
  let pending: Promise<T> | null = null;
  let resolvedValue: T | undefined;
  let hasResolved = false;

  return {
    get(): Promise<T> {
      if (!pending) {
        hasResolved = false;
        resolvedValue = undefined;
        const current = (async () => factory())()
          .then((val) => {
            if (pending === current) {
              resolvedValue = val;
              hasResolved = true;
            }
            return val;
          })
          .catch((err) => {
            if (pending === current) {
              pending = null;
              hasResolved = false;
              resolvedValue = undefined;
            }
            throw err;
          });
        pending = current;
      }
      return pending;
    },
    reset(): void {
      pending = null;
      hasResolved = false;
      resolvedValue = undefined;
    },
    clearIf(value: T): boolean {
      if (hasResolved && resolvedValue === value) {
        pending = null;
        hasResolved = false;
        resolvedValue = undefined;
        return true;
      }
      return false;
    },
  };
}

const dbLoader = createSingleFlightLoader(() => createDb());

export function getDb(): Promise<Db> {
  return dbLoader.get();
}

export function resetDbLoaderForTest(): void {
  dbLoader.reset();
}

const activePoolReadiness = new WeakMap<object, Promise<void>>();

/**
 * Bounded database readiness probe.
 * - For `postgres` (`pg.Pool`), bounds pool acquisition (`pool.connect()`), `BEGIN`,
 *   `SET LOCAL statement_timeout`, `SELECT 1`, and `COMMIT`/`ROLLBACK` within `timeoutMs`
 *   without lowering the pool's global 5,000 ms `connectionTimeoutMillis`.
 * - Coalesces against any still-pending underlying `pool.connect()` on the same `pool`
 *   so a late acquisition from a timed-out readiness check cannot overlap a second one.
 * - For PGlite or custom `Db` handles without `checkReadiness`, enforces
 *   `SET LOCAL statement_timeout` inside `db.transaction()`.
 */
export async function checkPostgresPoolReadiness(
  pool: Pick<pg.Pool, 'connect'>,
  timeoutMs = 2_000,
): Promise<void> {
  const bounded = Math.max(100, Math.min(10_000, Math.trunc(timeoutMs)));
  const deadline = Date.now() + bounded;

  let underlying = activePoolReadiness.get(pool);
  if (!underlying) {
    const runAttempt: Promise<void> = (async () => {
      const client = await pool.connect();

      if (Date.now() >= deadline) {
        client.release();
        throw new Error('Database readiness check timed out waiting for pool connection');
      }

      let destroyClient = false;
      try {
        const remainingBegin = Math.max(50, deadline - Date.now());
        await client.query({ text: 'BEGIN', query_timeout: remainingBegin } as never);
        const remainingSet = Math.max(50, deadline - Date.now());
        await client.query({
          text: `set local statement_timeout = ${remainingSet}`,
          query_timeout: remainingSet,
        } as never);
        const remainingSelect = Math.max(50, deadline - Date.now());
        await client.query({ text: 'select 1 as ok', query_timeout: remainingSelect } as never);
        const remainingCommit = Math.max(50, deadline - Date.now());
        await client.query({ text: 'COMMIT', query_timeout: remainingCommit } as never);
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg.includes('Query read timeout')) {
          destroyClient = true;
        } else {
          try {
            const rollbackTimeout = Math.max(50, Math.min(250, deadline - Date.now()));
            await client.query({ text: 'ROLLBACK', query_timeout: rollbackTimeout } as never);
          } catch {
            destroyClient = true;
          }
        }
        throw err;
      } finally {
        client.release(destroyClient);
      }
    })().finally(() => {
      if (activePoolReadiness.get(pool) === runAttempt) {
        activePoolReadiness.delete(pool);
      }
    });
    activePoolReadiness.set(pool, runAttempt);
    // Prevent unhandled rejection if runAttempt rejects after Promise.race has already timed out.
    runAttempt.catch(() => undefined);
    underlying = runAttempt;
  }

  let timer: NodeJS.Timeout | null = null;
  try {
    await Promise.race([
      underlying,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Database readiness check timed out waiting for pool connection'));
        }, bounded);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function checkDatabaseReadiness(timeoutMs = 2_000, dbHandle?: Db): Promise<void> {
  const bounded = Math.max(100, Math.min(10_000, Math.trunc(timeoutMs)));
  const db = dbHandle ?? (await getDb());
  if (db.checkReadiness) {
    await db.checkReadiness(bounded);
    return;
  }
  await db.transaction(async (tx) => {
    await tx.exec(`set local statement_timeout = ${bounded}`);
    await tx.one('select 1 as ok');
  });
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
): { tx: Db; release: () => void } {
  let active = true;
  const assertActive = () => {
    if (!active) {
      throw new Error('Transaction handle is no longer active');
    }
  };
  return {
    tx: {
      dialect,
      async query<T>(sql: string, params: unknown[] = []) {
        assertActive();
        return (await run(sql, params)) as T[];
      },
      async one<T>(sql: string, params: unknown[] = []) {
        assertActive();
        const rows = await run(sql, params);
        return (rows[0] as T) ?? null;
      },
      async exec(sql: string) {
        assertActive();
        return exec(sql);
      },
      transaction() {
        if (!active) {
          return Promise.reject(new Error('Transaction handle is no longer active'));
        }
        return Promise.reject(new Error('Nested database transactions are not supported'));
      },
      async close() {
        // The owning adapter closes the real connection.
      },
    },
    release() {
      active = false;
    },
  };
}

function redactPoolErrorMessage(input: string): string {
  return input
    .replace(/\b(sk-[a-zA-Z0-9_-]{8,}|Bearer\s+[a-zA-Z0-9._-]+)\b/gi, '[REDACTED]')
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[REDACTED_DSN]')
    .slice(0, 500);
}

export interface PostgresPoolOptions {
  max?: number;
  connectionTimeoutMillis?: number;
  idleTimeoutMillis?: number;
  statementTimeoutMs?: number;
  idleInTransactionSessionTimeoutMs?: number;
  onError?: (diagnostics: { errorClass: string; errorCode: string | null; message: string }) => void;
}

export function createPostgresPool(connectionString: string, options: PostgresPoolOptions = {}): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max: options.max ?? 10,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? env.dbConnectionTimeoutMsValue,
    idleTimeoutMillis: options.idleTimeoutMillis ?? env.dbPoolIdleTimeoutMs,
    statement_timeout: options.statementTimeoutMs ?? env.dbStatementTimeoutMs,
    idle_in_transaction_session_timeout:
      options.idleInTransactionSessionTimeoutMs ?? env.dbIdleInTransactionTimeoutMs,
  });

  pool.on('error', (err) => {
    const rec = err && typeof err === 'object' ? (err as unknown as Record<string, unknown>) : {};
    const errorClass = err instanceof Error && err.name ? err.name : 'Error';
    const errorCode = typeof rec.code === 'string' && rec.code.trim() ? rec.code.trim() : null;
    const rawMessage = err instanceof Error ? err.message : String(err ?? 'Unknown pool error');
    const diagnostics = {
      errorClass,
      errorCode,
      message: redactPoolErrorMessage(rawMessage),
    };
    if (options.onError) {
      options.onError(diagnostics);
    } else {
      console.error('[db.pool.error]', JSON.stringify(diagnostics));
    }
  });

  return pool;
}

export function attachIdempotentClose(db: Db, closeUnderlying: () => Promise<void>): Db {
  let closed = false;
  let closing: Promise<void> | null = null;
  db.close = async () => {
    if (closed) return;
    if (!closing) {
      dbLoader.clearIf(db);
      closing = closeUnderlying()
        .then(() => {
          closed = true;
        })
        .catch((err) => {
          closing = null;
          throw err;
        });
    }
    return closing;
  };
  return db;
}

async function createDb(): Promise<Db> {
  ensureDataDir();
  if (env.databaseUrl) {
    if (env.nodeEnv === 'test') {
      throw new Error(
        `Refusing to connect to remote database (${env.databaseUrl}) in test environment. Tests must use embedded PGlite.`,
      );
    }
    const pool = createPostgresPool(env.databaseUrl);
    return attachIdempotentClose(
      {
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
          const { tx, release } = transactionView(
            'postgres',
            async (sql, params) => (await client.query(sql, params as never[])).rows as Record<string, unknown>[],
            async (sql) => {
              await client.query(sql);
            },
          );
          let destroyClient = false;
          const onClientError = () => {
            destroyClient = true;
          };
          client.on('error', onClientError);
          try {
            await client.query('BEGIN');
            const result = await fn(tx);
            await client.query('COMMIT');
            return result;
          } catch (error) {
            try {
              await client.query('ROLLBACK');
            } catch {
              // If rollback fails, the client state is uncertain; destroy instead of returning to idle pool.
              destroyClient = true;
            }
            throw error;
          } finally {
            client.removeListener('error', onClientError);
            release();
            client.release(destroyClient);
          }
        },
        async close() {
          await pool.end();
        },
        async checkReadiness(timeoutMs = 2_000) {
          await checkPostgresPoolReadiness(pool, timeoutMs);
        },
      },
      () => pool.end(),
    );
  }

  const { PGlite: PgLite } = await import('@electric-sql/pglite');
  const pglite: PGlite = new PgLite({ dataDir: path.join(env.dataDir, 'pglite') });
  await pglite.waitReady;

  const run = async (sql: string, params: unknown[] = []) => {
    const res = await pglite.query(sql, params as never[]);
    return res.rows as Record<string, unknown>[];
  };

  return attachIdempotentClose(
    {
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
          const { tx, release } = transactionView(
            'pglite',
            async (sql, params) => (await inner.query(sql, params as never[])).rows as Record<string, unknown>[],
            async (sql) => {
              await inner.exec(sql);
            },
          );
          try {
            return await fn(tx);
          } finally {
            release();
          }
        });
      },
      async close() {
        await pglite.close();
      },
    },
    () => pglite.close(),
  );
}

function containsSqlFiles(dir: string): boolean {
  try {
    return readdirSync(dir).some((file) => file.endsWith('.sql'));
  } catch {
    return false;
  }
}

/**
 * Resolve the migration directory without assuming the process was started from the
 * repository root. `MIGRATIONS_DIR` wins when set (useful when only the API workspace
 * is deployed); otherwise the repository layout is discovered by walking up from both
 * the working directory and this module.
 */
export function resolveMigrationsDir(): string {
  const override = process.env.MIGRATIONS_DIR?.trim();
  if (override) return path.resolve(override);

  const starts = [process.cwd(), path.dirname(fileURLToPath(import.meta.url))];
  for (const start of starts) {
    let current = path.resolve(start);
    for (let depth = 0; depth < 8; depth += 1) {
      const candidate = path.join(current, 'supabase', 'migrations');
      if (containsSqlFiles(candidate)) return candidate;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  // Return the historical location so the resulting error names a concrete path.
  return path.resolve(process.cwd(), '..', '..', 'supabase', 'migrations');
}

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
    // Plain PostgreSQL needs the local auth.uid() stand-in used by the RLS policies.
    // On Supabase the function already exists and is owned by the platform: never
    // replace it. The advisory lock serialises concurrent instances so exactly one
    // creates the stand-in.
    await db.transaction(async (tx) => {
      await acquireMigrationLock(tx);
      const existing = await tx.one(
        `select 1 as x
           from pg_proc p
           join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'auth' and p.proname = 'uid'`,
      );
      if (existing) return;
      await tx.exec(`
        create schema if not exists auth;
        create function auth.uid() returns uuid language sql stable as $$
          select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
        $$;
      `);
    });
  }

  const migrationsDir = resolveMigrationsDir();
  if (!existsSync(migrationsDir)) {
    throw new Error(
      `Migrations directory not found: ${migrationsDir}. Set MIGRATIONS_DIR to the directory containing the .sql migrations.`,
    );
  }

  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    try {
      const applied = await db.transaction(async (tx) => {
        // The check and the DDL run under the same advisory lock, so two instances
        // starting together cannot both decide a migration is unapplied.
        await acquireMigrationLock(tx);
        await tx.exec('set local statement_timeout = 0');
        const existing = await tx.one('select 1 as x from _migrations where name = $1', [file]);
        if (existing) return false;
        const sql = readFileSync(path.join(migrationsDir, file), 'utf8');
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
