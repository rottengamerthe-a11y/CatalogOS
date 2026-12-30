-- Phase 2.15.7.4: File-level provenance on validation_issues, database-enforced
-- cross-row tenant integrity, review-history-preserving file deletion, and
-- concurrency-safe atomic deduplication for open warnings.

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'uploaded_files_org_id_uniq'
       and conrelid = 'uploaded_files'::regclass
  ) then
    alter table uploaded_files
      add constraint uploaded_files_org_id_uniq unique (organization_id, id);
  end if;

  if not exists (
    select 1 from pg_constraint
     where conname = 'products_org_id_uniq'
       and conrelid = 'products'::regclass
  ) then
    alter table products
      add constraint products_org_id_uniq unique (organization_id, id);
  end if;
end $$;

alter table validation_issues
  add column if not exists file_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'validation_issues_org_product_fk'
       and conrelid = 'validation_issues'::regclass
  ) then
    alter table validation_issues
      add constraint validation_issues_org_product_fk
      foreign key (organization_id, product_id)
      references products (organization_id, id)
      on delete cascade;
  end if;

  if not exists (
    select 1 from pg_constraint
     where conname = 'validation_issues_org_file_fk'
       and conrelid = 'validation_issues'::regclass
  ) then
    alter table validation_issues
      add constraint validation_issues_org_file_fk
      foreign key (organization_id, file_id)
      references uploaded_files (organization_id, id)
      on delete set null (file_id);
  end if;
end $$;

-- Backfill file_id ONLY when source_id unambiguously identifies a matching
-- product_sources row for the same organization and product.
update validation_issues i
   set file_id = s.file_id
  from product_sources s
 where i.source_id = s.id
   and i.organization_id = s.organization_id
   and i.product_id = s.product_id
   and i.file_id is null;

-- Remove any pre-existing duplicate open issues before creating the partial unique index.
delete from validation_issues
 where id in (
   select id from (
     select id,
            row_number() over (
              partition by organization_id, product_id, rule_code, coalesce(field, ''), coalesce(file_id, '00000000-0000-0000-0000-000000000000'::uuid), md5(message)
              order by created_at asc, id asc
            ) as rn
       from validation_issues
      where status = 'open'
   ) ranked
   where rn > 1
 );

create index if not exists validation_issues_file_idx
  on validation_issues (organization_id, product_id, file_id, rule_code, status);

create unique index if not exists validation_issues_open_dedup_idx
  on validation_issues (
    organization_id,
    product_id,
    rule_code,
    coalesce(field, ''),
    coalesce(file_id, '00000000-0000-0000-0000-000000000000'::uuid),
    md5(message)
  )
  where status = 'open';
