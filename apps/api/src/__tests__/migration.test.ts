import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import { buildApp } from '../app.js';
import { getDb, migrate, resolveMigrationsDir, type Db } from '../db/index.js';
import { hashInviteToken } from '../lib/invitations.js';
import { env } from '../env.js';

/**
 * These tests run against PGlite. PGlite serialises concurrent transactions, so they
 * prove migration ordering, data cleanup and application behaviour on a single
 * connection; they do not prove PostgreSQL concurrency or advisory-lock contention.
 */

const MIGRATIONS_DIR = path.resolve(process.cwd(), '..', '..', 'supabase', 'migrations');

function migrationSql(name: string): string {
  return readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8');
}

const LOCAL_AUTH_SQL = `
  create schema if not exists auth;
  create or replace function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
  $$;
`;

/** Minimal Db adapter over an isolated PGlite instance. */
async function openPglite(dataDir: string): Promise<Db> {
  const pglite = new PGlite({ dataDir });
  await pglite.waitReady;

  return {
    dialect: 'pglite',
    async query<T>(sql: string, params: unknown[] = []) {
      return (await pglite.query(sql, params as never[])).rows as T[];
    },
    async one<T>(sql: string, params: unknown[] = []) {
      const result = await pglite.query(sql, params as never[]);
      return (result.rows[0] as T) ?? null;
    },
    async exec(sql: string) {
      await pglite.exec(sql);
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>) {
      return pglite.transaction(async (inner) => {
        const tx: Db = {
          dialect: 'pglite',
          async query<U>(sql: string, params: unknown[] = []) {
            return (await inner.query(sql, params as never[])).rows as U[];
          },
          async one<U>(sql: string, params: unknown[] = []) {
            const result = await inner.query(sql, params as never[]);
            return (result.rows[0] as U) ?? null;
          },
          async exec(sql: string) {
            await inner.exec(sql);
          },
          transaction() {
            return Promise.reject(new Error('Nested database transactions are not supported'));
          },
          async close() {
            // Owned by the outer adapter.
          },
        };
        return fn(tx);
      });
    },
    async close() {
      await pglite.close();
    },
  };
}

describe('migration 0004 on a fresh database', () => {
  it('applies every migration, records it and tolerates a repeated run', async () => {
    const dataDir = path.join(env.dataDir, 'fresh-migration');
    mkdirSync(dataDir, { recursive: true });
    const db = await openPglite(dataDir);
    try {
      await migrate(db);
      const applied = await db.query<{ name: string }>('select name from _migrations order by name');
      expect(applied.map((row) => row.name)).toEqual([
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
      ]);

      const columns = await db.query<{ column_name: string; is_nullable: string }>(
        `select column_name, is_nullable
           from information_schema.columns
          where table_schema = 'public'
            and table_name = 'invitations'
            and column_name in ('user_id', 'revoked_at')
          order by column_name`,
      );
      expect(columns).toEqual([
        { column_name: 'revoked_at', is_nullable: 'YES' },
        { column_name: 'user_id', is_nullable: 'YES' },
      ]);

      // The DDL is idempotent even if it is executed outside the migration ledger.
      await db.exec(migrationSql('0004_invitation_lifecycle.sql'));
      await migrate(db);

      const count = await db.one<{ n: number }>('select count(*)::int as n from _migrations');
      expect(count?.n).toBe(14);
      expect(
        await db.one(
          `select 1 as x from pg_indexes
            where schemaname = 'public'
              and tablename = 'invitations'
              and indexname = 'invitations_pending_org_email_idx'`,
        ),
      ).toBeTruthy();
      expect(
        await db.one(
          `select 1 as x from pg_constraint
            where conname = 'invitations_expiry_after_creation'
              and conrelid = 'invitations'::regclass
              and contype = 'c'`,
        ),
      ).toBeTruthy();

      // Phase 3A schema: document format/metadata columns, the ingestion status
      // vocabulary and the one-active-job-per-file guarantee.
      const documentColumns = await db.query<{ column_name: string }>(
        `select column_name
           from information_schema.columns
          where table_schema = 'public'
            and table_name = 'uploaded_files'
            and column_name in ('format', 'metadata')
          order by column_name`,
      );
      expect(documentColumns.map((row) => row.column_name)).toEqual(['format', 'metadata']);
      expect(
        await db.one(
          `select 1 as x from pg_constraint
            where conname = 'ingestion_jobs_status_check'
              and conrelid = 'ingestion_jobs'::regclass
              and contype = 'c'`,
        ),
      ).toBeTruthy();
      expect(
        await db.one(
          `select 1 as x from pg_indexes
            where schemaname = 'public'
              and tablename = 'ingestion_jobs'
              and indexname = 'ingestion_jobs_one_active_file_idx'`,
        ),
      ).toBeTruthy();

      // Phase 3B schema: claims carry raw and normalised values, method, evidence
      // state and review metadata; canonical attributes record their evidence too.
      const claimColumns = await db.query<{ column_name: string }>(
        `select column_name
           from information_schema.columns
          where table_schema = 'public'
            and table_name = 'product_sources'
            and column_name in (
              'normalized_value', 'unit', 'field_label', 'source_context', 'extraction_method',
              'provider', 'evidence_status', 'job_id', 'reviewed_by', 'reviewed_at', 'updated_at'
            )
          order by column_name`,
      );
      expect(claimColumns.map((row) => row.column_name)).toEqual([
        'evidence_status',
        'extraction_method',
        'field_label',
        'job_id',
        'normalized_value',
        'provider',
        'reviewed_at',
        'reviewed_by',
        'source_context',
        'unit',
        'updated_at',
      ]);
      const attributeColumns = await db.query<{ column_name: string }>(
        `select column_name
           from information_schema.columns
          where table_schema = 'public'
            and table_name = 'product_attributes'
            and column_name in ('raw_value', 'source_context', 'extraction_method', 'provider', 'evidence_status')
          order by column_name`,
      );
      expect(attributeColumns.map((row) => row.column_name)).toEqual([
        'evidence_status',
        'extraction_method',
        'provider',
        'raw_value',
        'source_context',
      ]);
      expect(
        await db.one(
          `select 1 as x from pg_constraint
            where conname = 'product_sources_evidence_status_check'
              and conrelid = 'product_sources'::regclass
              and contype = 'c'`,
        ),
      ).toBeTruthy();

      // Phase 3C schema: manual overrides keep the evidence link, categories and
      // attribute definitions are relational, and merges leave a durable ledger.
      const manualColumns = await db.query<{ column_name: string }>(
        `select column_name
           from information_schema.columns
          where table_schema = 'public'
            and table_name = 'product_attributes'
            and column_name in ('value_source', 'manual_value', 'manual_edited_by', 'manual_edited_at')
          order by column_name`,
      );
      expect(manualColumns.map((row) => row.column_name)).toEqual([
        'manual_edited_at',
        'manual_edited_by',
        'manual_value',
        'value_source',
      ]);
      const pimTables = await db.query<{ table_name: string }>(
        `select table_name
           from information_schema.tables
          where table_schema = 'public'
            and table_name in ('attribute_templates', 'product_categories', 'category_attributes', 'product_merge_events')
          order by table_name`,
      );
      expect(pimTables.map((row) => row.table_name)).toEqual([
        'attribute_templates',
        'category_attributes',
        'product_categories',
        'product_merge_events',
      ]);
      expect(
        await db.one(
          `select 1 as x from information_schema.columns
            where table_schema = 'public' and table_name = 'products' and column_name = 'category_id'`,
        ),
      ).toBeTruthy();
      expect(
        await db.one(
          `select 1 as x from pg_indexes
            where schemaname = 'public'
              and tablename = 'product_categories'
              and indexname = 'product_categories_sibling_name_idx'`,
        ),
      ).toBeTruthy();
      expect(
        await db.one(
          `select 1 as x from pg_constraint
            where conname = 'product_attributes_value_source_check'
              and conrelid = 'product_attributes'::regclass
              and contype = 'c'`,
        ),
      ).toBeTruthy();
    } finally {
      await db.close();
    }
  });
});

describe('migration 0004 from a populated pre-0004 database', () => {
  const ORG_A = '11111111-1111-1111-1111-111111111111';
  const ORG_B = '22222222-2222-2222-2222-222222222222';
  const OWNER_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const ACTIVE_A = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const REMOVED_A = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
  const ACTIVE_B = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  const DUP_EXPIRED_USER = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
  const DUP_LIVE_USER = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

  const INV_ORPHAN = '10000000-0000-0000-0000-000000000001';
  const INV_ACTIVE = '10000000-0000-0000-0000-000000000002';
  const INV_ACCEPTED = '10000000-0000-0000-0000-000000000003';
  const INV_ORPHAN_B = '10000000-0000-0000-0000-000000000004';
  const INV_DUP_EXPIRED = '10000000-0000-0000-0000-000000000005';
  const INV_DUP_LIVE = '10000000-0000-0000-0000-000000000006';

  const orphanToken = 'legacy-orphan-token';
  const activeToken = 'legacy-active-token';
  const acceptedToken = 'legacy-accepted-token';
  const orphanBToken = 'legacy-orphan-b-token';
  const dupExpiredToken = 'legacy-duplicate-expired-token';
  const dupLiveToken = 'legacy-duplicate-live-token';

  let db: Db;
  let app: FastifyInstance | undefined;

  beforeAll(async () => {
    db = await getDb();

    // Build the pre-0004 schema exactly as deployed, then mark 0001-0003 applied so
    // the real migration runner executes only 0004.
    await db.exec(LOCAL_AUTH_SQL);
    await db.exec(`
      create table if not exists _migrations (
        name text primary key,
        applied_at timestamptz not null default now()
      );
    `);
    for (const file of ['0001_init.sql', '0002_session_versioning.sql', '0003_invitations.sql']) {
      await db.exec(migrationSql(file));
      await db.query('insert into _migrations (name) values ($1)', [file]);
    }

    await db.query(
      `insert into organizations (id, name, slug) values
         ($1, 'Legacy A', 'legacy-a'),
         ($2, 'Legacy B', 'legacy-b')`,
      [ORG_A, ORG_B],
    );
    await db.query(
      `insert into users (id, email, full_name) values
         ($1, 'owner@legacy.test', 'Owner'),
         ($2, 'active@legacy.test', 'Active'),
         ($3, 'removed@legacy.test', 'Removed'),
         ($4, 'owner@legacy-b.test', 'Owner B'),
         ($5, 'duplicate-expired@legacy.test', 'Duplicate Expired'),
         ($6, 'duplicate-live@legacy.test', 'Duplicate Live')`,
      [OWNER_A, ACTIVE_A, REMOVED_A, ACTIVE_B, DUP_EXPIRED_USER, DUP_LIVE_USER],
    );
    await db.query(
      `insert into organization_members (organization_id, user_id, role) values
         ($1, $2, 'owner'),
         ($1, $3, 'editor'),
         ($1, $5, 'editor'),
         ($1, $6, 'reviewer'),
         ($4, $7, 'owner')`,
      [ORG_A, OWNER_A, ACTIVE_A, ORG_B, DUP_EXPIRED_USER, DUP_LIVE_USER, ACTIVE_B],
    );
    await db.query(
      `insert into subscriptions (organization_id, seats) values ($1, 20), ($2, 20)`,
      [ORG_A, ORG_B],
    );
    await db.query(
      `insert into invitations
         (id, organization_id, user_id, email, role, token_hash, expires_at, accepted_at, created_at)
       values
         ($1, $2, $3, 'removed@legacy.test', 'editor', $4, now() + interval '7 days', null, now() - interval '1 day'),
         ($5, $2, $6, 'active@legacy.test', 'editor', $7, now() + interval '7 days', null, now() - interval '1 day'),
         ($8, $2, $3, 'accepted-removed@legacy.test', 'editor', $9, now() + interval '7 days', now() - interval '2 days', now() - interval '3 days'),
         ($10, $11, $3, 'removed-b@legacy.test', 'reviewer', $12, now() + interval '7 days', null, now() - interval '1 day'),
         ($13, $2, $14, 'duplicate@legacy.test', 'editor', $15, now() - interval '1 day', null, now() - interval '3 days'),
         ($16, $2, $17, 'Duplicate@legacy.test', 'reviewer', $18, now() + interval '7 days', null, now() - interval '2 days')`,
      [
        INV_ORPHAN,
        ORG_A,
        REMOVED_A,
        hashInviteToken(orphanToken),
        INV_ACTIVE,
        ACTIVE_A,
        hashInviteToken(activeToken),
        INV_ACCEPTED,
        hashInviteToken(acceptedToken),
        INV_ORPHAN_B,
        ORG_B,
        hashInviteToken(orphanBToken),
        INV_DUP_EXPIRED,
        DUP_EXPIRED_USER,
        hashInviteToken(dupExpiredToken),
        INV_DUP_LIVE,
        DUP_LIVE_USER,
        hashInviteToken(dupLiveToken),
      ],
    );

    await migrate(db);
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await db.close();
  });

  it('records 0004 and leaves the new invitation shape in place', async () => {
    const applied = await db.query<{ name: string }>('select name from _migrations order by name');
    expect(applied.map((row) => row.name)).toEqual([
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
    ]);

    const userColumn = await db.one<{ is_nullable: string }>(
      `select is_nullable from information_schema.columns
        where table_schema = 'public' and table_name = 'invitations' and column_name = 'user_id'`,
    );
    expect(userColumn?.is_nullable).toBe('YES');

    expect(
      await db.one(
        `select 1 as x from pg_indexes
          where schemaname = 'public'
            and tablename = 'invitations'
            and indexname = 'invitations_pending_org_email_idx'`,
      ),
    ).toBeTruthy();
    expect(
      await db.one(
        `select 1 as x from pg_constraint
          where conname = 'invitations_expiry_after_creation'
            and conrelid = 'invitations'::regclass
            and contype = 'c'`,
      ),
    ).toBeTruthy();
  });

  it('revokes orphaned legacy invitations without erasing history', async () => {
    const orphan = await db.one<{ revoked_at: string | null; accepted_at: string | null }>(
      'select revoked_at, accepted_at from invitations where id = $1',
      [INV_ORPHAN],
    );
    expect(orphan?.revoked_at).toBeTruthy();
    expect(orphan?.accepted_at).toBeNull();

    // A user who is a member of organization A but not organization B is an orphan
    // in B and must lose the B token.
    const orphanB = await db.one<{ revoked_at: string | null; accepted_at: string | null }>(
      'select revoked_at, accepted_at from invitations where id = $1',
      [INV_ORPHAN_B],
    );
    expect(orphanB?.revoked_at).toBeTruthy();
    expect(orphanB?.accepted_at).toBeNull();

    // A live invitation for a current member is legitimate and survives.
    const active = await db.one<{ revoked_at: string | null; accepted_at: string | null }>(
      'select revoked_at, accepted_at from invitations where id = $1',
      [INV_ACTIVE],
    );
    expect(active?.revoked_at).toBeNull();
    expect(active?.accepted_at).toBeNull();

    // Accepted history keeps its accepted_at and is never marked revoked.
    const accepted = await db.one<{ revoked_at: string | null; accepted_at: string | null }>(
      'select revoked_at, accepted_at from invitations where id = $1',
      [INV_ACCEPTED],
    );
    expect(accepted?.accepted_at).toBeTruthy();
    expect(accepted?.revoked_at).toBeNull();

    // Both rows and all six original invitations remain present.
    const total = await db.one<{ n: number }>('select count(*)::int as n from invitations');
    expect(total?.n).toBe(6);
  });

  it('keeps the unexpired duplicate live and revokes the expired one', async () => {
    const expired = await db.one<{ revoked_at: string | null }>(
      'select revoked_at from invitations where id = $1',
      [INV_DUP_EXPIRED],
    );
    expect(expired?.revoked_at).toBeTruthy();

    const live = await db.one<{ revoked_at: string | null }>(
      'select revoked_at from invitations where id = $1',
      [INV_DUP_LIVE],
    );
    expect(live?.revoked_at).toBeNull();

    const pending = await db.query<{ id: string }>(
      `select id from invitations
        where organization_id = $1
          and lower(email) = 'duplicate@legacy.test'
          and accepted_at is null
          and revoked_at is null`,
      [ORG_A],
    );
    expect(pending).toEqual([{ id: INV_DUP_LIVE }]);
  });

  it('prevents the removed user from rejoining with the old token', async () => {
    expect(app).toBeDefined();
    const acceptance = await app!.inject({
      method: 'POST',
      url: '/api/auth/accept-invite',
      payload: { token: orphanToken, password: 'password123' },
    });
    expect(acceptance.statusCode, acceptance.body).toBe(400);
    expect(acceptance.json().error).toBe('This invitation link is invalid or has expired');

    expect(
      await db.one('select id from organization_members where organization_id = $1 and user_id = $2', [
        ORG_A,
        REMOVED_A,
      ]),
    ).toBeNull();
    const row = await db.one<{ accepted_at: string | null; revoked_at: string | null }>(
      'select accepted_at, revoked_at from invitations where id = $1',
      [INV_ORPHAN],
    );
    expect(row?.accepted_at).toBeNull();
    expect(row?.revoked_at).toBeTruthy();
  });

  it('is idempotent and does not revoke post-0004 invitations on a repeated run', async () => {
    // A post-0004 issuance for an existing account records user_id even though the
    // account is not a member yet. Re-running the migration must not treat it as a
    // legacy orphan.
    const invitedExisting = '99999999-9999-9999-9999-999999999999';
    const postMigrationToken = 'post-0004-existing-account-token';
    await db.query(
      `insert into users (id, email, full_name) values ($1, 'invited-existing@legacy.test', 'Invited Existing')`,
      [invitedExisting],
    );
    await db.query(
      `insert into invitations (organization_id, user_id, email, role, token_hash, expires_at)
       values ($1, $2, 'invited-existing@legacy.test', 'editor', $3, now() + interval '7 days')`,
      [ORG_A, invitedExisting, hashInviteToken(postMigrationToken)],
    );

    await db.exec(migrationSql('0004_invitation_lifecycle.sql'));

    const surviving = await db.one<{ revoked_at: string | null }>(
      'select revoked_at from invitations where token_hash = $1',
      [hashInviteToken(postMigrationToken)],
    );
    expect(surviving?.revoked_at).toBeNull();

    const indexes = await db.query<{ indexname: string }>(
      `select indexname from pg_indexes
        where schemaname = 'public' and tablename = 'invitations'
          and indexname = 'invitations_pending_org_email_idx'`,
    );
    expect(indexes).toHaveLength(1);

    const constraints = await db.query<{ conname: string }>(
      `select conname from pg_constraint
        where conname = 'invitations_expiry_after_creation' and conrelid = 'invitations'::regclass`,
    );
    expect(constraints).toHaveLength(1);
  });
});

describe('migration directory resolution', () => {
  it('finds the repository migrations by walking up from the API workspace', () => {
    const dir = resolveMigrationsDir();
    expect(existsSync(path.join(dir, '0001_init.sql'))).toBe(true);
  });

  it('honours MIGRATIONS_DIR and applies migrations from there', async () => {
    const customDir = path.join(env.dataDir, 'custom-migrations');
    mkdirSync(customDir, { recursive: true });
    writeFileSync(
      path.join(customDir, '0001_custom.sql'),
      'create table custom_marker (id int primary key);',
    );

    const previous = process.env.MIGRATIONS_DIR;
    process.env.MIGRATIONS_DIR = customDir;
    const dataDir = path.join(env.dataDir, 'custom-migration-db');
    mkdirSync(dataDir, { recursive: true });
    const db = await openPglite(dataDir);
    try {
      await migrate(db);
      expect(
        await db.one(
          `select 1 as x from information_schema.tables
            where table_schema = 'public' and table_name = 'custom_marker'`,
        ),
      ).toBeTruthy();
      const applied = await db.query<{ name: string }>('select name from _migrations order by name');
      expect(applied.map((row) => row.name)).toEqual(['0001_custom.sql']);
    } finally {
      await db.close();
      if (previous === undefined) delete process.env.MIGRATIONS_DIR;
      else process.env.MIGRATIONS_DIR = previous;
    }
  });

  it('fails with a clear error when the configured directory is missing', async () => {
    const previous = process.env.MIGRATIONS_DIR;
    process.env.MIGRATIONS_DIR = path.join(env.dataDir, 'missing-migrations');
    const dataDir = path.join(env.dataDir, 'missing-migration-db');
    mkdirSync(dataDir, { recursive: true });
    const db = await openPglite(dataDir);
    try {
      await expect(migrate(db)).rejects.toThrow(/Migrations directory not found/);
    } finally {
      await db.close();
      if (previous === undefined) delete process.env.MIGRATIONS_DIR;
      else process.env.MIGRATIONS_DIR = previous;
    }
  });
});

describe('local auth.uid() compatibility', () => {
  it('does not replace an auth.uid() that already exists', async () => {
    const dataDir = path.join(env.dataDir, 'existing-auth-uid');
    mkdirSync(dataDir, { recursive: true });
    const db = await openPglite(dataDir);
    try {
      const sentinel = '11111111-1111-1111-1111-111111111111';
      await db.exec(`
        create schema if not exists auth;
        create function auth.uid() returns uuid language sql stable as $$
          select '${sentinel}'::uuid
        $$;
      `);

      await migrate(db);

      const fn = await db.one<{ src: string }>(
        `select p.prosrc as src
           from pg_proc p
           join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'auth' and p.proname = 'uid'`,
      );
      expect(fn?.src).toContain(sentinel);
    } finally {
      await db.close();
    }
  });
});
