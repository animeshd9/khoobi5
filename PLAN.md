# SRE Hiring Assessment — Plan

**Status:** demo build (prototype) · **Owner:** admin · **Host:** Cloudflare

---

## 1. Decisions taken

| Decision | Choice |
|---|---|
| Format | **Two-stage.** Stage 1: selectable sections — personality (25 Likert items, own clock) and technical (60 MCQs, own clock); one or both. Stage 2: deep scenario test, invited only |
| Level | **Mixed ladder**, questions tagged junior/mid/senior; report assigns a band |
| Auth | Email OTP + TOTP authenticator with QR enrolment (passkey in production build). **No SMS** — SMS always has a per-message cost |
| Proctoring | Webcam snapshot every 45 s to R2 + on-device face detection events. No video upload |
| Question banks | One bank per role; built-in SRE bank plus admin CSV/JSON upload, mandatory correct-answer review, validation before activation |
| Stack | Cloudflare **Pages + Workers + D1 + R2 + KV**, Hono API, React-free vanilla SPA (demo), Vite/React (production if needed) |
| Email | **Brevo** free tier (300/day) for OTP + result distribution |
| Scoring | Difficulty-weighted, per-domain, percentile, integrity flags, configurable threshold |

---

## 2. Candidate journey

```
Landing
  └─ Register (name, email, role, years, resume URL, consent)
       + choose sections and minutes (personality, technical, or both)
       └─ Email OTP verify ──> TOTP enrol with QR (or passkey in prod)
            └─ Camera check + identity snapshot
                 └─ Pre-flight (camera, fullscreen, rules)
                      └─ Personality (25 items, own server clock)   ← optional
                           └─ Technical (60 MCQ, own server clock)  ← optional
                                └─ Auto-submit at 00:00
                                     └─ Score + band + integrity → report
                                          └─ Email to admin + subscribers
                                               └─ Admin dashboard / CSV
```

Sections run in fixed order (personality, then technical) with independent clocks.
A personality-only sitting sends a personality report; only a technical section
assigns a band. Every stage is resumable only at the gate, not mid-test. Refresh
during a section resumes the same server-side clock — the timer never restarts, and
a started sitting cannot be replaced to reset it.

---

## 3. Question blueprint (Stage 1 technical)

Pool of 90, 60 drawn per candidate under fixed quotas so every candidate faces the
same difficulty mix but not the same paper.

| Domain | Drawn | Pool | Signal |
|---|---|---|---|
| Linux | 8 | 12 | process/memory/filesystem/init |
| Networking | 8 | 12 | DNS, TCP/IP, HTTP, CIDR, MTU |
| Kubernetes | 10 | 14 | objects, scheduling, probes, failure modes |
| Containers | 5 | 8 | images, layers, runtime, limits |
| CI/CD + IaC | 6 | 9 | Terraform, pipelines, deployment strategy |
| Cloud | 5 | 8 | IAM, storage, scaling, cost |
| Observability + SRE | 7 | 10 | SLI/SLO, error budget, RED/USE, tracing |
| Security | 6 | 9 | auth, secrets, supply chain, SSRF |
| Scripting + Git | 5 | 8 | bash, jq, git internals |
| **Total** | **60** | **90** | |

Weights: junior 1.0 · mid 1.5 · senior 2.0.
Mixed ladder: ~30 % junior, ~45 % mid, ~25 % senior items per paper.

Personality: 25 Likert items, 7 traits, 5 reverse-scored items, consistency +
social-desirability indicators. Never used as a pass/fail gate — reported as context.

---

## 4. Scoring and bands

```
raw      = Σ(weight × correct)
overall  = raw / Σ(weight of served questions) × 100
domain%  = same, per domain
percentile = rank vs completed cohort of the same bank and band
             (only if n ≥ 10, else "n/a")
```

Band rules (configurable in D1):

| Band | Rule |
|---|---|
| **Senior** | overall ≥ 75 **and** no domain < 50 |
| **Mid** | overall ≥ 50 |
| **Junior** | overall < 50 |
| Auto-hold | integrity score < 60, or ≥ 2 proctor flags, or 0 answers |

Integrity score starts at 100. Deductions: no face detected (−6/event, cap −20),
multiple faces (−25), off-centre/away (−3/event, cap −15), tab hidden (−8/event,
cap −24), fullscreen exit (−5/event, cap −15), paste (−10), devtools heuristic (−10).

---

## 5. Anti-cheat

- Questions delivered **one at a time** over authenticated requests; no bulk payload,
  no answer key client-side.
- Server stores `started_at` / `ends_at`; client clock is display-only. Late answers
  rejected server-side (15 s grace for network).
- Randomised question order and option order per candidate, seeded per assessment.
- No back-navigation after "Next" (configurable), paste/copy/context-menu blocked,
  keyboard shortcuts intercepted.
- Tab-visibility and fullscreen-exit events posted to the server immediately.
- On-device face detection (MediaPipe). Nothing leaves the browser except the
  event summary and periodic JPEG snapshots.
- One assessment per identity; registration rate-limited per IP; Turnstile on register.
- Admin can force-invalidate a submission; all actions audited.

---

## 6. Data model (D1)

```
users(id, email, name, role, years, resume_url, status, created_at)
otp_codes(id, user_id, code_hash, expires_at, attempts, consumed_at)
totp_credentials(id, user_id, secret_enc, confirmed_at)
login_challenges(id, user_id, expires_at, attempts, consumed_at)
sessions(id, user_id, token_hash, expires_at, ip, ua)
sittings(id, user_id, bank_id, sections_json, status, created_at, completed_at)
question_banks(id, role, name, version, status, blueprint_json, questions_json,
               source, created_by, created_at, validated_by, validated_at, activated_at)
settings(key, value, updated_at)
assessments(id, user_id, sitting_id, bank_id, stage, status, started_at, ends_at,
            seconds, submitted_at, score_raw, score_max, overall_pct, band,
            percentile, integrity, duration_s, paper_json)
answers(id, assessment_id, question_id, choice, answered_at, correct, weight)
proctor_events(id, assessment_id, kind, detail, at)
snapshots(id, assessment_id, object_key, taken_at)
personality(id, assessment_id, item_id, value)
reports(id, assessment_id, payload_json, created_at)
subscribers(id, email, active, created_at)
email_log(id, to_addr, template, status, provider_id, created_at)
audit_log(id, actor_id, action, target, detail, at)
```

A sitting pins the active bank at creation, so activating a new bank for the role
archives the old one without touching papers already in progress.

R2: `snapshots/{assessment}/{ts}.jpg`, `reports/{assessment}.html`.
Retention: PII + snapshots deleted 180 days after submission unless exported.

---

## 7. Security baseline

- OTP: 6 digits, SHA-256 with per-row salt, 10 min TTL, 5 attempts, single active,
  rate limit 3 per 15 min per email + 10 per hour per IP.
- Sessions: signed HttpOnly / Secure / SameSite=Lax cookie, 8 h admin, 4 h candidate.
- CSRF: double-submit token on all state-changing calls.
- CSP: no inline script except nonce; frame-ancestors 'none'.
- Passwords are never stored — there are none. Auth is OTP + TOTP/passkey.
- All admin routes role-gated server-side; every mutation audited.
- Secrets in Cloudflare Secrets Store / Wrangler secrets, never in the repo.
- Turnstile on register + OTP resend.

---

## 8. Cost

| Service | Free tier | Expected use |
|---|---|---|
| Pages | unlimited static | SPA |
| Workers | 100 k req/day | ~1.5 k req per candidate |
| D1 | 5 GB, 5 M rows read/day | ~200 rows/candidate |
| R2 | 10 GB, 1 M Class A/mo | ~40 snapshots × 60 KB = 2.4 MB/candidate |
| KV | 100 k reads/day | rate limits |
| Turnstile | free | registration |
| Brevo | 300 emails/day | 2 per candidate + digest |

At screening volume (≤ 100 candidates/day) this is **₹0/month**.

---

## 9. Demo scope (this build)

Local Node + SQLite prototype that exercises every flow end-to-end so the UX and
scoring can be judged before Cloudflare work starts. Driving instructions,
seeded accounts and the demo-only shortcuts are in [`DEMO.md`](DEMO.md).

Working in the demo:
- registration + section/time selection in one step (personality, technical, or both)
- email OTP (printed to console + dev banner), TOTP enrolment with QR (real RFC 6238),
  OTP→TOTP sign-in
- webcam preview, identity snapshot, live face detection, proctor event capture
- personality section with its own clock; 60-question technical section with its own
  clock; autosave, auto-submit, resume on the same server clock
- weighted scoring, band per technical paper, same-bank/same-band percentile
- candidate result and reports pages; personality-only reports
- admin dashboard (submitted, in progress, personality-only), detail report, CSV,
  subscribers, mail log, invalidation
- question banks per role: template download, CSV/JSON upload with row validation,
  per-question correct-answer review, validation gate, activation (archives the
  previous bank), export
- section/role settings

Stubbed in the demo (ticketed for production):
- Brevo delivery (logged, not sent), Turnstile, passkeys, R2/D1, Cloudflare Access

---

## 10. Build order after demo sign-off

1. Repo + issue per feature; question-bank review pass by a second engineer
2. Port storage to D1, blobs to R2, sessions to Workers KV
3. Brevo transactional templates + subscriber double opt-in
4. TOTP secret encryption + replay protection, WebAuthn passkey, Turnstile, rate limiting via Durable Object
5. Expiry sweeper for abandoned papers (Cron Trigger), retake policy, CSV export hardening
6. Admin auth hardening, audit export, retention cron (Cron Trigger)
7. Stage 2 scenario test (separate paper, manual rubric)
8. Load test the 20-minute window (burst of simultaneous starts)
