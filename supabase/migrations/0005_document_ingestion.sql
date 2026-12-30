-- Phase 3A: manufacturer document ingestion.
--
-- Documents keep their content-detected format and parsed metadata on the file row.
-- Ingestion jobs use the Phase 3A lifecycle: queued -> processing -> completed/failed.
-- Export jobs intentionally keep the legacy job states.

alter table uploaded_files add column if not exists format text;
alter table uploaded_files add column if not exists metadata jsonb not null default '{}'::jsonb;

-- Backfill the format for historical rows that use one of the supported extensions.
update uploaded_files
   set format = lower(substring(file_name from '\.([^.]+)$'))
 where format is null
   and lower(substring(file_name from '\.([^.]+)$')) in ('pdf', 'xlsx', 'xls', 'csv');

do $$
begin
  if not exists (
    select 1
      from pg_constraint
     where conname = 'uploaded_files_format_check'
       and conrelid = 'uploaded_files'::regclass
       and contype = 'c'
  ) then
    alter table uploaded_files
      add constraint uploaded_files_format_check
      check (format is null or format in ('pdf', 'xlsx', 'xls', 'csv'));
  end if;
end $$;

-- Drop the legacy ingestion status constraint before translating existing rows.
alter table ingestion_jobs drop constraint if exists ingestion_jobs_status_check;

update ingestion_jobs set status = 'processing' where status = 'running';
update ingestion_jobs set status = 'completed' where status = 'succeeded';
update ingestion_jobs set status = 'failed' where status = 'cancelled';

-- Only one active job may exist per file. Superseded active duplicates are retained
-- as failed history rather than deleted.
with ranked as (
  select id,
         row_number() over (partition by file_id order by created_at desc, id desc) as rn
    from ingestion_jobs
   where status in ('queued', 'processing')
)
update ingestion_jobs j
   set status = 'failed',
       error = coalesce(j.error, 'Superseded by a newer ingestion job'),
       finished_at = coalesce(j.finished_at, now())
  from ranked r
 where j.id = r.id
   and r.rn > 1;

alter table ingestion_jobs
  add constraint ingestion_jobs_status_check
  check (status in ('queued', 'processing', 'completed', 'failed'));

create unique index if not exists ingestion_jobs_one_active_file_idx
  on ingestion_jobs (file_id)
  where status in ('queued', 'processing');

create index if not exists uploaded_files_org_checksum_idx
  on uploaded_files (organization_id, checksum);
