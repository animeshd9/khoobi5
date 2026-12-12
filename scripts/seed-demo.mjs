#!/usr/bin/env node
/**
 * Deterministic demo cohort for the SRE Hiring stage 1 prototype.
 *
 * Uses only the public API, so it cannot drift from the real flow. Run it
 * against a freshly reset database (`scripts/srehiring reset && scripts/srehiring dev`).
 *
 *   node scripts/seed-demo.mjs [http://localhost:5173]
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const BASE = process.argv[2] || 'http://localhost:5173'
const HERE = dirname(fileURLToPath(import.meta.url))
const DB_PATH = join(HERE, '..', 'data', 'app.db')

/** Correct option per question id, read from every bank — the live paper may
 *  come from a role-specific bank, not just the built-in SRE one. */
function correctAnswers() {
  const db = new DatabaseSync(DB_PATH)
  try {
    const map = new Map()
    for (const row of db.prepare('SELECT questions_json FROM question_banks').all()) {
      for (const q of JSON.parse(row.questions_json)) map.set(q.id, q)
    }
    return map
  } finally {
    db.close()
  }
}
const POOL = correctAnswers()

const frame = (n) => 'data:image/jpeg;base64,' + readFileSync(join(HERE, 'assets', `snapshot-${n}.jpg`)).toString('base64')
const FRAMES = [1, 2, 3, 4].map(frame)

let cookie = ''
async function req(path, opts = {}) {
  const res = await fetch(BASE + path, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...(opts.headers || {}) },
  })
  const setc = res.headers.getSetCookie?.() || []
  for (const c of setc) if (c.startsWith('sess=')) cookie = c.split(';')[0]
  const text = await res.text()
  let body
  try { body = JSON.parse(text) } catch { body = text }
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${JSON.stringify(body).slice(0, 200)}`)
  return body
}

/**
 * target  — fraction of the questions answered correctly
 * base    — centre of the Likert answers (1..5)
 * events  — proctoring signals recorded during the technical section
 * sections — which sections this candidate sits
 */
const PEOPLE = [
  { name: 'Arjun Mehta',     email: 'arjun.mehta@example.com',     role: 'SRE',                     years: 8, target: 0.95, base: 4, seed: 1,  blank: 2, events: [] },
  { name: 'Kenji Watanabe',  email: 'kenji.watanabe@example.com',  role: 'SRE',                     years: 9, target: 0.88, base: 3, seed: 7,  blank: 3, events: ['away'] },
  { name: 'Ivan Petrov',     email: 'ivan.petrov@example.com',     role: 'DevOps Engineer',         years: 7, target: 0.74, base: 3, seed: 29, blank: 3, events: [] },
  { name: 'Omar Haddad',     email: 'omar.haddad@example.com',     role: 'DevSecOps Engineer',      years: 6, target: 0.65, base: 4, seed: 13, blank: 4, events: [] },
  { name: 'Fatima Al-Sayed', email: 'fatima.alsayed@example.com',  role: 'SRE',                     years: 3, target: 0.69, base: 2, seed: 5,  blank: 4, events: ['multiple_faces', 'tab_hidden', 'tab_hidden', 'tab_hidden', 'no_face', 'no_face', 'no_face'] },
  { name: 'Sofia Duarte',    email: 'sofia.duarte@example.com',    role: 'Platform Engineer',       years: 5, target: 0.67, base: 4, seed: 3,  blank: 4, events: [] },
  { name: 'Priya Raman',     email: 'priya.raman@example.com',     role: 'Platform Engineer',       years: 6, target: 0.65, base: 5, seed: 2,  blank: 4, events: [] },
  { name: 'Daniel Okoro',    email: 'daniel.okoro@example.com',    role: 'DevOps Engineer',         years: 5, target: 0.62, base: 3, seed: 4,  blank: 5, events: ['tab_hidden'] },
  { name: 'Hana Kobayashi',  email: 'hana.kobayashi@example.com',  role: 'SRE',                     years: 5, target: 0.60, base: 4, seed: 23, blank: 5, events: [] },
  { name: 'Mei Chen',        email: 'mei.chen@example.com',        role: 'DevSecOps Engineer',      years: 4, target: 0.58, base: 4, seed: 6,  blank: 5, events: [] },
  { name: 'Lena Fischer',    email: 'lena.fischer@example.com',    role: 'DevOps Engineer',         years: 4, target: 0.55, base: 5, seed: 11, blank: 6, events: [] },
  { name: 'Victor Silva',    email: 'victor.silva@example.com',    role: 'SRE',                     years: 2, target: 0.52, base: 3, seed: 19, blank: 6, events: ['tab_hidden'] },
  { name: 'Grace Mwangi',    email: 'grace.mwangi@example.com',    role: 'Infrastructure Engineer', years: 3, target: 0.42, base: 2, seed: 17, blank: 6, events: [] },
  { name: 'Tomasz Nowak',    email: 'tomasz.nowak@example.com',    role: 'Infrastructure Engineer', years: 2, target: 0.34, base: 3, seed: 8,  blank: 8, events: [] },
]

/** Personality-only sitting, to exercise section choice and the reports page. */
const PERSONALITY_ONLY = [
  { name: 'Nadia Rahman', email: 'nadia.rahman@example.com', role: 'Engineering Manager', years: 9, base: 4, seed: 31 },
]

async function register(person) {
  const reg = await req('/api/register', { method: 'POST', body: JSON.stringify({
    name: person.name, email: person.email, role: person.role, years: person.years,
    resumeUrl: 'https://example.com/cv/' + person.email.split('@')[0], consent: true,
  }) })
  await req('/api/verify', { method: 'POST', body: JSON.stringify({ email: person.email, code: reg.devOtp }) })
}

async function startSitting(person, sections) {
  const sitting = await req('/api/sittings', { method: 'POST', body: JSON.stringify({ sections }) })
  const need = sections.map((s) => s.key)
  const started = {}
  for (const key of need) {
    started[key] = await req(`/api/sittings/${sitting.id}/sections/${key}/start`, { method: 'POST' })
  }
  return started
}

async function sitPersonality(p, person) {
  for (const [i, item] of p.items.entries()) {
    const value = Math.max(1, Math.min(5, person.base + (((i * 7 + person.seed) % 5) - 2)))
    await req(`/api/assessments/${p.id}/personality`, { method: 'POST', body: JSON.stringify({ itemId: item.id, value }) })
  }
  await req(`/api/assessments/${p.id}/snapshot`, { method: 'POST', body: JSON.stringify({ image: FRAMES[0] }) }).catch(() => {})
  await req(`/api/assessments/${p.id}/submit`, { method: 'POST' })
}

/** Spread the correct answers across domains so a strong candidate is not
 *  penalised by the "no domain below 50%" band rule just because the hash
 *  ranking happened to cluster in one area. */
function pickCorrect(questions, target) {
  const byDomain = new Map()
  for (const [i, q] of questions.entries()) {
    const d = POOL.get(q.id)?.domain || 'unknown'
    if (!byDomain.has(d)) byDomain.set(d, [])
    byDomain.get(d).push(i)
  }
  const correct = new Set()
  const need = Math.round(target * questions.length)
  const lanes = [...byDomain.values()]
  while (correct.size < need) {
    for (const lane of lanes) {
      if (correct.size >= need) break
      const next = lane.shift()
      if (next != null) correct.add(next)
    }
  }
  return correct
}

async function sitTechnical(t, person) {
  const correct = pickCorrect(t.questions, person.target)
  const blank = person.blank ?? 4
  for (const [i, q] of t.questions.entries()) {
    if (i >= t.questions.length - blank) continue
    const bank = POOL.get(q.id)
    const right = q.o.findIndex((text) => text === bank.o[bank.a])
    if (right < 0) throw new Error('bank/paper mismatch for ' + q.id)
    const choice = correct.has(i) ? right : (right + 2) % 4
    await req(`/api/assessments/${t.id}/answer`, { method: 'POST', body: JSON.stringify({ questionId: q.id, choice }) })
    if (i % 12 === 0) {
      await req(`/api/assessments/${t.id}/snapshot`, { method: 'POST', body: JSON.stringify({ image: FRAMES[i % 4] }) }).catch(() => {})
    }
  }
  for (const kind of person.events) {
    await req(`/api/assessments/${t.id}/event`, { method: 'POST', body: JSON.stringify({ kind, detail: 'seeded' }) })
  }
  await req(`/api/assessments/${t.id}/submit`, { method: 'POST' })
  const r = await req(`/api/assessments/${t.id}/result`)
  return r
}

async function submitPaper(person, index) {
  await register(person)
  const st = await startSitting(person, [
    { key: 'personality', minutes: 10 },
    { key: 'technical', minutes: 20 },
  ])
  await sitPersonality(st.personality, person)
  const r = await sitTechnical(st.technical, person)
  console.log(`  ${person.name.padEnd(18)} ${String(r.assessment.overall).padStart(5)}%  ${r.assessment.band.padEnd(7)} integrity ${String(r.integrity.score).padStart(3)}  snapshots ${(index % 4) + 2}`)
}

async function submitPersonalityOnly(person) {
  await register(person)
  const st = await startSitting(person, [{ key: 'personality', minutes: 8 }])
  await sitPersonality(st.personality, person)
  console.log(`  ${person.name.padEnd(18)} personality only, 8 minutes`)
}

async function leavePaperRunning() {
  const person = { name: 'Rahul Iyer', email: 'rahul.iyer@example.com', role: 'SRE', years: 7, base: 4, seed: 21 }
  await register(person)
  const st = await startSitting(person, [
    { key: 'personality', minutes: 10 },
    { key: 'technical', minutes: 20 },
  ])
  await sitPersonality(st.personality, person)
  const t = st.technical
  for (const q of t.questions.slice(0, 18)) {
    await req(`/api/assessments/${t.id}/answer`, { method: 'POST', body: JSON.stringify({ questionId: q.id, choice: 1 }) })
  }
  await req(`/api/assessments/${t.id}/snapshot`, { method: 'POST', body: JSON.stringify({ image: FRAMES[2] }) }).catch(() => {})
  console.log(`  ${person.name.padEnd(18)}   in progress, 18/${t.questions.length} answered`)
}

async function addSubscribers() {
  cookie = ''
  const login = await req('/api/login', { method: 'POST', body: JSON.stringify({ email: 'admin@sre-hiring.local' }) })
  await req('/api/verify', { method: 'POST', body: JSON.stringify({ email: 'admin@sre-hiring.local', code: login.devOtp }) })
  for (const email of ['talent@acme.dev', 'sre-lead@acme.dev']) {
    await req('/api/admin/subscribers', { method: 'POST', body: JSON.stringify({ email }) })
  }
}

/** Percentiles are computed on read, but the stored column is useful for
 *  exports and the seed's own summary. Mirror the server's same-bank cohort. */
function recomputePercentiles() {
  const db = new DatabaseSync(DB_PATH)
  try {
    const rows = db.prepare("SELECT id, band, bank_id, overall_pct FROM assessments WHERE stage='technical' AND status='submitted'").all()
    const upd = db.prepare('UPDATE assessments SET percentile = ? WHERE id = ?')
    for (const key of new Set(rows.map((r) => `${r.bank_id}|${r.band}`))) {
      const cohort = rows.filter((r) => `${r.bank_id}|${r.band}` === key)
      for (const r of cohort) {
        const pct = cohort.length >= 10
          ? Math.round((cohort.filter((x) => x.overall_pct < r.overall_pct).length / cohort.length) * 100)
          : null
        upd.run(pct, r.id)
      }
    }
  } finally {
    db.close()
  }
}

/**
 * The seed drives the real API, so every paper would otherwise show a zero-second
 * duration. Backdate started_at to a plausible time-on-paper per candidate.
 */
function backdatePapers() {
  const db = new DatabaseSync(DB_PATH)
  try {
    const personality = db.prepare(`SELECT id, submitted_at FROM assessments
      WHERE stage='personality' AND status='submitted' ORDER BY submitted_at`).all()
    const updP = db.prepare('UPDATE assessments SET started_at = ?, duration_s = ?, ends_at = ? WHERE id = ?')
    for (const [i, r] of personality.entries()) {
      if (!r.submitted_at) continue
      const minutes = 6 + ((i * 3) % 5)
      const submitted = new Date(r.submitted_at).getTime()
      const started = new Date(submitted - minutes * 60_000).toISOString()
      updP.run(started, minutes * 60, new Date(new Date(started).getTime() + 600_000).toISOString(), r.id)
    }

    const technical = db.prepare(`SELECT a.id, a.submitted_at FROM assessments a
      WHERE a.stage='technical' AND a.status='submitted' ORDER BY a.submitted_at`).all()
    const updT = db.prepare('UPDATE assessments SET started_at = ?, duration_s = ?, ends_at = ? WHERE id = ?')
    for (const [i, r] of technical.entries()) {
      const minutes = 7 + ((i * 5) % 13)
      const submitted = new Date(r.submitted_at).getTime()
      const started = new Date(submitted - minutes * 60_000).toISOString()
      updT.run(started, minutes * 60, new Date(new Date(started).getTime() + 1200_000).toISOString(), r.id)
    }
  } finally {
    db.close()
  }
}

console.log('seeding demo cohort against ' + BASE)
await addSubscribers()
for (const [i, person] of PEOPLE.entries()) await submitPaper(person, i)
for (const person of PERSONALITY_ONLY) await submitPersonalityOnly(person)
await leavePaperRunning()
backdatePapers()
recomputePercentiles()
console.log(`done — ${PEOPLE.length} technical papers, ${PERSONALITY_ONLY.length} personality-only, 1 in progress, 2 report subscribers`)
