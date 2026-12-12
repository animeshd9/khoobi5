import { db } from './db.js'

/** Roles the registration form offers. Additional roles appear automatically
 *  when an admin imports a question bank for them. */
export const ROLES = [
  'SRE',
  'DevOps Engineer',
  'DevSecOps Engineer',
  'Platform Engineer',
  'Infrastructure Engineer',
  'Engineering Manager',
]

/** Sections a candidate can sit. Each has its own clock; the candidate picks
 *  any combination and the duration, within the admin-set bounds. */
export const SECTION_DEFS = {
  personality: {
    key: 'personality',
    label: 'Personality',
    short: '25 Likert items on how you work.',
    order: 10,
    defaultMinutes: 10,
    minMinutes: 5,
    maxMinutes: 30,
  },
  technical: {
    key: 'technical',
    label: 'Technical',
    short: 'Weighted MCQs for the role you applied for.',
    order: 20,
    defaultMinutes: 20,
    minMinutes: 10,
    maxMinutes: 60,
  },
}

export const SECTION_KEYS = Object.keys(SECTION_DEFS).sort(
  (a, b) => SECTION_DEFS[a].order - SECTION_DEFS[b].order,
)

export function setting(key, fallback) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
  return row ? row.value : fallback
}

export function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value))
}

/** Effective section configuration: code defaults overridden by admin settings. */
export function sectionConfig() {
  return Object.fromEntries(SECTION_KEYS.map((key) => {
    const def = SECTION_DEFS[key]
    const enabled = setting(`section.${key}.enabled`, '1') !== '0'
    const defaultMinutes = Number(setting(`section.${key}.default_minutes`, def.defaultMinutes))
    const maxMinutes = Number(setting(`section.${key}.max_minutes`, def.maxMinutes))
    return [key, {
      key, label: def.label, short: def.short, order: def.order,
      enabled,
      defaultMinutes: Number.isFinite(defaultMinutes) ? defaultMinutes : def.defaultMinutes,
      maxMinutes: Number.isFinite(maxMinutes) ? maxMinutes : def.maxMinutes,
      minMinutes: def.minMinutes,
    }]
  }))
}

export function selectedRoles() {
  const fromBanks = db.prepare("SELECT DISTINCT role FROM question_banks WHERE status = 'active'").all().map((r) => r.role)
  return [...new Set([...ROLES, ...fromBanks])].sort()
}

/**
 * Validate a candidate's section selection and turn it into stored form.
 * Accepts ["technical"] or [{key:'technical', minutes:25}].
 */
export function normalizeSections(input) {
  const config = sectionConfig()
  const errors = []
  if (!Array.isArray(input) || input.length === 0) {
    return { ok: false, errors: ['Choose at least one section.'], sections: [] }
  }
  const seen = new Set()
  const sections = []
  for (const raw of input) {
    const key = String((raw && raw.key) || raw || '').trim().toLowerCase()
    const def = config[key]
    if (!def) { errors.push(`Unknown section "${key}".`); continue }
    if (!def.enabled) { errors.push(`${def.label} is not available.`); continue }
    if (seen.has(key)) continue
    seen.add(key)
    const requested = raw && raw.minutes != null ? Number(raw.minutes) : def.defaultMinutes
    const minutes = Number.isFinite(requested) ? Math.round(requested) : def.defaultMinutes
    if (minutes < def.minMinutes || minutes > def.maxMinutes) {
      errors.push(`${def.label} must be between ${def.minMinutes} and ${def.maxMinutes} minutes.`)
      continue
    }
    sections.push({ key, label: def.label, minutes, seconds: minutes * 60 })
  }
  if (sections.length === 0 && errors.length === 0) errors.push('Choose at least one section.')
  sections.sort((a, b) => SECTION_DEFS[a.key].order - SECTION_DEFS[b.key].order)
  return { ok: errors.length === 0, errors, sections }
}

export const sectionLabel = (key) => SECTION_DEFS[key]?.label || key
