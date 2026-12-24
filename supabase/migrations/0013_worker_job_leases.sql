-- Phase 3.29: Background worker lease, ownership, and abandoned-job recovery.

alter table ingestion_jobs
  add column if not exists worker_id text,
  add column if not exists lease_expires_at timestamptz,
  add column if not exists heartbeat_at timestamptz;

create index if not exists ingestion_jobs_lease_idx
  on ingestion_jobs (status, lease_expires_at)
  where status = 'processing';
