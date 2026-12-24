import type { Db } from '../db/index.js';

export interface JobFencing {
  jobId: string;
  organizationId: string;
  workerId: string;
}

export class JobOwnershipLostError extends Error {
  constructor(jobId: string, workerId: string) {
    super(`Worker ${workerId} lost ownership of ingestion job ${jobId}`);
    this.name = 'JobOwnershipLostError';
  }
}

/**
 * Verifies active worker ownership inside the caller's database transaction and
 * acquires a row-level `FOR SHARE` lock on `ingestion_jobs` so `recoverExpiredJobs()`
 * (`FOR UPDATE SKIP LOCKED`) cannot transfer ownership while the transaction is in flight.
 */
export async function assertJobOwnershipInTx(tx: Db, fencing: JobFencing): Promise<void> {
  const row = await tx.one<{ id: string }>(
    `select id
       from ingestion_jobs
      where id = $1
        and organization_id = $2
        and status = 'processing'
        and worker_id = $3
        and (lease_expires_at is null or lease_expires_at > clock_timestamp())
      for share`,
    [fencing.jobId, fencing.organizationId, fencing.workerId],
  );
  if (!row) {
    throw new JobOwnershipLostError(fencing.jobId, fencing.workerId);
  }
}
