-- Phase 3.12: Additive product identity separation
-- Separates source-grounded product family/series context and name resolution status
-- from taxonomy categories (`category`, `category_id`) without modifying existing columns.

alter table products add column if not exists product_family text;
alter table products add column if not exists name_resolution_status text not null default 'source_name';

alter table products drop constraint if exists products_name_resolution_status_check;
alter table products add constraint products_name_resolution_status_check
  check (name_resolution_status in ('source_name', 'family_fallback', 'placeholder_sku'));
