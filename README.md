# khoobi

Prototype for a Stage 1 hiring assessment for SRE / DevOps / DevSecOps / Platform / Infrastructure roles.

It is a small Node.js app (Hono + `node:sqlite`) with a vanilla single-page UI. The goal is to screen candidates with a timed technical section, an optional personality section, and a lightweight proctoring/integrity signal before a human interview.

> Status: local prototype/demo. Not production-hardened.

## What it does

- Candidate flow: register (name, email, role, experience) + choose sections and minutes in one step.
- Auth: email OTP, then TOTP authenticator enrolment (QR code) for MFA sign-in. No SMS.
- Sections (configurable):
  - **Personality** — 25 Likert items, own server-side clock, reported as context (not pass/fail).
  - **Technical** — 60 MCQs drawn from a role question bank (90-question SRE pool built in), own server-side clock.
- Proctoring signals (demo): camera identity photo, periodic webcam snapshots, on-device face-presence checks, tab/fullscreen/paste event logging. No video upload.
- Scoring: difficulty-weighted technical score, per-domain breakdown, band (Senior/Mid/Junior), cohort percentile (same bank + band, when cohort is large enough), integrity score.
- Admin: candidate dashboard, per-candidate report (snapshots + proctoring timeline + answer sheet), CSV export, subscribers, outbound mail log, invalidation.
- Question banks: per-role banks, CSV/JSON template download, upload with row validation, per-question correct-answer review, validate then activate (previous active bank for the role is archived). Candidate papers are pinned to the bank active at sitting start.

## Project layout

```text
public/                 # SPA (index.html, app.js, app.css)
src/
  server.js             # Hono API + static serving
  db.js                 # SQLite schema/seed (node:sqlite)
  auth.js               # OTP, sessions, TOTP (RFC 6238)
  scoring.js            # paper draw, scoring, bands, integrity, personality
  banks.js              # question bank import/validate/activate/export
  sections.js           # section/role settings
  email.js              # mail adapter (Brevo API when configured; local outbox otherwise)
  bank/
    technical.js        # built-in SRE question pool + blueprint
    personality.js      # personality items/traits
scripts/srehiring       # local CLI (dev/seed/reset/check/status)
docs/EXPERT_REVIEW.md   # demo review notes
PLAN.md                 # design/production plan
DEMO.md                 # demo walkthrough
```

Runtime data is written under `data/` (SQLite DB, snapshots, mail outbox) and is gitignored.

## Run locally

Requirements: Node.js 22+ and `pnpm`.

```bash
pnpm install
scripts/srehiring dev
# http://localhost:5173
```

Seed a demo cohort (in another terminal):

```bash
scripts/srehiring seed
```

Reset local data:

```bash
scripts/srehiring reset
```

Useful commands:

```bash
scripts/srehiring           # interactive menu
scripts/srehiring check     # syntax checks
scripts/srehiring status    # local app/data status
```

### Demo notes

- Outbound email is **not** sent by default. Messages are written to `data/outbox/*.html` and recorded in the admin mail log.
- The OTP is printed to the server console and surfaced in the dev UI when `DEV` is enabled.
- A dev-only login route exists only when `DEV` is enabled (see `scripts/srehiring` / `DEMO.md`).

## Configuration

Environment variables (names only; set real values via your runtime/secret manager, never in git):

| Variable | Purpose |
|---|---|
| `PORT` | HTTP port (default `5173`) |
| `DB_PATH` | SQLite path (default `data/app.db`) |
| `ADMIN_EMAIL` | Seeded admin email |
| `SESSION_SECRET` | Session signing secret (set a real value outside local dev) |
| `DEV` | Enable demo conveniences (`1`/`0`, default enabled) |
| `BREVO_API_KEY` | Brevo transactional email API key (when unset, mail goes to local outbox) |
| `MAIL_FROM` | Sender email address |
| `SUBSCRIBER_EMAIL` | Optional seeded report subscriber |

## Question bank

The runtime source of truth is the `question_banks` table in SQLite (same shape planned for D1 in production). Each bank stores `blueprint_json` (how many questions to draw per domain) and `questions_json` (the questions). Candidate sittings/assessments are pinned to the bank active at start.

Supported import formats (admin UI / API):

- **CSV** header: `id,domain,level,weight,question,option_a,option_b,option_c,option_d,correct,why`
  - `correct`: `A`–`D`, `1`–`4`, or the exact option text
  - `level`: `junior` | `mid` | `senior` (weight defaults 1 / 1.5 / 2)
- **JSON**: `{ "role": "...", "name": "...", "blueprint": { "<domain>": <count> }, "questions": [ { "id","domain","level","weight","q","o":[4],"a","why" } ] }`

Upload flow: draft -> review correct answers -> validate -> activate for role.

## Cloudflare deployment

The local Node server remains `pnpm dev` / `scripts/srehiring dev`. The separate
module Worker entry at `src/worker.js` uses D1 for application records,
question-bank JSON and OTP/session state, optional R2 for JPEG snapshots, and the
`public/` directory for SPA assets. It does not import the local
`node:sqlite` or filesystem modules.

1. Install dependencies and create the Cloudflare resources:

   ```sh
   pnpm install
   pnpm exec wrangler d1 create khoobi
   ```

   Create the snapshot bucket only if snapshot storage will be enabled:

   ```sh
   pnpm exec wrangler r2 bucket create khoobi-snapshots
   ```

2. Put the D1 database ID printed by Wrangler into `database_id` in
   `wrangler.toml` (the checked-in value is an intentional placeholder).
3. Apply the schema and set secrets:

   ```sh
   pnpm cf:migrate:remote
   pnpm exec wrangler secret put SESSION_SECRET
   pnpm exec wrangler secret put BREVO_API_KEY
   pnpm exec wrangler secret put MAIL_FROM
   pnpm exec wrangler secret put ADMIN_EMAIL
   pnpm exec wrangler deploy
   ```

   `ADMIN_EMAIL` is the seeded administrator account; configure Brevo before
   production sign-in. `SESSION_SECRET` must be a long, random secret. Never
   place secret values in `wrangler.toml` or source control.
4. For local Worker preview, apply the local migration and run `pnpm cf:dev`.
   Set local-only values in `.dev.vars` (`SESSION_SECRET`, `ADMIN_EMAIL`,
   `DEV=1`, and optionally `BREVO_API_KEY` / `MAIL_FROM`); `.dev.vars` is not
   checked in.

`migrations/0001_init.sql` creates the D1 schema. When enabled, snapshot objects
are private; the Worker checks ownership before streaming them from R2. Static
SPA URLs fall back to `public/index.html`.

### Deploy without webcam snapshot storage

Snapshot storage is enabled by default (`SNAPSHOTS_ENABLED = "1"` in
`wrangler.toml`). To deploy without the R2 feature:

1. Set `SNAPSHOTS_ENABLED = "0"` in `wrangler.toml`.
2. Remove the `[[r2_buckets]]` binding from `wrangler.toml` (and skip creating
   the bucket above).
3. Deploy as usual.

With snapshots disabled, the app does not capture or upload identity/periodic
webcam images, and the identity-photo step is skipped. The Worker rejects
snapshot upload/read requests. Webcam face checks still run locally during
assessments and non-image proctoring events are still recorded. The candidate
UI and consent text reflect that no webcam images are stored.

The Cloudflare Worker supports candidate registration, email OTP, TOTP
enrollment/sign-in, assessment sittings and submissions, reports, proctoring
events, optional R2 snapshots, admin dashboard/report/export, question-bank
import and review lifecycle, subscribers, and configurable section settings. Report
notifications use Brevo when configured; without it, the Worker records a
`preview` mail-log entry. Local Node mode retains the existing filesystem
outbox and remains unchanged. Before real-candidate use, add durable rate
limiting, Turnstile, TOTP secret encryption/replay protection, and retention
jobs.

See [`PLAN.md`](PLAN.md) and [`docs/EXPERT_REVIEW.md`](docs/EXPERT_REVIEW.md).

## Security / data notes

- No secrets belong in this repository. Use environment/Cloudflare secrets.
- `data/` (DB, snapshots, outbox) and `node_modules/` are gitignored.
- The demo stores TOTP secrets and uses in-memory rate limits; treat it as a prototype, not a production deployment.
