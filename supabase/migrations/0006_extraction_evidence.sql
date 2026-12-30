-- Phase 3B: evidence-backed product extraction.
--
-- `product_sources` already records where a value came from. Phase 3B turns each
-- row into a full claim: the manufacturer's raw value, CatalogOS's normalised value,
-- the surrounding source text, the extraction method/provider, and a review state.
-- `product_attributes` keeps the canonical value but records the evidence state of
-- that value so review queues and exports can distinguish verified data from
-- machine-interpreted data.
--
-- Claims are additive: competing values from different documents are retained rather
-- than overwritten. Human review changes the claim state; it never deletes evidence.

alter table product_sources add column if not exists normalized_value text;
alter table product_sources add column if not exists unit text;
alter table product_sources add column if not exists field_label text;
alter table product_sources add column if not exists source_context text;
alter table product_sources add column if not exists extraction_method text not null default 'deterministic';
alter table product_sources add column if not exists provider text;
alter table product_sources add column if not exists evidence_status text not null default 'unverified';
alter table product_sources add column if not exists job_id uuid references ingestion_jobs(id) on delete set null;
alter table product_sources add column if not exists reviewed_by uuid references users(id) on delete set null;
alter table product_sources add column if not exists reviewed_at timestamptz;
alter table product_sources add column if not exists updated_at timestamptz not null default now();

alter table product_attributes add column if not exists raw_value text;
alter table product_attributes add column if not exists source_context text;
alter table product_attributes add column if not exists extraction_method text not null default 'deterministic';
alter table product_attributes add column if not exists provider text;
alter table product_attributes add column if not exists evidence_status text not null default 'unverified';

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'product_sources_evidence_status_check'
       and conrelid = 'product_sources'::regclass
       and contype = 'c'
  ) then
    alter table product_sources
      add constraint product_sources_evidence_status_check
      check (evidence_status in ('verified', 'unverified', 'conflict', 'approved', 'rejected'));
  end if;

  if not exists (
    select 1 from pg_constraint
     where conname = 'product_sources_extraction_method_check'
       and conrelid = 'product_sources'::regclass
       and contype = 'c'
  ) then
    alter table product_sources
      add constraint product_sources_extraction_method_check
      check (extraction_method in ('deterministic', 'ai', 'manual'));
  end if;

  if not exists (
    select 1 from pg_constraint
     where conname = 'product_attributes_evidence_status_check'
       and conrelid = 'product_attributes'::regclass
       and contype = 'c'
  ) then
    alter table product_attributes
      add constraint product_attributes_evidence_status_check
      check (evidence_status in ('verified', 'unverified', 'conflict', 'approved', 'rejected'));
  end if;

  if not exists (
    select 1 from pg_constraint
     where conname = 'product_attributes_extraction_method_check'
       and conrelid = 'product_attributes'::regclass
       and contype = 'c'
  ) then
    alter table product_attributes
      add constraint product_attributes_extraction_method_check
      check (extraction_method in ('deterministic', 'ai', 'manual'));
  end if;
end $$;

-- Historical claims were deterministic reads. Recover the normalised value from the
-- attribute that currently points at the claim, and only mark a claim verified when
-- it has both a raw value and a real locator. Nothing is invented.
update product_sources s
   set normalized_value = coalesce(s.normalized_value, a.value),
       unit = coalesce(s.unit, a.unit),
       field_label = coalesce(s.field_label, a.label)
  from product_attributes a
 where a.source_id = s.id;

update product_attributes a
   set raw_value = coalesce(a.raw_value, s.raw_value),
       source_context = coalesce(a.source_context, s.source_context),
       extraction_method = coalesce(nullif(a.extraction_method, ''), s.extraction_method, 'deterministic'),
       provider = coalesce(a.provider, s.provider),
       evidence_status = case
         when a.source_id is null then 'unverified'
         else 'verified'
       end
  from product_sources s
 where s.id = a.source_id;

update product_sources
   set evidence_status = 'verified'
 where evidence_status = 'unverified'
   and raw_value is not null
   and locator <> '{}'::jsonb;

create index if not exists product_sources_product_field_idx
  on product_sources (organization_id, product_id, field);
create index if not exists product_sources_evidence_idx
  on product_sources (organization_id, evidence_status);
create index if not exists product_sources_job_idx
  on product_sources (job_id);
create index if not exists product_attributes_evidence_idx
  on product_attributes (organization_id, product_id, evidence_status);

drop trigger if exists product_sources_set_updated_at on product_sources;
create trigger product_sources_set_updated_at
  before update on product_sources
  for each row execute function set_updated_at();
