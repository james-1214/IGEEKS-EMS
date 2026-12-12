-- =====================================================================
-- OPTIONAL clean-up: remove the unused OTP table.
-- Run only after migration_auth_replacement.sql AND the new `api` function have been live for a while.
-- The new code never reads or writes `otps`. Check first:
--   select count(*) from otps;      -- stale rows from the OTP era, safe to discard
-- This is irreversible. Take a backup if in doubt. Also drops the old, never-used `sessions` table,
-- which only the very first version of the project created.
-- =====================================================================
drop table if exists otps;
drop table if exists sessions;
