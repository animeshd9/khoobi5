# Demo walkthrough

Stage 1 screening app for SRE / DevOps / DevSecOps / Platform roles. This is the
runnable prototype we agreed to review before the Cloudflare build; it runs on
Node 22 with `node:sqlite`, Hono and a no-build vanilla SPA.

Architecture, question blueprint, scoring rules and the production plan live in
[`PLAN.md`](PLAN.md). The independent review pass is in
[`docs/EXPERT_REVIEW.md`](docs/EXPERT_REVIEW.md). This file is how to drive the
demo.

## Run it

```bash
pnpm install          # hono + @hono/node-server only
scripts/srehiring dev # http://localhost:5173
```

In a second terminal, load the demo cohort (14 technical papers, one
personality-only paper, one live paper, two report subscribers):

```bash
scripts/srehiring seed
```

Reset and start over:

```bash
scripts/srehiring reset
```

`scripts/srehiring` with no arguments opens the interactive menu
(`dev | seed | check | status | reset | report`).

## What changed for this review

| Request | Where to look |
|---|---|
| **QR enrolment** | `#/enrol` — press *Show setup QR code*. The QR is generated server-side as inline SVG; the base32 setup key is shown next to it. |
| **Starting also registers** | `#/register` — name, email, role, resume, consent and the section picker in one form. There is no separate account step. |
| **Admin login and candidate reports** | Admin uses the same sign-in door and lands on `#/admin`. Candidates get `#/reports` (every sitting) and `#/result/:id` (the report). |
| **Question banks per role, downloadable, validated on upload** | `#/admin/banks` — template CSV/JSON, upload, per-question correct-answer review, *Mark validated*, *Activate for &lt;role&gt;*. Candidates sit the active bank for their role. |
| **Personality as its own section** | `#/register` (or the assessment page) — pick one or both sections and set the minutes for each. Personality has its own clock and report; technical drives the band. |
| **Expert review** | `docs/EXPERT_REVIEW.md` — walkthrough findings, two fixed defects, production hardening list. |

## What to look at

| Route | What it shows |
|---|---|
| `/` | positioning, paper blueprint, the four-step flow |
| `#/register` | account creation + role + section/time choice + camera/data-retention consent |
| `#/verify` | email OTP (the code is printed in the page banner in demo mode) |
| `#/enrol` | authenticator enrolment with a QR code and a one-time-code confirmation |
| `#/totp` | second-factor step on later sign-ins |
| `#/profile` | camera check, identity photo, sitting status, section start/resume |
| `#/preflight` | readiness checklist, fullscreen, start gate |
| `#/personality` | 25 Likert items, autosaved, own timer |
| `#/test` | 60 timed questions, technical clock, question palette, live proctoring |
| `#/result/:id` | weighted score, band, percentile, domain bars, personality profile |
| `#/reports` | candidate's sittings and section results |
| `#/admin` | all candidates, band/integrity columns, subscribers, mail log |
| `#/admin/:id` | full report, snapshots, proctoring timeline, answer sheet, invalidate |
| `#/admin/banks` | banks by role, template downloads, upload entry point |
| `#/admin/banks/import` | CSV/JSON upload with line-by-line validation |
| `#/admin/banks/:id` | blueprint, per-question review, validation and activation |
| `#/admin/settings` | section availability, default/max minutes, roles |

### Fast paths

- **Admin without the OTP round trip:** <http://localhost:5173/api/dev/login/admin@sre-hiring.local>
- **Any seeded candidate:** `http://localhost:5173/api/dev/login/<their email>` —
  e.g. `arjun.mehta@example.com` (Senior), `priya.raman@example.com` (Mid, with percentile),
  `fatima.alsayed@example.com` (integrity 33, multiple proctoring flags),
  `nadia.rahman@example.com` (personality-only sitting),
  `rahul.iyer@example.com` (paper still in progress), `tomasz.nowak@example.com` (Junior).
- **Live proctoring:** sign in as Rahul, open `#/test`. The camera panel shows face
  state, snapshots upload every 45 s, tab switches and fullscreen exits are logged.
- **Take the paper yourself:** register a fresh email, pick one or both sections,
  and on `#/profile` use *Use demo photo (no camera)* if you do not want to grant
  camera access. In a real browser, *Enable camera* → *Capture identity photo* is
  the normal path. Enrol the authenticator to see the QR and try the full MFA sign-in.
- **Bank review:** as admin, open `#/admin/banks/import`, paste a few rows or pick a
  CSV, then click an option in the review page to change the correct answer before
  validating and activating.

## Seeded cohort

Scores shift slightly between seeds because each candidate gets a different random
draw from the 90-question pool.

| Candidate | Score | Band | Integrity |
|---|---|---|---|
| Arjun Mehta | ~93% | Senior | 100 |
| Kenji Watanabe | ~86% | Senior | 97 (one away event) |
| Ivan Petrov | ~73% | Mid | 100 |
| Fatima Al-Sayed | ~69% | Mid | 33 (two faces, tab hidden ×3, no face ×3) |
| Sofia Duarte | ~67% | Mid | 100 |
| Omar Haddad | ~65% | Mid | 100 |
| Daniel Okoro | ~62% | Mid | 92 (one tab switch) |
| Priya Raman | ~61% | Mid | 100 |
| Hana Kobayashi | ~58% | Mid | 100 |
| Mei Chen | ~58% | Mid | 100 |
| Lena Fischer | ~55% | Mid | 100 |
| Victor Silva | ~51% | Mid | 92 (one tab switch) |
| Grace Mwangi | ~43% | Junior | 100 |
| Tomasz Nowak | ~35% | Junior | 100 |
| Nadia Rahman | — | personality only, 8 min | — |
| Rahul Iyer | — | in progress, 18/60 answered | — |

Percentiles appear when the same bank and band has a cohort of at least ten, which
is why only the Mid band shows one. A technical submission is emailed to the admin
and every active subscriber, with the personality profile attached as context. A
personality-only sitting sends its own personality report; it never produces a band.

## Question banks

- Built-in SRE bank: 90 questions, 60 drawn per paper, stored in the same
  `question_banks` table as uploaded banks.
- Template downloads are admin-only: `/api/admin/banks/template.csv` and `.json`.
- Upload lands as a `draft`. Every row is validated on upload (role, domains,
  weights, four options, answer in range, blueprint availability); rejected rows
  are listed with line numbers.
- Nothing reaches a candidate until an admin reviews the correct answers, marks the
  bank **validated**, then **activates** it. Activation archives the previous live
  bank for that role. Active banks are immutable; import a new version instead.
- Candidate papers are pinned to the bank that was active when the sitting was
  created, so activating a new bank never changes a paper in progress.

## What is stubbed for the demo

- **Email** — Brevo is not called. Messages are rendered to `data/outbox/*.html`
  and listed in the admin "Outbound mail" card. In production the same payload goes
  through the Brevo free tier (300/day).
- **OTP** — returned in the API response and printed in the server console. In
  production it only goes by email.
- **Dev login** — `/api/dev/login/:email` exists only while `DEV` is on. Set
  `DEV=0` to disable it along with the demo OTP and the demo identity photo.
- **Snapshots** — written to `data/snapshots/` and served from the same process.
  Production uses R2 with a short-lived presigned URL.
- **Rate limits** — in-memory. Registration limiting is off in demo mode so the
  seed script can create the cohort; login and OTP limits stay on.
- **Passkey / recovery codes** — shown but disabled; WebAuthn and single-use
  recovery codes ship with the production build.
- **Expiry sweeper** — a closed tab leaves a paper `in_progress`; production
  finalises papers at the end of the clock (see the review's production list).

## Proctoring signals

Face presence, multiple faces and off-centre framing come from MediaPipe Face
Detector running locally in the browser — no video leaves the machine, only
JPEG snapshots. Tab visibility, fullscreen exits, paste/copy/context-menu and the
beforeunload guard are logged per assessment. Deductions are 3–30 points per
event kind with per-kind caps, and the admin sees the raw event timeline next to
the snapshots.

## Verified before this hand-off

- Full click-through in Firefox: register (both sections) → OTP → QR enrolment →
  MFA sign-out/sign-in → identity photo → pre-flight → 25 personality items →
  technical paper → submit → result → reports.
- Admin click-through: dashboard (submitted, in progress, personality-only),
  domain report, flagged report, personality report, bank upload → answer edit →
  validate → activate, settings save.
- Every page rendered at 1440 px with no horizontal overflow during the scripted
  pass; the earlier responsive pass covered 1024 and 820 px.
- Authorisation: anonymous admin access refused, candidate blocked from another
  candidate's result and snapshots, candidate blocked from admin bank downloads,
  tampered session cookie rejected.
- Sitting guard: a started sitting cannot be replaced to reset its clock.
- Email: technical results reach admin + active subscribers; personality-only
  results send a personality report; mixed sittings send one report.
- Seeded papers carry realistic durations, bank ids and percentiles; the live
  paper resumes on the same server-side clock.
