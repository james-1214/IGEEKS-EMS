# Authentication replacement: test report

Environment: sandbox with **no internet, no Deno, no PostgreSQL, no Supabase, no Cloudflare**. `npm install` and `npm run build` could not run. Only what is listed under "Executed" was run.

## Executed (results are real)
| Check | How | Result |
|---|---|---|
| 69 auth tests | `node tests/auth/run.mjs`. Runs the real `supabase/functions/api/index.ts` and `_shared/token.ts` under Node 22 (same WebCrypto API as Deno) against an in-memory fake Supabase and a fake Cloudflare siteverify | 69/69 passed |
| Test sensitivity | Deliberately disabled the CAPTCHA check, then the admin check, and re-ran | Both mutations made tests fail; code restored |
| TypeScript | `tsc --strict` on both function files with stubbed Deno/supabase types | no errors |
| Frontend bundle | esbuild bundle of `src/main.jsx` (JSX syntax + imports) | built |
| UI render | Playwright/Chromium, stubbed API + fake Turnstile: login, error + widget reset, forced password change, register, mismatch warning, 390px width, admin reset screen | 15/16; the 16th counted `file://` 404s for images, not script errors |
| Secret scan | env values from the supplied `_env` and key patterns | nothing found in the project |

Covered by the 69 tests: registration (valid, duplicate email/USN incl. case and spacing, weak password, invalid email, bad details, injection strings, missing/invalid/expired/reused/wrong-action/wrong-host CAPTCHA, Cloudflare down, secret not configured, IP throttle); login (correct, wrong password, unknown email with identical response, CAPTCHA failures, lockout and expiry, IP throttle, OTP-era hash accepted and upgraded); sessions (expiry, logout, forged/tampered/legacy/otp tokens, hashed storage); admin (unauthenticated, anon key, student token, non-admin user, search without credentials in the response, wildcard escaping, reset, audit row, session revocation, forced change, lock cleared, reset rate limit); removed actions return 400.

## NOT executed (you must verify)
- `npm install`, `npm run build` (real Vite build), the repository's own other tests.
- `supabase/migration_auth_replacement.sql`, the rollback and cleanup SQL. The fake database in the tests is a hand-written JavaScript copy of the SQL functions, so these tests do **not** prove the SQL is correct. Run it on a branch/copy first.
- Deployment of the Edge Functions, real Cloudflare Turnstile (widget, siteverify, hostname/action fields), Row Level Security, column privileges, and the real `supabase-js` query behaviour.
- Regression of the exam engine: **not run**. The `exam` function was changed by one error-message string only, but it now depends on the stricter `check()` in `_shared/token.ts` (full-login tokens only, plus a registry lookup per call). Start, resume, save, submit, results, analytics, question bank, exports and admin dashboards were not exercised.
- `tests/e2e` (Selenium) was updated for the new login screen but not run.
