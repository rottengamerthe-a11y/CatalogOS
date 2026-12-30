# Phase 2B-1 deployment and rollback runbook

This document covers the invitation lifecycle migration (`0004_invitation_lifecycle.sql`)
and the code that depends on it.

## Release status of migration 0004

At the time of writing, `0004_invitation_lifecycle.sql` is an uncommitted, untracked
working-tree file. It is absent from Git history and from the tracked migration set, and
the workspace has no local PGlite data directory or `DATABASE_URL`. Treat it as
**unreleased**. If your organisation has already applied it to any shared environment,
do not edit it further: add a new forward migration instead.

## Coordinated deployment requirement (no mixed versions)

`revoked_at` is a new revocation signal. API versions from before Phase 2B-1 do not
read it, so during a mixed-version rollout an old instance can still accept a token that
a new instance has just revoked. Do **not** run old and new API instances at the same
time while resend/revoke is in use.

Required sequence:

1. Announce a short maintenance window and stop sending traffic to the API.
2. Stop **all** old API instances. Do not leave one idle instance running behind a load
   balancer or supervisor.
3. Back up the database (at minimum the `invitations`, `organization_members`,
   `users`, `organizations`, `subscriptions` and `audit_logs` tables).
4. Start one new API instance (or run the application migration path) so `migrate()`
   applies `0004`. Migrations run under a PostgreSQL advisory transaction lock.
5. Verify the migration: no pending invitation has both `accepted_at is null` and
   `revoked_at is null` for a legacy `user_id` that is not a member of the organization.
6. Start the remaining new API instances only after step 5 succeeds.
7. Enable resend/revoke in the UI or client only after every instance is running the new
   version.

Do not dual-write `accepted_at` as a revocation signal. `accepted_at` must continue to
mean "accepted". Use a supervised, stop-the-world rollout instead.

### Why a rolling deploy is unsafe

- Old acceptance does not filter `revoked_at`; a revoked legacy invitation can still be
  accepted by an old instance.
- New email-keyed invitations have `user_id = null`; old acceptance joins users on
  `user_id` and cannot process them, so invitees would get inconsistent results
  depending on which instance served them.
- Old issuance creates memberships immediately; new issuance does not. Mixed versions
  therefore disagree about when a seat is consumed.

## Migration ordering guarantees

`0004` performs, in order:

1. Add `revoked_at`, make `user_id` nullable, and change the user FK to
   `on delete set null`.
2. Revoke duplicate live invitations (keep an unexpired row first, then the newest).
3. Revoke orphaned legacy invitations: live, unaccepted rows with a non-null `user_id`
   whose user is not a member of that organization. History is preserved; these rows are
   revoked, never marked accepted and never deleted.
4. Create the partial unique pending index and the pending-expiry/organization indexes.
5. Add the `expires_at > created_at` check as `NOT VALID`.

Steps 2 and 3 run before the indexes, so the indexes are created against an already
consistent set of live rows. Step 3 is a one-time legacy cleanup: it runs only when
`revoked_at` did not exist before this migration. Once the column exists, a repeated
execution skips the orphan update, because afterwards a non-null `user_id` can
legitimately describe an invited existing account that is not a member yet. The flag is
held in a session-level setting and cleared at the end of the file, so run `0004`
through the migration runner (or one session) rather than splitting its statements
across connections.

The migration runner takes `pg_advisory_xact_lock(hashtext('catalogos:migrations'))`
inside the same transaction as each migration and re-checks `_migrations` under that
lock. PGlite supports this function (verified against the bundled version); on PGlite
the single connection already serializes migrations, so the lock is redundant but
harmless. Index creation is intentionally transactional and non-concurrent; do not add
`CREATE INDEX CONCURRENTLY` inside this migration runner.

## Rollback and recovery

There is no destructive down migration. Downgrading is a deliberate operation, not a
one-line revert.

- **Code rollback after `0004` was applied:** old code ignores `revoked_at` and cannot
  accept new email-keyed invitations (`user_id = null`). Do not run old code against a
  migrated database. Roll forward to a fixed new version, or restore the pre-migration
  backup and then deploy old code.
- **Restoring `user_id NOT NULL`:** null `user_id` rows are legitimate after this
  release (email-keyed pending invitations and invitations retained after account
  deletion). Restoring `NOT NULL` requires deliberately deleting or backfilling those
  rows first. Do not delete invitation history to satisfy the constraint; archive it or
  leave the column nullable.
- **Dropping `revoked_at`:** loses the distinction between revoked and accepted history.
  Back up the table before dropping it, and prefer leaving the column in place.
- **Restoring `ON DELETE CASCADE`:** do not do this casually. It would delete invitation
  history when an account is deleted, which is the behaviour this release removed.
- **Recovery after a mixed-version incident:** stop the old instances immediately,
  disable resend/revoke until all instances are new, audit `invitations` for tokens that
  were accepted after a revoke, and remove any membership that was re-created from a
  revoked invitation. Rotate any token that may have been used.

## Seat enforcement and subscriptions

Seat checks fail closed: a missing `subscriptions` row rejects invitation issuance and
acceptance instead of silently disabling the cap. Subscription/seat mutations must take
`SELECT id FROM organizations WHERE id = $1 FOR UPDATE` before changing `subscriptions`,
matching the lock order used by issuance, acceptance and member management.

## Acceptance rate limits

`POST /api/auth/accept-invite` has a route-level per-IP limit (10 requests/minute in
production) and an in-process per-token limit (5 requests/minute). The in-process limit
is per API instance; it does not replace a shared edge/WAF rate limit. Both limits are
intentional because the endpoint can perform scrypt verification for credential-based
acceptance.

## Verification checklist

- Migration on a fresh database: `0001`–`0004` apply and `_migrations` records them.
- Migration on a populated pre-0004 database: duplicate cleanup keeps the correct live
  row, orphaned legacy invitations are revoked, legitimate pending invitations and
  accepted history survive.
- After migration, a removed member using their old token receives the generic invalid
  invitation response and no membership is created.
- Resend/revoke makes the previous token unusable on every running instance.
- The Phase 1 authorization and Phase 2A export tests still pass.
