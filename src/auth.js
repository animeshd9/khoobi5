import { randomBytes, createHmac, createHash, timingSafeEqual } from 'node:crypto'
import { db, id, now, sha256 } from './db.js'

const SECRET = process.env.SESSION_SECRET || 'dev-only-secret-change-in-production'
export const OTP_TTL_MIN = 10
export const OTP_MAX_ATTEMPTS = 5

// ---------------------------------------------------------------- sessions
const sign = (v) => createHmac('sha256', SECRET).update(v).digest('hex')

export function createSession(userId, ip, ua, hours = 4) {
  const sid = randomBytes(24).toString('hex')
  const expires = new Date(Date.now() + hours * 3600_000).toISOString()
  db.prepare('INSERT INTO sessions (id,user_id,token_hash,expires_at,ip,ua,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(sid, userId, sign(sid), expires, ip || '', ua || '', now())
  return `${sid}.${sign(sid)}`
}

export function readSession(cookie) {
  if (!cookie || !cookie.includes('.')) return null
  const [sid, mac] = cookie.split('.')
  if (!sid || !mac) return null
  const a = Buffer.from(sign(sid), 'hex')
  const b = Buffer.from(mac, 'hex')
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sid)
  if (!row || row.expires_at < now()) return null
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id)
  return user || null
}

export function destroySession(cookie) {
  if (!cookie) return
  const sid = cookie.split('.')[0]
  if (sid) db.prepare('DELETE FROM sessions WHERE id = ?').run(sid)
}

// ---------------------------------------------------------------- OTP
export function issueOtp(userId) {
  const code = String(Math.floor(100000 + Math.random() * 900000))
  const salt = randomBytes(16).toString('hex')
  const expires = new Date(Date.now() + OTP_TTL_MIN * 60_000).toISOString()
  db.prepare('UPDATE otp_codes SET consumed_at = ? WHERE user_id = ? AND consumed_at IS NULL').run(now(), userId)
  db.prepare('INSERT INTO otp_codes (id,user_id,code_hash,salt,expires_at,attempts,created_at) VALUES (?,?,?,?,?,0,?)')
    .run(id(), userId, sha256(code + salt), salt, expires, now())
  return code
}

export function verifyOtp(userId, code) {
  const row = db.prepare(
    `SELECT * FROM otp_codes WHERE user_id = ? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1`
  ).get(userId)
  if (!row) return { ok: false, error: 'No active code. Request a new one.' }
  if (row.expires_at < now()) return { ok: false, error: 'Code expired. Request a new one.' }
  if (row.attempts >= OTP_MAX_ATTEMPTS) return { ok: false, error: 'Too many attempts. Request a new code.' }
  const good = sha256(code + row.salt) === row.code_hash
  db.prepare('UPDATE otp_codes SET attempts = attempts + 1 WHERE id = ?').run(row.id)
  if (!good) return { ok: false, error: 'Incorrect code.' }
  db.prepare('UPDATE otp_codes SET consumed_at = ? WHERE id = ?').run(now(), row.id)
  return { ok: true }
}

// ---------------------------------------------------------------- TOTP (RFC 6238)
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function newTotpSecret(bytes = 20) {
  const buf = randomBytes(bytes)
  let bits = 0, value = 0, out = ''
  for (const byte of buf) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31]
  return out
}

function base32Decode(s) {
  let bits = 0, value = 0
  const out = []
  for (const ch of s.replace(/=+$/, '').toUpperCase()) {
    const idx = B32.indexOf(ch)
    if (idx === -1) continue
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

export function totpAt(secret, stepOffset = 0, digits = 6) {
  const counter = Math.floor(Date.now() / 1000 / 30) + stepOffset
  const buf = Buffer.alloc(8)
  buf.writeUInt32BE(Math.floor(counter / 2 ** 32), 0)
  buf.writeUInt32BE(counter >>> 0, 4)
  const h = createHmac('sha1', base32Decode(secret)).update(buf).digest()
  const off = h[h.length - 1] & 0xf
  const num = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3]
  return String(num % 10 ** digits).padStart(digits, '0')
}

export function verifyTotp(secret, code, window = 1) {
  if (!secret || !code) return false
  const c = String(code).replace(/\s/g, '')
  for (let d = -window; d <= window; d++) {
    if (totpAt(secret, d) === c) return true
  }
  return false
}

export const otpauthUri = (secret, email) =>
  `otpauth://totp/SRE%20Hiring:${encodeURIComponent(email)}?secret=${secret}&issuer=SRE%20Hiring&algorithm=SHA1&digits=6&period=30`

// ---------------------------------------------------------------- TOTP login
export const CHALLENGE_TTL_MIN = 5
export const CHALLENGE_MAX_ATTEMPTS = 5

/** Issued after the email OTP when the account has an authenticator enrolled.
 *  A session cookie is only created once the TOTP code also checks out. */
export function issueChallenge(userId) {
  db.prepare('DELETE FROM login_challenges WHERE user_id = ? AND consumed_at IS NULL').run(userId)
  const cid = randomBytes(18).toString('hex')
  db.prepare('INSERT INTO login_challenges (id,user_id,expires_at,attempts,created_at) VALUES (?,?,?,0,?)')
    .run(cid, userId, new Date(Date.now() + CHALLENGE_TTL_MIN * 60_000).toISOString(), now())
  return cid
}

export function verifyChallenge(challengeId, code) {
  const row = db.prepare('SELECT * FROM login_challenges WHERE id = ? AND consumed_at IS NULL').get(String(challengeId || ''))
  if (!row) return { ok: false, error: 'Sign-in expired. Start again.' }
  if (row.expires_at < now()) return { ok: false, error: 'Sign-in expired. Start again.' }
  if (row.attempts >= CHALLENGE_MAX_ATTEMPTS) return { ok: false, error: 'Too many attempts. Start again.' }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id)
  if (!user?.totp_secret) return { ok: false, error: 'Authenticator is not enrolled.' }
  db.prepare('UPDATE login_challenges SET attempts = attempts + 1 WHERE id = ?').run(row.id)
  if (!verifyTotp(user.totp_secret, code)) return { ok: false, error: 'Code does not match. Check your authenticator.' }
  db.prepare('UPDATE login_challenges SET consumed_at = ? WHERE id = ?').run(now(), row.id)
  return { ok: true, user }
}

export const hashEmail = (e) => createHash('sha256').update(String(e).toLowerCase()).digest('hex')
