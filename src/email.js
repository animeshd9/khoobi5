import { db, id, now, ADMIN_EMAIL } from './db.js'
import { mkdirSync, writeFileSync } from 'node:fs'

const BREVO_KEY = process.env.BREVO_API_KEY || ''
export const FROM = process.env.MAIL_FROM || 'hiring@sre-hiring.local'
const OUTBOX = 'data/outbox'
mkdirSync(OUTBOX, { recursive: true })

/** Demo transport: writes the message to data/outbox and logs it.
 *  Production: set BREVO_API_KEY and the same call hits Brevo's v3 API. */
export async function sendMail({ to, subject, html, template = 'generic' }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const file = `${OUTBOX}/${stamp}-${template}.html`
  writeFileSync(file, html)
  let status = 'preview'
  let providerId = null
  if (BREVO_KEY) {
    try {
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': BREVO_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({
          sender: { email: FROM, name: 'SRE Hiring' },
          to: [{ email: to }],
          subject,
          htmlContent: html,
        }),
      })
      status = res.ok ? 'sent' : `failed:${res.status}`
      if (res.ok) providerId = (await res.json())?.messageId || null
    } catch (e) {
      status = `failed:${e.message}`
    }
  }
  db.prepare('INSERT INTO email_log (id,to_addr,template,status,provider_id,created_at) VALUES (?,?,?,?,?,?)')
    .run(id(), to, template, status, providerId, now())
  console.log(`[mail] ${template} -> ${to} (${status}) preview: ${file}`)
  return { status, file }
}

export function recipients() {
  const admin = db.prepare('SELECT email FROM users WHERE is_admin = 1').get()?.email || ADMIN_EMAIL
  const subs = db.prepare('SELECT email FROM subscribers WHERE active = 1').all().map((r) => r.email)
  return [...new Set([admin, ...subs])]
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

const chip = (label, value, color = '#444CE7') =>
  `<span style="display:inline-block;padding:4px 10px;border-radius:999px;background:${color}12;color:${color};font-size:12px;font-weight:600;margin:0 6px 6px 0">${esc(label)}: ${esc(value)}</span>`

export function reportHtml(report) {
  const { candidate, assessment, personality, integrity } = report
  const bandColor = { Senior: '#16A34A', Mid: '#2563EB', Junior: '#D97706' }[assessment.band] || '#4B5563'
  const domains = Object.values(assessment.domains).map((d) => `
    <tr>
      <td style="padding:7px 0;color:#374151;font-size:13px">${esc(d.label)}</td>
      <td style="padding:7px 0;width:180px">
        <div style="background:#E5E7EB;height:6px;border-radius:3px">
          <div style="width:${Math.min(100, d.pct)}%;background:${d.pct >= 60 ? '#16A34A' : d.pct >= 40 ? '#D97706' : '#DC2626'};height:6px;border-radius:3px"></div>
        </div>
      </td>
      <td style="padding:7px 0;text-align:right;font-size:13px;color:#111827;font-weight:600">${d.pct}%</td>
      <td style="padding:7px 0 7px 12px;text-align:right;font-size:12px;color:#6B7280">${d.correct}/${d.total}</td>
    </tr>`).join('')

  const flags = integrity.flags.length
    ? integrity.flags.map((f) => `<li style="font-size:13px;color:#B91C1C;margin:4px 0">${esc(f.label)} × ${f.count} <span style="color:#6B7280">(−${f.points})</span></li>`).join('')
    : '<li style="font-size:13px;color:#16A34A;margin:4px 0">No proctoring flags.</li>'

  const traits = personality.traits.map((t) =>
    `<tr><td style="padding:5px 0;font-size:13px;color:#374151">${esc(t.label)}</td>
     <td style="padding:5px 10px;width:140px"><div style="background:#E5E7EB;height:5px;border-radius:3px"><div style="width:${t.pct ?? 0}%;background:#444CE7;height:5px;border-radius:3px"></div></div></td>
     <td style="padding:5px 0;text-align:right;font-size:12px;color:#111827;font-weight:600">${t.pct ?? '—'}</td></tr>`).join('')

  return `<!doctype html><html><body style="margin:0;background:#F3F4F6;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif">
  <div style="max-width:660px;margin:24px auto;background:#fff;border:1px solid #E5E7EB;border-radius:14px;overflow:hidden">
    <div style="background:#1a1a3e;padding:20px 26px">
      <div style="color:#A5B4FC;font-size:11px;letter-spacing:.14em;text-transform:uppercase;font-weight:600">SRE Hiring · Stage 1 report</div>
      <div style="color:#fff;font-size:20px;font-weight:700;margin-top:4px">${esc(candidate.name)}</div>
      <div style="color:#C7D2FE;font-size:13px;margin-top:2px">${esc(candidate.email)} · ${esc(candidate.role || '—')} · ${candidate.years ?? '—'} yrs</div>
    </div>
    <div style="padding:22px 26px">
      <div style="margin-bottom:14px">
        ${chip('Band', assessment.band, bandColor)}
        ${chip('Overall', assessment.overall + '%')}
        ${chip('Percentile', assessment.percentile == null ? 'n/a' : assessment.percentile + 'th')}
        ${chip('Integrity', integrity.score + '/100', integrity.score >= 80 ? '#16A34A' : '#DC2626')}
        ${chip('Answered', assessment.answered + '/' + assessment.total)}
        ${chip('Time', assessment.duration_s + 's')}
      </div>
      <h3 style="font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#6B7280;margin:20px 0 6px">Technical by domain</h3>
      <table style="width:100%;border-collapse:collapse">${domains}</table>
      <h3 style="font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#6B7280;margin:22px 0 6px">Proctoring</h3>
      <ul style="margin:0;padding-left:18px">${flags}</ul>
      <h3 style="font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#6B7280;margin:22px 0 6px">Personality profile</h3>
      <table style="width:100%;border-collapse:collapse">${traits}</table>
      ${personality.notes.length ? `<p style="font-size:12px;color:#B45309;background:#FFFBEB;border:1px solid #FDE68A;padding:8px 10px;border-radius:8px">${personality.notes.map(esc).join('<br>')}</p>` : ''}
      <p style="margin:22px 0 0;font-size:12px;color:#9CA3AF">Assessment ${esc(assessment.id)} · generated ${esc(new Date().toISOString())} · open the admin dashboard for snapshots and the full timeline.</p>
    </div>
  </div></body></html>`
}

/** Personality-only sittings have no band or domains, so they get their own
 *  layout instead of the technical report. */
export function personalityReportHtml(report) {
  const { candidate, assessment, personality, integrity } = report
  const flags = integrity.flags.length
    ? integrity.flags.map((f) => `<li style="font-size:13px;color:#B91C1C;margin:4px 0">${esc(f.label)} × ${f.count} <span style="color:#6B7280">(−${f.points})</span></li>`).join('')
    : '<li style="font-size:13px;color:#16A34A;margin:4px 0">No proctoring flags.</li>'
  const traits = personality.traits.map((t) =>
    `<tr><td style="padding:5px 0;font-size:13px;color:#374151">${esc(t.label)}</td>
     <td style="padding:5px 10px;width:140px"><div style="background:#E5E7EB;height:5px;border-radius:3px"><div style="width:${t.pct ?? 0}%;background:#444CE7;height:5px;border-radius:3px"></div></div></td>
     <td style="padding:5px 0;text-align:right;font-size:12px;color:#111827;font-weight:600">${t.pct ?? '—'}</td></tr>`).join('')

  return `<!doctype html><html><body style="margin:0;background:#F3F4F6;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif">
  <div style="max-width:660px;margin:24px auto;background:#fff;border:1px solid #E5E7EB;border-radius:14px;overflow:hidden">
    <div style="background:#1a1a3e;padding:20px 26px">
      <div style="color:#A5B4FC;font-size:11px;letter-spacing:.14em;text-transform:uppercase;font-weight:600">SRE Hiring · Stage 1 personality</div>
      <div style="color:#fff;font-size:20px;font-weight:700;margin-top:4px">${esc(candidate.name)}</div>
      <div style="color:#C7D2FE;font-size:13px;margin-top:2px">${esc(candidate.email)} · ${esc(candidate.role || '—')} · ${candidate.years ?? '—'} yrs</div>
    </div>
    <div style="padding:22px 26px">
      <div style="margin-bottom:14px">
        ${chip('Profile', 'personality only', '#444CE7')}
        ${chip('Items', (assessment.answered ?? 0) + '/' + assessment.total)}
        ${chip('Integrity', integrity.score + '/100', integrity.score >= 80 ? '#16A34A' : '#DC2626')}
        ${chip('Time', assessment.duration_s + 's')}
      </div>
      <h3 style="font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#6B7280;margin:20px 0 6px">Traits</h3>
      <table style="width:100%;border-collapse:collapse">${traits}</table>
      <h3 style="font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#6B7280;margin:22px 0 6px">Proctoring</h3>
      <ul style="margin:0;padding-left:18px">${flags}</ul>
      ${personality.notes.length ? `<p style="font-size:12px;color:#B45309;background:#FFFBEB;border:1px solid #FDE68A;padding:8px 10px;border-radius:8px">${personality.notes.map(esc).join('<br>')}</p>` : ''}
      <p style="margin:22px 0 0;font-size:12px;color:#9CA3AF">Assessment ${esc(assessment.id)} · generated ${esc(new Date().toISOString())} · open the admin dashboard for snapshots and the full timeline.</p>
    </div>
  </div></body></html>`
}

export async function notifyReport(report) {
  const isPersonality = report.kind === 'personality'
  const subject = isPersonality
    ? `[Stage 1] ${report.candidate.name} — personality profile`
    : `[Stage 1] ${report.candidate.name} — ${report.assessment.band} · ${report.assessment.overall}%`
  const html = isPersonality ? personalityReportHtml(report) : reportHtml(report)
  const out = []
  for (const to of recipients()) out.push(await sendMail({ to, subject, html, template: 'stage1-report' }))
  return out
}

export const otpEmailHtml = (code) => `<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#F9FAFB;padding:32px">
<div style="max-width:420px;margin:auto;background:#fff;border:1px solid #E5E7EB;border-radius:14px;padding:26px">
<div style="font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:#6B7280;font-weight:600">SRE Hiring</div>
<h2 style="font-size:18px;color:#111827;margin:6px 0 4px">Your verification code</h2>
<p style="font-size:13px;color:#4B5563;margin:0 0 18px">Enter this in the assessment window. It expires in 10 minutes.</p>
<div style="font-size:30px;letter-spacing:.28em;font-weight:700;color:#111827;background:#F3F4F6;padding:14px;text-align:center;border-radius:10px">${code}</div>
<p style="font-size:12px;color:#9CA3AF;margin:18px 0 0">If you did not request this, ignore the message.</p>
</div></body></html>`
