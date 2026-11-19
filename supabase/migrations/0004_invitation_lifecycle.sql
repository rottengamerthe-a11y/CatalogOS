-- Phase 2B-1: invitation lifecycle and email-keyed invitations.
--
-- Invitations no longer require a pre-created user row. The normalized invited
-- email is the identity key until acceptance; user and membership rows are only
-- created by the acceptance transaction. revoked_at makes resend/revoke explicit
-- instead of overloading accepted_at. Invitation history is preserved: duplicate
-- live rows are revoked, never deleted.

alter table invitations alter column user_id drop not null;

-- Record whether revoked_at already exists before adding it. The orphan cleanup below
-- is only valid for the one-time legacy migration: after 0004, an invitation for an
-- existing account legitimately has a non-null user_id before acceptance, so re-running
-- the cleanup would revoke valid invitations. A session-level flag makes the data
-- cleanup a no-op on a re-run while the DDL below stays idempotent.
do $$
begin
  if not exists (
    select 1
      from information_schema.columns
     where table_schema = 'public'
       and table_name = 'invitations'
       and column_name = 'revoked_at'
  ) then
    perform set_config('catalogos.invitation_legacy_cleanup', 'on', false);
  end if;
end $$;

alter table invitations add column if not exists revoked_at timestamptz;

-- Keep invitation history if an account is ever deleted. The original constraint
-- cascaded, which would silently erase audit-relevant invitation rows.
alter table invitations drop constraint if exists invitations_user_id_fkey;
alter table invitations add constraint invitations_user_id_fkey
  foreign key (user_id) references users(id) on delete set null;

-- Collapse pre-existing duplicate live invitations. Prefer a row that is still
-- unexpired; within that group the newest row stays live. Older/expired duplicates
-- are revoked, never deleted, so invitation history is preserved.
with ranked as (
  select id,
         row_number() over (
           partition by organization_id, lower(email)
           order by (expires_at > now()) desc, created_at desc, id desc
         ) as rn
    from invitations
   where accepted_at is null
     and revoked_at is null
)
update invitations i
   set revoked_at = now()
  from ranked r
 where i.id = r.id
   and r.rn > 1;

-- Revoke orphaned legacy invitations before the pending index is created. The
-- previous invitation flow created the membership at issuance time; a removed
-- member could therefore still hold a live token. The new acceptance flow creates
-- a membership when none exists, so leaving these rows live would let a removed
-- user rejoin with their old token. A non-null user_id on a legacy row implied a
-- membership at issuance, so revoking live rows whose user is no longer a member
-- is precise. History is retained (revoked_at), and accepted_at stays null.
--
-- This runs only when revoked_at did not exist before this migration. After 0004,
-- a non-null user_id can legitimately describe an invited existing account that is
-- not yet a member, so a repeat execution must not treat those rows as orphans.
do $$
begin
  if current_setting('catalogos.invitation_legacy_cleanup', true) = 'on' then
    update invitations i
       set revoked_at = now()
     where i.accepted_at is null
       and i.revoked_at is null
       and i.user_id is not null
       and not exists (
         select 1
           from organization_members m
          where m.organization_id = i.organization_id
            and m.user_id = i.user_id
       );
  end if;
end $$;

-- At most one unaccepted, unrevoked invitation per organization and email.
-- Expiry is enforced by the acceptance query rather than the index predicate
-- because now() is not immutable.
create unique index if not exists invitations_pending_org_email_idx
  on invitations (organization_id, lower(email))
  where accepted_at is null and revoked_at is null;

-- Organization-scoped pending-invitation lookups and expiry housekeeping.
create index if not exists invitations_org_created_idx
  on invitations (organization_id, created_at desc);

create index if not exists invitations_pending_expiry_idx
  on invitations (expires_at)
  where accepted_at is null and revoked_at is null;

-- New invitations must expire after they were created. NOT VALID leaves any
-- historical row untouched while enforcing the invariant for future writes.
do $$
begin
  if not exists (
    select 1
      from pg_constraint
     where conname = 'invitations_expiry_after_creation'
       and conrelid = 'invitations'::regclass
       and contype = 'c'
  ) then
    alter table invitations
      add constraint invitations_expiry_after_creation
      check (expires_at > created_at) not valid;
  end if;
end $$;

-- Do not leak the one-time cleanup flag to later statements on a pooled connection.
do $$
begin
  perform set_config('catalogos.invitation_legacy_cleanup', '', false);
end $$;
