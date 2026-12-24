-- Phase 3C: product information management.
--
-- Three additions, deliberately small:
--
--   1. Manual overrides keep the evidence link. A human editing a canonical value
--      must not delete the source claim or the attribute's original locator, so the
--      canonical value records that it was typed by hand while `source_id`,
--      `raw_value` and `source_context` remain untouched.
--   2. A hierarchical category taxonomy with per-category attribute definitions and
--      reusable attribute templates. `scheme`/`external_code` leave room for a
--      licensed ETIM (or other) dataset without inventing codes.
--   3. A durable merge ledger. Product merge deletes the duplicate row after moving
--      its evidence, so the ledger keeps the identifiers and counts for audit.
--
-- Nothing is merged automatically and no category is inferred from a product name.

-- ---------------------------------------------------------------------------
-- 1. Manual overrides
-- ---------------------------------------------------------------------------
alter table product_attributes add column if not exists value_source text not null default 'evidence';
alter table product_attributes add column if not exists manual_value text;
alter table product_attributes add column if not exists manual_edited_by uuid references users(id) on delete set null;
alter table product_attributes add column if not exists manual_edited_at timestamptz;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'product_attributes_value_source_check') then
    alter table product_attributes
      add constraint product_attributes_value_source_check check (value_source in ('evidence', 'manual'));
  end if;
end $$;

create index if not exists product_attributes_manual_idx
  on product_attributes (organization_id, product_id) where value_source = 'manual';

-- ---------------------------------------------------------------------------
-- 2. Category taxonomy, templates and category attributes
-- ---------------------------------------------------------------------------
create table if not exists attribute_templates (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  name text not null,
  description text,
  attributes jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint attribute_templates_name_check check (btrim(name) <> '')
);
create unique index if not exists attribute_templates_org_name_idx
  on attribute_templates (organization_id, lower(name));

create table if not exists product_categories (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  parent_id uuid references product_categories(id) on delete restrict,
  name text not null,
  description text,
  scheme text not null default 'custom',
  external_code text,
  template_id uuid references attribute_templates(id) on delete set null,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint product_categories_scheme_check check (scheme in ('custom', 'etim', 'other')),
  constraint product_categories_name_check check (btrim(name) <> '')
);
create index if not exists product_categories_org_parent_idx
  on product_categories (organization_id, parent_id, sort_order, name);
create unique index if not exists product_categories_sibling_name_idx
  on product_categories (
    organization_id,
    coalesce(parent_id, '00000000-0000-0000-0000-000000000000'::uuid),
    lower(name)
  );

create table if not exists category_attributes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  category_id uuid not null references product_categories(id) on delete cascade,
  key text not null,
  label text not null,
  data_type text not null default 'string' check (data_type in ('string', 'number', 'boolean', 'enum')),
  unit text,
  required boolean not null default false,
  enum_values jsonb not null default '[]'::jsonb,
  help_text text,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint category_attributes_key_check check (key ~ '^[a-z][a-z0-9_]{1,79}$'),
  constraint category_attributes_label_check check (btrim(label) <> '')
);
create unique index if not exists category_attributes_category_key_idx
  on category_attributes (category_id, lower(key));
create index if not exists category_attributes_org_idx
  on category_attributes (organization_id, category_id, sort_order);

alter table products add column if not exists category_id uuid references product_categories(id) on delete set null;
create index if not exists products_category_id_idx
  on products (organization_id, category_id);

-- ---------------------------------------------------------------------------
-- 3. Merge ledger
-- ---------------------------------------------------------------------------
create table if not exists product_merge_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references catalogue_projects(id) on delete cascade,
  canonical_product_id uuid not null references products(id) on delete cascade,
  canonical_sku text not null,
  merged_product_id uuid not null,
  merged_sku text not null,
  merged_name text not null,
  moved_claims integer not null default 0,
  moved_attributes integer not null default 0,
  conflict_claims integer not null default 0,
  performed_by uuid references users(id) on delete set null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists product_merge_events_org_idx
  on product_merge_events (organization_id, created_at desc);
create index if not exists product_merge_events_canonical_idx
  on product_merge_events (canonical_product_id, created_at desc);

-- ---------------------------------------------------------------------------
-- 4. Backfill existing flat categories
--
-- Only the categories manufacturers already typed are promoted. No hierarchy is
-- invented; every backfilled category is a root node and product.category stays as
-- the manufacturer's text.
-- ---------------------------------------------------------------------------
insert into product_categories (organization_id, name)
select distinct p.organization_id, btrim(p.category)
  from products p
 where p.category is not null and btrim(p.category) <> ''
on conflict do nothing;

update products p
   set category_id = c.id
  from product_categories c
 where p.category_id is null
   and c.organization_id = p.organization_id
   and c.parent_id is null
   and lower(c.name) = lower(btrim(p.category));

-- ---------------------------------------------------------------------------
-- 5. Updated-at triggers
-- ---------------------------------------------------------------------------
drop trigger if exists product_categories_set_updated_at on product_categories;
create trigger product_categories_set_updated_at
  before update on product_categories
  for each row execute function set_updated_at();

drop trigger if exists category_attributes_set_updated_at on category_attributes;
create trigger category_attributes_set_updated_at
  before update on category_attributes
  for each row execute function set_updated_at();

drop trigger if exists attribute_templates_set_updated_at on attribute_templates;
create trigger attribute_templates_set_updated_at
  before update on attribute_templates
  for each row execute function set_updated_at();

-- ---------------------------------------------------------------------------
-- 6. Row Level Security for the new tables
--
-- Matches the defence-in-depth policies applied to the core tables in 0001. The API
-- always filters by organization_id; this protects the tables if a request ever runs
-- with the authenticated user's JWT against Supabase.
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['attribute_templates', 'product_categories', 'category_attributes', 'product_merge_events']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists %I_tenant_access on %I', t, t);
    execute format(
      'create policy %I_tenant_access on %I using (is_org_member(organization_id)) with check (is_org_member(organization_id))',
      t, t
    );
  end loop;
end;
$$;
