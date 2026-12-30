-- CatalogOS core schema.
-- Targets PostgreSQL 15+. Applied to Supabase (with auth.uid() available) or to a plain
-- Postgres instance for local development.
--
-- Tenant isolation is enforced twice:
--   1. Row Level Security policies below (defence in depth, used when the API runs
--      with the authenticated user's JWT against Supabase).
--   2. Every data-access query in apps/api filters by organization_id.

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  password_hash text,
  full_name text not null,
  is_internal boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists users_email_lower_idx on users (lower(email));

create table if not exists organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  industry text,
  product_category text,
  country text,
  unit_system text not null default 'metric' check (unit_system in ('metric', 'imperial')),
  logo_url text,
  plan text not null default 'starter',
  product_limit integer not null default 500,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists organization_members (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  role text not null check (role in ('owner', 'admin', 'editor', 'reviewer')),
  created_at timestamptz not null default now(),
  unique (organization_id, user_id)
);
create index if not exists organization_members_user_idx on organization_members (user_id);

create table if not exists catalogue_projects (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  name text not null,
  description text,
  status text not null default 'active' check (status in ('active', 'archived')),
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists catalogue_projects_org_idx on catalogue_projects (organization_id, status);

create table if not exists uploaded_files (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references catalogue_projects(id) on delete cascade,
  file_name text not null,
  mime_type text not null,
  size_bytes bigint not null,
  checksum text not null,
  storage_key text not null,
  status text not null default 'uploaded' check (status in ('uploaded', 'queued', 'processing', 'processed', 'failed')),
  error_message text,
  uploaded_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists uploaded_files_project_idx on uploaded_files (organization_id, project_id, created_at desc);

create table if not exists ingestion_jobs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references catalogue_projects(id) on delete cascade,
  file_id uuid not null references uploaded_files(id) on delete cascade,
  status text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  stage text not null default 'queued',
  progress integer not null default 0,
  error text,
  stats jsonb not null default '{}'::jsonb,
  attempts integer not null default 0,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists ingestion_jobs_project_idx on ingestion_jobs (organization_id, project_id, created_at desc);
create index if not exists ingestion_jobs_status_idx on ingestion_jobs (status, created_at);

create table if not exists products (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references catalogue_projects(id) on delete cascade,
  sku text not null,
  name text not null,
  description text,
  brand text,
  category text,
  status text not null default 'extracted' check (status in ('extracted', 'needs_review', 'approved', 'rejected')),
  completeness numeric(5, 2) not null default 0,
  confidence numeric(4, 3) not null default 0,
  created_by uuid references users(id) on delete set null,
  approved_by uuid references users(id) on delete set null,
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists products_org_idx on products (organization_id, project_id, status);
create index if not exists products_sku_idx on products (organization_id, lower(sku));
create index if not exists products_name_idx on products (lower(name));

create table if not exists product_attributes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  product_id uuid not null references products(id) on delete cascade,
  key text not null,
  label text not null,
  group_name text not null default 'other',
  value text not null,
  unit text,
  data_type text not null default 'string',
  confidence numeric(4, 3) not null default 1,
  status text not null default 'extracted' check (status in ('extracted', 'suggested', 'approved', 'rejected')),
  source_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (product_id, key)
);
create index if not exists product_attributes_product_idx on product_attributes (organization_id, product_id);
create index if not exists product_attributes_key_idx on product_attributes (organization_id, key);

create table if not exists product_sources (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  product_id uuid not null references products(id) on delete cascade,
  file_id uuid not null references uploaded_files(id) on delete cascade,
  locator jsonb not null default '{}'::jsonb,
  raw_value text,
  field text,
  confidence numeric(4, 3) not null default 1,
  created_at timestamptz not null default now()
);
create index if not exists product_sources_product_idx on product_sources (organization_id, product_id);
create index if not exists product_sources_file_idx on product_sources (file_id);

create table if not exists validation_rules (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid references organizations(id) on delete cascade,
  code text not null,
  category text,
  field text,
  severity text not null check (severity in ('critical', 'warning', 'info')),
  rule_type text not null check (rule_type in ('required', 'numeric_range', 'unit', 'duplicate', 'enum', 'regex', 'length')),
  config jsonb not null default '{}'::jsonb,
  message text not null,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index if not exists validation_rules_code_idx
  on validation_rules (coalesce(organization_id, '00000000-0000-0000-0000-000000000000'::uuid), code);

create table if not exists validation_issues (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  product_id uuid not null references products(id) on delete cascade,
  rule_code text not null,
  severity text not null check (severity in ('critical', 'warning', 'info')),
  field text,
  message text not null,
  suggestion text,
  status text not null default 'open' check (status in ('open', 'approved', 'rejected', 'resolved')),
  resolved_by uuid references users(id) on delete set null,
  resolved_at timestamptz,
  source_id uuid references product_sources(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists validation_issues_product_idx on validation_issues (organization_id, product_id, status);
create index if not exists validation_issues_status_idx on validation_issues (organization_id, status, severity);

create table if not exists classification_mappings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  product_id uuid not null references products(id) on delete cascade unique,
  scheme text not null default 'ETIM',
  class_code text not null,
  class_name text not null,
  confidence numeric(4, 3) not null default 0,
  status text not null default 'suggested' check (status in ('suggested', 'approved', 'rejected')),
  attributes jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists classification_mappings_org_idx on classification_mappings (organization_id, status);

create table if not exists export_templates (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  name text not null,
  format text not null check (format in ('xlsx', 'csv', 'json')),
  mapping jsonb not null default '[]'::jsonb,
  filters jsonb not null default '{}'::jsonb,
  is_default boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists export_templates_org_idx on export_templates (organization_id);

create table if not exists export_jobs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references catalogue_projects(id) on delete cascade,
  template_id uuid references export_templates(id) on delete set null,
  format text not null check (format in ('xlsx', 'csv', 'json')),
  status text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  product_count integer not null default 0,
  error_message text,
  errors jsonb not null default '[]'::jsonb,
  storage_key text,
  error_report_key text,
  file_name text,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists export_jobs_org_idx on export_jobs (organization_id, created_at desc);

create table if not exists audit_logs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  actor_id uuid references users(id) on delete set null,
  action text not null,
  entity_type text not null,
  entity_id text,
  metadata jsonb not null default '{}'::jsonb,
  ip text,
  created_at timestamptz not null default now()
);
create index if not exists audit_logs_org_idx on audit_logs (organization_id, created_at desc);

create table if not exists onboarding_tasks (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  project_id uuid references catalogue_projects(id) on delete set null,
  title text not null,
  description text,
  status text not null default 'pending' check (status in ('pending', 'in_progress', 'blocked', 'complete')),
  assignee_id uuid references users(id) on delete set null,
  notes text,
  customer_approved boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists onboarding_tasks_org_idx on onboarding_tasks (organization_id, status);

create table if not exists subscriptions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade unique,
  plan text not null default 'starter',
  status text not null default 'trialing',
  seats integer not null default 3,
  product_limit integer not null default 500,
  current_period_end timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- updated_at maintenance
-- ---------------------------------------------------------------------------
create or replace function set_updated_at() returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

do $$
declare t text;
begin
  foreach t in array array['users', 'organizations', 'catalogue_projects', 'products', 'product_attributes',
    'classification_mappings', 'onboarding_tasks', 'subscriptions']
  loop
    execute format('drop trigger if exists %I_set_updated_at on %I', t, t);
    execute format('create trigger %I_set_updated_at before update on %I for each row execute function set_updated_at()', t, t);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------
create or replace function is_org_member(org uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from organization_members m
    where m.organization_id = org and m.user_id = auth.uid()
  );
$$;

do $$
declare t text;
begin
  foreach t in array array['organizations', 'organization_members', 'catalogue_projects', 'uploaded_files',
    'ingestion_jobs', 'products', 'product_attributes', 'product_sources', 'validation_rules',
    'validation_issues', 'classification_mappings', 'export_templates', 'export_jobs', 'audit_logs',
    'onboarding_tasks', 'subscriptions']
  loop
    execute format('alter table %I enable row level security', t);
  end loop;
end;
$$;

drop policy if exists organizations_member_access on organizations;
create policy organizations_member_access on organizations
  using (id in (select organization_id from organization_members where user_id = auth.uid()));

drop policy if exists organization_members_access on organization_members;
create policy organization_members_access on organization_members
  using (organization_id in (select organization_id from organization_members m where m.user_id = auth.uid()));

drop policy if exists users_self_access on users;
create policy users_self_access on users using (id = auth.uid());

do $$
declare t text;
begin
  foreach t in array array['catalogue_projects', 'uploaded_files', 'ingestion_jobs', 'products',
    'product_attributes', 'product_sources', 'validation_issues', 'classification_mappings',
    'export_templates', 'export_jobs', 'audit_logs', 'onboarding_tasks', 'subscriptions']
  loop
    execute format('drop policy if exists %I_tenant_access on %I', t, t);
    execute format(
      'create policy %I_tenant_access on %I using (is_org_member(organization_id)) with check (is_org_member(organization_id))',
      t, t
    );
  end loop;
end;
$$;

drop policy if exists validation_rules_access on validation_rules;
create policy validation_rules_access on validation_rules
  using (organization_id is null or is_org_member(organization_id))
  with check (organization_id is null or is_org_member(organization_id));
