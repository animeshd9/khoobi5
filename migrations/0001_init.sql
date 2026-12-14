CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT,
  years INTEGER, resume_url TEXT, consent INTEGER DEFAULT 0, status TEXT DEFAULT 'active',
  totp_secret TEXT, totp_confirmed_at TEXT, is_admin INTEGER DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS otp_codes (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, code_hash TEXT NOT NULL, salt TEXT NOT NULL,
  expires_at TEXT NOT NULL, attempts INTEGER DEFAULT 0, consumed_at TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS login_challenges (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL,
  attempts INTEGER DEFAULT 0, consumed_at TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL, expires_at TEXT NOT NULL,
  ip TEXT, ua TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sittings (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, bank_id TEXT, sections_json TEXT NOT NULL,
  status TEXT DEFAULT 'in_progress', created_at TEXT NOT NULL, completed_at TEXT
);
CREATE TABLE IF NOT EXISTS assessments (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, stage TEXT NOT NULL, status TEXT DEFAULT 'in_progress',
  started_at TEXT NOT NULL, ends_at TEXT NOT NULL, submitted_at TEXT, score_raw REAL, score_max REAL,
  overall_pct REAL, band TEXT, percentile REAL, integrity REAL DEFAULT 100, duration_s INTEGER,
  paper_json TEXT, created_at TEXT NOT NULL, sitting_id TEXT, bank_id TEXT, seconds INTEGER
);
CREATE TABLE IF NOT EXISTS answers (
  id TEXT PRIMARY KEY, assessment_id TEXT NOT NULL, question_id TEXT NOT NULL,
  choice INTEGER, correct INTEGER, weight REAL, answered_at TEXT,
  UNIQUE(assessment_id, question_id)
);
CREATE TABLE IF NOT EXISTS proctor_events (
  id TEXT PRIMARY KEY, assessment_id TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY, assessment_id TEXT NOT NULL, object_key TEXT NOT NULL, taken_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS personality (
  id TEXT PRIMARY KEY, assessment_id TEXT NOT NULL, item_id TEXT NOT NULL, value INTEGER,
  UNIQUE(assessment_id, item_id)
);
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY, assessment_id TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS subscribers (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, active INTEGER DEFAULT 1, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS email_log (
  id TEXT PRIMARY KEY, to_addr TEXT NOT NULL, template TEXT NOT NULL,
  status TEXT NOT NULL, provider_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY, actor_id TEXT, action TEXT NOT NULL, target TEXT, detail TEXT, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS question_banks (
  id TEXT PRIMARY KEY, role TEXT NOT NULL, name TEXT NOT NULL, version INTEGER DEFAULT 1,
  status TEXT DEFAULT 'draft', blueprint_json TEXT NOT NULL, questions_json TEXT NOT NULL,
  source TEXT DEFAULT 'upload', created_by TEXT, created_at TEXT NOT NULL,
  validated_by TEXT, validated_at TEXT, activated_at TEXT
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_answers_a ON answers(assessment_id);
CREATE INDEX IF NOT EXISTS idx_assessments_user ON assessments(user_id, stage);
CREATE INDEX IF NOT EXISTS idx_assessments_sitting ON assessments(sitting_id);
CREATE INDEX IF NOT EXISTS idx_sittings_user ON sittings(user_id, status);
CREATE INDEX IF NOT EXISTS idx_banks_role ON question_banks(role, status);
