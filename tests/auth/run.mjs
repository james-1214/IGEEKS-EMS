// Runs the REAL supabase/functions/api/index.ts and _shared/token.ts under Node >= 22.18 (built-in TypeScript stripping).
// Node's WebCrypto is the same API Deno exposes. Supabase is an in-memory fake and Cloudflare siteverify is a fake `fetch`.
//   node tests/auth/run.mjs
// What this proves: the request handling, validation, CAPTCHA enforcement, throttling, session, reset and audit LOGIC.
// What it does NOT prove: the real SQL functions, Row Level Security, the Deno runtime, or real Cloudflare behaviour.
import { register } from 'node:module'
import crypto from 'node:crypto'
register('./hooks.mjs', import.meta.url)

const env = { SUPABASE_URL: 'http://fake.supabase.test', SUPABASE_SERVICE_ROLE_KEY: 'service-key-for-tests', TURNSTILE_SECRET_KEY: 'test-secret', TURNSTILE_ALLOWED_HOSTNAMES: 'app.example.org,localhost', PBKDF2_ITERATIONS: '100000' }
let handler
globalThis.Deno = { env: { get: k => env[k] }, serve: h => { handler = h } }

// ---- fake Cloudflare Turnstile siteverify -------------------------------------------------
const cf = { tokens: new Map(), calls: [], down: false, n: 0 }
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith('https://challenges.cloudflare.com/turnstile/v0/siteverify')) throw new Error('unexpected network call: ' + url)
  const p = init.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init.body))
  cf.calls.push(Object.fromEntries(p))
  if (cf.down) throw new Error('network down')
  const reply = o => new Response(JSON.stringify(o), { status: 200 })
  if (p.get('secret') !== 'test-secret') return reply({ success: false, 'error-codes': ['invalid-input-secret'] })
  const tok = p.get('response')
  if (!tok) return reply({ success: false, 'error-codes': ['missing-input-response'] })
  const t = cf.tokens.get(tok)
  if (!t) return reply({ success: false, 'error-codes': ['invalid-input-response'] })
  if (t.used || t.expired) return reply({ success: false, 'error-codes': ['timeout-or-duplicate'] })
  t.used = true                                   // Cloudflare tokens are single use
  return reply({ success: true, challenge_ts: new Date().toISOString(), hostname: t.hostname, action: t.action, 'error-codes': [] })
}
const captcha = (action, o = {}) => { const k = 'tok-' + ++cf.n; cf.tokens.set(k, { action, hostname: 'app.example.org', used: false, expired: false, ...o }); return k }

// ---- load the real function ---------------------------------------------------------------
const { db } = await import('./fake-supabase.mjs')
await import('../../supabase/functions/api/index.ts')
const { check, verifySession, mintSession } = await import('../../supabase/functions/_shared/token.ts')

let ipN = 0
const post = async (body, headers = {}, ip) => {
  const r = await handler(new Request('https://x.test/functions/v1/api', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip || `10.0.${(ipN++ / 250) | 0}.${ipN % 250}`, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) }))
  const text = await r.text(); let json = null; try { json = JSON.parse(text) } catch { /* not json */ }
  return { status: r.status, json, text, headers: r.headers }
}

// ---- tiny test runner -----------------------------------------------------------------------
const results = []
const t = async (name, fn) => { try { await fn(); results.push([true, name]); console.log('PASS  ' + name) } catch (e) { results.push([false, name, e.message]); console.log('FAIL  ' + name + '\n        ' + e.message) } }
const eq = (a, b, m = '') => { if (a !== b) throw new Error(`${m} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`) }
const ok = (c, m) => { if (!c) throw new Error(m || 'assertion failed') }
const section = s => console.log('\n== ' + s)

const GOOD = { name: 'Asha Rao', usn: '1AB21CS001', phone: '9876543210', college: 'ABC Institute', branch: 'CSE', plan: '90 Days', domain: 'Full Stack Developer' }
const PW = 'Str0ng!Pass#1'
const reg = (over = {}, cap = true) => post({ action: 'register_student', email: 'asha@college.edu', password: PW, student: { ...GOOD, ...(over.student || {}) }, captcha_token: cap === true ? captcha('register') : cap, ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== 'student')) }, {}, over.__ip)
const login = (email, password, cap = true, ip) => post({ action: 'login', email, password, captcha_token: cap === true ? captcha('login') : cap }, {}, ip)
const stu = email => db.students.find(s => s.email === email)
const ADMIN = { id: '11111111-1111-4111-8111-111111111111', email: 'admin@igeeks.test' }
const NONADMIN = { id: '22222222-2222-4222-8222-222222222222', email: 'someone@igeeks.test' }
db.jwts.set('admin-jwt', ADMIN); db.jwts.set('plain-user-jwt', NONADMIN); db.admins.push({ user_id: ADMIN.id })
const adminCall = (body, jwt = 'admin-jwt') => post(body, jwt ? { authorization: 'Bearer ' + jwt } : {})

// ============================================================================================
section('Registration')
await t('valid registration creates the account (201) and sends no OTP / e-mail', async () => {
  const r = await reg(); eq(r.status, 201); eq(r.json.ok, true)
  ok(stu('asha@college.edu'), 'student row missing')
  ok(!JSON.stringify(r.json).match(/hash|password|token/i), 'response leaks credential fields')
})
await t('password is stored only as a salted PBKDF2 hash, never plaintext', async () => {
  const s = stu('asha@college.edu')
  ok(/^pbkdf2-sha256\$\d+\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/.test(s.password_hash), 'unexpected hash format: ' + s.password_hash)
  ok(!JSON.stringify(s).includes(PW), 'plaintext password found in stored row')
  eq(s.usn, '1AB21CS001'); eq(s.password_salt, null)
})
await t('two accounts with the same password get different hashes (random salt)', async () => {
  await reg({ email: 'second@college.edu', student: { usn: '1AB21CS002' } })
  ok(stu('second@college.edu').password_hash !== stu('asha@college.edu').password_hash, 'identical hashes')
})
await t('duplicate email is rejected (409) and the original row is untouched', async () => {
  const before = stu('asha@college.edu').password_hash
  const r = await reg({ student: { usn: '1AB21CS777' } }); eq(r.status, 409); eq(r.json.code, 'email_taken')
  eq(stu('asha@college.edu').password_hash, before)
})
await t('duplicate email differing only by case / spaces is rejected', async () => {
  const r = await reg({ email: '  ASHA@College.EDU ', student: { usn: '1AB21CS778' } }); eq(r.status, 409)
})
await t('duplicate USN is rejected (409), also with different case and spacing', async () => {
  for (const usn of ['1AB21CS001', '1ab21cs001', ' 1AB 21CS001 ']) {
    const r = await reg({ email: 'other@college.edu', student: { usn } }); eq(r.status, 409, usn); eq(r.json.code, 'usn_taken')
  }
  ok(!stu('other@college.edu'), 'account created despite duplicate USN')
})
await t('weak passwords are rejected (400) with no account created', async () => {
  for (const p of ['sh0rt!A', 'alllowercase1!', 'ALLUPPERCASE1!', 'NoNumbers!!', 'NoSymbols123', 'x'.repeat(129) + 'A1!', 'Zxcvbn1!']) {
    const r = await reg({ email: 'weak@college.edu', password: p, student: { usn: '1AB21CS900' } })
    if (p === 'Zxcvbn1!') { eq(r.status, 201); continue }   // control: this one is acceptable
    eq(r.status, 400, p.slice(0, 20)); eq(r.json.code, 'weak_password')
  }
  ok(!stu('weak@college.edu') || stu('weak@college.edu').usn === '1AB21CS900')
})
await t('password containing the e-mail name is rejected', async () => {
  const r = await reg({ email: 'katherine@college.edu', password: 'Katherine#2024', student: { usn: '1AB21CS901' } }); eq(r.status, 400)
})
await t('invalid e-mail addresses are rejected (400)', async () => {
  for (const e of ['', 'plain', 'a@b', 'a b@c.com', 'a@@c.com', 'a@c..com', "x'or'1'='1@c.com;--", '<script>@c.com']) {
    const r = await reg({ email: e, student: { usn: '1AB21CS902' } }); eq(r.status, 400, JSON.stringify(e)); eq(r.json.code, 'invalid_email')
  }
})
await t('invalid student details are rejected (400)', async () => {
  for (const s of [{ name: '' }, { name: '1' }, { usn: '!!' }, { phone: '12345' }, { phone: 'abcdefghij' }, { college: '' }, { branch: '' }, { plan: 'Lifetime' }]) {
    const r = await reg({ email: 'bad@college.edu', student: { usn: '1AB21CS903', ...s } }); eq(r.status, 400, JSON.stringify(s)); eq(r.json.code, 'invalid_details')
  }
})
await t('SQL-injection style input is stored inertly / rejected, tables intact', async () => {
  const n = db.students.length
  const r = await reg({ email: 'inj@college.edu', student: { name: "Robert'); DROP TABLE students;--", usn: '1AB21CS904' } }); eq(r.status, 400)
  eq(db.students.length, n)
  const r2 = await reg({ email: 'inj2@college.edu', student: { college: "x'; DROP TABLE students;--", usn: '1AB21CS905' } }); eq(r2.status, 201)
  eq(stu('inj2@college.edu').college, "x'; DROP TABLE students;--")   // bound as data by the client library, not executed
})

section('Cloudflare Turnstile on registration')
await t('missing CAPTCHA token -> 400 captcha_required, no account', async () => {
  const r = await reg({ email: 'nocap@college.edu', student: { usn: '1AB21CS910' } }, null); eq(r.status, 400); eq(r.json.code, 'captcha_required'); ok(!stu('nocap@college.edu'))
})
await t('invalid CAPTCHA token -> 400 captcha_failed, no account', async () => {
  const r = await reg({ email: 'badcap@college.edu', student: { usn: '1AB21CS911' } }, 'forged-token'); eq(r.status, 400); eq(r.json.code, 'captcha_failed'); ok(!stu('badcap@college.edu'))
})
await t('expired CAPTCHA token -> 400 captcha_expired, no account', async () => {
  const k = captcha('register', { expired: true })
  const r = await reg({ email: 'expcap@college.edu', student: { usn: '1AB21CS912' } }, k); eq(r.status, 400); eq(r.json.code, 'captcha_expired'); ok(!stu('expcap@college.edu'))
})
await t('reused CAPTCHA token -> rejected the second time', async () => {
  const k = captcha('register')
  const a = await reg({ email: 'reuse1@college.edu', student: { usn: '1AB21CS913' } }, k); eq(a.status, 201)
  const b = await reg({ email: 'reuse2@college.edu', student: { usn: '1AB21CS914' } }, k); eq(b.status, 400); eq(b.json.code, 'captcha_expired'); ok(!stu('reuse2@college.edu'))
})
await t('token issued for the login action cannot register (action binding)', async () => {
  const r = await reg({ email: 'wrongact@college.edu', student: { usn: '1AB21CS915' } }, captcha('login')); eq(r.status, 400); ok(!stu('wrongact@college.edu'))
})
await t('token issued on a different hostname is rejected (hostname binding)', async () => {
  const r = await reg({ email: 'wronghost@college.edu', student: { usn: '1AB21CS916' } }, captcha('register', { hostname: 'evil.example.net' })); eq(r.status, 400); ok(!stu('wronghost@college.edu'))
})
await t('Cloudflare unreachable -> 503 and NO fallback success', async () => {
  cf.down = true
  const r = await reg({ email: 'down@college.edu', student: { usn: '1AB21CS917' } }); cf.down = false
  eq(r.status, 503); eq(r.json.code, 'captcha_unavailable'); ok(!stu('down@college.edu'))
})
await t('secret not configured -> 500 fail-closed (no bypass)', async () => {
  const keep = env.TURNSTILE_SECRET_KEY; delete env.TURNSTILE_SECRET_KEY
  const r = await reg({ email: 'nosecret@college.edu', student: { usn: '1AB21CS918' } }); env.TURNSTILE_SECRET_KEY = keep
  eq(r.status, 500); ok(!stu('nosecret@college.edu'))
})
await t('allowed hostname list not configured -> 500 fail-closed', async () => {
  const keep = env.TURNSTILE_ALLOWED_HOSTNAMES; delete env.TURNSTILE_ALLOWED_HOSTNAMES
  const r = await reg({ email: 'nohost@college.edu', student: { usn: '1AB21CS919' } }); env.TURNSTILE_ALLOWED_HOSTNAMES = keep
  eq(r.status, 500); ok(!stu('nohost@college.edu'))
})
await t('the secret goes only to Cloudflare, and never appears in any response', async () => {
  ok(cf.calls.length > 5 && cf.calls.every(c => c.secret === 'test-secret' && c.response), 'siteverify calls malformed')
  const r = await reg({ email: 'leak@college.edu', student: { usn: '1AB21CS920' } }); ok(!r.text.includes('test-secret'))
})
await t('a frontend-supplied "captcha passed" flag is ignored', async () => {
  const r = await post({ action: 'register_student', email: 'spoof@college.edu', password: PW, student: { ...GOOD, usn: '1AB21CS921' }, captcha_ok: true, captcha_verified: true, success: true })
  eq(r.status, 400); ok(!stu('spoof@college.edu'))
})
await t('registration is throttled per IP (11th in an hour -> 429)', async () => {
  let last
  for (let i = 0; i < 11; i++) last = await reg({ email: `flood${i}@college.edu`, student: { usn: `1FL21CS${100 + i}` }, __ip: '203.0.113.9' })
  eq(last.status, 429); ok(last.headers.get('retry-after'))
})

// ============================================================================================
section('Login')
const tokenOf = async (email, pw = PW) => (await login(email, pw)).json.token
await t('correct credentials -> 200, session token and profile, no credential fields', async () => {
  const r = await login('asha@college.edu', PW); eq(r.status, 200); ok(r.json.token); eq(r.json.student.name, 'Asha Rao')
  ok(!/password|hash|salt|login_tries|locked/i.test(JSON.stringify(r.json.student)), 'profile leaks fields')
})
await t('login is case-insensitive on e-mail and returns a usable token for the exam gate', async () => {
  const r = await login('  ASHA@College.edu ', PW); eq(r.status, 200); eq(await check(r.json.token), 'asha@college.edu')
})
await t('incorrect password -> 401 generic', async () => {
  const r = await login('asha@college.edu', 'Wrong!Pass#9'); eq(r.status, 401); eq(r.json.code, 'invalid_credentials')
})
await t('unknown e-mail -> 401 with the SAME body as a wrong password (no enumeration)', async () => {
  const a = await login('asha@college.edu', 'Wrong!Pass#9'), b = await login('nobody@college.edu', 'Wrong!Pass#9')
  eq(b.status, 401); eq(b.text, a.text)
})
await t('missing CAPTCHA -> 400, no session issued', async () => {
  const r = await login('asha@college.edu', PW, null); eq(r.status, 400); eq(r.json.code, 'captcha_required'); ok(!r.json.token)
})
await t('invalid / reused / wrong-action CAPTCHA -> rejected, no session', async () => {
  eq((await login('asha@college.edu', PW, 'forged')).status, 400)
  const k = captcha('login'); eq((await login('asha@college.edu', PW, k)).status, 200); const again = await login('asha@college.edu', PW, k); eq(again.status, 400); ok(!again.json.token)
  eq((await login('asha@college.edu', PW, captcha('register'))).status, 400)
})
await t('a wrong password never consumes... but a CAPTCHA failure is not counted as a password failure', async () => {
  const before = stu('asha@college.edu').login_tries || 0
  await login('asha@college.edu', PW, 'forged'); eq(stu('asha@college.edu').login_tries || 0, before)
})
await t('5 wrong passwords lock the account; the correct password is then refused (429)', async () => {
  for (let i = 0; i < 5; i++) eq((await login('second@college.edu', 'Wrong!Pass#' + i)).status, 401)
  const r = await login('second@college.edu', PW); eq(r.status, 429); ok(r.headers.get('retry-after')); ok(!r.json.token)
})
await t('lock expires after 10 minutes and the correct password works again', async () => {
  stu('second@college.edu').locked_until = new Date(Date.now() - 1000).toISOString()
  eq((await login('second@college.edu', PW)).status, 200); eq(stu('second@college.edu').login_tries, 0)
})
await t('login attempts are throttled per IP (31st in 10 minutes -> 429)', async () => {
  let last; for (let i = 0; i < 31; i++) last = await login('nobody@college.edu', 'x', true, '198.51.100.7')
  eq(last.status, 429)
})
await t('oversized / malformed login input is rejected without crashing', async () => {
  eq((await login('asha@college.edu', 'A1!' + 'x'.repeat(200))).status, 401)
  eq((await post('{not json')).status, 400); eq((await post('[]')).status, 400)
  eq((await login({ a: 1 }, { b: 2 })).status, 401)
})

section('Sessions')
await t('validate_session accepts a fresh token and returns the profile', async () => {
  const tok = await tokenOf('asha@college.edu'); const r = await post({ action: 'validate_session', token: tok }); eq(r.status, 200); eq(r.json.student.usn, '1AB21CS001'); eq(r.json.must_change, false)
})
await t('only a SHA-256 of the session id is stored, never the token', async () => {
  const tok = await tokenOf('asha@college.edu'); const [p] = tok.split('.')
  ok(db.app_sessions.length > 0 && db.app_sessions.every(s => /^[0-9a-f]{64}$/.test(s.sid_hash)), 'sid_hash not a sha-256')
  ok(!JSON.stringify(db.app_sessions).includes(p), 'token payload stored')
})
await t('tokens are unpredictable (distinct, with 192-bit random session ids)', async () => {
  const a = await tokenOf('asha@college.edu'), b = await tokenOf('asha@college.edu'); ok(a !== b)
  const ja = JSON.parse(decodeURIComponent(Buffer.from(a.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString())).j; ok(ja.length >= 32)
})
await t('expired session is rejected by validate_session and by the exam gate', async () => {
  const tok = await tokenOf('asha@college.edu'); const realNow = Date.now
  Date.now = () => realNow() + 3 * 60 * 60 * 1000 + 5000
  try { eq((await post({ action: 'validate_session', token: tok })).status, 401); eq(await check(tok), null) } finally { Date.now = realNow }
})
await t('logout revokes the session (also for the exam gate)', async () => {
  const tok = await tokenOf('asha@college.edu'); eq(await check(tok), 'asha@college.edu')
  eq((await post({ action: 'logout', token: tok })).status, 200)
  eq(await check(tok), null); eq((await post({ action: 'validate_session', token: tok })).status, 401)
})
await t('forged, tampered, truncated and empty tokens are rejected', async () => {
  const tok = await tokenOf('asha@college.edu'); const [p, s] = tok.split('.')
  const evil = Buffer.from(encodeURIComponent(JSON.stringify({ e: 'second@college.edu', k: 'login', x: Date.now() + 1e7, i: Date.now(), j: 'x' }))).toString('base64url')
  for (const bad of [evil + '.' + s, p + '.AAAA', p, '', '.', 'a.b.c', tok + 'x']) eq(await check(bad), null, bad.slice(0, 24))
  eq((await post({ action: 'validate_session', token: evil + '.' + s })).status, 401)
})
await t('legacy tokens (no session id) and old "otp" tokens are rejected', async () => {
  const crypto2 = await import('node:crypto')
  const mk = payload => { const p = Buffer.from(encodeURIComponent(JSON.stringify(payload))).toString('base64url'); return p + '.' + crypto2.createHmac('sha256', 'service-key-for-tests').update(p).digest('base64url') }
  eq(await check(mk({ e: 'asha@college.edu', k: 'login', x: Date.now() + 1e7 })), null)                 // pre-migration login token
  eq(await check(mk({ e: 'asha@college.edu', k: 'otp', x: Date.now() + 1e7, j: 'abc' })), null)          // OTP-verified token
})
await t('a token for a deleted student does not work (registry row gone)', async () => {
  await reg({ email: 'gone@college.edu', student: { usn: '1AB21CS930' } }); const tok = await tokenOf('gone@college.edu')
  db.app_sessions.splice(0, db.app_sessions.length, ...db.app_sessions.filter(s => s.email !== 'gone@college.edu'))
  eq(await check(tok), null)
})

section('Existing (OTP-era) accounts')
const legacyHash = (pw, salt) => crypto.pbkdf2Sync(pw, salt, 100000, 32, 'sha256').toString('hex')
const salt = crypto.randomUUID()
db.students.push({ email: 'old@college.edu', name: 'Old Timer', usn: 'OLD001', phone: '9000000000', college: 'X', branch: 'ECE', plan: '30 Days', domain: 'Data Analytics', password_hash: legacyHash('OldPass#123', salt), password_salt: salt, login_tries: 0, locked_until: null })
db.students.push({ email: 'nopw@college.edu', name: 'No Password', usn: 'OLD002', phone: '9000000001', college: 'X', branch: 'ECE', plan: '30 Days', domain: 'Data Analytics', password_hash: null, password_salt: null })
db.students.push({ email: 'bare@college.edu', name: null, usn: null, password_hash: legacyHash('Bare#Pass1', salt), password_salt: salt })
await t('an OTP-era PBKDF2 hash still logs in (accounts are not invalidated)', async () => {
  const r = await login('old@college.edu', 'OldPass#123'); eq(r.status, 200); eq(r.json.student.usn, 'OLD001')
})
await t('the old hash is transparently upgraded to the new format after that login', async () => {
  ok(stu('old@college.edu').password_hash.startsWith('pbkdf2-sha256$'), 'not upgraded'); eq(stu('old@college.edu').password_salt, null)
  eq((await login('old@college.edu', 'OldPass#123')).status, 200); eq((await login('old@college.edu', 'WrongOld#1')).status, 401)
})
await t('an existing student without a password cannot log in, and gets the same generic error', async () => {
  const a = await login('nopw@college.edu', 'Anything#123'); eq(a.status, 401); eq(a.json.error.includes('contact your administrator'), true)
})
await t('registering over an existing e-mail with no password is refused (no account takeover)', async () => {
  const before = JSON.stringify(stu('nopw@college.edu'))
  const r = await reg({ email: 'nopw@college.edu', student: { usn: '1AB21CS940' } }); eq(r.status, 409); eq(JSON.stringify(stu('nopw@college.edu')), before)
})
await t('existing students keep every record field after all of the above', async () => {
  const s = stu('old@college.edu'); eq(s.name, 'Old Timer'); eq(s.plan, '30 Days'); eq(s.domain, 'Data Analytics'); eq(s.college, 'X')
})
await t('profile completion (save_student) works once for an account without a name, then locks', async () => {
  const tok = await tokenOf('bare@college.edu', 'Bare#Pass1'); ok(tok)
  const r = await post({ action: 'save_student', token: tok, student: { ...GOOD, usn: '1AB21CS950' } }); eq(r.status, 200); eq(stu('bare@college.edu').name, 'Asha Rao')
  const again = await post({ action: 'save_student', token: tok, student: { ...GOOD, usn: '1ZZ21CS999', name: 'Someone Else' } }); eq(again.status, 403); eq(stu('bare@college.edu').usn, '1AB21CS950')
})
await t('save_student cannot take another student\'s USN and cannot be called without a session', async () => {
  db.students.push({ email: 'bare2@college.edu', name: null, usn: null, password_hash: legacyHash('Bare#Pass2', salt), password_salt: salt })
  const tok = await tokenOf('bare2@college.edu', 'Bare#Pass2')
  eq((await post({ action: 'save_student', token: tok, student: { ...GOOD, usn: '1ab21cs001' } })).status, 409)
  eq((await post({ action: 'save_student', student: GOOD })).status, 401)
})

// ============================================================================================
section('Administrator-assisted password reset')
await t('search: unauthenticated, anon-key, student-token and non-admin callers are refused', async () => {
  const studentTok = await tokenOf('asha@college.edu')
  eq((await adminCall({ action: 'admin_search_student', query: 'asha' }, null)).status, 401)
  eq((await adminCall({ action: 'admin_search_student', query: 'asha' }, 'anon-key-not-a-user')).status, 401)
  eq((await post({ action: 'admin_search_student', query: 'asha', token: studentTok })).status, 401)           // student token in body
  eq((await adminCall({ action: 'admin_search_student', query: 'asha' }, studentTok)).status, 401)            // student token as Bearer
  eq((await adminCall({ action: 'admin_search_student', query: 'asha' }, 'plain-user-jwt')).status, 403)      // real Supabase user, not an admin
})
await t('search: administrator finds students by name / USN / e-mail, no credentials in the response', async () => {
  for (const q of ['asha', '1AB21CS001', 'college.edu']) {
    const r = await adminCall({ action: 'admin_search_student', query: q }); eq(r.status, 200); ok(r.json.students.length >= 1, q)
    ok(!/pbkdf2|password_hash|password_salt|[0-9a-f]{64}/.test(r.text), 'credential material in search response')
  }
  const a = (await adminCall({ action: 'admin_search_student', query: 'asha@college.edu' })).json.students[0]
  eq(a.has_password, true); eq(a.must_change_password, false); eq(a.locked, false)
  eq((await adminCall({ action: 'admin_search_student', query: 'nopw@' })).json.students[0].has_password, false)
})
await t('search: wildcard characters are matched literally (no match-everything injection)', async () => {
  eq((await adminCall({ action: 'admin_search_student', query: '%%' })).json.students.length, 0)
  eq((await adminCall({ action: 'admin_search_student', query: '__' })).json.students.length, 0)
  eq((await adminCall({ action: 'admin_search_student', query: "a%',email.neq.x)" })).json.students.length, 0)
  eq((await adminCall({ action: 'admin_search_student', query: 'a' })).status, 400)
})
await t('reset: unauthenticated, student and non-admin callers cannot reset (and nothing changes)', async () => {
  const before = stu('asha@college.edu').password_hash, studentTok = await tokenOf('asha@college.edu'), logs = db.admin_audit_log.length
  const body = { action: 'admin_reset_password', student_email: 'asha@college.edu', new_password: 'Temp#Passw0rd9' }
  eq((await adminCall(body, null)).status, 401); eq((await post({ ...body, token: studentTok })).status, 401)
  eq((await adminCall(body, studentTok)).status, 401); eq((await adminCall(body, 'plain-user-jwt')).status, 403)
  eq(stu('asha@college.edu').password_hash, before); eq(db.admin_audit_log.length, logs)
})
await t('reset: a student cannot reset their own or another account', async () => {
  const tok = await tokenOf('second@college.edu')
  const r = await post({ action: 'admin_reset_password', student_email: 'asha@college.edu', new_password: 'Temp#Passw0rd9', token: tok }, { authorization: 'Bearer ' + tok }); eq(r.status, 401)
})
const TEMP = 'Temp#Passw0rd9'
let oldTok, pwTok
await t('reset: authorised administrator resets (200); response carries no credential', async () => {
  oldTok = await tokenOf('asha@college.edu'); eq(await check(oldTok), 'asha@college.edu')
  const r = await adminCall({ action: 'admin_reset_password', student_email: 'asha@college.edu', new_password: TEMP }); eq(r.status, 200); eq(r.json.ok, true)
  ok(!r.text.includes(TEMP) && !/pbkdf2|hash/.test(r.text), 'credential in response')
})
await t('reset: weak temporary password and unknown student are refused', async () => {
  eq((await adminCall({ action: 'admin_reset_password', student_email: 'asha@college.edu', new_password: 'weak' })).status, 400)
  eq((await adminCall({ action: 'admin_reset_password', student_email: 'ghost@college.edu', new_password: TEMP })).status, 404)
})
await t('reset: audit row has admin id, student, action and timestamp - and no password or hash', async () => {
  const row = db.admin_audit_log.at(-1)
  eq(row.admin_user_id, ADMIN.id); eq(row.student_email, 'asha@college.edu'); eq(row.action, 'student_password_reset'); ok(Date.parse(row.created_at) > 0)
  ok(!JSON.stringify(db.admin_audit_log).includes(TEMP) && !/pbkdf2/.test(JSON.stringify(db.admin_audit_log)), 'secret in audit log')
  eq(db.admin_audit_log.filter(r => r.student_email === 'ghost@college.edu').length, 0)
})
await t('reset: every existing session of that student is revoked immediately', async () => {
  eq(await check(oldTok), null); eq((await post({ action: 'validate_session', token: oldTok })).status, 401)
})
await t('reset: the old password stops working; the temporary one logs in but only to a restricted session', async () => {
  eq((await login('asha@college.edu', PW)).status, 401)
  const r = await login('asha@college.edu', TEMP); eq(r.status, 200); eq(r.json.must_change, true); ok(!r.json.student, 'profile returned before the password change'); pwTok = r.json.token
})
await t('restricted session cannot reach exams (exam gate) or student actions', async () => {
  eq(await check(pwTok), null)
  eq((await post({ action: 'save_student', token: pwTok, student: GOOD })).status, 401)
})
await t('change_password: wrong current / weak new / same as current are refused', async () => {
  eq((await post({ action: 'change_password', token: pwTok, current_password: 'Nope#Nope1', new_password: 'Brand#New1pass' })).status, 401)
  eq((await post({ action: 'change_password', token: pwTok, current_password: TEMP, new_password: 'weak' })).status, 400)
  eq((await post({ action: 'change_password', token: pwTok, current_password: TEMP, new_password: TEMP })).status, 400)
  eq((await post({ action: 'change_password', current_password: TEMP, new_password: 'Brand#New1pass' })).status, 401)
})
let newTok
await t('change_password: succeeds, clears the flag, revokes the restricted session, issues a full session', async () => {
  const r = await post({ action: 'change_password', token: pwTok, current_password: TEMP, new_password: 'Brand#New1pass' }); eq(r.status, 200); ok(r.json.token); newTok = r.json.token
  eq(stu('asha@college.edu').must_change_password, false); eq(await check(pwTok), null); eq(await check(newTok), 'asha@college.edu')
  ok(!r.text.includes('Brand#New1pass') && !/pbkdf2/.test(r.text))
})
await t('after the change: temporary password dead, new password works and goes straight to the dashboard', async () => {
  eq((await login('asha@college.edu', TEMP)).status, 401)
  const r = await login('asha@college.edu', 'Brand#New1pass'); eq(r.status, 200); ok(!r.json.must_change); eq(r.json.student.name, 'Asha Rao')
})
await t('reset clears an account lockout so the student can get back in', async () => {
  for (let i = 0; i < 5; i++) await login('asha@college.edu', 'Wrong!Pass#' + i)
  eq((await login('asha@college.edu', 'Brand#New1pass')).status, 429)
  eq((await adminCall({ action: 'admin_reset_password', student_email: 'asha@college.edu', new_password: TEMP })).status, 200)
  eq((await login('asha@college.edu', TEMP)).status, 200)
})
await t('reset is rate limited per administrator (31st in an hour -> 429)', async () => {
  let last; for (let i = 0; i < 31; i++) last = await adminCall({ action: 'admin_reset_password', student_email: 'second@college.edu', new_password: TEMP })
  eq(last.status, 429)
})

section('Protocol')
await t('unknown action -> 400, GET -> 405, OPTIONS -> 200 with CORS', async () => {
  eq((await post({ action: 'send_otp', email: 'asha@college.edu' })).status, 400)
  eq((await post({ action: 'verify_otp', email: 'asha@college.edu', code: '123456' })).status, 400)
  eq((await post({ action: 'check_email', email: 'asha@college.edu' })).status, 400)
  eq((await post({ action: 'set_password', token: 'x', password: PW })).status, 400)
  eq((await handler(new Request('https://x.test', { method: 'GET' }))).status, 405)
  const o = await handler(new Request('https://x.test', { method: 'OPTIONS' })); eq(o.status, 200); ok(o.headers.get('access-control-allow-origin'))
})
await t('legacy exam actions on the api function are gone (exam authorisation lives only in the exam function)', async () => {
  const tok = await tokenOf('second@college.edu', PW).catch(() => null)
  for (const a of ['list_exams', 'start_exam', 'submit_exam', 'run_code']) eq((await post({ action: a, token: tok || 'x', exam_id: 'e1' })).status, 400, a)
})
await t('responses are never cacheable and never leak stack traces', async () => {
  const r = await post({ action: 'login', email: 'asha@college.edu', password: 'x', captcha_token: 'forged' }); eq(r.headers.get('cache-control'), 'no-store'); ok(!/\bat\s.+\(.+:\d+:\d+\)/.test(r.text))
})
await t('PBKDF2 at the production default (600 000 iterations) completes quickly enough for an Edge Function', async () => {
  const k = await crypto.webcrypto.subtle.importKey('raw', new TextEncoder().encode('x'), 'PBKDF2', false, ['deriveBits'])
  const t0 = performance.now(); await crypto.webcrypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new Uint8Array(16), iterations: 600000 }, k, 256)
  const ms = performance.now() - t0; console.log(`        (informational) one 600k-iteration derivation took ${ms.toFixed(0)} ms in Node here`); ok(ms < 1500, ms + ' ms')
})

const bad = results.filter(r => !r[0])
console.log(`\n${results.length - bad.length}/${results.length} passed${bad.length ? ', FAILED: ' + bad.map(b => b[1]).join(' | ') : ''}`)
globalThis.fetch = realFetch
process.exit(bad.length ? 1 : 0)
