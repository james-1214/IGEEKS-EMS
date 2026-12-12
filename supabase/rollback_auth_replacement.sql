-- =====================================================================
-- Rollback for migration_auth_replacement.sql
-- Run ONLY after you have redeployed the previous `api` function (see DEPLOYMENT.md, section 9).
-- Student rows, attempts, exams and questions are never touched by this file.
--
-- READ FIRST
--   * Section A restores browser access to the whole students table (undoes the column privilege change).
--   * Section B is OPTIONAL and DESTRUCTIVE: it deletes the administrator audit trail. Export it first.
--   * Section C is OPTIONAL: students who registered or changed their password after the migration hold a
--     hash in the new format that the OLD api function cannot verify. Nulling it makes them go through
--     the old e-mail OTP + set-password flow again. Students with an OTP-era hash are not affected.
-- =====================================================================

-- A. Restore the original table-level read privilege for signed-in users (RLS still limits it to admins)
grant select on students to authenticated;

-- B. (optional, destructive) audit history -- export first:
--    \copy (select * from admin_audit_log order by id) to 'admin_audit_log_backup.csv' csv header
-- drop table if exists admin_audit_log;

-- C. (optional) let post-migration accounts re-enrol through the old OTP flow
-- update students set password_hash = null, password_salt = null
--  where password_hash like 'pbkdf2-sha256$%';

-- D. Remove objects that only the new API uses
drop function if exists admin_reset_student_password(uuid,text,text,text,text);
drop function if exists auth_set_password(text,text);
drop function if exists auth_record_login_failure(text,int,int);
drop function if exists auth_rate_hit(text,int,int);
drop function if exists auth_cleanup();
drop table if exists auth_rate_limits;
drop table if exists app_sessions;
drop index if exists students_usn_uq;
alter table students drop constraint if exists students_email_canonical;

-- E. New student columns. Dropping them loses only reset flags (no credentials, no exam data).
alter table students
  drop column if exists must_change_password,
  drop column if exists password_changed_at,
  drop column if exists password_reset_at,
  drop column if exists password_reset_by;
-- password_hash, password_salt, login_tries and locked_until predate this migration and are kept.
