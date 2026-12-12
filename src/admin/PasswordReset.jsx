import {useState,useEffect,useCallback} from 'react'
import {sb,call} from '../lib'
import {Chip,Loading,Modal,toast} from './ui'

// Temporary passwords are generated in the browser with the Web Crypto CSPRNG and sent to the server once.
// The server hashes it, never returns or logs it, and forces the student to choose their own at first login.
const SETS = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '@#$%&*?!']
const rnd = n => { const m = Math.floor(256 / n) * n, b = new Uint8Array(1); do { crypto.getRandomValues(b) } while (b[0] >= m); return b[0] % n }
export function tempPassword() {
  const all = SETS.join(''), c = SETS.map(s => s[rnd(s.length)])
  while (c.length < 14) c.push(all[rnd(all.length)])
  for (let i = c.length - 1; i > 0; i--) { const j = rnd(i + 1);[c[i], c[j]] = [c[j], c[i]] }
  return c.join('')
}
const when = t => t ? new Date(t).toLocaleString() : '-'
const status = s => !s.has_password ? <Chip c="r">No password</Chip> : s.locked ? <Chip c="r">Locked</Chip> : s.must_change_password ? <Chip c="y">Reset pending</Chip> : <Chip c="g">Active</Chip>

function ResetDialog({ st, onClose, onDone }) {
  const [pw, setPw] = useState(() => tempPassword()), [show, setShow] = useState(false), [busy, setBusy] = useState(false), [err, setErr] = useState(''), [done, setDone] = useState(false)
  const go = async () => {
    if (busy) return
    setBusy(true); setErr('')
    try { await call('admin_reset_password', { student_email: st.email, new_password: pw }); setDone(true); toast('Password reset for ' + st.email); onDone() }
    catch (e) { setErr(e.message) }
    setBusy(false)
  }
  const copy = () => navigator.clipboard?.writeText(pw).then(() => toast('Copied'), () => toast('Copy failed: select the password and copy it manually', true))
  return <Modal title={done ? 'Password reset' : 'Reset password'} onClose={onClose}>
    <p className="sub"><b>{st.name || st.email}</b> · {st.usn || 'no USN'} · {st.email}</p>
    <label className="f">Temporary password</label>
    <div style={{ display: 'flex', gap: 8 }}><input type={show ? 'text' : 'password'} value={pw} readOnly={done} onChange={e => setPw(e.target.value)} autoComplete="off" spellCheck="false" style={{ fontFamily: 'monospace' }} />
      <button className="btn s alt" type="button" onClick={() => setShow(!show)}>{show ? 'Hide' : 'Show'}</button><button className="btn s alt" type="button" onClick={copy}>Copy</button>{!done && <button className="btn s alt" type="button" onClick={() => setPw(tempPassword())}>New</button>}</div>
    <div className="note">{done
      ? <>The password is set. <b>Tell the student privately now: it is not stored in readable form and cannot be shown again.</b> They must choose their own password at their next login.</>
      : <>The student is signed out everywhere and any lock is cleared. At their next login they must replace this temporary password. You will see it only here, once.</>}</div>
    {err && <div className="err">{err}</div>}
    <div style={{ display: 'flex', gap: 10, marginTop: 14 }}>{done ? <button className="btn" onClick={onClose}>Done</button> : <><button className="btn alt" onClick={onClose}>Cancel</button><button className="btn" disabled={busy || pw.length < 8} onClick={go}>{busy ? 'Resetting…' : 'Reset password'}</button></>}</div>
  </Modal>
}

export default function PasswordReset() {
  const [q, setQ] = useState(''), [rows, setRows] = useState(null), [busy, setBusy] = useState(false), [err, setErr] = useState(''), [sel, setSel] = useState(null), [log, setLog] = useState(null)
  const loadLog = useCallback(() => { sb.from('admin_audit_log').select('id,created_at,admin_email,action,student_email').eq('action', 'student_password_reset').order('created_at', { ascending: false }).limit(50).then(({ data, error }) => setLog(error ? { error: error.message } : { rows: data || [] })) }, [])
  useEffect(loadLog, [loadLog])
  const search = async (query = q) => {
    if (busy) return
    if (query.trim().length < 2) { setErr('Type at least 2 characters.'); return }
    setBusy(true); setErr('')
    try { setRows((await call('admin_search_student', { query })).students) } catch (e) { setErr(e.message); setRows(null) }
    setBusy(false)
  }
  return <><h1>Student <em>password reset</em></h1>
    <p className="sub">A student who forgot their password contacts you. Find them, issue a temporary password and tell it to them privately. They choose a new one at their next login. Every reset is recorded below.</p>
    <div className="card" style={{ marginBottom: 16 }}>
      <div style={{ display: 'flex', gap: 10 }}><input type="text" placeholder="Search by name, USN or email…" value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => e.key === 'Enter' && search()} /><button className="btn s" disabled={busy} onClick={() => search()}>{busy ? 'Searching…' : 'Search'}</button></div>
      {err && <div className="err">{err}</div>}
      {rows && <div className="scroll"><table><thead><tr><th>Name</th><th>USN</th><th>Email</th><th>College</th><th>Status</th><th>Last reset</th><th /></tr></thead><tbody>
        {rows.map(s => <tr key={s.email}><td>{s.name || '-'}</td><td>{s.usn || '-'}</td><td>{s.email}</td><td>{s.college || '-'}</td><td>{status(s)}</td><td>{when(s.password_reset_at)}</td><td><button className="btn s alt" onClick={() => setSel(s)}>Reset password</button></td></tr>)}
        {!rows.length && <tr><td colSpan="7" style={{ color: 'var(--mu)' }}>No students found.</td></tr>}</tbody></table></div>}
    </div>
    <div className="card"><h2>Reset history</h2><Loading on={!log} />
      {log?.error && <p className="sub">The audit log could not be loaded ({log.error}). Run supabase/migration_auth_replacement.sql if you have not yet.</p>}
      {log?.rows && <div className="scroll"><table><thead><tr><th>When</th><th>Administrator</th><th>Student</th></tr></thead><tbody>
        {log.rows.map(r => <tr key={r.id}><td>{when(r.created_at)}</td><td>{r.admin_email || '-'}</td><td>{r.student_email}</td></tr>)}
        {!log.rows.length && <tr><td colSpan="3" style={{ color: 'var(--mu)' }}>No resets yet.</td></tr>}</tbody></table></div>}</div>
    {sel && <ResetDialog st={sel} onClose={() => setSel(null)} onDone={() => { loadLog(); search(q) }} />}</>
}
