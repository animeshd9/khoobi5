import { DatabaseSync } from 'node:sqlite'
import { randomUUID, randomBytes, createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

const DB_PATH = process.env.DB_PATH || 'data/app.db'
mkdirSync(dirname(DB_PATH), { recursive: true })
mkdirSync('data/snapshots', { recursive: true })

export const db = new DatabaseSync(DB_PATH)
db.exec('PRAGMA journal_mode = WAL')
db.exec('PRAGMA foreign_keys = ON')

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  role TEXT,
  years INTEGER,
  resume_url TEXT,
  consent INTEGER DEFAULT 0,
  status TEXT DEFAULT 'active',
  totp_secret TEXT,
  totp_confirmed_at TEXT,
  is_admin INTEGER DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS otp_codes (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, code_hash TEXT NOT NULL,
  salt TEXT NOT NULL, expires_at TEXT NOT NULL, attempts INTEGER DEFAULT 0,
  consumed_at TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS login_challenges (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL,
  attempts INTEGER DEFAULT 0, consumed_at TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL, ip TEXT, ua TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sittings (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, bank_id TEXT,
  sections_json TEXT NOT NULL, status TEXT DEFAULT 'in_progress',
  created_at TEXT NOT NULL, completed_at TEXT
);
CREATE TABLE IF NOT EXISTS assessments (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, stage TEXT NOT NULL,
  status TEXT DEFAULT 'in_progress', started_at TEXT NOT NULL, ends_at TEXT NOT NULL,
  submitted_at TEXT, score_raw REAL, score_max REAL, overall_pct REAL,
  band TEXT, percentile REAL, integrity REAL DEFAULT 100, duration_s INTEGER,
  paper_json TEXT, created_at TEXT NOT NULL,
  sitting_id TEXT, bank_id TEXT, seconds INTEGER
);
CREATE TABLE IF NOT EXISTS answers (
  id TEXT PRIMARY KEY, assessment_id TEXT NOT NULL, question_id TEXT NOT NULL,
  choice INTEGER, correct INTEGER, weight REAL, answered_at TEXT
);
CREATE TABLE IF NOT EXISTS proctor_events (
  id TEXT PRIMARY KEY, assessment_id TEXT NOT NULL, kind TEXT NOT NULL,
  detail TEXT, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY, assessment_id TEXT NOT NULL, object_key TEXT NOT NULL,
  taken_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS personality (
  id TEXT PRIMARY KEY, assessment_id TEXT NOT NULL, item_id TEXT NOT NULL,
  value INTEGER
);
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY, assessment_id TEXT NOT NULL, payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS subscribers (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, active INTEGER DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS email_log (
  id TEXT PRIMARY KEY, to_addr TEXT NOT NULL, template TEXT NOT NULL,
  status TEXT NOT NULL, provider_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY, actor_id TEXT, action TEXT NOT NULL, target TEXT,
  detail TEXT, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS question_banks (
  id TEXT PRIMARY KEY, role TEXT NOT NULL, name TEXT NOT NULL,
  version INTEGER DEFAULT 1, status TEXT DEFAULT 'draft',
  blueprint_json TEXT NOT NULL, questions_json TEXT NOT NULL,
  source TEXT DEFAULT 'upload', created_by TEXT, created_at TEXT NOT NULL,
  validated_by TEXT, validated_at TEXT, activated_at TEXT
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY, value TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_answers_a ON answers(assessment_id);
CREATE INDEX IF NOT EXISTS idx_assessments_user ON assessments(user_id, stage);
CREATE INDEX IF NOT EXISTS idx_assessments_sitting ON assessments(sitting_id);
CREATE INDEX IF NOT EXISTS idx_sittings_user ON sittings(user_id, status);
CREATE INDEX IF NOT EXISTS idx_banks_role ON question_banks(role, status);
`)

/** Additive migrations for databases created by the first demo build. */
function ensureColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all()
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
}
ensureColumn('assessments', 'sitting_id', 'TEXT')
ensureColumn('assessments', 'bank_id', 'TEXT')
ensureColumn('assessments', 'seconds', 'INTEGER')

export const now = () => new Date().toISOString()
export const id = () => randomUUID()
export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex')
export const rand = (n = 32) => randomBytes(n).toString('hex')

export function audit(actorId, action, target = null, detail = null) {
  db.prepare('INSERT INTO audit_log (id,actor_id,action,target,detail,at) VALUES (?,?,?,?,?,?)')
    .run(id(), actorId, action, target, detail, now())
}

export function seed() {
  const adminEmail = process.env.ADMIN_EMAIL || 'admin@sre-hiring.local'
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(adminEmail)
  if (!existing) {
    db.prepare(`INSERT INTO users (id,email,name,role,years,consent,status,is_admin,created_at)
                VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(id(), adminEmail, 'Hiring Admin', 'admin', 0, 1, 'active', 1, now())
    console.log('[seed] admin created:', adminEmail)
  }
  const sub = process.env.SUBSCRIBER_EMAIL
  if (sub) {
    db.prepare('INSERT OR IGNORE INTO subscribers (id,email,active,created_at) VALUES (?,?,?,?)')
      .run(id(), sub, 1, now())
  }
  return { adminEmail }
}

export const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@sre-hiring.local'
export const DB_FILE = join(process.cwd(), DB_PATH)
