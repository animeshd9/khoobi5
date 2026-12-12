import { db, id, now } from './db.js'
import { TECHNICAL, BLUEPRINT, DOMAIN_LABEL } from './bank/technical.js'

export const BUILTIN_BANK_ID = 'bank-sre-builtin'
export const LEVEL_WEIGHT = { junior: 1, mid: 1.5, senior: 2 }
export const LEVELS = Object.keys(LEVEL_WEIGHT)
export const CSV_HEADER = ['id', 'domain', 'level', 'weight', 'question', 'option_a', 'option_b', 'option_c', 'option_d', 'correct', 'why']

export const domainLabel = (domain) =>
  DOMAIN_LABEL[domain] || String(domain).replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())

/** The built-in SRE bank lives in the same table as uploaded banks, so every
 *  feature is exercised by the default paper too. */
export function ensureBuiltinBank() {
  const exists = db.prepare('SELECT id FROM question_banks WHERE id = ?').get(BUILTIN_BANK_ID)
  if (exists) return
  db.prepare(`INSERT INTO question_banks
    (id,role,name,version,status,blueprint_json,questions_json,source,created_by,created_at,validated_by,validated_at,activated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(BUILTIN_BANK_ID, 'SRE', 'SRE core bank', 1, 'active',
      JSON.stringify(BLUEPRINT), JSON.stringify(TECHNICAL), 'builtin', null, now(), 'system', now(), now())
}

const parseRow = (row) => ({
  ...row,
  blueprint: JSON.parse(row.blueprint_json),
  questions: JSON.parse(row.questions_json),
})

export function getBank(bankId) {
  const row = bankId ? db.prepare('SELECT * FROM question_banks WHERE id = ?').get(bankId) : null
  return row ? parseRow(row) : null
}

export function bankForRole(role) {
  const clean = String(role || '').trim()
  const exact = clean
    ? db.prepare("SELECT * FROM question_banks WHERE status='active' AND lower(role)=lower(?) ORDER BY activated_at DESC LIMIT 1").get(clean)
    : null
  if (exact) return parseRow(exact)
  return getBank(BUILTIN_BANK_ID)
}

export function listBanks() {
  return db.prepare('SELECT * FROM question_banks ORDER BY created_at DESC').all().map((row) => ({
    id: row.id, role: row.role, name: row.name, version: row.version, status: row.status,
    source: row.source, createdAt: row.created_at, validatedAt: row.validated_at,
    activatedAt: row.activated_at, questions: JSON.parse(row.questions_json).length,
    used: Object.values(JSON.parse(row.blueprint_json)).reduce((a, b) => a + b, 0),
    domains: Object.keys(JSON.parse(row.blueprint_json)).length,
    canDelete: row.status !== 'active',
  }))
}

export const bankQuestions = (bank) => new Map(bank.questions.map((q) => [q.id, q]))

export const bankTotals = (bank) => {
  const counts = {}
  for (const q of bank.questions) counts[q.domain] = (counts[q.domain] || 0) + 1
  return counts
}

// ---------------------------------------------------------------- CSV
export function parseCsv(text) {
  const src = String(text).replace(/^\uFEFF/, '')
  const rows = []
  let row = []
  let field = ''
  let quoted = false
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
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''))
}

export function toCsv(questions) {
  const cell = (v) => {
    const s = String(v ?? '')
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  return [
    CSV_HEADER.join(','),
    ...questions.map((q) => [
      q.id, q.domain, q.level, q.weight, q.q, q.o[0], q.o[1], q.o[2], q.o[3],
      'ABCD'[q.a], q.why || '',
    ].map(cell).join(',')),
  ].join('\n')
}

export const templateCsv = () => toCsv([
  {
    id: 'net-101', domain: 'networking', level: 'junior', weight: 1,
    q: 'Which record type maps a hostname to an IPv4 address?',
    o: ['A', 'AAAA', 'CNAME', 'MX'], a: 0,
    why: 'A records carry IPv4 addresses; AAAA carries IPv6.',
  },
  {
    id: 'k8s-101', domain: 'kubernetes', level: 'senior', weight: 2,
    q: 'Which controller keeps the observed replica count equal to the desired count?',
    o: ['Ingress controller', 'ReplicaSet controller', 'kube-proxy', 'CoreDNS'], a: 1,
    why: 'The ReplicaSet controller reconciles desired vs observed pods.',
  },
  {
    id: 'obs-101', domain: 'observability', level: 'mid', weight: 1.5,
    q: 'An error budget is…',
    o: ['1 − SLO', 'the SLO itself', 'the alert threshold', 'the mean time to detect'], a: 0,
    why: 'It is the allowed amount of unreliability inside the SLO window.',
  },
])

export const templateJson = () => JSON.stringify({
  role: 'Platform Engineer',
  name: 'Platform Engineer — 2027 bank',
  blueprint: { linux: 2, networking: 2, kubernetes: 2 },
  questions: [
    {
      id: 'lin-201', domain: 'linux', level: 'mid', weight: 1.5,
      q: 'Which command shows which process holds a listening port?',
      o: ['ss -ltnp', 'df -h', 'free -m', 'vmstat 1'], a: 0,
      why: 'ss maps sockets to processes with -p.',
    },
  ],
}, null, 2)

// ---------------------------------------------------------------- validation
const clean = (s) => String(s ?? '').trim()

function answerIndex(value, options) {
  // Re-validating a stored bank passes the answer as a 0-based index, while
  // uploads pass A–D, 1–4 or the option text.
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 3) return { index: value }
  const raw = clean(value)
  if (!raw) return { error: 'correct answer is missing' }
  if (/^[A-Da-d]$/.test(raw)) return { index: 'ABCD'.indexOf(raw.toUpperCase()) }
  if (/^[1-4]$/.test(raw)) return { index: Number(raw) - 1 }
  const byText = options.findIndex((o) => o.toLowerCase() === raw.toLowerCase())
  if (byText >= 0) return { index: byText }
  return { error: 'correct must be A–D, 1–4, or the exact option text' }
}

/**
 * Validate and normalise raw questions + blueprint. Every row is checked
 * individually so the admin review screen can point at the exact problem.
 */
export function validateBank({ questions: rawQuestions, blueprint: rawBlueprint }) {
  const errors = []
  const warnings = []
  const questions = []
  const seen = new Set()

  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    return { ok: false, errors: ['No questions found.'], warnings, questions: [], blueprint: {}, summary: null }
  }

  rawQuestions.forEach((raw, i) => {
    const line = i + 1
    const at = (msg) => errors.push(`Row ${line}: ${msg}`)
    if (!raw || typeof raw !== 'object') return at('not an object')

    const q = clean(raw.q ?? raw.question ?? raw.stem)
    let qid = clean(raw.id || '')
    if (!qid) qid = `q-${line}`
    const opts = (Array.isArray(raw.o) ? raw.o : [raw.option_a ?? raw.a1, raw.option_b ?? raw.a2, raw.option_c ?? raw.a3, raw.option_d ?? raw.a4])
      .map((o) => clean(o))
    const domain = clean(raw.domain || '').toLowerCase()
    const level = clean(raw.level || 'mid').toLowerCase()
    const weight = raw.weight == null || raw.weight === '' ? LEVEL_WEIGHT[level] : Number(raw.weight)

    if (q.length < 8) at('question text is shorter than 8 characters')
    if (!/^[a-z0-9][a-z0-9_.-]{1,39}$/i.test(qid)) at('id must be 2–40 letters, digits, dot, dash or underscore')
    if (seen.has(qid.toLowerCase())) at(`duplicate id "${qid}"`)
    seen.add(qid.toLowerCase())
    if (!/^[a-z0-9][a-z0-9_-]{1,29}$/.test(domain)) at('domain is missing or invalid')
    if (!LEVELS.includes(level)) at(`level must be one of ${LEVELS.join(', ')}`)
    if (!Number.isFinite(weight) || weight <= 0 || weight > 10) at('weight must be a positive number')
    if (opts.length !== 4) at('exactly four options are required')
    if (opts.some((o) => !o)) at('every option needs text')
    if (new Set(opts.map((o) => o.toLowerCase())).size !== opts.length) at('options must be distinct')

    const answer = answerIndex(raw.a ?? raw.correct ?? raw.answer, opts)
    if (answer.error) at(answer.error)

    if (q.length < 8 || !domain || !LEVELS.includes(level) || opts.length !== 4 || opts.some((o) => !o) || answer.error) return

    questions.push({
      id: qid, domain, level, weight, q, o: opts, a: answer.index,
      why: clean(raw.why || raw.explanation || ''),
    })
  })

  // Blueprint: default to using every question once per domain.
  const available = {}
  for (const q of questions) available[q.domain] = (available[q.domain] || 0) + 1
  const blueprint = {}
  if (rawBlueprint && typeof rawBlueprint === 'object' && !Array.isArray(rawBlueprint)) {
    for (const [d, n] of Object.entries(rawBlueprint)) {
      const domain = clean(d).toLowerCase()
      const count = Number(n)
      if (!available[domain]) { errors.push(`Blueprint names domain "${domain}" but no questions use it.`); continue }
      if (!Number.isInteger(count) || count < 1) { errors.push(`Blueprint count for "${domain}" must be a positive integer.`); continue }
      if (count > available[domain]) { errors.push(`Blueprint wants ${count} "${domain}" questions but only ${available[domain]} exist.`); continue }
      blueprint[domain] = count
    }
    for (const d of Object.keys(available)) {
      if (!blueprint[d]) warnings.push(`Domain "${d}" has questions but is not in the blueprint, so they will not be drawn.`)
    }
  } else {
    for (const [d, n] of Object.entries(available)) blueprint[d] = n
  }

  const total = Object.values(blueprint).reduce((a, b) => a + b, 0)
  if (total === 0) errors.push('Blueprint draws zero questions.')
  if (total > 100) warnings.push(`Blueprint draws ${total} questions — that is a long paper.`)

  const summary = {
    questions: questions.length,
    drawn: total,
    domains: Object.keys(blueprint).length,
    byDomain: Object.fromEntries(Object.entries(available).map(([d, n]) => [d, { available: n, drawn: blueprint[d] || 0 }])),
    levels: LEVELS.reduce((acc, l) => ({ ...acc, [l]: questions.filter((q) => q.level === l).length }), {}),
  }

  return { ok: errors.length === 0, errors, warnings, questions, blueprint, summary }
}

/** Turn CSV rows into the same raw shape that JSON import uses. */
export function csvToRaw(content) {
  const rows = parseCsv(content)
  if (rows.length < 2) throw new Error('CSV has a header but no question rows.')
  const header = rows[0].map((h) => clean(h).toLowerCase().replace(/\s+/g, '_'))
  const find = (...names) => {
    for (const name of names) {
      const i = header.indexOf(name)
      if (i >= 0) return i
    }
    return -1
  }
  const col = {
    id: find('id', 'question_id'),
    domain: find('domain', 'topic', 'category'),
    level: find('level', 'difficulty'),
    weight: find('weight', 'marks'),
    q: find('question', 'stem', 'text'),
    a1: find('option_a', 'optiona', 'a', 'option_1', 'option1'),
    a2: find('option_b', 'optionb', 'b', 'option_2', 'option2'),
    a3: find('option_c', 'optionc', 'c', 'option_3', 'option3'),
    a4: find('option_d', 'optiond', 'd', 'option_4', 'option4'),
    a: find('correct', 'answer', 'correct_answer'),
    why: find('why', 'explanation', 'rationale'),
  }
  if (col.q < 0 || col.a < 0 || col.a1 < 0) {
    throw new Error('CSV header must include question, option_a–option_d and correct.')
  }
  const cell = (r, i) => (i >= 0 ? r[i] ?? '' : '')
  return rows.slice(1).map((r) => ({
    id: cell(r, col.id), domain: cell(r, col.domain), level: cell(r, col.level),
    weight: cell(r, col.weight), q: cell(r, col.q),
    option_a: cell(r, col.a1), option_b: cell(r, col.a2), option_c: cell(r, col.a3), option_d: cell(r, col.a4),
    correct: cell(r, col.a), why: cell(r, col.why),
  }))
}

export function importBank({ format, content, role, name, createdBy }) {
  const fmt = String(format || 'json').toLowerCase()
  let payload = {}
  let rawQuestions
  let rawBlueprint

  if (fmt === 'csv') {
    rawQuestions = csvToRaw(content)
  } else if (fmt === 'json') {
    const parsed = JSON.parse(content)
    if (Array.isArray(parsed)) rawQuestions = parsed
    else {
      payload = parsed
      rawQuestions = parsed.questions
      rawBlueprint = parsed.blueprint
    }
  } else {
    throw new Error('format must be csv or json')
  }

  const bankRole = clean(role || payload.role || '')
  const bankName = clean(name || payload.name || '')
  if (!bankRole) throw new Error('Role is required — the bank is served to candidates applying for that role.')
  if (!bankName) throw new Error('Bank name is required.')

  const v = validateBank({ questions: rawQuestions, blueprint: rawBlueprint })
  const bankId = id()
  db.prepare(`INSERT INTO question_banks
    (id,role,name,version,status,blueprint_json,questions_json,source,created_by,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(bankId, bankRole, bankName, 1, 'draft', JSON.stringify(v.blueprint),
      JSON.stringify(v.questions), fmt, createdBy || null, now())
  return { id: bankId, role: bankRole, name: bankName, ...v }
}

export function updateQuestion(bankId, qid, patch) {
  const bank = getBank(bankId)
  if (!bank) return { error: 'Bank not found.', status: 404 }
  if (bank.status === 'active') return { error: 'Active banks are immutable. Import a new version instead.', status: 409 }
  const idx = bank.questions.findIndex((q) => q.id === qid)
  if (idx < 0) return { error: 'Question not found.', status: 404 }
  const next = { ...bank.questions[idx] }
  if (patch.a !== undefined) next.a = Number(patch.a)
  if (patch.q !== undefined) next.q = clean(patch.q)
  if (patch.domain !== undefined) next.domain = clean(patch.domain).toLowerCase()
  if (patch.level !== undefined) next.level = clean(patch.level).toLowerCase()
  if (patch.weight !== undefined) next.weight = Number(patch.weight)
  if (Array.isArray(patch.o)) next.o = patch.o.map(clean)
  if (patch.why !== undefined) next.why = clean(patch.why)

  const v = validateBank({ questions: bank.questions.map((q, i) => (i === idx ? next : q)), blueprint: bank.blueprint })
  if (!v.ok) return { error: v.errors[0], status: 422, validation: v }
  db.prepare('UPDATE question_banks SET questions_json = ?, status = ? WHERE id = ?')
    .run(JSON.stringify(v.questions), bank.status === 'validated' ? 'draft' : bank.status, bankId)
  return { ok: true, question: v.questions[idx], validation: v }
}
