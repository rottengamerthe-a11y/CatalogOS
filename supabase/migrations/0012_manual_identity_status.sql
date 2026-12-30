alter table products drop constraint if exists products_name_resolution_status_check;
alter table products add constraint products_name_resolution_status_check
  check (name_resolution_status in ('source_name', 'family_fallback', 'placeholder_sku', 'manual'));
