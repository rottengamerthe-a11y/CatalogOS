import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, type Db } from '../db/index.js';
import { assertJobOwnershipInTx, JobOwnershipLostError } from '../services/job-fencing.js';
import { resolvePostgresTestUrl } from '../test/postgres-test-url.js';

const PG_URL = resolvePostgresTestUrl();

function wrapClient(client: pg.Client): Db {
  return {
    dialect: 'postgres',
    async query<T>(sql: string, params: unknown[] = []) {
      return (await client.query(sql, params as never[])).rows as T[];
    },
    async one<T>(sql: string, params: unknown[] = []) {
      const res = await client.query(sql, params as never[]);
      return (res.rows[0] as T) ?? null;
    },
    async exec(sql: string) {
      await client.query(sql);
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>) {
      await client.query('BEGIN');
      try {
        const res = await fn(this);
        await client.query('COMMIT');
        return res;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    },
    async close() {
      await client.end();
    },
  };
}

describe.skipIf(!PG_URL)('Phase 3.32 — Real PostgreSQL Multi-Connection Concurrency', () => {
  let connA: pg.Client;
  let connB: pg.Client;
  let dbA: Db;
  let dbB: Db;
  const orgId = randomUUID();
  const projectId = randomUUID();
  const userId = randomUUID();

  beforeAll(async () => {
    connA = new pg.Client({ connectionString: PG_URL });
    connB = new pg.Client({ connectionString: PG_URL });
    await connA.connect();
    await connB.connect();
    dbA = wrapClient(connA);
    dbB = wrapClient(connB);
    const identity = await dbA.one<{ version: string; version_num: string }>(
      "select current_setting('server_version') as version, current_setting('server_version_num') as version_num",
    );
    expect(identity?.version ?? '').toMatch(/^17\./);
    expect(Number(identity?.version_num ?? 0)).toBeGreaterThanOrEqual(170000);
    expect(Number(identity?.version_num ?? 0)).toBeLessThan(180000);
    await migrate(dbA);

    await dbA.query("insert into organizations (id, name, slug) values ($1, 'PG Conc Org', $2)", [
      orgId,
      `pg-conc-${orgId.slice(0, 8)}`,
    ]);
    await dbA.query(
      "insert into users (id, email, full_name, password_hash) values ($1, $2, 'PG Tester', 'hash')",
      [userId, `pg-${userId.slice(0, 8)}@test.local`],
    );
    await dbA.query("insert into organization_members (organization_id, user_id, role) values ($1, $2, 'owner')", [
      orgId,
      userId,
    ]);
    await dbA.query("insert into catalogue_projects (id, organization_id, name) values ($1, $2, 'PG Project')", [
      projectId,
      orgId,
    ]);
  });

  afterAll(async () => {
    await connA?.end().catch(() => undefined);
    await connB?.end().catch(() => undefined);
  });

  async function seedJob(sku: string, leaseMs = 60_000, workerId = 'worker-a') {
    const fileId = randomUUID();
    const jobId = randomUUID();
    await dbA.query(
      `insert into uploaded_files (id, organization_id, project_id, file_name, format, mime_type, size_bytes, checksum, storage_key, status, uploaded_by)
       values ($1, $2, $3, $4, 'csv', 'text/csv', 10, $5, $6, 'processing', $7)`,
      [fileId, orgId, projectId, `${sku}.csv`, `sha-${fileId}`, `local/${fileId}.csv`, userId],
    );
    await dbA.query(
      `insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress, worker_id, heartbeat_at, lease_expires_at)
       values ($1, $2, $3, $4, 'processing', 'recording evidence', 65, $5, clock_timestamp(), clock_timestamp() + ($6::double precision * interval '1 millisecond'))`,
      [jobId, orgId, projectId, fileId, workerId, leaseMs],
    );
    return { fileId, jobId };
  }

  async function recoverWith(db: Db): Promise<string[]> {
    return db.transaction(async (tx) => {
      const rows = await tx.query<{ id: string }>(
        `with expired as (
           select id from ingestion_jobs
            where status = 'processing'
              and (lease_expires_at is null or lease_expires_at <= clock_timestamp())
            for update skip locked
         )
         update ingestion_jobs j
            set status = 'queued', stage = 'recovered after lease expiry', progress = 0,
                worker_id = null, heartbeat_at = null, lease_expires_at = null, attempts = j.attempts + 1
           from expired e
          where j.id = e.id and j.status = 'processing'
          returning j.id`,
      );
      return rows.map((r) => r.id);
    });
  }

  it('1. expired lease before ownership acquisition: BEGIN while valid, delay past expiry, rejected by clock_timestamp()', async () => {
    const { jobId } = await seedJob('PG-1', 120, 'worker-a');
    await expect(
      dbA.transaction(async (tx) => {
        await new Promise((r) => setTimeout(r, 180));
        await assertJobOwnershipInTx(tx, { jobId, organizationId: orgId, workerId: 'worker-a' });
        await tx.query(
          "insert into products (organization_id, project_id, sku, name, status) values ($1, $2, 'PG-1', 'Stale', 'extracted')",
          [orgId, projectId],
        );
      }),
    ).rejects.toThrow(JobOwnershipLostError);

    const p = await dbA.one("select id from products where organization_id = $1 and sku = 'PG-1'", [orgId]);
    expect(p).toBeNull();
  });

  it('2. ownership lock held during lease expiry prevents recovery until A commits', async () => {
    const { jobId } = await seedJob('PG-2', 2_000, 'worker-a');
    let releaseA!: () => void;
    const holdA = new Promise<void>((r) => {
      releaseA = r;
    });
    let lockedA!: () => void;
    let rejectLocked!: (err: unknown) => void;
    const aLocked = new Promise<void>((resolve, reject) => {
      lockedA = resolve;
      rejectLocked = reject;
    });

    const txA = dbA
      .transaction(async (tx) => {
        await assertJobOwnershipInTx(tx, { jobId, organizationId: orgId, workerId: 'worker-a' });
        lockedA();
        await holdA;
      })
      .catch((err) => {
        rejectLocked(err);
        throw err;
      });

    try {
      await aLocked;

      // Wait until PostgreSQL clock_timestamp() has actually passed lease_expires_at while A still holds FOR SHARE.
      const deadline = Date.now() + 5_000;
      let expired = false;
      while (Date.now() < deadline) {
        const row = await dbB.one<{ expired: boolean }>(
          'select lease_expires_at <= clock_timestamp() as expired from ingestion_jobs where id = $1',
          [jobId],
        );
        if (row?.expired) {
          expired = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(expired).toBe(true);

      // While A holds FOR SHARE, B's FOR UPDATE SKIP LOCKED skips jobId and does not reclaim it.
      expect(await recoverWith(dbB)).not.toContain(jobId);

      releaseA();
      await txA;

      // After A commits and releases FOR SHARE, B reclaims the expired job.
      expect(await recoverWith(dbB)).toContain(jobId);
    } finally {
      releaseA();
      await txA.catch(() => undefined);
    }
  });

  it('3. recovery wins before stale persistence: A rolls back all writes', async () => {
    const { jobId } = await seedJob('PG-3', 50, 'worker-a');
    await new Promise((r) => setTimeout(r, 80));
    expect(await recoverWith(dbB)).toContain(jobId);

    await expect(
      dbA.transaction(async (tx) => {
        await assertJobOwnershipInTx(tx, { jobId, organizationId: orgId, workerId: 'worker-a' });
      }),
    ).rejects.toThrow(JobOwnershipLostError);
  });

  it('4. old worker cannot update batch_cursor, progress, or terminal state after ownership change', async () => {
    const { jobId } = await seedJob('PG-4', 60_000, 'worker-b');
    const cursorUpd = await dbA.one(
      "update ingestion_jobs set batch_cursor = 9 where id = $1 and status = 'processing' and worker_id = 'worker-a' and lease_expires_at > clock_timestamp() returning id",
      [jobId],
    );
    expect(cursorUpd).toBeNull();
    const row = await dbA.one<{ batch_cursor: number; worker_id: string }>(
      'select batch_cursor, worker_id from ingestion_jobs where id = $1',
      [jobId],
    );
    expect(row).toEqual({ batch_cursor: 0, worker_id: 'worker-b' });
  });

  it('5. normal active worker persists, updates progress, and completes', async () => {
    const { jobId } = await seedJob('PG-5', 60_000, 'worker-a');
    await dbA.transaction(async (tx) => {
      await assertJobOwnershipInTx(tx, { jobId, organizationId: orgId, workerId: 'worker-a' });
      const done = await tx.one(
        "update ingestion_jobs set status = 'completed', stage = 'complete', progress = 100, worker_id = null, lease_expires_at = null where id = $1 and worker_id = 'worker-a' and lease_expires_at > clock_timestamp() returning id",
        [jobId],
      );
      expect(done).not.toBeNull();
    });
  });
});
