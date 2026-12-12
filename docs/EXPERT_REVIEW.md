# Expert review — Stage 1 demo

**Date:** 12 Dec 2026  
**Scope:** the runnable demo in this repository, driven end to end, plus a code
read of auth, scoring, question banks, sitting/section handling and email.  
**Reviewer:** fresh-eyes technical review pass (independent walkthrough and code
review). **This is not a human subject-matter expert.** Findings are a technical
quality gate; hiring-ops and question-quality judgement still needs a human
reviewer (see §5).

---

## 1. How the journey was exercised

- Headless Firefox (1440 × 1100) against the local build, through:
  registration with section/time choice → email OTP → QR authenticator
  enrolment → sign out → sign in with OTP + TOTP → identity photo → pre-flight →
  25 personality items → 60-question technical paper → submit → candidate result
  → candidate reports → admin dashboard → admin detail → question-bank upload →
  per-question answer review → validation → activation → settings.
- Seeded cohort reviewed: 14 technical papers across three bands, one
  personality-only sitting, one live paper, two report subscribers.
- Authorisation probes: candidate vs admin routes, anonymous bank template,
  cross-candidate report access, tampered session cookie.
- Code read: `src/auth.js`, `src/email.js`, `src/server.js`, `src/banks.js`,
  `src/sections.js`, `src/scoring.js`.

Evidence: every page in the scripted run rendered without horizontal overflow;
the flow ended with `BROWSER_FLOW_OK` and the detail pass with
`BROWSER_DETAIL_OK`. The MFA path used a real RFC 6238 code derived from the QR
secret displayed by the app.

---

## 2. Findings and disposition

| # | Severity | Finding | Disposition |
|---|---|---|---|
| 1 | High | **Personality-only sittings completed silently.** A candidate who selected only the personality section produced no email to the admin or subscribers, even though the section is reported as a result. | **Fixed.** Personality submission now emails a dedicated personality report when the sitting contains no technical section. Mixed sittings still send one report, on technical submit. Verified: 3 recipients (admin + 2 subscribers) for a personality-only paper; no duplicate on mixed papers. |
| 2 | High | **The sitting clock could be reset through the API.** `POST /api/sittings` with `replace: true` created a fresh sitting — new paper, full timer — even after a section had started. The UI does not expose this, but the endpoint accepted it. | **Fixed.** Replace is now rejected with `409` once any section has started; a sitting with no started sections can still be replaced. Verified with an API probe: replace-before-start accepted, replace-after-start rejected, original sitting retained. |
| 3 | Medium | **TOTP secrets are stored in plaintext** in `users.totp_secret`. Acceptable for a local demo, not for production. | Open (production). Encrypt at rest with a Workers secret/KMS key; add a last-used time-step per user to block replay inside the 30 s window. |
| 4 | Medium | **Abandoned papers stay `in_progress` forever.** Answer writes are correctly refused after `ends_at` + 15 s grace, but nothing submits or marks the paper expired if the tab is closed. The admin sees it as pending indefinitely. | Open (production). Add a Cron Trigger / Durable Object alarm that finalises papers at `ends_at + grace`, with an `expired` status and an audit row. |
| 5 | Medium | **Attempts are not limited per candidate.** After completing a sitting, the same account can start another paper. One attempt per section *within* a sitting is enforced; one attempt per identity is not. | Open (product decision). Enforce one sitting per role/invite token, or allow retakes explicitly and label them in the admin dashboard. |
| 6 | Low | **CSV export is open to spreadsheet formula injection.** Candidate-supplied name/resume values are quoted but a leading `=`, `+`, `-` or `@` still evaluates in Excel. | Open (hardening). Prefix risky cells with `'` in the admin CSV export. |
| 7 | Low | **Rate limits are in-memory.** They reset when the process (or later a Worker isolate) restarts. | Open (production). Move counters to Durable Objects or KV, as already planned. |
| 8 | Low | **Retention is a promise, not a job.** Consent says 180 days; nothing deletes snapshots or PII yet. | Open (production). Cron job + audit entry, per the plan. |
| 9 | Low | **MFA lockout has no recovery path in the demo.** The UI says recovery codes are a production feature — accurate, but worth restating in the hand-off. | Accepted for demo; production ticket. |
| 10 | Low | **Email deliverability depends on domain setup.** Brevo is stubbed; production needs SPF/DKIM on the hiring domain. | Open (deployment task). |

No high-severity authorisation or XSS issue was found in this pass. Candidate
names, roles, bank questions and report data are escaped in the SPA and in the
HTML email; admin routes are gated server-side; the dev login route is removed
with `DEV=0`.

---

## 3. What holds up well

- **Registration is the start flow.** One form creates the account, role and
  section/time selection; there is no separate sign-up step to forget.
- **Per-section clocks.** Personality and technical each have a server-side
  `ends_at`; refresh resumes the same clock, and late writes are refused. The two
  clocks are visible independently on the candidate page.
- **Free MFA.** QR enrolment and OTP→TOTP sign-in both worked in the browser; no
  SMS path exists.
- **Question-bank workflow.** Upload lands as a draft, bad rows are reported line
  by line, every correct answer is visible and editable before validation, and
  activation archives the previous bank for the role. A live bank is immutable.
- **Admin coverage.** Candidates (submitted, in progress, personality-only),
  domain/personality reports, snapshots, proctoring timeline, subscriber
  management, mail log, invalidation and CSV export are all reachable from the
  tabs.
- **Scoring discipline.** Difficulty weighting, per-domain percentages, the
  no-domain-below-50 Senior rule, same-bank/same-band percentiles with an
  n≥10 gate, and integrity deductions all match the plan.
- **Time display.** Absolute timestamps render in IST; the reports page and admin
  tables show IST consistently.

---

## 4. Suggested next actions (before production)

1. Encrypt TOTP secrets and add replay protection (finding 3).
2. Add the expiry sweeper (finding 4) so `in_progress` cannot be a terminal state.
3. Decide the retake policy (finding 5) and encode it server-side.
4. Harden the CSV export (finding 6).
5. Move rate limiting and retention to scheduled/durable infrastructure
   (findings 7–8).
6. Add SPF/DKIM records for the sending domain (finding 10).

These are production tickets, not blockers for demo sign-off.

---

## 5. What still needs a human reviewer

The technical journey is sound, but these are judgement calls a script cannot
make:

- **Question quality and answer-key accuracy** across the 90-question SRE pool
  and any uploaded role bank. The app validates structure, not whether option C
  is actually the best answer.
- **Band calibration** against the hiring bar: whether Senior ≥ 75 with no domain
  below 50 matches the roles being screened.
- **Time limits** — 10 minutes default for 25 personality items and 20 minutes
  for 60 technical questions need a trial with real candidates.
- **Personality ethics and interpretation** — the profile is context only, but a
  human should confirm the traits, reverse-scored items and wording are fair and
  job-relevant.
- **Proctoring proportionality** — snapshot cadence, retention and the deduction
  table should be signed off by whoever owns candidate experience.
