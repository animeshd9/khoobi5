import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { db, id, now, audit, seed, ADMIN_EMAIL } from './db.js'
import {
  createSession, readSession, destroySession, issueOtp, verifyOtp,
  newTotpSecret, verifyTotp, otpauthUri, OTP_TTL_MIN,
  issueChallenge, verifyChallenge,
} from './auth.js'
import {
  buildPaper, publicQuestions, scoreTechnical, assignBand, scoreIntegrity,
  analyzePersonality, emptyPersonality,
} from './scoring.js'
import { PERSONALITY, TRAITS } from './bank/personality.js'
import {
  ensureBuiltinBank, getBank, bankForRole, bankQuestions, listBanks, importBank,
  updateQuestion, validateBank, templateCsv, templateJson, toCsv, domainLabel,
  BUILTIN_BANK_ID,
} from './banks.js'
import { sectionConfig, normalizeSections, selectedRoles, setSetting, setting, SECTION_KEYS } from './sections.js'
import { sendMail, notifyReport, otpEmailHtml, reportHtml } from './email.js'
import qrcode from 'qrcode-generator'

const DEV = process.env.DEV !== '0'
const GRACE_SECONDS = 15

mkdirSync('data/snapshots', { recursive: true })
seed()
ensureBuiltinBank()

const app = new Hono()

app.use('*', async (c, next) => {
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('X-Frame-Options', 'DENY')
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin')
  c.header('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()')
  await next()
})

// ---- request context -------------------------------------------------------
function currentUser(c) {
  return readSession(getCookie(c, 'sess'))
}
function requireUser(c) {
  const u = currentUser(c)
  if (!u) { c.status(401); return null }
  return u
}
function requireAdmin(c) {
  const u = requireUser(c)
  if (!u) return null
  if (!u.is_admin) { c.status(403); return null }
  return u
}
function json(c, data, status = 200) { c.status(status); return c.json(data) }
function fail(c, msg, status = 400) { return json(c, { error: msg }, status) }
const safeUser = (u) => ({
  id: u.id, email: u.email, name: u.name, role: u.role, years: u.years,
  resumeUrl: u.resume_url, isAdmin: !!u.is_admin, totpEnrolled: !!u.totp_confirmed_at,
})
const sessionHours = (user) => (user.is_admin ? 8 : 4)
function startSession(c, user) {
  const token = createSession(user.id, c.req.header('x-forwarded-for'), c.req.header('user-agent'), sessionHours(user))
  setCookie(c, 'sess', token, { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: sessionHours(user) * 3600 })
}
const postLoginPath = (user) => (user.is_admin ? 'admin' : (user.totp_confirmed_at ? 'profile' : 'enrol'))

// ---- rate limits (in-memory; Durable Object in production) -----------------
const buckets = new Map()
function limited(key, max, windowMs) {
  const t = Date.now()
  const b = buckets.get(key) || { n: 0, reset: t + windowMs }
  if (t > b.reset) { b.n = 0; b.reset = t + windowMs }
  b.n++
  buckets.set(key, b)
  return b.n > max
}

// ---- dev-only convenience: local sign-in without the OTP round-trip ---------
if (DEV) {
  app.get('/api/dev/login/:email', (c) => {
    const email = decodeURIComponent(c.req.param('email')).toLowerCase()
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email)
    if (!user) return fail(c, 'No such demo user.', 404)
    const token = createSession(user.id, '127.0.0.1', 'dev-login', sessionHours(user))
    setCookie(c, 'sess', token, { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: sessionHours(user) * 3600 })
    return c.redirect(user.is_admin ? '/#/admin' : '/#/reports')
  })
}

// ---- meta ------------------------------------------------------------------
app.get('/api/config', (c) => {
  // Domain labels for every domain any live bank can draw, so the client can
  // render blueprint/summary tables without a second round-trip.
  const domains = new Set()
  for (const b of listBanks()) {
    const bank = getBank(b.id)
    if (!bank) continue
    for (const key of Object.keys(bank.blueprint)) domains.add(key)
  }
  return c.json({
    dev: DEV,
    adminEmail: DEV ? ADMIN_EMAIL : undefined,
    sections: sectionConfig(),
    sectionOrder: SECTION_KEYS,
    roles: selectedRoles(),
    otpTtlMinutes: OTP_TTL_MIN,
    traits: TRAITS,
    domainLabels: Object.fromEntries([...domains].map((d) => [d, domainLabel(d)])),
    version: readFileSync('VERSION', 'utf8').trim(),
  })
})

// ---- registration / auth ---------------------------------------------------
app.post('/api/register', async (c) => {
  const ip = c.req.header('x-forwarded-for') || 'local'
  if (!DEV && limited(`reg:${ip}`, 12, 3600_000)) return fail(c, 'Too many registrations from this address.', 429)
  const b = await c.req.json().catch(() => ({}))
  const email = String(b.email || '').trim().toLowerCase()
  const name = String(b.name || '').trim()
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(c, 'Enter a valid email address.')
  if (name.length < 2) return fail(c, 'Enter your full name.')
  if (!b.consent) return fail(c, 'Camera and data-retention consent is required.')

  let user = db.prepare('SELECT * FROM users WHERE email = ?').get(email)
  if (!user) {
    db.prepare(`INSERT INTO users (id,email,name,role,years,resume_url,consent,status,created_at)
                VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(id(), email, name, String(b.role || '').slice(0, 80), Number(b.years) || 0,
        String(b.resumeUrl || '').slice(0, 300), 1, 'pending', now())
    user = db.prepare('SELECT * FROM users WHERE email = ?').get(email)
    audit(user.id, 'register', user.id, email)
  } else {
    db.prepare('UPDATE users SET name = ?, role = ?, years = ?, resume_url = ?, consent = 1 WHERE id = ?')
      .run(name, String(b.role || '').slice(0, 80), Number(b.years) || 0, String(b.resumeUrl || '').slice(0, 300), user.id)
  }
  const code = issueOtp(user.id)
  await sendMail({ to: email, subject: 'Your SRE Hiring verification code', html: otpEmailHtml(code), template: 'otp' })
  return json(c, { ok: true, email, devOtp: DEV ? code : undefined, resendAfter: 30 })
})

app.post('/api/login', async (c) => {
  const ip = c.req.header('x-forwarded-for') || 'local'
  if (limited(`login:${ip}`, 20, 900_000)) return fail(c, 'Too many attempts. Try again later.', 429)
  const b = await c.req.json().catch(() => ({}))
  const email = String(b.email || '').trim().toLowerCase()
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email)
  // Same response either way: do not leak which emails are registered.
  if (user) {
    const code = issueOtp(user.id)
    await sendMail({ to: email, subject: 'Your SRE Hiring verification code', html: otpEmailHtml(code), template: 'otp' })
    return json(c, { ok: true, devOtp: DEV ? code : undefined })
  }
  return json(c, { ok: true, devOtp: DEV ? '000000' : undefined })
})

app.post('/api/verify', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const email = String(b.email || '').trim().toLowerCase()
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email)
  if (!user) return fail(c, 'Incorrect code.', 401)
  const r = verifyOtp(user.id, String(b.code || '').trim())
  if (!r.ok) return fail(c, r.error, 401)

  // A second factor is enforced at sign-in whenever one is enrolled.
  if (user.totp_confirmed_at) {
    const challenge = issueChallenge(user.id)
    return json(c, { ok: true, mfa: 'totp', challenge, email, devTotpHint: DEV ? 'use your authenticator app' : undefined })
  }
  db.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(user.id)
  startSession(c, user)
  audit(user.id, 'login', user.id, null)
  return json(c, { ok: true, user: safeUser(user), next: postLoginPath(user) })
})

app.post('/api/verify/totp', async (c) => {
  const ip = c.req.header('x-forwarded-for') || 'local'
  if (limited(`totp:${ip}`, 20, 900_000)) return fail(c, 'Too many attempts. Try again later.', 429)
  const b = await c.req.json().catch(() => ({}))
  const r = verifyChallenge(b.challenge, String(b.code || '').trim())
  if (!r.ok) return fail(c, r.error, 401)
  db.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(r.user.id)
  startSession(c, r.user)
  audit(r.user.id, 'login_totp', r.user.id, null)
  return json(c, { ok: true, user: safeUser(r.user), next: postLoginPath(r.user) })
})

app.get('/api/me', (c) => {
  const u = currentUser(c)
  if (!u) return fail(c, 'Not signed in.', 401)
  return json(c, { user: safeUser(u) })
})

app.post('/api/logout', (c) => {
  destroySession(getCookie(c, 'sess'))
  deleteCookie(c, 'sess', { path: '/' })
  return json(c, { ok: true })
})

// ---- TOTP enrolment --------------------------------------------------------
app.post('/api/totp/setup', (c) => {
  const u = requireUser(c); if (!u) return c.body(null, 401)
  const secret = newTotpSecret()
  db.prepare('UPDATE users SET totp_secret = ? WHERE id = ?').run(secret, u.id)
  const uri = otpauthUri(secret, u.email)
  let qrSvg = ''
  try {
    const qr = qrcode(0, 'M')
    qr.addData(uri)
    qr.make()
    qrSvg = qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true })
  } catch (e) {
    console.error('[totp] qr render failed', e)
  }
  return json(c, { secret, uri, qrSvg })
})

app.post('/api/totp/confirm', async (c) => {
  const u = requireUser(c); if (!u) return c.body(null, 401)
  const b = await c.req.json().catch(() => ({}))
  const row = db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(u.id)
  if (!row?.totp_secret) return fail(c, 'Start enrolment first.')
  if (!verifyTotp(row.totp_secret, b.code)) return fail(c, 'Code does not match. Check the clock on your device.', 401)
  db.prepare('UPDATE users SET totp_confirmed_at = ? WHERE id = ?').run(now(), u.id)
  audit(u.id, 'totp_enrolled', u.id, null)
  return json(c, { ok: true })
})

// ---- sittings (a candidate's chosen sections) ------------------------------
const parseSections = (sitting) => JSON.parse(sitting.sections_json)

function sittingRows(sitting) {
  return db.prepare('SELECT * FROM assessments WHERE sitting_id = ?').all(sitting.id)
}

function sittingState(sitting) {
  const rows = sittingRows(sitting)
  const byStage = Object.fromEntries(rows.map((r) => [r.stage, r]))
  const sections = parseSections(sitting).map((sec) => {
    const a = byStage[sec.key]
    return {
      key: sec.key, label: sec.label, minutes: sec.minutes, seconds: sec.seconds,
      status: a ? a.status : 'not_started',
      assessmentId: a?.id || null,
      overall: a?.overall_pct ?? null,
      band: a?.band ?? null,
      integrity: a?.integrity ?? null,
    }
  })
  const next = sections.find((s) => s.status === 'not_started' || s.status === 'in_progress')
  const bank = getBank(sitting.bank_id)
  return {
    id: sitting.id, status: sitting.status, createdAt: sitting.created_at,
    completedAt: sitting.completed_at,
    bankId: sitting.bank_id, bankName: bank?.name || 'SRE core bank',
    sections, next: next?.key || null, nextAssessmentId: next?.assessmentId || null,
  }
}

function currentSitting(userId) {
  return db.prepare("SELECT * FROM sittings WHERE user_id = ? AND status = 'in_progress' ORDER BY created_at DESC LIMIT 1").get(userId)
}

function getOwnedSitting(c, sittingId) {
  const u = requireUser(c)
  if (!u) return { error: 401 }
  const s = db.prepare('SELECT * FROM sittings WHERE id = ?').get(sittingId)
  if (!s) return { error: 404 }
  if (s.user_id !== u.id && !u.is_admin) return { error: 403 }
  return { user: u, s }
}

function completeSittingIfDone(sittingId) {
  if (!sittingId) return
  const s = db.prepare('SELECT * FROM sittings WHERE id = ?').get(sittingId)
  if (!s) return
  const selected = parseSections(s)
  const rows = sittingRows(s)
  const done = selected.every((sec) => rows.some((r) => r.stage === sec.key && ['submitted', 'invalidated'].includes(r.status)))
  if (done && s.status !== 'completed') {
    db.prepare("UPDATE sittings SET status='completed', completed_at=? WHERE id=?").run(now(), s.id)
  }
}

/** Create (or resume) the sitting that holds the candidate's chosen sections. */
app.post('/api/sittings', async (c) => {
  const u = requireUser(c); if (!u) return c.body(null, 401)
  const b = await c.req.json().catch(() => ({}))
  const existing = currentSitting(u.id)
  if (existing && !b.replace) return json(c, sittingState(existing))
  // A candidate must not be able to reset the clock by asking for a fresh
  // sitting once a section has started.
  if (existing && b.replace) {
    const started = db.prepare('SELECT COUNT(*) n FROM assessments WHERE sitting_id = ?').get(existing.id).n
    if (started > 0) return fail(c, 'This sitting has already started. Finish it before starting another.', 409)
  }

  const norm = normalizeSections(b.sections)
  if (!norm.ok) return fail(c, norm.errors.join(' '), 422)

  const bank = bankForRole(u.role)
  const sid = id()
  db.prepare('INSERT INTO sittings (id,user_id,bank_id,sections_json,status,created_at) VALUES (?,?,?,?,?,?)')
    .run(sid, u.id, bank.id, JSON.stringify(norm.sections), 'in_progress', now())
  audit(u.id, 'sitting_created', sid, norm.sections.map((s) => `${s.key}:${s.minutes}m`).join(','))
  return json(c, sittingState(db.prepare('SELECT * FROM sittings WHERE id = ?').get(sid)))
})

app.get('/api/sittings/current', (c) => {
  const u = requireUser(c); if (!u) return c.body(null, 401)
  const s = currentSitting(u.id)
  if (!s) return json(c, { sitting: null })
  return json(c, { sitting: sittingState(s) })
})

app.get('/api/sittings/:id', (c) => {
  const { s, error } = getOwnedSitting(c, c.req.param('id'))
  if (error) return c.body(null, error)
  return json(c, sittingState(s))
})

app.post('/api/sittings/:id/sections/:key/start', (c) => {
  const { user, s, error } = getOwnedSitting(c, c.req.param('id'))
  if (error) return c.body(null, error)
  if (s.status !== 'in_progress') return fail(c, 'This sitting is already complete.', 409)
  const key = c.req.param('key')
  const sec = parseSections(s).find((x) => x.key === key)
  if (!sec) return fail(c, 'That section is not part of this sitting.', 404)

  let a = db.prepare('SELECT * FROM assessments WHERE sitting_id = ? AND stage = ?').get(s.id, key)
  if (!a) {
    const bank = getBank(s.bank_id) || bankForRole(user.role)
    let paper = null
    try {
      paper = key === 'technical' ? JSON.stringify(buildPaper(bank)) : null
    } catch (e) {
      return fail(c, e.message, 500)
    }
    const started = new Date()
    const row = {
      id: id(), user_id: user.id, stage: key, status: 'in_progress',
      started_at: started.toISOString(),
      ends_at: new Date(started.getTime() + sec.seconds * 1000).toISOString(),
      integrity: 100, paper_json: paper, created_at: now(),
      sitting_id: s.id, bank_id: bank.id, seconds: sec.seconds,
    }
    db.prepare(`INSERT INTO assessments
      (id,user_id,stage,status,started_at,ends_at,integrity,paper_json,created_at,sitting_id,bank_id,seconds)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(row.id, row.user_id, row.stage, row.status, row.started_at, row.ends_at, row.integrity,
        row.paper_json, row.created_at, row.sitting_id, row.bank_id, row.seconds)
    a = db.prepare('SELECT * FROM assessments WHERE id = ?').get(row.id)
    audit(user.id, 'section_started', a.id, key)
  }
  return json(c, { ...assessmentState(a), sitting: sittingState(s) })
})

// ---- assessments -----------------------------------------------------------
function getOwnedAssessment(c, assessmentId) {
  const u = requireUser(c)
  if (!u) return { error: 401 }
  const a = db.prepare('SELECT * FROM assessments WHERE id = ?').get(assessmentId)
  if (!a) return { error: 404 }
  if (a.user_id !== u.id && !u.is_admin) return { error: 403 }
  return { user: u, a }
}

function bankForAssessment(a, user) {
  return getBank(a.bank_id) || bankForRole(user?.role)
}

function assessmentState(a) {
  const remaining = Math.max(0, Math.round((new Date(a.ends_at) - Date.now()) / 1000))
  const state = {
    id: a.id, stage: a.stage, status: a.status, startedAt: a.started_at,
    endsAt: a.ends_at, remaining, submitted: !!a.submitted_at,
    sittingId: a.sitting_id, seconds: a.seconds || Math.round((new Date(a.ends_at) - new Date(a.started_at)) / 1000),
  }
  if (a.stage === 'technical' && a.paper_json) {
    const paper = JSON.parse(a.paper_json)
    const bank = bankForAssessment(a)
    const answers = Object.fromEntries(
      db.prepare('SELECT question_id, choice FROM answers WHERE assessment_id = ?').all(a.id)
        .map((r) => [r.question_id, r.choice])
    )
    state.questions = publicQuestions(paper, bankQuestions(bank))
    state.answers = answers
    state.bankName = bank.name
  }
  if (a.stage === 'personality') {
    const answers = Object.fromEntries(
      db.prepare('SELECT item_id, value FROM personality WHERE assessment_id = ?').all(a.id)
        .map((r) => [r.item_id, r.value])
    )
    state.items = PERSONALITY.map(({ id, text }) => ({ id, text }))
    state.answers = answers
  }
  return state
}

/** Compatibility route used by the demo scripts: one-section sitting, started immediately. */
app.post('/api/assessments/start', async (c) => {
  const u = requireUser(c); if (!u) return c.body(null, 401)
  const b = await c.req.json().catch(() => ({}))
  const key = b.stage === 'technical' ? 'technical' : 'personality'
  let sitting = currentSitting(u.id)
  if (!sitting) {
    const norm = normalizeSections([{ key, minutes: sectionConfig()[key].defaultMinutes }])
    if (!norm.ok) return fail(c, norm.errors.join(' '), 422)
    const bank = bankForRole(u.role)
    const sid = id()
    db.prepare('INSERT INTO sittings (id,user_id,bank_id,sections_json,status,created_at) VALUES (?,?,?,?,?,?)')
      .run(sid, u.id, bank.id, JSON.stringify(norm.sections), 'in_progress', now())
    sitting = db.prepare('SELECT * FROM sittings WHERE id = ?').get(sid)
  }
  const sec = parseSections(sitting).find((x) => x.key === key)
  if (!sec) return fail(c, `This sitting does not include the ${key} section.`, 409)

  const a = db.prepare('SELECT * FROM assessments WHERE sitting_id = ? AND stage = ?').get(sitting.id, key)
  if (a) return json(c, { ...assessmentState(a), sitting: sittingState(sitting) })

  const bank = getBank(sitting.bank_id) || bankForRole(u.role)
  const started = new Date()
  const aid = id()
  db.prepare(`INSERT INTO assessments
    (id,user_id,stage,status,started_at,ends_at,integrity,paper_json,created_at,sitting_id,bank_id,seconds)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(aid, u.id, key, 'in_progress', started.toISOString(),
      new Date(started.getTime() + sec.seconds * 1000).toISOString(), 100,
      key === 'technical' ? JSON.stringify(buildPaper(bank)) : null, now(), sitting.id, bank.id, sec.seconds)
  const fresh = db.prepare('SELECT * FROM assessments WHERE id = ?').get(aid)
  audit(u.id, 'section_started', aid, key)
  return json(c, { ...assessmentState(fresh), sitting: sittingState(sitting) })
})

app.get('/api/assessments/:id', (c) => {
  const { a, error } = getOwnedAssessment(c, c.req.param('id'))
  if (error) return c.body(null, error)
  return json(assessmentState(a))
})

app.post('/api/assessments/:id/answer', async (c) => {
  const { a, error } = getOwnedAssessment(c, c.req.param('id'))
  if (error) return c.body(null, error)
  if (a.status !== 'in_progress') return fail(c, 'Assessment already submitted.', 409)
  if (new Date(a.ends_at).getTime() + GRACE_SECONDS * 1000 < Date.now()) return fail(c, 'Time expired.', 409)
  const b = await c.req.json().catch(() => ({}))
  const paper = JSON.parse(a.paper_json)
  const entry = paper.find((p) => p.qid === b.questionId)
  if (!entry) return fail(c, 'Unknown question.')
  const choice = Number.isInteger(b.choice) ? b.choice : null
  if (choice !== null && (choice < 0 || choice > 3)) return fail(c, 'Invalid choice.')
  const existing = db.prepare('SELECT id FROM answers WHERE assessment_id = ? AND question_id = ?').get(a.id, b.questionId)
  if (existing) {
    db.prepare('UPDATE answers SET choice = ?, answered_at = ? WHERE id = ?').run(choice, now(), existing.id)
  } else {
    db.prepare('INSERT INTO answers (id,assessment_id,question_id,choice,correct,weight,answered_at) VALUES (?,?,?,?,?,?,?)')
      .run(id(), a.id, b.questionId, choice, null, null, now())
  }
  return json(c, { ok: true })
})

app.post('/api/assessments/:id/personality', async (c) => {
  const { a, error } = getOwnedAssessment(c, c.req.param('id'))
  if (error) return c.body(null, error)
  if (a.status !== 'in_progress') return fail(c, 'Already submitted.', 409)
  if (new Date(a.ends_at).getTime() + GRACE_SECONDS * 1000 < Date.now()) return fail(c, 'Time expired.', 409)
  const b = await c.req.json().catch(() => ({}))
  if (!PERSONALITY.some((p) => p.id === b.itemId)) return fail(c, 'Unknown item.')
  const v = Number(b.value)
  if (!Number.isInteger(v) || v < 1 || v > 5) return fail(c, 'Value must be 1–5.')
  const existing = db.prepare('SELECT id FROM personality WHERE assessment_id = ? AND item_id = ?').get(a.id, b.itemId)
  if (existing) db.prepare('UPDATE personality SET value = ? WHERE id = ?').run(v, existing.id)
  else db.prepare('INSERT INTO personality (id,assessment_id,item_id,value) VALUES (?,?,?,?)').run(id(), a.id, b.itemId, v)
  return json(c, { ok: true, answered: db.prepare('SELECT COUNT(*) n FROM personality WHERE assessment_id = ?').get(a.id).n })
})

app.post('/api/assessments/:id/submit', async (c) => {
  const { user, a, error } = getOwnedAssessment(c, c.req.param('id'))
  if (error) return c.body(null, error)
  if (a.status !== 'in_progress') {
    return json(c, { ok: true, id: a.id, next: nextSectionAfter(user, a) })
  }

  const events = db.prepare('SELECT kind FROM proctor_events WHERE assessment_id = ?').all(a.id)
  const integrity = scoreIntegrity(events)
  const submitted = new Date()
  const duration = Math.round((submitted - new Date(a.started_at)) / 1000)
  const candidate = {
    id: user.id, name: user.name, email: user.email, role: user.role,
    years: user.years, resumeUrl: user.resume_url,
  }

  if (a.stage === 'personality') {
    const rows = db.prepare('SELECT item_id, value FROM personality WHERE assessment_id = ?').all(a.id)
    const personality = analyzePersonality(rows)
    db.prepare(`UPDATE assessments SET status='submitted', submitted_at=?, integrity=?, duration_s=?, overall_pct=NULL WHERE id=?`)
      .run(submitted.toISOString(), integrity.score, duration, a.id)
    const report = {
      kind: 'personality',
      candidate,
      assessment: {
        id: a.id, kind: 'personality', label: 'Personality', started_at: a.started_at,
        submitted_at: submitted.toISOString(), duration_s: duration,
        answered: personality.completed, total: PERSONALITY.length,
      },
      integrity: { score: integrity.score, flags: integrity.flags },
      personality,
    }
    saveReport(a.id, report)
    audit(user.id, 'personality_submitted', a.id, null)
    // A personality-only sitting ends here; a mixed sitting still owes its
    // technical report, so only notify when no technical section is selected.
    const selected = a.sitting_id
      ? parseSections(db.prepare('SELECT * FROM sittings WHERE id = ?').get(a.sitting_id))
      : []
    if (!selected.some((s) => s.key === 'technical')) {
      notifyReport(report).catch((e) => console.error('[mail] notify failed', e))
    }
    completeSittingIfDone(a.sitting_id)
    return json(c, { ok: true, id: a.id, next: nextSectionAfter(user, a) })
  }

  const bank = bankForAssessment(a, user)
  const qmap = bankQuestions(bank)
  const paper = JSON.parse(a.paper_json)
  const rows = db.prepare('SELECT question_id, choice FROM answers WHERE assessment_id = ?').all(a.id)
  const answersByQid = Object.fromEntries(rows.map((r) => [r.question_id, r.choice]))
  const result = scoreTechnical(paper, answersByQid, qmap)
  const band = assignBand(result.overall, result.domains)

  for (const entry of paper) {
    const q = qmap.get(entry.qid)
    if (!q) continue
    const correct = entry.order[answersByQid[entry.qid]] === q.a
    db.prepare('UPDATE answers SET correct = ?, weight = ? WHERE assessment_id = ? AND question_id = ?')
      .run(correct ? 1 : 0, q.weight, a.id, entry.qid)
  }

  const cohort = a.bank_id
    ? db.prepare("SELECT overall_pct FROM assessments WHERE stage='technical' AND status='submitted' AND band = ? AND bank_id = ?").all(band, a.bank_id)
    : db.prepare("SELECT overall_pct FROM assessments WHERE stage='technical' AND status='submitted' AND band = ?").all(band)
  let percentile = null
  if (cohort.length >= 10) {
    const below = cohort.filter((r) => r.overall_pct < result.overall).length
    percentile = Math.round((below / cohort.length) * 100)
  }

  const personalityAssessment = db.prepare(
    a.sitting_id
      ? "SELECT id FROM assessments WHERE sitting_id = ? AND stage='personality' AND status='submitted' ORDER BY submitted_at DESC LIMIT 1"
      : "SELECT id FROM assessments WHERE user_id = ? AND stage='personality' AND status='submitted' ORDER BY submitted_at DESC LIMIT 1"
  ).get(a.sitting_id || user.id)
  const personality = personalityAssessment
    ? analyzePersonality(db.prepare('SELECT item_id, value FROM personality WHERE assessment_id = ?').all(personalityAssessment.id))
    : emptyPersonality()

  db.prepare(`UPDATE assessments SET status='submitted', submitted_at=?, score_raw=?, score_max=?,
              overall_pct=?, band=?, percentile=?, integrity=?, duration_s=? WHERE id=?`)
    .run(submitted.toISOString(), result.raw, result.max, result.overall, band, percentile, integrity.score, duration, a.id)

  const report = {
    kind: 'technical',
    candidate,
    bank: { id: bank.id, name: bank.name, role: bank.role },
    assessment: {
      id: a.id, kind: 'technical', band, overall: result.overall, percentile, integrity,
      duration_s: duration, answered: result.answered, total: result.total,
      domains: result.domains, started_at: a.started_at, submitted_at: submitted.toISOString(),
    },
    integrity: { score: integrity.score, flags: integrity.flags },
    personality,
  }
  saveReport(a.id, report)
  audit(user.id, 'technical_submitted', a.id, `${band} ${result.overall}%`)

  notifyReport(report).catch((e) => console.error('[mail] notify failed', e))
  completeSittingIfDone(a.sitting_id)
  return json(c, { ok: true, id: a.id, next: nextSectionAfter(user, a) })
})

function saveReport(assessmentId, report) {
  db.prepare('DELETE FROM reports WHERE assessment_id = ?').run(assessmentId)
  db.prepare('INSERT INTO reports (id,assessment_id,payload,created_at) VALUES (?,?,?,?)')
    .run(id(), assessmentId, JSON.stringify(report), now())
}

/** What should the client open after submitting this section? */
function nextSectionAfter(user, a) {
  if (a.sitting_id) {
    const s = db.prepare('SELECT * FROM sittings WHERE id = ?').get(a.sitting_id)
    if (s) {
      const state = sittingState(s)
      if (state.next) return { section: state.next, assessmentId: state.nextAssessmentId }
      const technical = state.sections.find((x) => x.key === 'technical' && x.status === 'submitted')
      return { section: null, assessmentId: technical?.assessmentId || null, done: true }
    }
  }
  return { section: a.stage === 'personality' ? 'technical' : null, done: a.stage === 'technical' }
}

app.post('/api/assessments/:id/event', async (c) => {
  const { a, error } = getOwnedAssessment(c, c.req.param('id'))
  if (error) return c.body(null, error)
  const b = await c.req.json().catch(() => ({}))
  const kind = String(b.kind || '').slice(0, 40)
  if (!kind) return fail(c, 'Missing kind.')
  db.prepare('INSERT INTO proctor_events (id,assessment_id,kind,detail,at) VALUES (?,?,?,?,?)')
    .run(id(), a.id, kind, String(b.detail || '').slice(0, 200), now())
  return json(c, { ok: true })
})

app.post('/api/assessments/:id/snapshot', async (c) => {
  const { a, error } = getOwnedAssessment(c, c.req.param('id'))
  if (error) return c.body(null, error)
  const b = await c.req.json().catch(() => ({}))
  const m = /^data:image\/jpeg;base64,(.+)$/.exec(String(b.image || ''))
  if (!m) return fail(c, 'Expected a JPEG data URL.')
  const buf = Buffer.from(m[1], 'base64')
  if (buf.length > 400_000) return fail(c, 'Snapshot too large.')
  const ts = Date.now()
  const key = `${a.id}/${ts}.jpg`
  const path = `data/snapshots/${a.id}-${ts}.jpg`
  writeFileSync(path, buf)
  db.prepare('INSERT INTO snapshots (id,assessment_id,object_key,taken_at) VALUES (?,?,?,?)')
    .run(id(), a.id, key, now())
  return json(c, { ok: true, key })
})

// ---- results ---------------------------------------------------------------
/** Percentile is cohort-relative, so it is computed on read, never frozen into the stored report. */
function livePercentile(a) {
  // Same paper, same band — otherwise a Kubernetes bank is compared with a
  // platform bank and the number means nothing.
  const cohorts = a.bank_id
    ? db.prepare("SELECT overall_pct FROM assessments WHERE stage='technical' AND status='submitted' AND band = ? AND bank_id = ?").all(a.band, a.bank_id)
    : db.prepare("SELECT overall_pct FROM assessments WHERE stage='technical' AND status='submitted' AND band = ?").all(a.band)
  if (cohorts.length < 10) return null
  return Math.round((cohorts.filter((r) => r.overall_pct < a.overall_pct).length / cohorts.length) * 100)
}

function reportPayload(a, viewer) {
  const rep = db.prepare('SELECT payload FROM reports WHERE assessment_id = ?').get(a.id)
  if (!rep) return null
  const r = JSON.parse(rep.payload)
  if (r.kind === 'technical') {
    r.assessment.percentile = livePercentile(a)
    r.assessment.duration_s = a.duration_s ?? r.assessment.duration_s
  }
  if (!viewer.is_admin) r.integrity = { score: r.integrity?.score ?? a.integrity ?? 100, flags: [] }
  return r
}

app.get('/api/assessments/:id/result', (c) => {
  const { user, a, error } = getOwnedAssessment(c, c.req.param('id'))
  if (error) return c.body(null, error)
  if (a.status !== 'submitted') return fail(c, 'Result not ready.', 404)
  const r = reportPayload(a, user)
  if (!r) return fail(c, 'Result not found.', 404)
  return json(c, { ...r, isAdmin: !!user.is_admin })
})

app.get('/api/me/reports', (c) => {
  const u = requireUser(c); if (!u) return c.body(null, 401)
  const sittings = db.prepare('SELECT * FROM sittings WHERE user_id = ? ORDER BY created_at DESC').all(u.id)
  const out = sittings.map((s) => {
    const state = sittingState(s)
    const rows = sittingRows(s)
    const byStage = Object.fromEntries(rows.map((r) => [r.stage, r]))
    state.sections = state.sections.map((sec) => {
      const a = byStage[sec.key]
      return { ...sec, report: a ? reportPayload(a, u) : null }
    })
    return state
  })
  return json(c, { sittings: out })
})

// ---- admin -----------------------------------------------------------------
app.get('/api/admin/overview', (c) => {
  if (!requireAdmin(c)) return c.body(null)
  const rows = db.prepare(`
    SELECT a.id, a.status, a.overall_pct, a.band, a.percentile, a.integrity, a.duration_s,
           a.started_at, a.submitted_at, a.sitting_id, a.stage, a.bank_id,
           (SELECT name FROM question_banks qb WHERE qb.id = a.bank_id) bank_name,
           u.name, u.email, u.role, u.years, u.resume_url
    FROM assessments a JOIN users u ON u.id = a.user_id
    WHERE a.stage='technical'
    ORDER BY a.created_at DESC`).all()
  const counts = {
    total: rows.length,
    submitted: rows.filter((r) => r.status === 'submitted').length,
    senior: rows.filter((r) => r.band === 'Senior').length,
    mid: rows.filter((r) => r.band === 'Mid').length,
    junior: rows.filter((r) => r.band === 'Junior').length,
    flagged: rows.filter((r) => r.integrity != null && r.integrity < 60).length,
  }
  // Candidates who registered (or started) but have no submitted technical paper.
  const pending = db.prepare(`
    SELECT u.id, u.name, u.email, u.role, u.years, u.created_at,
           (SELECT COUNT(*) FROM sittings s WHERE s.user_id = u.id) sittings,
           (SELECT id FROM assessments a WHERE a.user_id = u.id ORDER BY a.created_at DESC LIMIT 1) assessment_id,
           (SELECT stage FROM assessments a WHERE a.user_id = u.id ORDER BY a.created_at DESC LIMIT 1) stage,
           (SELECT status FROM assessments a WHERE a.user_id = u.id ORDER BY a.created_at DESC LIMIT 1) status,
           (SELECT MAX(created_at) FROM assessments a WHERE a.user_id = u.id) last_activity
    FROM users u
    WHERE u.is_admin = 0
      AND u.id NOT IN (SELECT user_id FROM assessments WHERE stage='technical' AND status IN ('submitted','invalidated'))
    ORDER BY u.created_at DESC`).all()
  const subs = db.prepare('SELECT email, active FROM subscribers ORDER BY created_at').all()
  const mails = db.prepare('SELECT to_addr, template, status, created_at FROM email_log ORDER BY created_at DESC LIMIT 20').all()
  const banks = listBanks()
  return json(c, { rows, counts, pending, subscribers: subs, emails: mails, banks })
})

app.get('/api/admin/assessment/:id', (c) => {
  if (!requireAdmin(c)) return c.body(null)
  const u0 = currentUser(c)
  const a = db.prepare('SELECT * FROM assessments WHERE id = ?').get(c.req.param('id'))
  if (!a) return fail(c, 'Not found.', 404)
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(a.user_id)
  const snaps = db.prepare('SELECT object_key, taken_at FROM snapshots WHERE assessment_id = ? ORDER BY taken_at').all(a.id)
  const events = db.prepare('SELECT kind, detail, at FROM proctor_events WHERE assessment_id = ? ORDER BY at').all(a.id)
  const answers = db.prepare('SELECT question_id, choice, correct FROM answers WHERE assessment_id = ?').all(a.id)
  const report = reportPayload(a, u0)
  return json(c, { report, user: safeUser(u), snapshots: snaps, events, answers, stage: a.stage })
})

app.get('/snapshots/:aid/:file', (c) => {
  const u = requireUser(c)
  if (!u) return c.body(null, 401)
  const aid = c.req.param('aid')
  const file = c.req.param('file')
  const key = `${aid}/${file}`
  const row = db.prepare('SELECT * FROM snapshots WHERE object_key = ?').get(key)
  if (!row) return c.body(null, 404)
  if (!u.is_admin) {
    const a = db.prepare('SELECT user_id FROM assessments WHERE id = ?').get(row.assessment_id)
    if (a?.user_id !== u.id) return c.body(null, 403)
  }
  const path = `data/snapshots/${aid}-${file}`
  if (!existsSync(path)) return c.body(null, 404)
  return c.body(readFileSync(path), 200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=60' })
})

app.get('/api/admin/export.csv', (c) => {
  if (!requireAdmin(c)) return c.body(null)
  const rows = db.prepare(`
    SELECT a.submitted_at, u.name, u.email, u.role, u.years, a.band, a.overall_pct, a.percentile,
           a.integrity, a.duration_s, u.resume_url
    FROM assessments a JOIN users u ON u.id = a.user_id
    WHERE a.stage='technical' AND a.status='submitted' ORDER BY a.overall_pct DESC`).all()
  const head = ['submitted_at', 'name', 'email', 'role', 'years', 'band', 'overall_pct', 'percentile', 'integrity', 'duration_s', 'resume_url']
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`
  const csv = [head.join(','), ...rows.map((r) => head.map((k) => cell(r[k])).join(','))].join('\n')
  return c.body(csv, 200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': 'attachment; filename="stage1-results.csv"',
  })
})

app.get('/api/admin/report/:id', (c) => {
  if (!requireAdmin(c)) return c.body(null)
  const u = currentUser(c)
  const a = db.prepare('SELECT * FROM assessments WHERE id = ?').get(c.req.param('id'))
  if (!a) return c.body(null, 404)
  const payload = reportPayload(a, u)
  if (!payload) return c.body(null, 404)
  return c.html(reportHtml(payload))
})

// ---- question banks --------------------------------------------------------
app.get('/api/admin/banks/template.csv', (c) => {
  if (!requireAdmin(c)) return c.body(null)
  return c.body(templateCsv(), 200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': 'attachment; filename="question-bank-template.csv"',
  })
})

app.get('/api/admin/banks/template.json', (c) => {
  if (!requireAdmin(c)) return c.body(null)
  return c.body(templateJson(), 200, {
    'content-type': 'application/json; charset=utf-8',
    'content-disposition': 'attachment; filename="question-bank-template.json"',
  })
})

app.get('/api/admin/banks', (c) => {
  if (!requireAdmin(c)) return c.body(null)
  return json(c, { banks: listBanks(), roles: selectedRoles(), builtin: BUILTIN_BANK_ID })
})

app.post('/api/admin/banks/import', async (c) => {
  const admin = requireAdmin(c); if (!admin) return c.body(null)
  const b = await c.req.json().catch(() => ({}))
  if (!b.content || typeof b.content !== 'string') return fail(c, 'Upload the bank file contents.')
  if (b.content.length > 2_000_000) return fail(c, 'Bank file is too large (2 MB limit).')
  try {
    const r = importBank({
      format: b.format || 'json', content: b.content, role: b.role, name: b.name, createdBy: admin.id,
    })
    if (!r.ok && r.questions.length === 0) {
      db.prepare('DELETE FROM question_banks WHERE id = ?').run(r.id)
      return json(c, { error: 'No usable questions in this file. Fix the errors and upload again.', validation: r }, 422)
    }
    audit(admin.id, 'bank_imported', r.id, `${r.role} · ${r.name} · ${r.questions.length} valid rows`)
    return json(c, r, 201)
  } catch (e) {
    return fail(c, e.message, 422)
  }
})

app.get('/api/admin/banks/:id/export.csv', (c) => {
  if (!requireAdmin(c)) return c.body(null)
  const bank = getBank(c.req.param('id'))
  if (!bank) return c.body(null, 404)
  const slug = (bank.name || 'bank').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  return c.body(toCsv(bank.questions), 200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="${slug}.csv"`,
  })
})

app.get('/api/admin/banks/:id/export.json', (c) => {
  if (!requireAdmin(c)) return c.body(null)
  const bank = getBank(c.req.param('id'))
  if (!bank) return c.body(null, 404)
  const slug = (bank.name || 'bank').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  const body = JSON.stringify({ role: bank.role, name: bank.name, blueprint: bank.blueprint, questions: bank.questions }, null, 2)
  return c.body(body, 200, {
    'content-type': 'application/json; charset=utf-8',
    'content-disposition': `attachment; filename="${slug}.json"`,
  })
})

app.get('/api/admin/banks/:id', (c) => {
  if (!requireAdmin(c)) return c.body(null)
  const bank = getBank(c.req.param('id'))
  if (!bank) return c.body(null, 404)
  const v = validateBank({ questions: bank.questions, blueprint: bank.blueprint })
  return json(c, {
    id: bank.id, role: bank.role, name: bank.name, version: bank.version, status: bank.status,
    source: bank.source, createdAt: bank.created_at, validatedAt: bank.validated_at,
    activatedAt: bank.activated_at, blueprint: bank.blueprint, questions: bank.questions,
    validation: { ok: v.ok, errors: v.errors, warnings: v.warnings, summary: v.summary },
    immutable: bank.status === 'active',
  })
})

app.patch('/api/admin/banks/:id/questions/:qid', async (c) => {
  const admin = requireAdmin(c); if (!admin) return c.body(null)
  const b = await c.req.json().catch(() => ({}))
  const r = updateQuestion(c.req.param('id'), c.req.param('qid'), b)
  if (r.error) return fail(c, r.error, r.status || 400)
  audit(admin.id, 'bank_question_edited', c.req.param('id'), c.req.param('qid'))
  return json(c, r)
})

app.post('/api/admin/banks/:id/validate', (c) => {
  const admin = requireAdmin(c); if (!admin) return c.body(null)
  const bank = getBank(c.req.param('id'))
  if (!bank) return c.body(null, 404)
  if (bank.status === 'active') return fail(c, 'This bank is already in use. Import a new version instead.', 409)
  const v = validateBank({ questions: bank.questions, blueprint: bank.blueprint })
  if (!v.ok) return json(c, { error: 'Fix the validation errors first.', validation: v }, 422)
  db.prepare("UPDATE question_banks SET status='validated', validated_by=?, validated_at=? WHERE id=?")
    .run(admin.id, now(), bank.id)
  audit(admin.id, 'bank_validated', bank.id, `${bank.name} · ${v.questions.length} questions`)
  return json(c, { ok: true, status: 'validated', validation: v })
})

app.post('/api/admin/banks/:id/activate', (c) => {
  const admin = requireAdmin(c); if (!admin) return c.body(null)
  const bank = getBank(c.req.param('id'))
  if (!bank) return c.body(null, 404)
  if (bank.status !== 'validated' && bank.status !== 'active') {
    return fail(c, 'A bank must be reviewed and marked validated before it can be used.', 409)
  }
  db.prepare("UPDATE question_banks SET status='archived' WHERE role = ? AND id <> ? AND status='active'").run(bank.role, bank.id)
  db.prepare("UPDATE question_banks SET status='active', activated_at=? WHERE id=?").run(now(), bank.id)
  audit(admin.id, 'bank_activated', bank.id, bank.role)
  return json(c, { ok: true, activeBankId: bank.id })
})

app.post('/api/admin/banks/:id/archive', (c) => {
  const admin = requireAdmin(c); if (!admin) return c.body(null)
  const bank = getBank(c.req.param('id'))
  if (!bank) return c.body(null, 404)
  if (bank.status === 'active') return fail(c, 'Activate another bank first — this one is in use.', 409)
  db.prepare("UPDATE question_banks SET status='archived' WHERE id=?").run(bank.id)
  audit(admin.id, 'bank_archived', bank.id, null)
  return json(c, { ok: true })
})

app.delete('/api/admin/banks/:id', (c) => {
  const admin = requireAdmin(c); if (!admin) return c.body(null)
  const bank = getBank(c.req.param('id'))
  if (!bank) return c.body(null, 404)
  if (bank.status === 'active') return fail(c, 'An active bank cannot be deleted.', 409)
  db.prepare('DELETE FROM question_banks WHERE id = ?').run(bank.id)
  audit(admin.id, 'bank_deleted', bank.id, bank.name)
  return json(c, { ok: true })
})

app.get('/api/admin/settings', (c) => {
  if (!requireAdmin(c)) return c.body(null)
  return json(c, { sections: sectionConfig(), roles: selectedRoles() })
})

app.put('/api/admin/settings', async (c) => {
  const admin = requireAdmin(c); if (!admin) return c.body(null)
  const b = await c.req.json().catch(() => ({}))
  const defs = sectionConfig()
  for (const [key, patch] of Object.entries(b.sections || {})) {
    const def = defs[key]
    if (!def) continue
    if (patch.enabled !== undefined) setSetting(`section.${key}.enabled`, patch.enabled ? '1' : '0')
    const max = Number(patch.maxMinutes)
    if (Number.isFinite(max)) {
      setSetting(`section.${key}.max_minutes`, Math.max(SECTION_KEYS.includes(key) ? 5 : 5, Math.min(180, Math.round(max))))
    }
    const dflt = Number(patch.defaultMinutes)
    if (Number.isFinite(dflt)) {
      setSetting(`section.${key}.default_minutes`, Math.max(def.minMinutes, Math.min(Number(setting(`section.${key}.max_minutes`, def.maxMinutes)), Math.round(dflt))))
    }
  }
  audit(admin.id, 'settings_updated', null, JSON.stringify(b.sections || {}))
  return json(c, { ok: true, sections: sectionConfig() })
})

// ---- subscribers / invalidation -------------------------------------------
app.post('/api/admin/subscribers', async (c) => {
  const admin = requireAdmin(c); if (!admin) return c.body(null)
  const b = await c.req.json().catch(() => ({}))
  const email = String(b.email || '').trim().toLowerCase()
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(c, 'Enter a valid email.')
  db.prepare('INSERT OR IGNORE INTO subscribers (id,email,active,created_at) VALUES (?,?,1,?)').run(id(), email, now())
  audit(admin.id, 'subscriber_added', null, email)
  return json(c, { ok: true })
})

app.post('/api/admin/subscribers/:email/toggle', (c) => {
  const admin = requireAdmin(c); if (!admin) return c.body(null)
  const email = decodeURIComponent(c.req.param('email'))
  const row = db.prepare('SELECT * FROM subscribers WHERE email = ?').get(email)
  if (!row) return fail(c, 'Not found.', 404)
  db.prepare('UPDATE subscribers SET active = ? WHERE email = ?').run(row.active ? 0 : 1, email)
  audit(admin.id, 'subscriber_toggled', null, email)
  return json(c, { ok: true })
})

app.post('/api/admin/invalidate/:id', async (c) => {
  const admin = requireAdmin(c); if (!admin) return c.body(null)
  const a = db.prepare("SELECT * FROM assessments WHERE id = ? AND stage='technical'").get(c.req.param('id'))
  if (!a) return fail(c, 'Not found.', 404)
  db.prepare("UPDATE assessments SET status='invalidated' WHERE id = ?").run(a.id)
  audit(admin.id, 'assessment_invalidated', a.id, null)
  completeSittingIfDone(a.sitting_id)
  return json(c, { ok: true })
})

// ---- static ----------------------------------------------------------------
app.use('/assets/*', serveStatic({ root: './public' }))
app.use('/app.css', serveStatic({ root: './public' }))
app.use('/app.js', serveStatic({ root: './public' }))
app.use('/vendor/*', serveStatic({ root: './public' }))
app.get('*', serveStatic({ path: './public/index.html' }))

const port = Number(process.env.PORT || 5173)
serve({ fetch: app.fetch, port }, (info) => {
  console.log(`\n  SRE Hiring demo  ->  http://localhost:${info.port}`)
  console.log(`  admin login: ${ADMIN_EMAIL}  (OTP printed in this console)\n`)
})
