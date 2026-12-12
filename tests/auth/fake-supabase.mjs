// In-memory stand-in for the parts of supabase-js that the auth code uses.
// The rpc() functions are hand-written JavaScript mirrors of the plpgsql in supabase/migration_auth_replacement.sql.
// They test the API's logic against that behaviour; they do NOT execute the real SQL.
export const db = { students: [], app_sessions: [], admins: [], admin_audit_log: [], auth_rate_limits: [], jwts: new Map() }
const normUsn = u => String(u).replace(/\s+/g, '').toUpperCase()
const dupErr = c => ({ code: '23505', message: `duplicate key value violates unique constraint "${c}"`, details: '' })

// SQL LIKE with backslash escapes, case-insensitive (ILIKE)
function likeToRegex(p) {
  let r = ''
  for (let i = 0; i < p.length; i++) {
    const c = p[i]
    if (c === '\\' && i + 1 < p.length) { r += p[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }
    else if (c === '%') r += '[\\s\\S]*'
    else if (c === '_') r += '[\\s\\S]'
    else r += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp('^' + r + '$', 'i')
}

class Query {
  constructor(t) { this.t = t; this.f = []; this.op = 'select'; this.cols = '*'; this.lim = null; this.one = false }
  select(c) { if (this.op === 'select') this.cols = c; return this }
  insert(row) { this.op = 'insert'; this.row = row; return this }
  update(patch) { this.op = 'update'; this.patch = patch; return this }
  eq(c, v) { this.f.push(r => r[c] === v); return this }
  neq(c, v) { this.f.push(r => r[c] !== v); return this }
  is(c, v) { this.f.push(r => (v === null ? r[c] == null : r[c] === v)); return this }
  ilike(c, p) { const re = likeToRegex(p); this.f.push(r => r[c] != null && re.test(String(r[c]))); return this }
  limit(n) { this.lim = n; return this }
  maybeSingle() { this.one = true; return this }
  then(res, rej) { return Promise.resolve(this.run()).then(res, rej) }
  run() {
    const rows = db[this.t]
    if (this.op === 'insert') {
      const r = { ...this.row }
      if (this.t === 'students') {
        if (rows.some(x => x.email === r.email)) return { data: null, error: dupErr('students_pkey') }
        if (r.usn && rows.some(x => x.usn && normUsn(x.usn) === normUsn(r.usn))) return { data: null, error: dupErr('students_usn_uq') }
        rows.push({ login_tries: 0, locked_until: null, must_change_password: false, password_reset_at: null, ...r })
      } else if (this.t === 'app_sessions') {
        if (!db.students.some(s => s.email === r.email)) return { data: null, error: { code: '23503', message: 'foreign key violation' } }
        if (rows.some(x => x.sid_hash === r.sid_hash)) return { data: null, error: dupErr('app_sessions_pkey') }
        rows.push({ revoked_at: null, ...r })
      } else rows.push(r)
      return { data: null, error: null }
    }
    let m = rows.filter(r => this.f.every(fn => fn(r)))
    if (this.op === 'update') { m.forEach(r => Object.assign(r, this.patch)); return { data: null, error: null } }
    if (this.lim != null) m = m.slice(0, this.lim)
    const pick = r => this.cols === '*' ? { ...r } : Object.fromEntries(this.cols.split(',').map(c => c.trim()).map(c => [c, r[c] ?? null]))
    if (this.one) return { data: m[0] ? pick(m[0]) : null, error: null }
    return { data: m.map(pick), error: null }
  }
}

const rpcs = {
  auth_rate_hit({ p_key, p_window_sec, p_max }) {
    const now = Date.now(); let r = db.auth_rate_limits.find(x => x.key === p_key)
    if (!r) { r = { key: p_key, window_start: now, hits: 1 }; db.auth_rate_limits.push(r) }
    else if (r.window_start < now - p_window_sec * 1000) { r.window_start = now; r.hits = 1 } else r.hits++
    return [{ allowed: r.hits <= p_max, retry_after: Math.max(1, Math.ceil((r.window_start + p_window_sec * 1000 - now) / 1000)) }]
  },
  auth_record_login_failure({ p_email, p_max, p_lock_minutes }) {
    const s = db.students.find(x => x.email === p_email); if (!s) return null
    const n = (s.login_tries || 0) + 1
    if (n >= p_max) { s.login_tries = 0; s.locked_until = new Date(Date.now() + p_lock_minutes * 60e3).toISOString() } else s.login_tries = n
    return s.locked_until
  },
  auth_set_password({ p_email, p_hash }) {
    const s = db.students.find(x => x.email === p_email); if (!s) return false
    Object.assign(s, { password_hash: p_hash, password_salt: null, login_tries: 0, locked_until: null, must_change_password: false, password_changed_at: new Date().toISOString() })
    db.app_sessions.filter(x => x.email === p_email && !x.revoked_at).forEach(x => { x.revoked_at = new Date().toISOString() })
    return true
  },
  admin_reset_student_password({ p_admin, p_admin_email, p_student, p_hash, p_ip }) {
    const s = db.students.find(x => x.email === p_student); if (!s) return false
    Object.assign(s, { password_hash: p_hash, password_salt: null, login_tries: 0, locked_until: null, must_change_password: true, password_reset_at: new Date().toISOString(), password_reset_by: p_admin })
    db.app_sessions.filter(x => x.email === p_student && !x.revoked_at).forEach(x => { x.revoked_at = new Date().toISOString() })
    db.admin_audit_log.push({ id: db.admin_audit_log.length + 1, created_at: new Date().toISOString(), admin_user_id: p_admin, admin_email: p_admin_email, action: 'student_password_reset', student_email: p_student, detail: { must_change_password: true }, ip: p_ip })
    return true
  },
  auth_cleanup() { return null }
}

export function createClient() {
  return {
    from: t => new Query(t),
    rpc: (name, args) => Promise.resolve({ data: rpcs[name](args), error: null }),
    auth: { getUser: async jwt => db.jwts.has(jwt) ? { data: { user: db.jwts.get(jwt) }, error: null } : { data: { user: null }, error: { message: 'invalid JWT' } } }
  }
}
