-- =====================================================================
-- Migration: authentication replacement (OTP removed, password + Cloudflare Turnstile)
--
-- ADDITIVE ONLY. This file never drops or rewrites student, attempt, exam or
-- question data and never touches the `otps` table. Safe to run more than once.
-- Run it AFTER migration_4/5/6 and BEFORE deploying the new `api` function.
--
-- Adds:
--   * students: must_change_password, password_changed_at, password_reset_at, password_reset_by
--   * app_sessions     server-side registry of issued login tokens (only SHA-256 hashes stored)
--   * auth_rate_limits fixed-window throttle counters
--   * admin_audit_log  append-only audit trail for administrator actions
--   * RPCs: auth_rate_hit, auth_record_login_failure, auth_set_password,
--           admin_reset_student_password, auth_cleanup (service_role only)
--   * unique index on the normalised USN (skipped with a NOTICE if duplicates already exist)
--   * column-level privileges so a browser session can never read password columns
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. students: password-related columns
--    (password_hash / password_salt / login_tries / locked_until already exist from
--     migration_3; IF NOT EXISTS keeps this file safe on a database that skipped it.)
-- ---------------------------------------------------------------------
alter table students
  add column if not exists password_hash text,
  add column if not exists password_salt text,
  add column if not exists login_tries int default 0,
  add column if not exists locked_until timestamptz,
  add column if not exists must_change_password boolean not null default false,
  add column if not exists password_changed_at timestamptz,
  add column if not exists password_reset_at timestamptz,
  add column if not exists password_reset_by uuid;

-- New rows must store the e-mail in canonical form. NOT VALID: existing rows are not re-checked.
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'students_email_canonical') then
    alter table students add constraint students_email_canonical
      check (email = lower(btrim(email))) not valid;
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 2. Unique USN (normalised: upper-case, whitespace removed).
--    E-mail uniqueness is already guaranteed by the primary key.
--    If existing rows already collide, the index is NOT created and the colliding
--    groups are listed so an administrator can fix them. The API still rejects
--    duplicate USNs for new registrations in the meantime.
-- ---------------------------------------------------------------------
do $$
declare dups int;
begin
  select count(*) into dups from (
    select upper(regexp_replace(usn, '\s', '', 'g')) k
    from students where usn is not null and btrim(usn) <> ''
    group by 1 having count(*) > 1) d;
  if dups = 0 then
    create unique index if not exists students_usn_uq
      on students (upper(regexp_replace(usn, '\s', '', 'g')))
      where usn is not null and btrim(usn) <> '';
  else
    raise notice 'students_usn_uq NOT created: % USN value(s) are shared by several students. Find them with: select upper(regexp_replace(usn, ''\s'', '''', ''g'')) as usn, array_agg(email) from students where usn is not null and btrim(usn) <> '''' group by 1 having count(*) > 1;  Fix them, then run this migration again.', dups;
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 3. app_sessions: one row per issued login token. Only the SHA-256 of the random
--    session id is stored, so a database leak does not yield usable tokens.
-- ---------------------------------------------------------------------
create table if not exists app_sessions(
  sid_hash   text primary key,
  email      text not null references students(email) on delete cascade,
  kind       text not null default 'login' check (kind in ('login','pwchange')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);
create index if not exists app_sessions_email_idx   on app_sessions(email);
create index if not exists app_sessions_expires_idx on app_sessions(expires_at);
alter table app_sessions enable row level security;   -- no policies: service role only
revoke all on app_sessions from anon, authenticated;

-- ---------------------------------------------------------------------
-- 4. Throttle counters (fixed window). One atomic statement per hit.
-- ---------------------------------------------------------------------
create table if not exists auth_rate_limits(
  key          text primary key,
  window_start timestamptz not null default now(),
  hits         int not null default 0
);
alter table auth_rate_limits enable row level security;
revoke all on auth_rate_limits from anon, authenticated;

create or replace function auth_rate_hit(p_key text, p_window_sec int, p_max int)
returns table(allowed boolean, retry_after int)
language plpgsql security definer set search_path = public as $$
declare r auth_rate_limits;
begin
  insert into auth_rate_limits as t(key, window_start, hits) values (p_key, now(), 1)
  on conflict (key) do update set
    window_start = case when t.window_start < now() - make_interval(secs => p_window_sec) then now() else t.window_start end,
    hits         = case when t.window_start < now() - make_interval(secs => p_window_sec) then 1 else t.hits + 1 end
  returning * into r;
  allowed := r.hits <= p_max;
  retry_after := greatest(1, ceil(extract(epoch from (r.window_start + make_interval(secs => p_window_sec) - now())))::int);
  return next;
end $$;

-- ---------------------------------------------------------------------
-- 5. Per-account lockout (atomic; replaces the old read-modify-write in the API).
--    Returns the account's locked_until. The caller treats it as locked only if it is in the future.
-- ---------------------------------------------------------------------
create or replace function auth_record_login_failure(p_email text, p_max int default 5, p_lock_minutes int default 10)
returns timestamptz
language plpgsql security definer set search_path = public as $$
declare v timestamptz;
begin
  update students set
    login_tries  = case when coalesce(login_tries, 0) + 1 >= p_max then 0 else coalesce(login_tries, 0) + 1 end,
    locked_until = case when coalesce(login_tries, 0) + 1 >= p_max then now() + make_interval(mins => p_lock_minutes) else locked_until end
  where email = p_email
  returning locked_until into v;
  return v;
end $$;

-- ---------------------------------------------------------------------
-- 6. Student sets their own password (forced change after an admin reset, or voluntary).
--    Updates the hash AND revokes every existing session of that student in one transaction.
-- ---------------------------------------------------------------------
create or replace function auth_set_password(p_email text, p_hash text)
returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update students set
    password_hash = p_hash, password_salt = null,
    login_tries = 0, locked_until = null,
    must_change_password = false, password_changed_at = now()
  where email = p_email;
  if not found then return false; end if;
  update app_sessions set revoked_at = now() where email = p_email and revoked_at is null;
  return true;
end $$;

-- ---------------------------------------------------------------------
-- 7. Audit log (append-only) and the administrator reset, done atomically:
--    password change + session revocation + audit row succeed or fail together.
-- ---------------------------------------------------------------------
create table if not exists admin_audit_log(
  id            bigint generated always as identity primary key,
  created_at    timestamptz not null default now(),
  admin_user_id uuid not null,
  admin_email   text,
  action        text not null,
  student_email text,
  detail        jsonb not null default '{}'::jsonb,
  ip            text
);
create index if not exists admin_audit_student_idx on admin_audit_log(student_email, created_at desc);
create index if not exists admin_audit_admin_idx   on admin_audit_log(admin_user_id, created_at desc);
alter table admin_audit_log enable row level security;
drop policy if exists "admin_read" on admin_audit_log;
create policy "admin_read" on admin_audit_log for select using (is_admin());
revoke all on admin_audit_log from anon, authenticated;
grant select on admin_audit_log to authenticated;       -- RLS limits this to administrators

create or replace function admin_audit_log_immutable() returns trigger language plpgsql as $$
begin raise exception 'admin_audit_log is append-only'; end $$;
drop trigger if exists admin_audit_log_no_change on admin_audit_log;
create trigger admin_audit_log_no_change before update or delete on admin_audit_log
  for each row execute function admin_audit_log_immutable();

create or replace function admin_reset_student_password(p_admin uuid, p_admin_email text, p_student text, p_hash text, p_ip text)
returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update students set
    password_hash = p_hash, password_salt = null,
    login_tries = 0, locked_until = null,
    must_change_password = true, password_reset_at = now(), password_reset_by = p_admin
  where email = p_student;
  if not found then return false; end if;
  update app_sessions set revoked_at = now() where email = p_student and revoked_at is null;
  insert into admin_audit_log(admin_user_id, admin_email, action, student_email, detail, ip)
  values (p_admin, p_admin_email, 'student_password_reset', p_student,
          jsonb_build_object('must_change_password', true), p_ip);
  return true;
end $$;

-- ---------------------------------------------------------------------
-- 8. Housekeeping (called occasionally by the API)
-- ---------------------------------------------------------------------
create or replace function auth_cleanup() returns void
language sql security definer set search_path = public as $$
  delete from app_sessions where expires_at < now() - interval '1 day' or revoked_at < now() - interval '1 day';
  delete from auth_rate_limits where window_start < now() - interval '1 day';
$$;

-- ---------------------------------------------------------------------
-- 9. Function privileges: service role only (the Edge Function). Never callable from a browser.
-- ---------------------------------------------------------------------
revoke all on function auth_rate_hit(text,int,int)                             from public, anon, authenticated;
revoke all on function auth_record_login_failure(text,int,int)                 from public, anon, authenticated;
revoke all on function auth_set_password(text,text)                            from public, anon, authenticated;
revoke all on function admin_reset_student_password(uuid,text,text,text,text)  from public, anon, authenticated;
revoke all on function auth_cleanup()                                          from public, anon, authenticated;
grant execute on function auth_rate_hit(text,int,int)                            to service_role;
grant execute on function auth_record_login_failure(text,int,int)                to service_role;
grant execute on function auth_set_password(text,text)                           to service_role;
grant execute on function admin_reset_student_password(uuid,text,text,text,text) to service_role;
grant execute on function auth_cleanup()                                         to service_role;

-- ---------------------------------------------------------------------
-- 10. Hide password material from browser sessions (administrators included).
--     Row-level security already limits students to administrators; this adds a column-level
--     barrier so even `select *` from the admin panel can never return a hash.
--     Every existing admin screen selects explicit columns that are all listed below.
--     The Edge Functions use the service role and are unaffected.
-- ---------------------------------------------------------------------
revoke select on students from anon, authenticated;
grant select (email, name, usn, phone, college, branch, plan, domain, updated_at) on students to authenticated;
