import { Hono } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import qrcode from 'qrcode-generator'
import { TECHNICAL, BLUEPRINT } from './bank/technical.js'
import { PERSONALITY, TRAITS } from './bank/personality.js'
import { buildPaper, publicQuestions, scoreTechnical, assignBand, scoreIntegrity, analyzePersonality, emptyPersonality } from './scoring.js'
import { domainLabel } from './domain-label.js'

const app = new Hono()
const now = () => new Date().toISOString()
const id = () => crypto.randomUUID()
const json = (c, data, status = 200) => c.json(data, status)
const fail = (c, error, status = 400) => json(c, { error }, status)
const encoder = new TextEncoder()
const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('')
const sha256 = async (value) => hex(await crypto.subtle.digest('SHA-256', encoder.encode(String(value))))
const cleanUser = (u) => ({
  id: u.id, email: u.email, name: u.name, role: u.role, years: u.years,
  resumeUrl: u.resume_url, isAdmin: !!u.is_admin, totpEnrolled: !!u.totp_confirmed_at,
})
const COOKIE = 'sess'
const SECTION_DEFS = {
  personality: { key: 'personality', label: 'Personality', short: '25 Likert items on how you work.', order: 10, defaultMinutes: 10, minMinutes: 5, maxMinutes: 30 },
  technical: { key: 'technical', label: 'Technical', short: 'Weighted MCQs for the role you applied for.', order: 20, defaultMinutes: 20, minMinutes: 10, maxMinutes: 60 },
}
const SECTION_KEYS = ['personality', 'technical']
const LEVEL_WEIGHT = { junior: 1, mid: 1.5, senior: 2 }
const CSV_HEADER = ['id', 'domain', 'level', 'weight', 'question', 'option_a', 'option_b', 'option_c', 'option_d', 'correct', 'why']

async function setting(db, key, fallback) {
  const row = await db.prepare('SELECT value FROM settings WHERE key=?').bind(key).first()
  return row ? row.value : String(fallback)
}

async function sectionConfig(db) {
  return Object.fromEntries(await Promise.all(SECTION_KEYS.map(async (key) => {
    const def = SECTION_DEFS[key]
    const enabled = await setting(db, `section.${key}.enabled`, '1')
    const dflt = Number(await setting(db, `section.${key}.default_minutes`, def.defaultMinutes))
    const max = Number(await setting(db, `section.${key}.max_minutes`, def.maxMinutes))
    return [key, { ...def, enabled: enabled !== '0',
      defaultMinutes: Number.isFinite(dflt) ? dflt : def.defaultMinutes,
      maxMinutes: Number.isFinite(max) ? max : def.maxMinutes }]
  })))
}

async function selectedRoles(db) {
  const rows = await db.prepare("SELECT DISTINCT role FROM question_banks WHERE status='active'").all()
  return [...new Set(['SRE', 'DevOps Engineer', 'DevSecOps Engineer', 'Platform Engineer',
    'Infrastructure Engineer', 'Engineering Manager', ...rows.results.map((r) => r.role)])].sort()
}

async function bankSummary(db) {
  const rows = await db.prepare('SELECT * FROM question_banks ORDER BY created_at DESC').all()
  return rows.results.map((row) => {
    const blueprint = JSON.parse(row.blueprint_json)
    const questions = JSON.parse(row.questions_json)
    return { id: row.id, role: row.role, name: row.name, version: row.version, status: row.status,
      source: row.source, createdAt: row.created_at, validatedAt: row.validated_at,
      activatedAt: row.activated_at, questions: questions.length,
      used: Object.values(blueprint).reduce((a, b) => a + b, 0), domains: Object.keys(blueprint).length,
      canDelete: row.status !== 'active' }
  })
}
async function bankName(db, bankId) {
  const row = bankId ? await db.prepare('SELECT name FROM question_banks WHERE id=?').bind(bankId).first() : null
  return row?.name || 'SRE core bank'
}

async function audit(db, actor, action, target = null, detail = null) {
  await db.prepare('INSERT INTO audit_log (id,actor_id,action,target,detail,at) VALUES (?,?,?,?,?,?)')
    .bind(id(), actor, action, target, detail, now()).run()
}

function parseCsv(text) {
  const src = String(text).replace(/^\uFEFF/, '')
  const rows = []
  let row = [], field = '', quoted = false
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++ } else quoted = false
      } else field += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') { row.push(field); field = '' }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = '' }
    else if (ch !== '\r') field += ch
  }
  if (field.length || row.length) { row.push(field); rows.push(row) }
  return rows.filter((r) => r.some((v) => String(v).trim()))
}

function csvToQuestions(text) {
  const rows = parseCsv(text)
  if (rows.length < 2) throw new Error('CSV has a header but no question rows.')
  const header = rows[0].map((v) => String(v).trim().toLowerCase().replace(/\s+/g, '_'))
  const find = (...names) => names.map((name) => header.indexOf(name)).find((index) => index >= 0) ?? -1
  const cols = {
    id: find('id', 'question_id'), domain: find('domain', 'topic', 'category'),
    level: find('level', 'difficulty'), weight: find('weight', 'marks'),
    q: find('question', 'stem', 'text'),
    a1: find('option_a', 'optiona', 'a', 'option_1', 'option1'),
    a2: find('option_b', 'optionb', 'b', 'option_2', 'option2'),
    a3: find('option_c', 'optionc', 'c', 'option_3', 'option3'),
    a4: find('option_d', 'optiond', 'd', 'option_4', 'option4'),
    correct: find('correct', 'answer', 'correct_answer'),
    why: find('why', 'explanation', 'rationale'),
  }
  if (cols.q < 0 || cols.correct < 0 || cols.a1 < 0 || cols.a2 < 0 || cols.a3 < 0 || cols.a4 < 0) {
    throw new Error('CSV header must include question, option_a–option_d and correct.')
  }
  const cell = (r, col) => col >= 0 ? r[col] ?? '' : ''
  return rows.slice(1).map((r) => ({
    id: cell(r, cols.id), domain: cell(r, cols.domain), level: cell(r, cols.level),
    weight: cell(r, cols.weight), q: cell(r, cols.q),
    o: [cell(r, cols.a1), cell(r, cols.a2), cell(r, cols.a3), cell(r, cols.a4)],
    a: cell(r, cols.correct), why: cell(r, cols.why),
  }))
}

function validateBank(input) {
  const errors = [], warnings = [], questions = [], seen = new Set()
  const rawQuestions = input?.questions
  if (!Array.isArray(rawQuestions) || !rawQuestions.length) {
    return { ok: false, errors: ['No questions found.'], warnings, questions, blueprint: {}, summary: null }
  }
  const clean = (x) => String(x ?? '').trim()
  rawQuestions.forEach((raw, index) => {
    const line = index + 1
    const addError = (text) => errors.push(`Row ${line}: ${text}`)
    if (!raw || typeof raw !== 'object') { addError('not an object'); return }
    const q = clean(raw.q ?? raw.question ?? raw.stem)
    const qid = clean(raw.id || '') || `q-${line}`
    const opts = (Array.isArray(raw.o) ? raw.o : [raw.option_a ?? raw.a1, raw.option_b ?? raw.a2, raw.option_c ?? raw.a3, raw.option_d ?? raw.a4]).map(clean)
    const domain = clean(raw.domain || '').toLowerCase()
    const level = clean(raw.level || 'mid').toLowerCase()
    const weight = raw.weight == null || raw.weight === '' ? LEVEL_WEIGHT[level] : Number(raw.weight)
    if (q.length < 8) addError('question text is shorter than 8 characters')
    if (!/^[a-z0-9][a-z0-9_.-]{1,39}$/i.test(qid)) addError('id must be 2–40 letters, digits, dot, dash or underscore')
    if (seen.has(qid.toLowerCase())) addError(`duplicate id "${qid}"`)
    seen.add(qid.toLowerCase())
    if (!/^[a-z0-9][a-z0-9_-]{1,29}$/.test(domain)) addError('domain is missing or invalid')
    if (!Object.hasOwn(LEVEL_WEIGHT, level)) addError(`level must be one of ${Object.keys(LEVEL_WEIGHT).join(', ')}`)
    if (!Number.isFinite(weight) || weight <= 0 || weight > 10) addError('weight must be a positive number')
    if (opts.length !== 4) addError('exactly four options are required')
    if (opts.some((o) => !o)) addError('every option needs text')
    if (new Set(opts.map((o) => o.toLowerCase())).size !== opts.length) addError('options must be distinct')
    const rawAnswer = raw.a ?? raw.correct ?? raw.answer
    let answer = -1
    if (typeof rawAnswer === 'number' && Number.isInteger(rawAnswer) && rawAnswer >= 0 && rawAnswer <= 3) answer = rawAnswer
    else {
      const value = clean(rawAnswer)
      if (/^[A-Da-d]$/.test(value)) answer = 'ABCD'.indexOf(value.toUpperCase())
      else if (/^[1-4]$/.test(value)) answer = Number(value) - 1
      else answer = opts.findIndex((o) => o.toLowerCase() === value.toLowerCase())
    }
    if (answer < 0) addError(rawAnswer == null || rawAnswer === '' ? 'correct answer is missing' : 'correct must be A–D, 1–4, or the exact option text')
    if (q.length < 8 || !/^[a-z0-9][a-z0-9_-]{1,29}$/.test(domain) || !Object.hasOwn(LEVEL_WEIGHT, level) ||
        opts.length !== 4 || opts.some((o) => !o) || answer < 0) return
    questions.push({ id: qid, domain, level, weight, q, o: opts, a: answer, why: clean(raw.why || raw.explanation || '') })
  })
  const available = {}
  for (const q of questions) available[q.domain] = (available[q.domain] || 0) + 1
  const blueprint = {}
  if (input.blueprint && typeof input.blueprint === 'object' && !Array.isArray(input.blueprint)) {
    for (const [rawDomain, rawCount] of Object.entries(input.blueprint)) {
      const domain = clean(rawDomain).toLowerCase(), count = Number(rawCount)
      if (!available[domain]) { errors.push(`Blueprint names domain "${domain}" but no questions use it.`); continue }
      if (!Number.isInteger(count) || count < 1) { errors.push(`Blueprint count for "${domain}" must be a positive integer.`); continue }
      if (count > available[domain]) { errors.push(`Blueprint wants ${count} "${domain}" questions but only ${available[domain]} exist.`); continue }
      blueprint[domain] = count
    }
    for (const domain of Object.keys(available)) if (!blueprint[domain]) warnings.push(`Domain "${domain}" has questions but is not in the blueprint, so they will not be drawn.`)
  } else Object.assign(blueprint, available)
  const drawn = Object.values(blueprint).reduce((a, b) => a + b, 0)
  if (!drawn) errors.push('Blueprint draws zero questions.')
  if (drawn > 100) warnings.push(`Blueprint draws ${drawn} questions — that is a long paper.`)
  return {
    ok: errors.length === 0, errors, warnings, questions, blueprint,
    summary: { questions: questions.length, drawn, domains: Object.keys(blueprint).length,
      byDomain: Object.fromEntries(Object.entries(available).map(([domain, n]) => [domain, { available: n, drawn: blueprint[domain] || 0 }])),
      levels: Object.fromEntries(Object.keys(LEVEL_WEIGHT).map((level) => [level, questions.filter((q) => q.level === level).length])) },
  }
}

function questionsCsv(questions) {
  const cell = (value) => {
    const text = String(value ?? '')
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }
  return [CSV_HEADER.join(','), ...questions.map((q) => [
    q.id, q.domain, q.level, q.weight, q.q, ...q.o, 'ABCD'[q.a], q.why || '',
  ].map(cell).join(','))].join('\n')
}

async function workerReportHtml(report) {
  const esc = (value) => String(value ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]))
  return `<!doctype html><html><body style="font:15px system-ui,sans-serif"><h1>SRE Hiring assessment report</h1>
    <h2>${esc(report.candidate.name)}</h2><p>${esc(report.candidate.email)} · ${esc(report.candidate.role)}</p>
    <pre>${esc(JSON.stringify(report, null, 2))}</pre></body></html>`
}

async function notifyWorkerReport(db, env, report) {
  const admin = await db.prepare('SELECT email FROM users WHERE is_admin=1 LIMIT 1').first()
  const subscribers = await db.prepare('SELECT email FROM subscribers WHERE active=1').all()
  const recipients = [...new Set([admin?.email || env.ADMIN_EMAIL, ...subscribers.results.map((r) => r.email)].filter(Boolean))]
  const subject = report.kind === 'personality'
    ? `[Stage 1] ${report.candidate.name} — personality profile`
    : `[Stage 1] ${report.candidate.name} — ${report.assessment.band} · ${report.assessment.overall}%`
  const html = await workerReportHtml(report)
  for (const to of recipients) {
    let status = 'preview', providerId = null
    if (env.BREVO_API_KEY) {
      try {
        const response = await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST', headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json' },
          body: JSON.stringify({ sender: { email: env.MAIL_FROM || 'hiring@example.invalid', name: 'SRE Hiring' },
            to: [{ email: to }], subject, htmlContent: html }),
        })
        status = response.ok ? 'sent' : `failed:${response.status}`
        if (response.ok) providerId = (await response.json())?.messageId || null
      } catch (error) { status = `failed:${error.message}` }
    }
    await db.prepare('INSERT INTO email_log (id,to_addr,template,status,provider_id,created_at) VALUES (?,?,?,?,?,?)')
      .bind(id(), to, 'stage1-report', status, providerId, now()).run()
  }
}

async function signature(secret, value) {
  if (!secret) throw new Error('SESSION_SECRET must be configured for Worker authentication.')
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(value)))
}

async function loadBank(db, bankId) {
  const row = bankId
    ? await db.prepare('SELECT * FROM question_banks WHERE id=?').bind(bankId).first()
    : null
  const bank = row || await db.prepare("SELECT * FROM question_banks WHERE status='active' AND role='SRE' ORDER BY activated_at DESC LIMIT 1").first()
  return bank
    ? { id: bank.id, role: bank.role, name: bank.name, blueprint: JSON.parse(bank.blueprint_json), questions: JSON.parse(bank.questions_json) }
    : { id: 'bank-sre-builtin', role: 'SRE', name: 'SRE core bank', blueprint: BLUEPRINT, questions: TECHNICAL }
}

async function dbUser(db, email) {
  return db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first()
}

async function ensureBuiltin(db, adminEmail = '') {
  if (adminEmail) {
    const admin = await db.prepare('SELECT id FROM users WHERE email=?').bind(adminEmail).first()
    if (!admin) {
      await db.prepare(`INSERT INTO users (id,email,name,role,years,consent,status,is_admin,created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).bind(id(), adminEmail, 'Hiring Admin', 'admin', 0, 1, 'active', 1, now()).run()
    }
  }
  const builtin = await db.prepare('SELECT id FROM question_banks WHERE id=?').bind('bank-sre-builtin').first()
  if (!builtin) await db.prepare(`INSERT INTO question_banks
    (id,role,name,version,status,blueprint_json,questions_json,source,created_by,created_at,validated_by,validated_at,activated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind('bank-sre-builtin', 'SRE', 'SRE core bank', 1, 'active', JSON.stringify(BLUEPRINT),
      JSON.stringify(TECHNICAL), 'builtin', null, now(), 'system', now(), now()).run()
}

async function currentUser(c) {
  const token = getCookie(c, COOKIE)
  if (!token || !token.includes('.')) return null
  const [sid, mac] = token.split('.')
  const expected = await signature(c.env.SESSION_SECRET || '', sid)
  if (mac.length !== expected.length || !timingSafeHex(mac, expected)) return null
  const row = await c.env.DB.prepare('SELECT * FROM sessions WHERE id = ? AND token_hash = ? AND expires_at > ?')
    .bind(sid, expected, now()).first()
  return row ? c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(row.user_id).first() : null
}

function timingSafeHex(a, b) {
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

async function requireUser(c) {
  const user = await currentUser(c)
  if (!user) c.status(401)
  return user
}

async function startSession(c, user) {
  const sid = hex(crypto.getRandomValues(new Uint8Array(24)))
  const tokenMac = await signature(c.env.SESSION_SECRET || '', sid)
  const hours = user.is_admin ? 8 : 4
  await c.env.DB.prepare('INSERT INTO sessions (id,user_id,token_hash,expires_at,ip,ua,created_at) VALUES (?,?,?,?,?,?,?)')
    .bind(sid, user.id, tokenMac, new Date(Date.now() + hours * 3600000).toISOString(),
      c.req.header('cf-connecting-ip') || '', c.req.header('user-agent') || '', now()).run()
  setCookie(c, COOKIE, `${sid}.${tokenMac}`, { httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: hours * 3600 })
}

async function ownedAssessment(c, assessmentId) {
  const user = await requireUser(c)
  if (!user) return { error: 401 }
  const assessment = await c.env.DB.prepare('SELECT * FROM assessments WHERE id = ?').bind(assessmentId).first()
  if (!assessment) return { error: 404 }
  if (assessment.user_id !== user.id && !user.is_admin) return { error: 403 }
  return { user, assessment }
}

async function assessmentState(db, assessment, paper, answers = {}) {
  const remaining = Math.max(0, Math.round((new Date(assessment.ends_at) - Date.now()) / 1000))
  const out = {
    id: assessment.id, stage: assessment.stage, status: assessment.status,
    startedAt: assessment.started_at, endsAt: assessment.ends_at, remaining,
    submitted: !!assessment.submitted_at, sittingId: assessment.sitting_id, seconds: assessment.seconds,
  }
  if (assessment.stage === 'technical' && paper) {
    const bank = await loadBank(db, assessment.bank_id)
    out.questions = publicQuestions(paper, new Map(bank.questions.map((q) => [q.id, q])))
    out.answers = answers
    out.bankName = bank.name
  } else if (assessment.stage === 'personality') {
    out.items = PERSONALITY.map(({ id: itemId, text }) => ({ id: itemId, text }))
    out.answers = answers
  }
  return out
}

app.use('*', async (c, next) => {
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('X-Frame-Options', 'DENY')
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin')
  c.header('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()')
  await next()
})

app.get('/api/config', async (c) => {
  await ensureBuiltin(c.env.DB, c.env.ADMIN_EMAIL || '')
  const banks = await c.env.DB.prepare("SELECT blueprint_json FROM question_banks WHERE status='active'").all()
  const domains = [...new Set(banks.results.flatMap((b) => Object.keys(JSON.parse(b.blueprint_json))))]
  return json(c, {
    dev: c.env.DEV === '1', adminEmail: c.env.DEV === '1' ? (c.env.ADMIN_EMAIL || 'admin@example.invalid') : undefined,
    snapshotsEnabled: c.env.SNAPSHOTS_ENABLED !== '0',
    sections: await sectionConfig(c.env.DB),
    sectionOrder: SECTION_KEYS, roles: await selectedRoles(c.env.DB),
    otpTtlMinutes: 10, traits: TRAITS, domainLabels: Object.fromEntries(domains.map((d) => [d, domainLabel(d)])),
    version: 'cloudflare',
  })
})

app.post('/api/register', async (c) => {
  await ensureBuiltin(c.env.DB)
  const b = await c.req.json().catch(() => ({}))
  const email = String(b.email || '').trim().toLowerCase()
  const name = String(b.name || '').trim()
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(c, 'Enter a valid email address.')
  if (name.length < 2) return fail(c, 'Enter your full name.')
  if (!b.consent) return fail(c, 'Camera and data-retention consent is required.')
  let user = await dbUser(c.env.DB, email)
  if (!user) {
    const userId = id()
    await c.env.DB.prepare(`INSERT INTO users (id,email,name,role,years,resume_url,consent,status,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).bind(userId, email, name, String(b.role || '').slice(0, 80),
      Number(b.years) || 0, String(b.resumeUrl || '').slice(0, 300), 1, 'pending', now()).run()
    user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first()
  } else {
    await c.env.DB.prepare('UPDATE users SET name=?,role=?,years=?,resume_url=?,consent=1 WHERE id=?')
      .bind(name, String(b.role || '').slice(0, 80), Number(b.years) || 0, String(b.resumeUrl || '').slice(0, 300), user.id).run()
  }
  return sendOtp(c, user)
})

app.post('/api/login', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const user = await dbUser(c.env.DB, String(b.email || '').trim().toLowerCase())
  if (user) return sendOtp(c, user)
  return json(c, { ok: true, devOtp: c.env.DEV === '1' ? '000000' : undefined })
})

async function sendOtp(c, user) {
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 900000 + 100000)
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)))
  const otpId = id()
  const expires = new Date(Date.now() + 10 * 60000).toISOString()
  await c.env.DB.prepare('UPDATE otp_codes SET consumed_at=? WHERE user_id=? AND consumed_at IS NULL').bind(now(), user.id).run()
  await c.env.DB.prepare('INSERT INTO otp_codes (id,user_id,code_hash,salt,expires_at,attempts,created_at) VALUES (?,?,?,?,?,0,?)')
    .bind(otpId, user.id, await sha256(code + salt), salt, expires, now()).run()
  let status = 'preview'
  let providerId = null
  if (c.env.BREVO_API_KEY) {
    const from = c.env.MAIL_FROM || 'hiring@example.invalid'
    try {
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST', headers: { 'api-key': c.env.BREVO_API_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ sender: { email: from, name: 'SRE Hiring' }, to: [{ email: user.email }],
          subject: 'Your SRE Hiring verification code', htmlContent: `<p>Your verification code is <strong>${code}</strong>. It expires in 10 minutes.</p>` }),
      })
      status = res.ok ? 'sent' : `failed:${res.status}`
      if (res.ok) providerId = (await res.json())?.messageId || null
    } catch (e) { status = `failed:${e.message}` }
  }
  await c.env.DB.prepare('INSERT INTO email_log (id,to_addr,template,status,provider_id,created_at) VALUES (?,?,?,?,?,?)')
    .bind(id(), user.email, 'otp', status, providerId, now()).run()
  return json(c, { ok: true, email: user.email, devOtp: c.env.DEV === '1' ? code : undefined, resendAfter: 30 })
}

app.post('/api/verify', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const user = await dbUser(c.env.DB, String(b.email || '').trim().toLowerCase())
  if (!user) return fail(c, 'Incorrect code.', 401)
  const row = await c.env.DB.prepare('SELECT * FROM otp_codes WHERE user_id=? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1').bind(user.id).first()
  if (!row || row.expires_at < now() || row.attempts >= 5) return fail(c, 'Code expired or invalid. Request a new one.', 401)
  await c.env.DB.prepare('UPDATE otp_codes SET attempts=attempts+1 WHERE id=?').bind(row.id).run()
  if ((await sha256(String(b.code || '').trim() + row.salt)) !== row.code_hash) return fail(c, 'Incorrect code.', 401)
  await c.env.DB.prepare('UPDATE otp_codes SET consumed_at=? WHERE id=?').bind(now(), row.id).run()
  if (user.totp_confirmed_at) {
    const challenge = hex(crypto.getRandomValues(new Uint8Array(18)))
    await c.env.DB.prepare('INSERT INTO login_challenges (id,user_id,expires_at,created_at) VALUES (?,?,?,?)')
      .bind(challenge, user.id, new Date(Date.now() + 5 * 60000).toISOString(), now()).run()
    return json(c, { ok: true, mfa: 'totp', challenge, email: user.email })
  }
  await c.env.DB.prepare("UPDATE users SET status='active' WHERE id=?").bind(user.id).run()
  await startSession(c, user)
  return json(c, { ok: true, user: cleanUser(user), next: user.is_admin ? 'admin' : (user.totp_confirmed_at ? 'profile' : 'enrol') })
})

app.get('/api/me', async (c) => {
  const user = await currentUser(c)
  return user ? json(c, { user: cleanUser(user) }) : fail(c, 'Sign in required.', 401)
})

app.post('/api/logout', async (c) => {
  const token = getCookie(c, COOKIE)
  if (token) await c.env.DB.prepare('DELETE FROM sessions WHERE id=?').bind(token.split('.')[0]).run()
  deleteCookie(c, COOKIE, { path: '/' })
  return json(c, { ok: true })
})

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
function base32Encode(input) {
  let bits = 0, value = 0, out = ''
  for (const byte of input) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5 }
  }
  if (bits) out += BASE32[(value << (5 - bits)) & 31]
  return out
}
function base32Decode(text) {
  let bits = 0, value = 0
  const out = []
  for (const char of text.toUpperCase()) {
    const digit = BASE32.indexOf(char)
    if (digit < 0) continue
    value = (value << 5) | digit
    bits += 5
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8 }
  }
  return new Uint8Array(out)
}
async function totp(secret, counter = Math.floor(Date.now() / 30000)) {
  const msg = new Uint8Array(8)
  new DataView(msg.buffer).setUint32(4, counter)
  const key = await crypto.subtle.importKey('raw', base32Decode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign'])
  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg))
  const offset = hmac[hmac.length - 1] & 15
  const num = ((hmac[offset] & 127) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3]
  return String(num % 1_000_000).padStart(6, '0')
}
async function verifyTotp(secret, code) {
  const codeText = String(code || '').replace(/\s/g, '')
  if (!secret || !/^\d{6}$/.test(codeText)) return false
  const current = Math.floor(Date.now() / 30000)
  for (let drift = -1; drift <= 1; drift++) {
    const generated = await totp(secret, current + drift)
    if (timingSafeHex(generated, codeText)) return true
  }
  return false
}
const otpauthUri = (secret, email) => `otpauth://totp/SRE%20Hiring:${encodeURIComponent(email)}?secret=${secret}&issuer=SRE%20Hiring&algorithm=SHA1&digits=6&period=30`
app.post('/api/totp/setup', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  const secret = base32Encode(crypto.getRandomValues(new Uint8Array(20)))
  await c.env.DB.prepare('UPDATE users SET totp_secret=? WHERE id=?').bind(secret, user.id).run()
  const uri = otpauthUri(secret, user.email)
  let qrSvg = ''
  try {
    const qr = qrcode(0, 'M')
    qr.addData(uri)
    qr.make()
    qrSvg = qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true })
  } catch (error) {
    console.error('[totp] QR rendering failed', error)
  }
  return json(c, { secret, uri, qrSvg })
})
app.post('/api/totp/confirm', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  const body = await c.req.json().catch(() => ({}))
  const row = await c.env.DB.prepare('SELECT totp_secret FROM users WHERE id=?').bind(user.id).first()
  if (!row?.totp_secret) return fail(c, 'Start enrollment first.')
  if (!await verifyTotp(row.totp_secret, body.code)) return fail(c, 'Code does not match. Check the clock on your device.', 401)
  await c.env.DB.prepare('UPDATE users SET totp_confirmed_at=? WHERE id=?').bind(now(), user.id).run()
  return json(c, { ok: true })
})
app.post('/api/verify/totp', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const row = await c.env.DB.prepare('SELECT * FROM login_challenges WHERE id=? AND consumed_at IS NULL').bind(String(body.challenge || '')).first()
  if (!row || row.expires_at < now() || row.attempts >= 5) return fail(c, 'Sign-in expired. Start again.', 401)
  await c.env.DB.prepare('UPDATE login_challenges SET attempts=attempts+1 WHERE id=?').bind(row.id).run()
  const user = await c.env.DB.prepare('SELECT * FROM users WHERE id=?').bind(row.user_id).first()
  if (!user?.totp_secret || !await verifyTotp(user.totp_secret, body.code)) return fail(c, 'Code does not match. Check your authenticator.', 401)
  await c.env.DB.prepare('UPDATE login_challenges SET consumed_at=? WHERE id=?').bind(now(), row.id).run()
  await startSession(c, user)
  return json(c, { ok: true, user: cleanUser(user), next: user.is_admin ? 'admin' : 'profile' })
})

app.post('/api/sittings', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  await ensureBuiltin(c.env.DB)
  const b = await c.req.json().catch(() => ({}))
  const existing = await c.env.DB.prepare("SELECT * FROM sittings WHERE user_id=? AND status='in_progress' ORDER BY created_at DESC LIMIT 1").bind(user.id).first()
  const sittingView = async (s) => {
    const assessments = await c.env.DB.prepare('SELECT * FROM assessments WHERE sitting_id=?').bind(s.id).all()
    const byStage = Object.fromEntries(assessments.results.map((a) => [a.stage, a]))
    const sections = JSON.parse(s.sections_json).map((sec) => ({ ...sec,
      status: byStage[sec.key]?.status || 'not_started', assessmentId: byStage[sec.key]?.id || null,
      overall: byStage[sec.key]?.overall_pct ?? null, band: byStage[sec.key]?.band ?? null }))
    const next = sections.find((x) => ['not_started', 'in_progress'].includes(x.status))
    return { id: s.id, status: s.status, createdAt: s.created_at, completedAt: s.completed_at,
      bankId: s.bank_id, bankName: await bankName(c.env.DB, s.bank_id), sections, next: next?.key || null, nextAssessmentId: next?.assessmentId || null }
  }
  if (existing && !b.replace) return json(c, await sittingView(existing))
  if (existing) {
    const count = await c.env.DB.prepare('SELECT COUNT(*) n FROM assessments WHERE sitting_id=?').bind(existing.id).first()
    if (count.n) return fail(c, 'This sitting has already started. Finish it before starting another.', 409)
    await c.env.DB.prepare('UPDATE sittings SET status=? WHERE id=?').bind('replaced', existing.id).run()
  }
  const raw = Array.isArray(b.sections) ? b.sections : []
  const config = await sectionConfig(c.env.DB)
  const sections = []
  const seen = new Set()
  for (const item of raw) {
    const key = String(item?.key || item || '').toLowerCase()
    if (!['technical', 'personality'].includes(key) || seen.has(key)) continue
    const def = config[key]
    if (!def.enabled) return fail(c, `${def.label} is not available.`)
    seen.add(key)
    const min = def.minMinutes
    const max = def.maxMinutes
    const minutes = Math.round(Number(item?.minutes) || def.defaultMinutes)
    if (minutes < min || minutes > max) return fail(c, `${key} duration must be between ${min} and ${max} minutes.`)
    sections.push({ key, label: key === 'technical' ? 'Technical' : 'Personality', minutes, seconds: minutes * 60 })
  }
  if (!sections.length) return fail(c, 'Choose at least one section.')
  sections.sort((a, b) => a.key === 'personality' ? -1 : 1)
  const sittingId = id()
  const bank = await c.env.DB.prepare("SELECT id FROM question_banks WHERE status='active' AND lower(role)=lower(?) ORDER BY activated_at DESC LIMIT 1")
    .bind(String(user.role || '')).first() || { id: 'bank-sre-builtin' }
  await c.env.DB.prepare('INSERT INTO sittings (id,user_id,bank_id,sections_json,status,created_at) VALUES (?,?,?,?,?,?)')
    .bind(sittingId, user.id, bank.id, JSON.stringify(sections), 'in_progress', now()).run()
  const s = await c.env.DB.prepare('SELECT * FROM sittings WHERE id=?').bind(sittingId).first()
  return json(c, await sittingView(s), 201)
})

app.get('/api/sittings/current', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  const s = await c.env.DB.prepare("SELECT * FROM sittings WHERE user_id=? AND status='in_progress' ORDER BY created_at DESC LIMIT 1").bind(user.id).first()
  if (!s) return json(c, { sitting: null })
  const assessments = await c.env.DB.prepare('SELECT * FROM assessments WHERE sitting_id=?').bind(s.id).all()
  const byStage = Object.fromEntries(assessments.results.map((a) => [a.stage, a]))
  const sections = JSON.parse(s.sections_json).map((x) => ({ ...x, status: byStage[x.key]?.status || 'not_started', assessmentId: byStage[x.key]?.id || null }))
  const next = sections.find((x) => ['not_started', 'in_progress'].includes(x.status))
  return json(c, { sitting: { id: s.id, status: s.status, createdAt: s.created_at, bankId: s.bank_id,
    bankName: await bankName(c.env.DB, s.bank_id), sections, next: next?.key || null, nextAssessmentId: next?.assessmentId || null } })
})

app.get('/api/sittings/:id', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  const s = await c.env.DB.prepare('SELECT * FROM sittings WHERE id=?').bind(c.req.param('id')).first()
  if (!s) return c.body(null, 404)
  if (s.user_id !== user.id && !user.is_admin) return c.body(null, 403)
  const assessments = await c.env.DB.prepare('SELECT * FROM assessments WHERE sitting_id=?').bind(s.id).all()
  const byStage = Object.fromEntries(assessments.results.map((a) => [a.stage, a]))
  const sections = JSON.parse(s.sections_json).map((section) => ({ ...section,
    status: byStage[section.key]?.status || 'not_started', assessmentId: byStage[section.key]?.id || null,
    overall: byStage[section.key]?.overall_pct ?? null, band: byStage[section.key]?.band ?? null }))
  const next = sections.find((section) => ['not_started', 'in_progress'].includes(section.status))
  return json(c, { id: s.id, status: s.status, createdAt: s.created_at, completedAt: s.completed_at,
    bankId: s.bank_id, bankName: await bankName(c.env.DB, s.bank_id), sections,
    next: next?.key || null, nextAssessmentId: next?.assessmentId || null })
})

app.post('/api/sittings/:id/sections/:key/start', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  const sitting = await c.env.DB.prepare('SELECT * FROM sittings WHERE id=?').bind(c.req.param('id')).first()
  if (!sitting) return c.body(null, 404)
  if (sitting.user_id !== user.id && !user.is_admin) return c.body(null, 403)
  if (sitting.status !== 'in_progress') return fail(c, 'This sitting is already complete.', 409)
  const key = c.req.param('key')
  const section = JSON.parse(sitting.sections_json).find((x) => x.key === key)
  if (!section) return c.body(null, 404)
  let a = await c.env.DB.prepare('SELECT * FROM assessments WHERE sitting_id=? AND stage=?').bind(sitting.id, key).first()
  if (!a) {
    const started = now()
    const bank = await loadBank(c.env.DB, sitting.bank_id)
    const paper = key === 'technical' ? JSON.stringify(buildPaper(bank)) : null
    const aid = id()
    await c.env.DB.prepare(`INSERT INTO assessments
      (id,user_id,stage,status,started_at,ends_at,integrity,paper_json,created_at,sitting_id,bank_id,seconds)
      VALUES (?,?,?,'in_progress',?,?,100,?,?,?,?,?)`)
      .bind(aid, user.id, key, started, new Date(Date.now() + section.seconds * 1000).toISOString(),
        paper, now(), sitting.id, sitting.bank_id, section.seconds).run()
    a = await c.env.DB.prepare('SELECT * FROM assessments WHERE id=?').bind(aid).first()
  }
  return json(c, { ...await assessmentState(c.env.DB, a, a.paper_json ? JSON.parse(a.paper_json) : null),
    sitting: { id: sitting.id, status: sitting.status } })
})

app.post('/api/assessments/start', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  const body = await c.req.json().catch(() => ({}))
  const sitting = await c.env.DB.prepare("SELECT * FROM sittings WHERE user_id=? AND status='in_progress' ORDER BY created_at DESC LIMIT 1").bind(user.id).first()
  if (!sitting) return fail(c, 'Create a sitting first.', 409)
  const key = body.stage === 'technical' ? 'technical' : 'personality'
  return c.redirect(`/api/sittings/${sitting.id}/sections/${key}/start`, 307)
})

app.get('/api/assessments/:id', async (c) => {
  const { assessment, error } = await ownedAssessment(c, c.req.param('id'))
  if (error) return c.body(null, error)
  const rows = assessment.stage === 'technical'
    ? await c.env.DB.prepare('SELECT question_id,choice FROM answers WHERE assessment_id=?').bind(assessment.id).all()
    : await c.env.DB.prepare('SELECT item_id,value FROM personality WHERE assessment_id=?').bind(assessment.id).all()
  const answers = Object.fromEntries(rows.results.map((r) => assessment.stage === 'technical'
    ? [r.question_id, r.choice] : [r.item_id, r.value]))
  return json(c, await assessmentState(c.env.DB, assessment, assessment.paper_json ? JSON.parse(assessment.paper_json) : null, answers))
})

app.post('/api/assessments/:id/answer', async (c) => {
  const { assessment, error } = await ownedAssessment(c, c.req.param('id'))
  if (error) return c.body(null, error)
  if (assessment.status !== 'in_progress') return fail(c, 'Assessment already submitted.', 409)
  if (new Date(assessment.ends_at).getTime() + 15_000 < Date.now()) return fail(c, 'Time expired.', 409)
  const b = await c.req.json().catch(() => ({}))
  const entry = JSON.parse(assessment.paper_json || '[]').find((q) => q.qid === b.questionId)
  if (!entry) return fail(c, 'Unknown question.')
  const choice = Number.isInteger(b.choice) ? b.choice : null
  if (choice !== null && (choice < 0 || choice > 3)) return fail(c, 'Invalid choice.')
  await c.env.DB.prepare(`INSERT INTO answers (id,assessment_id,question_id,choice,answered_at)
    VALUES (?,?,?,?,?) ON CONFLICT(assessment_id,question_id) DO UPDATE SET choice=excluded.choice,answered_at=excluded.answered_at`)
    .bind(id(), assessment.id, b.questionId, choice, now()).run()
  return json(c, { ok: true })
})

app.post('/api/assessments/:id/personality', async (c) => {
  const { assessment, error } = await ownedAssessment(c, c.req.param('id'))
  if (error) return c.body(null, error)
  if (assessment.stage !== 'personality' || assessment.status !== 'in_progress') return fail(c, 'Assessment unavailable.', 409)
  if (new Date(assessment.ends_at).getTime() + 15_000 < Date.now()) return fail(c, 'Time expired.', 409)
  const b = await c.req.json().catch(() => ({}))
  if (!PERSONALITY.some((item) => item.id === b.itemId)) return fail(c, 'Unknown item.')
  const value = Number(b.value)
  if (!Number.isInteger(value) || value < 1 || value > 5) return fail(c, 'Value must be 1–5.')
  await c.env.DB.prepare(`INSERT INTO personality (id,assessment_id,item_id,value) VALUES (?,?,?,?)
    ON CONFLICT(assessment_id,item_id) DO UPDATE SET value=excluded.value`)
    .bind(id(), assessment.id, b.itemId, value).run()
  const count = await c.env.DB.prepare('SELECT COUNT(*) n FROM personality WHERE assessment_id=?').bind(assessment.id).first()
  return json(c, { ok: true, answered: count.n })
})

app.post('/api/assessments/:id/event', async (c) => {
  const { assessment, error } = await ownedAssessment(c, c.req.param('id'))
  if (error) return c.body(null, error)
  const b = await c.req.json().catch(() => ({}))
  const allowed = ['no_face', 'multiple_faces', 'away', 'tab_hidden', 'fullscreen_exit', 'paste', 'devtools']
  if (!allowed.includes(b.kind)) return fail(c, 'Unknown event.')
  await c.env.DB.prepare('INSERT INTO proctor_events (id,assessment_id,kind,detail,at) VALUES (?,?,?,?,?)')
    .bind(id(), assessment.id, b.kind, String(b.detail || '').slice(0, 500), now()).run()
  return json(c, { ok: true })
})

app.post('/api/assessments/:id/snapshot', async (c) => {
  if (c.env.SNAPSHOTS_ENABLED === '0') return c.body(null, 404)
  const { assessment, error } = await ownedAssessment(c, c.req.param('id'))
  if (error) return c.body(null, error)
  const b = await c.req.json().catch(() => ({}))
  const image = String(b.image || '')
  const match = image.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/)
  if (!match) return fail(c, 'Snapshot must be a JPEG data URL.')
  const raw = Uint8Array.from(atob(match[1]), (ch) => ch.charCodeAt(0))
  if (raw.byteLength > 2_000_000) return fail(c, 'Snapshot is too large.')
  const key = `${assessment.id}/${Date.now()}-${id()}.jpg`
  await c.env.SNAPSHOTS.put(key, raw, { httpMetadata: { contentType: 'image/jpeg' } })
  await c.env.DB.prepare('INSERT INTO snapshots (id,assessment_id,object_key,taken_at) VALUES (?,?,?,?)')
    .bind(id(), assessment.id, key, now()).run()
  return json(c, { ok: true, key })
})

app.post('/api/assessments/:id/submit', async (c) => {
  const { assessment: a, user, error } = await ownedAssessment(c, c.req.param('id'))
  if (error) return c.body(null, error)
  if (a.status !== 'in_progress') return json(c, { ok: true, id: a.id, next: await nextAfter(c.env.DB, a.sitting_id) })
  const events = await c.env.DB.prepare('SELECT kind FROM proctor_events WHERE assessment_id=?').bind(a.id).all()
  const integrity = scoreIntegrity(events.results)
  const submitted = now()
  const duration = Math.round((Date.now() - new Date(a.started_at).getTime()) / 1000)
  let report
  if (a.stage === 'personality') {
    const rows = await c.env.DB.prepare('SELECT item_id,value FROM personality WHERE assessment_id=?').bind(a.id).all()
    const personality = analyzePersonality(rows.results)
    await c.env.DB.prepare("UPDATE assessments SET status='submitted',submitted_at=?,integrity=?,duration_s=? WHERE id=?")
      .bind(submitted, integrity.score, duration, a.id).run()
    report = { kind: 'personality', candidate: { id: user.id, name: user.name, email: user.email, role: user.role, years: user.years, resumeUrl: user.resume_url },
      assessment: { id: a.id, kind: 'personality', label: 'Personality', started_at: a.started_at, submitted_at: submitted,
        duration_s: duration, answered: personality.completed, total: PERSONALITY.length }, integrity, personality }
  } else {
    const paper = JSON.parse(a.paper_json)
    const answersRows = await c.env.DB.prepare('SELECT question_id,choice FROM answers WHERE assessment_id=?').bind(a.id).all()
    const answers = Object.fromEntries(answersRows.results.map((r) => [r.question_id, r.choice]))
    const bank = await loadBank(c.env.DB, a.bank_id)
    const questions = new Map(bank.questions.map((q) => [q.id, q]))
    const result = scoreTechnical(paper, answers, questions)
    const band = assignBand(result.overall, result.domains)
    for (const entry of paper) {
      const q = questions.get(entry.qid)
      if (q) await c.env.DB.prepare('UPDATE answers SET correct=?,weight=? WHERE assessment_id=? AND question_id=?')
        .bind(entry.order[answers[entry.qid]] === q.a ? 1 : 0, q.weight, a.id, entry.qid).run()
    }
    await c.env.DB.prepare(`UPDATE assessments SET status='submitted',submitted_at=?,score_raw=?,score_max=?,overall_pct=?,band=?,integrity=?,duration_s=? WHERE id=?`)
      .bind(submitted, result.raw, result.max, result.overall, band, integrity.score, duration, a.id).run()
    report = { kind: 'technical', candidate: { id: user.id, name: user.name, email: user.email, role: user.role, years: user.years, resumeUrl: user.resume_url },
      bank: { id: bank.id, name: bank.name, role: bank.role },
      assessment: { id: a.id, kind: 'technical', band, overall: result.overall, percentile: null,
        integrity, duration_s: duration, answered: result.answered, total: result.total,
        domains: result.domains, started_at: a.started_at, submitted_at: submitted },
      integrity, personality: emptyPersonality() }
  }
  await c.env.DB.prepare('DELETE FROM reports WHERE assessment_id=?').bind(a.id).run()
  await c.env.DB.prepare('INSERT INTO reports (id,assessment_id,payload,created_at) VALUES (?,?,?,?)')
    .bind(id(), a.id, JSON.stringify(report), now()).run()
  const sittingForMail = a.sitting_id
    ? await c.env.DB.prepare('SELECT sections_json FROM sittings WHERE id=?').bind(a.sitting_id).first()
    : null
  if (a.stage !== 'personality' || !JSON.parse(sittingForMail?.sections_json || '[]').some((section) => section.key === 'technical')) {
    try { await notifyWorkerReport(c.env.DB, c.env, report) }
    catch (notifyError) { console.error('[mail] report notification failed', notifyError) }
  }
  if (a.sitting_id) {
    const sitting = await c.env.DB.prepare('SELECT * FROM sittings WHERE id=?').bind(a.sitting_id).first()
    const stages = await c.env.DB.prepare('SELECT stage,status FROM assessments WHERE sitting_id=?').bind(a.sitting_id).all()
    if (JSON.parse(sitting.sections_json).every((sec) => stages.results.some((x) => x.stage === sec.key && ['submitted', 'invalidated'].includes(x.status)))) {
      await c.env.DB.prepare("UPDATE sittings SET status='completed',completed_at=? WHERE id=?").bind(now(), sitting.id).run()
    }
  }
  return json(c, { ok: true, id: a.id, next: await nextAfter(c.env.DB, a.sitting_id) })
})

async function nextAfter(db, sittingId) {
  if (!sittingId) return { section: null, done: true }
  const sitting = await db.prepare('SELECT * FROM sittings WHERE id=?').bind(sittingId).first()
  const rows = await db.prepare('SELECT stage,status,id FROM assessments WHERE sitting_id=?').bind(sittingId).all()
  const byStage = Object.fromEntries(rows.results.map((row) => [row.stage, row]))
  const next = JSON.parse(sitting.sections_json).find((section) => {
    const status = byStage[section.key]?.status
    return !status || status === 'in_progress'
  })
  return { section: next?.key || null, assessmentId: next ? (byStage[next.key]?.id || null) : null, done: !next }
}

app.get('/api/assessments/:id/result', async (c) => {
  const { assessment, user, error } = await ownedAssessment(c, c.req.param('id'))
  if (error) return c.body(null, error)
  const row = await c.env.DB.prepare('SELECT payload FROM reports WHERE assessment_id=?').bind(assessment.id).first()
  if (!row) return c.body(null, 404)
  return json(c, { ...JSON.parse(row.payload), isAdmin: !!user.is_admin })
})

app.get('/snapshots/:aid/:file', async (c) => {
  if (c.env.SNAPSHOTS_ENABLED === '0') return c.body(null, 404)
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  const key = `${c.req.param('aid')}/${c.req.param('file')}`
  const row = await c.env.DB.prepare('SELECT assessment_id FROM snapshots WHERE object_key=?').bind(key).first()
  if (!row) return c.body(null, 404)
  const assessment = await c.env.DB.prepare('SELECT user_id FROM assessments WHERE id=?').bind(row.assessment_id).first()
  if (!user.is_admin && assessment?.user_id !== user.id) return c.body(null, 403)
  const object = await c.env.SNAPSHOTS.get(key)
  if (!object) return c.body(null, 404)
  return new Response(object.body, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=60' } })
})

app.get('/api/me/reports', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  const sittings = await c.env.DB.prepare('SELECT * FROM sittings WHERE user_id=? ORDER BY created_at DESC').bind(user.id).all()
  const output = []
  for (const sitting of sittings.results) {
    const assessments = await c.env.DB.prepare(`SELECT a.*,r.payload FROM assessments a LEFT JOIN reports r ON r.assessment_id=a.id
      WHERE a.sitting_id=?`).bind(sitting.id).all()
    const byStage = Object.fromEntries(assessments.results.map((a) => [a.stage, a]))
    const sections = JSON.parse(sitting.sections_json).map((section) => {
      const a = byStage[section.key]
      return { ...section, status: a?.status || 'not_started', assessmentId: a?.id || null,
        overall: a?.overall_pct ?? null, band: a?.band ?? null,
        report: a?.payload ? { ...JSON.parse(a.payload), isAdmin: !!user.is_admin } : null }
    })
    const next = sections.find((section) => ['not_started', 'in_progress'].includes(section.status))
    output.push({ id: sitting.id, status: sitting.status, createdAt: sitting.created_at,
      completedAt: sitting.completed_at, bankId: sitting.bank_id, bankName: await bankName(c.env.DB, sitting.bank_id),
      sections, next: next?.key || null, nextAssessmentId: next?.assessmentId || null })
  }
  return json(c, { sittings: output })
})

app.get('/api/admin/settings', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  return json(c, { sections: await sectionConfig(c.env.DB), roles: await selectedRoles(c.env.DB) })
})

app.put('/api/admin/settings', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const body = await c.req.json().catch(() => ({}))
  const current = await sectionConfig(c.env.DB)
  for (const [key, patch] of Object.entries(body.sections || {})) {
    const def = current[key]
    if (!def || !patch || typeof patch !== 'object') continue
    if (patch.enabled !== undefined) await c.env.DB.prepare(`INSERT INTO settings (key,value) VALUES (?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(`section.${key}.enabled`, patch.enabled ? '1' : '0').run()
    const max = Number(patch.maxMinutes)
    if (Number.isFinite(max)) await c.env.DB.prepare(`INSERT INTO settings (key,value) VALUES (?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(`section.${key}.max_minutes`,
      String(Math.max(def.minMinutes, Math.min(180, Math.round(max))))).run()
    const dflt = Number(patch.defaultMinutes)
    if (Number.isFinite(dflt)) {
      const currentMax = Number(await setting(c.env.DB, `section.${key}.max_minutes`, def.maxMinutes))
      await c.env.DB.prepare(`INSERT INTO settings (key,value) VALUES (?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(`section.${key}.default_minutes`,
        String(Math.max(def.minMinutes, Math.min(currentMax, Math.round(dflt))))).run()
    }
  }
  await audit(c.env.DB, user.id, 'settings_updated', null, JSON.stringify(body.sections || {}))
  return json(c, { ok: true, sections: await sectionConfig(c.env.DB) })
})

app.post('/api/admin/subscribers', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const body = await c.req.json().catch(() => ({}))
  const email = String(body.email || '').trim().toLowerCase()
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(c, 'Enter a valid email.')
  await c.env.DB.prepare('INSERT OR IGNORE INTO subscribers (id,email,active,created_at) VALUES (?,?,1,?)')
    .bind(id(), email, now()).run()
  await audit(c.env.DB, user.id, 'subscriber_added', null, email)
  return json(c, { ok: true })
})

app.post('/api/admin/subscribers/:email/toggle', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const email = decodeURIComponent(c.req.param('email')).toLowerCase()
  const row = await c.env.DB.prepare('SELECT active FROM subscribers WHERE email=?').bind(email).first()
  if (!row) return fail(c, 'Not found.', 404)
  await c.env.DB.prepare('UPDATE subscribers SET active=? WHERE email=?').bind(row.active ? 0 : 1, email).run()
  await audit(c.env.DB, user.id, 'subscriber_toggled', null, email)
  return json(c, { ok: true })
})

app.delete('/api/admin/subscribers/:email', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const email = decodeURIComponent(c.req.param('email')).toLowerCase()
  const result = await c.env.DB.prepare('DELETE FROM subscribers WHERE email=?').bind(email).run()
  if (!result.meta.changes) return fail(c, 'Not found.', 404)
  await audit(c.env.DB, user.id, 'subscriber_removed', null, email)
  return json(c, { ok: true })
})

app.get('/api/admin/banks/template.csv', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const questions = [
    { id: 'net-101', domain: 'networking', level: 'junior', weight: 1, q: 'Which record type maps a hostname to an IPv4 address?', o: ['A', 'AAAA', 'CNAME', 'MX'], a: 0, why: 'A records carry IPv4 addresses; AAAA carries IPv6.' },
    { id: 'k8s-101', domain: 'kubernetes', level: 'senior', weight: 2, q: 'Which controller keeps the observed replica count equal to the desired count?', o: ['Ingress controller', 'ReplicaSet controller', 'kube-proxy', 'CoreDNS'], a: 1, why: 'The ReplicaSet controller reconciles desired vs observed pods.' },
    { id: 'obs-101', domain: 'observability', level: 'mid', weight: 1.5, q: 'An error budget is…', o: ['1 − SLO', 'the SLO itself', 'the alert threshold', 'the mean time to detect'], a: 0, why: 'It is the allowed amount of unreliability inside the SLO window.' },
  ]
  return c.body(questionsCsv(questions), 200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': 'attachment; filename="question-bank-template.csv"',
  })
})

app.get('/api/admin/banks/template.json', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const template = { role: 'Platform Engineer', name: 'Platform Engineer — 2027 bank',
    blueprint: { linux: 2, networking: 2, kubernetes: 2 },
    questions: [{ id: 'lin-201', domain: 'linux', level: 'mid', weight: 1.5,
      q: 'Which command shows which process holds a listening port?',
      o: ['ss -ltnp', 'df -h', 'free -m', 'vmstat 1'], a: 0, why: 'ss maps sockets to processes with -p.' }] }
  return c.body(JSON.stringify(template, null, 2), 200, {
    'content-type': 'application/json; charset=utf-8',
    'content-disposition': 'attachment; filename="question-bank-template.json"',
  })
})

app.get('/api/admin/banks', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  return json(c, { banks: await bankSummary(c.env.DB), roles: await selectedRoles(c.env.DB), builtin: 'bank-sre-builtin' })
})

app.post('/api/admin/banks/import', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.content !== 'string' || !body.content) return fail(c, 'Upload the bank file contents.')
  if (body.content.length > 2_000_000) return fail(c, 'Bank file is too large (2 MB limit).')
  try {
    const format = String(body.format || 'json').toLowerCase()
    let payload = {}, rawQuestions
    if (format === 'csv') rawQuestions = csvToQuestions(body.content)
    else if (format === 'json') {
      const parsed = JSON.parse(body.content)
      if (Array.isArray(parsed)) rawQuestions = parsed
      else { payload = parsed; rawQuestions = parsed.questions }
    } else throw new Error('format must be csv or json')
    const role = String(body.role || payload.role || '').trim()
    const name = String(body.name || payload.name || '').trim()
    if (!role) throw new Error('Role is required — the bank is served to candidates applying for that role.')
    if (!name) throw new Error('Bank name is required.')
    const validation = validateBank({ questions: rawQuestions, blueprint: payload.blueprint })
    const bankId = id()
    await c.env.DB.prepare(`INSERT INTO question_banks
      (id,role,name,version,status,blueprint_json,questions_json,source,created_by,created_at)
      VALUES (?,?,?,1,'draft',?,?,?,?,?)`).bind(bankId, role, name,
      JSON.stringify(validation.blueprint), JSON.stringify(validation.questions), format, user.id, now()).run()
    if (!validation.ok && !validation.questions.length) {
      await c.env.DB.prepare('DELETE FROM question_banks WHERE id=?').bind(bankId).run()
      return json(c, { error: 'No usable questions in this file. Fix the errors and upload again.', validation }, 422)
    }
    await audit(c.env.DB, user.id, 'bank_imported', bankId, `${role} · ${name} · ${validation.questions.length} valid rows`)
    return json(c, { id: bankId, role, name, ...validation }, 201)
  } catch (error) {
    return fail(c, error.message, 422)
  }
})

app.get('/api/admin/banks/:id/export.csv', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const bank = await loadBank(c.env.DB, c.req.param('id'))
  const exists = await c.env.DB.prepare('SELECT id,name FROM question_banks WHERE id=?').bind(c.req.param('id')).first()
  if (!exists) return c.body(null, 404)
  const slug = (exists.name || 'bank').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  return c.body(questionsCsv(bank.questions), 200, {
    'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${slug}.csv"`,
  })
})

app.get('/api/admin/banks/:id/export.json', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const row = await c.env.DB.prepare('SELECT * FROM question_banks WHERE id=?').bind(c.req.param('id')).first()
  if (!row) return c.body(null, 404)
  const slug = (row.name || 'bank').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  return c.body(JSON.stringify({ role: row.role, name: row.name,
    blueprint: JSON.parse(row.blueprint_json), questions: JSON.parse(row.questions_json) }, null, 2), 200, {
    'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="${slug}.json"`,
  })
})

app.get('/api/admin/banks/:id', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const row = await c.env.DB.prepare('SELECT * FROM question_banks WHERE id=?').bind(c.req.param('id')).first()
  if (!row) return c.body(null, 404)
  const bank = { id: row.id, role: row.role, name: row.name, version: row.version, status: row.status,
    source: row.source, created_at: row.created_at, validated_at: row.validated_at, activated_at: row.activated_at,
    blueprint: JSON.parse(row.blueprint_json), questions: JSON.parse(row.questions_json) }
  const validation = validateBank(bank)
  return json(c, { ...bank, createdAt: bank.created_at, validatedAt: bank.validated_at, activatedAt: bank.activated_at,
    validation: { ok: validation.ok, errors: validation.errors, warnings: validation.warnings, summary: validation.summary },
    immutable: bank.status === 'active' })
})

app.patch('/api/admin/banks/:id/questions/:qid', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const row = await c.env.DB.prepare('SELECT * FROM question_banks WHERE id=?').bind(c.req.param('id')).first()
  if (!row) return fail(c, 'Bank not found.', 404)
  if (row.status === 'active') return fail(c, 'Active banks are immutable. Import a new version instead.', 409)
  const questions = JSON.parse(row.questions_json)
  const index = questions.findIndex((q) => q.id === c.req.param('qid'))
  if (index < 0) return fail(c, 'Question not found.', 404)
  const patch = await c.req.json().catch(() => ({}))
  const current = questions[index]
  const next = { ...current }
  if (patch.a !== undefined) next.a = Number(patch.a)
  if (patch.q !== undefined) next.q = String(patch.q).trim()
  if (patch.domain !== undefined) next.domain = String(patch.domain).trim().toLowerCase()
  if (patch.level !== undefined) next.level = String(patch.level).trim().toLowerCase()
  if (patch.weight !== undefined) next.weight = Number(patch.weight)
  if (Array.isArray(patch.o)) next.o = patch.o.map((v) => String(v).trim())
  if (patch.why !== undefined) next.why = String(patch.why).trim()
  questions[index] = next
  const validation = validateBank({ questions, blueprint: JSON.parse(row.blueprint_json) })
  if (!validation.ok) return json(c, { error: validation.errors[0], validation }, 422)
  await c.env.DB.prepare('UPDATE question_banks SET questions_json=?,status=? WHERE id=?')
    .bind(JSON.stringify(validation.questions), row.status === 'validated' ? 'draft' : row.status, row.id).run()
  await audit(c.env.DB, user.id, 'bank_question_edited', row.id, c.req.param('qid'))
  return json(c, { ok: true, question: validation.questions[index], validation })
})

app.post('/api/admin/banks/:id/validate', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const row = await c.env.DB.prepare('SELECT * FROM question_banks WHERE id=?').bind(c.req.param('id')).first()
  if (!row) return c.body(null, 404)
  if (row.status === 'active') return fail(c, 'This bank is already in use. Import a new version instead.', 409)
  const validation = validateBank({ questions: JSON.parse(row.questions_json), blueprint: JSON.parse(row.blueprint_json) })
  if (!validation.ok) return json(c, { error: 'Fix the validation errors first.', validation }, 422)
  await c.env.DB.prepare("UPDATE question_banks SET status='validated',validated_by=?,validated_at=? WHERE id=?")
    .bind(user.id, now(), row.id).run()
  await audit(c.env.DB, user.id, 'bank_validated', row.id, `${row.name} · ${validation.questions.length} questions`)
  return json(c, { ok: true, status: 'validated', validation })
})

app.post('/api/admin/banks/:id/activate', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const row = await c.env.DB.prepare('SELECT * FROM question_banks WHERE id=?').bind(c.req.param('id')).first()
  if (!row) return c.body(null, 404)
  if (!['validated', 'active'].includes(row.status)) return fail(c, 'A bank must be reviewed and marked validated before it can be used.', 409)
  await c.env.DB.prepare("UPDATE question_banks SET status='archived' WHERE lower(role)=lower(?) AND id<>? AND status='active'")
    .bind(row.role, row.id).run()
  await c.env.DB.prepare("UPDATE question_banks SET status='active',activated_at=? WHERE id=?").bind(now(), row.id).run()
  await audit(c.env.DB, user.id, 'bank_activated', row.id, row.role)
  return json(c, { ok: true, activeBankId: row.id })
})

app.post('/api/admin/banks/:id/archive', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const row = await c.env.DB.prepare('SELECT * FROM question_banks WHERE id=?').bind(c.req.param('id')).first()
  if (!row) return c.body(null, 404)
  if (row.status === 'active') return fail(c, 'Activate another bank first — this one is in use.', 409)
  await c.env.DB.prepare("UPDATE question_banks SET status='archived' WHERE id=?").bind(row.id).run()
  await audit(c.env.DB, user.id, 'bank_archived', row.id)
  return json(c, { ok: true })
})

app.delete('/api/admin/banks/:id', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const row = await c.env.DB.prepare('SELECT * FROM question_banks WHERE id=?').bind(c.req.param('id')).first()
  if (!row) return c.body(null, 404)
  if (row.status === 'active') return fail(c, 'An active bank cannot be deleted.', 409)
  await c.env.DB.prepare('DELETE FROM question_banks WHERE id=?').bind(row.id).run()
  await audit(c.env.DB, user.id, 'bank_deleted', row.id, row.name)
  return json(c, { ok: true })
})

app.get('/api/admin/overview', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const rows = await c.env.DB.prepare(`SELECT a.id,a.status,a.overall_pct,a.band,a.percentile,a.integrity,a.duration_s,
    a.started_at,a.submitted_at,a.sitting_id,a.stage,a.bank_id,qb.name bank_name,
    u.name,u.email,u.role,u.years,u.resume_url FROM assessments a JOIN users u ON u.id=a.user_id
    LEFT JOIN question_banks qb ON qb.id=a.bank_id WHERE a.stage='technical' ORDER BY a.created_at DESC`).all()
  const values = rows.results
  const counts = {
    total: values.length,
    submitted: values.filter((r) => r.status === 'submitted').length,
    senior: values.filter((r) => r.band === 'Senior').length,
    mid: values.filter((r) => r.band === 'Mid').length,
    junior: values.filter((r) => r.band === 'Junior').length,
    flagged: values.filter((r) => r.integrity != null && r.integrity < 60).length,
  }
  const pending = await c.env.DB.prepare(`SELECT u.id,u.name,u.email,u.role,u.years,u.created_at,
    (SELECT COUNT(*) FROM sittings s WHERE s.user_id=u.id) sittings,
    (SELECT id FROM assessments a WHERE a.user_id=u.id ORDER BY a.created_at DESC LIMIT 1) assessment_id,
    (SELECT stage FROM assessments a WHERE a.user_id=u.id ORDER BY a.created_at DESC LIMIT 1) stage,
    (SELECT status FROM assessments a WHERE a.user_id=u.id ORDER BY a.created_at DESC LIMIT 1) status,
    (SELECT MAX(created_at) FROM assessments a WHERE a.user_id=u.id) last_activity
    FROM users u WHERE u.is_admin=0 AND u.id NOT IN
    (SELECT user_id FROM assessments WHERE stage='technical' AND status IN ('submitted','invalidated'))
    ORDER BY u.created_at DESC`).all()
  const subscribers = await c.env.DB.prepare('SELECT email,active FROM subscribers ORDER BY created_at').all()
  const emails = await c.env.DB.prepare('SELECT to_addr,template,status,created_at FROM email_log ORDER BY created_at DESC LIMIT 20').all()
  const banks = await c.env.DB.prepare('SELECT id,role,name,version,status,source,created_at,validated_at,activated_at,blueprint_json,questions_json FROM question_banks ORDER BY created_at DESC').all()
  return json(c, { rows: values, counts, pending: pending.results, subscribers: subscribers.results, emails: emails.results,
    banks: banks.results.map((bank) => ({ id: bank.id, role: bank.role, name: bank.name, version: bank.version,
      status: bank.status, source: bank.source, createdAt: bank.created_at, validatedAt: bank.validated_at,
      activatedAt: bank.activated_at, questions: JSON.parse(bank.questions_json).length,
      used: Object.values(JSON.parse(bank.blueprint_json)).reduce((sum, n) => sum + n, 0) })) })
})

app.get('/api/admin/assessment/:id', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const assessment = await c.env.DB.prepare('SELECT * FROM assessments WHERE id=?').bind(c.req.param('id')).first()
  if (!assessment) return fail(c, 'Not found.', 404)
  const candidate = await c.env.DB.prepare('SELECT * FROM users WHERE id=?').bind(assessment.user_id).first()
  const [snapshotRows, events, answers] = await Promise.all([
    c.env.SNAPSHOTS_ENABLED === '0'
      ? Promise.resolve({ results: [] })
      : c.env.DB.prepare('SELECT object_key,taken_at FROM snapshots WHERE assessment_id=? ORDER BY taken_at').bind(assessment.id).all(),
    c.env.DB.prepare('SELECT kind,detail,at FROM proctor_events WHERE assessment_id=? ORDER BY at').bind(assessment.id).all(),
    c.env.DB.prepare('SELECT question_id,choice,correct FROM answers WHERE assessment_id=?').bind(assessment.id).all(),
  ])
  const reportRow = await c.env.DB.prepare('SELECT payload FROM reports WHERE assessment_id=?').bind(assessment.id).first()
  return json(c, { report: reportRow ? { ...JSON.parse(reportRow.payload), isAdmin: true } : null,
    user: cleanUser(candidate), snapshots: snapshotRows.results, events: events.results, answers: answers.results, stage: assessment.stage })
})

app.get('/api/admin/report/:id', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const row = await c.env.DB.prepare('SELECT payload FROM reports WHERE assessment_id=?').bind(c.req.param('id')).first()
  if (!row) return c.body(null, 404)
  const report = JSON.parse(row.payload)
  return c.html(`<!doctype html><meta charset="utf-8"><title>Assessment report</title>
    <h1>${String(report.candidate.name).replace(/[&<>"]/g, '')}</h1>
    <p>${String(report.candidate.email).replace(/[&<>"]/g, '')}</p>
    <pre>${JSON.stringify(report, null, 2).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</pre>`)
})

app.get('/api/admin/export.csv', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const columns = ['submitted_at', 'name', 'email', 'role', 'years', 'band', 'overall_pct', 'percentile', 'integrity', 'duration_s', 'resume_url']
  const rows = await c.env.DB.prepare(`SELECT a.submitted_at,u.name,u.email,u.role,u.years,a.band,a.overall_pct,
    a.percentile,a.integrity,a.duration_s,u.resume_url FROM assessments a JOIN users u ON u.id=a.user_id
    WHERE a.stage='technical' AND a.status='submitted' ORDER BY a.overall_pct DESC`).all()
  const quote = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`
  return c.body([columns.join(','), ...rows.results.map((row) => columns.map((col) => quote(row[col])).join(','))].join('\n'), 200, {
    'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="stage1-results.csv"',
  })
})

app.post('/api/admin/invalidate/:id', async (c) => {
  const user = await requireUser(c); if (!user) return c.body(null, 401)
  if (!user.is_admin) return c.body(null, 403)
  const assessment = await c.env.DB.prepare('SELECT id FROM assessments WHERE id=?').bind(c.req.param('id')).first()
  if (!assessment) return c.body(null, 404)
  await c.env.DB.prepare("UPDATE assessments SET status='invalidated' WHERE id=?").bind(assessment.id).run()
  await c.env.DB.prepare('INSERT INTO audit_log (id,actor_id,action,target,detail,at) VALUES (?,?,?,?,?,?)')
    .bind(id(), user.id, 'assessment_invalidated', assessment.id, null, now()).run()
  return json(c, { ok: true })
})

app.get('*', async (c) => {
  if (c.env.ASSETS) return c.env.ASSETS.fetch(c.req.raw)
  return c.text('Static assets binding is not configured.', 404)
})

export default {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
}
