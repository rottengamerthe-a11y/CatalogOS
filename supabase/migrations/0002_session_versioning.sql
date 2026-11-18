-- Session revocation.
--
-- Each JWT carries the user's session_version as the `sv` claim. The API compares it
-- with users.session_version on every authenticated request. Incrementing the column
-- invalidates every token issued for that user before the change (used for logout,
-- role changes and membership removal).

alter table users add column if not exists session_version integer not null default 0;
