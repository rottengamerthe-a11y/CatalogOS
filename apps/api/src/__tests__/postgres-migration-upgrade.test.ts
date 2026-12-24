import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import {
  getDb,
  migrate,
  resetDbLoaderForTest,
  resolveMigrationsDir,
  type Db,
} from '../db/index.js';
import { env } from '../env.js';
import { signToken } from '../lib/auth.js';
import { recoverExpiredJobs } from '../services/jobRunner.js';
import { stopWorker } from '../services/worker.js';
import { resolvePostgresTestUrl } from '../test/postgres-test-url.js';

/**
 * Phase 3.42C — real PostgreSQL migration upgrade verification.
 *
 * Historical schemas are created by running the production migration runner against
 * byte-identical copies of the repository's prefix migrations in a temporary directory,
 * then upgraded through the real repository migrations. Every test database is a fresh
 * disposable database created on the supplied test cluster and dropped in afterAll even
 * when assertions fail.
 */
const PG_URL = resolvePostgresTestUrl();
const REPO_MIGRATIONS_DIR = path.resolve(process.cwd(), '..', '..', 'supabase', 'migrations');

const ALL_MIGRATIONS = [
  '0001_init.sql',
  '0002_session_versioning.sql',
  '0003_invitations.sql',
  '0004_invitation_lifecycle.sql',
  '0005_document_ingestion.sql',
  '0006_extraction_evidence.sql',
  '0007_product_management.sql',
  '0008_extraction_row_outcomes.sql',
  '0009_validation_issue_file_provenance.sql',
  '0010_persistence_integrity.sql',
  '0011_product_identity_separation.sql',
  '0012_manual_identity_status.sql',
  '0013_worker_job_leases.sql',
  '0014_retry_attempt_counters.sql',
] as const;

const THROUGH_0007 = ALL_MIGRATIONS.slice(0, 7);
const THROUGH_0008 = ALL_MIGRATIONS.slice(0, 8);
const THROUGH_0013 = ALL_MIGRATIONS.slice(0, 13);
const FROM_0008 = ALL_MIGRATIONS.slice(7);
const FROM_0014 = ALL_MIGRATIONS.slice(13);

const BASE_JOB_COLUMNS = [
  'id',
  'organization_id',
  'project_id',
  'file_id',
  'status',
  'stage',
  'progress',
  'error',
  'stats',
  'attempts',
  'started_at',
  'finished_at',
  'created_at',
] as const;

const PRE_0014_JOB_COLUMNS = [
  ...BASE_JOB_COLUMNS,
  'job_revision',
  'batch_cursor',
  'total_batches',
  'worker_id',
  'lease_expires_at',
  'heartbeat_at',
] as const;

const FINAL_JOB_COLUMNS = [
  ...PRE_0014_JOB_COLUMNS,
  'recovery_attempts',
  'manual_retry_attempts',
] as const;

interface TenantIds {
  orgId: string;
  userId: string;
  projectId: string;
  email: string;
}

interface JobFixture {
  key: string;
  jobId: string;
  fileId: string;
  fileName: string;
  format: 'csv' | 'pdf' | 'xlsx' | 'xls';
  mimeType: string;
  sizeBytes: number;
  checksum: string;
  storageKey: string;
  fileStatus: 'uploaded' | 'queued' | 'processing' | 'processed' | 'failed';
  fileError: string | null;
  fileMetadata: Record<string, unknown>;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  stage: string;
  progress: number;
  error: string | null;
  stats: Record<string, unknown>;
  attempts: number;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  workerId: string | null;
  heartbeatAt: string | null;
  leaseExpiresAt: string | null;
}

interface FixtureOptions {
  status: JobFixture['status'];
  attempts: number;
  format: JobFixture['format'];
  fileStatus: JobFixture['fileStatus'];
  stage?: string;
  progress?: number;
  error?: string | null;
  fileError?: string | null;
  stats?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  startedAt?: string | null;
  finishedAt?: string | null;
  createdAt?: string;
  workerId?: string | null;
  heartbeatAt?: string | null;
  leaseExpiresAt?: string | null;
}

interface ColumnInfo {
  column_name: string;
  data_type: string;
  is_nullable: string;
  column_default: string | null;
}

interface ConstraintInfo {
  conname: string;
  contype: string;
  convalidated: boolean;
  definition: string;
}

interface IndexInfo {
  indexname: string;
  indexdef: string;
}

function restoreMigrationsDir(previous: string | undefined): void {
  if (previous === undefined) delete process.env.MIGRATIONS_DIR;
  else process.env.MIGRATIONS_DIR = previous;
}

async function withMigrationsDir<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.MIGRATIONS_DIR;
  process.env.MIGRATIONS_DIR = dir;
  try {
    return await fn();
  } finally {
    restoreMigrationsDir(previous);
  }
}

async function waitFor<T>(
  label: string,
  probe: () => Promise<T | null | undefined | false>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function wrapClient(client: pg.Client): Db {
  let inTransaction = false;
  let closePromise: Promise<void> | null = null;
  const view: Db = {
    dialect: 'postgres',
    async query<T>(sql: string, params: unknown[] = []) {
      return (await client.query(sql, params as never[])).rows as T[];
    },
    async one<T>(sql: string, params: unknown[] = []) {
      const result = await client.query(sql, params as never[]);
      return (result.rows[0] as T) ?? null;
    },
    async exec(sql: string) {
      await client.query(sql);
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>) {
      if (inTransaction) throw new Error('Nested database transactions are not supported');
      inTransaction = true;
      await client.query('BEGIN');
      try {
        const result = await fn(view);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        inTransaction = false;
      }
    },
    async close() {
      if (!closePromise) closePromise = client.end().catch(() => undefined);
      await closePromise;
    },
  };
  return view;
}

function indexBy<T>(rows: T[], key: (row: T) => string): Record<string, T> {
  const out: Record<string, T> = {};
  for (const row of rows) out[key(row)] = row;
  return out;
}

function requireFixture(fixtures: Record<string, JobFixture>, key: string): JobFixture {
  const fixture = fixtures[key];
  if (!fixture) throw new Error(`Missing fixture ${key}`);
  return fixture;
}

function makeTenant(label: string): TenantIds {
  const orgId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  return {
    orgId,
    userId,
    projectId,
    email: `phase342c-${label.toLowerCase()}-${userId.slice(0, 8)}@test.local`,
  };
}

function makeFixture(key: string, opts: FixtureOptions): JobFixture {
  const jobId = randomUUID();
  const fileId = randomUUID();
  const mimeType =
    opts.format === 'pdf'
      ? 'application/pdf'
      : opts.format === 'csv'
        ? 'text/csv'
        : opts.format === 'xlsx'
          ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          : 'application/vnd.ms-excel';
  const defaultStarted =
    opts.status === 'processing' || opts.status === 'completed' || opts.status === 'failed'
      ? '2025-01-01T00:01:00.000Z'
      : null;
  const defaultFinished =
    opts.status === 'completed' || opts.status === 'failed' ? '2025-01-01T00:02:00.000Z' : null;
  return {
    key,
    jobId,
    fileId,
    fileName: `${key}.${opts.format}`,
    format: opts.format,
    mimeType,
    sizeBytes: 100 + Math.abs(opts.attempts),
    checksum: `sha256-${key}-${fileId}`,
    storageKey: `phase342c/${fileId}.${opts.format}`,
    fileStatus: opts.fileStatus,
    fileError: opts.fileError ?? null,
    fileMetadata: opts.metadata ?? { fixture: key },
    status: opts.status,
    stage: opts.stage ?? opts.status,
    progress:
      opts.progress ??
      (opts.status === 'completed' ? 100 : opts.status === 'processing' ? 50 : 0),
    error: opts.error ?? null,
    stats: opts.stats ?? { fixture: key },
    attempts: opts.attempts,
    startedAt: opts.startedAt === undefined ? defaultStarted : opts.startedAt,
    finishedAt: opts.finishedAt === undefined ? defaultFinished : opts.finishedAt,
    createdAt: opts.createdAt ?? '2025-01-01T00:00:00.000Z',
    workerId: opts.workerId ?? null,
    heartbeatAt: opts.heartbeatAt ?? null,
    leaseExpiresAt: opts.leaseExpiresAt ?? null,
  };
}

async function columnsFor(db: Db, table: string): Promise<ColumnInfo[]> {
  return db.query<ColumnInfo>(
    `select column_name, data_type, is_nullable, column_default
       from information_schema.columns
      where table_schema = 'public' and table_name = $1
      order by column_name`,
    [table],
  );
}

async function constraintsFor(db: Db, table: string): Promise<ConstraintInfo[]> {
  return db.query<ConstraintInfo>(
    `select conname, contype, convalidated, pg_get_constraintdef(oid) as definition
       from pg_constraint
      where conrelid = to_regclass($1)
      order by conname`,
    [`public.${table}`],
  );
}

async function indexesFor(db: Db, table: string): Promise<IndexInfo[]> {
  return db.query<IndexInfo>(
    `select indexname, indexdef
       from pg_indexes
      where schemaname = 'public' and tablename = $1
      order by indexname`,
    [table],
  );
}

async function migrationLedger(db: Db): Promise<Array<{ name: string; applied_at: Date }>> {
  return db.query<{ name: string; applied_at: Date }>(
    'select name, applied_at from _migrations order by name',
  );
}

async function ledgerNames(db: Db): Promise<string[]> {
  const rows = await db.query<{ name: string }>('select name from _migrations order by name');
  return rows.map((row) => row.name);
}

async function migrationSchemaSnapshot(db: Db): Promise<{
  columns: Array<Record<string, unknown>>;
  constraints: Array<Record<string, unknown>>;
  indexes: Array<Record<string, unknown>>;
  sequences: Array<Record<string, unknown>>;
}> {
  const columns = await db.query<Record<string, unknown>>(
    `select table_name, column_name, data_type, is_nullable, column_default
       from information_schema.columns
      where table_schema = 'public'
      order by table_name, ordinal_position`,
  );
  const constraints = await db.query<Record<string, unknown>>(
    `select c.relname as table_name, con.conname, con.contype, con.convalidated,
            pg_get_constraintdef(con.oid) as definition
       from pg_constraint con
       join pg_class c on c.oid = con.conrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
      order by c.relname, con.conname`,
  );
  const indexes = await db.query<Record<string, unknown>>(
    `select tablename, indexname, indexdef
       from pg_indexes
      where schemaname = 'public'
      order by tablename, indexname`,
  );
  const sequences = await db.query<Record<string, unknown>>(
    `select sequencename from pg_sequences where schemaname = 'public' order by sequencename`,
  );
  return { columns, constraints, indexes, sequences };
}

async function assertFinalIngestionSchema(db: Db): Promise<void> {
  const columns = indexBy(await columnsFor(db, 'ingestion_jobs'), (row) => row.column_name);
  expect(columns.recovery_attempts).toMatchObject({
    data_type: 'integer',
    is_nullable: 'NO',
    column_default: '0',
  });
  expect(columns.manual_retry_attempts).toMatchObject({
    data_type: 'integer',
    is_nullable: 'NO',
    column_default: '0',
  });
  expect(columns.job_revision).toMatchObject({ data_type: 'bigint', is_nullable: 'NO' });
  expect(columns.job_revision?.column_default).toContain('ingestion_job_revision_seq');
  expect(columns.batch_cursor).toMatchObject({
    data_type: 'integer',
    is_nullable: 'NO',
    column_default: '0',
  });
  expect(columns.total_batches).toMatchObject({
    data_type: 'integer',
    is_nullable: 'NO',
    column_default: '0',
  });
  expect(columns.worker_id).toMatchObject({ data_type: 'text', is_nullable: 'YES' });
  expect(columns.lease_expires_at).toMatchObject({
    data_type: 'timestamp with time zone',
    is_nullable: 'YES',
  });
  expect(columns.heartbeat_at).toMatchObject({
    data_type: 'timestamp with time zone',
    is_nullable: 'YES',
  });

  const constraints = indexBy(await constraintsFor(db, 'ingestion_jobs'), (row) => row.conname);
  expect(constraints.ingestion_jobs_pkey).toMatchObject({ contype: 'p' });
  expect(constraints.ingestion_jobs_status_check).toMatchObject({
    contype: 'c',
    convalidated: true,
  });
  expect(constraints.ingestion_jobs_status_check?.definition).toMatch(/queued/);
  expect(constraints.ingestion_jobs_status_check?.definition).toMatch(/processing/);
  expect(constraints.ingestion_jobs_status_check?.definition).toMatch(/completed/);
  expect(constraints.ingestion_jobs_status_check?.definition).toMatch(/failed/);
  expect(constraints.ingestion_jobs_recovery_attempts_nonneg).toMatchObject({
    contype: 'c',
    convalidated: true,
  });
  expect(constraints.ingestion_jobs_recovery_attempts_nonneg?.definition).toMatch(
    /recovery_attempts >= 0/,
  );
  expect(constraints.ingestion_jobs_manual_retry_attempts_nonneg).toMatchObject({
    contype: 'c',
    convalidated: true,
  });
  expect(constraints.ingestion_jobs_manual_retry_attempts_nonneg?.definition).toMatch(
    /manual_retry_attempts >= 0/,
  );

  const indexes = indexBy(await indexesFor(db, 'ingestion_jobs'), (row) => row.indexname);
  expect(indexes.ingestion_jobs_one_active_file_idx?.indexdef).toMatch(/UNIQUE INDEX/i);
  expect(indexes.ingestion_jobs_one_active_file_idx?.indexdef).toMatch(/'queued'/);
  expect(indexes.ingestion_jobs_one_active_file_idx?.indexdef).toMatch(/'processing'/);
  expect(indexes.ingestion_jobs_one_active_file_idx?.indexdef).toMatch(/WHERE/i);
  expect(indexes.ingestion_jobs_lease_idx?.indexdef).toMatch(/lease_expires_at/);
  expect(indexes.ingestion_jobs_lease_idx?.indexdef).toMatch(/'processing'/);
  expect(indexes.ingestion_jobs_lease_idx?.indexdef).toMatch(/WHERE/i);

  // Representative final-schema objects from migrations 0007 through 0013.
  const revisionSequence = await db.one<{ seq: string | null }>(
    "select to_regclass('public.ingestion_job_revision_seq')::text as seq",
  );
  expect(revisionSequence?.seq).not.toBeNull();
  const rowTables = await db.query<{ table_name: string }>(
    `select table_name
       from information_schema.tables
      where table_schema = 'public'
        and table_type = 'BASE TABLE'
        and table_name in ('extraction_row_outcomes', 'extraction_row_outcome_products',
                           'product_categories', 'category_attributes', 'attribute_templates',
                           'product_merge_events')
      order by table_name`,
  );
  expect(rowTables.map((row) => row.table_name)).toEqual([
    'attribute_templates',
    'category_attributes',
    'extraction_row_outcome_products',
    'extraction_row_outcomes',
    'product_categories',
    'product_merge_events',
  ]);

  const uploadedConstraints = indexBy(
    await constraintsFor(db, 'uploaded_files'),
    (row) => row.conname,
  );
  expect(uploadedConstraints.uploaded_files_format_check).toMatchObject({ contype: 'c' });
  expect(uploadedConstraints.uploaded_files_org_id_uniq).toMatchObject({ contype: 'u' });
  const uploadedIndexes = indexBy(await indexesFor(db, 'uploaded_files'), (row) => row.indexname);
  expect(uploadedIndexes.uploaded_files_org_checksum_idx).toBeTruthy();

  const productColumns = indexBy(await columnsFor(db, 'products'), (row) => row.column_name);
  expect(productColumns.product_family).toBeTruthy();
  expect(productColumns.name_resolution_status).toMatchObject({ is_nullable: 'NO' });
  expect(productColumns.name_resolution_status?.column_default).toContain('source_name');
  expect(productColumns.provisional_key).toBeTruthy();
  expect(productColumns.category_id).toBeTruthy();
  const productConstraints = indexBy(
    await constraintsFor(db, 'products'),
    (row) => row.conname,
  );
  expect(productConstraints.products_name_resolution_status_check?.definition).toMatch(/manual/);
  expect(productConstraints.products_org_id_uniq).toBeTruthy();

  const validationColumns = indexBy(
    await columnsFor(db, 'validation_issues'),
    (row) => row.column_name,
  );
  expect(validationColumns.file_id).toBeTruthy();
  const validationConstraints = indexBy(
    await constraintsFor(db, 'validation_issues'),
    (row) => row.conname,
  );
  expect(validationConstraints.validation_issues_org_product_fk).toBeTruthy();
  expect(validationConstraints.validation_issues_org_file_fk).toBeTruthy();
  const validationIndexes = indexBy(
    await indexesFor(db, 'validation_issues'),
    (row) => row.indexname,
  );
  expect(validationIndexes.validation_issues_file_idx).toBeTruthy();
  expect(validationIndexes.validation_issues_open_dedup_idx).toBeTruthy();

  const attributeColumns = indexBy(
    await columnsFor(db, 'product_attributes'),
    (row) => row.column_name,
  );
  expect(attributeColumns.conditions).toBeTruthy();
  expect(attributeColumns.condition_signature).toBeTruthy();
  expect(attributeColumns.value_source).toBeTruthy();
  expect(attributeColumns.manual_value).toBeTruthy();
  const attributeConstraints = indexBy(
    await constraintsFor(db, 'product_attributes'),
    (row) => row.conname,
  );
  expect(attributeConstraints.product_attributes_product_id_key_key).toBeUndefined();
  expect(attributeConstraints.product_attributes_value_source_check).toBeTruthy();
  const attributeIndexes = indexBy(
    await indexesFor(db, 'product_attributes'),
    (row) => row.indexname,
  );
  expect(attributeIndexes.product_attributes_product_key_cond_idx).toBeTruthy();

  const sourceColumns = indexBy(
    await columnsFor(db, 'product_sources'),
    (row) => row.column_name,
  );
  expect(sourceColumns.condition_signature).toBeTruthy();
  expect(sourceColumns.claim_signature).toBeTruthy();
  expect(sourceColumns.evidence_status).toBeTruthy();
  const sourceConstraints = indexBy(
    await constraintsFor(db, 'product_sources'),
    (row) => row.conname,
  );
  expect(sourceConstraints.product_sources_evidence_status_check).toBeTruthy();
  const sourceIndexes = indexBy(
    await indexesFor(db, 'product_sources'),
    (row) => row.indexname,
  );
  expect(sourceIndexes.product_sources_claim_sig_idx).toBeTruthy();
}

let admin: pg.Client | null = null;
let tempRoot = '';
const createdDatabases = new Set<string>();
let originalNodeEnv = '';
let originalDatabaseUrl: string | null = null;
let originalMigrationsDir: string | undefined;

function urlForDatabase(baseUrl: string, databaseName: string): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

async function createTempDatabase(
  prefix: string,
): Promise<{ name: string; url: string }> {
  if (!admin) throw new Error('Admin connection is not open');
  const name = `catalogos_342c_${prefix}_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`Unsafe test database name: ${name}`);
  await admin.query(`create database "${name}"`);
  createdDatabases.add(name);
  return { name, url: urlForDatabase(PG_URL!, name) };
}

async function dropDatabase(name: string): Promise<void> {
  if (!admin) return;
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`Unsafe test database name: ${name}`);
  await admin
    .query(
      'select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()',
      [name],
    )
    .catch(() => undefined);
  await admin.query(`drop database if exists "${name}" with (force)`);
  createdDatabases.delete(name);
}

function stageMigrations(subdir: string, names: readonly string[]): string {
  if (!tempRoot) throw new Error('Temporary root is not initialized');
  const dir = path.join(tempRoot, subdir);
  mkdirSync(dir, { recursive: true });
  for (const name of names) {
    const source = readFileSync(path.join(REPO_MIGRATIONS_DIR, name));
    const destination = path.join(dir, name);
    writeFileSync(destination, source);
    if (!readFileSync(destination).equals(source)) {
      throw new Error(`Staged migration copy mismatch for ${name}`);
    }
  }
  return dir;
}

async function withProductionApp<T>(
  dbUrl: string,
  fn: (app: FastifyInstance, prodDb: Db) => Promise<T>,
): Promise<T> {
  const previousNodeEnv = env.nodeEnv;
  const previousDatabaseUrl = env.databaseUrl;
  const previousMigrationsDir = process.env.MIGRATIONS_DIR;
  let prodDb: Db | null = null;
  let app: FastifyInstance | null = null;
  resetDbLoaderForTest();
  env.nodeEnv = 'production';
  env.databaseUrl = dbUrl;
  process.env.MIGRATIONS_DIR = REPO_MIGRATIONS_DIR;
  try {
    const loadedDb = await getDb();
    prodDb = loadedDb;
    expect(loadedDb.dialect).toBe('postgres');
    // Restore test-mode runtime flags before building the app, as in Phase 3.42B.
    env.nodeEnv = previousNodeEnv;
    app = await buildApp();
    await stopWorker();
    return await fn(app, loadedDb);
  } finally {
    await stopWorker().catch(() => undefined);
    if (app) await app.close().catch(() => undefined);
    if (prodDb) await prodDb.close().catch(() => undefined);
    resetDbLoaderForTest();
    env.nodeEnv = previousNodeEnv;
    env.databaseUrl = previousDatabaseUrl;
    restoreMigrationsDir(previousMigrationsDir);
  }
}

async function seedTenant(db: Db, tenant: TenantIds): Promise<void> {
  const slug = `phase342c-${tenant.orgId.slice(0, 8)}`;
  await db.query(
    'insert into organizations (id, name, slug) values ($1, $2, $3)',
    [tenant.orgId, 'Phase 3.42C Organization', slug],
  );
  await db.query(
    'insert into users (id, email, full_name) values ($1, $2, $3)',
    [tenant.userId, tenant.email, 'Phase 3.42C Tester'],
  );
  await db.query(
    "insert into organization_members (organization_id, user_id, role) values ($1, $2, 'owner')",
    [tenant.orgId, tenant.userId],
  );
  await db.query(
    'insert into catalogue_projects (id, organization_id, name, created_by) values ($1, $2, $3, $4)',
    [tenant.projectId, tenant.orgId, 'Phase 3.42C Project', tenant.userId],
  );
}

async function seedUploadedFile(db: Db, tenant: TenantIds, fixture: JobFixture): Promise<void> {
  await db.query(
    `insert into uploaded_files (
       id, organization_id, project_id, file_name, format, mime_type, size_bytes,
       checksum, storage_key, status, error_message, uploaded_by, metadata, created_at
     )
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14)`,
    [
      fixture.fileId,
      tenant.orgId,
      tenant.projectId,
      fixture.fileName,
      fixture.format,
      fixture.mimeType,
      fixture.sizeBytes,
      fixture.checksum,
      fixture.storageKey,
      fixture.fileStatus,
      fixture.fileError,
      tenant.userId,
      JSON.stringify(fixture.fileMetadata),
      fixture.createdAt,
    ],
  );
}

async function seedJobRow(
  db: Db,
  tenant: TenantIds,
  fixture: JobFixture,
  schema: '0007' | '0013',
): Promise<void> {
  const baseColumns = `id, organization_id, project_id, file_id, status, stage, progress,
    error, stats, attempts, started_at, finished_at, created_at`;
  const baseValues = `$1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13`;
  const baseParams = [
    fixture.jobId,
    tenant.orgId,
    tenant.projectId,
    fixture.fileId,
    fixture.status,
    fixture.stage,
    fixture.progress,
    fixture.error,
    JSON.stringify(fixture.stats),
    fixture.attempts,
    fixture.startedAt,
    fixture.finishedAt,
    fixture.createdAt,
  ];
  if (schema === '0007') {
    await db.query(
      `insert into ingestion_jobs (${baseColumns}) values (${baseValues})`,
      baseParams,
    );
    return;
  }
  await db.query(
    `insert into ingestion_jobs (${baseColumns}, worker_id, heartbeat_at, lease_expires_at)
     values (${baseValues}, $14, $15, $16)`,
    [...baseParams, fixture.workerId, fixture.heartbeatAt, fixture.leaseExpiresAt],
  );
}

async function seedFixture(
  db: Db,
  tenant: TenantIds,
  fixture: JobFixture,
  schema: '0007' | '0013',
): Promise<void> {
  await seedUploadedFile(db, tenant, fixture);
  await seedJobRow(db, tenant, fixture, schema);
}

async function selectJobs(
  db: Db,
  columns: readonly string[],
): Promise<Array<Record<string, unknown>>> {
  return db.query<Record<string, unknown>>(
    `select ${columns.join(', ')} from ingestion_jobs order by id`,
  );
}

async function selectFiles(db: Db): Promise<Array<Record<string, unknown>>> {
  return db.query<Record<string, unknown>>('select * from uploaded_files order by id');
}

async function snapshotTenant(
  db: Db,
  tenant: TenantIds,
): Promise<Record<string, unknown>> {
  return {
    organization: await db.one('select * from organizations where id = $1', [tenant.orgId]),
    user: await db.one('select * from users where id = $1', [tenant.userId]),
    membership: await db.one(
      'select * from organization_members where organization_id = $1 and user_id = $2',
      [tenant.orgId, tenant.userId],
    ),
    project: await db.one('select * from catalogue_projects where id = $1', [tenant.projectId]),
  };
}

async function expectPgError(
  run: () => Promise<unknown>,
): Promise<{ code?: string; constraint?: string; message?: string }> {
  try {
    await run();
  } catch (error) {
    return error as { code?: string; constraint?: string; message?: string };
  }
  throw new Error('Expected a PostgreSQL error but the statement succeeded');
}

describe.skipIf(!PG_URL)('Phase 3.42C — Real PostgreSQL Migration Upgrade Verification', () => {
  beforeAll(async () => {
    originalNodeEnv = env.nodeEnv;
    originalDatabaseUrl = env.databaseUrl;
    originalMigrationsDir = process.env.MIGRATIONS_DIR;
    admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    const identityRes = await admin.query<{ version: string; version_num: string }>(
      `select current_setting('server_version') as version,
              current_setting('server_version_num') as version_num`,
    );
    const identity = identityRes.rows[0];
    expect(identity?.version ?? '').toMatch(/^17\./);
    const versionNum = Number(identity?.version_num ?? 0);
    expect(versionNum).toBeGreaterThanOrEqual(170000);
    expect(versionNum).toBeLessThan(180000);
    tempRoot = mkdtempSync(path.join(os.tmpdir(), 'catalogos-342c-'));
    console.info(
      `[Phase 3.42C] PostgreSQL ${identity?.version} (${identity?.version_num}); repo migrations: ${resolveMigrationsDir() === REPO_MIGRATIONS_DIR}`,
    );
  });

  afterAll(async () => {
    await stopWorker().catch(() => undefined);
    resetDbLoaderForTest();
    env.nodeEnv = originalNodeEnv;
    env.databaseUrl = originalDatabaseUrl;
    restoreMigrationsDir(originalMigrationsDir);

    const cleanupErrors: string[] = [];
    if (admin) {
      for (const name of [...createdDatabases]) {
        try {
          await dropDatabase(name);
        } catch (error) {
          cleanupErrors.push(`${name}: ${(error as Error).message}`);
        }
      }
      await admin.end().catch(() => undefined);
      admin = null;
    }
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = '';
    }
    if (cleanupErrors.length > 0) {
      throw new Error(`Phase 3.42C cleanup failed: ${cleanupErrors.join('; ')}`);
    }
  });

  describe('0007 → 0014 upgrade path', () => {
    let dbName = '';
    let dbUrl = '';
    let mainClient: pg.Client | null = null;
    let db: Db | null = null;
    let tenant: TenantIds;
    let fixtures: Record<string, JobFixture>;
    let prefixLog: string[] = [];
    let upgradeLog: string[] = [];
    let preColumnNames: string[] = [];
    let preJobs: Array<Record<string, unknown>> = [];
    let preFiles: Array<Record<string, unknown>> = [];
    let preTenant: Record<string, unknown> = {};

    beforeAll(async () => {
      const created = await createTempDatabase('u0007');
      dbName = created.name;
      dbUrl = created.url;
      mainClient = new pg.Client({ connectionString: dbUrl });
      await mainClient.connect();
      db = wrapClient(mainClient);

      const staged = stageMigrations('prefix-0007', THROUGH_0007);
      await withMigrationsDir(staged, async () => {
        await migrate(db!, (msg) => prefixLog.push(msg));
      });
      expect(prefixLog).toEqual(THROUGH_0007.map((name) => `applied migration ${name}`));
      expect(await ledgerNames(db)).toEqual([...THROUGH_0007]);

      const preColumns = indexBy(
        await columnsFor(db, 'ingestion_jobs'),
        (row) => row.column_name,
      );
      preColumnNames = Object.keys(preColumns).sort();
      expect(preColumns.recovery_attempts).toBeUndefined();
      expect(preColumns.manual_retry_attempts).toBeUndefined();
      expect(preColumns.job_revision).toBeUndefined();
      expect(preColumns.worker_id).toBeUndefined();

      tenant = makeTenant('u0007');
      await seedTenant(db, tenant);
      const fixtureList = [
        makeFixture('processing-2', {
          status: 'processing',
          attempts: 2,
          format: 'csv',
          fileStatus: 'processing',
          stage: 'extracting',
          progress: 50,
          metadata: { fixture: 'processing-2', keep: true },
          createdAt: '2025-01-01T00:00:01.000Z',
        }),
        makeFixture('processing-0', {
          status: 'processing',
          attempts: 0,
          format: 'pdf',
          fileStatus: 'processing',
          stage: 'starting',
          progress: 10,
          metadata: { fixture: 'processing-0', keep: true },
          createdAt: '2025-01-01T00:00:02.000Z',
        }),
        makeFixture('queued-3', {
          status: 'queued',
          attempts: 3,
          format: 'xlsx',
          fileStatus: 'queued',
          stage: 'queued',
          progress: 0,
          metadata: { fixture: 'queued-3', keep: true },
          createdAt: '2025-01-01T00:00:03.000Z',
        }),
        makeFixture('completed-2', {
          status: 'completed',
          attempts: 2,
          format: 'csv',
          fileStatus: 'processed',
          stage: 'completed',
          progress: 100,
          metadata: { fixture: 'completed-2', keep: true },
          createdAt: '2025-01-01T00:00:04.000Z',
        }),
        makeFixture('failed-4', {
          status: 'failed',
          attempts: 4,
          format: 'xls',
          fileStatus: 'failed',
          stage: 'failed',
          progress: 40,
          error: 'legacy job failure',
          fileError: 'legacy file failure',
          metadata: { fixture: 'failed-4', keep: true },
          createdAt: '2025-01-01T00:00:05.000Z',
        }),
      ];
      fixtures = indexBy(fixtureList, (fixture) => fixture.key);
      for (const fixture of fixtureList) {
        await seedFixture(db, tenant, fixture, '0007');
      }
      preJobs = await selectJobs(db, BASE_JOB_COLUMNS);
      preFiles = await selectFiles(db);
      preTenant = await snapshotTenant(db, tenant);
      expect(preJobs).toHaveLength(5);
      expect(preFiles).toHaveLength(5);

      await withMigrationsDir(REPO_MIGRATIONS_DIR, async () => {
        await migrate(db!, (msg) => upgradeLog.push(msg));
      });
    });

    afterAll(async () => {
      if (mainClient) await mainClient.end().catch(() => undefined);
      mainClient = null;
      db = null;
      if (dbName) await dropDatabase(dbName);
    });

    it('applies 0008 through 0014 in order and preserves historical jobs, files, and tenant rows', async () => {
      expect(prefixLog).toEqual(THROUGH_0007.map((name) => `applied migration ${name}`));
      expect(upgradeLog).toEqual(FROM_0008.map((name) => `applied migration ${name}`));
      expect(await ledgerNames(db!)).toEqual([...ALL_MIGRATIONS]);
      expect(preColumnNames).not.toContain('recovery_attempts');
      expect(preColumnNames).not.toContain('manual_retry_attempts');
      expect(preColumnNames).not.toContain('job_revision');
      expect(preColumnNames).not.toContain('worker_id');

      expect(await selectJobs(db!, BASE_JOB_COLUMNS)).toEqual(preJobs);
      expect(await selectFiles(db!)).toEqual(preFiles);
      expect(await snapshotTenant(db!, tenant)).toEqual(preTenant);
    });

    it('creates the final schema and backfills counters for historical 0007 jobs', async () => {
      await assertFinalIngestionSchema(db!);
      const expected: Record<
        string,
        { status: string; attempts: number; recovery_attempts: number; manual_retry_attempts: number }
      > = {
        'processing-2': {
          status: 'processing',
          attempts: 2,
          recovery_attempts: 2,
          manual_retry_attempts: 0,
        },
        'processing-0': {
          status: 'processing',
          attempts: 0,
          recovery_attempts: 0,
          manual_retry_attempts: 0,
        },
        'queued-3': {
          status: 'queued',
          attempts: 3,
          recovery_attempts: 0,
          manual_retry_attempts: 0,
        },
        'completed-2': {
          status: 'completed',
          attempts: 2,
          recovery_attempts: 0,
          manual_retry_attempts: 0,
        },
        'failed-4': {
          status: 'failed',
          attempts: 4,
          recovery_attempts: 0,
          manual_retry_attempts: 0,
        },
      };
      for (const [key, expectedRow] of Object.entries(expected)) {
        const fixture = requireFixture(fixtures, key);
        const row = await db!.one(
          `select status, attempts, recovery_attempts, manual_retry_attempts
             from ingestion_jobs where id = $1`,
          [fixture.jobId],
        );
        expect(row, `fixture ${key}`).toEqual(expectedRow);
      }
    });

    it('second production migrate() is a no-op with unchanged ledger, data, and schema objects', async () => {
      const ledgerBefore = await migrationLedger(db!);
      const schemaBefore = await migrationSchemaSnapshot(db!);
      const jobsBefore = await selectJobs(db!, FINAL_JOB_COLUMNS);
      const filesBefore = await selectFiles(db!);
      const log: string[] = [];
      await withMigrationsDir(REPO_MIGRATIONS_DIR, async () => {
        await migrate(db!, (msg) => log.push(msg));
      });
      expect(log).toEqual([]);
      expect(await migrationLedger(db!)).toEqual(ledgerBefore);
      expect(await migrationSchemaSnapshot(db!)).toEqual(schemaBefore);
      expect(await selectJobs(db!, FINAL_JOB_COLUMNS)).toEqual(jobsBefore);
      expect(await selectFiles(db!)).toEqual(filesBefore);

      const checkCounts = await db!.query<{ conname: string; n: number }>(
        `select conname, count(*)::int as n
           from pg_constraint
          where conrelid = to_regclass('public.ingestion_jobs')
            and conname in (
              'ingestion_jobs_recovery_attempts_nonneg',
              'ingestion_jobs_manual_retry_attempts_nonneg'
            )
          group by conname
          order by conname`,
      );
      expect(checkCounts).toEqual([
        { conname: 'ingestion_jobs_manual_retry_attempts_nonneg', n: 1 },
        { conname: 'ingestion_jobs_recovery_attempts_nonneg', n: 1 },
      ]);
      const indexCounts = await db!.query<{ indexname: string; n: number }>(
        `select indexname, count(*)::int as n
           from pg_indexes
          where schemaname = 'public'
            and tablename = 'ingestion_jobs'
            and indexname in ('ingestion_jobs_one_active_file_idx', 'ingestion_jobs_lease_idx')
          group by indexname
          order by indexname`,
      );
      expect(indexCounts).toEqual([
        { indexname: 'ingestion_jobs_lease_idx', n: 1 },
        { indexname: 'ingestion_jobs_one_active_file_idx', n: 1 },
      ]);
    });

    it('production application reads jobs/files, maps counters, retries a job, and recovers processing jobs', async () => {
      await withProductionApp(dbUrl, async (app, prodDb) => {
        expect(
          await prodDb.one<{ database: string }>('select current_database() as database'),
        ).toEqual({ database: dbName });
        const token = await signToken({
          userId: tenant.userId,
          organizationId: tenant.orgId,
          role: 'owner',
          email: tenant.email,
          isInternal: false,
          sessionVersion: 0,
        });
        const headers = { authorization: `Bearer ${token}` };
        const expectedRecovery: Record<string, number> = {
          'processing-2': 2,
          'processing-0': 0,
          'queued-3': 0,
          'completed-2': 0,
          'failed-4': 0,
        };

        const listRes = await app.inject({
          method: 'GET',
          url: `/api/projects/${tenant.projectId}/jobs`,
          headers,
        });
        expect(listRes.statusCode, listRes.body).toBe(200);
        const list = listRes.json() as Array<Record<string, unknown>>;
        expect(list).toHaveLength(5);
        const listById = indexBy(list, (row) => row.id as string);
        for (const fixture of Object.values(fixtures)) {
          const expectedRecoveryAttempts = expectedRecovery[fixture.key];
          expect(listById[fixture.jobId], `project list ${fixture.key}`).toMatchObject({
            id: fixture.jobId,
            projectId: tenant.projectId,
            fileId: fixture.fileId,
            status: fixture.status,
            attempts: fixture.attempts,
            recoveryAttempts: expectedRecoveryAttempts,
            manualRetryAttempts: 0,
            fileName: fixture.fileName,
          });
          const jobRes = await app.inject({
            method: 'GET',
            url: `/api/jobs/${fixture.jobId}`,
            headers,
          });
          expect(jobRes.statusCode, jobRes.body).toBe(200);
          expect(jobRes.json()).toMatchObject({
            id: fixture.jobId,
            status: fixture.status,
            attempts: fixture.attempts,
            recoveryAttempts: expectedRecoveryAttempts,
            manualRetryAttempts: 0,
          });
        }

        for (const fixture of Object.values(fixtures)) {
          const fileRes = await app.inject({
            method: 'GET',
            url: `/api/files/${fixture.fileId}`,
            headers,
          });
          expect(fileRes.statusCode, fileRes.body).toBe(200);
          expect(fileRes.json()).toMatchObject({
            id: fixture.fileId,
            organizationId: tenant.orgId,
            projectId: tenant.projectId,
            fileName: fixture.fileName,
            format: fixture.format,
            status: fixture.fileStatus,
            errorMessage: fixture.fileError,
            uploadedBy: tenant.userId,
            metadata: fixture.fileMetadata,
          });
        }

        const failed = requireFixture(fixtures, 'failed-4');
        const retryRes = await app.inject({
          method: 'POST',
          url: `/api/jobs/${failed.jobId}/retry`,
          headers,
        });
        expect(retryRes.statusCode, retryRes.body).toBe(202);
        expect(retryRes.json()).toMatchObject({
          id: failed.jobId,
          status: 'queued',
          attempts: failed.attempts + 1,
          recoveryAttempts: 0,
          manualRetryAttempts: 1,
          error: null,
        });
        expect(
          await db!.one('select * from ingestion_jobs where id = $1', [failed.jobId]),
        ).toMatchObject({
          status: 'queued',
          attempts: 5,
          recovery_attempts: 0,
          manual_retry_attempts: 1,
          worker_id: null,
          lease_expires_at: null,
          heartbeat_at: null,
          error: null,
        });
        expect(
          await db!.one('select * from uploaded_files where id = $1', [failed.fileId]),
        ).toMatchObject({ status: 'queued', error_message: null });

        const proc2 = requireFixture(fixtures, 'processing-2');
        const proc0 = requireFixture(fixtures, 'processing-0');
        const recovered = await recoverExpiredJobs();
        expect([...recovered].sort()).toEqual([proc2.jobId, proc0.jobId].sort());

        expect(
          await db!.one('select * from ingestion_jobs where id = $1', [proc2.jobId]),
        ).toMatchObject({
          status: 'queued',
          stage: 'recovered after lease expiry',
          progress: 0,
          error: null,
          attempts: 3,
          recovery_attempts: 3,
          manual_retry_attempts: 0,
          worker_id: null,
          lease_expires_at: null,
          heartbeat_at: null,
          finished_at: null,
        });
        expect(
          await db!.one('select * from ingestion_jobs where id = $1', [proc0.jobId]),
        ).toMatchObject({
          status: 'queued',
          stage: 'recovered after lease expiry',
          progress: 0,
          error: null,
          attempts: 1,
          recovery_attempts: 1,
          manual_retry_attempts: 0,
          worker_id: null,
          lease_expires_at: null,
          heartbeat_at: null,
          finished_at: null,
        });
        for (const fixture of [proc2, proc0]) {
          expect(
            await db!.one('select * from uploaded_files where id = $1', [fixture.fileId]),
          ).toMatchObject({ status: 'queued', error_message: null });
        }

        const queued3 = requireFixture(fixtures, 'queued-3');
        expect(
          await db!.one(
            `select status, attempts, recovery_attempts, manual_retry_attempts
               from ingestion_jobs where id = $1`,
            [queued3.jobId],
          ),
        ).toEqual({
          status: 'queued',
          attempts: 3,
          recovery_attempts: 0,
          manual_retry_attempts: 0,
        });
        const completed2 = requireFixture(fixtures, 'completed-2');
        expect(
          await db!.one(
            `select status, attempts, recovery_attempts, manual_retry_attempts
               from ingestion_jobs where id = $1`,
            [completed2.jobId],
          ),
        ).toEqual({
          status: 'completed',
          attempts: 2,
          recovery_attempts: 0,
          manual_retry_attempts: 0,
        });
      });
    });
  });

  describe('0013 → 0014 upgrade path (explicit backfill contract)', () => {
    let dbName = '';
    let dbUrl = '';
    let mainClient: pg.Client | null = null;
    let db: Db | null = null;
    let tenant: TenantIds;
    let fixtures: Record<string, JobFixture>;
    let prefixLog: string[] = [];
    let upgradeLog: string[] = [];
    let preColumnNames: string[] = [];
    let preJobs: Array<Record<string, unknown>> = [];
    let preFiles: Array<Record<string, unknown>> = [];
    let preTenant: Record<string, unknown> = {};
    let observedLock: {
      mode: string;
      granted: boolean;
      wait_event_type: string | null;
      wait_event: string | null;
    } | null = null;

    beforeAll(async () => {
      const created = await createTempDatabase('u0013');
      dbName = created.name;
      dbUrl = created.url;
      mainClient = new pg.Client({ connectionString: dbUrl });
      await mainClient.connect();
      db = wrapClient(mainClient);

      const staged = stageMigrations('prefix-0013', THROUGH_0013);
      await withMigrationsDir(staged, async () => {
        await migrate(db!, (msg) => prefixLog.push(msg));
      });
      expect(prefixLog).toEqual(THROUGH_0013.map((name) => `applied migration ${name}`));
      expect(await ledgerNames(db)).toEqual([...THROUGH_0013]);

      const preColumns = indexBy(
        await columnsFor(db, 'ingestion_jobs'),
        (row) => row.column_name,
      );
      preColumnNames = Object.keys(preColumns).sort();
      expect(preColumns.recovery_attempts).toBeUndefined();
      expect(preColumns.manual_retry_attempts).toBeUndefined();
      expect(preColumns.worker_id).toBeTruthy();
      expect(preColumns.lease_expires_at).toBeTruthy();

      tenant = makeTenant('u0013');
      await seedTenant(db, tenant);
      const fixtureList = [
        makeFixture('processing-2', {
          status: 'processing',
          attempts: 2,
          format: 'csv',
          fileStatus: 'processing',
          stage: 'extracting',
          progress: 50,
          workerId: 'legacy-worker-2',
          heartbeatAt: '2025-01-01T00:05:00.000Z',
          leaseExpiresAt: '2025-01-01T00:10:00.000Z',
          metadata: { fixture: 'processing-2', keep: true },
          createdAt: '2025-01-01T00:00:01.000Z',
        }),
        makeFixture('processing-0', {
          status: 'processing',
          attempts: 0,
          format: 'pdf',
          fileStatus: 'processing',
          stage: 'starting',
          progress: 10,
          workerId: 'legacy-worker-0',
          heartbeatAt: '2025-01-01T00:05:00.000Z',
          leaseExpiresAt: '2025-01-01T00:10:00.000Z',
          metadata: { fixture: 'processing-0', keep: true },
          createdAt: '2025-01-01T00:00:02.000Z',
        }),
        makeFixture('processing-neg1', {
          status: 'processing',
          attempts: -1,
          format: 'xlsx',
          fileStatus: 'processing',
          stage: 'starting',
          progress: 5,
          workerId: null,
          heartbeatAt: null,
          leaseExpiresAt: null,
          metadata: { fixture: 'processing-neg1', keep: true },
          createdAt: '2025-01-01T00:00:03.000Z',
        }),
        makeFixture('queued-3', {
          status: 'queued',
          attempts: 3,
          format: 'xls',
          fileStatus: 'queued',
          stage: 'queued',
          progress: 0,
          metadata: { fixture: 'queued-3', keep: true },
          createdAt: '2025-01-01T00:00:04.000Z',
        }),
        makeFixture('completed-4', {
          status: 'completed',
          attempts: 4,
          format: 'csv',
          fileStatus: 'processed',
          stage: 'completed',
          progress: 100,
          metadata: { fixture: 'completed-4', keep: true },
          createdAt: '2025-01-01T00:00:05.000Z',
        }),
        makeFixture('failed-5', {
          status: 'failed',
          attempts: 5,
          format: 'pdf',
          fileStatus: 'failed',
          stage: 'failed',
          progress: 35,
          error: 'legacy job failed',
          fileError: 'legacy file failed',
          metadata: { fixture: 'failed-5', keep: true },
          createdAt: '2025-01-01T00:00:06.000Z',
        }),
      ];
      fixtures = indexBy(fixtureList, (fixture) => fixture.key);
      for (const fixture of fixtureList) {
        await seedFixture(db, tenant, fixture, '0013');
      }
      preJobs = await selectJobs(db, PRE_0014_JOB_COLUMNS);
      preFiles = await selectFiles(db);
      preTenant = await snapshotTenant(db, tenant);
      expect(preJobs).toHaveLength(6);
      expect(preFiles).toHaveLength(6);

      // Hold ACCESS SHARE on ingestion_jobs while production migrate() applies 0014.
      // This verifies the real ALTER TABLE ACCESS EXCLUSIVE lock wait without changing
      // migration source. The blocker is always rolled back in finally.
      const blocker = new pg.Client({ connectionString: dbUrl });
      const migrateClient = new pg.Client({ connectionString: dbUrl });
      let blockerOpen = false;
      let migrationPromise: Promise<void> | null = null;
      const previousMigrationsDir = process.env.MIGRATIONS_DIR;
      await Promise.all([blocker.connect(), migrateClient.connect()]);
      try {
        await blocker.query('BEGIN');
        blockerOpen = true;
        const held = await blocker.query<{ n: number }>(
          'select count(*)::int as n from ingestion_jobs',
        );
        expect(held.rows[0]?.n).toBe(6);
        const pidRes = await migrateClient.query<{ pid: number }>(
          'select pg_backend_pid() as pid',
        );
        const migrationPid = Number(pidRes.rows[0]?.pid);
        expect(migrationPid).toBeGreaterThan(0);

        process.env.MIGRATIONS_DIR = REPO_MIGRATIONS_DIR;
        migrationPromise = migrate(wrapClient(migrateClient), (msg) =>
          upgradeLog.push(msg),
        );
        const locked = await waitFor(
          'migration 0014 waiting on ingestion_jobs ACCESS EXCLUSIVE lock',
          async () => {
            const rows = await db!.query<{
              mode: string;
              granted: boolean;
              wait_event_type: string | null;
              wait_event: string | null;
            }>(
              `select l.mode, l.granted, a.wait_event_type, a.wait_event
                 from pg_locks l
                 join pg_stat_activity a on a.pid = l.pid
                where l.pid = $1
                  and l.locktype = 'relation'
                  and l.relation = 'public.ingestion_jobs'::regclass
                  and not l.granted`,
              [migrationPid],
            );
            return rows.length > 0 ? rows : null;
          },
        );
        expect(locked[0]).toMatchObject({ mode: 'AccessExclusiveLock', granted: false });
        expect(locked[0]?.wait_event_type).toBe('Lock');
        observedLock = locked[0] ?? null;
        expect(await ledgerNames(db!)).toEqual([...THROUGH_0013]);

        await blocker.query('ROLLBACK');
        blockerOpen = false;
        await migrationPromise;
        migrationPromise = null;
      } finally {
        restoreMigrationsDir(previousMigrationsDir);
        if (blockerOpen) await blocker.query('ROLLBACK').catch(() => undefined);
        if (migrationPromise) await migrationPromise.catch(() => undefined);
        await blocker.end().catch(() => undefined);
        await migrateClient.end().catch(() => undefined);
      }
    });

    afterAll(async () => {
      if (mainClient) await mainClient.end().catch(() => undefined);
      mainClient = null;
      db = null;
      if (dbName) await dropDatabase(dbName);
    });

    it('applies only 0014 after 0013, observes the table lock, and preserves legacy data', async () => {
      expect(prefixLog).toEqual(THROUGH_0013.map((name) => `applied migration ${name}`));
      expect(upgradeLog).toEqual(FROM_0014.map((name) => `applied migration ${name}`));
      expect(await ledgerNames(db!)).toEqual([...ALL_MIGRATIONS]);
      expect(preColumnNames).not.toContain('recovery_attempts');
      expect(preColumnNames).not.toContain('manual_retry_attempts');
      expect(observedLock).toMatchObject({ mode: 'AccessExclusiveLock', granted: false });
      console.info(
        `[Phase 3.42C] 0014 lock observation: ${JSON.stringify(observedLock)}`,
      );

      expect(await selectJobs(db!, PRE_0014_JOB_COLUMNS)).toEqual(preJobs);
      expect(await selectFiles(db!)).toEqual(preFiles);
      expect(await snapshotTenant(db!, tenant)).toEqual(preTenant);
      await assertFinalIngestionSchema(db!);
    });

    it('backfills recovery_attempts and manual_retry_attempts exactly per contract', async () => {
      const expected: Record<
        string,
        { status: string; attempts: number; recovery_attempts: number; manual_retry_attempts: number }
      > = {
        'processing-2': {
          status: 'processing',
          attempts: 2,
          recovery_attempts: 2,
          manual_retry_attempts: 0,
        },
        'processing-0': {
          status: 'processing',
          attempts: 0,
          recovery_attempts: 0,
          manual_retry_attempts: 0,
        },
        'processing-neg1': {
          status: 'processing',
          attempts: -1,
          recovery_attempts: 0,
          manual_retry_attempts: 0,
        },
        'queued-3': {
          status: 'queued',
          attempts: 3,
          recovery_attempts: 0,
          manual_retry_attempts: 0,
        },
        'completed-4': {
          status: 'completed',
          attempts: 4,
          recovery_attempts: 0,
          manual_retry_attempts: 0,
        },
        'failed-5': {
          status: 'failed',
          attempts: 5,
          recovery_attempts: 0,
          manual_retry_attempts: 0,
        },
      };
      expect(Object.keys(expected).sort()).toEqual(Object.keys(fixtures).sort());
      for (const [key, expectedRow] of Object.entries(expected)) {
        const fixture = requireFixture(fixtures, key);
        const row = await db!.one(
          `select status, attempts, recovery_attempts, manual_retry_attempts
             from ingestion_jobs where id = $1`,
          [fixture.jobId],
        );
        expect(row, `fixture ${key}`).toEqual(expectedRow);
      }
    });

    it('rejects negative counters with check violations and defaults new rows to zero', async () => {
      const createdFiles: string[] = [];
      const defaultFixture = makeFixture('default-zero', {
        status: 'failed',
        attempts: 0,
        format: 'csv',
        fileStatus: 'failed',
      });
      const negativeRecovery = makeFixture('negative-recovery', {
        status: 'failed',
        attempts: 0,
        format: 'csv',
        fileStatus: 'failed',
      });
      const negativeManual = makeFixture('negative-manual', {
        status: 'failed',
        attempts: 0,
        format: 'csv',
        fileStatus: 'failed',
      });
      try {
        for (const fixture of [defaultFixture, negativeRecovery, negativeManual]) {
          await seedUploadedFile(db!, tenant, fixture);
          createdFiles.push(fixture.fileId);
        }
        await seedJobRow(db!, tenant, defaultFixture, '0013');
        expect(
          await db!.one(
            `select status, attempts, recovery_attempts, manual_retry_attempts
               from ingestion_jobs where id = $1`,
            [defaultFixture.jobId],
          ),
        ).toEqual({
          status: 'failed',
          attempts: 0,
          recovery_attempts: 0,
          manual_retry_attempts: 0,
        });

        const recoveryError = await expectPgError(() =>
          db!.query(
            `insert into ingestion_jobs (
               id, organization_id, project_id, file_id, status, stage, progress,
               recovery_attempts
             )
             values ($1, $2, $3, $4, 'failed', 'failed', 0, -1)`,
            [negativeRecovery.jobId, tenant.orgId, tenant.projectId, negativeRecovery.fileId],
          ),
        );
        expect(recoveryError.code).toBe('23514');
        expect(recoveryError.constraint).toBe(
          'ingestion_jobs_recovery_attempts_nonneg',
        );

        const manualError = await expectPgError(() =>
          db!.query(
            `insert into ingestion_jobs (
               id, organization_id, project_id, file_id, status, stage, progress,
               manual_retry_attempts
             )
             values ($1, $2, $3, $4, 'failed', 'failed', 0, -1)`,
            [negativeManual.jobId, tenant.orgId, tenant.projectId, negativeManual.fileId],
          ),
        );
        expect(manualError.code).toBe('23514');
        expect(manualError.constraint).toBe(
          'ingestion_jobs_manual_retry_attempts_nonneg',
        );

        expect(
          await db!.one<{ n: number }>(
            `select count(*)::int as n from ingestion_jobs
              where file_id = any($1::uuid[])`,
            [[negativeRecovery.fileId, negativeManual.fileId]],
          ),
        ).toEqual({ n: 0 });
      } finally {
        await db!
          .query('delete from uploaded_files where id = any($1::uuid[])', [createdFiles])
          .catch(() => undefined);
      }
    });

    it('re-running production migrate() after 0013→0014 is a no-op with no duplicate objects', async () => {
      const ledgerBefore = await migrationLedger(db!);
      const schemaBefore = await migrationSchemaSnapshot(db!);
      const jobsBefore = await selectJobs(db!, FINAL_JOB_COLUMNS);
      const filesBefore = await selectFiles(db!);
      const log: string[] = [];
      await withMigrationsDir(REPO_MIGRATIONS_DIR, async () => {
        await migrate(db!, (msg) => log.push(msg));
      });
      expect(log).toEqual([]);
      expect(await migrationLedger(db!)).toEqual(ledgerBefore);
      expect(await migrationSchemaSnapshot(db!)).toEqual(schemaBefore);
      expect(await selectJobs(db!, FINAL_JOB_COLUMNS)).toEqual(jobsBefore);
      expect(await selectFiles(db!)).toEqual(filesBefore);

      const checkCounts = await db!.query<{ conname: string; n: number }>(
        `select conname, count(*)::int as n
           from pg_constraint
          where conrelid = to_regclass('public.ingestion_jobs')
            and conname in (
              'ingestion_jobs_recovery_attempts_nonneg',
              'ingestion_jobs_manual_retry_attempts_nonneg'
            )
          group by conname
          order by conname`,
      );
      expect(checkCounts).toEqual([
        { conname: 'ingestion_jobs_manual_retry_attempts_nonneg', n: 1 },
        { conname: 'ingestion_jobs_recovery_attempts_nonneg', n: 1 },
      ]);
      const columns = indexBy(await columnsFor(db!, 'ingestion_jobs'), (row) => row.column_name);
      expect(Object.keys(columns).filter((name) => name === 'recovery_attempts')).toHaveLength(1);
      expect(Object.keys(columns).filter((name) => name === 'manual_retry_attempts')).toHaveLength(1);
    });

    it('production application reads, retries, and recovers on the upgraded 0013→0014 database', async () => {
      await withProductionApp(dbUrl, async (app, prodDb) => {
        expect(
          await prodDb.one<{ database: string }>('select current_database() as database'),
        ).toEqual({ database: dbName });
        const token = await signToken({
          userId: tenant.userId,
          organizationId: tenant.orgId,
          role: 'owner',
          email: tenant.email,
          isInternal: false,
          sessionVersion: 0,
        });
        const headers = { authorization: `Bearer ${token}` };
        const expectedRecovery: Record<string, number> = {
          'processing-2': 2,
          'processing-0': 0,
          'processing-neg1': 0,
          'queued-3': 0,
          'completed-4': 0,
          'failed-5': 0,
        };

        const listRes = await app.inject({
          method: 'GET',
          url: `/api/projects/${tenant.projectId}/jobs`,
          headers,
        });
        expect(listRes.statusCode, listRes.body).toBe(200);
        const list = listRes.json() as Array<Record<string, unknown>>;
        expect(list).toHaveLength(6);
        const listById = indexBy(list, (row) => row.id as string);
        for (const fixture of Object.values(fixtures)) {
          const expectedRecoveryAttempts = expectedRecovery[fixture.key];
          expect(listById[fixture.jobId], `project list ${fixture.key}`).toMatchObject({
            id: fixture.jobId,
            projectId: tenant.projectId,
            fileId: fixture.fileId,
            status: fixture.status,
            attempts: fixture.attempts,
            recoveryAttempts: expectedRecoveryAttempts,
            manualRetryAttempts: 0,
            fileName: fixture.fileName,
          });
          const jobRes = await app.inject({
            method: 'GET',
            url: `/api/jobs/${fixture.jobId}`,
            headers,
          });
          expect(jobRes.statusCode, jobRes.body).toBe(200);
          expect(jobRes.json()).toMatchObject({
            id: fixture.jobId,
            status: fixture.status,
            attempts: fixture.attempts,
            recoveryAttempts: expectedRecoveryAttempts,
            manualRetryAttempts: 0,
          });
          const fileRes = await app.inject({
            method: 'GET',
            url: `/api/files/${fixture.fileId}`,
            headers,
          });
          expect(fileRes.statusCode, fileRes.body).toBe(200);
          expect(fileRes.json()).toMatchObject({
            id: fixture.fileId,
            organizationId: tenant.orgId,
            projectId: tenant.projectId,
            fileName: fixture.fileName,
            format: fixture.format,
            status: fixture.fileStatus,
            errorMessage: fixture.fileError,
            uploadedBy: tenant.userId,
            metadata: fixture.fileMetadata,
          });
        }

        const failed = requireFixture(fixtures, 'failed-5');
        const retryRes = await app.inject({
          method: 'POST',
          url: `/api/jobs/${failed.jobId}/retry`,
          headers,
        });
        expect(retryRes.statusCode, retryRes.body).toBe(202);
        expect(retryRes.json()).toMatchObject({
          id: failed.jobId,
          status: 'queued',
          attempts: 6,
          recoveryAttempts: 0,
          manualRetryAttempts: 1,
          error: null,
        });
        expect(
          await db!.one('select * from ingestion_jobs where id = $1', [failed.jobId]),
        ).toMatchObject({
          status: 'queued',
          attempts: 6,
          recovery_attempts: 0,
          manual_retry_attempts: 1,
          worker_id: null,
          lease_expires_at: null,
          heartbeat_at: null,
          error: null,
        });
        expect(
          await db!.one('select * from uploaded_files where id = $1', [failed.fileId]),
        ).toMatchObject({ status: 'queued', error_message: null });

        const proc2 = requireFixture(fixtures, 'processing-2');
        const proc0 = requireFixture(fixtures, 'processing-0');
        const procNeg1 = requireFixture(fixtures, 'processing-neg1');
        const recovered = await recoverExpiredJobs();
        expect([...recovered].sort()).toEqual(
          [proc2.jobId, proc0.jobId, procNeg1.jobId].sort(),
        );

        expect(
          await db!.one('select * from ingestion_jobs where id = $1', [proc2.jobId]),
        ).toMatchObject({
          status: 'queued',
          stage: 'recovered after lease expiry',
          progress: 0,
          error: null,
          attempts: 3,
          recovery_attempts: 3,
          manual_retry_attempts: 0,
          worker_id: null,
          lease_expires_at: null,
          heartbeat_at: null,
          finished_at: null,
        });
        expect(
          await db!.one('select * from ingestion_jobs where id = $1', [proc0.jobId]),
        ).toMatchObject({
          status: 'queued',
          stage: 'recovered after lease expiry',
          progress: 0,
          error: null,
          attempts: 1,
          recovery_attempts: 1,
          manual_retry_attempts: 0,
          worker_id: null,
          lease_expires_at: null,
          heartbeat_at: null,
          finished_at: null,
        });
        expect(
          await db!.one('select * from ingestion_jobs where id = $1', [procNeg1.jobId]),
        ).toMatchObject({
          status: 'queued',
          stage: 'recovered after lease expiry',
          progress: 0,
          error: null,
          attempts: 0,
          recovery_attempts: 1,
          manual_retry_attempts: 0,
          worker_id: null,
          lease_expires_at: null,
          heartbeat_at: null,
          finished_at: null,
        });
        for (const fixture of [proc2, proc0, procNeg1]) {
          expect(
            await db!.one('select * from uploaded_files where id = $1', [fixture.fileId]),
          ).toMatchObject({ status: 'queued', error_message: null });
        }
        const queued3 = requireFixture(fixtures, 'queued-3');
        expect(
          await db!.one(
            `select status, attempts, recovery_attempts, manual_retry_attempts
               from ingestion_jobs where id = $1`,
            [queued3.jobId],
          ),
        ).toEqual({
          status: 'queued',
          attempts: 3,
          recovery_attempts: 0,
          manual_retry_attempts: 0,
        });
        const completed4 = requireFixture(fixtures, 'completed-4');
        expect(
          await db!.one(
            `select status, attempts, recovery_attempts, manual_retry_attempts
               from ingestion_jobs where id = $1`,
            [completed4.jobId],
          ),
        ).toEqual({
          status: 'completed',
          attempts: 4,
          recovery_attempts: 0,
          manual_retry_attempts: 0,
        });
      });
    });
  });

  describe('failed migration rollback and recovery', () => {
    let dbName = '';
    let mainClient: pg.Client | null = null;
    let db: Db | null = null;
    let tenant: TenantIds;
    let fixture: JobFixture;
    let preJobs: Array<Record<string, unknown>> = [];
    let preFiles: Array<Record<string, unknown>> = [];
    let preTenant: Record<string, unknown> = {};

    beforeAll(async () => {
      const created = await createTempDatabase('fail');
      dbName = created.name;
      mainClient = new pg.Client({ connectionString: created.url });
      await mainClient.connect();
      db = wrapClient(mainClient);

      const staged = stageMigrations('prefix-0007-failure', THROUGH_0007);
      const prefixLog: string[] = [];
      await withMigrationsDir(staged, async () => {
        await migrate(db!, (msg) => prefixLog.push(msg));
      });
      expect(prefixLog).toEqual(THROUGH_0007.map((name) => `applied migration ${name}`));

      tenant = makeTenant('failure');
      await seedTenant(db, tenant);
      fixture = makeFixture('failure-processing-2', {
        status: 'processing',
        attempts: 2,
        format: 'csv',
        fileStatus: 'processing',
        stage: 'extracting',
        progress: 50,
        metadata: { fixture: 'failure-processing-2', keep: true },
        createdAt: '2025-01-01T00:00:01.000Z',
      });
      await seedFixture(db, tenant, fixture, '0007');
      preJobs = await selectJobs(db, BASE_JOB_COLUMNS);
      preFiles = await selectFiles(db);
      preTenant = await snapshotTenant(db, tenant);
    });

    afterAll(async () => {
      if (mainClient) await mainClient.end().catch(() => undefined);
      mainClient = null;
      db = null;
      if (dbName) await dropDatabase(dbName);
    });

    it('rolls back failing DDL and ledger row, keeps 0008, and recovers on rerun', async () => {
      const failureDir = stageMigrations('failure-0008', THROUGH_0008);
      writeFileSync(
        path.join(failureDir, '0009_phase342c_failure_probe.sql'),
        `create table phase342c_failure_probe (id integer primary key);
insert into phase342c_failure_probe (id) values (1);
alter table ingestion_jobs add column phase342c_failure_probe text;
do $$
begin
  raise exception 'Phase 3.42C synthetic migration failure' using errcode = 'P0001';
end $$;
`,
      );

      const failedLog: string[] = [];
      let failure: Error | null = null;
      try {
        await withMigrationsDir(failureDir, () =>
          migrate(db!, (msg) => failedLog.push(msg)),
        );
      } catch (error) {
        failure = error as Error;
      }
      expect(failure).not.toBeNull();
      expect(failure?.message).toMatch(
        /Migration 0009_phase342c_failure_probe\.sql failed/,
      );
      expect(failure?.message).toMatch(/Phase 3\.42C synthetic migration failure/);
      expect(failedLog).toEqual(['applied migration 0008_extraction_row_outcomes.sql']);
      expect(await ledgerNames(db!)).toEqual([...THROUGH_0008]);

      const probe = await db!.one<{ exists: boolean }>(
        "select to_regclass('public.phase342c_failure_probe') is not null as exists",
      );
      expect(probe?.exists).toBe(false);
      const columns = indexBy(
        await columnsFor(db!, 'ingestion_jobs'),
        (row) => row.column_name,
      );
      expect(columns.phase342c_failure_probe).toBeUndefined();
      const extractionTable = await db!.one<{ exists: boolean }>(
        "select to_regclass('public.extraction_row_outcomes') is not null as exists",
      );
      expect(extractionTable?.exists).toBe(true);
      expect(await selectJobs(db!, BASE_JOB_COLUMNS)).toEqual(preJobs);
      expect(await selectFiles(db!)).toEqual(preFiles);
      expect(await snapshotTenant(db!, tenant)).toEqual(preTenant);

      const recoveryLog: string[] = [];
      await withMigrationsDir(REPO_MIGRATIONS_DIR, async () => {
        await migrate(db!, (msg) => recoveryLog.push(msg));
      });
      expect(recoveryLog).toEqual(
        ALL_MIGRATIONS.slice(8).map((name) => `applied migration ${name}`),
      );
      expect(await ledgerNames(db!)).toEqual([...ALL_MIGRATIONS]);
      await assertFinalIngestionSchema(db!);
      expect(
        await db!.one(
          `select status, attempts, recovery_attempts, manual_retry_attempts
             from ingestion_jobs where id = $1`,
          [fixture.jobId],
        ),
      ).toEqual({
        status: 'processing',
        attempts: 2,
        recovery_attempts: 2,
        manual_retry_attempts: 0,
      });
      expect(await selectJobs(db!, BASE_JOB_COLUMNS)).toEqual(preJobs);
      expect(await selectFiles(db!)).toEqual(preFiles);
    });
  });

  describe('advisory locking and concurrent migration runners', () => {
    let lockDb: { name: string; url: string } | null = null;
    let concurrentDb: { name: string; url: string } | null = null;

    beforeAll(async () => {
      lockDb = await createTempDatabase('lock');
      concurrentDb = await createTempDatabase('conc');
    });

    afterAll(async () => {
      const errors: string[] = [];
      for (const entry of [lockDb, concurrentDb]) {
        if (!entry) continue;
        try {
          await dropDatabase(entry.name);
        } catch (error) {
          errors.push(`${entry.name}: ${(error as Error).message}`);
        }
      }
      if (errors.length > 0) {
        throw new Error(`Advisory-lock test cleanup failed: ${errors.join('; ')}`);
      }
    });

    it('waits on pg_advisory_xact_lock before creating schema and completes after release', async () => {
      const blocker = new pg.Client({ connectionString: lockDb!.url });
      const observer = new pg.Client({ connectionString: lockDb!.url });
      const migrateClient = new pg.Client({ connectionString: lockDb!.url });
      let blockerOpen = false;
      let migrationPromise: Promise<void> | null = null;
      const previousMigrationsDir = process.env.MIGRATIONS_DIR;
      await Promise.all([blocker.connect(), observer.connect(), migrateClient.connect()]);
      try {
        const observerDb = wrapClient(observer);
        await blocker.query('BEGIN');
        blockerOpen = true;
        await blocker.query(
          "select pg_advisory_xact_lock(hashtext('catalogos:migrations'))",
        );
        const pidRes = await migrateClient.query<{ pid: number }>(
          'select pg_backend_pid() as pid',
        );
        const migrationPid = Number(pidRes.rows[0]?.pid);
        expect(migrationPid).toBeGreaterThan(0);
        const log: string[] = [];
        process.env.MIGRATIONS_DIR = REPO_MIGRATIONS_DIR;
        migrationPromise = migrate(wrapClient(migrateClient), (msg) =>
          log.push(msg),
        );
        const blocked = await waitFor(
          'migrate() waiting for catalogos:migrations advisory lock',
          async () => {
            const rows = await observerDb.query<{
              locktype: string;
              granted: boolean;
              wait_event_type: string | null;
              wait_event: string | null;
            }>(
              `select l.locktype, l.granted, a.wait_event_type, a.wait_event
                 from pg_locks l
                 join pg_stat_activity a on a.pid = l.pid
                where l.pid = $1
                  and l.locktype = 'advisory'
                  and not l.granted`,
              [migrationPid],
            );
            return rows.length > 0 ? rows : null;
          },
        );
        expect(blocked[0]).toMatchObject({ locktype: 'advisory', granted: false });
        expect(blocked[0]?.wait_event_type).toBe('Lock');
        expect(
          await observerDb.one<{ exists: boolean }>(
            "select to_regclass('public._migrations') is not null as exists",
          ),
        ).toEqual({ exists: false });
        expect(log).toEqual([]);

        await blocker.query('ROLLBACK');
        blockerOpen = false;
        await migrationPromise;
        migrationPromise = null;
        expect(log).toEqual(
          ALL_MIGRATIONS.map((name) => `applied migration ${name}`),
        );
        expect(await ledgerNames(observerDb)).toEqual([...ALL_MIGRATIONS]);
        await assertFinalIngestionSchema(observerDb);
        console.info(
          `[Phase 3.42C] advisory lock observation: ${JSON.stringify(blocked[0])}; applied ${log.length} migrations after release`,
        );
      } finally {
        restoreMigrationsDir(previousMigrationsDir);
        if (blockerOpen) await blocker.query('ROLLBACK').catch(() => undefined);
        if (migrationPromise) await migrationPromise.catch(() => undefined);
        await blocker.end().catch(() => undefined);
        await observer.end().catch(() => undefined);
        await migrateClient.end().catch(() => undefined);
      }
    });

    it('prevents two simultaneous migration runners from applying any migration twice', async () => {
      const clientA = new pg.Client({ connectionString: concurrentDb!.url });
      const clientB = new pg.Client({ connectionString: concurrentDb!.url });
      const pending: Array<Promise<void>> = [];
      const logA: string[] = [];
      const logB: string[] = [];
      await Promise.all([clientA.connect(), clientB.connect()]);
      try {
        await withMigrationsDir(REPO_MIGRATIONS_DIR, async () => {
          const promiseA = migrate(wrapClient(clientA), (msg) => logA.push(msg));
          const promiseB = migrate(wrapClient(clientB), (msg) => logB.push(msg));
          pending.push(promiseA, promiseB);
          await Promise.all(pending);
        });

        const expected = ALL_MIGRATIONS.map((name) => `applied migration ${name}`);
        expect([...logA, ...logB].sort()).toEqual(expected);
        expect(logA.filter((entry) => logB.includes(entry))).toEqual([]);
        expect(logA.length + logB.length).toBe(ALL_MIGRATIONS.length);
        console.info(
          `[Phase 3.42C] concurrent runners: runnerA=${logA.length}, runnerB=${logB.length}`,
        );
        const dbA = wrapClient(clientA);
        expect(await ledgerNames(dbA)).toEqual([...ALL_MIGRATIONS]);
        await assertFinalIngestionSchema(dbA);
        const checkCounts = await dbA.query<{ conname: string; n: number }>(
          `select conname, count(*)::int as n
             from pg_constraint
            where conrelid = to_regclass('public.ingestion_jobs')
              and conname in (
                'ingestion_jobs_recovery_attempts_nonneg',
                'ingestion_jobs_manual_retry_attempts_nonneg'
              )
            group by conname
            order by conname`,
        );
        expect(checkCounts).toEqual([
          { conname: 'ingestion_jobs_manual_retry_attempts_nonneg', n: 1 },
          { conname: 'ingestion_jobs_recovery_attempts_nonneg', n: 1 },
        ]);
        const again: string[] = [];
        await withMigrationsDir(REPO_MIGRATIONS_DIR, async () => {
          await migrate(dbA, (msg) => again.push(msg));
        });
        expect(again).toEqual([]);
      } finally {
        await Promise.allSettled(pending);
        await clientA.end().catch(() => undefined);
        await clientB.end().catch(() => undefined);
      }
    });
  });
});
