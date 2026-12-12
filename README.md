# IGEEKS Test System (React + Supabase)
> **Exam Library + Host Exam:** see `DEPLOYMENT.md`, `docs/CONTENT_QUALITY_REPORT.md` and `docs/TEST_REPORT.md`. Run `supabase/migration_5.sql` after the earlier migrations.
1. Supabase: create a project. SQL Editor: run `supabase/schema.sql`, then the migrations in `DEPLOYMENT.md` order, then **`supabase/migration_auth_replacement.sql`**.
2. Authentication > Users: add your admin (email + password). Then run `insert into admins values ('USER-UUID');`
3. Deploy the functions (Supabase CLI, PowerShell): `supabase functions deploy api --no-verify-jwt` and `supabase functions deploy exam --no-verify-jwt`.
4. Copy `.env.example` to `.env` (`Copy-Item .env.example .env`) and fill in the Supabase project URL and anon key.
5. `npm install; npm run dev`
Students never read the database directly: registration, login, starting and grading exams all go through the `api` and `exam` functions, which hold the correct answers.

If you already ran an older `schema.sql`, run `supabase/migration_2.sql` once.

## Coding questions
- Auto-grading: add test cases to a coding question (`input | expected output`, one per line, `\n` for new lines) and set these secrets: `supabase secrets set JUDGE0_URL=https://your-judge0-host JUDGE0_TOKEN=optional`. Marks follow the share of test cases passed, rounded down to whole marks (4 marks, 2 of 3 passed = 2). Students can Run sample tests (the first half of your test cases) or Run with their own input during the exam; the rest are hidden and only checked on submit. If JUDGE0_URL is not set, the public https://ce.judge0.com is used (rate limited; self-host Judge0 for real exams).
- No test cases or no Judge0: the answer appears in the admin **Code review** tab, where you type the marks. Scores, percent and pass/fail update automatically.

## Student sign-in (email + password, Supabase only)
There is no OTP and no outgoing email. Students register once (email, password, name, USN, phone, college, branch) and then log in with email and password. Registration and login are handled by the Supabase `api` Edge Function and database. No Cloudflare account, CAPTCHA widget, third-party verification service, or CAPTCHA environment variable is required.
- **Passwords:** 8 to 128 characters with upper, lower, number and symbol. Stored as salted PBKDF2-SHA256 (600,000 iterations; `PBKDF2_ITERATIONS` can lower it if your project hits the Edge Function CPU limit). 5 wrong passwords lock the account for 10 minutes; logins are also limited per IP address.
- **Forgot password:** students cannot reset it themselves. They contact an administrator, who opens **Admin > Password Reset**, finds the student, and issues a temporary password (generated in the admin's browser; the server never shows or stores it in readable form). The student is signed out everywhere and must choose a new password at their next login. Every reset is written to the append-only `admin_audit_log` and listed on the same screen.
- **Existing students:** accounts and old password hashes keep working. An old hash is upgraded to the new format automatically after the next successful login. A student who never set a password (or forgot it) needs an administrator reset.
- Sessions last 3 hours, are stored server-side as SHA-256 hashes, and end on logout, password change or administrator reset.
- Email ownership is **not** verified (there is no verification email). Registration cannot take over an existing email, but a new account can be created with any unused email address.

## Phase 2: exam engine (domains, attempts, sessions)
- Run `supabase/migration_4.sql` once (safe to re-run, drops nothing). Fresh installs: `schema.sql`, then `migration_4.sql`.
- Deploy the new function: `supabase functions deploy exam --no-verify-jwt` (the `api` function handles registration, login, sessions and administrator password resets).
- New tables: `domains`, `coding_tests`, `exam_sessions`, `attempt_answers`, `coding_submissions`. New columns on `questions`, `exams`, `attempts`.
- `exam` actions: `list_exams`, `start_exam` (start or resume), `save_progress`, `submit_exam`, `run_code`, `my_dashboard`, `my_attempt`.
- Negative marking: `negative_marking` is a fraction of the question's marks taken off for a wrong answer (0.25 on a 4-mark question takes off 1). Unanswered questions take off nothing, and the total never goes below 0.
- Old attempts keep their data and count as attempt 1.

## Question bank (329 questions)
Run after `migration_4.sql`. Either paste `supabase/seed_questions.sql` into the SQL Editor, or run the 13 smaller files in `supabase/seed/` one by one (01_html.sql ... 13_angular.sql). Safe to run again: duplicates are skipped.
- 13 domains, 25 or more questions each (HTML 27, C++ 26, MongoDB 26, the rest 25), mixed difficulty.
- Types: single choice, multi select, true/false, output-based, debugging, conceptual, scenario.
- 15 coding problems (Java, Python, C++, C, C#, .NET, JavaScript, Node.js) with 5 tests each: 2 shown as samples, 3 hidden.
- HTML, CSS, MongoDB, Express.js and Angular cannot be run in Judge0, so they use output-based, debugging and scenario questions instead of coding.
- Source and generator: `tools/question_bank/` (edit the .py files, run `python3 build.py`).

## Phase 3: admin screens
Admin sign-in now opens a sidebar with: Dashboard, Students, Domains, Question Bank, Create Exam, Manage Exams, Exam Analytics, Student Performance, Results & Excel (the earlier results page), Code Review and Settings.
- **Question Bank**: browse by domain, search, filter by difficulty and type, preview, add, edit, duplicate, delete. Coding questions take a statement, languages, starter code and sample/hidden test cases. Import and export Excel or CSV (download the Template first). Duplicates are skipped on import.
- **Create Exam**: choose the domain first, then pick questions (search, filters, select all, preview) or let the system pick by difficulty. Set attempts (1 to 5 or custom), dates, timer, negative marking, shuffling and when students may see solutions.
- **Exam Analytics**: exam totals, a student table with filters (exam, domain, student, attempt number, dates, pass/fail), Excel/CSV export, a full answer analysis for any attempt and a compare view for one student's attempts.
- Exams made here carry the new settings. The student side still uses the earlier exam flow until Phase 4 switches it to the new `exam` function, so attempt limits, auto-picked questions and resume only take effect after Phase 4.
