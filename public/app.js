/* SRE Hiring — single-page demo client. No framework, no build step. */
const app = document.getElementById('app')
const nav = document.getElementById('topnav')
const toastRoot = document.getElementById('toasts')

let CONFIG = null
let CONFIG_LOAD_ERROR = null
let ME = null
let cleanups = []
let runToken = 0
let detectorPromise = null
const lastEvent = {}

const store = {
  get(k, d) { try { const v = sessionStorage.getItem('sre:' + k); return v ? JSON.parse(v) : d } catch { return d } },
  set(k, v) { try { sessionStorage.setItem('sre:' + k, JSON.stringify(v)) } catch {} },
  del(k) { try { sessionStorage.removeItem('sre:' + k) } catch {} },
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

const ist = (iso) => iso ? new Date(iso).toLocaleString('en-IN', {
  timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
}) + ' IST' : '—'

const fmtClock = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`

async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
  })
  const ct = res.headers.get('content-type') || ''
  const body = ct.includes('application/json') ? await res.json().catch(() => ({})) : await res.text()
  if (!res.ok) {
    if (res.status === 401 && ME) { ME = null; paintNav() }
    const msg = (body && body.error) || (typeof body === 'string' && body.slice(0, 120)) || `Request failed (${res.status})`
    const err = new Error(msg); err.status = res.status; err.body = body; throw err
  }
  return body
}

function toast(msg, kind = '') {
  const el = document.createElement('div')
  el.className = 'toast ' + kind
  el.textContent = msg
  toastRoot.appendChild(el)
  setTimeout(() => el.remove(), 4200)
}

const go = (hash) => { location.hash = hash }
const onCleanup = (fn) => cleanups.push(fn)
function cleanup() {
  runToken++
  cleanups.forEach((fn) => { try { fn() } catch {} })
  cleanups = []
  Object.keys(lastEvent).forEach((k) => delete lastEvent[k])
}

function paintNav() {
  if (!ME) {
    nav.innerHTML = `<a href="#/signin">Sign in</a><a class="btn btn-primary btn-sm" href="#/register">Start assessment</a>`
    return
  }
  if (ME.isAdmin) {
    nav.innerHTML = `
      <span class="who">${esc(ME.name)}</span>
      <a href="#/admin">Dashboard</a>
      <a href="#/admin/banks">Question banks</a>
      <a href="#/admin/settings">Settings</a>
      <button id="navOut">Sign out</button>`
  } else {
    nav.innerHTML = `
      <span class="who">${esc(ME.name)}</span>
      <a href="#/profile">Assessment</a>
      <a href="#/reports">My reports</a>
      <button id="navOut">Sign out</button>`
  }
  document.getElementById('navOut').onclick = async () => {
    try { await api('/api/logout', { method: 'POST' }) } catch {}
    ME = null; paintNav(); go('#/'); toast('Signed out')
  }
}

// ------------------------------------------------------------------ camera
async function startCamera(video) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera API is not available in this browser.')
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' }, audio: false,
  })
  video.srcObject = stream
  await video.play().catch(() => {})
  onCleanup(() => stream.getTracks().forEach((t) => t.stop()))
  return stream
}

function grab(video, w = 640, h = 480) {
  const c = document.createElement('canvas')
  c.width = w; c.height = h
  const ctx = c.getContext('2d')
  const vw = video.videoWidth || w, vh = video.videoHeight || h
  const scale = Math.min(vw / w, vh / h)
  const sw = w * scale, sh = h * scale
  ctx.drawImage(video, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, w, h)
  return c.toDataURL('image/jpeg', 0.72)
}

async function getDetector() {
  if (detectorPromise) return detectorPromise
  detectorPromise = (async () => {
    const { FilesetResolver, FaceDetector } = await import('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.3.0/+esm')
    const vision = await FilesetResolver.forVisionTasks('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.3.0/wasm')
    return FaceDetector.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite',
        delegate: 'GPU',
      },
      runningMode: 'VIDEO',
      minDetectionConfidence: 0.5,
    })
  })()
  return detectorPromise
}

/** Calls onStatus(one of ok|no_face|multiple|away, faceCount). */
async function watchFace(video, onStatus) {
  let det
  try { det = await getDetector() } catch (e) { onStatus('unavailable', 0); return }
  const tick = () => {
    if (!video.videoWidth || video.readyState < 2) return
    try {
      const res = det.detectForVideo(video, performance.now())
      const faces = res.detections || []
      if (faces.length === 0) return onStatus('no_face', 0)
      if (faces.length > 1) return onStatus('multiple', faces.length)
      const b = faces[0].boundingBox
      const cx = (b.originX + b.width / 2) / video.videoWidth
      const cy = (b.originY + b.height / 2) / video.videoHeight
      onStatus(Math.abs(cx - 0.5) > 0.3 || Math.abs(cy - 0.5) > 0.32 ? 'away' : 'ok', 1)
    } catch {}
  }
  const iv = setInterval(tick, 2000)
  onCleanup(() => clearInterval(iv))
}

function event(id, kind, detail = '') {
  const t = Date.now()
  if (lastEvent[kind] && t - lastEvent[kind] < 30000) return
  lastEvent[kind] = t
  api(`/api/assessments/${id}/event`, { method: 'POST', body: JSON.stringify({ kind, detail }) }).catch(() => {})
}

// ------------------------------------------------------------------ dialogs
function dialog({ title, body, confirm = 'Confirm', cancel = 'Cancel', danger = false }) {
  return new Promise((resolve) => {
    const root = document.getElementById('modal-root')
    root.innerHTML = `
      <div style="position:fixed;inset:0;background:rgba(17,24,39,.45);z-index:80;display:grid;place-items:center;padding:20px" id="dlgWrap">
        <div style="background:#fff;border-radius:14px;max-width:440px;width:100%;padding:22px;box-shadow:var(--shadow-lg)">
          <h3 style="font-size:16px;font-weight:700">${esc(title)}</h3>
          <div class="muted mt8" style="font-size:13.5px">${body}</div>
          <div class="row" style="justify-content:flex-end;margin-top:20px">
            <button class="btn" id="dlgNo">${esc(cancel)}</button>
            <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" id="dlgYes">${esc(confirm)}</button>
          </div>
        </div>
      </div>`
    const close = (v) => { root.innerHTML = ''; resolve(v) }
    document.getElementById('dlgYes').onclick = () => close(true)
    document.getElementById('dlgNo').onclick = () => close(false)
    document.getElementById('dlgWrap').onclick = (e) => { if (e.target.id === 'dlgWrap') close(false) }
  })
}

// ------------------------------------------------------------------ sections
/** Section picker shared by registration and the assessment page. */
function defaultSectionList() {
  return CONFIG.sectionOrder
    .filter((k) => CONFIG.sections[k].enabled)
    .map((k) => ({ key: k, minutes: CONFIG.sections[k].defaultMinutes }))
}

function sectionPickerHtml(chosen) {
  const list = Array.isArray(chosen) && chosen.length ? chosen : defaultSectionList()
  const byKey = Object.fromEntries(list.map((s) => [s.key, s.minutes]))
  return CONFIG.sectionOrder.map((k) => {
    const s = CONFIG.sections[k]
    const on = byKey[k] != null && s.enabled
    return `<label class="sec-opt ${on ? 'on' : ''}" data-key="${k}">
      <input type="checkbox" class="sec-on" ${on ? 'checked' : ''} ${s.enabled ? '' : 'disabled'} />
      <div style="flex:1;min-width:0">
        <div class="row between wrap" style="gap:8px">
          <b>${esc(s.label)} section</b>
          <span class="row" style="gap:6px">
            <input class="input sec-min" type="number" min="${s.minMinutes}" max="${s.maxMinutes}"
                   value="${byKey[k] ?? s.defaultMinutes}" ${on ? '' : 'disabled'} style="width:78px;height:34px" />
            <span class="small faint">min</span>
          </span>
        </div>
        <div class="small muted mt8">${esc(s.short)} · allowed ${s.minMinutes}–${s.maxMinutes} minutes</div>
      </div>
    </label>`
  }).join('')
}

function wireSectionPicker(root) {
  root.querySelectorAll('.sec-opt').forEach((el) => {
    const on = el.querySelector('.sec-on')
    const min = el.querySelector('.sec-min')
    on.onchange = () => {
      min.disabled = !on.checked
      el.classList.toggle('on', on.checked)
    }
  })
}

function readSectionPicker(root) {
  const out = []
  root.querySelectorAll('.sec-opt').forEach((el) => {
    if (!el.querySelector('.sec-on').checked) return
    out.push({ key: el.dataset.key, minutes: Number(el.querySelector('.sec-min').value) })
  })
  return out
}

const sectionSummary = (sections) => sections
  .map((s) => `${s.label || CONFIG.sections[s.key]?.label || s.key} ${s.minutes}m`)
  .join(' + ')

// ------------------------------------------------------------------ views
function viewHome() {
  app.innerHTML = `
  <section class="hero">
    <div>
      <div class="kicker">Stage 1 · technical screening</div>
      <h1 class="display">A timed filter for SRE, DevOps and platform candidates.</h1>
      <p class="lede mt16">Pick the sections you need — technical, personality, or both — and set the clock for each. Weighted questions, camera-held integrity checks, scored and emailed before the candidate closes the tab.</p>
      <div class="row mt24 wrap">
        <a class="btn btn-primary btn-lg" href="#/register">Start the assessment</a>
        <a class="btn btn-lg" href="#/signin">Sign in / resume</a>
      </div>
      <div class="row wrap mt16 small faint" style="gap:14px">
        <span>Registration is part of the start flow</span><span>·</span><span>Email OTP + authenticator</span><span>·</span><span>Runs on free-tier infrastructure</span>
      </div>
    </div>
    <aside class="hero-panel">
      <div class="ph"><span><span class="livedot"></span>Assessment blueprint</span><span>v${esc(CONFIG.version)}</span></div>
      <div class="hp-row"><span>Technical questions</span><span>60 / 90 pool</span></div>
      <div class="hp-row"><span>Technical clock</span><span>20:00 default</span></div>
      <div class="hp-row"><span>Personality items</span><span>25, own clock</span></div>
      <div class="hp-row"><span>Sections</span><span>Choose one or both</span></div>
      <div class="hp-row"><span>Role banks</span><span>${esc(CONFIG.roles.length)} roles</span></div>
      <div class="hp-row"><span>Result delivery</span><span>Admin + subscribers</span></div>
      <div class="hp-row"><span>SMS cost</span><span>₹0 — not used</span></div>
    </aside>
  </section>

  <section class="steps">
    <div class="step"><div class="sn">1</div><h4>Register and choose</h4><p>Name, email, role, then pick personality and/or technical and set the minutes for each.</p></div>
    <div class="step"><div class="sn">2</div><h4>Verify</h4><p>Email OTP, then scan a QR code into any authenticator app. No SMS, no cost.</p></div>
    <div class="step"><div class="sn">3</div><h4>Sit the sections</h4><p>${CONFIG.snapshotsEnabled === false ? 'Local face checks, proctoring events and a server-side clock per section; no webcam images are stored.' : 'Camera on, identity photo, a snapshot every 45 seconds, a server-side clock per section.'}</p></div>
    <div class="step"><div class="sn">4</div><h4>Result</h4><p>Weighted score, band, percentile and integrity flags go out by email instantly.</p></div>
  </section>

  <section class="grid3 mt32">
    <div class="card">
      <div class="kicker">What it measures</div>
      <h3 class="mt8">Depth across the stack</h3>
      <p class="small muted mt8">Linux internals, DNS/TCP/HTTP, Kubernetes failure modes, container runtime, Terraform state, IAM, SLO maths, threat modelling and shell.</p>
    </div>
    <div class="card">
      <div class="kicker">How it scores</div>
      <h3 class="mt8">Weighted, not flat</h3>
      <p class="small muted mt8">Senior items carry twice the weight of junior ones. Per-domain breakdown, same-bank cohort percentile, and a band that respects domain floors.</p>
    </div>
    <div class="card">
      <div class="kicker">Integrity</div>
      <h3 class="mt8">Visible, not invasive</h3>
      <p class="small muted mt8">${CONFIG.snapshotsEnabled === false ? 'Face presence, multiple faces, tab focus and fullscreen exits are checked or logged; webcam images are not captured or stored.' : 'Face presence, multiple faces, tab focus and fullscreen exits are logged with periodic snapshots. No video leaves the browser.'}</p>
    </div>
  </section>

  <footer class="footer"><span>SRE Hiring · Stage 1</span><span>Demo build · local transport</span></footer>`
}

function viewSignin() {
  app.innerHTML = `
  <section class="auth">
    <div class="card">
      <div class="kicker">Returning candidate or admin</div>
      <h2 class="mt8" style="font-size:24px">Sign in</h2>
      <p class="small muted mt8">We email a six-digit code. No password exists for your account. Admins use the same door.</p>
      <div id="err"></div>
      <form id="f" class="stack mt24">
        <div class="field"><label for="email">Email address</label>
          <input class="input" id="email" type="email" required placeholder="you@company.com" autocomplete="email" /></div>
        <button class="btn btn-primary btn-lg btn-block" id="submit">Send code</button>
      </form>
      ${CONFIG.dev ? `<div class="banner banner-info mt16"><div><b>Demo admin:</b> <code>${esc(CONFIG.adminEmail || '')}</code> — the OTP appears on the next screen and in the server console. You will land on the results dashboard.</div></div>` : ''}
      <p class="small faint mt16">New here? <a href="#/register">Start the assessment</a> — registration is part of it.</p>
    </div>
    <aside class="auth-aside">
      <h4>What happens next</h4>
      <div class="side-item"><b>1.</b><span>A code goes to your inbox, valid for ${esc(CONFIG.otpTtlMinutes)} minutes.</span></div>
      <div class="side-item"><b>2.</b><span>If you enrolled an authenticator, a 6-digit TOTP is asked next.</span></div>
      <div class="side-item"><b>3.</b><span>You are returned to your sitting, timers included.</span></div>
      <div class="side-item"><b>Admin</b><span>Same flow, then the results dashboard, question banks and settings.</span></div>
    </aside>
  </section>`
  document.getElementById('f').onsubmit = async (e) => {
    e.preventDefault()
    const btn = document.getElementById('submit')
    btn.disabled = true; btn.textContent = 'Sending…'
    try {
      const email = document.getElementById('email').value.trim()
      const r = await api('/api/login', { method: 'POST', body: JSON.stringify({ email }) })
      store.set('pendingEmail', email)
      store.del('pendingSections')
      if (r.devOtp) store.set('devOtp', r.devOtp)
      go('#/verify')
    } catch (err) {
      document.getElementById('err').innerHTML = `<div class="banner banner-bad mt16">${esc(err.message)}</div>`
      btn.disabled = false; btn.textContent = 'Send code'
    }
  }
}

function viewRegister() {
  app.innerHTML = `
  <section class="auth">
    <div class="card">
      <div class="kicker">Step 1 of 4 · register and choose</div>
      <h2 class="mt8" style="font-size:24px">Start the assessment</h2>
      <p class="small muted mt8">This creates your account and picks what you sit. Registration is not a separate step.</p>
      ${CONFIG_LOAD_ERROR ? `<div class="banner banner-warn mt16"><div>Assessment settings could not be loaded. Showing the standard section options; <button class="btn btn-sm" id="retryConfig">try again</button>.</div></div>` : ''}
      <div id="err"></div>
      <form id="f" class="stack mt24">
        <div class="grid2">
          <div class="field"><label for="name">Full name</label>
            <input class="input" id="name" required placeholder="Priya Raman" autocomplete="name" /></div>
          <div class="field"><label for="email">Work email</label>
            <input class="input" id="email" type="email" required placeholder="you@company.com" autocomplete="email" /></div>
        </div>
        <div class="grid2">
          <div class="field"><label for="role">Role you are applying for</label>
            <select class="select" id="role">
              ${CONFIG.roles.map((r) => `<option>${esc(r)}</option>`).join('')}
            </select></div>
          <div class="field"><label for="years">Years of relevant experience</label>
            <input class="input" id="years" type="number" min="0" max="40" value="3" /></div>
        </div>
        <div class="field"><label for="resume">Resume or profile URL <span class="faint">(optional)</span></label>
          <input class="input" id="resume" type="url" placeholder="https://…" /></div>
        <div>
          <div class="row between wrap" style="margin-bottom:8px">
            <label style="font-size:12.5px;font-weight:600;color:var(--ink-2)">Sections and time limits</label>
            <span class="small faint">Pick one or both. Each has its own clock.</span>
          </div>
          <div class="stack" id="picker">${sectionPickerHtml(store.get('sections'))}</div>
        </div>
        <label class="check">
          <input type="checkbox" id="consent" />
          <span><b>Consent.</b> ${CONFIG.snapshotsEnabled === false
    ? 'I understand the camera is used during my assessment for local face-presence checks; no webcam images are captured or stored. Proctoring events and my assessment data are retained for 180 days. Results are shared with the hiring team and its subscribers.'
    : 'I understand the session uses my camera: one identity photo and a snapshot roughly every 45 seconds, plus face-presence events. I agree to the 180-day retention of these images and my assessment data. Results are shared with the hiring team and its subscribers.'}</span>
        </label>
        <button class="btn btn-primary btn-lg btn-block" id="submit">Create account and send code</button>
      </form>
      <p class="small faint mt16">Already registered? <a href="#/signin">Sign in</a></p>
    </div>
    <aside class="auth-aside">
      <h4>What you can sit</h4>
      ${CONFIG.sectionOrder.map((k) => {
        const s = CONFIG.sections[k]
        return `<div class="side-item"><b>${esc(s.label)}</b><span>${esc(s.short)} You choose the minutes (${s.minMinutes}–${s.maxMinutes}).</span></div>`
      }).join('')}
      <div class="side-item"><b>2</b><span>emails: the OTP now, the result when you submit.</span></div>
      <div class="side-item"><b>Free</b><span>Email OTP and authenticator apps cost nothing to run. SMS is deliberately not used.</span></div>
    </aside>
  </section>`
  const retryConfig = document.getElementById('retryConfig')
  if (retryConfig) retryConfig.onclick = () => location.reload()
  wireSectionPicker(document.getElementById('picker'))
  document.getElementById('f').onsubmit = async (e) => {
    e.preventDefault()
    const btn = document.getElementById('submit')
    const errBox = document.getElementById('err')
    errBox.innerHTML = ''
    const sections = readSectionPicker(document.getElementById('picker'))
    if (!sections.length) {
      errBox.innerHTML = `<div class="banner banner-warn mt16">Choose at least one section.</div>`
      return
    }
    const payload = {
      name: document.getElementById('name').value.trim(),
      email: document.getElementById('email').value.trim(),
      role: document.getElementById('role').value,
      years: Number(document.getElementById('years').value),
      resumeUrl: document.getElementById('resume').value.trim(),
      consent: document.getElementById('consent').checked,
    }
    if (!payload.consent) { errBox.innerHTML = `<div class="banner banner-warn mt16">Camera and data-retention consent is required to continue.</div>`; return }
    btn.disabled = true; btn.textContent = 'Working…'
    try {
      const r = await api('/api/register', { method: 'POST', body: JSON.stringify(payload) })
      store.set('pendingEmail', r.email)
      store.set('sections', sections)
      if (r.devOtp) store.set('devOtp', r.devOtp)
      go('#/verify')
    } catch (err) {
      errBox.innerHTML = `<div class="banner banner-bad mt16">${esc(err.message)}</div>`
      btn.disabled = false; btn.textContent = 'Create account and send code'
    }
  }
}

function viewVerify() {
  const email = store.get('pendingEmail')
  if (!email) return go('#/signin')
  const devOtp = store.get('devOtp')
  app.innerHTML = `
  <section class="auth">
    <div class="card">
      <div class="kicker">Step 2 of 4</div>
      <h2 class="mt8" style="font-size:24px">Check your inbox</h2>
      <p class="small muted mt8">A six-digit code is on its way to <b>${esc(email)}</b>. It expires in ${esc(CONFIG.otpTtlMinutes)} minutes.</p>
      ${devOtp ? `<div class="banner banner-info mt16"><div><b>Demo transport.</b> No email is actually sent. Your code is <code>${esc(devOtp)}</code>.<br><button class="btn btn-sm mt8" id="fill">Fill the code</button></div></div>` : ''}
      <div id="err"></div>
      <form id="f" class="stack mt24">
        <div class="field"><label for="code">Verification code</label>
          <input class="input mono" id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6"
                 placeholder="000000" style="letter-spacing:.35em;font-size:18px;text-align:center" /></div>
        <button class="btn btn-primary btn-lg btn-block" id="submit">Verify and continue</button>
      </form>
      <div class="row between mt16">
        <a class="small" href="#/signin">Use a different email</a>
        <button class="btn btn-sm" id="resend">Resend code</button>
      </div>
    </div>
    <aside class="auth-aside">
      <h4>Why a code</h4>
      <div class="side-item"><b>₹0</b><span>Email OTP and authenticator apps have no per-message cost. SMS is deliberately not used.</span></div>
      <div class="side-item"><b>10 min</b><span>Codes are single-use, hashed at rest, five attempts maximum.</span></div>
    </aside>
  </section>`
  const codeInput = document.getElementById('code')
  if (devOtp) document.getElementById('fill').onclick = () => { codeInput.value = devOtp; codeInput.focus() }
  document.getElementById('resend').onclick = async () => {
    try {
      const r = await api('/api/login', { method: 'POST', body: JSON.stringify({ email }) })
      if (r.devOtp) { store.set('devOtp', r.devOtp); toast('New code: ' + r.devOtp, 'ok') }
      else toast('Code sent')
    } catch (e) { toast(e.message, 'bad') }
  }
  document.getElementById('f').onsubmit = async (e) => {
    e.preventDefault()
    const btn = document.getElementById('submit')
    btn.disabled = true; btn.textContent = 'Verifying…'
    try {
      const r = await api('/api/verify', { method: 'POST', body: JSON.stringify({ email, code: codeInput.value.trim() }) })
      store.del('devOtp')
      if (r.mfa === 'totp') {
        store.set('challenge', r.challenge)
        return go('#/totp')
      }
      ME = r.user
      paintNav()
      go(r.next === 'admin' ? '#/admin' : r.next === 'enrol' ? '#/enrol' : '#/profile')
    } catch (err) {
      document.getElementById('err').innerHTML = `<div class="banner banner-bad mt16">${esc(err.message)}</div>`
      btn.disabled = false; btn.textContent = 'Verify and continue'
    }
  }
}

function viewTotp() {
  const challenge = store.get('challenge')
  if (!challenge) return go('#/signin')
  app.innerHTML = `
  <section class="auth">
    <div class="card">
      <div class="kicker">Second factor</div>
      <h2 class="mt8" style="font-size:24px">Authenticator code</h2>
      <p class="small muted mt8">Open your authenticator app and enter the current six-digit code for SRE Hiring.</p>
      <div id="err"></div>
      <form id="f" class="stack mt24">
        <div class="field"><label for="code">6-digit code</label>
          <input class="input mono" id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6"
                 placeholder="000000" style="letter-spacing:.35em;font-size:18px;text-align:center" /></div>
        <button class="btn btn-primary btn-lg btn-block" id="submit">Sign in</button>
      </form>
      <button class="btn btn-sm mt16" id="back">Use a different email</button>
    </div>
    <aside class="auth-aside">
      <h4>Lost the app?</h4>
      <div class="side-item"><b>Recovery</b><span>Production adds single-use recovery codes at enrolment. The demo does not issue them.</span></div>
      <div class="side-item"><b>5 min</b><span>The challenge expires quickly; codes rotate every 30 seconds.</span></div>
    </aside>
  </section>`
  document.getElementById('back').onclick = () => { store.del('challenge'); go('#/signin') }
  document.getElementById('f').onsubmit = async (e) => {
    e.preventDefault()
    const btn = document.getElementById('submit')
    btn.disabled = true; btn.textContent = 'Checking…'
    try {
      const r = await api('/api/verify/totp', { method: 'POST', body: JSON.stringify({ challenge, code: document.getElementById('code').value.trim() }) })
      store.del('challenge')
      ME = r.user
      paintNav()
      go(r.next === 'admin' ? '#/admin' : r.next === 'enrol' ? '#/enrol' : '#/profile')
    } catch (err) {
      document.getElementById('err').innerHTML = `<div class="banner banner-bad mt16">${esc(err.message)}</div>`
      btn.disabled = false; btn.textContent = 'Sign in'
    }
  }
}

function viewEnrol() {
  app.innerHTML = `
  <section class="auth">
    <div class="card">
      <div class="kicker">Step 3 of 4 · second factor</div>
      <h2 class="mt8" style="font-size:24px">Enrol an authenticator</h2>
      <p class="small muted mt8">Email alone is one factor. Scan the QR code with any authenticator app — it costs nothing to operate.</p>
      <div id="body" class="mt24"></div>
      <div class="divider">or</div>
      <div class="row between">
        <div><b style="font-size:13px">Passkey</b><div class="small faint">WebAuthn, phishing-resistant. Part of the production build.</div></div>
        <button class="btn" disabled>Unavailable in demo</button>
      </div>
      <div class="row between mt24">
        <button class="btn btn-sm" id="skip">Skip for now</button>
        <span class="small faint">You can enrol later from the assessment page.</span>
      </div>
    </div>
    <aside class="auth-aside">
      <h4>Authenticator apps</h4>
      <div class="side-item"><b>Aegis</b><span>Android, open source, exportable.</span></div>
      <div class="side-item"><b>1Password / Bitwarden</b><span>Built-in TOTP vault.</span></div>
      <div class="side-item"><b>Google Authenticator</b><span>Ubiquitous, cloud-synced.</span></div>
      <div class="side-item"><b>Camera</b><span>Scanning the code never sends anything to a third party — the QR encodes the secret locally.</span></div>
    </aside>
  </section>`
  document.getElementById('skip').onclick = () => go('#/profile')
  const body = document.getElementById('body')
  body.innerHTML = `<button class="btn btn-primary btn-block" id="start">Show setup QR code</button>`
  document.getElementById('start').onclick = async () => {
    try {
      const r = await api('/api/totp/setup', { method: 'POST' })
      body.innerHTML = `
        <div class="row wrap" style="gap:22px;align-items:flex-start">
          <div>
            ${r.qrSvg ? `<div class="qr" id="qr">${r.qrSvg}</div>` : '<div class="banner banner-warn"><div>QR rendering failed. Use the setup key below.</div></div>'}
            <div class="small faint mt8" style="text-align:center">Scan with your authenticator</div>
          </div>
          <div style="flex:1;min-width:220px">
            <div class="banner banner-info"><div><b>Can't scan?</b> Choose “enter a setup key” in the app and paste this.</div></div>
            <div class="mt12"><div class="small faint" style="margin-bottom:5px">Setup key (base32)</div>
              <div class="mono-box" id="secret">${esc(r.secret)}</div></div>
            <div class="small faint mt8">Issuer: SRE Hiring · Account: ${esc(ME.email)} · SHA1 · 6 digits · 30 s</div>
          </div>
        </div>
        <div class="field mt16"><label for="code">Enter the current 6-digit code from the app</label>
          <input class="input mono" id="code" maxlength="6" placeholder="000000" style="letter-spacing:.3em;text-align:center;font-size:17px" /></div>
        <button class="btn btn-primary btn-block mt12" id="confirm">Confirm enrolment</button>`
      document.getElementById('confirm').onclick = async () => {
        try {
          await api('/api/totp/confirm', { method: 'POST', body: JSON.stringify({ code: document.getElementById('code').value.trim() }) })
          ME.totpEnrolled = true
          toast('Authenticator enrolled', 'ok')
          go('#/profile')
        } catch (e) { toast(e.message, 'bad') }
      }
    } catch (e) { toast(e.message, 'bad') }
  }
}

// ------------------------------------------------------------------ candidate sitting
async function viewProfile() {
  let sitting = null
  try { sitting = (await api('/api/sittings/current')).sitting } catch {}
  const snapshotsEnabled = CONFIG.snapshotsEnabled !== false
  const captured = snapshotsEnabled ? store.get('identityShot') : null

  const sittingCard = sitting ? `
    <div class="card mt16">
      <div class="card-h"><h3>Your sitting</h3>
        <span class="pill ${sitting.status === 'completed' ? 'pill-ok' : 'pill-accent'}">${esc(sitting.status.replace(/_/g, ' '))}</span></div>
      <div class="small muted">${esc(sitting.bankName)} · ${esc(sectionSummary(sitting.sections))} · started ${ist(sitting.createdAt)}</div>
      <div class="stack mt16">
        ${sitting.sections.map((s) => `
          <div class="ci ${s.status === 'submitted' ? 'ok' : s.status === 'in_progress' ? '' : 'bad'}">
            <span class="ic">${s.status === 'submitted' ? '✓' : s.status === 'in_progress' ? '…' : '!'}</span>
            <div style="flex:1">
              <b>${esc(s.label)}</b> — ${esc(s.status.replace(/_/g, ' '))}
              ${s.status === 'submitted' ? ` · ${s.overall ?? '—'}% · ${esc(s.band || '')}` : ` · ${s.minutes} min`}
            </div>
            ${s.status === 'submitted' && s.assessmentId
              ? `<a class="btn btn-sm" href="#/result/${esc(s.assessmentId)}">View report</a>`
              : `<button class="btn btn-sm btn-primary" data-continue="${esc(s.key)}">${s.status === 'in_progress' ? 'Resume' : 'Start'}</button>`}
          </div>`).join('')}
      </div>
      <div class="row between mt16">
        <a class="btn btn-sm" href="#/reports">All my reports</a>
        ${sitting.next ? `<button class="btn btn-primary" id="resumeNext">Continue assessment</button>` : `<a class="btn" href="#/reports">Finished</a>`}
      </div>
    </div>` : `
    <div class="card mt16">
      <div class="card-h"><h3>Choose sections and time</h3><span class="small faint">one sitting</span></div>
      <div class="stack" id="picker">${sectionPickerHtml(store.get('sections'))}</div>
      <button class="btn btn-primary btn-block mt16" id="toPreflight" ${captured || !snapshotsEnabled ? '' : 'disabled'}>Continue to pre-flight</button>
      <div class="small faint mt8">${!snapshotsEnabled ? 'Webcam image capture is disabled for this deployment.' : captured ? 'Your selection is saved for the pre-flight screen.' : 'Capture an identity photo first.'}</div>
    </div>`

  app.innerHTML = `
  <div class="row between wrap">
    <div>
      <div class="kicker">Candidate</div>
      <h1 style="font-size:26px" class="mt8">Your assessment</h1>
      <p class="small muted mt8">${snapshotsEnabled ? 'Identity check, section choice and your sitting in one place.' : 'Camera checks, section choice and your sitting in one place.'}</p>
    </div>
    <div class="row">
      <a class="btn" href="#/reports">My reports</a>
      ${ME.totpEnrolled ? '' : '<a class="btn btn-sm" href="#/enrol">Enrol authenticator</a>'}
    </div>
  </div>
  <section class="split mt24">
    <div>
      <div class="card">
        <div class="kicker">${snapshotsEnabled ? 'Identity check' : 'Camera checks'}</div>
        <h2 class="mt8" style="font-size:22px">${snapshotsEnabled ? 'Camera and identity photo' : 'No webcam images stored'}</h2>
        <p class="small muted mt8">${snapshotsEnabled
    ? 'One clear photo is stored with your sitting. During each section the camera stays on and a snapshot is taken every 45 seconds; face-presence events are recorded.'
    : 'Webcam image capture is disabled. During each section the camera is used for local face-presence checks only; proctoring events are recorded.'}</p>
        ${snapshotsEnabled ? `<div class="cam-wrap mt16">
          <video id="vid" playsinline muted></video>
          <div class="cam-overlay"><span class="cam-chip" id="faceChip">Camera off</span><span class="cam-chip" id="timeChip" style="align-self:flex-end"></span></div>
          <div class="cam-idle" id="camIdle">Camera is off.<br>Press “Enable camera” below.</div>
        </div>
        <div class="row mt16 wrap">
          <button class="btn" id="enable">Enable camera</button>
          <button class="btn btn-primary" id="capture" disabled>Capture identity photo</button>
          ${CONFIG.dev ? '<button class="btn btn-sm" id="demoShot">Use demo photo (no camera)</button>' : ''}
        </div>
        <div id="shot" class="mt16"></div>` : ''}
      </div>
      ${sittingCard}
    </div>
    <aside class="stack">
      <div class="card tight">
        <h4 style="font-size:13px;font-weight:700">Account</h4>
        <div class="side-item"><b>Name</b><span>${esc(ME.name)}</span></div>
        <div class="side-item"><b>Email</b><span>${esc(ME.email)}</span></div>
        <div class="side-item"><b>Role</b><span>${esc(ME.role || '—')}</span></div>
        <div class="side-item"><b>Second factor</b><span>${ME.totpEnrolled ? 'Authenticator enrolled' : 'Not enrolled'}</span></div>
      </div>
      <div class="card tight">
        <h4 style="font-size:13px;font-weight:700">Good practice</h4>
        <p class="small muted mt8">Face a window or lamp. Remove hats and sunglasses. Sit centred in the frame. Keep the tab focused — switching away is logged.</p>
      </div>
      <div class="card tight">
        <h4 style="font-size:13px;font-weight:700">Assessment flow</h4>
        <p class="small muted mt8">${snapshotsEnabled ? 'Identity photo → pre-flight → each section in order.' : 'Pre-flight → each section in order; no webcam images are stored.'} Personality is reported as context only; technical drives the band.</p>
      </div>
    </aside>
  </section>`

  const video = snapshotsEnabled ? document.getElementById('vid') : null
  const chip = snapshotsEnabled ? document.getElementById('faceChip') : null
  const idle = snapshotsEnabled ? document.getElementById('camIdle') : null

  const showShot = (img) => {
    document.getElementById('shot').innerHTML = `
      <div class="banner banner-ok"><div><b>Identity photo captured.</b> Attached to the first section you start.</div></div>
      <img class="thumb mt12" src="${img}" alt="Identity snapshot" />`
    document.getElementById('capture').textContent = 'Retake photo'
    const pf = document.getElementById('toPreflight')
    if (pf) pf.disabled = false
  }
  if (captured) showShot(captured)

  if (snapshotsEnabled) document.getElementById('enable').onclick = async () => {
    try {
      await startCamera(video)
      idle.style.display = 'none'
      chip.textContent = 'Camera on'
      chip.className = 'cam-chip ok'
      document.getElementById('capture').disabled = false
      watchFace(video, (status) => {
        const map = { ok: ['Face detected', 'ok'], no_face: ['No face', 'bad'], multiple: ['Multiple faces', 'bad'], away: ['Off-centre', 'bad'], unavailable: ['Face check unavailable', ''] }
        const [label, cls] = map[status] || ['Camera on', '']
        chip.textContent = label
        chip.className = 'cam-chip ' + cls
      })
    } catch (e) {
      idle.textContent = e.message
      toast(e.message, 'bad')
    }
  }
  if (snapshotsEnabled) document.getElementById('capture').onclick = () => {
    const img = grab(video)
    store.set('identityShot', img)
    showShot(img)
    toast('Identity photo saved', 'ok')
  }

  const demoBtn = document.getElementById('demoShot')
  if (demoBtn) demoBtn.onclick = () => {
    const c = document.createElement('canvas')
    c.width = 640; c.height = 480
    const ctx = c.getContext('2d')
    const g = ctx.createLinearGradient(0, 0, 640, 480)
    g.addColorStop(0, '#1a1a3e'); g.addColorStop(1, '#444CE7')
    ctx.fillStyle = g; ctx.fillRect(0, 0, 640, 480)
    ctx.fillStyle = 'rgba(255,255,255,.14)'
    ctx.beginPath(); ctx.arc(320, 200, 82, 0, Math.PI * 2); ctx.fill()
    ctx.fillRect(206, 300, 228, 140)
    ctx.fillStyle = '#fff'; ctx.textAlign = 'center'
    ctx.font = '700 22px system-ui'; ctx.fillText('DEMO IDENTITY PHOTO', 320, 430)
    ctx.font = '500 14px system-ui'; ctx.fillStyle = 'rgba(255,255,255,.75)'
    ctx.fillText('camera unavailable in this environment', 320, 455)
    const img = c.toDataURL('image/jpeg', 0.85)
    store.set('identityShot', img)
    showShot(img)
    toast('Demo identity photo saved', 'ok')
  }

  if (sitting) {
    const continueTo = async (key) => {
      try {
        const st = await api(`/api/sittings/${sitting.id}/sections/${key}/start`, { method: 'POST' })
        go(st.stage === 'personality' ? '#/personality' : '#/test')
      } catch (e) { toast(e.message, 'bad') }
    }
    document.querySelectorAll('[data-continue]').forEach((b) => {
      b.onclick = () => continueTo(b.dataset.continue)
    })
    const next = document.getElementById('resumeNext')
    if (next) next.onclick = () => continueTo(sitting.next)
  } else {
    wireSectionPicker(document.getElementById('picker'))
    document.getElementById('toPreflight').onclick = () => {
      const sections = readSectionPicker(document.getElementById('picker'))
      if (!sections.length) return toast('Choose at least one section', 'bad')
      store.set('sections', sections)
      go('#/preflight')
    }
  }
}

function viewPreflight() {
  const shot = store.get('identityShot')
  const sections = store.get('sections') || defaultSectionList()
  const total = sections.reduce((a, s) => a + Number(s.minutes || 0), 0)
  app.innerHTML = `
  <section class="split">
    <div class="card">
      <div class="kicker">Before you start</div>
      <h2 class="mt8" style="font-size:24px">Pre-flight</h2>
      <p class="small muted mt8">You will sit ${sections.length} section${sections.length === 1 ? '' : 's'} in order — ${esc(sectionSummary(sections))}, ${total} minutes total. Each clock starts when its section starts and cannot be paused.</p>
      <div class="checklist mt16">
        <div class="ci ${!CONFIG.snapshotsEnabled || shot ? 'ok' : 'bad'}"><span class="ic">${!CONFIG.snapshotsEnabled || shot ? '✓' : '!'}</span><div><b>${CONFIG.snapshotsEnabled === false ? 'Webcam image storage' : 'Identity photo'}</b> — ${CONFIG.snapshotsEnabled === false ? 'disabled' : shot ? 'captured' : 'not captured'}</div></div>
        <div class="ci ${ME.totpEnrolled ? 'ok' : 'bad'}"><span class="ic">${ME.totpEnrolled ? '✓' : '!'}</span><div><b>Second factor</b> — ${ME.totpEnrolled ? 'authenticator enrolled' : 'not enrolled (demo allows it; production blocks)'}</div></div>
        <div class="ci ok"><span class="ic">✓</span><div><b>Signed in</b> — ${esc(ME.email)}</div></div>
        <div class="ci bad"><span class="ic">!</span><div><b>Fullscreen</b> — not entered. Exiting during a section is logged.</div></div>
      </div>
      <div class="row mt16 wrap">
        <button class="btn" id="fs">Enter fullscreen</button>
        ${CONFIG.snapshotsEnabled === false ? '' : `<button class="btn btn-sm" id="fixcam">${shot ? 'Retake identity photo' : 'Go to camera'}</button>`}
        <a class="btn btn-sm" href="#/profile">Change sections</a>
      </div>
      <div class="sep mt24"></div>
      <label class="check mt16">
        <input type="checkbox" id="agree" />
        <span>I will complete this alone. I understand tab switches, fullscreen exits, paste attempts and face-presence events are logged and shown to the hiring team.</span>
      </label>
      <div class="row between mt24">
        <button class="btn btn-sm" id="back">Back</button>
        <button class="btn btn-primary btn-lg" id="start" disabled>Start assessment</button>
      </div>
    </div>
    <aside class="stack">
      <div class="card tight">
        <h4 style="font-size:13px;font-weight:700">Your sections</h4>
        ${sections.map((s) => `<div class="side-item"><b>${esc(CONFIG.sections[s.key]?.label || s.key)}</b><span>${s.minutes} minutes, server-side clock</span></div>`).join('')}
      </div>
      <div class="card tight">
        <h4 style="font-size:13px;font-weight:700">Rules</h4>
        <div class="side-item"><b>1</b><span>Answers save as you click. Refreshing does not reset a clock.</span></div>
        <div class="side-item"><b>2</b><span>At 00:00 the section submits itself with whatever is answered.</span></div>
        <div class="side-item"><b>3</b><span>One attempt per section per sitting.</span></div>
      </div>
    </aside>
  </section>`
  if (CONFIG.snapshotsEnabled !== false) document.getElementById('fixcam').onclick = () => go('#/profile')
  document.getElementById('back').onclick = () => go('#/profile')
  document.getElementById('fs').onclick = () => {
    document.documentElement.requestFullscreen?.().catch(() => toast('Fullscreen was refused', 'bad'))
  }
  const agree = document.getElementById('agree')
  const start = document.getElementById('start')
  agree.onchange = () => { start.disabled = !agree.checked }
  start.onclick = async () => {
    start.disabled = true; start.textContent = 'Preparing…'
    try {
      const sitting = await api('/api/sittings', { method: 'POST', body: JSON.stringify({ sections, replace: true }) })
      // Past the identity photo into snapshots: attach it to the first section paper.
      if (!sitting.next) return go('#/reports')
      const st = await api(`/api/sittings/${sitting.id}/sections/${sitting.next}/start`, { method: 'POST' })
      const img = store.get('identityShot')
      if (img && CONFIG.snapshotsEnabled !== false) await api(`/api/assessments/${st.id}/snapshot`, { method: 'POST', body: JSON.stringify({ image: img }) }).catch(() => {})
      go(st.stage === 'personality' ? '#/personality' : '#/test')
    } catch (e) {
      toast(e.message, 'bad')
      start.disabled = false; start.textContent = 'Start assessment'
    }
  }
}

async function currentSittingOrBail() {
  try {
    const r = await api('/api/sittings/current')
    if (!r.sitting) { go('#/profile'); return null }
    return r.sitting
  } catch { go('#/profile'); return null }
}

async function startSection(sitting, key) {
  return api(`/api/sittings/${sitting.id}/sections/${key}/start`, { method: 'POST' })
}

function nextHop(res, fallback = '#/reports') {
  const n = res?.next
  if (!n) return fallback
  if (n.section === 'personality') return '#/personality'
  if (n.section === 'technical') return '#/test'
  if (n.assessmentId) return '#/result/' + n.assessmentId
  return fallback
}

async function viewPersonality() {
  const sitting = await currentSittingOrBail(); if (!sitting) return
  const sec = sitting.sections.find((s) => s.key === 'personality')
  if (!sec) return go('#/test')
  if (sec.status === 'submitted') return go('#/test')

  let st
  try { st = await startSection(sitting, 'personality') } catch (e) { toast(e.message, 'bad'); return go('#/profile') }
  if (st.status === 'submitted') return go('#/test')

  const answers = st.answers || {}
  const endsAt = new Date(st.endsAt).getTime()
  let submitted = false
  let iv = null

  app.innerHTML = `
  <div class="row between wrap">
    <div>
      <div class="kicker">Personality section</div>
      <h2 class="mt8" style="font-size:24px">How you work</h2>
      <p class="small muted mt8">There are no right answers here. Answer as you actually behave, not as you would like to. This is never used as a pass/fail gate.</p>
    </div>
    <div class="row">
      <span class="pill pill-accent" id="count"></span>
      <div class="timer" id="timer">${fmtClock(Math.max(0, Math.round((endsAt - Date.now()) / 1000)))}</div>
    </div>
  </div>
  <div class="card mt16">
    <div class="lik-head"><span>Statement</span><div class="ends"><span>Disagree</span><span>Agree</span></div></div>
    <div class="likert" id="items"></div>
  </div>
  <div class="row between mt16">
    <div class="small faint">Saved as you answer. The section submits itself at 00:00.</div>
    <button class="btn btn-primary btn-lg" id="finish" disabled>Submit personality</button>
  </div>`

  const itemsEl = document.getElementById('items')
  itemsEl.innerHTML = st.items.map((it) => `
    <div class="lik-row">
      <div class="lik-q">${esc(it.text)}</div>
      <div class="lik-scale" data-item="${it.id}">
        ${[1, 2, 3, 4, 5].map((v) => `<button class="lk ${answers[it.id] === v ? 'sel' : ''}" data-v="${v}" aria-label="${v} of 5">${v}</button>`).join('')}
      </div>
    </div>`).join('')

  const countEl = document.getElementById('count')
  const timerEl = document.getElementById('timer')
  const finish = document.getElementById('finish')
  const refresh = () => {
    const n = Object.keys(answers).length
    countEl.textContent = n + ' of ' + st.items.length + ' answered'
    finish.disabled = n < st.items.length
  }
  refresh()

  itemsEl.querySelectorAll('.lik-scale').forEach((scale) => {
    scale.onclick = (e) => {
      const btn = e.target.closest('.lk')
      if (!btn) return
      const itemId = scale.dataset.item
      const v = Number(btn.dataset.v)
      answers[itemId] = v
      scale.querySelectorAll('.lk').forEach((b) => b.classList.toggle('sel', Number(b.dataset.v) === v))
      api(`/api/assessments/${st.id}/personality`, { method: 'POST', body: JSON.stringify({ itemId, value: v }) }).catch(() => {})
      refresh()
    }
  })

  const submit = async (auto) => {
    if (submitted) return
    if (!auto) {
      const ok = await dialog({
        title: 'Submit the personality section?',
        body: 'You cannot reopen it. The technical section starts next if it is part of your sitting.',
        confirm: 'Submit section',
      })
      if (!ok) return
    }
    submitted = true
    if (iv) clearInterval(iv)
    finish.disabled = true; finish.textContent = 'Submitting…'
    try {
      const r = await api(`/api/assessments/${st.id}/submit`, { method: 'POST' })
      go(nextHop(r, '#/reports'))
    } catch (e) {
      submitted = false
      toast(e.message, 'bad')
      finish.disabled = false; finish.textContent = 'Submit personality'
    }
  }
  finish.onclick = () => submit(false)

  const tick = () => {
    const left = Math.max(0, Math.round((endsAt - Date.now()) / 1000))
    timerEl.textContent = fmtClock(left)
    timerEl.classList.toggle('low', left <= 60)
    if (left <= 0) { clearInterval(iv); submit(true) }
  }
  tick()
  iv = setInterval(tick, 1000)
  onCleanup(() => clearInterval(iv))
}

// ------------------------------------------------------------------ technical test
async function viewTest() {
  const sitting = await currentSittingOrBail(); if (!sitting) return
  const sec = sitting.sections.find((s) => s.key === 'technical')
  if (!sec) return go('#/personality')
  if (sec.status === 'submitted') return go('#/result/' + sec.assessmentId)

  let st
  try { st = await startSection(sitting, 'technical') } catch (e) { toast(e.message, 'bad'); return go('#/profile') }
  if (st.status === 'submitted' || st.status === 'invalidated') return go('#/result/' + st.id)
  if (!st.questions) return go('#/profile')

  const token = ++runToken
  const questions = st.questions
  const answers = { ...(st.answers || {}) }
  const endsAt = new Date(st.endsAt).getTime()
  let idx = Math.max(0, questions.findIndex((q) => answers[q.id] == null))
  if (idx === -1) idx = 0
  let submitted = false

  app.innerHTML = `
  <div class="exam-head">
    <div class="row">
      <span class="pill pill-accent">Technical</span>
      <span class="small muted" id="counter"></span>
      <span class="small faint" id="answeredText"></span>
    </div>
    <div class="row">
      <div class="timer" id="timer">${fmtClock(Math.max(0, Math.round((endsAt - Date.now()) / 1000)))}</div>
      <button class="btn btn-primary btn-sm" id="submitTop">Submit</button>
    </div>
  </div>
  <div class="progress" style="margin-top:-8px"><i id="bar" style="width:0%"></i></div>
  <div class="exam mt16">
    <div class="card">
      <div class="qbar"><span id="qnum" class="small faint"></span><span class="small faint">Answers save automatically</span></div>
      <div class="stem" id="stem"></div>
      <div class="opts" id="opts"></div>
      <div class="row between mt24">
        <button class="btn" id="prev">Previous</button>
        <div class="row">
          <button class="btn btn-sm" id="flag">Clear answer</button>
          <button class="btn btn-primary" id="next">Next</button>
        </div>
      </div>
    </div>
    <aside class="stack">
      <div class="palette">
        <h4>Questions</h4>
        <div class="dots" id="dots"></div>
        <div class="legend"><span><i style="background:#C7CBFF"></i>answered</span><span><i style="background:#444CE7"></i>current</span></div>
      </div>
      <div class="card tight" style="padding:10px">
        <div class="row between" style="margin-bottom:8px"><b style="font-size:11.5px">Proctoring</b><span class="pill" id="camPill">starting</span></div>
        <div style="border-radius:8px;overflow:hidden;background:#0b0b18;aspect-ratio:4/3">
          <video id="vid" playsinline muted style="width:100%;height:100%;object-fit:cover;display:block;transform:scaleX(-1)"></video>
        </div>
        ${CONFIG.snapshotsEnabled === false ? '<div class="small faint mt8">Webcam images are not stored.</div>' : '<div class="small faint mt8" id="snapCount">Snapshots: 0</div>'}
      </div>
    </aside>
  </div>`

  const els = {
    counter: document.getElementById('counter'), answered: document.getElementById('answeredText'),
    timer: document.getElementById('timer'), bar: document.getElementById('bar'),
    qnum: document.getElementById('qnum'), stem: document.getElementById('stem'),
    opts: document.getElementById('opts'), dots: document.getElementById('dots'),
    prev: document.getElementById('prev'), next: document.getElementById('next'), flag: document.getElementById('flag'),
    camPill: document.getElementById('camPill'), snap: document.getElementById('snapCount'),
  }

  els.dots.innerHTML = questions.map((_, i) => `<button class="dot" data-i="${i}">${i + 1}</button>`).join('')
  els.dots.onclick = (e) => { const b = e.target.closest('.dot'); if (b) { idx = Number(b.dataset.i); paint() } }

  function paint() {
    if (token !== runToken) return
    const q = questions[idx]
    els.counter.textContent = `Question ${idx + 1} of ${questions.length}`
    els.answered.textContent = `· ${Object.keys(answers).length} answered`
    els.qnum.textContent = 'Q' + (idx + 1)
    els.stem.textContent = q.q
    els.opts.innerHTML = q.o.map((text, i) => `
      <button class="opt ${answers[q.id] === i ? 'sel' : ''}" data-i="${i}">
        <span class="k">${'ABCD'[i]}</span><span>${esc(text)}</span>
      </button>`).join('')
    els.opts.querySelectorAll('.opt').forEach((b) => { b.onclick = () => choose(Number(b.dataset.i)) })
    els.prev.disabled = idx === 0
    els.next.textContent = idx === questions.length - 1 ? 'Review & submit' : 'Next'
    els.dots.querySelectorAll('.dot').forEach((d, i) => {
      d.classList.toggle('done', answers[questions[i].id] != null)
      d.classList.toggle('cur', i === idx)
    })
    const n = Object.keys(answers).length
    els.bar.style.width = `${(n / questions.length) * 100}%`
  }

  function choose(i) {
    const q = questions[idx]
    answers[q.id] = i
    api(`/api/assessments/${st.id}/answer`, { method: 'POST', body: JSON.stringify({ questionId: q.id, choice: i }) }).catch(() => {})
    paint()
  }

  els.prev.onclick = () => { if (idx > 0) { idx--; paint() } }
  els.next.onclick = () => {
    if (idx < questions.length - 1) { idx++; paint() }
    else submit(false)
  }
  els.flag.onclick = () => {
    const q = questions[idx]
    delete answers[q.id]
    api(`/api/assessments/${st.id}/answer`, { method: 'POST', body: JSON.stringify({ questionId: q.id, choice: null }) }).catch(() => {})
    paint()
  }
  document.getElementById('submitTop').onclick = () => submit(false)

  const keyHandler = (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return
    const k = e.key.toLowerCase()
    const map = { '1': 0, '2': 1, '3': 2, '4': 3, a: 0, b: 1, c: 2, d: 3 }
    if (k in map) { e.preventDefault(); choose(map[k]) }
    else if (e.key === 'ArrowRight') { e.preventDefault(); if (idx < questions.length - 1) { idx++; paint() } }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); if (idx > 0) { idx--; paint() } }
  }
  document.addEventListener('keydown', keyHandler)
  onCleanup(() => document.removeEventListener('keydown', keyHandler))

  // clipboard / tab / fullscreen signals
  const block = (e) => { e.preventDefault(); event(st.id, 'paste', e.type); toast('Pasting is disabled', 'bad') }
  ;['paste', 'copy', 'cut', 'contextmenu'].forEach((t) => { app.addEventListener(t, block) })
  onCleanup(() => { ;['paste', 'copy', 'cut', 'contextmenu'].forEach((t) => app.removeEventListener(t, block)) })

  const vis = () => { if (document.hidden) event(st.id, 'tab_hidden', 'visibilitychange') }
  document.addEventListener('visibilitychange', vis)
  onCleanup(() => document.removeEventListener('visibilitychange', vis))

  const fs = () => { if (!document.fullscreenElement) event(st.id, 'fullscreen_exit', 'fullscreenchange') }
  document.addEventListener('fullscreenchange', fs)
  onCleanup(() => document.removeEventListener('fullscreenchange', fs))

  const warn = (e) => { e.preventDefault(); e.returnValue = '' }
  window.addEventListener('beforeunload', warn)
  onCleanup(() => window.removeEventListener('beforeunload', warn))

  // timer
  const tick = () => {
    const left = Math.max(0, Math.round((endsAt - Date.now()) / 1000))
    els.timer.textContent = fmtClock(left)
    els.timer.classList.toggle('low', left <= 120)
    if (left <= 0) {
      clearInterval(iv)
      submit(true)
    }
  }
  const iv = setInterval(tick, 1000)
  onCleanup(() => clearInterval(iv))
  tick()

  async function submit(auto) {
    if (submitted) return
    if (!auto) {
      const unanswered = questions.length - Object.keys(answers).length
      const ok = await dialog({
        title: 'Submit the technical paper?',
        body: unanswered > 0
          ? `<b>${unanswered}</b> question${unanswered === 1 ? '' : 's'} left unanswered. You cannot reopen the paper.`
          : 'All questions answered. You cannot reopen the paper.',
        confirm: 'Submit paper',
      })
      if (!ok) return
    }
    submitted = true
    clearInterval(iv)
    els.timer.textContent = '00:00'
    try {
      const r = await api(`/api/assessments/${st.id}/submit`, { method: 'POST' })
      go(nextHop(r, '#/reports'))
    } catch (e) {
      submitted = false
      toast(e.message, 'bad')
    }
  }

  paint()

  // camera + proctoring
  const video = document.getElementById('vid')
  try {
    await startCamera(video)
    els.camPill.textContent = 'camera on'
    els.camPill.className = 'pill pill-ok'
    watchFace(video, (status) => {
      const map = { ok: ['face ok', 'pill-ok'], no_face: ['no face', 'pill-bad'], multiple: ['2+ faces', 'pill-bad'], away: ['off-centre', 'pill-warn'], unavailable: ['no face check', ''] }
      const [label, cls] = map[status] || ['camera on', '']
      els.camPill.textContent = label
      els.camPill.className = 'pill ' + cls
      if (status === 'no_face') event(st.id, 'no_face', '0 faces')
      if (status === 'multiple') event(st.id, 'multiple_faces', 'faces detected')
      if (status === 'away') event(st.id, 'away', 'face off-centre')
    })
    if (CONFIG.snapshotsEnabled !== false) {
      let snaps = 0
      const snap = async () => {
        if (token !== runToken || submitted) return
        try {
          await api(`/api/assessments/${st.id}/snapshot`, { method: 'POST', body: JSON.stringify({ image: grab(video, 480, 360) }) })
          snaps++
          els.snap.textContent = 'Snapshots: ' + snaps
        } catch {}
      }
      const snapIv = setInterval(snap, 45000)
      onCleanup(() => clearInterval(snapIv))
      setTimeout(snap, 2500)
    }
  } catch (e) {
    els.camPill.textContent = 'camera denied'
    els.camPill.className = 'pill pill-bad'
    event(st.id, 'camera_denied', e.message)
    toast('Camera unavailable — the submission will be flagged for review.', 'bad')
  }

  paint()
}

// ------------------------------------------------------------------ result
async function viewResult(id) {
  let r
  try { r = await api(`/api/assessments/${id}/result`) }
  catch (e) {
    if (e.status === 404) return go('#/reports')
    toast(e.message, 'bad'); return go('#/')
  }
  if (r.kind === 'personality') return viewPersonalityResult(r)
  const a = r.assessment
  const bandColor = { Senior: 'var(--ok)', Mid: 'var(--blue)', Junior: 'var(--warn)' }[a.band] || 'var(--muted)'
  const pct = a.overall
  app.innerHTML = `
  <section class="report-hero">
    <div>
      <div class="kicker">Technical section complete</div>
      <h1 class="band mt8" style="color:${bandColor}">${esc(a.band)} band</h1>
      <p class="lede mt8">${esc(r.candidate.name)}, your paper has been scored and the report is on its way to the hiring team and its subscribers.</p>
      <div class="row wrap mt16">
        <span class="pill pill-accent">${a.percentile == null ? 'Percentile: n/a (small cohort)' : 'Percentile: ' + a.percentile + 'th'}</span>
        <span class="pill">Answered ${a.answered} / ${a.total}</span>
        <span class="pill">Time ${fmtClock(a.duration_s)}</span>
        <span class="pill">Integrity ${r.integrity.score}/100</span>
      </div>
      <div class="row mt24">
        <a class="btn btn-primary" href="#/reports">My reports</a>
        <a class="btn" href="#/profile">Back to assessment</a>
        ${r.isAdmin ? `<a class="btn" href="#/admin/${a.id}">Open admin report</a>` : ''}
      </div>
    </div>
    <div class="ring" style="background:conic-gradient(${bandColor} ${pct * 3.6}deg, #EEF0F3 0)">
      <div class="rv">${pct}%</div><div class="rl">weighted</div>
    </div>
  </section>

  <section class="grid2 mt32">
    <div class="card">
      <div class="card-h"><h3>Technical by domain</h3><span class="small faint">${esc(a.submitted_at ? ist(a.submitted_at) : '')}</span></div>
      ${Object.values(a.domains).map((d) => `
        <div class="row" style="gap:12px;padding:7px 0">
          <div style="flex:0 0 150px;font-size:12.5px;color:var(--ink-2)">${esc(d.label)}</div>
          <div class="bar" style="flex:1"><i class="${d.pct >= 60 ? 'ok' : d.pct >= 40 ? 'warn' : 'bad'}" style="width:${Math.min(100, d.pct)}%"></i></div>
          <div class="mono score-cell" style="width:48px;text-align:right">${d.pct}%</div>
          <div class="small faint" style="width:44px;text-align:right">${d.correct}/${d.total}</div>
        </div>`).join('')}
      ${r.bank ? `<div class="small faint mt12">Bank: ${esc(r.bank.name)} · ${esc(r.bank.role)}</div>` : ''}
    </div>
    <div class="card">
      <div class="card-h"><h3>Personality profile</h3><span class="pill">context only</span></div>
      ${r.personality.completed === 0
        ? '<div class="empty">No personality section in this sitting.</div>'
        : r.personality.traits.map((t) => `
        <div class="row" style="gap:12px;padding:7px 0">
          <div style="flex:0 0 150px;font-size:12.5px;color:var(--ink-2)">${esc(t.label)}</div>
          <div class="bar" style="flex:1"><i style="width:${t.pct ?? 0}%"></i></div>
          <div class="mono score-cell" style="width:44px;text-align:right">${t.pct ?? '—'}</div>
        </div>`).join('')}
      ${r.personality.notes.length ? `<div class="banner banner-warn mt12"><div>${r.personality.notes.map(esc).join('<br>')}</div></div>` : ''}
    </div>
  </section>

  <section class="card mt16">
    <div class="card-h"><h3>What happens next</h3></div>
    <div class="grid3">
      <div><div class="pill pill-accent">Senior</div><p class="small muted mt8">75%+ with no domain below 50%. Fast-tracked to the stage 2 scenario interview.</p></div>
      <div><div class="pill">Mid</div><p class="small muted mt8">50–74%. Reviewed by the hiring panel with domain-level detail.</p></div>
      <div><div class="pill pill-warn">Junior</div><p class="small muted mt8">Below 50%. Kept in the pool for junior openings.</p></div>
    </div>
    <div class="banner banner-info mt16"><div><b>Demo build.</b> Reports are written to <code>data/outbox/</code> and the email log instead of being sent through Brevo.</div></div>
  </section>`
}

function viewPersonalityResult(r) {
  const a = r.assessment
  app.innerHTML = `
  <div class="row between wrap">
    <div>
      <div class="kicker">Personality section complete</div>
      <h1 style="font-size:28px" class="mt8">Profile recorded</h1>
      <p class="small muted mt8">Submitted ${ist(a.submitted_at)} · ${fmtClock(a.duration_s)} · ${a.answered}/${a.total} items answered. Personality is reported as context and never used as a pass/fail gate.</p>
    </div>
    <a class="btn btn-primary" href="#/reports">My reports</a>
  </div>
  <section class="grid2 mt24">
    <div class="card">
      <div class="card-h"><h3>Traits</h3><span class="pill">context only</span></div>
      ${r.personality.traits.map((t) => `
        <div class="row" style="gap:12px;padding:7px 0">
          <div style="flex:0 0 150px;font-size:12.5px;color:var(--ink-2)">${esc(t.label)}</div>
          <div class="bar" style="flex:1"><i style="width:${t.pct ?? 0}%"></i></div>
          <div class="mono score-cell" style="width:44px;text-align:right">${t.pct ?? '—'}</div>
        </div>`).join('')}
    </div>
    <div class="card">
      <div class="card-h"><h3>Signal quality</h3></div>
      <div class="side-item"><b>Items completed</b><span>${r.personality.completed}/${a.total}</span></div>
      <div class="side-item"><b>Longest identical run</b><span>${r.personality.maxRun}</span></div>
      <div class="side-item"><b>Extreme-positive bias</b><span>${r.personality.extremeBias}%</span></div>
      <div class="side-item"><b>Integrity</b><span>${r.integrity.score}/100</span></div>
      ${r.personality.notes.map((n) => `<div class="banner banner-warn mt12"><div>${esc(n)}</div></div>`).join('')}
    </div>
  </section>`
}

async function viewReports() {
  let d
  try { d = await api('/api/me/reports') } catch (e) { toast(e.message, 'bad'); return go('#/') }
  const sittings = d.sittings
  app.innerHTML = `
  <div class="row between wrap">
    <div>
      <div class="kicker">Candidate</div>
      <h1 style="font-size:26px" class="mt8">My reports</h1>
      <p class="small muted mt8">Every section you have sat, with its score, band and integrity summary. Absolute times are IST.</p>
    </div>
    <a class="btn btn-primary" href="#/profile">Go to assessment</a>
  </div>
  ${sittings.length === 0 ? `<div class="card mt24"><div class="empty">No sittings yet. <a href="#/profile">Start your assessment</a>.</div></div>` : ''}
  ${sittings.map((s) => `
    <div class="card mt16">
      <div class="card-h">
        <div>
          <h3>${esc(s.bankName)}</h3>
          <div class="small faint">Started ${ist(s.createdAt)}${s.completedAt ? ' · completed ' + ist(s.completedAt) : ''}</div>
        </div>
        <span class="pill ${s.status === 'completed' ? 'pill-ok' : 'pill-accent'}">${esc(s.status.replace(/_/g, ' '))}</span>
      </div>
      <div class="grid2">
        ${s.sections.map((sec) => `
          <div class="ci ${sec.status === 'submitted' ? 'ok' : ''}" style="align-items:flex-start">
            <span class="ic">${sec.status === 'submitted' ? '✓' : '…'}</span>
            <div style="flex:1">
              <b>${esc(sec.label)}</b>
              <div class="small muted">${esc(sec.status.replace(/_/g, ' '))} · ${sec.minutes} min${sec.overall != null ? ' · ' + sec.overall + '%' : ''}${sec.band ? ' · ' + esc(sec.band) : ''}</div>
            </div>
            ${sec.assessmentId && sec.status === 'submitted' ? `<a class="btn btn-sm" href="#/result/${esc(sec.assessmentId)}">Open</a>` : ''}
          </div>`).join('')}
      </div>
    </div>`).join('')}
  <footer class="footer"><span>SRE Hiring · Stage 1</span><span>Reports are also emailed to the hiring team</span></footer>`
}

// ------------------------------------------------------------------ admin shell
function adminTabs(active) {
  const tab = (key, label, href) =>
    `<a class="${active === key ? 'on' : ''}" href="${href}">${label}</a>`
  return `<div class="tabs">
    ${tab('candidates', 'Candidates', '#/admin')}
    ${tab('banks', 'Question banks', '#/admin/banks')}
    ${tab('settings', 'Settings', '#/admin/settings')}
  </div>`
}

// ------------------------------------------------------------------ admin: candidates
async function viewAdmin() {
  if (!ME) return go('#/signin')
  if (!ME.isAdmin) return viewDenied()
  let d
  try { d = await api('/api/admin/overview') } catch (e) { toast(e.message, 'bad'); return go('#/') }
  const c = d.counts
  app.innerHTML = `
  ${adminTabs('candidates')}
  <div class="row between wrap">
    <div>
      <div class="kicker">Admin</div>
      <h1 style="font-size:26px" class="mt8">Stage 1 results</h1>
      <p class="small muted mt8">Every completed technical paper, newest first. Click a row for the full report${CONFIG.snapshotsEnabled === false ? '' : ', snapshots'} and proctoring timeline.</p>
    </div>
    <div class="row">
      <a class="btn" href="/api/admin/export.csv">Export CSV</a>
    </div>
  </div>

  <div class="stat-grid mt24">
    <div class="stat"><div class="n">${c.total}</div><div class="l">Papers started</div></div>
    <div class="stat"><div class="n">${c.submitted}</div><div class="l">Submitted</div></div>
    <div class="stat"><div class="n" style="color:var(--ok)">${c.senior}</div><div class="l">Senior band</div></div>
    <div class="stat"><div class="n" style="color:var(--blue)">${c.mid}</div><div class="l">Mid band</div></div>
    <div class="stat"><div class="n" style="color:var(--warn)">${c.junior}</div><div class="l">Junior band</div></div>
    <div class="stat"><div class="n" style="color:var(--bad)">${c.flagged}</div><div class="l">Integrity flagged</div></div>
  </div>

  <div class="card mt24">
    <div class="card-h">
      <h3>Candidates</h3>
      <div class="row wrap">
        <input class="input" id="q" placeholder="Search name or email" style="height:34px;width:220px" />
        <select class="select" id="band" style="height:34px;width:130px">
          <option value="">All bands</option><option>Senior</option><option>Mid</option><option>Junior</option>
        </select>
        <label class="check" style="font-size:12px"><input type="checkbox" id="flagOnly" /> flagged only</label>
      </div>
    </div>
    <div style="overflow:auto">
      <table class="table" id="tbl">
        <thead><tr><th>Candidate</th><th>Role</th><th>Bank</th><th>Score</th><th>Band</th><th>Integrity</th><th>Time</th><th>Submitted (IST)</th></tr></thead>
        <tbody></tbody>
      </table>
    </div>
    <div id="empty"></div>
  </div>

  <div class="card mt16">
    <div class="card-h"><h3>In progress / no technical paper</h3>
      <span class="small faint">${d.pending.length} candidate${d.pending.length === 1 ? '' : 's'}</span></div>
    ${d.pending.length ? `<div style="overflow:auto"><table class="table" id="pend">
      <thead><tr><th>Candidate</th><th>Role</th><th>Sittings</th><th>Last activity</th><th>Status</th></tr></thead>
      <tbody>${d.pending.map((p) => `
        <tr ${p.assessment_id ? `data-id="${esc(p.assessment_id)}"` : ''}>
          <td><div class="name">${esc(p.name)}</div><div class="sub">${esc(p.email)}</div></td>
          <td>${esc(p.role || '—')}<div class="sub">${p.years ?? 0} yrs</div></td>
          <td class="score-cell">${p.sittings}</td>
          <td class="small muted">${p.last_activity ? ist(p.last_activity) : ist(p.created_at)}</td>
          <td>${p.status ? `<span class="pill ${p.status === 'in_progress' ? 'pill-accent' : 'pill-warn'}">${esc(p.stage)} · ${esc(p.status.replace(/_/g, ' '))}</span>` : '<span class="pill">registered</span>'}</td>
        </tr>`).join('')}</tbody>
    </table></div>` : '<div class="empty">Everyone who registered has a submitted technical paper.</div>'}
  </div>

  <section class="grid2 mt24">
    <div class="card">
      <div class="card-h"><h3>Report subscribers</h3><span class="small faint">every submission is emailed</span></div>
      <div id="subs"></div>
      <form class="row mt12" id="subForm">
        <input class="input" id="subEmail" type="email" placeholder="hiring-lead@company.com" required />
        <button class="btn btn-primary btn-sm" style="flex:0 0 auto">Add</button>
      </form>
    </div>
    <div class="card">
      <div class="card-h"><h3>Outbound mail</h3><span class="small faint">Brevo adapter</span></div>
      <div id="mails"></div>
    </div>
  </section>`

  const tbody = document.querySelector('#tbl tbody')
  const rows = d.rows
  function paintRows() {
    const q = document.getElementById('q').value.toLowerCase()
    const band = document.getElementById('band').value
    const flagOnly = document.getElementById('flagOnly').checked
    const list = rows.filter((r) =>
      (!q || r.name.toLowerCase().includes(q) || r.email.toLowerCase().includes(q)) &&
      (!band || r.band === band) &&
      (!flagOnly || (r.integrity != null && r.integrity < 60)))
    tbody.innerHTML = list.map((r) => `
      <tr data-id="${esc(r.id)}">
        <td><div class="name">${esc(r.name)}</div><div class="sub">${esc(r.email)}</div></td>
        <td><div>${esc(r.role || '—')}</div><div class="sub">${r.years ?? 0} yrs</div></td>
        <td class="small muted">${esc(r.bank_name || '—')}</td>
        <td><div class="row" style="gap:8px"><div class="bar" style="width:60px"><i class="${(r.overall_pct ?? 0) >= 60 ? 'ok' : (r.overall_pct ?? 0) >= 40 ? 'warn' : 'bad'}" style="width:${Math.min(100, r.overall_pct ?? 0)}%"></i></div><span class="score-cell">${r.overall_pct ?? '—'}%</span></div></td>
        <td>${r.band ? `<span class="pill ${r.band === 'Senior' ? 'pill-ok' : r.band === 'Mid' ? 'pill-accent' : 'pill-warn'}">${esc(r.band)}</span>` : `<span class="pill">${esc(r.status)}</span>`}</td>
        <td>${r.integrity == null ? '—' : `<span class="pill ${r.integrity >= 80 ? 'pill-ok' : r.integrity >= 60 ? 'pill-warn' : 'pill-bad'}">${r.integrity}</span>`}</td>
        <td class="mono small">${r.duration_s ? fmtClock(r.duration_s) : '—'}</td>
        <td class="small muted">${r.submitted_at ? ist(r.submitted_at) : '—'}</td>
      </tr>`).join('')
    document.getElementById('empty').innerHTML = list.length ? '' : '<div class="empty">No candidates match this filter.</div>'
    tbody.querySelectorAll('tr').forEach((tr) => { tr.onclick = () => go('#/admin/' + tr.dataset.id) })
  }
  document.getElementById('q').oninput = paintRows
  document.getElementById('band').onchange = paintRows
  document.getElementById('flagOnly').onchange = paintRows
  paintRows()

  document.querySelectorAll('#pend tbody tr[data-id]').forEach((tr) => {
    tr.onclick = () => go('#/admin/' + tr.dataset.id)
  })

  const subsEl = document.getElementById('subs')
  subsEl.innerHTML = `
    <div class="side-item"><b>${esc(ME.email)}</b><span>admin · always included</span></div>` +
    d.subscribers.map((s) => `
      <div class="side-item" style="justify-content:space-between;align-items:center">
        <span>${esc(s.email)}</span>
        <button class="btn btn-sm" data-sub="${esc(s.email)}">${s.active ? 'Pause' : 'Resume'}</button>
      </div>`).join('')
  subsEl.querySelectorAll('[data-sub]').forEach((b) => {
    b.onclick = async () => {
      try { await api(`/api/admin/subscribers/${encodeURIComponent(b.dataset.sub)}/toggle`, { method: 'POST' }); viewAdmin() }
      catch (e) { toast(e.message, 'bad') }
    }
  })
  document.getElementById('subForm').onsubmit = async (e) => {
    e.preventDefault()
    try {
      await api('/api/admin/subscribers', { method: 'POST', body: JSON.stringify({ email: document.getElementById('subEmail').value }) })
      toast('Subscriber added', 'ok'); viewAdmin()
    } catch (err) { toast(err.message, 'bad') }
  }

  document.getElementById('mails').innerHTML = d.emails.length
    ? d.emails.map((m) => `
      <div class="side-item" style="justify-content:space-between">
        <span>${esc(m.to_addr)}<br><span class="faint" style="font-size:11px">${esc(m.template)}</span></span>
        <span class="pill ${m.status === 'sent' ? 'pill-ok' : ''}">${esc(m.status)}</span>
      </div>`).join('')
    : '<div class="empty">No mail yet.</div>'
}

async function viewAdminDetail(id) {
  if (!ME) return go('#/signin')
  if (!ME.isAdmin) return viewDenied()
  let d
  try { d = await api('/api/admin/assessment/' + id) } catch (e) { toast(e.message, 'bad'); return go('#/admin') }

  const backBar = (title, sub, pill) => `
    <div class="row between wrap">
      <div class="row">
        <button class="btn btn-sm" id="back">← All candidates</button>
        <div><h1 style="font-size:22px">${title}</h1><div class="small muted">${sub}</div></div>
      </div>
      ${pill || ''}
    </div>`

  if (!d.report) {
    app.innerHTML = backBar(esc(d.user.name), `${esc(d.user.email)} · ${esc(d.user.role || '—')} · ${d.user.years ?? 0} yrs`,
      '<span class="pill pill-warn">paper in progress</span>') + `
    <div class="card mt16">
      <div class="card-h"><h3>Not submitted yet</h3><span class="small faint">${d.answers.length} answers saved</span></div>
      <div class="banner banner-warn"><div>The clock is still running, or the candidate abandoned the tab. Scoring happens on submit — the result appears here automatically.</div></div>
      <div class="mt16 small muted">Proctoring events recorded so far: ${d.events.length}${d.snapshots.length ? ` · snapshots: ${d.snapshots.length}` : ''}</div>
      ${d.events.length ? `<div class="timeline mt12">${d.events.slice(-12).map((e) => `<div class="tl ${['multiple_faces','no_face','camera_denied'].includes(e.kind) ? 'bad' : 'warn'}"><b>${esc(e.kind.replace(/_/g,' '))}</b><br><span class="faint">${ist(e.at)}</span></div>`).join('')}</div>` : ''}
    </div>`
    document.getElementById('back').onclick = () => go('#/admin')
    return
  }

  const r = d.report
  const isPersonality = r.kind === 'personality'
  const a = r.assessment
  const bandColor = { Senior: 'var(--ok)', Mid: 'var(--blue)', Junior: 'var(--warn)' }[a.band] || 'var(--muted)'

  app.innerHTML = backBar(
    esc(r.candidate.name),
    `${esc(r.candidate.email)} · ${esc(r.candidate.role || '—')} · ${r.candidate.years ?? 0} yrs
      ${r.candidate.resumeUrl ? ` · <a href="${esc(r.candidate.resumeUrl)}" target="_blank" rel="noreferrer">resume</a>` : ''}
      ${isPersonality ? ' · personality only' : ''}`,
    `<div class="row">
      <a class="btn" href="/api/admin/report/${esc(a.id)}" target="_blank">Printable report</a>
      <button class="btn btn-danger" id="invalidate">Invalidate</button>
    </div>`) + `

  <section class="report-hero card mt16">
    <div>
      <div class="row wrap">
        ${isPersonality ? '<span class="pill pill-accent">personality profile</span>' : `
          <span class="pill" style="background:${bandColor}1a;color:${bandColor}">${esc(a.band)} band</span>
          <span class="pill">${a.overall}% weighted</span>
          <span class="pill">${a.percentile == null ? 'percentile n/a' : a.percentile + 'th percentile'}</span>`}
        <span class="pill ${r.integrity.score >= 80 ? 'pill-ok' : 'pill-bad'}">integrity ${r.integrity.score}</span>
        <span class="pill">${a.answered}/${a.total} answered</span>
        <span class="pill">${fmtClock(a.duration_s)}</span>
      </div>
      <div class="mt16 small muted">Started ${ist(a.started_at)} · submitted ${ist(a.submitted_at)}</div>
      ${r.integrity.flags.length ? `<div class="banner banner-bad mt12"><div><b>${r.integrity.flags.length} proctoring flag${r.integrity.flags.length === 1 ? '' : 's'}.</b> ${r.integrity.flags.map((f) => esc(f.label) + ' ×' + f.count).join(' · ')}</div></div>` : `<div class="banner banner-ok mt12"><div>No proctoring flags recorded.</div></div>`}
    </div>
    ${isPersonality
      ? `<div class="ring" style="background:conic-gradient(var(--accent) ${(r.personality.completed / Math.max(1, a.total)) * 360}deg, #EEF0F3 0)"><div class="rv">${r.personality.completed}/${a.total}</div><div class="rl">items</div></div>`
      : `<div class="ring" style="background:conic-gradient(${bandColor} ${a.overall * 3.6}deg, #EEF0F3 0)"><div class="rv">${a.overall}%</div><div class="rl">weighted</div></div>`}
  </section>

  <section class="grid2 mt16">
    ${isPersonality ? `
      <div class="card">
        <div class="card-h"><h3>Personality profile</h3>${r.personality.notes.length ? '<span class="pill pill-warn">low signal</span>' : ''}</div>
        ${r.personality.traits.map((t) => `
          <div class="row" style="gap:12px;padding:7px 0">
            <div style="flex:0 0 150px;font-size:12.5px">${esc(t.label)}</div>
            <div class="bar" style="flex:1"><i style="width:${t.pct ?? 0}%"></i></div>
            <div class="mono score-cell" style="width:44px;text-align:right">${t.pct ?? '—'}</div>
          </div>`).join('')}
      </div>` : `
      <div class="card">
        <div class="card-h"><h3>Domain breakdown</h3></div>
        ${Object.values(a.domains).map((dom) => `
          <div class="row" style="gap:12px;padding:7px 0">
            <div style="flex:0 0 150px;font-size:12.5px">${esc(dom.label)}</div>
            <div class="bar" style="flex:1"><i class="${dom.pct >= 60 ? 'ok' : dom.pct >= 40 ? 'warn' : 'bad'}" style="width:${Math.min(100, dom.pct)}%"></i></div>
            <div class="mono score-cell" style="width:48px;text-align:right">${dom.pct}%</div>
            <div class="small faint" style="width:44px;text-align:right">${dom.correct}/${dom.total}</div>
          </div>`).join('')}
      </div>`}
    <div class="card">
      <div class="card-h"><h3>Signal quality</h3></div>
      <div class="side-item"><b>Longest identical run</b><span>${r.personality.maxRun}</span></div>
      <div class="side-item"><b>Extreme-positive bias</b><span>${r.personality.extremeBias}%</span></div>
      <div class="side-item"><b>Personality items</b><span>${r.personality.completed} answered</span></div>
      ${r.personality.notes.map((n) => `<div class="banner banner-warn mt8"><div>${esc(n)}</div></div>`).join('')}
      ${!r.personality.notes.length ? '<div class="small faint mt8">No straight-lining or ceiling effects detected.</div>' : ''}
    </div>
  </section>

  ${CONFIG.snapshotsEnabled === false ? '' : `<section class="card mt16">
    <div class="card-h"><h3>Snapshots</h3><span class="small faint">${d.snapshots.length} captured · 45 s interval</span></div>
    ${d.snapshots.length ? `<div class="snap-grid">${d.snapshots.map((s) => `<a class="snap" href="/snapshots/${esc(s.object_key)}" target="_blank"><img loading="lazy" src="/snapshots/${esc(s.object_key)}" alt="snapshot"></a>`).join('')}</div>` : '<div class="empty">No snapshots.</div>'}
  </section>`}

  <section class="grid2 mt16">
    <div class="card">
      <div class="card-h"><h3>Proctoring timeline</h3><span class="small faint">${d.events.length} events</span></div>
      ${d.events.length ? `<div class="timeline" style="max-height:320px;overflow:auto">${d.events.map((e) => {
        const bad = ['multiple_faces', 'no_face', 'camera_denied'].includes(e.kind)
        const warn = ['away', 'tab_hidden', 'fullscreen_exit', 'paste'].includes(e.kind)
        return `<div class="tl ${bad ? 'bad' : warn ? 'warn' : 'ok'}"><b>${esc(e.kind.replace(/_/g, ' '))}</b> ${e.detail ? '· ' + esc(e.detail) : ''}<br><span class="faint">${ist(e.at)}</span></div>`
      }).join('')}</div>` : '<div class="empty">No events.</div>'}
    </div>
    <div class="card">
      <div class="card-h"><h3>Answer sheet</h3><span class="small faint">${d.answers.length} saved</span></div>
      ${isPersonality ? '<div class="small muted">Personality items are scored as trait averages, not right/wrong.</div>' : `
      <div class="row wrap" style="gap:6px">
        ${d.answers.map((ans) => `<span class="tag" title="${ans.choice == null ? 'blank' : 'option ' + 'ABCD'[ans.choice]}" style="background:${ans.correct ? '#ECFDF3' : ans.choice == null ? '#F3F4F6' : '#FEF2F2'};border-color:${ans.correct ? '#BBF7D0' : ans.choice == null ? '#E5E7EB' : '#FECACA'}">${esc(ans.question_id)}</span>`).join('')}
      </div>
      <div class="legend mt12"><span><i style="background:#16A34A"></i>correct</span><span><i style="background:#DC2626"></i>wrong</span><span><i style="background:#D1D5DB"></i>blank</span></div>`}
    </div>
  </section>`

  document.getElementById('back').onclick = () => go('#/admin')
  document.getElementById('invalidate').onclick = async () => {
    const ok = await dialog({
      title: 'Invalidate this submission?', danger: true, confirm: 'Invalidate',
      body: 'The result stays in the database but is marked invalid. Use this for proven cheating or a technical fault.',
    })
    if (!ok) return
    try {
      await api('/api/admin/invalidate/' + a.id, { method: 'POST' })
      toast('Submission invalidated', 'ok')
      go('#/admin')
    } catch (e) { toast(e.message, 'bad') }
  }
}

// ------------------------------------------------------------------ admin: banks
async function viewAdminBanks() {
  if (!ME) return go('#/signin')
  if (!ME.isAdmin) return viewDenied()
  let d
  try { d = await api('/api/admin/banks') } catch (e) { toast(e.message, 'bad'); return go('#/') }
  app.innerHTML = `
  ${adminTabs('banks')}
  <div class="row between wrap">
    <div>
      <div class="kicker">Question banks</div>
      <h1 style="font-size:26px" class="mt8">Banks by role</h1>
      <p class="small muted mt8">Download the template, fill it in, upload it, then review every question and correct answer before activating. Candidates applying for a role sit that role's active bank.</p>
    </div>
    <div class="row wrap">
      <a class="btn" href="/api/admin/banks/template.csv">Template CSV</a>
      <a class="btn" href="/api/admin/banks/template.json">Template JSON</a>
      <a class="btn btn-primary" href="#/admin/banks/import">Upload a bank</a>
    </div>
  </div>

  <div class="banner banner-info mt24"><div><b>Review is mandatory.</b> An uploaded bank lands as a draft. Nothing reaches a candidate until you have checked the correct answers and marked it validated.</div></div>

  <div class="card mt16">
    <div class="card-h"><h3>All banks</h3><span class="small faint">${d.banks.length} total · ${d.roles.length} roles</span></div>
    ${d.banks.length ? `<div style="overflow:auto"><table class="table">
      <thead><tr><th>Bank</th><th>Role</th><th>Status</th><th>Questions</th><th>Drawn</th><th>Source</th><th></th></tr></thead>
      <tbody>${d.banks.map((b) => `
        <tr data-bank="${esc(b.id)}">
          <td><div class="name">${esc(b.name)}</div><div class="sub">v${b.version} · created ${ist(b.createdAt)}</div></td>
          <td>${esc(b.role)}</td>
          <td><span class="pill ${b.status === 'active' ? 'pill-ok' : b.status === 'validated' ? 'pill-accent' : b.status === 'archived' ? '' : 'pill-warn'}">${esc(b.status)}</span></td>
          <td class="score-cell">${b.questions}</td>
          <td class="score-cell">${b.used}</td>
          <td class="small muted">${esc(b.source)}</td>
          <td class="row" style="justify-content:flex-end">
            <a class="btn btn-sm" href="#/admin/banks/${esc(b.id)}">${b.status === 'active' ? 'View' : 'Review'}</a>
          </td>
        </tr>`).join('')}</tbody>
    </table></div>` : '<div class="empty">No banks yet.</div>'}
  </div>
  <footer class="footer"><span>Bank changes are audited</span><span>Every activation archives the previous bank for that role</span></footer>`

  document.querySelectorAll('tr[data-bank]').forEach((tr) => {
    tr.onclick = (e) => { if (e.target.closest('a')) return; go('#/admin/banks/' + tr.dataset.bank) }
  })
}

function viewBankImport() {
  if (!ME?.isAdmin) return viewDenied()
  app.innerHTML = `
  ${adminTabs('banks')}
  <div class="row between wrap">
    <div>
      <div class="kicker">Question banks</div>
      <h1 style="font-size:26px" class="mt8">Upload a bank</h1>
      <p class="small muted mt8">CSV or JSON. Every row is validated on upload — bad rows are reported line by line.</p>
    </div>
    <a class="btn" href="#/admin/banks">← All banks</a>
  </div>

  <form class="card mt24 stack" id="f">
    <div class="grid2">
      <div class="field"><label for="role">Role this bank is for</label>
        <input class="input" id="role" list="rolelist" required placeholder="Platform Engineer" />
        <datalist id="rolelist">${CONFIG.roles.map((r) => `<option>${esc(r)}</option>`).join('')}</datalist>
      </div>
      <div class="field"><label for="name">Bank name</label>
        <input class="input" id="name" required placeholder="Platform Engineer — core bank" /></div>
    </div>
    <div class="grid2">
      <div class="field"><label for="format">Format</label>
        <select class="select" id="format"><option value="csv">CSV</option><option value="json">JSON</option></select></div>
      <div class="field"><label for="file">File</label>
        <input class="input" id="file" type="file" accept=".csv,.json,text/csv,application/json" style="padding-top:8px" /></div>
    </div>
    <div class="field"><label for="content">Or paste the file contents</label>
      <textarea class="input mono" id="content" rows="10" style="min-height:220px" placeholder="id,domain,level,weight,question,option_a,option_b,option_c,option_d,correct,why"></textarea></div>
    <div class="row between">
      <span class="small faint">Limits: 2 MB, 100 drawn questions, 4 options per question.</span>
      <button class="btn btn-primary" id="submit">Upload draft</button>
    </div>
    <div id="err"></div>
  </form>

  <div class="grid2 mt24">
    <div class="card tight">
      <h4 style="font-size:13px;font-weight:700">CSV columns</h4>
      <p class="small muted mt8">id, domain, level, weight, question, option_a–option_d, correct (A–D or 1–4 or the exact option text), why. Header names are matched loosely.</p>
      <a class="small" href="/api/admin/banks/template.csv">Download the CSV template</a>
    </div>
    <div class="card tight">
      <h4 style="font-size:13px;font-weight:700">JSON shape</h4>
      <p class="small muted mt8">Either a bare array of questions, or <code>{ role, name, blueprint, questions }</code>. The blueprint says how many questions to draw per domain.</p>
      <a class="small" href="/api/admin/banks/template.json">Download the JSON template</a>
    </div>
  </div>`

  const file = document.getElementById('file')
  file.onchange = () => {
    const f = file.files[0]
    if (!f) return
    const fmt = /\.json$/i.test(f.name) ? 'json' : 'csv'
    document.getElementById('format').value = fmt
    const reader = new FileReader()
    reader.onload = () => { document.getElementById('content').value = String(reader.result || '') }
    reader.readAsText(f)
  }

  document.getElementById('f').onsubmit = async (e) => {
    e.preventDefault()
    const btn = document.getElementById('submit')
    const errBox = document.getElementById('err')
    errBox.innerHTML = ''
    const content = document.getElementById('content').value
    if (!content.trim()) {
      errBox.innerHTML = '<div class="banner banner-bad">Pick a file or paste its contents.</div>'
      return
    }
    btn.disabled = true; btn.textContent = 'Validating…'
    try {
      const r = await api('/api/admin/banks/import', {
        method: 'POST',
        body: JSON.stringify({
          format: document.getElementById('format').value,
          role: document.getElementById('role').value.trim(),
          name: document.getElementById('name').value.trim(),
          content,
        }),
      })
      if (r.errors?.length) sessionStorage.setItem('sre:importErrors', JSON.stringify({ id: r.id, errors: r.errors, warnings: r.warnings }))
      toast(`Draft created: ${r.questions.length} valid questions`, 'ok')
      go('#/admin/banks/' + r.id)
    } catch (err) {
      const v = err.body?.validation
      errBox.innerHTML = `<div class="banner banner-bad"><div><b>${esc(err.message)}</b>${v?.errors?.length ? '<br>' + v.errors.slice(0, 12).map(esc).join('<br>') + (v.errors.length > 12 ? `<br>…and ${v.errors.length - 12} more.` : '') : ''}</div></div>`
      btn.disabled = false; btn.textContent = 'Upload draft'
    }
  }
}

async function viewBankReview(id) {
  if (!ME?.isAdmin) return viewDenied()
  let d
  try { d = await api('/api/admin/banks/' + id) } catch (e) { toast(e.message, 'bad'); return go('#/admin/banks') }
  const imported = store.get('importErrors')
  if (imported && imported.id === id) store.del('importErrors')
  const summary = d.validation.summary

  app.innerHTML = `
  ${adminTabs('banks')}
  <div class="row between wrap">
    <div class="row">
      <a class="btn btn-sm" href="#/admin/banks">← All banks</a>
      <div>
        <h1 style="font-size:24px">${esc(d.name)}</h1>
        <div class="small muted">${esc(d.role)} · v${d.version} · ${esc(d.source)} · created ${ist(d.createdAt)}</div>
      </div>
    </div>
    <div class="row wrap">
      <span class="pill ${d.status === 'active' ? 'pill-ok' : d.status === 'validated' ? 'pill-accent' : 'pill-warn'}">${esc(d.status)}</span>
      <a class="btn btn-sm" href="/api/admin/banks/${esc(d.id)}/export.csv">Export CSV</a>
      <a class="btn btn-sm" href="/api/admin/banks/${esc(d.id)}/export.json">Export JSON</a>
    </div>
  </div>

  ${imported ? `<div class="banner banner-bad mt16"><div><b>${imported.errors.length} row${imported.errors.length === 1 ? '' : 's'} rejected on upload.</b><br>${imported.errors.slice(0, 12).map(esc).join('<br>')}</div></div>` : ''}
  ${d.immutable ? `<div class="banner banner-info mt16"><div><b>This bank is live and immutable.</b> Import a new version to change questions; activating it archives this one.</div></div>` : ''}
  ${d.validation.errors.length ? `<div class="banner banner-bad mt16"><div><b>Validation errors</b><br>${d.validation.errors.map(esc).join('<br>')}</div></div>` : ''}
  ${d.validation.warnings.length ? `<div class="banner banner-warn mt16"><div><b>Warnings</b><br>${d.validation.warnings.map(esc).join('<br>')}</div></div>` : ''}

  <div class="stat-grid mt24" style="grid-template-columns:repeat(4,1fr)">
    <div class="stat"><div class="n">${summary?.questions ?? d.questions.length}</div><div class="l">Questions in bank</div></div>
    <div class="stat"><div class="n">${summary?.drawn ?? 0}</div><div class="l">Drawn per paper</div></div>
    <div class="stat"><div class="n">${summary?.domains ?? 0}</div><div class="l">Domains</div></div>
    <div class="stat"><div class="n">${d.validation.ok ? '✓' : '!'}</div><div class="l">${d.validation.ok ? 'Validated' : 'Needs fixes'}</div></div>
  </div>

  <div class="card mt16">
    <div class="card-h"><h3>Blueprint</h3><span class="small faint">how many questions the paper draws per domain</span></div>
    <div class="grid3">
      ${Object.entries(d.blueprint).map(([domain, count]) => `
        <div class="ci"><span class="ic">${count}</span><div><b>${esc(CONFIG.domainLabels[domain] || domain)}</b>
          <div class="small muted">${summary?.byDomain?.[domain]?.available ?? '—'} available</div></div></div>`).join('')}
    </div>
  </div>

  <div class="card mt16">
    <div class="card-h">
      <h3>Review questions and correct answers</h3>
      <span class="small faint">${d.immutable ? 'read-only' : 'click an option to set it as the correct answer'}</span>
    </div>
    <div id="qs">
      ${d.questions.map((q, i) => `
        <div class="qcard" data-qid="${esc(q.id)}">
          <div class="row between wrap" style="align-items:flex-start">
            <div style="flex:1;min-width:240px">
              <div class="small faint">${i + 1}. <span class="tag">${esc(q.id)}</span> ${esc(q.domain)} · ${esc(q.level)} · weight ${q.weight}</div>
              <div style="font-weight:600;margin-top:6px">${esc(q.q)}</div>
            </div>
            <span class="pill pill-ok">correct: ${'ABCD'[q.a]}</span>
          </div>
          <div class="stack mt12">
            ${q.o.map((opt, j) => `
              <div class="opt-line ${j === q.a ? 'correct' : ''}" data-opt="${j}" ${d.immutable ? '' : `role="button" tabindex="0"`}>
                <span class="kk">${'ABCD'[j]}</span><span>${esc(opt)}</span>
              </div>`).join('')}
          </div>
          ${q.why ? `<div class="small muted mt8"><b>Why:</b> ${esc(q.why)}</div>` : '<div class="small faint mt8">No rationale supplied.</div>'}
        </div>`).join('')}
    </div>
  </div>

  <div class="row between wrap mt16">
    <div class="row wrap">
      ${d.status !== 'active' ? `<button class="btn" id="validate">Mark validated</button>` : ''}
      ${d.status === 'validated' ? `<button class="btn btn-primary" id="activate">Activate for ${esc(d.role)}</button>` : ''}
      ${d.status === 'active' ? `<span class="pill pill-ok">live for ${esc(d.role)}</span>` : ''}
      ${d.status === 'archived' ? `<button class="btn" id="activate">Re-activate</button>` : ''}
      ${d.status !== 'active' ? `<button class="btn btn-danger" id="remove">Delete</button>` : ''}
    </div>
    <span class="small faint">${d.validatedAt ? 'Validated ' + ist(d.validatedAt) : 'Not validated yet'}</span>
  </div>`

  document.querySelectorAll('.qcard').forEach((card) => {
    card.querySelectorAll('.opt-line').forEach((line) => {
      const act = async () => {
        if (d.immutable) return toast('Active banks are immutable — import a new version', 'bad')
        const idx = Number(line.dataset.opt)
        try {
          await api(`/api/admin/banks/${d.id}/questions/${encodeURIComponent(card.dataset.qid)}`, {
            method: 'PATCH', body: JSON.stringify({ a: idx }),
          })
          toast('Correct answer updated', 'ok')
          viewBankReview(d.id)
        } catch (e) { toast(e.message, 'bad') }
      }
      line.onclick = act
      line.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); act() } }
    })
  })

  const validate = document.getElementById('validate')
  if (validate) validate.onclick = async () => {
    try {
      await api(`/api/admin/banks/${d.id}/validate`, { method: 'POST' })
      toast('Bank validated — ready to activate', 'ok')
      viewBankReview(d.id)
    } catch (e) { toast(e.message, 'bad') }
  }
  const activate = document.getElementById('activate')
  if (activate) activate.onclick = async () => {
    const ok = await dialog({
      title: `Activate this bank for ${d.role}?`,
      body: 'New candidates applying for this role will sit this paper. Any live bank for the role is archived.',
      confirm: 'Activate bank',
    })
    if (!ok) return
    try {
      await api(`/api/admin/banks/${d.id}/activate`, { method: 'POST' })
      toast('Bank is live', 'ok')
      viewBankReview(d.id)
    } catch (e) { toast(e.message, 'bad') }
  }
  const remove = document.getElementById('remove')
  if (remove) remove.onclick = async () => {
    const ok = await dialog({ title: 'Delete this bank?', danger: true, confirm: 'Delete', body: 'This cannot be undone.' })
    if (!ok) return
    try {
      await api(`/api/admin/banks/${d.id}`, { method: 'DELETE' })
      toast('Bank deleted', 'ok')
      go('#/admin/banks')
    } catch (e) { toast(e.message, 'bad') }
  }
}

// ------------------------------------------------------------------ admin: settings
async function viewAdminSettings() {
  if (!ME?.isAdmin) return viewDenied()
  let d
  try { d = await api('/api/admin/settings') } catch (e) { toast(e.message, 'bad'); return go('#/admin') }
  app.innerHTML = `
  ${adminTabs('settings')}
  <div>
    <div class="kicker">Settings</div>
    <h1 style="font-size:26px" class="mt8">Sections and roles</h1>
    <p class="small muted mt8">Defaults are what the candidate form pre-fills. Candidates can change the minutes within the allowed range.</p>
  </div>
  <form class="card mt24" id="f">
    <div class="stack">
      ${CONFIG.sectionOrder.map((k) => {
        const s = d.sections[k]
        return `<div class="sec-opt ${s.enabled ? 'on' : ''}" data-key="${k}">
          <input type="checkbox" class="s-en" ${s.enabled ? 'checked' : ''} />
          <div style="flex:1;min-width:0">
            <div class="row between wrap"><b>${esc(s.label)} section</b>
              <span class="row" style="gap:14px">
                <span class="row" style="gap:6px"><span class="small faint">default</span>
                  <input class="input s-def" type="number" min="${s.minMinutes}" max="120" value="${s.defaultMinutes}" style="width:78px;height:34px" /></span>
                <span class="row" style="gap:6px"><span class="small faint">max</span>
                  <input class="input s-max" type="number" min="${s.minMinutes}" max="180" value="${s.maxMinutes}" style="width:78px;height:34px" /></span>
              </span>
            </div>
            <div class="small muted mt8">${esc(s.short)} · minimum ${s.minMinutes} minutes</div>
          </div>
        </div>`
      }).join('')}
    </div>
    <div class="row between mt16">
      <span class="small faint">Disabling a section hides it from new sittings; existing sittings keep their clock.</span>
      <button class="btn btn-primary" id="save">Save settings</button>
    </div>
    <div id="err"></div>
  </form>
  <div class="card mt16">
    <div class="card-h"><h3>Roles</h3><span class="small faint">roles with an active bank get their own paper</span></div>
    <div class="row wrap" style="gap:8px">${d.roles.map((r) => `<span class="pill pill-accent">${esc(r)}</span>`).join('')}</div>
    <div class="small muted mt8">Add a role by importing a bank for it — the role then appears on the registration form.</div>
  </div>`

  document.getElementById('f').onsubmit = async (e) => {
    e.preventDefault()
    const sections = {}
    document.querySelectorAll('.sec-opt').forEach((el) => {
      sections[el.dataset.key] = {
        enabled: el.querySelector('.s-en').checked,
        defaultMinutes: Number(el.querySelector('.s-def').value),
        maxMinutes: Number(el.querySelector('.s-max').value),
      }
    })
    try {
      const r = await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify({ sections }) })
      CONFIG.sections = r.sections
      toast('Settings saved', 'ok')
      viewAdminSettings()
    } catch (err) {
      document.getElementById('err').innerHTML = `<div class="banner banner-bad mt12">${esc(err.message)}</div>`
    }
  }
}

function viewDenied() {
  app.innerHTML = `<div class="card center" style="padding:48px">
    <div class="kicker">403</div>
    <h1 style="font-size:26px" class="mt8">Admin access only</h1>
    <p class="muted mt8">This account is a candidate account. Sign in with an admin email.</p>
    <a class="btn btn-primary mt16" href="#/">Back to home</a>
  </div>`
}

// ------------------------------------------------------------------ router
const AUTH_ROUTES = new Set(['profile', 'preflight', 'personality', 'test', 'result', 'reports', 'admin', 'enrol', 'totp'])

async function route() {
  cleanup()
  const parts = (location.hash.replace(/^#/, '') || '/').split('/').filter(Boolean)
  const view = parts[0] || 'home'
  const token = ++runToken
  window.scrollTo({ top: 0 })

  if (AUTH_ROUTES.has(view) && !ME) {
    try { ME = (await api('/api/me')).user } catch { ME = null }
    if (token !== runToken) return
    if (!ME) return go('#/signin')
    paintNav()
  }
  if (token !== runToken) return

  try {
    if (view === 'home') viewHome()
    else if (view === 'signin') viewSignin()
    else if (view === 'register') viewRegister()
    else if (view === 'verify') viewVerify()
    else if (view === 'totp') viewTotp()
    else if (view === 'enrol') viewEnrol()
    else if (view === 'profile') await viewProfile()
    else if (view === 'preflight') viewPreflight()
    else if (view === 'personality') await viewPersonality()
    else if (view === 'test') await viewTest()
    else if (view === 'reports') await viewReports()
    else if (view === 'result') await viewResult(parts[1])
    else if (view === 'admin' && parts[1] === 'banks' && parts[2] === 'import') viewBankImport()
    else if (view === 'admin' && parts[1] === 'banks' && parts[2]) await viewBankReview(parts[2])
    else if (view === 'admin' && parts[1] === 'banks') await viewAdminBanks()
    else if (view === 'admin' && parts[1] === 'settings') await viewAdminSettings()
    else if (view === 'admin' && parts[1]) await viewAdminDetail(parts[1])
    else if (view === 'admin') await viewAdmin()
    else { app.innerHTML = `<div class="empty">Page not found. <a href="#/">Go home</a></div>` }
  } catch (e) {
    console.error(e)
    toast(e.message || 'Something went wrong', 'bad')
  }
}

// ------------------------------------------------------------------ boot
async function boot() {
  try { CONFIG = await api('/api/config') } catch (error) {
    CONFIG_LOAD_ERROR = error.message || 'Configuration request failed.'
    CONFIG = {
      version: '0', otpTtlMinutes: 10, dev: true, roles: ['SRE'],
      sections: {
        personality: { key: 'personality', label: 'Personality', short: '25 Likert items on how you work.', enabled: true, defaultMinutes: 10, minMinutes: 5, maxMinutes: 30 },
        technical: { key: 'technical', label: 'Technical', short: 'Weighted MCQs for the role you applied for.', enabled: true, defaultMinutes: 20, minMinutes: 10, maxMinutes: 60 },
      },
      sectionOrder: ['personality', 'technical'],
    }
  }
  if (CONFIG.snapshotsEnabled === false) store.del('identityShot')
  try { ME = (await api('/api/me')).user } catch { ME = null }
  paintNav()
  window.addEventListener('hashchange', route)
  if (!location.hash) location.hash = '#/'
  route()
}

boot()
