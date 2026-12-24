-- Phase 3.41: Separate automatic expired-lease recovery attempts from manual
-- user-triggered retries while preserving `attempts` for API/UI compatibility.

alter table ingestion_jobs
  add column if not exists recovery_attempts integer not null default 0,
  add column if not exists manual_retry_attempts integer not null default 0;

alter table ingestion_jobs
  drop constraint if exists ingestion_jobs_recovery_attempts_nonneg,
  add constraint ingestion_jobs_recovery_attempts_nonneg check (recovery_attempts >= 0);

alter table ingestion_jobs
  drop constraint if exists ingestion_jobs_manual_retry_attempts_nonneg,
  add constraint ingestion_jobs_manual_retry_attempts_nonneg check (manual_retry_attempts >= 0);

-- Historical `attempts` combined manual retries and automatic recoveries and
-- cannot be reliably split retroactively. Conservatively backfill
-- `recovery_attempts` only for active `processing` jobs so in-flight poison
-- pills do not gain extra recovery budget across deployment, while leaving
-- terminal/queued historical rows at 0 so users are not penalized on future
-- recoveries after manual retries.
update ingestion_jobs
   set recovery_attempts = greatest(attempts, 0)
 where status = 'processing'
   and recovery_attempts = 0
   and attempts > 0;
