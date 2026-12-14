import { PERSONALITY, TRAITS } from './bank/personality.js'
import { domainLabel } from './domain-label.js'

const shuffle = (arr) => {
  const a = [...arr]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

/** Draw questions under the bank's domain quotas; randomise order and option order. */
export function buildPaper(bank) {
  const picked = []
  for (const [domain, count] of Object.entries(bank.blueprint)) {
    const pool = shuffle(bank.questions.filter((q) => q.domain === domain))
    if (pool.length < count) throw new Error(`Bank "${bank.name}" has ${pool.length} ${domain} questions, blueprint wants ${count}`)
    picked.push(...pool.slice(0, count))
  }
  return shuffle(picked).map((q) => ({
    qid: q.id,
    // order[i] = index in q.o shown at display position i
    order: shuffle(q.o.map((_, i) => i)),
  }))
}

/** What the browser is allowed to see: no answers, no rationale. */
export function publicQuestions(paper, questionsById) {
  return paper.map(({ qid, order }, i) => {
    const q = questionsById.get(qid)
    return { n: i + 1, id: qid, q: q.q, o: order.map((idx) => q.o[idx]) }
  })
}

/** choice is the display index the candidate clicked. */
export function isCorrect(paperEntry, choice, questionsById) {
  if (choice === null || choice === undefined) return false
  const q = questionsById.get(paperEntry.qid)
  if (!q) return false
  return paperEntry.order[choice] === q.a
}

export function scoreTechnical(paper, answersByQid, questionsById) {
  const domains = {}
  let raw = 0
  let max = 0
  let answered = 0
  for (const entry of paper) {
    const q = questionsById.get(entry.qid)
    if (!q) continue
    const choice = answersByQid[entry.qid]
    const correct = isCorrect(entry, choice, questionsById)
    if (choice !== null && choice !== undefined) answered++
    raw += correct ? q.weight : 0
    max += q.weight
    const d = (domains[q.domain] ||= { correct: 0, total: 0, raw: 0, max: 0 })
    d.total++
    d.max += q.weight
    if (correct) { d.correct++; d.raw += q.weight }
  }
  const pct = max ? (raw / max) * 100 : 0
  const domainPct = {}
  for (const [k, v] of Object.entries(domains)) {
    domainPct[k] = { label: domainLabel(k), pct: +((v.raw / v.max) * 100).toFixed(1), correct: v.correct, total: v.total }
  }
  return {
    raw: +raw.toFixed(2), max: +max.toFixed(2), overall: +pct.toFixed(1),
    answered, total: paper.length, domains: domainPct,
  }
}

export function assignBand(overall, domains) {
  const floor = Object.values(domains).some((d) => d.pct < 50)
  if (overall >= 75 && !floor) return 'Senior'
  if (overall >= 50) return 'Mid'
  return 'Junior'
}

const DEDUCTIONS = {
  no_face:        { per: 6,  cap: 20, label: 'No face detected' },
  multiple_faces: { per: 25, cap: 30, label: 'Multiple faces in frame' },
  away:           { per: 3,  cap: 15, label: 'Face off-centre / looking away' },
  tab_hidden:     { per: 8,  cap: 24, label: 'Tab hidden / focus lost' },
  fullscreen_exit:{ per: 5,  cap: 15, label: 'Fullscreen exited' },
  paste:          { per: 10, cap: 20, label: 'Paste attempt' },
  devtools:       { per: 10, cap: 10, label: 'Devtools heuristic triggered' },
}

export function scoreIntegrity(events) {
  const counts = {}
  for (const e of events) counts[e.kind] = (counts[e.kind] || 0) + 1
  let score = 100
  const flags = []
  for (const [kind, n] of Object.entries(counts)) {
    const d = DEDUCTIONS[kind]
    if (!d) continue
    const minus = Math.min(n * d.per, d.cap)
    score -= minus
    flags.push({ kind, label: d.label, count: n, points: minus })
  }
  return { score: Math.max(0, Math.round(score)), flags }
}

export function analyzePersonality(rows) {
  const values = new Map(rows.map((r) => [r.item_id, r.value]))
  const buckets = {}
  for (const item of PERSONALITY) {
    const v = values.get(item.id)
    if (!v) continue
    const adj = item.reverse ? 6 - v : v
    ;(buckets[item.trait] ||= []).push(adj)
  }
  const traits = Object.entries(TRAITS).map(([k, label]) => {
    const arr = buckets[k] || []
    const mean = arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0
    return { key: k, label, pct: arr.length ? Math.round(((mean - 1) / 4) * 100) : null, items: arr.length }
  })

  // Straight-lining: longest run of an identical response.
  const seq = PERSONALITY.map((p) => values.get(p.id)).filter((v) => v != null)
  let run = 1, maxRun = 1
  for (let i = 1; i < seq.length; i++) {
    run = seq[i] === seq[i - 1] ? run + 1 : 1
    maxRun = Math.max(maxRun, run)
  }
  const forward = PERSONALITY.filter((p) => !p.reverse)
  const fives = forward.filter((p) => values.get(p.id) === 5).length
  const extremeBias = forward.length ? Math.round((fives / forward.length) * 100) : 0
  const notes = []
  if (maxRun >= 12) notes.push(`Straight-lined: ${maxRun} identical answers in a row.`)
  if (extremeBias >= 80) notes.push(`Extreme-positive bias: ${extremeBias}% of forward items rated 5.`)
  if (traits.every((t) => t.pct !== null && t.pct >= 90)) notes.push('All traits near ceiling — treat profile as low-signal.')

  return { traits, completed: seq.length, maxRun, extremeBias, notes }
}

export const emptyPersonality = () => ({
  traits: Object.entries(TRAITS).map(([key, label]) => ({ key, label, pct: null, items: 0 })),
  completed: 0, maxRun: 0, extremeBias: 0, notes: [],
})
