-- Phase 2.17-R2-C.1: Persistence Integrity (condition-scoped attributes,
-- idempotent source claims, provisional empty-SKU keys, and durable batch checkpoints).

-- 1. Empty-SKU provisional product idempotency (BLK-03)
alter table products
  add column if not exists provisional_key text;

create unique index if not exists products_provisional_key_idx
  on products (organization_id, provisional_key)
  where provisional_key is not null;

-- 2. Condition-scoped product_attributes identity
alter table product_attributes
  add column if not exists conditions jsonb,
  add column if not exists condition_signature text not null default '';

alter table product_attributes
  drop constraint if exists product_attributes_product_id_key_key;

create unique index if not exists product_attributes_product_key_cond_idx
  on product_attributes (product_id, key, condition_signature);

-- 3. Idempotent source-claim identity (BLK-01 & BLK-02)
alter table product_sources
  add column if not exists condition_signature text not null default '',
  add column if not exists claim_signature text;

create unique index if not exists product_sources_claim_sig_idx
  on product_sources (organization_id, product_id, file_id, claim_signature)
  where claim_signature is not null;

-- 4. Durable batch checkpoints on ingestion_jobs (BLK-04 & BLK-05)
alter table ingestion_jobs
  add column if not exists batch_cursor integer not null default 0,
  add column if not exists total_batches integer not null default 0;
