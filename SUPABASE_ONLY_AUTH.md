# Supabase-only student authentication

This build removes Cloudflare Turnstile completely. Student registration and login continue to use the existing Supabase `api` Edge Function, password hashes, rate limits, account lockout and server-side sessions.

## What changed
- Removed the Turnstile widget and all browser-side CAPTCHA state.
- Removed the API's Cloudflare Siteverify request and Turnstile secret/hostname requirements.
- Kept the existing student registration fields, password policy, database tables, admin password reset, session token format, exam APIs and UI.
- No SQL migration is required for this change.

## Before deployment
Do **not** delete the existing Supabase project. It contains your students, exam history, questions, attempts and admin configuration. This update does not require a new project.

Confirm that `migration_auth_replacement.sql` has already been applied in the existing project. Do not run it again blindly.

## Deploy from PowerShell
Run these commands from the project folder:

```powershell
npx --yes supabase@latest login
npx --yes supabase@latest projects list
npx --yes supabase@latest link --project-ref tlqkbcwnxfcsbpfdeepa
npx --yes supabase@latest functions deploy api --no-verify-jwt
npx --yes supabase@latest functions deploy exam --no-verify-jwt
```

Check that the selected project is `IGEEKS-lms` before confirming deployment.

## Frontend configuration
Create `.env` from `.env.example` and set only:

```env
VITE_SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
VITE_SUPABASE_ANON_KEY=YOUR_SUPABASE_ANON_KEY
```

Then:

```powershell
npm install
npm run build
npm run deploy
```

If your GitHub Pages build uses GitHub Actions, set those same two `VITE_` variables in the repository's build environment.

## Optional cleanup
After the new API deployment and successful registration/login tests, the old Turnstile secrets are no longer read by this code. You may remove them from Supabase:

```powershell
npx --yes supabase@latest secrets unset TURNSTILE_SECRET_KEY TURNSTILE_ALLOWED_HOSTNAMES
```

This only removes unused function secrets. It does not modify student or exam data.

## Test checklist
1. Register one test student with a unique email and USN.
2. Log in with that account.
3. Confirm the student sees the existing exam list.
4. Run a non-production test exam if available.
5. Sign in as an administrator and verify student records and exam history are still present.
6. Test admin password reset before announcing the change.

## Security note
Removing CAPTCHA means the app no longer has an interactive bot challenge. Server-side rate limiting, password policy, account lockout and input validation remain enabled. Monitor Supabase function logs for automated registration attempts. Do not remove the rate limiter or password lockout.
