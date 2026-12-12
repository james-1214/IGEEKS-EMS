// IGEEKS EMS `api` Edge Function: student registration, login, sessions and administrator-assisted password reset.
// Exams themselves are served by the separate `exam` function, which shares ../_shared/token.ts.
//
// Secrets (supabase secrets set ...):
//   PBKDF2_ITERATIONS             optional, 100000 to 1000000 (default 600000)
//   SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
import { createClient } from 'npm:@supabase/supabase-js@2'
import { mintSession, verifySession, revokeSession, sha256hex } from '../_shared/token.ts'

const supabaseUrl = Deno.env.get('SUPABASE_URL')
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
if (!supabaseUrl || !serviceRoleKey) throw new Error('Missing Supabase environment configuration')
const sb = createClient(supabaseUrl, serviceRoleKey)

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
}
const J = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra } })
const fail = (status: number, error: string, code?: string, extra: Record<string, string> = {}) => J({ error, ...(code ? { code } : {}) }, status, extra)
const tooMany = (seconds: number, msg = 'Too many attempts. Please wait a few minutes and try again.') =>
  fail(429, msg, 'rate_limited', { 'Retry-After': String(Math.max(1, Math.ceil(seconds))) })

// ---------------------------------------------------------------------------
// Password hashing: PBKDF2-HMAC-SHA256 (native WebCrypto, available in Deno).
// Stored as  pbkdf2-sha256$<iterations>$<salt b64>$<hash b64>.
// Hashes from the OTP era are 64 hex characters with the salt in students.password_salt (100 000
// iterations). They keep working and are upgraded to the new format after the next successful login.
// ---------------------------------------------------------------------------
const ITER = Math.min(1_000_000, Math.max(100_000, Number(Deno.env.get('PBKDF2_ITERATIONS')) || 600_000))
const LEGACY_ITER = 100_000
const PREFIX = 'pbkdf2-sha256$'
const enc = (s: string) => new TextEncoder().encode(s)
const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))
const fromB64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0))
const hex = (u: Uint8Array) => [...u].map(b => b.toString(16).padStart(2, '0')).join('')
const safeEq = (a: string, b: string) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0 }
const pbkdf2 = async (pw: string, salt: BufferSource, iterations: number) =>
  new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    await crypto.subtle.importKey('raw', enc(pw), 'PBKDF2', false, ['deriveBits']), 256))

async function hashPassword(pw: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  return `${PREFIX}${ITER}$${toB64(salt)}$${toB64(await pbkdf2(pw, salt, ITER))}`
}
const DUMMY_SALT = crypto.getRandomValues(new Uint8Array(16))

// Returns whether the password matches and whether the stored hash is in the old format.
// An account without a usable hash costs the same time as a real check, so response time does not reveal it.
async function verifyPassword(pw: string, st: { password_hash?: string | null; password_salt?: string | null } | null) {
  const h = st?.password_hash || ''
  try {
    if (h.startsWith(PREFIX)) {
      const [, it, salt, want] = h.split('$')
      const iterations = Number(it)
      if (!(iterations >= 1000 && iterations <= 2_000_000) || !salt || !want) throw new Error('bad hash')
      const got = toB64(await pbkdf2(pw, fromB64(salt), iterations))
      return { ok: safeEq(got, want), legacy: false }
    }
    if (h && st?.password_salt) {
      const got = hex(await pbkdf2(pw, enc(st.password_salt), LEGACY_ITER))
      return { ok: safeEq(got, h), legacy: true }
    }
  } catch (e) { console.error('Stored hash could not be checked:', (e as Error).message) }
  await pbkdf2(pw, DUMMY_SALT, ITER)
  return { ok: false, legacy: false }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------
const LOGIN_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/                                     // lenient: accepts every address already on file
const NEW_EMAIL = /^[a-z0-9._%+'-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/       // strict: used for new accounts
const normEmail = (v: unknown) => String(v ?? '').toLowerCase().trim()
const CTRL = /[\u0000-\u001f\u007f]/g
const tidy = (v: unknown) => String(v ?? '').replace(CTRL, ' ').replace(/\s+/g, ' ').trim()

function passwordProblem(pw: string, email: string): string | null {
  if (pw.length < 8 || pw.length > 128) return 'Password must be 8 to 128 characters long.'
  if (!/[a-z]/.test(pw) || !/[A-Z]/.test(pw) || !/\d/.test(pw) || !/[^A-Za-z0-9]/.test(pw))
    return 'Password needs an uppercase letter, a lowercase letter, a number and a symbol.'
  const local = email.split('@')[0]
  if (local.length >= 4 && pw.toLowerCase().includes(local)) return 'Password must not contain your e-mail name.'
  return null
}

const PLANS = ['90 Days', '30 Days']
type Profile = { name: string; usn: string; phone: string; college: string; branch: string; plan: string; domain: string }
function parseProfile(raw: any): { profile?: Profile; error?: string } {
  const r = raw && typeof raw === 'object' ? raw : {}
  const name = tidy(r.name), college = tidy(r.college), branch = tidy(r.branch)
  const usn = String(r.usn ?? '').replace(/\s+/g, '').toUpperCase()
  const phone = String(r.phone ?? '').replace(/\D/g, '')
  const plan = tidy(r.plan) || '90 Days', domain = tidy(r.domain) || 'Full Stack Developer'
  if (!/^[\p{L}\p{M}][\p{L}\p{M} .'’-]{1,99}$/u.test(name)) return { error: 'Enter your full name (2 to 100 letters).' }
  if (!/^[A-Z0-9][A-Z0-9/._-]{2,29}$/.test(usn)) return { error: 'Enter a valid USN / Student ID (3 to 30 letters, numbers or - / . _).' }
  if (!/^\d{10}$/.test(phone)) return { error: 'Enter a valid 10-digit phone number.' }
  if (college.length < 2 || college.length > 120) return { error: 'Enter your college name.' }
  if (branch.length < 2 || branch.length > 80) return { error: 'Enter your branch.' }
  if (!PLANS.includes(plan)) return { error: 'Choose a valid learning plan.' }
  if (domain.length > 100) return { error: 'Choose a valid domain.' }
  return { profile: { name, usn, phone, college, branch, plan, domain } }
}
const likeEscape = (s: string) => s.replace(/[\\%_]/g, m => '\\' + m)

// ---------------------------------------------------------------------------
// Throttling and lockout
// ---------------------------------------------------------------------------
const clientIp = (req: Request) => (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown'
async function throttle(key: string, windowSec: number, max: number): Promise<number | null> {
  const { data, error } = await sb.rpc('auth_rate_hit', { p_key: key, p_window_sec: windowSec, p_max: max })
  if (error) throw new Error('rate limiter: ' + error.message)
  const row = Array.isArray(data) ? data[0] : data
  return row && row.allowed === false ? Number(row.retry_after) || 60 : null
}
const MAX_FAILS = 5, LOCK_MIN = 10
const lockedFor = (until: string | null | undefined) => until && new Date(until).getTime() > Date.now() ? (new Date(until).getTime() - Date.now()) / 1000 : 0
async function recordFailure(email: string) {
  const { error } = await sb.rpc('auth_record_login_failure', { p_email: email, p_max: MAX_FAILS, p_lock_minutes: LOCK_MIN })
  if (error) console.error('Could not record login failure:', error.message)
}
const PROFILE_COLS = 'name,usn,phone,college,branch,plan,domain'
const GENERIC_LOGIN_ERROR = 'Incorrect email or password. If you have not set a password yet, contact your administrator.'

// ---------------------------------------------------------------------------
// Administrator authentication (Supabase Auth user listed in the `admins` table)
// ---------------------------------------------------------------------------
async function requireAdmin(req: Request): Promise<{ id: string; email: string } | Response> {
  const jwt = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim()
  if (!jwt) return fail(401, 'Administrator sign-in required.')
  const { data, error } = await sb.auth.getUser(jwt)
  if (error || !data?.user) return fail(401, 'Administrator sign-in required.')
  const { data: row, error: e2 } = await sb.from('admins').select('user_id').eq('user_id', data.user.id).maybeSingle()
  if (e2) { console.error('Admin lookup failed:', e2.message); return fail(500, 'Something went wrong. Please try again.') }
  if (!row) return fail(403, 'You are not authorised to do this.')
  return { id: data.user.id, email: data.user.email || '' }
}

// ---------------------------------------------------------------------------
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return fail(405, 'Method not allowed')

  try {
    const text = await req.text()
    if (text.length > 100_000) return fail(413, 'Request too large.')
    let b: any
    try { b = JSON.parse(text) } catch { return fail(400, 'Invalid request.') }
    if (!b || typeof b !== 'object') return fail(400, 'Invalid request.')
    const action = String(b.action || '')
    const ip = clientIp(req)
    const ipKey = (await sha256hex(ip)).slice(0, 32)

    // =====================================================================
    // register_student
    // =====================================================================
    if (action === 'register_student') {
      const email = normEmail(b.email), password = String(b.password ?? '')
      if (!NEW_EMAIL.test(email) || email.length > 254) return fail(400, 'Enter a valid email address.', 'invalid_email')
      const pwProblem = passwordProblem(password, email)
      if (pwProblem) return fail(400, pwProblem, 'weak_password')
      const { profile, error: pe } = parseProfile(b.student ?? b)
      if (!profile) return fail(400, pe!, 'invalid_details')

      const wait = await throttle('register:' + ipKey, 3600, 10)
      if (wait) return tooMany(wait, 'Too many registrations from this network. Please try again later.')

      const { data: byEmail, error: e1 } = await sb.from('students').select('email').eq('email', email).maybeSingle()
      if (e1) { console.error('Register lookup failed:', e1.message); return fail(500, 'Something went wrong. Please try again.') }
      if (byEmail) return fail(409, 'An account with this email already exists. Log in instead, or contact your administrator if you cannot.', 'email_taken')
      const { data: byUsn, error: e2 } = await sb.from('students').select('email').ilike('usn', likeEscape(profile.usn)).limit(1)
      if (e2) { console.error('Register USN lookup failed:', e2.message); return fail(500, 'Something went wrong. Please try again.') }
      if (byUsn?.length) return fail(409, 'This USN is already registered.', 'usn_taken')

      const { error } = await sb.from('students').insert({
        email, ...profile, password_hash: await hashPassword(password), password_salt: null,
        login_tries: 0, locked_until: null, must_change_password: false, password_changed_at: new Date().toISOString(), updated_at: new Date().toISOString()
      })
      if (error) {
        if (error.code === '23505') {
          const d = (error.message || '') + ' ' + ((error as any).details || '')
          return /usn/i.test(d) ? fail(409, 'This USN is already registered.', 'usn_taken') : fail(409, 'An account with this email already exists. Log in instead, or contact your administrator if you cannot.', 'email_taken')
        }
        console.error('Register insert failed:', error.message)
        return fail(500, 'Could not create the account. Please try again.')
      }
      return J({ ok: true }, 201)
    }

    // =====================================================================
    // login
    // =====================================================================
    if (action === 'login') {
      const email = normEmail(b.email), password = String(b.password ?? '')
      if (!LOGIN_EMAIL.test(email) || email.length > 254 || !password || password.length > 128) return fail(401, GENERIC_LOGIN_ERROR, 'invalid_credentials')

      const wait = await throttle('login:' + ipKey, 600, 30)
      if (wait) return tooMany(wait)

      const { data: st, error: e1 } = await sb.from('students')
        .select(PROFILE_COLS + ',password_hash,password_salt,login_tries,locked_until,must_change_password').eq('email', email).maybeSingle()
      if (e1) { console.error('Login lookup failed:', e1.message); return fail(500, 'Something went wrong. Please try again.') }

      const lock = lockedFor(st?.locked_until)
      if (lock) return tooMany(lock, 'Too many failed attempts. Try again in a few minutes, or ask your administrator to reset your password.')

      const v = await verifyPassword(password, st)
      if (!st || !v.ok) {
        if (st) await recordFailure(email)
        return fail(401, GENERIC_LOGIN_ERROR, 'invalid_credentials')
      }

      if (st.login_tries || st.locked_until) await sb.from('students').update({ login_tries: 0, locked_until: null }).eq('email', email)
      if (v.legacy) {   // upgrade an OTP-era hash; compare-and-set so a concurrent change is never overwritten
        const { error } = await sb.from('students').update({ password_hash: await hashPassword(password), password_salt: null }).eq('email', email).eq('password_hash', st.password_hash)
        if (error) console.error('Hash upgrade failed:', error.message)
      }
      if (Math.random() < 0.02) sb.rpc('auth_cleanup').then(() => {}, () => {})

      if (st.must_change_password) return J({ ok: true, must_change: true, token: await mintSession(email, 'pwchange') })
      const { password_hash, password_salt, login_tries, locked_until, must_change_password, ...student } = st as any
      return J({ ok: true, token: await mintSession(email, 'login'), student })
    }

    // =====================================================================
    // Actions below need a valid student session
    // =====================================================================
    if (action === 'logout') {
      const s = await verifySession(b.token, ['login', 'pwchange'])
      if (s) await revokeSession(s.sid)
      return J({ ok: true })
    }

    if (action === 'validate_session') {
      const s = await verifySession(b.token, ['login', 'pwchange'])
      if (!s) return fail(401, 'Session expired. Please log in again.', 'session_expired')
      const { data: st } = await sb.from('students').select(PROFILE_COLS).eq('email', s.email).maybeSingle()
      return J({ ok: true, must_change: s.kind === 'pwchange', student: st || null })
    }

    if (action === 'change_password') {
      const s = await verifySession(b.token, ['login', 'pwchange'])
      if (!s) return fail(401, 'Session expired. Please log in again.', 'session_expired')
      const current = String(b.current_password ?? ''), next = String(b.new_password ?? '')
      if (!current || current.length > 128) return fail(400, 'Enter your current password.')
      const problem = passwordProblem(next, s.email)
      if (problem) return fail(400, problem, 'weak_password')
      if (next === current) return fail(400, 'Choose a password different from the current one.', 'same_password')
      const wait = await throttle('pwchange:' + ipKey, 600, 30)
      if (wait) return tooMany(wait)

      const { data: st, error: e1 } = await sb.from('students').select(PROFILE_COLS + ',password_hash,password_salt,locked_until').eq('email', s.email).maybeSingle()
      if (e1 || !st) { console.error('Change-password lookup failed:', e1?.message); return fail(500, 'Something went wrong. Please try again.') }
      const lock = lockedFor(st.locked_until)
      if (lock) return tooMany(lock, 'Too many failed attempts. Try again in a few minutes, or ask your administrator to reset your password.')
      if (!(await verifyPassword(current, st)).ok) { await recordFailure(s.email); return fail(401, 'Your current password is incorrect.', 'invalid_credentials') }

      const { data: done, error } = await sb.rpc('auth_set_password', { p_email: s.email, p_hash: await hashPassword(next) })   // also revokes every session of this student
      if (error || !done) { console.error('Set password failed:', error?.message); return fail(500, 'Could not change the password. Please try again.') }
      const { password_hash, password_salt, locked_until, ...student } = st as any
      return J({ ok: true, token: await mintSession(s.email, 'login'), student })
    }

    if (action === 'save_student') {   // completes the profile of an older account that has no name yet
      const s = await verifySession(b.token, ['login'])
      if (!s) return fail(401, 'Session expired. Please log in again.', 'session_expired')
      const { data: cur, error: e0 } = await sb.from('students').select('name,usn').eq('email', s.email).maybeSingle()
      if (e0 || !cur) return fail(500, 'Something went wrong. Please try again.')
      if (cur.name) return fail(403, 'Your profile is already complete. Contact your administrator to change it.', 'profile_locked')
      const { profile, error: pe } = parseProfile(b.student)
      if (!profile) return fail(400, pe!, 'invalid_details')
      const { data: dup } = await sb.from('students').select('email').ilike('usn', likeEscape(profile.usn)).neq('email', s.email).limit(1)
      if (dup?.length) return fail(409, 'This USN is already registered.', 'usn_taken')
      const { error } = await sb.from('students').update({ ...profile, updated_at: new Date().toISOString() }).eq('email', s.email)
      if (error) {
        if (error.code === '23505') return fail(409, 'This USN is already registered.', 'usn_taken')
        console.error('Save student failed:', error.message); return fail(500, 'Could not save your details. Please try again.')
      }
      return J({ ok: true })
    }

    // =====================================================================
    // Administrator actions (Supabase Auth JWT + admins table)
    // =====================================================================
    if (action === 'admin_search_student') {
      const admin = await requireAdmin(req)
      if (admin instanceof Response) return admin
      const q = tidy(b.query)
      if (q.length < 2 || q.length > 100) return fail(400, 'Type at least 2 characters to search.')
      const wait = await throttle('admin-search:' + admin.id, 600, 200)
      if (wait) return tooMany(wait)
      const like = '%' + likeEscape(q) + '%'
      const cols = 'email,name,usn,college,branch,password_hash,must_change_password,locked_until,password_reset_at'
      const results = await Promise.all(['email', 'usn', 'name'].map(c => sb.from('students').select(cols).ilike(c, like).limit(25)))
      const err = results.find(r => r.error)
      if (err) { console.error('Student search failed:', err.error!.message); return fail(500, 'Search failed. Please try again.') }
      const seen = new Map<string, any>()
      for (const r of results) for (const s of r.data || []) seen.set(s.email, s)
      const students = [...seen.values()].sort((a, c) => String(a.name || a.email).localeCompare(String(c.name || c.email))).slice(0, 25).map(s => ({
        email: s.email, name: s.name, usn: s.usn, college: s.college, branch: s.branch,
        has_password: !!s.password_hash, must_change_password: !!s.must_change_password,
        locked: lockedFor(s.locked_until) > 0, password_reset_at: s.password_reset_at
      }))
      return J({ ok: true, students })
    }

    if (action === 'admin_reset_password') {
      const admin = await requireAdmin(req)
      if (admin instanceof Response) return admin
      const target = normEmail(b.student_email), temp = String(b.new_password ?? '')
      if (!LOGIN_EMAIL.test(target)) return fail(400, 'Choose a student.')
      const problem = passwordProblem(temp, target)
      if (problem) return fail(400, 'Temporary password: ' + problem, 'weak_password')
      const wait = await throttle('admin-reset:' + admin.id, 3600, 30)
      if (wait) return tooMany(wait, 'Too many resets in the last hour. Please try again later.')
      const { data: ok, error } = await sb.rpc('admin_reset_student_password', {
        p_admin: admin.id, p_admin_email: admin.email, p_student: target, p_hash: await hashPassword(temp), p_ip: ip
      })
      if (error) { console.error('Admin reset failed:', error.message); return fail(500, 'Could not reset the password. Please try again.') }
      if (!ok) return fail(404, 'Student not found.')
      return J({ ok: true, student_email: target, must_change_password: true, reset_at: new Date().toISOString() })
    }

    return fail(400, 'Unknown action')
  } catch (error) {
    console.error('Edge Function Error:', (error as Error)?.message || error)
    return fail(500, 'Something went wrong. Please try again.')
  }
})
