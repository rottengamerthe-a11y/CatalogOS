-- Single-use, expiring, account-bound invitations.
--
-- The API stores only a SHA-256 hash of the invitation token. Acceptance claims the
-- row atomically (accepted_at), so a token can be used exactly once. The row records
-- the invited email and role; acceptance refuses a token whose account email or
-- membership role no longer matches. Existing accounts with a password never receive
-- an invitation token, so this table cannot be used to reset a live password.
--
-- Additive only: no existing table or row is modified.

create table if not exists invitations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  email text not null,
  role text not null check (role in ('admin', 'editor', 'reviewer')),
  token_hash text not null unique,
  expires_at timestamptz not null,
  accepted_at timestamptz,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists invitations_token_idx on invitations (token_hash);
create index if not exists invitations_org_email_idx on invitations (organization_id, lower(email));
create index if not exists invitations_pending_idx on invitations (organization_id, user_id)
  where accepted_at is null;

alter table invitations enable row level security;

drop policy if exists invitations_tenant_access on invitations;
create policy invitations_tenant_access on invitations
  using (is_org_member(organization_id))
  with check (is_org_member(organization_id));
