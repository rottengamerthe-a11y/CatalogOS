-- Phase 2.15.1 + 2.15.1.2: Additive 1:1 physical row outcome persistence,
-- normalized 1:N row-to-product provenance, and DB-generated monotonic job revision
-- for concurrency-safe ownership.

create sequence if not exists ingestion_job_revision_seq;

alter table ingestion_jobs
  add column if not exists job_revision bigint not null default nextval('ingestion_job_revision_seq');

create table if not exists extraction_row_outcomes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references catalogue_projects(id) on delete cascade,
  file_id uuid not null references uploaded_files(id) on delete cascade,
  job_id uuid references ingestion_jobs(id) on delete set null,
  job_revision bigint not null default 0,
  product_id uuid references products(id) on delete set null,
  extractor_version text not null,
  row_content_hash text not null,
  table_id text not null,
  section_id text not null,
  row_id text not null,
  row_index integer not null,
  page integer not null,
  route text not null check (route in ('MODULE_A_LINEAR', 'MODULE_B_MATRIX', 'PASSTHROUGH_ONLY', 'MIXED_FAIL_CLOSED')),
  disposition text not null check (
    disposition in (
      'ACCEPTED_ENTITY_ANCHOR',
      'ACCEPTED_LINEAR_CONTINUATION',
      'ACCEPTED_MATRIX_VARIANT',
      'PROVISIONAL_SKU_LESS',
      'REJECTED',
      'UNRESOLVED',
      'CONFLICT'
    )
  ),
  attribution text not null check (attribution in ('MODULE_A', 'MODULE_B', 'ORCHESTRATOR')),
  reason_code text not null,
  explicit_skus jsonb not null default '[]'::jsonb,
  raw_cells jsonb not null default '[]'::jsonb,
  provenance jsonb not null default '{}'::jsonb,
  job_started_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, file_id, row_id)
);

create index if not exists extraction_row_outcomes_file_idx
  on extraction_row_outcomes (organization_id, file_id, job_id);

create index if not exists extraction_row_outcomes_product_idx
  on extraction_row_outcomes (organization_id, product_id);

alter table extraction_row_outcomes enable row level security;

drop policy if exists extraction_row_outcomes_tenant_access on extraction_row_outcomes;
create policy extraction_row_outcomes_tenant_access on extraction_row_outcomes
  using (is_org_member(organization_id))
  with check (is_org_member(organization_id));

-- Normalized 1:N mapping from one physical row outcome to all persisted matrix/entity products
create table if not exists extraction_row_outcome_products (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  file_id uuid not null references uploaded_files(id) on delete cascade,
  row_outcome_id uuid not null references extraction_row_outcomes(id) on delete cascade,
  product_id uuid not null references products(id) on delete cascade,
  explicit_sku text,
  job_id uuid references ingestion_jobs(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (organization_id, row_outcome_id, product_id)
);

create index if not exists extraction_row_outcome_products_outcome_idx
  on extraction_row_outcome_products (organization_id, row_outcome_id);

create index if not exists extraction_row_outcome_products_product_idx
  on extraction_row_outcome_products (organization_id, product_id);

alter table extraction_row_outcome_products enable row level security;

drop policy if exists extraction_row_outcome_products_tenant_access on extraction_row_outcome_products;
create policy extraction_row_outcome_products_tenant_access on extraction_row_outcome_products
  using (is_org_member(organization_id))
  with check (is_org_member(organization_id));
