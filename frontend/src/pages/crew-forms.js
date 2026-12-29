// Crew Portal (#/field). PUBLIC route (like #/set-password): no user account.
// A crew lead or boss types their passcode once; the device keeps a
// 30-day crew token in localStorage.
//
// 12/6 redesign, in the Projects Dashboard style (pages/field-portal.js builds
// the views, crewportal/home.py serves them, crew-scoped server-side):
//   #/field          the crew's dashboard: tiles (on site today, starting soon,
//                    forms due today, next pay + paid this year for a boss),
//                    Today (each job on site: work day or not, forms due with a
//                    one-tap Fill, a Daily Update row per crew line), a timeline
//                    of their jobs, upcoming pay Fridays (boss), offers waiting
//                    (boss), finished jobs.
//   #/field?p=<id>   one job: header with the PM's phone, meters, the forms
//                    (due / done / as needed; Daily Update one row per crew
//                    line), the PM's work-day calendar (read-only), the pay
//                    schedule (boss), documents the PM shares, receipts.
// Dashboard <-> job uses the View Transitions API (not with reduced motion).
// Form filling, uploads, drafts (per project + form + crew line, on this
// phone), receipts and the success screens are unchanged sub-screens.
// A boss sees only their company; a lead only their own lines. Never another
// crew company, OPI's contract value, invoices, costs or margins.
//
// PM VIEW: #/field?p=<id>&pmview=1 renders the same job view authenticated by
// the PM's normal USER login: a persistent banner, every crew line, no pay,
// and every submission recorded on behalf of the crew.
import { showAuth, brandHeader } from "../shell.js";
import { api, getToken } from "../api.js";
import { escapeHtml } from "../utils/html.js";
import { createFormRenderer, FORM_SHORT } from "../utils/form-render.js";
import { openMarkupViewer, fillDrawingThumbs, fillMarkedThumbs } from "../utils/drawing-markup.js";
import { dashHtml, jobHtml, railHtml, dayPanelHtml } from "./field-portal.js";
import { mountChat } from "../utils/portal-chat.js";
import { homeIconLink } from "../utils/home-icon.js";
import { previewBarHtml, bossNav, payHtml, leadsHtml } from "./crew-boss.js";

const TOKEN_KEY = "opi_crew_session";      // {token, crew, role, label}
// 12/16: a staff preview ("View as crew boss / crew lead" on the Crews page) is kept
// in this TAB only (sessionStorage) and wins in it; the device's real crew session in
// localStorage is never touched. Read-only: the server refuses every write with it.
const PV_KEY = "opi_crew_preview";
const DRAFT_KEY = (qbo, form, row) => `opi_field_draft_${qbo}_${form}${row != null && row !== "" ? `_r${row}` : ""}`;

const RECURRING = new Set(["daily", "every_other_day", "weekly"]);

// ── device session helpers ───────────────────────────────────────────────────
function pvSession() {
  try { return JSON.parse(sessionStorage.getItem(PV_KEY)) || null; } catch (_) { return null; }
}
const isCrewPreview = () => !!pvSession()?.token;
function getSession() {
  const pv = pvSession();
  if (pv?.token) return pv;
  try { return JSON.parse(localStorage.getItem(TOKEN_KEY)) || null; } catch (_) { return null; }
}
function setSession(s) {
  if (isCrewPreview()) { try { sessionStorage.setItem(PV_KEY, JSON.stringify({ ...s, preview: true })); } catch (_) {} return; }
  try { localStorage.setItem(TOKEN_KEY, JSON.stringify(s)); } catch (_) {}
}
function clearSession() {
  if (isCrewPreview()) { try { sessionStorage.removeItem(PV_KEY); } catch (_) {} }
  else { try { localStorage.removeItem(TOKEN_KEY); } catch (_) {} }
  C.dash = null; C.at = 0; C.tpl = {}; C.checked = false; C.boss = {};
}
/** End a staff preview: close the tab (opened from the Crews page), else back to #/field. */
function endPreview() {
  try { sessionStorage.removeItem(PV_KEY); } catch (_) {}
  C.dash = null; C.at = 0; C.tpl = {}; C.checked = false; C.boss = {};
  window.close();
  setTimeout(() => { location.hash = "#/field"; crewFormsPage(_state?.routeFn); }, 150);
}
function loadDraft(qbo, form, row) {
  try { return JSON.parse(localStorage.getItem(DRAFT_KEY(qbo, form, row))) || null; } catch (_) { return null; }
}
function saveDraft(qbo, form, answers, row) {
  try { localStorage.setItem(DRAFT_KEY(qbo, form, row), JSON.stringify({ ts: Date.now(), answers })); } catch (_) {}
}
function clearDraft(qbo, form, row) {
  try { localStorage.removeItem(DRAFT_KEY(qbo, form, row)); } catch (_) {}
}

// ── pmview helpers ───────────────────────────────────────────────────────────
const isPmView = () => !!(_state && _state.pmview);
/** Crew token normally; the PM's user token (api.js) in pmview mode. */
function portalApi(path, opts = {}) {
  return isPmView() ? api(path, opts) : crewApi(path, opts);
}
/** 401 handling differs by mode: crews re-enter their code; a PM's expired
 *  user session is handled by api.js (bounce to #/login). Returns true when
 *  it consumed the error. */
function handleAuthError(e, notice) {
  if (e && e.status === 401 && !isPmView() && isCrewPreview()) {
    try { sessionStorage.removeItem(PV_KEY); } catch (_) {}
    C.dash = null; C.at = 0; C.checked = false; C.boss = {};
    renderShell(`<div class="ff-card"><div class="ff-h1 mb-1">The preview ended</div><div class="ff-muted" style="font-size:14px">A preview lasts 2 hours. Open it again from the Crews page (View as crew boss / crew lead).</div></div>`);
    return true;
  }
  if (e && e.status === 401 && !isPmView()) {
    clearSession();
    renderLogin(notice || "Your session expired — enter your code again.");
    return true;
  }
  return false;
}

// ── crew-token API (parallel to api.js, which is user-token only) ────────────
async function crewApi(path, opts = {}) {
  const sess = getSession();
  const headers = Object.assign({}, opts.headers || {});
  if (!(opts.body instanceof FormData)) headers["Content-Type"] = headers["Content-Type"] || "application/json";
  if (sess?.token) headers["Authorization"] = `Bearer ${sess.token}`;
  const res = await fetch(`/api${path}`, { ...opts, headers });
  const ct = res.headers.get("content-type") || "";
  const body = ct.includes("application/json") ? await res.json() : await res.text();
  if (!res.ok) {
    const err = new Error(typeof body === "string" ? body : (body?.detail || JSON.stringify(body)));
    err.status = res.status;
    throw err;
  }
  return body;
}

/** Upload with progress via XHR (fetch has no upload progress). Uses the crew
 *  token normally, the PM's user token in pmview mode. */
function xhrUpload(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const token = isPmView() ? getToken() : getSession()?.token;
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100)); };
    xhr.onload = () => {
      let body = {};
      try { body = JSON.parse(xhr.responseText || "{}"); } catch (_) {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(body);
      else { const err = new Error(body?.detail || `Upload failed (${xhr.status})`); err.status = xhr.status; reject(err); }
    };
    xhr.onerror = () => reject(new Error("Network error — check your connection and try again."));
    const fd = new FormData();
    fd.append("file", file);
    xhr.send(fd);
  });
}

function crewUpload(projectQboId, formCode, file, onProgress, questionKey) {
  const qs = `project_qbo_id=${encodeURIComponent(projectQboId)}&form_code=${encodeURIComponent(formCode)}`
    + (questionKey ? `&question_key=${encodeURIComponent(questionKey)}` : "");
  return xhrUpload(`/api/forms/upload?${qs}`, file, onProgress);
}

/** A saved marked drawing's bytes (the crew's own "4 Drawing Updates" files). */
async function formFileBlob(projectQboId, docId) {
  const token = isPmView() ? getToken() : getSession()?.token;
  const res = await fetch(`/api/forms/file/${docId}?project_qbo_id=${encodeURIComponent(projectQboId)}`,
                          { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw new Error(`Couldn't load the drawing (${res.status})`);
  return res.blob();
}

/** A PM-attached drawing's bytes (Marked Drawings), through the app so the
 *  viewer can render PDFs and export the marked copy. */
async function drawingBlob(projectQboId, docId) {
  const token = isPmView() ? getToken() : getSession()?.token;
  const res = await fetch(`/api/forms/drawing-file/${docId}?project_qbo_id=${encodeURIComponent(projectQboId)}`,
                          { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) {
    const err = new Error(res.status === 403 ? "This drawing is no longer shared with your crew." : `Couldn't load the drawing (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return res.blob();
}

/** Receipt file → the project's "8 Receipts" documents folder. */
function receiptUpload(projectQboId, category, file, onProgress) {
  const qs = `project_qbo_id=${encodeURIComponent(projectQboId)}&category=${encodeURIComponent(category)}`;
  return xhrUpload(`/api/receipts/upload?${qs}`, file, onProgress);
}

// ── page entry + routing ─────────────────────────────────────────────────────
let _state = null; // per-mount view state
// Survives re-mounts (every #/field hash change re-enters crewFormsPage):
// the dashboard payload (60 s), templates per job (30 s), the once-per-load
// session check and the last view drawn (for the view transition).
const C = { dash: null, at: 0, tpl: {}, checked: false, view: null, boss: {} };

const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
/** Swap the page, animated between dashboard and job (View Transitions API). */
function swap(view, draw) {
  const flip = C.view && C.view !== view && document.startViewTransition && !reduced();
  C.view = view;
  if (flip) document.startViewTransition(draw); else draw();
}
/** Go to a #/field route; re-renders directly when the hash is already there. */
function go(hash) {
  if (location.hash === hash) crewFormsPage(_state?.routeFn);
  else location.hash = hash;
}

export async function crewFormsPage(routeFn) {
  showAuth();
  const root = document.getElementById("authRoot");
  if (!root) return;

  const qs0 = new URLSearchParams((location.hash.split("?")[1] || ""));
  const pmview = qs0.get("pmview") === "1";
  _state = { root, routeFn, pmview };

  // PM view: the PM's normal user login stands in for the passcode gate; the
  // page always enters at a specific project (?p=) and "home" is the PM Portal.
  if (pmview) {
    const p0 = qs0.get("p");
    if (!getToken() || !p0) { location.hash = p0 ? "#/login" : "#/pm"; return; }
    _state.pmProjectId = p0;
    return openProject(p0);
  }

  // 12/16: a staff preview handed over by the Crews page (#/field?preview=<session>):
  // kept in this tab only, then dropped from the address bar.
  const pvTok = qs0.get("preview");
  if (pvTok) {
    try { sessionStorage.setItem(PV_KEY, JSON.stringify({ token: pvTok, preview: true })); } catch (_) {}
    C.dash = null; C.at = 0; C.tpl = {}; C.checked = false; C.boss = {}; C.job = {};
    qs0.delete("preview");
    const rest = qs0.toString();
    history.replaceState(null, "", location.pathname + "#/field" + (rest ? `?${rest}` : ""));
  }

  // 12/15: a sign-in link from the login page's email (#/field?s=<token>): trade it
  // for a crew session, then drop it from the address bar.
  const sl = qs0.get("s");
  if (sl) {
    try { sessionStorage.removeItem(PV_KEY); } catch (_) {}   // a real sign-in always wins over a staff preview
    history.replaceState(null, "", location.pathname + "#/field");
    renderShell(`<div class="ff-card" style="text-align:center"><div class="ff-muted" style="padding:18px 0">Signing you in…</div></div>`);
    try {
      const d = await crewApi("/crew-auth/login-link", { method: "POST", body: JSON.stringify({ token: sl }) });
      setSession({ token: d.token, crew: d.crew, role: d.role, label: d.label });
      C.checked = true; C.dash = null;
    } catch (e) {
      clearSession();
      return renderLogin(e.message || "This sign-in link has expired.");
    }
    return renderHome();
  }

  const sess = getSession();
  if (!sess?.token) return renderLogin();

  // Remembered device: validate quietly once per page load. Only a real 401
  // clears the token — offline/transient errors keep the session.
  if (!C.checked) {
    if (!C.view) renderShell(`<div class="ff-card" style="text-align:center"><div class="ff-muted" style="padding:18px 0">Checking your session…</div></div>`);
    try {
      const info = await crewApi("/crew-auth/session");
      setSession({ ...sess, ...info });     // refresh crew/role/label
      C.checked = true;
    } catch (e) {
      if (e.status === 401 && isCrewPreview()) return handleAuthError(e);
      if (e.status === 401) { clearSession(); return renderLogin("Your code was changed or expired — enter the new code."); }
    }
  }

  const p = qs0.get("p");
  if (p) return openProject(p);
  const v = qs0.get("v");
  if (v === "pay" || v === "leads") return renderBoss(v);
  renderHome();
}

function renderShell(inner, wide = false) {
  // 12/16: a staff preview tab says so on every screen
  const pv = !isPmView() && isCrewPreview() ? previewBarHtml(getSession()) : "";
  if (pv) inner = pv + inner;
  _state.root.innerHTML = wide
    ? `<div class="crx" id="crx"><div class="crx-brand">${brandHeader()}</div>${inner}
         <div class="crx-foot">© ${new Date().getFullYear()} OnPoint Installers · Crew Portal${isPmView() ? "" : homeIconLink()}</div></div>`
    : `<div class="ff-wrap px-1">
      <div class="mb-4 flex justify-center">${brandHeader()}</div>
      ${inner}
      <div class="mt-4 text-center text-xs text-white/50">© ${new Date().getFullYear()} OnPoint Installers · Crew Portal${isPmView() ? "" : homeIconLink()}</div>
    </div>`;
  if (!wide) C.view = "form";
  if (pv) {
    document.getElementById("cbEndPv")?.addEventListener("click", endPreview);
    const sw = document.getElementById("ffSwitch");
    if (sw) sw.textContent = "Exit preview";
  }
}

// ── passcode gate ────────────────────────────────────────────────────────────
function renderLogin(notice) {
  C.view = "login";
  renderShell(`
    <div class="ff-card">
      <div class="ff-h1 mb-1">Crew sign in</div>
      <div class="ff-muted mb-4" style="font-size:14px">Enter your crew code to open your jobs and forms.</div>
      ${notice ? `<div class="ff-err mb-3">${escapeHtml(notice)}</div>` : ""}
      <form id="ffLoginForm">
        <input id="ffCode" class="ff-code-input mb-3" type="password" inputmode="numeric" autocomplete="one-time-code"
               pattern="[0-9]{4,6}" maxlength="6" placeholder="••••••" aria-label="Crew code" />
        <button class="ff-btn" type="submit" id="ffLoginBtn">Open my jobs</button>
        <div id="ffLoginMsg" class="mt-3" style="min-height:22px"></div>
      </form>
      <div class="ff-hint mt-2" style="text-align:center">6 digits (older codes may be shorter). Ask the OPI office if you don't have a code.</div>
      <div class="ff-hint mt-2" style="text-align:center">No code? <a href="#/login" style="font-weight:700;text-decoration:underline">Sign in with your email</a></div>
    </div>`);
  const input = document.getElementById("ffCode");
  input?.focus();
  document.getElementById("ffLoginForm").onsubmit = async (e) => {
    e.preventDefault();
    const code = (input.value || "").trim();
    const msg = document.getElementById("ffLoginMsg");
    const btn = document.getElementById("ffLoginBtn");
    if (!/^\d{4,6}$/.test(code)) { msg.innerHTML = `<div class="ff-err">Enter your code: 6 digits, or 4 to 5 for an older one.</div>`; return; }
    btn.disabled = true; btn.textContent = "Checking…"; msg.innerHTML = "";
    try {
      const d = await crewApi("/crew-auth/login", { method: "POST", body: JSON.stringify({ code }) });
      setSession({ token: d.token, crew: d.crew, role: d.role, label: d.label });
      C.checked = true; C.dash = null;
      go("#/field");
    } catch (err) {
      btn.disabled = false; btn.textContent = "Open my jobs";
      msg.innerHTML = `<div class="ff-err">${err.status === 401 ? "That code didn't work. Check it and try again." : err.status === 429 ? escapeHtml(err.message || "Too many wrong codes. Wait 15 minutes.") : "Couldn't sign in: " + escapeHtml(err.message || String(err))}</div>`;
      input.select?.();
    }
  };
}

// ── session banner (form screens) ────────────────────────────────────────────
function sessionBanner() {
  if (isPmView()) {
    // Persistent PM-view banner (replaces the crew session banner).
    const back = _state.pmProjectId
      ? `#/pm/project/${encodeURIComponent(_state.pmProjectId)}`
      : "#/pm";
    return `
      <div class="ff-banner mb-3">PM view — you are seeing this project as the crew does; submissions are recorded under your name on behalf of the crew.
        <a href="${back}" style="color:#1d4ed8;font-weight:800;white-space:nowrap">← Back to PM Portal</a>
      </div>`;
  }
  const s = getSession() || {};
  const who = s.role === "boss" ? "Crew boss" : "Lead";
  const crewLine = s.crew?.name ? `<div class="ff-hint">${escapeHtml(s.crew.name)}</div>` : "";
  return `
    <div class="ff-card mb-3" style="display:flex;align-items:center;gap:10px">
      <div style="min-width:0;flex:1">
        <div class="ff-label">${escapeHtml(who)}: ${escapeHtml(s.label || "")}</div>
        ${crewLine}
      </div>
      <button type="button" id="ffSwitch" class="ff-btn2" style="flex:none">Not you? Switch code</button>
    </div>`;
}

function bindSwitch() {
  document.getElementById("ffSwitch")?.addEventListener("click", () => {
    if (isCrewPreview()) return endPreview();
    clearSession();
    renderLogin();
  });
}

function fmtDate(iso) {
  if (!iso) return null;
  const [y, m, d] = String(iso).slice(0, 10).split("-").map(Number);
  if (!y || !m || !d) return null;
  return `${m}/${d}/${String(y).slice(2)}`;
}
function fmtSize(bytes) {
  const n = Number(bytes || 0);
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

// ── data ─────────────────────────────────────────────────────────────────────
async function loadDash(fresh = false) {
  if (!fresh && C.dash && Date.now() - C.at < 60000) return C.dash;
  const d = await crewApi("/crew-portal/dashboard");
  C.dash = d; C.at = Date.now();
  if (d.preview && isCrewPreview()) setSession({ ...getSession(), enabled: !!d.preview.enabled });
  return d;
}
async function loadTemplates(qboId, fresh = false) {
  const hit = C.tpl[qboId];
  if (!fresh && hit && Date.now() - hit.at < 30000) return hit.data;
  const data = await portalApi(`/forms/templates?project_qbo_id=${encodeURIComponent(qboId)}`);
  C.tpl[qboId] = { data, at: Date.now() };
  return data;
}
/** After a submission: forget what changed so the next screen is fresh. */
function invalidate(qboId) { C.at = 0; delete C.tpl[qboId]; delete C.job?.[qboId]; }

// ── dashboard (#/field) ──────────────────────────────────────────────────────
const dst = { kf: null };   // the tile filter on the timeline

async function renderHome() {
  if (!C.dash) renderShell(`<div class="card crx-c"><p class="crx-sub">Loading your jobs…</p></div>`, true);
  let D;
  try { D = await loadDash(); }
  catch (e) {
    if (handleAuthError(e)) return;
    renderShell(`<div class="crx-top"><div class="crx-hello"><h1>Your jobs</h1></div><div class="crx-tools"><button type="button" class="crx-dk" id="ffSwitch">Switch code</button></div></div>
      <div class="card crx-c"><div class="ff-err">Couldn't load your jobs — check your connection. ${escapeHtml(e.message || String(e))}</div>
      <button type="button" class="crx-btn mt-3" id="crxRetry">Try again</button></div>`, true);
    bindSwitch();
    document.getElementById("crxRetry")?.addEventListener("click", () => renderHome());
    return;
  }
  const qn = new URLSearchParams(location.hash.split("?")[1] || "");
  if (qn.get("p") || qn.get("v") || !location.hash.startsWith("#/field")) return;   // moved on
  dst.nav = bossNav(D, "jobs");
  swap("dash", () => { renderShell(dashHtml(D, dst), true); wireDash(D); });
}

// ── crew boss: Pay and Crew leads (12/16; #/field?v=pay | leads) ─────────────
// Boss only, while the office has turned them on (or in a staff preview): the
// dashboard's `views` says so, and the server checks again on every call.
async function loadBoss(v, fresh = false) {
  const hit = C.boss[v];
  if (!fresh && hit && Date.now() - hit.at < 60000) return hit.data;
  const data = await crewApi(`/crew-portal/boss/${v}`);
  C.boss[v] = { data, at: Date.now() };
  return data;
}

async function renderBoss(v, fresh = false) {
  const view = `boss-${v}`;
  if (C.view !== view) renderShell(`<div class="card crx-c"><p class="crx-sub">Loading…</p></div>`, true);
  let D, B;
  try {
    D = await loadDash();
    if (!D.views) { history.replaceState(null, "", location.pathname + "#/field"); return renderHome(); }
    B = await loadBoss(v, fresh);
  } catch (e) {
    if (handleAuthError(e)) return;
    if (e.status === 403) { history.replaceState(null, "", location.pathname + "#/field"); C.at = 0; return renderHome(); }
    renderShell(`<div class="crx-top"><div class="crx-hello"><h1>${v === "pay" ? "Pay" : "Crew leads"}</h1></div><div class="crx-tools"><button type="button" class="crx-dk" id="ffSwitch">Switch code</button></div></div>
      ${bossNav(C.dash, v)}<div class="card crx-c"><div class="ff-err">Couldn't load this: ${escapeHtml(e.message || String(e))}</div>
      <button type="button" class="crx-btn mt-3" id="crxRetry">Try again</button></div>`, true);
    bindSwitch();
    document.getElementById("crxRetry")?.addEventListener("click", () => renderBoss(v, true));
    return;
  }
  if (new URLSearchParams(location.hash.split("?")[1] || "").get("v") !== v) return;   // moved on
  swap(view, () => {
    renderShell(v === "pay" ? payHtml(D, B) : leadsHtml(D, B), true);
    bindSwitch();
    document.getElementById("crxRefresh")?.addEventListener("click", (e) => { e.currentTarget.disabled = true; renderBoss(v, true); });
  });
}

// 12/29: answers from OPI that haven't been read yet, one line per job
async function newMessages() {
  let m;
  try { m = await crewApi("/crew-portal/messages"); } catch (_) { return; }
  const box = document.getElementById("crxMsgs");
  if (!box || !m.total) return;
  box.innerHTML = m.jobs.slice(0, 5).map((j) => `<a class="cpx-waitrow msg" href="#/field?p=${encodeURIComponent(j.id)}&msg=1"><span class="ic">${j.n}</span>
    <span class="t"><b>${j.n === 1 ? "New message" : `${j.n} new messages`} from OPI</b><small>${escapeHtml(j.name)}</small></span><span class="go">Read ›</span></a>`).join("");
}

function wireDash(D) {
  bindSwitch();
  newMessages();
  const root = document.getElementById("crx");
  if (!root) return;
  document.getElementById("crxRefresh")?.addEventListener("click", async (e) => {
    e.currentTarget.disabled = true;
    try { await loadDash(true); } catch (_) { /* keep the old view */ }
    renderShell(dashHtml(C.dash || D, dst), true); wireDash(C.dash || D);
  });
  root.addEventListener("click", async (e) => {
    const t = e.target.closest("[data-fill],[data-job],[data-k],[data-offer]");
    if (!t || !root.contains(t)) return;
    if (t.dataset.fill) { const [jid, code, row] = t.dataset.fill.split("|"); return openForm(jid, code, row, "dash"); }
    if (t.dataset.job) return go(`#/field?p=${encodeURIComponent(t.dataset.job)}`);
    if (t.dataset.offer) return answerOffer(t, D);
    if (t.dataset.k) {
      const k = t.dataset.k;
      if (k === "onsite" || k === "soon") {
        dst.kf = dst.kf === k ? null : k;
        renderShell(dashHtml(D, dst), true); wireDash(D);
        document.getElementById("crxTl")?.scrollIntoView({ behavior: reduced() ? "auto" : "smooth", block: "nearest" });
      } else {
        document.getElementById(k === "forms" ? "crxToday" : "crxPay")?.scrollIntoView({ behavior: reduced() ? "auto" : "smooth", block: "start" });
      }
    }
  });
  root.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.classList?.contains("crx-tr")) go(`#/field?p=${encodeURIComponent(e.target.dataset.job)}`);
  });
}

async function answerOffer(btn, D) {
  const o = (D.offers || []).find((x) => String(x.id) === btn.dataset.offer);
  if (!o) return;
  const accept = btn.dataset.ans === "accepted";
  let note = null;
  // 12/7 (owner): Accept goes straight through (no OK prompt); the card then
  // shows "You accepted. Waiting for the office to confirm."
  if (!accept) {
    note = prompt(`Decline ${o.job || "this job"}? You can add a reason for the office (optional):`, "");
    if (note === null) return;
  }
  btn.closest(".crx-of")?.querySelectorAll("button").forEach((b) => { b.disabled = true; });
  try {
    await crewApi(`/crew-portal/offers/${o.id}/respond`, { method: "POST", body: JSON.stringify({ status: btn.dataset.ans, note: note || null }) });
    C.at = 0;
    const D2 = await loadDash(true);
    renderShell(dashHtml(D2, dst), true); wireDash(D2);
  } catch (e) {
    if (handleAuthError(e)) return;
    btn.closest(".crx-of")?.querySelectorAll("button").forEach((b) => { b.disabled = false; });
    alert(`Couldn't send your answer: ${e.message || e}`);
  }
}

// ── job view (#/field?p=<id>) ────────────────────────────────────────────────
async function openProject(qboId) {
  qboId = String(qboId);
  const pm = isPmView();
  if (C.view !== "job") renderShell(`<div class="card crx-c"><p class="crx-sub">Loading the job…</p></div>`, true);
  let J, D = null;
  try {
    [J, D] = await Promise.all([
      portalApi(`/crew-portal/job/${encodeURIComponent(qboId)}`),
      pm ? null : loadDash().catch(() => C.dash),
    ]);
  } catch (e) {
    if (handleAuthError(e)) return;
    const msg = e.status === 403 ? "This job isn't assigned to your crew — check with your PM."
      : e.status === 404 ? `Job #${qboId} wasn't found. Double-check with your PM.`
      : `Couldn't load that job: ${e.message || e}`;
    renderShell(`${pm ? sessionBanner() : `<a class="crx-back" href="#/field">← Dashboard</a>`}<div class="card crx-c" style="margin-top:12px"><div class="ff-err">${escapeHtml(msg)}</div></div>`, true);
    return;
  }
  const want = new URLSearchParams(location.hash.split("?")[1] || "").get("p");
  if (want !== qboId) return;   // the user moved on
  if (pm) _state.pmProjectId = String(J.id || qboId);
  C.job = { ...(C.job || {}), [qboId]: J };
  swap("job", () => {
    const draft = (f) => !!loadDraft(J.id, f.code, f.row);
    const banner = pm ? `<div class="crx-pmbar">${sessionBanner()}</div>` : "";
    renderShell(banner + jobHtml(J, { rail: D ? railHtml(D, J.id) : null, draft }), true);
    wireJob(J);
  });
  window.scrollTo({ top: 0 });
}

function wireJob(J) {
  bindSwitch();
  const root = document.getElementById("crx");
  if (!root) return;
  root.addEventListener("click", (e) => {
    const f = e.target.closest("[data-fill]");
    if (f) { const [jid, code, row] = f.dataset.fill.split("|"); openForm(jid, code, row, "job"); return; }
    const er = e.target.closest("[data-earlier]");
    if (er) { er.closest(".crx-cal")?.classList.add("all"); er.remove(); return; }
    const sv = e.target.closest("[data-subview]");
    if (sv) { openSubmission(J.id, sv.dataset.subview); return; }
    const fdb = e.target.closest("[data-fillday]");
    if (fdb) { const [code, row, day] = fdb.dataset.fillday.split("|"); openForm(J.id, code, row, "job", { day }); return; }
    if (e.target.closest("[data-dayclose]")) {
      root.querySelectorAll(".crx-d.sel").forEach((x) => x.classList.remove("sel"));
      const p = document.getElementById("crxDay");
      if (p) { p.hidden = true; p.innerHTML = ""; }
      return;
    }
    const d = e.target.closest(".crx-grid [data-tip]");
    if (d) {
      root.querySelectorAll(".crx-d.sel").forEach((x) => x.classList.remove("sel"));
      d.classList.add("sel");
      const note = d.closest(".crx-cal")?.parentElement?.querySelector(".crx-calnote");
      if (note) note.textContent = d.dataset.tip;
      openDay(J, d.dataset.day, d.dataset.row);
    }
  });
  document.getElementById("ffRcAdd")?.addEventListener("click", () => renderReceiptForm({ project: { qbo_id: J.id, name: J.name } }));
  document.getElementById("crxRail")?.querySelector("[aria-current=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  loadCrewDocuments(J.id);
  loadCrewReceipts(J.id);
  const chat = document.getElementById("crxChat");
  if (chat) {
    const u = `/crew-portal/messages/${encodeURIComponent(J.id)}`;
    mountChat(chat, { key: `f${J.id}`, pm: J.pms[0]?.name, phone: !!J.pms[0]?.phone, focus: new URLSearchParams(location.hash.split("?")[1] || "").get("msg") === "1",
      load: () => crewApi(u), send: (body) => crewApi(u, { method: "POST", body: JSON.stringify({ body }) }) });
    root.querySelectorAll("[data-chat]").forEach((b) => b.addEventListener("click", () => { chat.scrollIntoView({ block: "center", behavior: reduced() ? "auto" : "smooth" }); chat.querySelector("textarea").focus({ preventScroll: true }); }));
  }
}

/** The form screen's back button: where it goes (see backTo). */
function backLabel(proj) {
  return !isPmView() && _state.from === "dash" ? "Dashboard" : (proj.name || "Project");
}
/** Back to wherever a form was opened from (the dashboard or the job). */
function backTo(qboId) {
  if (isPmView() || _state.from !== "dash") return openProject(qboId);
  return renderHome();
}

// ── one work day (12/7): the panel under the Work days calendar ─────────────
// Status + the PM's note, the forms filed that day (View = read-only answers)
// and the required forms still missing (Fill it in now = the form dated that
// day; forms/submit stores report_date, so the PM sees it was filed late).
let _dayReq = 0;
async function openDay(J, day, row) {
  const host = document.getElementById("crxDay");
  if (!host || !day) return;
  const n = ++_dayReq;
  host.hidden = false;
  host.innerHTML = `<p class="crx-sub">Loading ${escapeHtml(fmtDate(day))}…</p>`;
  let D;
  try {
    D = await portalApi(`/crew-portal/job/${encodeURIComponent(J.id)}/day/${day}${row ? `?row=${encodeURIComponent(row)}` : ""}`);
  } catch (e) {
    if (handleAuthError(e)) return;
    D = { error: e.message || String(e) };
  }
  if (n !== _dayReq) return;           // a later tap won
  host.innerHTML = dayPanelHtml(D);
  host.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

/** One filed form, read-only: the answers grouped by the form's sections. */
async function openSubmission(qboId, subId) {
  let sub, data = null;
  try {
    sub = await portalApi(`/crew-portal/submission/${encodeURIComponent(subId)}`);
    try { data = await loadTemplates(qboId); } catch (_) { data = null; }
  } catch (e) {
    if (handleAuthError(e)) return;
    alert(`Couldn't open the form: ${e.message || e}`);
    return;
  }
  const tpl = (data?.templates || []).find((t) => t.code === sub.code) || null;
  const ans = sub.answers || {};
  const used = new Set();
  const isDocs = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => (x && typeof x === "object" && x.document_id != null) || typeof x === "number");
  const val = (q, v) => {
    if (isDocs(v)) return `<div class="crx-subfiles">${v.map((x) => {
      const id = typeof x === "number" ? x : x.document_id;
      const nm = typeof x === "object" && x.filename ? x.filename : `File ${id}`;
      return `<button type="button" class="crx-btn2" data-subfile="${escapeHtml(String(id))}" data-subname="${escapeHtml(nm)}">${escapeHtml(nm)}</button>`;
    }).join("")}</div>`;
    const sv = Array.isArray(v) ? v.join(", ") : String(v ?? "");
    if (q && q.type === "yes_no") return `<span class="crx-chip ${q.red_flag_on && sv.toLowerCase() === q.red_flag_on ? "crx-bad" : "crx-q"}">${escapeHtml(sv.toUpperCase())}</span>`;
    return `<div class="crx-subv">${escapeHtml(sv) || "—"}</div>`;
  };
  const row = (q, v, depth) => `<div class="crx-subq" style="padding-left:${depth * 14}px"><small>${escapeHtml(q.label || q.key)}</small>${val(q, v)}</div>`;
  let body = "";
  for (const sec of tpl?.definition?.sections || []) {
    let rows = "";
    const walk = (qs, depth) => {
      for (const q of qs || []) {
        if (q.key in ans) { rows += row(q, ans[q.key], depth); used.add(q.key); }
        if (q.branches) { walk(q.branches.yes, depth + 1); walk(q.branches.no, depth + 1); }
      }
    };
    walk(sec.questions, 0);
    if (rows) body += `<div class="crx-fsec"><div class="crx-fh">${escapeHtml(sec.title)}</div>${rows}</div>`;
  }
  const left = Object.keys(ans).filter((k) => !used.has(k) && !k.startsWith("_"));
  if (left.length) body += `<div class="crx-fsec"><div class="crx-fh">Other answers</div>${left.map((k) => row({ key: k, label: k }, ans[k], 0)).join("")}</div>`;
  if (!body) body = `<p class="crx-sub">No answers recorded.</p>`;
  const proj = data?.project || { qbo_id: qboId, name: C.job?.[qboId]?.name || "" };
  renderShell(`
    ${sessionBanner()}
    <button type="button" id="ffBackProj" class="ff-btn2 mb-3">← ${escapeHtml(backLabel(proj))}</button>
    <div class="ff-card">
      <div class="ff-banner mb-3">Filed form: view only</div>
      <div class="ff-h1">${escapeHtml(sub.title)}</div>
      <div class="ff-hint mb-2">${escapeHtml([proj.name, sub.report_date ? `for ${fmtDate(sub.report_date)}` : "", sub.who].filter(Boolean).join(" · "))}${sub.late ? ` · <span class="crx-chip crx-warn">Filed late, ${escapeHtml(fmtDate(String(sub.at).slice(0, 10)))}</span>` : ""}</div>
      ${sub.red_flag ? `<div class="ff-flag mb-2">⚠️ Red flag${sub.red_flag_reason ? `<div class="ff-hint mt-1" style="color:#991b1b">${escapeHtml(sub.red_flag_reason)}</div>` : ""}</div>` : ""}
      ${body}
    </div>`);
  bindSwitch();
  window.scrollTo({ top: 0 });
  document.getElementById("ffBackProj")?.addEventListener("click", () => openProject(qboId));
  document.querySelectorAll("[data-subfile]").forEach((b) => b.addEventListener("click", async () => {
    const w = window.open("", "_blank");
    try {
      const blob = await formFileBlob(qboId, b.dataset.subfile);
      const url = URL.createObjectURL(blob);
      if (w) w.location.href = url; else location.href = url;
    } catch (e) { if (w) w.close(); alert(e.message || String(e)); }
  }));
}

/** Fill (or view) one form: fetch the job's templates, open the renderer.
 *  opts.day: fill it in for that (past) day: the Work days panel's "Fill it in now". */
async function openForm(qboId, code, row, from, opts = {}) {
  _state.from = from;
  let data;
  try { data = await loadTemplates(qboId); }
  catch (e) {
    if (handleAuthError(e)) return;
    alert(`Couldn't open the form: ${e.message || e}`);
    return;
  }
  const tpl = (data.templates || []).find((x) => x.code === code);
  if (!tpl) { alert("That form isn't available on this job any more."); return; }
  const J = C.job?.[qboId];
  const dj = C.dash?.jobs?.find((j) => j.id === qboId);
  const readOnly = J ? J.read_only : dj ? false : !!(C.dash?.past || []).find((p) => p.id === qboId);
  const f = (J?.forms || dj?.forms || []).find((x) => x.code === code && String(x.row ?? "") === String(row ?? ""));
  const rowN = row !== undefined && row !== "" ? Number(row) : null;
  window.scrollTo({ top: 0 });
  renderForm(data, tpl, readOnly, { row: rowN, line: f?.line || null, day: opts.day || null });
}

// ── Crew Documents (the "10 Crew Documents" folder, read-only) ──────────────
async function loadCrewDocuments(qboId) {
  const host = document.getElementById("ffDocs");
  if (!host) return;
  try {
    const d = await portalApi(`/crew-portal/documents?project_qbo_id=${encodeURIComponent(qboId)}`);
    const files = d.files || [];
    if (!files.length) {
      host.innerHTML = `<div class="ff-note">No documents shared yet — your PM can add them.</div>`;
      return;
    }
    host.innerHTML = files.map((f) => `
      <a class="ff-doc mb-2" href="${escapeHtml(f.url)}" target="_blank" rel="noopener">
        <div style="min-width:0;flex:1">
          <div class="ff-label" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(f.filename || "Document")}</div>
          <div class="ff-hint">${escapeHtml(fmtSize(f.size))}${f.uploaded_at ? ` · ${escapeHtml(String(f.uploaded_at).slice(0, 10))}` : ""}</div>
        </div>
        <span style="color:rgba(0,0,0,.35);font-size:16px;flex:none">↗</span>
      </a>`).join("");
  } catch (e) {
    host.innerHTML = `<div class="ff-err">Couldn't load documents: ${escapeHtml(e.message || String(e))}</div>`;
  }
}

// ── Receipts (Crew Portal step 4) ────────────────────────────────────────────
// The crew sees ONLY their own crew's submitted receipts (server-scoped); in
// pmview the PM sees every row. Status chips follow the office flow:
// uploaded (submitted) → reconciled (PM checked it) → allocated (in QBO).
const RC_CATS = [
  ["travel", "Travel"],
  ["materials", "Materials"],
  ["propane_fuel", "Propane / Fuel"],
  ["lodging", "Lodging"],
  ["lifts", "Lift rental"],
  ["rentals", "Other rental"],
  ["other", "Other"],
];
const RC_CAT_LABEL = Object.fromEntries(RC_CATS);

function rcStatusHtml(s) {
  switch (s) {
    case "reconciled": return `<span style="color:#1e40af;font-weight:800">reconciled ✓</span>`;
    case "allocated":  return `<span style="color:#059669;font-weight:800">recorded ✓</span>`;
    default:           return `<span style="color:#b45309;font-weight:800">submitted</span>`;
  }
}

function fmtMoneyRc(v) {
  const n = Number(v || 0);
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function loadCrewReceipts(qboId) {
  const host = document.getElementById("ffReceipts");
  if (!host) return;
  try {
    const d = await portalApi(`/receipts?project_qbo_id=${encodeURIComponent(qboId)}`);
    const items = d.receipts || [];
    if (!items.length) {
      host.innerHTML = `<div class="ff-note">No receipts yet${isPmView() ? "" : " from your crew"}.</div>`;
      return;
    }
    host.innerHTML = items.map((r) => {
      const isImg = (r.content_type || "").startsWith("image/");
      const thumb = r.file_url && isImg
        ? `<img class="ff-rc-thumb" src="${escapeHtml(r.file_url)}" alt="" loading="lazy" />`
        : `<span class="ff-rc-thumb" style="display:inline-flex;align-items:center;justify-content:center;font-size:18px">🧾</span>`;
      const flag = r.charged_back
        ? ` · <span style="color:#b91c1c;font-weight:800" title="Charge back to the customer — PM flagged for a change order">⚑ charge back</span>`
        : "";
      const inner = `
        ${thumb}
        <div style="min-width:0;flex:1">
          <div class="ff-label">${r.amount != null ? fmtMoneyRc(r.amount) : "No amount"} · ${escapeHtml(RC_CAT_LABEL[r.category] || r.category)}</div>
          <div class="ff-hint" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(r.vendor || "")}${r.receipt_date ? `${r.vendor ? " · " : ""}${escapeHtml(fmtDate(r.receipt_date) || r.receipt_date)}` : ""}</div>
          <div class="ff-hint">${rcStatusHtml(r.status)}${flag}</div>
        </div>`;
      return r.file_url
        ? `<a class="ff-rc-row mb-2" href="${escapeHtml(r.file_url)}" target="_blank" rel="noopener">${inner}<span style="color:rgba(0,0,0,.35);font-size:16px;flex:none">↗</span></a>`
        : `<div class="ff-rc-row mb-2">${inner}</div>`;
    }).join("");
  } catch (e) {
    if (handleAuthError(e)) return;
    host.innerHTML = `<div class="ff-err">Couldn't load receipts: ${escapeHtml(e.message || String(e))}</div>`;
  }
}

// Add-receipt screen: photo/camera or PDF, then amount, category, vendor,
// date (defaults today), the charge-back question, optional note.
function renderReceiptForm(data) {
  const proj = data.project;
  const qbo = String(proj.qbo_id);
  const _now = new Date();   // device-LOCAL date
  const todayIso = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, "0")}-${String(_now.getDate()).padStart(2, "0")}`;

  renderShell(`
    ${sessionBanner()}
    <button type="button" id="ffBackProj" class="ff-btn2 mb-3">← ${escapeHtml(proj.name || "Project")}</button>
    <div class="ff-card">
      <div class="ff-h1">Add receipt</div>
      <div class="ff-hint mb-3">${escapeHtml(proj.name || "")}</div>

      <div class="ff-q" data-q="rc_file">
        <div class="ff-label mb-1">Receipt photo or PDF</div>
        <div class="ff-dropzone" id="ffRcDrop">
          <button type="button" class="ff-filebtn" id="ffRcCamBtn">📷 Take a photo</button>
          <button type="button" class="ff-filebtn" id="ffRcPick">📁 Choose a file</button>
          <div class="ff-hint" style="text-align:center;margin-top:6px">…or drag &amp; drop the file here</div>
        </div>
        <input type="file" id="ffRcCam" accept="image/*" capture="environment" style="display:none" />
        <input type="file" id="ffRcFile" accept="image/*,application/pdf" style="display:none" />
        <div id="ffRcFileInfo"></div>
      </div>

      <div class="ff-q" data-q="rc_amount">
        <div class="ff-label mb-1">Amount ($)</div>
        <input type="number" id="ffRcAmount" class="ff-input" inputmode="decimal" step="0.01" min="0" placeholder="0.00" />
      </div>

      <div class="ff-q" data-q="rc_cat">
        <div class="ff-label mb-1">Category</div>
        <select id="ffRcCat" class="ff-select">
          ${RC_CATS.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}
        </select>
      </div>

      <div class="ff-q">
        <div class="ff-label mb-1">Vendor</div>
        <input type="text" id="ffRcVendor" class="ff-input" placeholder="Where you bought it" />
      </div>

      <div class="ff-q">
        <div class="ff-label mb-1">Receipt date</div>
        <input type="date" id="ffRcDate" class="ff-input" value="${todayIso}" max="${todayIso}" />
      </div>

      <div class="ff-q" data-q="rc_cb">
        <div class="ff-label mb-1">Should this be charged back to the customer?</div>
        <div class="ff-hint" style="margin-bottom:8px">If yes, the OPI PM is flagged for a change order.</div>
        <div class="ff-yn">
          <button type="button" data-rc-cb="yes">Yes</button>
          <button type="button" data-rc-cb="no">No</button>
        </div>
      </div>

      <div class="ff-q">
        <div class="ff-label mb-1">Note (optional)</div>
        <textarea id="ffRcNote" class="ff-textarea" rows="2" maxlength="500"></textarea>
      </div>

      <div id="ffRcMsg" style="min-height:22px"></div>
      <button type="button" class="ff-btn mt-2" id="ffRcSubmit">Submit receipt</button>
    </div>`);

  bindSwitch();
  document.getElementById("ffBackProj")?.addEventListener("click", () => openProject(qbo));

  // Receipt file: camera capture, file picker, or drag & drop — one slot.
  let pickedFile = null;
  const fileInput = document.getElementById("ffRcFile");
  const camInput = document.getElementById("ffRcCam");
  const setPicked = (f) => {
    const info = document.getElementById("ffRcFileInfo");
    if (!f) return;
    const okType = (f.type || "").startsWith("image/") || f.type === "application/pdf";
    if (!okType) { info.innerHTML = `<div class="ff-err mt-1">"${escapeHtml(f.name)}" isn't a photo or PDF — receipts must be an image or PDF.</div>`; return; }
    if (f.size > 100 * 1024 * 1024) { info.innerHTML = `<div class="ff-err mt-1">"${escapeHtml(f.name)}" is over the 100 MB limit.</div>`; return; }
    pickedFile = f;
    info.innerHTML = `<div class="ff-file"><span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(f.name)}</span><span class="ff-hint" style="flex:none">${escapeHtml(fmtSize(f.size))}</span></div>`;
  };
  document.getElementById("ffRcPick").addEventListener("click", () => fileInput.click());
  document.getElementById("ffRcCamBtn").addEventListener("click", () => camInput.click());
  fileInput.addEventListener("change", () => setPicked(fileInput.files?.[0]));
  camInput.addEventListener("change", () => setPicked(camInput.files?.[0]));
  const rcDrop = document.getElementById("ffRcDrop");
  rcDrop.addEventListener("dragover", (e) => { e.preventDefault(); rcDrop.classList.add("drag"); });
  rcDrop.addEventListener("dragleave", (e) => { if (!rcDrop.contains(e.relatedTarget)) rcDrop.classList.remove("drag"); });
  rcDrop.addEventListener("drop", (e) => {
    e.preventDefault();
    rcDrop.classList.remove("drag");
    setPicked(e.dataTransfer?.files?.[0]);
  });

  let chargedBack = null;   // requires an explicit Yes/No
  document.querySelectorAll("[data-rc-cb]").forEach((b) => b.addEventListener("click", () => {
    chargedBack = b.getAttribute("data-rc-cb") === "yes";
    document.querySelectorAll("[data-rc-cb]").forEach((x) => x.classList.toggle("on", x === b));
  }));

  document.getElementById("ffRcSubmit").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const msg = document.getElementById("ffRcMsg");
    msg.innerHTML = "";
    document.querySelectorAll(".ff-q").forEach((el) => el.classList.remove("ff-missing"));

    const file = pickedFile;
    const amountRaw = document.getElementById("ffRcAmount").value.trim();
    const amount = Number(amountRaw);
    const category = document.getElementById("ffRcCat").value;
    const missing = [];
    if (!file) missing.push("rc_file");
    if (!amountRaw || !(amount > 0)) missing.push("rc_amount");
    if (chargedBack === null) missing.push("rc_cb");
    if (missing.length) {
      missing.forEach((k) => document.querySelector(`[data-q="${k}"]`)?.classList.add("ff-missing"));
      msg.innerHTML = `<div class="ff-err">Fill in the parts marked in red.</div>`;
      document.querySelector(".ff-missing")?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }

    btn.disabled = true; btn.textContent = "Uploading…";
    try {
      const up = await receiptUpload(qbo, category, file, (pct) => {
        btn.textContent = `Uploading… ${pct}%`;
      });
      btn.textContent = "Saving…";
      const res = await portalApi("/receipts", {
        method: "POST",
        body: JSON.stringify({
          project_qbo_id: qbo,
          document_id: up.document_id,
          amount,
          category,
          vendor: document.getElementById("ffRcVendor").value.trim() || null,
          receipt_date: document.getElementById("ffRcDate").value || null,
          charged_back: chargedBack,
          notes: document.getElementById("ffRcNote").value.trim() || null,
        }),
      });
      renderReceiptSuccess(data, res);
    } catch (err) {
      btn.disabled = false; btn.textContent = "Submit receipt";
      if (handleAuthError(err)) return;
      msg.innerHTML = `<div class="ff-err">Couldn't submit the receipt: ${escapeHtml(err.message || String(err))}</div>`;
    }
  });
}

function renderReceiptSuccess(data, res) {
  const flag = res?.charged_back
    ? `<div class="ff-flag mt-3">⚑ Marked "charge back to customer" — the OPI PM has been flagged for a change order.</div>`
    : "";
  renderShell(`
    ${sessionBanner()}
    <div class="ff-card" style="text-align:center">
      <div style="font-size:44px;line-height:1;margin:8px 0 10px">🧾</div>
      <div class="ff-h1 mb-1">Receipt submitted</div>
      <div class="ff-muted" style="font-size:14px">${escapeHtml(data.project?.name || "")}</div>
      ${flag}
      <div style="display:grid;gap:10px;margin-top:18px">
        <button type="button" id="ffRcDone1" class="ff-btn">Add another receipt</button>
        <button type="button" id="ffRcDone2" class="ff-btn2">Back to ${escapeHtml(data.project?.name || "project")}</button>
      </div>
    </div>`);
  bindSwitch();
  document.getElementById("ffRcDone1")?.addEventListener("click", () => renderReceiptForm(data));
  document.getElementById("ffRcDone2")?.addEventListener("click", () => openProject(data.project.qbo_id));
}

// ── form filling ─────────────────────────────────────────────────────────────
// Answer conventions (also what the PM review UI expects):
//   yes_no                    -> "yes" | "no"
//   text/textarea/number/select-> string
//   video/photos/media        -> [{document_id, filename}]
// The section/question rendering + branch logic live in the SHARED renderer
// (utils/form-render.js) — the same module the PM's form preview uses, so the
// preview always matches what the crew sees here.
function renderForm(data, tpl, readOnly, opts = {}) {
  const proj = data.project;
  const qbo = String(proj.qbo_id);
  const code = tpl.code;
  // Daily Update: one per crew LINE per day (forms/daily.py). The line picked on
  // the dashboard/job travels as crew_row_id; drafts are kept per line too.
  const row = code === "daily_update" && opts.row != null && !Number.isNaN(opts.row) ? opts.row : null;
  const lineBit = row != null && opts.line ? ` · ${escapeHtml(opts.line)}` : "";

  // Past (completed) project: the form renders view-only — inputs disabled,
  // no submit/upload, no drafts. (Submitted answers are NOT shown here; the
  // card's status/counts cover that.)
  if (readOnly) {
    const ro = createFormRenderer(tpl, { answers: {}, preview: true });
    renderShell(`
      ${sessionBanner()}
      <button type="button" id="ffBackProj" class="ff-btn2 mb-3">← ${escapeHtml(backLabel(proj))}</button>
      <div class="ff-card">
        <div class="ff-banner mb-3">Project completed — view only</div>
        <div class="ff-h1">${escapeHtml(tpl.title)}</div>
        <div class="ff-hint mb-3">${escapeHtml(proj.name || "")}</div>
        <div class="ff-preview" id="ffRoBody">${ro.html() || `<div class="ff-note">This form has no sections.</div>`}</div>
      </div>`);
    bindSwitch();
    document.getElementById("ffBackProj")?.addEventListener("click", () => backTo(qbo));
    const roHost = document.getElementById("ffRoBody");
    if (roHost) {
      ro.attach(roHost);   // yes/no stays tappable to explore branches
      fillDrawingThumbs(roHost, tpl.drawings, (id) => drawingBlob(qbo, id));
      roHost.addEventListener("click", (e) => {
        const b = e.target.closest("[data-dw-open]");
        const d = b && (tpl.drawings || []).find((x) => String(x.id) === b.getAttribute("data-dw-open"));
        if (d) openMarkupViewer({ title: d.filename, filename: d.filename, contentType: d.content_type,
                                  loadBlob: () => drawingBlob(qbo, d.id) });
      });
    }
    return;
  }
  // A back-dated fill-in (opts.day) keeps its own draft, apart from today's.
  const dk = opts.day ? `${row ?? ""}@${opts.day}` : row;
  const draft = loadDraft(qbo, code, dk);
  const answers = (draft && draft.answers) || {};
  const uploadsInFlight = new Set();

  const persist = () => saveDraft(qbo, code, answers, dk);

  const renderer = createFormRenderer(tpl, {
    answers,
    onChange: persist,
    onFiles: (key, files) => handleFiles(key, files),
  });

  // Recurring (daily-type) forms: optional "For date" so a missed day can be
  // backfilled (report_date, C2). Defaults to today; capped at today; never
  // before the project window start.
  const _now = new Date();   // device-LOCAL date (toISOString would be UTC)
  const todayIso = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, "0")}-${String(_now.getDate()).padStart(2, "0")}`;
  const isRecurring = RECURRING.has(tpl.cadence);
  // Backfill window: project start → today. A project that hasn't started yet
  // has no earlier days to fill in, so the date stays on today.
  const startIso = proj.start_date ? String(proj.start_date).slice(0, 10) : "";
  const notStarted = !!startIso && startIso > todayIso;
  const fmtUS = (iso) => { const [y, m, d] = iso.split("-"); return `${Number(m)}/${Number(d)}/${y}`; };
  // 12/7: opened from a missed day on the Work days calendar: that day, not today.
  const forDay = isRecurring && opts.day && opts.day < todayIso && !notStarted && (!startIso || opts.day >= startIso) ? opts.day : null;
  const datePicker = !isRecurring ? "" : `
    <div class="ff-q" style="margin-top:14px">
      <div class="ff-label mb-1">For date</div>
      <div class="ff-hint" style="margin-bottom:6px">${notStarted
        ? `This project starts ${escapeHtml(fmtUS(startIso))}, so this update is for today.`
        : forDay ? `For the day you missed. Your PM sees it was filled in late.`
        : `Filling this in for an earlier day? Pick that day — otherwise leave today.`}${tpl.off_today && !forDay ? " Today is an off day for this form." : ""}</div>
      <input type="date" id="ffReportDate" class="ff-input" value="${forDay || todayIso}" max="${todayIso}"
             ${notStarted ? "disabled" : (startIso ? `min="${escapeHtml(startIso)}"` : "")} />
    </div>${code === "daily_update" && row == null ? `<div id="ffCrewPick"></div>` : ""}`;

  renderShell(`
    ${sessionBanner()}
    <button type="button" id="ffBackProj" class="ff-btn2 mb-3">← ${escapeHtml(backLabel(proj))}</button>
    <div class="ff-card">
      <div class="ff-h1">${escapeHtml(tpl.title)}${lineBit}</div>
      <div class="ff-hint">${escapeHtml(proj.name || "")} · answers save on this phone until you submit</div>
      ${datePicker}
      <form id="ffForm">
        ${renderer.html()}
        <div id="ffSubmitMsg" class="mt-3"></div>
        <button class="ff-btn mt-3" type="submit" id="ffSubmitBtn">Submit ${escapeHtml(FORM_SHORT[code] || "form")}</button>
      </form>
    </div>`);

  bindSwitch();
  document.getElementById("ffBackProj")?.addEventListener("click", () => backTo(qbo));
  // 12/6: a Daily Update is per crew line. Opened without a line (e.g. the PM
  // filing for a crew), ask which crew when more than one works that day.
  const crewPick = document.getElementById("ffCrewPick");
  const loadCrews = async () => {
    if (!crewPick) return;
    const day = document.getElementById("ffReportDate")?.value || todayIso;
    let d = null;
    try { d = await portalApi(`/forms/day?project_qbo_id=${encodeURIComponent(qbo)}&day=${day}`); } catch (_) { d = null; }
    const ls = (d && d.lines) || [];
    crewPick.innerHTML = ls.length > 1 ? `<div class="ff-q" style="margin-top:14px"><div class="ff-label mb-1">Which crew is this for?</div>
      <div class="ff-hint" style="margin-bottom:6px">${ls.length} crews work this day; each crew files its own Daily Update.</div>
      <select id="ffCrewRow" class="ff-input"><option value="">Pick the crew…</option>${ls.map((l) => `<option value="${l.row}">${escapeHtml([l.company, l.lead, l.slot].filter(Boolean).join(" · "))}${l.daily && l.daily.length ? " (already filed)" : ""}</option>`).join("")}</select></div>` : "";
  };
  loadCrews();
  document.getElementById("ffReportDate")?.addEventListener("change", loadCrews);
  const form = document.getElementById("ffForm");

  async function handleFiles(key, files) {
    const list = [...files];
    if (!list.length) return;
    uploadsInFlight.add(key);
    const btn = document.getElementById("ffSubmitBtn");
    if (btn) btn.disabled = true;
    for (const file of list) {
      const progId = `p_${Math.random().toString(36).slice(2, 8)}`;
      renderer.setFileProgress(key, `
        <div class="ff-file">
          <svg class="animate-spin" style="width:16px;height:16px;flex:none" viewBox="0 0 24 24" fill="none" stroke="#2563eb" stroke-width="3"><path d="M12 2a10 10 0 0 1 10 10"/></svg>
          <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(file.name)}</span>
          <div class="ff-prog"><div id="${progId}"></div></div>
        </div>`);
      try {
        const res = await crewUpload(qbo, code, file, (pct) => {
          const bar = document.getElementById(progId);
          if (bar) bar.style.width = pct + "%";
        });
        const cur = Array.isArray(answers[key]) ? answers[key] : [];
        answers[key] = [...cur, { document_id: res.document_id, filename: res.filename || file.name }];
        persist();
        renderer.redrawFiles(key);
        renderer.setFileProgress(key, "");
      } catch (err) {
        if (handleAuthError(err)) return;
        renderer.setFileProgress(key, `<div class="ff-err mt-1">Upload of ${escapeHtml(file.name)} failed: ${escapeHtml(err.message || String(err))}. Try again.</div>`);
        break; // stop the batch; the crew retries when they have signal
      }
    }
    uploadsInFlight.delete(key);
    if (btn && uploadsInFlight.size === 0) btn.disabled = false;
  }

  const refreshFiles = (key) => {
    renderer.redrawFiles(key);
    fillMarkedThumbs(form, (id) => formFileBlob(qbo, id));
  };
  const discardFile = async (docId) => {
    try { await portalApi(`/forms/file/${docId}?project_qbo_id=${encodeURIComponent(qbo)}`, { method: "DELETE" }); }
    catch (_) { /* already submitted or gone — the answer list still updates */ }
  };

  // Open a drawing in the highlighter. editIdx = re-open a saved marked copy:
  // its marks come back editable; Save replaces that copy (old file discarded).
  // Without a source drawing (no longer attached) the saved image itself is
  // the base and new marks go on top.
  function openDrawing(key, d, editIdx = null) {
    const prev = editIdx != null ? (answers[key] || [])[editIdx] : null;
    const baseFromSaved = prev && (!d || !prev.markup);
    openMarkupViewer({
      title: baseFromSaved ? prev.filename : d.filename,
      filename: baseFromSaved ? prev.filename : d.filename,
      contentType: baseFromSaved ? "image/png" : d.content_type,
      loadBlob: () => (baseFromSaved ? formFileBlob(qbo, prev.document_id) : drawingBlob(qbo, d.id)),
      initialMarkup: baseFromSaved ? null : (prev?.markup || null),
      onSave: async (blob, fname, markup) => {
        uploadsInFlight.add(key);
        const btn = document.getElementById("ffSubmitBtn");
        if (btn) btn.disabled = true;
        try {
          const file = new File([blob], fname, { type: "image/png" });
          const res = await crewUpload(qbo, code, file, null, key);
          const item = { document_id: res.document_id, filename: res.filename || fname,
                         source_document_id: prev ? prev.source_document_id : d.id,
                         markup: baseFromSaved ? null : markup };
          const cur = Array.isArray(answers[key]) ? [...answers[key]] : [];
          if (prev && cur[editIdx] === prev) { cur[editIdx] = item; discardFile(prev.document_id); }
          else cur.push(item);
          answers[key] = cur;
          persist();
          refreshFiles(key);
        } catch (err) {
          if (handleAuthError(err)) throw err;
          throw new Error(err.message || String(err));
        } finally {
          uploadsInFlight.delete(key);
          if (btn && uploadsInFlight.size === 0) btn.disabled = false;
        }
      },
    });
  }

  // Remove-file is delegated (rows re-render).
  form.addEventListener("click", (e) => {
    const dwOpen = e.target.closest("[data-dw-open]");
    if (dwOpen) {
      const d = (tpl.drawings || []).find((x) => String(x.id) === dwOpen.getAttribute("data-dw-open"));
      if (d) openDrawing(dwOpen.getAttribute("data-dw-q"), d);
      return;
    }
    const mk = e.target.closest("[data-mk-open]");
    if (mk) {
      const key = mk.getAttribute("data-mk-open");
      const idx = Number(mk.getAttribute("data-idx"));
      const item = (answers[key] || [])[idx];
      if (!item) return;
      const d = (tpl.drawings || []).find((x) => x.id === item.source_document_id) || null;
      openDrawing(key, d, idx);
      return;
    }
    const rm = e.target.closest("[data-rmfile]");
    if (!rm) return;
    const key = rm.getAttribute("data-rmfile");
    const idx = Number(rm.getAttribute("data-idx"));
    const cur = Array.isArray(answers[key]) ? answers[key] : [];
    const item = cur[idx];
    if (item && item.source_document_id != null) {
      if (!confirm("Remove this marked drawing? It will also be deleted from the project's Documents.")) return;
      discardFile(item.document_id);
    }
    answers[key] = cur.filter((_, i) => i !== idx);
    persist();
    refreshFiles(key);
  });

  // Bind controls + restore branch UIs for drafted yes/no answers.
  renderer.attach(form);
  fillDrawingThumbs(form, tpl.drawings, (id) => drawingBlob(qbo, id));
  fillMarkedThumbs(form, (id) => formFileBlob(qbo, id));

  form.onsubmit = async (e) => {
    e.preventDefault();
    const msg = document.getElementById("ffSubmitMsg");
    const btn = document.getElementById("ffSubmitBtn");
    if (uploadsInFlight.size) { msg.innerHTML = `<div class="ff-err">Wait for the upload to finish first.</div>`; return; }

    form.querySelectorAll(".ff-q").forEach((el) => el.classList.remove("ff-missing"));
    const active = renderer.activeQuestions();
    const missing = active.filter((q) => !renderer.isAnswered(q));
    if (missing.length) {
      missing.forEach((q) => form.querySelector(`[data-q="${CSS.escape(q.key)}"]`)?.classList.add("ff-missing"));
      msg.innerHTML = `<div class="ff-err">${missing.length} question${missing.length === 1 ? " still needs" : "s still need"} an answer — marked in red.</div>`;
      form.querySelector(".ff-missing")?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }

    // Submit only the answers that belong to enabled sections + taken branches
    // (drafts can hold stale values from a flipped yes/no).
    const activeKeys = new Set(active.map((q) => q.key));
    const clean = {};
    for (const k of Object.keys(answers)) if (activeKeys.has(k)) clean[k] = answers[k];

    const pickEl = document.getElementById("ffCrewRow");
    const pickedRow = pickEl && pickEl.value ? Number(pickEl.value) : null;
    if (pickEl && pickedRow == null) {
      msg.innerHTML = `<div class="ff-err">Pick which crew this Daily Update is for.</div>`;
      pickEl.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    btn.disabled = true; btn.textContent = "Submitting…"; msg.innerHTML = "";
    const reportDate = document.getElementById("ffReportDate")?.value || null;
    if (reportDate && (reportDate > todayIso || (!notStarted && startIso && reportDate < startIso))) {
      btn.disabled = false; btn.textContent = `Submit ${FORM_SHORT[code] || "form"}`;
      msg.innerHTML = `<div class="ff-err">Pick a date between ${escapeHtml(fmtUS(startIso || todayIso))} and today.</div>`;
      document.getElementById("ffReportDate")?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    try {
      const res = await portalApi("/forms/submit", {
        method: "POST",
        body: JSON.stringify({ project_qbo_id: qbo, form_code: code, answers: clean,
                               ...((row ?? pickedRow) != null ? { crew_row_id: row ?? pickedRow } : {}),
                               ...(reportDate && reportDate !== todayIso ? { report_date: reportDate } : {}) }),
      });
      clearDraft(qbo, code, dk);
      invalidate(qbo);
      renderSuccess(data, tpl, res);
    } catch (err) {
      btn.disabled = false; btn.textContent = `Submit ${FORM_SHORT[code] || "form"}`;
      if (handleAuthError(err)) return;
      msg.innerHTML = `<div class="ff-err">Couldn't submit — your answers are still saved on this phone. ${escapeHtml(err.message || String(err))}</div>`;
    }
  };
}

// ── success ──────────────────────────────────────────────────────────────────
function renderSuccess(data, tpl, res) {
  const flag = res?.red_flag
    ? `<div class="ff-flag mt-3">⚠️ The OPI PM has been flagged.${res.red_flag_reason ? `<div class="ff-hint mt-1" style="color:#991b1b">${escapeHtml(res.red_flag_reason)}</div>` : ""}</div>`
    : "";
  renderShell(`
    ${sessionBanner()}
    <div class="ff-card" style="text-align:center">
      <div style="font-size:44px;line-height:1;margin:8px 0 10px">✅</div>
      <div class="ff-h1 mb-1">${escapeHtml(FORM_SHORT[tpl.code] || tpl.title)} submitted</div>
      <div class="ff-muted" style="font-size:14px">${escapeHtml(data.project?.name || "")}</div>
      ${flag}
      <div style="display:grid;gap:10px;margin-top:18px">
        <button type="button" id="ffDone1" class="ff-btn">Back to ${escapeHtml(data.project?.name || "project")}</button>
        <button type="button" id="ffDone2" class="ff-btn2">${isPmView() ? "Back to PM Portal" : "Dashboard"}</button>
      </div>
    </div>`);
  bindSwitch();
  const qid = String(data.project?.qbo_id || "");
  document.getElementById("ffDone1")?.addEventListener("click", () => (isPmView() ? openProject(qid) : go(`#/field?p=${encodeURIComponent(qid)}`)));
  document.getElementById("ffDone2")?.addEventListener("click", () => {
    if (isPmView()) { location.hash = `#/pm/project/${encodeURIComponent(qid)}`; return; }
    go("#/field");
  });
}
