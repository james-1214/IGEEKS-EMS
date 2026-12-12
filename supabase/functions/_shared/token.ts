// Student session tokens, shared by the `api` and `exam` Edge Functions.
//
// Format (unchanged from earlier versions, so the exam engine keeps working):
//   base64url(encodeURIComponent(JSON({ e: email, k: kind, x: expiresAtMs, i: issuedAtMs, j: sessionId }))) + '.' + HMAC-SHA256
// The HMAC is keyed with the service-role key, which only the Edge Functions know.
//
// What is new:
//   * Every token carries a random session id `j`. Only SHA-256(j) is stored, in `app_sessions`.
//     A token is accepted only while that row exists, is not revoked and has not expired, so logout,
//     administrator password reset and password change take effect.
//   * Tokens without `j` (issued before this migration) and tokens of kind 'otp' are rejected.
//   * Kind 'pwchange' is a short-lived restricted token issued after logging in with an
//     administrator-issued temporary password. It can only be used to set a new password.
//   * The `exam` function calls check(), which accepts kind 'login' only.
import { createClient } from 'npm:@supabase/supabase-js@2'

const url = Deno.env.get('SUPABASE_URL')!
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const sb = createClient(url, serviceKey)
const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(serviceKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])

export type Kind = 'login' | 'pwchange'
export const TTL_MS: Record<Kind, number> = { login: 3 * 60 * 60 * 1000, pwchange: 15 * 60 * 1000 }

const b64u = (s: string) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const unb64u = (s: string) => atob(s.replace(/-/g, '+').replace(/_/g, '/'))
const sign = async (p: string) => b64u(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(p)))))
const safeEq = (a: string, b: string) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0 }
export const sha256hex = async (v: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)))].map(b => b.toString(16).padStart(2, '0')).join('')

export async function mintSession(email: string, kind: Kind = 'login'): Promise<string> {
  const raw = crypto.getRandomValues(new Uint8Array(24))
  const j = b64u(String.fromCharCode(...raw))
  const now = Date.now(), x = now + TTL_MS[kind]
  const { error } = await sb.from('app_sessions').insert({ sid_hash: await sha256hex(j), email, kind, expires_at: new Date(x).toISOString() })
  if (error) { console.error('Session insert failed:', error.message); throw new Error('Could not create session') }
  const p = b64u(encodeURIComponent(JSON.stringify({ e: email, k: kind, x, i: now, j })))
  return p + '.' + await sign(p)
}

export type Session = { email: string; kind: Kind; sid: string }

export async function verifySession(token: unknown, kinds: Kind[] = ['login']): Promise<Session | null> {
  const t = String(token || '')
  if (t.length > 1024) return null
  const [p, sig] = t.split('.')
  if (!p || !sig || !safeEq(await sign(p), sig)) return null
  let d: { e?: unknown; k?: unknown; x?: unknown; j?: unknown }
  try { d = JSON.parse(decodeURIComponent(unb64u(p))) } catch { return null }
  const email = String(d.e || ''), kind = String(d.k || '') as Kind
  if (!email || !kinds.includes(kind) || typeof d.j !== 'string' || !d.j || !(Number(d.x) > Date.now())) return null
  const sid = await sha256hex(d.j)
  const { data, error } = await sb.from('app_sessions').select('email,kind,expires_at,revoked_at').eq('sid_hash', sid).maybeSingle()
  if (error) { console.error('Session lookup failed:', error.message); return null }   // fail closed
  // Looked up on every request on purpose (one primary-key read): a revocation is effective on the very next call.
  if (!data || data.revoked_at || data.email !== email || data.kind !== kind || new Date(data.expires_at).getTime() <= Date.now()) return null
  return { email, kind, sid }
}

export async function revokeSession(sid: string): Promise<void> {
  const { error } = await sb.from('app_sessions').update({ revoked_at: new Date().toISOString() }).eq('sid_hash', sid).is('revoked_at', null)
  if (error) console.error('Session revoke failed:', error.message)
}

// Used by the exam function: the e-mail of a valid full login session, otherwise null.
export async function check(t: unknown): Promise<string | null> {
  const s = await verifySession(t, ['login'])
  return s ? s.email : null
}
