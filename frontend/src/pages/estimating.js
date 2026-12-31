// Estimating (new) — #/estimating. A one-page guided tool that walks an estimator
// from "RFQ email received" to "estimate delivered", one step at a time:
//
//   1 RFQ in          paste the email / add attachments → "Read it for me" (Claude),
//                     or type the values by hand
//   2 Customer & site customer + contact, site, travel, union → logs the RFQ on the
//                     Pipeline and opens the quote (the Pipeline's own start-quote path)
//   3 Scope           productivity lines (qty → days), equipment and site conditions
//   4 Crew & schedule crews, crew size, pace, labor-day override, trips, dates
//   5 Price review    price / OH&P / margin, standard vs aggressive, bundles, similar
//                     past jobs, profit targets
//   6 Deliver         the customer PDF (the Estimate page's editor + /pdf), then
//                     Save & send = file PDF + update Pipeline + lock (same three calls)
//
// A live price panel (right on desktop, bottom sheet on phones) shows price,
// margin and crew-days the whole way, with exception cards and similar past jobs.
// Prices come from the validated engine (see estimating-engine.js); this page never
// prices anything itself. The old Estimate page (#/estimate) stays as is.
//
//   #/estimating                 recent sessions + start
//   #/estimating/new[?estimate=] new session (optionally on an existing quote)
//   #/estimating/<id>            the guided session

import { api, getToken } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import { mountPdfEditor, buildPdfPayload, pdfModelTotal } from "../utils/pdf-editor.js";
import { STEPS, evaluateRules } from "./estimating-rules.js";
import { QUESTIONS, CUSTOMER_WORDING, questionState, openRequired } from "./estimating-questions.js";
import {
  loadQuote, computeQuote, syncAutoRows, buildPdfModel, syncMetrics,
  CATEGORY_SECTION, SECTION_CATEGORY, orderedSets, sharedLiftRows,
} from "./estimating-engine.js";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const num = (v) => Number(v) || 0;
const m$ = (v) => (v == null || !Number.isFinite(Number(v))) ? "—" : (Number(v) < 0 ? "-$" : "$") + Math.abs(Math.round(Number(v))).toLocaleString("en-US");
const d1 = (v) => (Math.round(num(v) * 10) / 10).toLocaleString("en-US");
const pctS = (v) => Number.isFinite(v) ? (v * 100).toFixed(1) + "%" : "—";
// Server timestamps are UTC without a zone; show them in the user's time.
const whenText = (v) => { if (!v) return ""; const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : String(v).replace(" ", "T") + "Z"); return isNaN(d) ? String(v) : d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); };
const errText = (e) => { let d = e?.message || String(e); try { const o = JSON.parse(d); if (o.detail) d = typeof o.detail === "string" ? o.detail : JSON.stringify(o.detail); } catch (_) { /* plain */ } return d; };
const US_STATES = ["AL","AK","AZ","AR","CA","CO","CT","DE","FL","GA","HI","ID","IL","IN","IA","KS","KY","LA","ME","MD","MA","MI","MN","MS","MO","MT","NE","NV","NH","NJ","NM","NY","NC","ND","OH","OK","OR","PA","RI","SC","SD","TN","TX","UT","VT","VA","WA","WV","WI","WY"];
const WORK = [["new_install", "New install"], ["removal", "Removal"], ["relocation", "Relocation"], ["reconfiguration", "Reconfiguration"], ["repair", "Repair"]];
const YNU = [["yes", "Yes"], ["no", "No"], ["unknown", "?"]];

// ── page state (one guided session at a time) ────────────────────────────────
let W = null;

export async function estimatingPage(routeFn) {
  const hash = location.hash;
  if (hash.startsWith("#/estimating/new")) {
    const est = (hash.match(/[?&]estimate=(\d+)/) || [])[1];
    setShell({ title: "Estimating (new)", subtitle: "", bodyHtml: `<div class="card p-5 text-sm text-black/55">Starting…</div>`, routeFn });
    try {
      const r = await api("/estimating/sessions", { method: "POST", body: JSON.stringify(est ? { estimate_id: Number(est) } : {}) });
      location.replace(`#/estimating/${r.session.id}`);
    } catch (e) {
      $("#pageBody").innerHTML = `<div class="card p-5 text-sm text-red-600">Couldn't start: ${esc(errText(e))}</div>`;
    }
    return;
  }
  const m = hash.match(/^#\/estimating\/(\d+)/);
  if (m) return openSession(routeFn, Number(m[1]));
  return homePage(routeFn);
}

// ── Home: recent sessions + start ────────────────────────────────────────────
async function homePage(routeFn) {
  setShell({ title: "Estimating (new)", subtitle: "From the RFQ email to a sent quote, one step at a time", routeFn,
    bodyHtml: `<div class="etx-home"><div class="card p-5 text-sm text-black/55">Loading…</div></div>` });
  let sessions = [], status = { claude_ready: false };
  try {
    [{ sessions }, status] = await Promise.all([api("/estimating/sessions"), api("/estimating/status").catch(() => status)]);
  } catch (e) {
    $(".etx-home").innerHTML = `<div class="card p-5 text-sm text-red-600">${esc(errText(e))}</div>`;
    return;
  }
  const stepName = (n) => (STEPS[(n || 1) - 1] || STEPS[0]).title;
  const rows = sessions.map(s => `
    <tr data-open="${s.id}" tabindex="0">
      <td><b>${esc(s.title || s.data?.f?.project_title || "Untitled RFQ")}</b><div class="etx-mut">${esc(s.customer_name || s.data?.f?.customer_name || "No customer yet")}</div></td>
      <td>${s.quote_number ? "#" + esc(s.quote_number) : "<span class='etx-mut'>—</span>"}</td>
      <td>${s.locked || s.opp_status === "sent" ? `<span class="etx-chip good">Sent</span>` : `<span class="etx-chip quiet">Step ${s.step} · ${esc(stepName(s.step))}</span>`}</td>
      <td class="etx-num">${s.contract_value ? m$(s.contract_value) : "<span class='etx-mut'>—</span>"}</td>
      <td class="etx-mut">${esc(whenText(s.updated_at))}${s.created_by ? "<br>" + esc(s.created_by) : ""}</td>
      <td>${s.locked || ["sent", "won", "lost", "declined"].includes(s.opp_status) ? "" : `<button type="button" class="etx-link" data-delsess="${s.id}" data-name="${esc(s.title || "Untitled RFQ")}" data-q="${esc(s.quote_number || "")}">Delete</button>`}</td>
    </tr>`).join("");
  $(".etx-home").innerHTML = `
    <div class="etx-hero card">
      <div>
        <div class="etx-k">New RFQ</div>
        <h2>Got an RFQ? Start here.</h2>
        <p>Paste the email or drop the attachments and ${status.claude_ready ? "Claude reads them for you" : "type the values in"}, then walk through customer, scope, crew and price to a PDF that's filed and on the Pipeline. Prices come from the same engine as the Estimate page.</p>
        <div class="etx-hero-act">
          <a href="#/estimating/new" class="btn-primary etx-big">Start a new estimate</a>
          <span class="etx-mut">${status.claude_ready ? "Claude is set up" : "Claude isn't set up on this server yet; typing works"}</span>
        </div>
      </div>
      <form class="etx-open" data-open-form>
        <div class="etx-k">Open an existing quote</div>
        <div class="etx-row"><input class="input" name="q" placeholder="Quote # or app estimate id" inputmode="numeric"><button class="pd-btn" type="submit">Open</button></div>
        <div class="etx-mut" data-open-msg>Opens it in the guided view; the Estimate page still works.</div>
      </form>
    </div>
    <div class="card etx-list">
      <div class="etx-hd"><h2>Recent</h2><span class="etx-mut">${sessions.length} session${sessions.length === 1 ? "" : "s"}</span></div>
      ${sessions.length ? `<div class="etx-tablewrap"><table class="etx-table"><thead><tr><th>Job</th><th>Quote</th><th>Where</th><th class="etx-num">Value</th><th>Updated</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
        : `<div class="etx-empty">Nothing yet. Start one above.</div>`}
    </div>`;
  $$("[data-open]").forEach(tr => {
    const go = () => { location.hash = `#/estimating/${tr.getAttribute("data-open")}`; };
    tr.addEventListener("click", go);
    tr.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target === tr) go(); });
  });
  $$("[data-delsess]").forEach(b => b.addEventListener("click", async (e) => {
    e.stopPropagation();
    const q = b.getAttribute("data-q");
    if (!confirm(`Delete "${b.getAttribute("data-name")}"?${q ? `\n\nQuote #${q} comes off the Pipeline too. Its number isn't used again.` : ""}`)) return;
    b.disabled = true;
    try { await api(`/estimating/sessions/${b.getAttribute("data-delsess")}`, { method: "DELETE" }); homePage(routeFn); }
    catch (err) { b.disabled = false; alert(errText(err)); }
  }));
  $("[data-open-form]").addEventListener("submit", async (e) => {
    e.preventDefault();
    const v = String(new FormData(e.target).get("q") || "").trim();
    const msg = $("[data-open-msg]");
    if (!v) return;
    msg.textContent = "Looking…";
    try {
      const list = await api("/estimates/quoting-list");
      const hit = (list || []).find(x => String(x.quote_number || "") === v) || (list || []).find(x => String(x.id) === v);
      if (!hit) { msg.textContent = `No in-app quote ${v}. (Older quotes that only live in QuickBooks can't be opened here.)`; return; }
      location.hash = `#/estimating/new?estimate=${hit.id}`;
    } catch (err) { msg.textContent = errText(err); }
  });
}

// ── The guided session ───────────────────────────────────────────────────────
async function openSession(routeFn, sid) {
  setShell({ title: "Estimating (new)", subtitle: "", routeFn, bodyHtml: `
    <div class="etx" id="etx">
      <div class="etx-top">
        <a href="#/estimating" class="etx-back">← All estimates</a>
        <div class="etx-ttl" id="etxTtl"></div>
        <div class="etx-top-r"><span id="etxSaved" class="etx-saved"></span><span id="etxLinks"></span></div>
      </div>
      <div class="etx-grid">
        <nav class="etx-rail" id="etxRail" aria-label="Steps"></nav>
        <section class="etx-main">
          <div id="etxLock"></div>
          <div class="card etx-card" id="etxMain"><div class="etx-empty">Loading…</div></div>
          <div class="etx-nav" id="etxNav"></div>
        </section>
        <aside class="etx-panel" id="etxPanel" aria-label="Live price"></aside>
      </div>
    </div>` });
  W = { sid, sess: null, q: null, r: null, rStd: null, rAgg: null, similar: null, claudeReady: false,
        step: 1, files: [], draftRows: [], areaId: null, reopen: new Set(), nudged: null, practice: null, contacts: null, lookupsLive: null, oppOptions: null,
        syncing: false, sheetOpen: false, intakeTab: null, sent: null, dfl: null, readMsg: "" };
  try {
    const [{ session }, status] = await Promise.all([
      api(`/estimating/sessions/${sid}`),
      api("/estimating/status").catch(() => ({ claude_ready: false })),
    ]);
    W.sess = session; W.claudeReady = !!status.claude_ready; W.step = session.step || 1;
    W.sess.data = W.sess.data || {}; W.sess.data.f = W.sess.data.f || {};
    W.draftRows = Array.isArray(W.sess.data.drafts) ? W.sess.data.drafts : [];
    if (session.estimate_id) await reloadQuote();
    else W.lookupsLive = await api("/quoting/lookup-values").catch(() => ({}));
  } catch (e) {
    $("#etxMain").innerHTML = `<div class="etx-empty" style="color:#b91c1c">Couldn't open: ${esc(errText(e))}</div>`;
    return;
  }
  $("#etx").addEventListener("click", onClick);
  renderAll(); loadPractice();
  if (W.q && !W.q.row.locked) scheduleSync(50);   // bring the auto rental rows up to date once
}

const F = () => W.sess.data.f;
// Timers (rental sync, similar jobs) can land after the user has left the page.
const onPage = () => !!document.getElementById("etx") && W && Number((location.hash.match(/^#\/estimating\/(\d+)/) || [])[1]) === W.sid;
const locked = () => !!W.q?.row?.locked;
const lookups = () => (W.q ? W.q.lookups : W.lookupsLive) || {};
const baseSet = () => W.q && orderedSets(W.q.sets).find(s => s.kind === "base");

async function reloadQuote() {
  W.q = await loadQuote(W.sess.estimate_id);
  recompute(false);
}

function recompute(render = true) {
  if (!W.q) { W.r = W.rStd = W.rAgg = null; if (render) renderPanel(); return; }
  W.r = computeQuote(W.q);
  W.rStd = computeQuote(W.q, { estimateType: "Standard" });
  W.rAgg = computeQuote(W.q, { estimateType: "Aggressive" });
  if (render) { renderPanel(); refreshLive(); }
  scheduleSimilar();
}

// ── saving ───────────────────────────────────────────────────────────────────
let _sessTimer = null, _pendingData = {};
function saveSession(data, now = false) {
  for (const [k, v] of Object.entries(data || {})) {
    if (k === "f" || k === "asked" || k === "acknowledged") _pendingData[k] = { ...(_pendingData[k] || {}), ...v };
    else _pendingData[k] = v;
  }
  clearTimeout(_sessTimer);
  setSaved("Saving…");
  const go = async () => {
    const body = { data: _pendingData, step: W.step };
    const t = F().project_title;
    if (t) body.title = t;
    const mode = W.sess.data.rfq?.mode;
    if (mode && W.sess.intake_mode !== "existing") body.intake_mode = mode;
    _pendingData = {};
    try { const r = await api(`/estimating/sessions/${W.sid}`, { method: "PATCH", body: JSON.stringify(body) }); W.sess.updated_at = r.session.updated_at; setSaved("Saved"); }
    catch (e) { setSaved("Couldn't save: " + errText(e), true); }
  };
  if (now) return go();
  _sessTimer = setTimeout(go, 500);
}
function setF(key, value) {
  F()[key] = value;
  saveSession({ f: { [key]: value } });
}
function setSaved(t, bad = false) {
  const el = $("#etxSaved");
  if (el) { el.textContent = t; el.classList.toggle("bad", bad); }
}

async function patchEstimate(fields) {
  if (!W.q || locked()) return;
  setSaved("Saving…");
  try {
    W.q.row = await api(`/estimates/${W.q.estimateId}`, { method: "PATCH", body: JSON.stringify(fields) });
    setSaved("Saved");
  } catch (e) { setSaved("Couldn't save: " + errText(e), true); }
  afterEdit();
}
async function patchSet(set, fields) {
  if (!set || locked()) return;
  setSaved("Saving…");
  try {
    const row = await api(`/quoting/metric-sets/${set.id}`, { method: "PATCH", body: JSON.stringify(fields) });
    const i = W.q.sets.findIndex(s => s.id === set.id);
    const merged = { ...W.q.sets[i] };
    for (const k of Object.keys(fields)) merged[k] = row && k in row ? row[k] : fields[k];
    W.q.sets[i] = merged;
    setSaved("Saved");
  } catch (e) { setSaved("Couldn't save: " + errText(e), true); }
  afterEdit();
}
// Wire guidance has one number, the linear feet (12/30, Luke: "do we add it in both
// areas?"). The scope line and the box under the items both show and change it.
async function setWireFeet(set, feet) {
  await patchSet(set, { wire_guidance_linear_footage: num(feet) });
  if (!W?.q) return;
  W.q.lines = await api(`/quoting/metric-lines?estimate_id=${W.q.estimateId}`);
  recompute(false); rerender();
}
const isWireLine = (l) => l.section_code === "wire_guidance_contract_labor" && !!l.productivity_rate_id;

async function saveLine(payload, id = null) {
  if (locked()) return null;
  setSaved("Saving…");
  try {
    const row = id
      ? await api(`/quoting/metric-lines/${id}`, { method: "PUT", body: JSON.stringify(payload) })
      : await api("/quoting/metric-lines", { method: "POST", body: JSON.stringify(payload) });
    const i = W.q.lines.findIndex(l => l.id === row.id);
    if (i >= 0) W.q.lines[i] = row; else W.q.lines.push(row);
    setSaved("Saved");
    afterEdit();
    return row;
  } catch (e) { setSaved("Couldn't save: " + errText(e), true); return null; }
}
async function deleteLine(id) {
  if (locked()) return;
  try {
    await api(`/quoting/metric-lines/${id}`, { method: "DELETE" });
    W.q.lines = W.q.lines.filter(l => l.id !== id);
    afterEdit();
  } catch (e) { setSaved("Couldn't delete: " + errText(e), true); }
}

// Every engine input change: price now from what we have, then let the BASE
// tab logic re-derive the auto rental rows and price again from the saved rows.
function afterEdit() {
  recompute();
  scheduleSync();
}
let _syncTimer = null;
function scheduleSync(ms = 900) {
  if (!W.q || locked()) return;
  clearTimeout(_syncTimer);
  W.syncing = true; renderPanel();
  _syncTimer = setTimeout(async () => {
    const sid = W.sid;
    try {
      for (const s of setsList()) if (num(s.wire_guidance_linear_footage) || linesOf(s).some(l => /^auto:wg_/.test(l.notes || ""))) await api(`/quoting/metric-sets/${s.id}/wire-guidance`, { method: "POST" });
      await syncAutoRows(W.q);
      if (!W || W.sid !== sid) return;
      W.q.lines = await api(`/quoting/metric-lines?estimate_id=${W.q.estimateId}`);
      W.r = computeQuote(W.q);
      await syncShared();
    } catch (_) { /* the panel keeps the last numbers */ }
    if (!W || W.sid !== sid) return;
    W.syncing = false;
    recompute();
    const wg = $("#etxWg"); if (wg && !wg.contains(document.activeElement)) { wg.innerHTML = wgHtml(curSet()); wireWg(wg); }
    if (F().day_rate_on) syncDayRate();
  }, ms);
}
let _simTimer = null;
function scheduleSimilar() {
  clearTimeout(_simTimer);
  _simTimer = setTimeout(async () => {
    const f = F(), row = W.q?.row || {};
    const p = new URLSearchParams();
    const cq = row.customer_qbo_id || f.customer_qbo_id;
    if (cq) p.set("customer_qbo_id", cq);
    const st = row.project_state || f.state; if (st) p.set("state", st);
    const city = row.project_city || f.city; if (city) p.set("city", city);
    if (W.r?.laborDays) p.set("labor_days", W.r.laborDays);
    if (W.r?.price) p.set("value", Math.round(W.r.price));
    p.set("limit", "6");
    const t = row.quote_description || f.project_title; if (t) p.set("title", t);
    if ((f.work_types || []).length) p.set("work", f.work_types.join(" "));
    if (W.sess.opportunity_id) p.set("exclude_opp", W.sess.opportunity_id);
    if (![...p.keys()].some(k => k !== "exclude_opp")) { W.similar = null; renderPanel(); return; }
    try { W.similar = await api(`/estimating/similar?${p}`); } catch (_) { W.similar = null; }
    renderPanel();
    if (W.step === 5) { const el = $("#etxSimilar"); if (el) el.innerHTML = similarTable(); }
  }, 700);
}

// ── rendering ────────────────────────────────────────────────────────────────
function renderAll() {
  renderTop(); renderRail(); renderMain(); renderNav(); renderPanel();
}

function renderTop() {
  if (!onPage()) return;
  const f = F(), row = W.q?.row;
  const title = row?.quote_description || f.project_title || "New RFQ";
  const cust = row?.customer_display_name || f.customer_name || "";
  $("#etxTtl").innerHTML = `<b>${esc(title)}</b>${cust ? `<span class="etx-mut">${esc(cust)}</span>` : ""}${row?.quote_number ? `<span class="etx-chip info">Quote #${esc(row.quote_number)}${row.revision_no > 1 ? " rev " + row.revision_no : ""}</span>` : ""}${locked() ? `<span class="etx-chip good">Sent · locked</span>` : ""}`;
  $("#etxLinks").innerHTML = W.q ? `<a class="pd-btn" href="#/estimate/${W.q.estimateId}/general" title="The full Estimate page for this quote">Full workspace</a>${W.sess.opportunity_id ? ` <a class="pd-btn" href="#/pipeline?q=${encodeURIComponent(row?.quote_number || "")}">Pipeline</a>` : ""}` : "";
  $("#etxLock").innerHTML = locked() ? `<div class="etx-banner">This revision was sent and is locked. Everything below is read-only. To change it, start a new revision in the <a href="#/estimate/${W.q.estimateId}/general">full workspace</a>.</div>` : "";
}

// Nothing read or typed yet: too early for questions.
const unread = () => !W.q && !F().project_title && !W.sess.data.rfq?.extracted;
function stepState(n) {
  const f = F(), row = W.q?.row;
  if (n === 1) return (f.project_title || W.sess.data.rfq?.extracted || W.sess.data.rfq?.text) ? "done" : "todo";
  if (n === 2) return W.q ? "done" : "todo";
  if (n === 3) return W.r && W.r.laborDays > 0 ? "done" : "todo";
  if (n === 4) return W.q && row?.crew_count && (row?.start_date || f.requested_start_date) ? "done" : "todo";
  if (n === 5) return W.sess.data.price_reviewed ? "done" : "todo";
  if (n === 6) return locked() || W.sent ? "done" : "todo";
  return "todo";
}

function renderRail() {
  if (!onPage()) return;
  const exc = currentExceptions();
  const openQs = locked() ? [] : openRequired(questionCtx()).filter(o => !unread() && (W.q || o.q.step < 3));
  $("#etxRail").innerHTML = STEPS.map(s => {
    const st = W.step === s.n ? "cur" : stepState(s.n);
    const flags = exc.filter(x => x.step === s.n && !isAck(x.id) && x.sev !== "info").length + openQs.filter(o => o.q.step === s.n).length;
    return `<button type="button" class="etx-st ${st}" data-step="${s.n}" ${W.step === s.n ? 'aria-current="step"' : ""}>
      <span class="etx-st-n">${st === "done" ? "✓" : s.n}</span>
      <span class="etx-st-t"><b>${esc(s.title)}</b><small>${esc(s.sub)}</small></span>
      ${flags ? `<span class="etx-st-f" title="${flags} to answer or check">${flags}</span>` : ""}
    </button>`;
  }).join("");
  // Phones/tablets show the rail as a strip: keep the current step in view.
  const rail = $("#etxRail"), cur = rail && rail.querySelector(".etx-st.cur");
  if (cur && rail.scrollWidth > rail.clientWidth) rail.scrollLeft = Math.max(0, cur.offsetLeft - rail.offsetLeft - 12);
}

function renderNav() {
  if (!onPage()) return;
  const s = W.step;
  const next = s < 6 ? STEPS[s] : null;
  const left = locked() || unread() || (s > 2 && !W.q) ? 0 : openRequired(questionCtx(), s).length;
  let nextBtn = "";
  if (s === 2 && !W.q) nextBtn = `<button class="btn-primary" data-act="start">Log the RFQ and open the quote →</button>`;
  else if (next && left && W.nudged !== s) nextBtn = `<span class="etx-nav-r"><small>${left} question${left === 1 ? "" : "s"} left on this step</small><button class="btn-primary" data-act="nextq">Next: ${esc(next.title)} →</button></span>`;
  else if (next) nextBtn = `<button class="btn-primary" data-step="${s + 1}">${left ? "Skip these for now" : `Next: ${esc(next.title)}`} →</button>`;
  $("#etxNav").innerHTML = `${s > 1 ? `<button class="btn-outline" data-step="${s - 1}">← Back</button>` : "<span></span>"}${nextBtn}`;
}

// ── The questions on each step (estimating-questions.js) ─────────────────────
// "183 uprights 46x244" with a count of 183: the count is shown on its own, so it comes off the words.
const plain = (i) => { const t = String(i.description || "").trim(), m = t.match(/^\(?([\d,]+(?:\.\d+)?)\)?\s*(?:[-–x×]\s+|ea\.?\s+|pcs?\.?\s+)?(?=[^\s\d]|\d)/i);
  return m && i.quantity && Number(m[1].replace(/,/g, "")) === Number(i.quantity) && /\s/.test(t.slice(m[1].length, m[0].length + 1)) ? t.slice(m[0].length).trim() || t : t; };
const setsList = () => (W.q ? orderedSets(W.q.sets).filter(s => s.kind !== "project_rentals") : []);
const inPrice = (s) => Number(s.is_enabled) === 1;
const curSet = () => setsList().find(s => s.id === W.areaId) || baseSet();
const setName = (s) => (s.kind === "base" ? (F().base_area_name || "Main area") : (s.label || "Option"));
const linesOf = (s) => (W.q?.lines || []).filter(l => s && l.metric_set_id === s.id);
// Lines that are part of the job itself; answers about it leave priced options alone.
const jobLines = () => { const ids = new Set(setsList().filter(inPrice).map(s => s.id)); return (W.q?.lines || []).filter(l => ids.has(l.metric_set_id)); };
const itemOf = (l) => (W.q?.prodRates || []).find(p => p.id === l.productivity_rate_id);
const isFrameLine = (l) => /^upright assembly$/i.test(itemOf(l)?.item_name || "");
const ENV_NAME = { ambient: "Ambient", freezer: "Freezer Temp 20-32 Degrees", blast_freezer: "Blast Freezer Temp -20 to 20 Degrees" };

function questionCtx() {
  const f = F(), row = W.q?.row || null, ex = W.sess.data.rfq?.extracted, sets = setsList();
  const existing = W.sess.intake_mode === "existing" || W.sess.data.rfq?.mode === "existing";
  const areas = W.q ? sets.filter(inPrice) : (ex?.areas || []);
  const m = W.similar?.median_price_per_labor_day, r = W.r;
  const each = r?.laborDays ? r.price / r.laborDays : 0;
  const pr = W.practice || {};
  return {
    f, row, sets, base: baseSet(), areas, r, existing, practice: pr, drafts: W.draftRows, isFrameLine, itemOf,
    lines: jobLines().filter(l => l.line_kind === "productivity"),
    worked: ex && W.sess.data.scope_applied ? (ex.scope_items || []).filter(i => i.quantity_basis === "calculated" && i.quantity > 0) : [],
    assumed: ex && W.sess.data.scope_applied ? (ex.scope_items || []).filter(i => i.assumption && i.productivity_item_id) : [],
    scoped: !!W.q && (!ex || !!W.sess.data.scope_applied),
    travelHint: pr.travel || "", priceKey: String(Math.round(r?.price || 0)),
    adderHint: pr.adder || "The standard is 5%. Go higher for teardowns, live buildings, tight sites and unknowns.",
    priceHint: m && each ? `This quote is ${m$(each)} per labor day. Similar ${W.similar.median_basis === "won" ? "won " : ""}jobs ran about ${m$(m)}.` : "No similar jobs to compare with yet, so check the parts of the price below.",
    setF, patchEstimate, patchSet, ...ACTIONS,
  };
}

async function dropLines(list) { for (const l of list) await deleteLine(l.id); }
function setDrafts(rows) { W.draftRows = rows; saveSession({ drafts: rows }); }
const materialLine = (set, re) => linesOf(set).find(l => l.section_code === "materials_rack_install" && re.test(l.label || ""));
async function saveMaterial(set, l, over) {
  return saveLine({ metric_set_id: set.id, section_code: "materials_rack_install", line_kind: "free_form", sort_order: l?.sort_order ?? 9,
    label: l?.label, qty: l?.qty == null ? null : num(l.qty), unit_price: l?.unit_price == null ? null : num(l.unit_price), notes: l?.notes ?? null, ...over }, l?.id || null);
}
// Workbook rule: drill bits are the larger of $250 and $0.25 per anchor. Follows
// the anchor count until someone types their own price.
async function syncDrillBits() {
  for (const set of setsList()) {
    const l = materialLine(set, /anchor drill bits/i);
    if (!l || locked()) continue;
    const anchors = linesOf(set).filter(x => x.section_code === "anchors").reduce((s, x) => s + num(x.qty), 0);
    const want = Math.max(250, Math.round(anchors * 25) / 100), last = num((F().drill_auto || {})[set.id]) || 250;
    if (num(l.unit_price) !== last || num(l.unit_price) === want) continue;
    setF("drill_auto", { ...(F().drill_auto || {}), [set.id]: want });
    await saveMaterial(set, l, { unit_price: want });
  }
}
async function setOverride(key, value) {
  const r = await api(`/estimates/${W.q.estimateId}/cell-overrides`, { method: "PATCH", body: JSON.stringify({ key, value }) });
  W.q.overrides = r.overrides || {};
}
// A crew by the day: the labor part of the price is days × the daily price, typed
// over the workbook's Installation cells (S3, and S9 so OH&P is what's left over
// cost). Rentals stay on top, the way OPI's day-rate quotes are written.
async function syncDayRate() {
  if (!W.q || locked()) return;
  const f = F(), on = f.pricing_basis === "day_rate" && num(f.day_rate_days) > 0 && num(f.day_rate_price) > 0;
  const k3 = `s${baseSet().id}:S3`, k9 = `s${baseSet().id}:S9`, ov = W.q.overrides || {};
  if (!on) {
    if (f.day_rate_on) { setF("day_rate_on", false); await setOverride(k3, null); await setOverride(k9, null); recompute(); }
    return;
  }
  const rest = { ...ov }; delete rest[k3]; delete rest[k9];
  const inst = computeQuote({ ...W.q, overrides: rest }).perSet.find(p => p.set.id === baseSet().id).bundles.installation;
  const price = num(f.day_rate_days) * num(f.day_rate_price), ohp = price - inst.lines.slice(0, 5).reduce((t, l) => t + num(l[1]), 0);
  if (num(ov[k3]) === price && num(ov[k9]) === ohp) return;
  if (!f.day_rate_on) setF("day_rate_on", true);
  await setOverride(k3, price); await setOverride(k9, ohp);
  recompute();
}
// After the rental rows settle: one set of lifts for every area done back to back,
// and banding at the workbook's labor days ÷ 7. True when a line changed.
async function syncShared() {
  if (!W.q || locked()) return false;
  const f = F(), base = baseSet(); let changed = false;
  if (f.share_lifts === "yes" && setsList().filter(inPrice).length > 1) {
    for (const [l, over] of sharedLiftRows(W.q)) { await putLine(l, over); changed = true; }
  }
  if (f.banding === "yes") {
    const l = materialLine(base, /banding/i), days = setsList().filter(inPrice).reduce((t, s) => t + num(W.r?.perSet.find(p => p.set.id === s.id)?.rollup.D23), 0);
    const want = Math.round(days / 7 * 100) / 100;
    if (l && want && num(l.qty) !== want) { await putLine(l, { qty: want }); changed = true; }
  }
  return changed;
}
// Rewrite a saved line without setting off another sync.
async function putLine(l, over) {
  const row = await api(`/quoting/metric-lines/${l.id}`, { method: "PUT", body: JSON.stringify({ metric_set_id: l.metric_set_id, section_code: l.section_code, line_kind: l.line_kind,
    sort_order: l.sort_order ?? 0, productivity_rate_id: l.productivity_rate_id, rental_rate_id: l.rental_rate_id, label: l.label, qty: l.qty == null ? null : num(l.qty),
    mobilizations: l.mobilizations == null ? null : num(l.mobilizations), unit_price: l.unit_price == null ? null : num(l.unit_price), notes: l.notes, ...over }) });
  const i = W.q.lines.findIndex(x => x.id === l.id); if (i >= 0) W.q.lines[i] = row;
}

const ACTIONS = {
  async setTravel(v) { setF("travel_hrs", v === "" ? "" : num(v)); if (W.q) await patchEstimate({ one_way_travel_hrs: v === "" ? null : num(v) }); },
  async setRackType(v) {
    setF("rack_type", v);
    const to = v === "bolted" ? "Bolted Racking" : "Teardrop Racking", from = v === "bolted" ? "Teardrop Racking" : "Bolted Racking";
    const key = (t) => String(t || "").replace(/[\s"]/g, "").toLowerCase();
    for (const l of (W.q?.lines || []).filter(x => x.line_kind === "productivity" && SECTION_CATEGORY[x.section_code] === from)) {
      const cur = itemOf(l), hit = cur && catalogFor(to).find(p => key(p.item_name) === key(cur.item_name));
      if (hit) await saveLine({ metric_set_id: l.metric_set_id, section_code: CATEGORY_SECTION[to], line_kind: "productivity", sort_order: l.sort_order ?? 0,
        productivity_rate_id: hit.id, qty: num(l.qty), label: l.label, notes: l.notes }, l.id);
    }
    if (W.draftRows.some(d => d.category === from)) setDrafts(W.draftRows.map(d => (d.category === from ? { ...d, category: to, itemId: null } : d)));
  },
  async setFrames(v, count) {
    setF("frames_arrive", v);
    if (count) setF("frame_count", count);
    const have = jobLines().filter(isFrameLine), item = (W.q?.prodRates || []).find(p => /^upright assembly$/i.test(p.item_name || ""));
    if (v !== "knocked_down") return dropLines(have);
    if (W.q && item && !have.length && num(F().frame_count) > 0) await addScope(baseSet(), item, num(F().frame_count), "Frames our crew assembles");
  },
  async setAnchors(v) {
    const mine = (d) => d.part === "anchor" && d.action !== "remove" && !d.itemId;
    const set = setsList().find(s => W.draftRows.some(d => mine(d) && d.setId === s.id)) || curSet();
    const have = jobLines().filter(l => l.section_code === "anchors");
    if (W.draftRows.some(mine)) setDrafts(W.draftRows.filter(d => !mine(d)));
    if (v.scope === "none") { setF("anchor_scope", "none"); await dropLines(have); return syncDrillBits(); }
    setF("anchor_scope", "yes");
    const item = (W.q?.prodRates || []).find(p => String(p.id) === String(v.item));
    if (item) { await dropLines(have.filter(l => l.metric_set_id === set.id)); await addScope(set, item, num(v.qty), null); }
    return syncDrillBits();
  },
  async setAnchorSupply(v) {
    setF("anchors_by_customer", v);
    const set = baseSet();
    if (v === "no" && set && !materialLine(set, /^anchors\b/i)) {
      const mine = jobLines().filter(l => l.section_code === "anchors"), qty = mine.reduce((s, l) => s + num(l.qty), 0);
      const each = (l) => { const s = itemOf(l)?.item_name || ""; return /3\/4/.test(s) ? 3.5 : /5\/8/.test(s) ? 2.85 : 1.75; };
      const sells = qty ? mine.reduce((t, l) => t + num(l.qty) * each(l), 0) / qty : 1.75;
      const margin = num(W.q?.row?.rack_install_profit_target) / 100;
      await saveMaterial(set, null, { label: "Anchors", qty, unit_price: Math.round(sells * (1 - margin) * 100) / 100 });
    }
  },
  async setOldAnchors(v) {
    setF("old_anchors", v);
    const item = (W.q?.prodRates || []).find(p => /^epoxied anchors$/i.test(p.item_name || ""));
    const mine = (d) => d.part === "epoxy";
    if (v === "fill" && item && !W.draftRows.some(mine) && !(W.q.lines || []).some(l => l.productivity_rate_id === item.id))
      setDrafts([...W.draftRows, { key: Math.random().toString(36).slice(2), setId: baseSet().id, category: item.category, itemId: item.id, qty: "", hint: "Holes to fill with epoxy", part: "epoxy" }]);
    else if (v !== "fill" && W.draftRows.some(mine)) setDrafts(W.draftRows.filter(d => !mine(d)));
  },
  async setHaul(v) {
    setF("haul_answer", v.answer);
    const set = baseSet(), l = linesOf(set).find(x => x.section_code === "other_rentals_rack_install" && /dumpster/i.test(x.label || ""));
    if (!l) return;
    const on = v.answer === "haul";
    if (on || num(l.qty)) await saveLine({ metric_set_id: set.id, section_code: l.section_code, line_kind: l.line_kind, sort_order: l.sort_order ?? 0, label: l.label,
      qty: on ? num(v.qty) : 0, unit_price: on ? num(v.price) : num(l.unit_price), mobilizations: 1, notes: l.notes }, l.id);
  },
  async setBanding(v) {
    setF("banding", v);
    const l = baseSet() && materialLine(baseSet(), /banding/i);
    if (l && v === "no" && num(l.qty)) await saveMaterial(baseSet(), l, { qty: 0 });
    else afterEdit();
  },
  async setCold(v) { setF("environment", v); if (baseSet()) await patchSet(baseSet(), { installation_environment: ENV_NAME[v] }); },
  async setSameTrip(v) {
    setF("same_trip", v);
    for (const s of setsList().filter(x => x.kind !== "base" && inPrice(x))) await patchSet(s, { mobilizations: v === "yes" ? 0 : 1 });
    if (v === "no" && F().share_lifts === "yes") await ACTIONS.setShareLifts("no");
  },
  async setShareLifts(v) {
    setF("share_lifts", v);
    const base = baseSet(), others = setsList().filter(x => x.kind !== "base" && inPrice(x)), on = v === "yes";
    for (const s of others) await patchSet(s, { scissor_lifts_per_crew: on ? 0 : num(base.scissor_lifts_per_crew), forklifts_per_crew: on ? 0 : num(base.forklifts_per_crew) });
    if (!on) for (const l of linesOf(base).filter(x => /^manual:(scissor|forklift|propane)$/.test(x.notes || ""))) await putLine(l, { notes: l.notes.replace("manual:", "auto:") });
    afterEdit();
  },
  async setLiftCount(v) {
    setF("lift_count", v);
    const [sc, fk] = String(v).split("-").map(Number);
    for (const s of setsList().filter(x => x.kind === "base" || (inPrice(x) ? F().share_lifts !== "yes" : num(x.mobilizations) > 0))) await patchSet(s, { scissor_lifts_per_crew: sc, forklifts_per_crew: fk });
  },
  async setTall(v) { setF("rack_tall", v); if (W.q) await patchEstimate({ rack_height: v === "yes" ? "Taller than 25' (300\")" : "Shorter than 25' (300\")" }); },
  async setPower(v) { setF("equipment_power", v); if (W.q) await patchEstimate({ equipment_requirement: v === "electric" ? "Electric" : "LP (Liquid Propane)" }); },
  async setLiftSupply(v) {
    setF("lifts_by_customer", v);
    for (const s of setsList()) {
      if (v !== "no") await patchSet(s, { scissor_lifts_per_crew: 0, forklifts_per_crew: 0 });
      else if ((s.kind === "base" || (inPrice(s) ? F().share_lifts !== "yes" : num(s.mobilizations) > 0)) && !num(s.scissor_lifts_per_crew) && !num(s.forklifts_per_crew)) await patchSet(s, { scissor_lifts_per_crew: 2, forklifts_per_crew: 1 });
    }
  },
  async setDayRate(v) {
    setF("day_rate_days", num(v.days)); setF("day_rate_price", num(v.price));
    await patchSet(baseSet(), { rack_install_labor_day_override: num(v.days) || null });
    if (num(W.q.row.one_way_travel_hrs) > 1 && W.q.row.breaking_out_mobilization !== "Yes") await patchEstimate({ breaking_out_mobilization: "Yes" });
    await syncDayRate();
  },
  async setAdder(v) { setF("time_adder_ok", true); await patchEstimate({ project_time_budget_adder: num(v) > 0 ? "Yes" : "No", project_time_budget_pct: num(v) }); },
  async setCrews(v) { setF("crews_ok", true); await patchEstimate({ crew_count: Math.max(1, num(v)) }); },
  async setTrips(v) { setF("trips_ok", true); await patchSet(baseSet(), { mobilizations: Math.max(1, num(v)) }); },
  async setStart(v) {
    setF("requested_start_date", v || "");
    if (W.q) await patchEstimate({ start_date: v || null });
    if (W.sess.opportunity_id) { try { await api(`/opportunities/${W.sess.opportunity_id}`, { method: "PATCH", body: JSON.stringify({ target_start_date: v || null }) }); } catch (_) { /* the quote has it */ } }
  },
};
async function addScope(set, item, qty, hint) {
  return saveLine({ metric_set_id: set.id, section_code: CATEGORY_SECTION[item.category], line_kind: "productivity", sort_order: scopeLines(set).length,
    productivity_rate_id: item.id, qty, label: null, notes: hint ? `RFQ: ${hint}`.slice(0, 250) : null });
}

const txt = (v, c) => (typeof v === "function" ? v(c) : v) || "";
function answerText({ q, value }) {
  const o = (q.options || []).find(([v]) => String(v) === String(value));
  if (q.kind === "haul") return value === "haul" ? "OPI hauls it off" : "Stacked on site";
  if (q.kind === "lifts") { const [a, b] = String(value).split("-"); return `${a} scissor, ${b} forklift`; }
  if (q.kind === "number") return `${d1(value)} ${q.unit || ""}`.trim();
  return o ? o[1] : String(value);
}
function questionControl({ q, value }, c) {
  const opts = q.options || [], label = esc(txt(q.ask, c));
  if (q.kind === "choice") return `<div class="etx-seg" role="group" aria-label="${label}">${opts.map(([v, l]) => `<button type="button" data-qv="${esc(v)}" aria-pressed="${String(value) === String(v)}">${esc(l)}</button>`).join("")}</div>`;
  if (q.kind === "confirm") return `${q.list ? `<ul class="etx-q-list">${q.list(c).map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}${opts.map(([v, l]) => `<button type="button" class="pd-btn" data-qv="${esc(v)}">${esc(l)}</button>`).join("")}`;
  if (q.kind === "jump") return `<button type="button" class="pd-btn" data-qjump="${esc(q.target)}">Show me</button>`;
  if (q.kind === "date") return `<input type="date" class="input etx-qd" data-qin value="${esc(value || "")}" aria-label="${label}">`;
  if (q.kind === "number") return `<div class="etx-row">${opts.length ? `<div class="etx-seg" role="group" aria-label="${label}">${opts.map(([v, l]) => `<button type="button" data-qv="${v}" aria-pressed="${value != null && value !== "" && Number(value) === Number(v)}">${esc(l)}</button>`).join("")}</div>` : ""}
    <input type="number" min="0" step="any" class="input etx-n" data-qin value="${esc(value ?? "")}" aria-label="${label}"> <span class="etx-mut">${esc(q.unit || "")}</span></div>`;
  if (q.kind === "dayrate") return `<div class="etx-row"><input type="number" min="0" step="0.5" class="input etx-n" data-q1 value="${esc(c.f.day_rate_days || "")}" placeholder="days" aria-label="Days"> <span class="etx-mut">days at $</span> <input type="number" min="0" step="50" class="input etx-n" data-q2 value="${esc(c.f.day_rate_price || (num(c.row?.one_way_travel_hrs) > 1 ? 3500 : 3000))}" placeholder="per day" aria-label="Price per day"> <button type="button" class="pd-btn" data-qset>Set</button></div>`;
  if (q.kind === "lifts") {
    const sc = num(c.base?.scissor_lifts_per_crew), fk = num(c.base?.forklifts_per_crew);
    return `<div class="etx-row"><div class="etx-seg" role="group" aria-label="${label}">${opts.map(([v, l]) => `<button type="button" data-qv="${v}" aria-pressed="${value === v}">${esc(l)}</button>`).join("")}</div>
      <span class="etx-mut">or</span><input type="number" min="0" step="1" class="input etx-n" data-q1 value="${sc}" aria-label="Scissor lifts per crew"> <span class="etx-mut">scissor</span>
      <input type="number" min="0" step="1" class="input etx-n" data-q2 value="${fk}" aria-label="Forklifts per crew"> <span class="etx-mut">forklift</span> <button type="button" class="pd-btn" data-qlifts>Use these</button></div>`;
  }
  if (q.kind === "anchors") {
    const d = c.drafts.find(x => x.part === "anchor" && x.action !== "remove"), l = c.lines.find(x => x.section_code === "anchors");
    return `<div class="etx-row"><select class="input etx-sel" data-q1 aria-label="Anchor size">${itemOptions("Anchors", l?.productivity_rate_id || (catalogFor("Anchors").find(p => /1\/2", L: 5-1\/2/.test(p.item_name || "")) || {}).id)}</select>
      <input type="number" min="0" step="1" class="input etx-n" data-q2 value="${esc(num(l?.qty) || d?.qty || num(c.f.frame_count) * 2 || "")}" placeholder="how many" aria-label="How many anchors">
      <button type="button" class="pd-btn" data-qset>Add them</button><button type="button" class="pd-btn" data-qnone>Not in our scope</button></div>`;
  }
  if (q.kind === "haul") {
    const l = linesOf(c.base).find(x => /dumpster/i.test(x.label || ""));
    return `<div class="etx-row"><button type="button" class="pd-btn" data-qnone>Stacked on site</button><span class="etx-mut">or OPI hauls it off:</span>
      <input type="number" min="0" step="1" class="input etx-n" data-q1 value="${esc(num(l?.qty) || "")}" placeholder="loads" aria-label="Dumpsters or truckloads"> <span class="etx-mut">loads at a cost of $</span>
      <input type="number" min="0" step="50" class="input etx-n" data-q2 value="${esc(num(l?.unit_price) || 630)}" placeholder="each" aria-label="Price for each load"> <button type="button" class="pd-btn" data-qset>Set</button></div>`;
  }
  return "";
}
// Which intake field Claude fills for each question ("From the RFQ" tag).
const RFQ_FIELD = { pricing_basis: "pricing_basis", bid_due: "bid_due_date", labor_rules: "union_site", occupied: "occupied", nights: "night_weekend", rack_type: "rack_type",
  frames: "frames_arrive", cold: "environment", tall: "rack_tall", lift_supply: "lifts_by_customer", power: "equipment_power", permits: "permits", anchor_supply: "anchors_by_customer", start: "requested_start_date" };
function guideHtml(step) {
  const c = questionCtx(), all = step > 2 && !W.q ? [] : questionState(c, step);
  const filled = new Set(W.sess.data.rfq?.filled || []);
  const shown = locked() ? [] : all.filter(s => s.state === "open" || W.reopen.has(s.q.id));
  const rest = all.filter(s => !shown.includes(s) && s.state !== "open");
  const card = (s) => `
    <div class="etx-q ${s.q.required ? "req" : ""}" data-q="${s.q.id}">
      <div class="etx-q-t"><b>${esc(txt(s.q.ask, c))}</b>${s.q.required ? "" : `<span class="etx-chip quiet">Optional</span>`}</div>
      <p>${esc(txt(s.q.why, c))}</p>
      <div class="etx-q-c">${questionControl(s, c)}${s.q.park === false || !CUSTOMER_WORDING[s.q.id] ? "" : `<button type="button" class="etx-link" data-qpark>Ask the customer</button>`}${s.state !== "open" ? `<button type="button" class="etx-link" data-qkeep>Keep it</button>` : ""}</div>
    </div>`;
  const line = (s) => `<div class="etx-qa" data-q="${s.q.id}"><span>${esc(txt(s.q.ask, c))}</span>
      <b>${s.state === "parked" ? `<span class="etx-chip warn">Asking the customer</span>` : esc(answerText(s))}${s.state === "answered" && filled.has(RFQ_FIELD[s.q.id]) ? ` <span class="etx-chip etx-chip-ai">From the RFQ</span>` : ""}</b>
      ${locked() ? "<i></i>" : `<button type="button" class="etx-link" data-qchange>Change</button>`}</div>`;
  const need = shown.filter(s => s.q.required).length;
  const head = locked() ? (rest.length ? "Answers" : "") : step > 2 && !W.q ? "" : need ? `${need} question${need === 1 ? "" : "s"} to answer` : shown.length ? "Worth asking" : "Everything on this step is answered";
  return `<div class="etx-guide" data-guide>
    ${head ? `<div class="etx-k ${!shown.length && !locked() ? "etx-ok" : ""}">${head}</div>` : ""}
    ${shown.length ? `<div class="etx-qs">${[...shown].sort((a, b) => Number(!!b.q.required) - Number(!!a.q.required)).map(card).join("")}</div>` : ""}
    ${rest.length ? `<details class="etx-qdone" ${shown.length ? "" : "open"}><summary>${rest.length} already answered</summary>${rest.map(line).join("")}</details>` : ""}
    <p class="etx-ref">${esc(STEPS[step - 1].ref)}</p>
  </div>`;
}
function rerender() { if (onPage()) { renderTop(); renderRail(); renderMain(); renderNav(); renderPanel(); } }
async function answerQuestion(id, v) {
  const q = QUESTIONS.find(x => x.id === id);
  if (!q || !q.save) return;
  const box = $(`.etx-q[data-q="${id}"]`); if (box) box.classList.add("busy");
  if ((F().parked || {})[id]) setF("parked", { ...F().parked, [id]: false });
  W.reopen.delete(id);
  try { await q.save(questionCtx(), v); await syncDayRate(); } catch (e) { setSaved("Couldn't save: " + errText(e), true); }
  rerender();
}
function wireQuestions(root) {
  $$(".etx-q,.etx-qa", root).forEach(box => {
    const id = box.getAttribute("data-q"), kind = QUESTIONS.find(q => q.id === id)?.kind;
    const on = (sel, ev, fn) => $$(sel, box).forEach(el => el.addEventListener(ev, () => fn(el)));
    on("[data-qv]", "click", (el) => answerQuestion(id, el.getAttribute("data-qv")));
    on("[data-qin]", "change", (el) => { if (el.value !== "") answerQuestion(id, el.value); });
    on("[data-qlifts]", "click", () => answerQuestion(id, `${num($("[data-q1]", box).value)}-${num($("[data-q2]", box).value)}`));
    on("[data-qnone]", "click", () => answerQuestion(id, kind === "haul" ? { answer: "stacked" } : { scope: "none" }));
    on("[data-qset]", "click", () => {
      const a = $("[data-q1]", box), b = $("[data-q2]", box), bad = [a, b].find(x => !(num(x.value) > 0));
      if (bad) { bad.focus(); return; }
      answerQuestion(id, kind === "dayrate" ? { days: a.value, price: b.value } : kind === "haul" ? { answer: "haul", qty: a.value, price: b.value } : { item: a.value, qty: b.value });
    });
    on("[data-qpark]", "click", () => { setF("parked", { ...(F().parked || {}), [id]: true }); W.reopen.delete(id); rerender(); });
    on("[data-qkeep]", "click", () => { W.reopen.delete(id); rerender(); });
    on("[data-qchange]", "click", () => {
      if ((F().parked || {})[id]) setF("parked", { ...F().parked, [id]: false });
      W.reopen.add(id); rerender(); $(`.etx-q[data-q="${id}"]`)?.scrollIntoView({ block: "center" });
    });
    on("[data-qjump]", "click", () => {
      const d = W.draftRows[0]; if (d && d.setId && d.setId !== curSet()?.id) { W.areaId = d.setId; renderMain(); }
      const t = $("tr[data-draft]"); if (t) { t.scrollIntoView({ block: "center", behavior: "smooth" }); $("[data-ditem]", t)?.focus({ preventScroll: true }); }
    });
  });
}
function customerQuestions() {
  const parked = Object.entries(F().parked || {}).filter(([, v]) => v).map(([k]) => CUSTOMER_WORDING[k]).filter(Boolean);
  return [...parked, ...(W.sess.data.rfq?.extracted?.missing_info_questions || [])];
}
function customerEmail() {
  const f = F(), first = (f.contact_name || "").trim().split(/\s+/)[0];
  return `${first ? "Hi " + first + "," : "Hello,"}\n\nThanks for sending over ${f.project_title || "this request"}. To finish the quote we need a few answers:\n\n${customerQuestions().map((q, i) => `${i + 1}. ${q}`).join("\n")}\n\nThank you,\n`;
}

function renderMain() {
  if (!onPage()) return;
  const s = STEPS[W.step - 1];
  const body = [null, step1, step2, step3, step4, step5, step6][W.step]();
  $("#etxMain").innerHTML = `
    <div class="etx-sh"><span class="etx-sn">Step ${s.n} of 6</span><h2>${esc(s.title)}</h2><span class="etx-mut">${esc(s.sub)}</span></div>
    ${W.step === 1 && unread() ? "" : guideHtml(W.step)}
    <div class="etx-body" data-body>${body}</div>`;
  wireStep();
  wireQuestions($("#etxMain"));
  if (locked()) $$("#etxMain input, #etxMain select, #etxMain textarea, #etxMain button[data-guard]").forEach(el => { if (!el.closest("[data-pdf]")) el.disabled = true; });
  if (W.step === 6) mountDeliver();
}

function goStep(n) {
  n = Math.max(1, Math.min(6, n));
  if (n === W.step) return;
  if (n === 5 && !W.sess.data.price_reviewed && W.q) { W.sess.data.price_reviewed = true; saveSession({ price_reviewed: true }); }
  W.step = n; W.nudged = null; W.reopen.clear();
  saveSession({}); loadPractice(400);
  renderRail(); renderMain(); renderNav(); renderPanel();
  const top = $("#etx"); if (top) top.scrollIntoView({ block: "start", behavior: "smooth" });
}

// Only the live readouts on the current step (no full re-render while typing).
function refreshLive() {
  if (!onPage()) return;
  renderRail();
  $$("[data-live]").forEach(el => {
    const k = el.getAttribute("data-live");
    el.innerHTML = liveValue(k);
  });
  $$("[data-line-days]").forEach(el => {
    const l = W.q?.lines.find(x => String(x.id) === el.getAttribute("data-line-days"));
    if (l) el.innerHTML = lineDaysHtml(l);
  });
}
function liveValue(k) {
  const r = W.r;
  if (!r) return "—";
  switch (k) {
    case "prodStd": return d1(W.rStd?.productionDays ?? r.stdDays);
    case "prodAgg": return d1(W.rAgg?.productionDays ?? r.aggDays);
    case "prod": return d1(r.productionDays);
    case "labor": return d1(r.laborDays);
    case "travel": return d1(r.travelDays);
    case "downtime": return d1(r.downtimeDays);
    case "dur": return `${d1(r.durationDays)} <small>days · ${d1(r.durationWeeks)} wk${r.durationWeeks === 1 ? "" : "s"}</small>`;
    case "rate": return `${m$(r.laborCostPerDay)}<small> / day</small>`;
    case "tdpc": return d1(r.travelDaysPerCrew);
    case "stdPrice": return m$(W.rStd?.price);
    case "aggPrice": return m$(W.rAgg?.price);
    case "end": return endHint();
    default: return "—";
  }
}

// ── Step 1: RFQ in ───────────────────────────────────────────────────────────
function step1() {
  const rfq = W.sess.data.rfq || {};
  const tab = W.intakeTab || (rfq.extracted || !W.claudeReady ? "type" : "read");
  W.intakeTab = tab;
  const f = F();
  const filled = new Set(rfq.filled || []);
  const ai = (k) => filled.has(k) ? ` etx-ai" title="Filled from the RFQ` : "";
  const files = W.files.map((fl, i) => `<span class="etx-file">${esc(fl.name)} <small>${Math.max(1, Math.round(fl.size / 1024))} KB</small><button type="button" data-rmfile="${i}" aria-label="Remove ${esc(fl.name)}">×</button></span>`).join("");
  const read = `
    ${W.claudeReady ? "" : `<div class="etx-note warn">Claude isn't set up on this server yet (the <code>ANTHROPIC_API_KEY</code> setting). You can still paste the email here to keep it with the quote, then use <b>Type it in</b>.</div>`}
    <label class="etx-f"><span>RFQ email (paste the whole thing, with the signature)</span>
      <textarea class="input etx-ta" rows="7" data-rfqtext placeholder="From: …&#10;Subject: RFQ - …&#10;&#10;Please quote the install of …">${esc(rfq.text || "")}</textarea></label>
    <div class="etx-drop" data-drop>
      <input type="file" multiple data-files accept=".msg,.eml,.pdf,.xlsx,.xlsm,.csv,.txt,.docx,.png,.jpg,.jpeg,.gif,.webp,.heic" id="etxFiles">
      <label for="etxFiles"><b>Add the email or its attachments</b> or drop them here <small>Outlook emails (.msg), PDF drawings, Excel BOMs, Word, photos</small></label>
      <div class="etx-files">${files}</div>
    </div>
    ${rfq.files?.length && !W.files.length ? `<div class="etx-mut">Read earlier: ${rfq.files.map(esc).join(", ")}</div>` : ""}
    <div class="etx-row">
      <button class="btn-primary" data-act="read" ${W.claudeReady ? "" : "disabled"}>Read it for me</button>
      <span class="etx-mut" data-readmsg>${esc(W.readMsg || "")}</span>
    </div>`;
  const ex = rfq.extracted;
  const found = ex ? `
    <div class="etx-found">
      <div class="etx-k">What the RFQ says</div>
      <p>${esc(ex.summary || "")}</p>
      ${(ex.missing_info_questions || []).length ? `<div class="etx-k" style="margin-top:8px">Ask the customer</div><ul>${ex.missing_info_questions.map(q => `<li>${esc(q)}</li>`).join("")}</ul><button type="button" class="pd-btn" data-act="copyqs" style="margin-top:6px">Copy as an email</button>` : ""}
      ${(ex.special_requirements || []).length ? `<div class="etx-k" style="margin-top:8px">Special requirements</div><ul>${ex.special_requirements.map(q => `<li>${esc(q)}</li>`).join("")}</ul>` : ""}
      ${(ex.scope_items || []).length ? `<div class="etx-mut">${ex.scope_items.length} scope line${ex.scope_items.length === 1 ? "" : "s"} found; they're waiting on step 3${(ex.areas || []).length > 1 ? `, split into ${ex.areas.map(a => esc(a.name)).join(" and ")}` : ""}.</div>` : ""}
    </div>` : "";
  const type = `
    ${rfq.filled?.length ? `<div class="etx-note ai">Claude filled ${rfq.filled.length} field${rfq.filled.length === 1 ? "" : "s"} (marked in violet). Check them against the email.</div>` : ""}
    <div class="etx-fg">
      <label class="etx-f wide"><span>Job / description</span><input class="input${ai("project_title")}" data-f="project_title" value="${esc(f.project_title || "")}" placeholder="Customer - City ST - Rack Install"></label>
      <label class="etx-f"><span>RFQ received</span><input type="date" class="input${ai("rfq_received_date")}" data-f="rfq_received_date" value="${esc(f.rfq_received_date || "")}"></label>
      <label class="etx-f"><span>Requested start</span><input type="date" class="input${ai("requested_start_date")}" data-f="requested_start_date" value="${esc(f.requested_start_date || "")}"></label>
      <label class="etx-f"><span>Requested finish</span><input type="date" class="input${ai("requested_end_date")}" data-f="requested_end_date" value="${esc(f.requested_end_date || "")}"></label>
      <label class="etx-f"><span>Customer (company)</span><input class="input${ai("customer_search")}" data-f="customer_search" value="${esc(f.customer_search || f.customer_name || "")}" placeholder="Who sent it"></label>
      <label class="etx-f"><span>Contact name</span><input class="input${ai("contact_name")}" data-f="contact_name" value="${esc(f.contact_name || "")}"></label>
      <label class="etx-f"><span>Contact email</span><input class="input${ai("contact_email")}" data-f="contact_email" value="${esc(f.contact_email || "")}"></label>
      <label class="etx-f"><span>Contact phone</span><input class="input${ai("contact_phone")}" data-f="contact_phone" value="${esc(f.contact_phone || "")}"></label>
      <label class="etx-f wide"><span>Scope of work</span><textarea class="input" rows="5" data-f="bom" placeholder="What the customer wants done. It goes on the quote PDF.">${esc(f.bom || "")}</textarea></label>
      <label class="etx-f wide"><span>Notes for the quote (OPI only)</span><textarea class="input" rows="2" data-f="notes">${esc(f.notes || "")}</textarea></label>
    </div>`;
  return `
    <div class="tabs" role="tablist">
      <button class="tab" role="tab" aria-selected="${tab === "read"}" data-itab="read">Read the scope from the RFQ</button>
      <button class="tab" role="tab" aria-selected="${tab === "type"}" data-itab="type">Type the scope and details</button>
    </div>
    <div class="etx-pane">${tab === "read" ? read : type}</div>
    ${found}`;
}

async function readRfq() {
  const text = ($("[data-rfqtext]")?.value || "").trim();
  if (!text && !W.files.length) { W.readMsg = "Paste the email or add a file first."; $("[data-readmsg]").textContent = W.readMsg; return; }
  const fd = new FormData();
  fd.append("text", text);
  for (const fl of W.files) fd.append("files", fl, fl.name);
  const btn = $('[data-act="read"]');
  btn.disabled = true; btn.textContent = "Reading…";
  W.readMsg = "Claude is reading the RFQ. This can take 20-60 seconds for drawings.";
  $("[data-readmsg]").textContent = W.readMsg;
  let r;
  try { r = await api("/estimating/read-rfq", { method: "POST", body: fd }); }
  catch (e) { r = { ok: false, message: errText(e) }; }
  if (!W) return;
  if (!r.ok) {
    W.readMsg = r.message || "Couldn't read it.";
    if (r.reason === "not_configured") { W.claudeReady = false; W.intakeTab = "type"; }
    saveSession({ rfq: { ...(W.sess.data.rfq || {}), text, mode: "manual" } }, true);
    renderMain();
    return;
  }
  const ex = r.fields;
  const f = F();
  const map = {
    project_title: ex.project_title, customer_search: ex.customer_company, contact_name: ex.contact_name,
    contact_email: ex.contact_email, contact_phone: ex.contact_phone, contact_title: ex.contact_title,
    end_user: ex.end_user, site_address: ex.site_address, city: ex.site_city, state: ex.site_state,
    rfq_received_date: ex.rfq_received_date, bid_due_date: ex.bid_due_date,
    requested_start_date: ex.requested_start_date, requested_end_date: ex.requested_end_date,
    union_site: ex.union_site, prevailing_wage: ex.prevailing_wage, seismic: ex.seismic_requirements,
    permits: ex.permits_required, anchors_by_customer: ex.customer_supplies_anchors,
    lifts_by_customer: ex.customer_supplies_lifts, night_weekend: ex.night_or_weekend_work,
    occupied: ex.occupied_facility, multi_level: ex.multi_level_or_mezzanine,
    rack_tall: ex.rack_height_over_25ft, environment: ex.areas?.[0] && ex.areas[0].environment !== "unknown" ? ex.areas[0].environment : ex.environment,
    equipment_power: ex.equipment_power, pricing_basis: ex.pricing_basis, rack_type: ex.rack_type, frames_arrive: ex.frames_arrive,
    wg_lf: ex.wire_guidance_linear_feet || "",
  };
  const filled = [];
  const patch = {};
  for (const [k, v] of Object.entries(map)) {
    if (v === "" || v == null || v === "unknown" || v === 0) continue;
    if (f[k] && !(W.sess.data.rfq?.filled || []).includes(k)) continue;   // never overwrite typed values
    patch[k] = v; filled.push(k);
  }
  if (ex.work_types?.length) { patch.work_types = ex.work_types; }
  if (!f.bom && ex.scope_items?.length) {
    patch.bom = ex.scope_items.filter(i => i.description).map(i => `${i.optional ? "Option: " : ""}${i.quantity ? d1(i.quantity) + " × " : ""}${plain(i)}${(ex.areas || []).length > 1 && i.area ? ` (${i.area})` : ""}`).join("\n");
  }
  Object.assign(f, patch);
  const rfq = { ...(W.sess.data.rfq || {}), mode: "claude", text, files: W.files.map(x => x.name),
                extracted: ex, filled, read_at: new Date().toISOString(), skipped: r.skipped || [] };
  W.sess.data.rfq = rfq;
  W.readMsg = r.skipped?.length ? `Skipped: ${r.skipped.map(s => `${s.name} (${s.reason})`).join(", ")}` : "";
  W.intakeTab = "type";
  await saveSession({ f: patch, rfq }, true);
  // The quote already exists (opened from the Pipeline): carry engine inputs over.
  if (W.q) await applyIntakeToQuote();
  renderAll(); loadPractice(); autoPickCustomer();
}

// ── Step 2: Customer & site ──────────────────────────────────────────────────
function seg(name, opts, cur, attrs = "") {
  return `<div class="etx-seg" role="group">${opts.map(([v, l]) => `<button type="button" data-seg="${name}" data-v="${esc(v)}" aria-pressed="${String(cur) === String(v)}" ${attrs}>${esc(l)}</button>`).join("")}</div>`;
}
function step2() {
  const f = F(), row = W.q?.row;
  const lk = lookups();
  const rate = (k) => ((lk.labor_crew_cost || []).find(r => r.key === k) || {}).value_num;
  const cust = row
    ? `<div class="etx-picked"><b>${esc(row.customer_display_name || "")}</b><span class="etx-mut">Set when the quote opened. Change it on the Pipeline row.</span></div>`
    : `<div class="etx-combo" data-combo>
         <input class="input" data-cust-q value="${esc(f.customer_name || f.customer_search || "")}" placeholder="Search QuickBooks customers" autocomplete="off">
         <div class="etx-dd" data-cust-dd hidden></div>
       </div>
       ${f.customer_qbo_id ? `<div class="etx-mut">Picked: <b>${esc(f.customer_name)}</b></div>` : `<div class="etx-mut">${f.customer_search ? `The RFQ says “${esc(f.customer_search)}”. Pick the matching QuickBooks customer.` : "Pick the QuickBooks customer this quote is for."}</div>`}`;
  const contacts = W.contacts;
  const contactSel = (f.customer_qbo_id || row) ? `
    <div class="etx-row">
      <select class="input" data-contact ${row ? "data-guard" : ""}>
        <option value="">— no contact —</option>
        ${(contacts || []).map(c => `<option value="${c.id}" ${String(c.id) === String((row && row.contact_id) || f.contact_id) ? "selected" : ""}>${esc(c.full_name || c.email || "contact")}${c.title ? " · " + esc(c.title) : ""}</option>`).join("")}
      </select>
      ${f.contact_name && !(contacts || []).some(c => (c.full_name || "").toLowerCase() === f.contact_name.toLowerCase()) ? `<button type="button" class="pd-btn" data-act="addcontact" data-guard>+ Add ${esc(f.contact_name)}</button>` : ""}
    </div>
    ${contacts == null ? `<div class="etx-mut">Loading contacts…</div>` : ""}` : `<div class="etx-mut">Pick the customer first.</div>`;
  const opps = W.oppOptions;
  const oppPick = !row && f.customer_qbo_id && opps && opps.length ? `
    <div class="etx-f wide"><span>Already on the Pipeline?</span>
      <div class="etx-radios">
        <label><input type="radio" name="etxOpp" value="" ${!f.opportunity_id ? "checked" : ""}> No, log it as a new RFQ</label>
        ${opps.slice(0, 6).map(o => `<label><input type="radio" name="etxOpp" value="${o.id}" ${String(f.opportunity_id) === String(o.id) ? "checked" : ""}> ${esc(o.title || "Untitled")} <small class="etx-mut">${o.quote_number ? "#" + esc(o.quote_number) + " · " : ""}${esc(o.status)}${o.rfq_received_date ? " · " + esc(o.rfq_received_date) : ""}${o.app_estimate_id ? " · has a quote" : ""}</small></label>`).join("")}
      </div></div>` : "";
  const v = (k, rk) => esc(row ? (row[rk] ?? "") : (f[k] ?? ""));
  return `
    <div class="etx-fg">
      <div class="etx-f wide"><span>Customer</span>${cust}</div>
      ${oppPick}
      <div class="etx-f wide"><span>Contact</span>${contactSel}</div>
      <label class="etx-f wide"><span>Job / description</span><input class="input" data-ef="quote_description" data-f="project_title" value="${v("project_title", "quote_description")}" placeholder="Customer - City ST - Rack Install"></label>
      <label class="etx-f"><span>End user (facility)</span><input class="input" data-ef="end_user" data-f="end_user" value="${v("end_user", "end_user")}"></label>
      <label class="etx-f"><span>Site address</span><input class="input" data-f="site_address" value="${esc(f.site_address || "")}"></label>
      <label class="etx-f"><span>City</span><input class="input" data-ef="project_city" data-f="city" value="${v("city", "project_city")}"></label>
      <label class="etx-f"><span>State</span><select class="input" data-ef="project_state" data-f="state"><option value="">—</option>${US_STATES.map(s => `<option ${s === (row ? row.project_state : f.state) ? "selected" : ""}>${s}</option>`).join("")}</select></label>
      <div class="etx-mut etx-f wide">Labor rate per full crew-day: local ${m$(rate("Local"))}, out of town ${m$(rate("Out of Town"))}.${W.q ? ` This job: ${liveValue("rate")}, travel days per crew per trip ${liveValue("tdpc")}.` : ""}</div>
    </div>
    ${!W.q ? `<div class="etx-note">Next: this logs the RFQ on the Pipeline (stage <b>Quoting</b>), gives it a quote number and opens the quote with the workbook's default inputs.</div>` : ""}`;
}

// What OPI's own past workbooks did on jobs like this one (travel hours, extra time).
let _prTimer = null;
function loadPractice(ms = 0) {
  clearTimeout(_prTimer);
  _prTimer = setTimeout(async () => {
    if (!onPage()) return;
    const f = F(), row = W.q?.row || {}, sid = W.sid, p = new URLSearchParams();
    const add = (k, v) => { if (v) p.set(k, v); };
    add("city", row.project_city || f.city); add("state", row.project_state || f.state); add("work", (f.work_types || []).join(","));
    add("cold", setsList().some(s => /freezer/i.test(s.installation_environment || "")) || /freezer/.test(f.environment || "") ? "1" : ""); add("days", W.r?.laborDays || "");
    let r = null; try { r = await api(`/estimating/practice?${p}`); } catch (_) { /* the questions still show */ }
    if (!W || W.sid !== sid || !onPage()) return;
    const was = JSON.stringify(W.practice); W.practice = r;
    if (JSON.stringify(r) !== was && !document.activeElement?.closest?.("#etxMain input,#etxMain textarea,#etxMain select")) renderMain();
  }, ms);
}
async function loadContacts() {
  const cq = W.q?.row?.customer_qbo_id || F().customer_qbo_id;
  if (!cq) { W.contacts = null; return; }
  try { W.contacts = (await api(`/contacts/customer/${encodeURIComponent(cq)}`)).contacts || []; }
  catch (_) { W.contacts = []; }
}
// The RFQ's company, when it's exactly one QuickBooks customer: pick it (12/30, Luke #44).
async function autoPickCustomer() {
  const f = F(), want = (f.customer_search || "").trim();
  if (!want || f.customer_qbo_id || W.q || W.triedCust === want) return;
  W.triedCust = want;
  const k = (t) => String(t || "").toLowerCase().replace(/\b(inc|llc|co|corp|company|ltd)\b/g, " ").replace(/[^a-z0-9]/g, "");
  let list = []; try { list = (await api(`/contacts/customer-options?q=${encodeURIComponent(want)}&limit=12`)).customers || []; } catch (_) { return; }
  const hit = list.filter(c => k(c.name) === k(want));
  if (hit.length === 1 && W && !F().customer_qbo_id) await pickCustomer(hit[0].qbo_id, hit[0].name);
}
async function pickCustomer(qid, name) {
  const f = F();
  f.customer_qbo_id = qid; f.customer_name = name; f.opportunity_id = null; f.contact_id = null;
  saveSession({ f: { customer_qbo_id: qid, customer_name: name, opportunity_id: null, contact_id: null } });
  W.contacts = null; W.oppOptions = null;
  renderMain(); renderTop(); renderPanel();
  await Promise.all([loadContacts(), loadOppOptions()]);
  const want = (f.contact_name || "").toLowerCase();
  const match = want && (W.contacts || []).find(c => (c.full_name || "").toLowerCase() === want || (f.contact_email && (c.email || "").toLowerCase() === f.contact_email.toLowerCase()));
  if (match) { f.contact_id = match.id; saveSession({ f: { contact_id: match.id } }); }
  renderMain(); scheduleSimilar();
}
async function loadOppOptions() {
  const cq = F().customer_qbo_id;
  if (!cq || W.q) { W.oppOptions = null; return; }
  try { W.oppOptions = ((await api(`/opportunities?customer_qbo_id=${encodeURIComponent(cq)}&status=open&limit=20`)).opportunities || []); }
  catch (_) { W.oppOptions = []; }
}

async function startQuote() {
  const f = F();
  if (!f.customer_qbo_id && !f.opportunity_id) { setSaved("Pick the customer first.", true); goStep(2); return; }
  if (f.travel_hrs === undefined || f.travel_hrs === "" || f.travel_hrs === null) {
    setSaved("Answer the travel question first.", true);
    const box = $('.etx-q[data-q="travel"]');
    if (box) { box.classList.add("nudge"); box.scrollIntoView({ block: "center", behavior: "smooth" }); box.querySelector("input")?.focus({ preventScroll: true }); }
    return;
  }
  const btn = $('[data-act="start"]');
  if (btn) { btn.disabled = true; btn.textContent = "Opening the quote…"; }
  try {
    await saveSession({}, true);
    const r = await api(`/estimating/sessions/${W.sid}/start`, { method: "POST", body: JSON.stringify({
      customer_qbo_id: f.customer_qbo_id || null, contact_id: f.contact_id ? Number(f.contact_id) : null,
      title: f.project_title || null, rfq_received_date: f.rfq_received_date || null,
      target_start_date: f.requested_start_date || null, target_end_date: f.requested_end_date || null,
      city: f.city || null, state: f.state || null, notes: f.notes || null,
      opportunity_id: f.opportunity_id ? Number(f.opportunity_id) : null,
    }) });
    W.sess.estimate_id = r.estimate_id; W.sess.opportunity_id = r.opportunity_id; W.sess.quote_number = r.quote_number;
    await reloadQuote();
    await applyIntakeToQuote();
    await uploadRfqFiles();
    W.step = 3;
    saveSession({});
    await loadContacts();
    renderAll();
    $("#etx")?.scrollIntoView({ block: "start" });
    scheduleSync(50);
  } catch (e) {
    setSaved("Couldn't open the quote: " + errText(e), true);
    if (btn) { btn.disabled = false; btn.textContent = "Log the RFQ and open the quote →"; }
  }
}

// Intake answers that are engine inputs → the quote (only fields not set yet).
async function applyIntakeToQuote() {
  if (!W.q || locked()) return;
  const f = F(), row = W.q.row, est = {};
  if (f.project_title && !row.quote_description) est.quote_description = f.project_title;
  if (f.city && !row.project_city) est.project_city = f.city;
  if (f.state && !row.project_state) est.project_state = f.state;
  if (f.end_user && !row.end_user) est.end_user = f.end_user;
  if (f.rfq_received_date && !row.date_of_request) est.date_of_request = f.rfq_received_date;
  if (f.requested_start_date && !row.start_date) est.start_date = f.requested_start_date;
  if (f.requested_end_date && !row.end_date) est.end_date = f.requested_end_date;
  if (f.travel_hrs !== undefined && f.travel_hrs !== "") est.one_way_travel_hrs = Number(f.travel_hrs);
  if (f.equipment_power === "electric") est.equipment_requirement = "Electric";
  if (f.equipment_power === "propane") est.equipment_requirement = "LP (Liquid Propane)";
  if (f.rack_tall === "yes") est.rack_height = "Taller than 25' (300\")";
  if (f.notes && !row.quote_notes) est.quote_notes = f.notes;
  if (f.contact_name && !row.contact_first && !row.contact_id) {
    const parts = f.contact_name.trim().split(/\s+/);
    est.contact_first = parts[0]; est.contact_last = parts.slice(1).join(" ") || null;
  }
  if (Object.keys(est).length) {
    try { W.q.row = await api(`/estimates/${W.q.estimateId}`, { method: "PATCH", body: JSON.stringify(est) }); } catch (_) { /* shown on the step */ }
  }
  const set = baseSet(), setP = {};
  const env = ENV_NAME[f.environment];
  if (set && f.lifts_by_customer === "yes") { setP.scissor_lifts_per_crew = 0; setP.forklifts_per_crew = 0; }
  if (set && env && env !== "Ambient" && (set.installation_environment || "Ambient") === "Ambient") setP.installation_environment = env;
  if (set && num(f.wg_lf) > 0 && !num(set.wire_guidance_linear_footage)) setP.wire_guidance_linear_footage = num(f.wg_lf);
  if (set && Object.keys(setP).length) {
    try { await api(`/quoting/metric-sets/${set.id}`, { method: "PATCH", body: JSON.stringify(setP) }); Object.assign(set, setP); } catch (_) { /* ignore */ }
  }
  recompute(false);
}

// Attachments picked on step 1 are still in the browser: file them on the
// Pipeline row's "1 Request for Quote" folder (existing documents endpoint).
async function uploadRfqFiles() {
  if (!W.files.length || !W.sess.opportunity_id) return;
  const done = [];
  for (const fl of W.files) {
    const fd = new FormData(); fd.append("file", fl, fl.name);
    try { await api(`/documents/opportunity/${W.sess.opportunity_id}?folder=1_request_for_quote`, { method: "POST", body: fd }); done.push(fl.name); }
    catch (_) { /* storage may be off on this server; the quote still opens */ }
  }
  if (done.length) saveSession({ rfq: { ...(W.sess.data.rfq || {}), filed: done } });
}

// ── Step 3: Scope ────────────────────────────────────────────────────────────
function needQuote() {
  return `<div class="etx-empty">Pick the customer on step 2 first: that opens the quote these numbers are saved to.<div style="margin-top:10px"><button class="btn-primary" data-step="2">Go to step 2</button></div></div>`;
}
const CATS = Object.keys(CATEGORY_SECTION);
function catalogFor(cat) {
  return (W.q?.prodRates || []).filter(p => p.category === cat).sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
}
function lineDaysHtml(l) {
  const s = l.std_total == null ? "—" : d1(l.std_total), a = l.agg_total == null ? "—" : d1(l.agg_total);
  const agg = (W.r?.estimateType || "Standard") === "Aggressive";
  return `<span class="${agg ? "etx-mut" : ""}">${s}</span> / <span class="${agg ? "" : "etx-mut"}">${a}</span>`;
}
function scopeLines(b = baseSet()) {
  return (W.q?.lines || []).filter(l => b && l.metric_set_id === b.id && l.line_kind === "productivity" && SECTION_CATEGORY[l.section_code])
    .sort((x, y) => (x.sort_order ?? 0) - (y.sort_order ?? 0) || x.id - y.id);
}
const OWN = `<option value="own">Not on the list: use my own rate</option>`;
function itemOptions(cat, cur) {
  const list = catalogFor(cat);
  return `<option value="">Pick the item…</option>` + list.map(p => `<option value="${p.id}" ${String(p.id) === String(cur) ? "selected" : ""}>${esc(p.item_name)}${p.unit ? " (" + esc(p.unit) + ")" : ""}</option>`).join("");
}
function areaTabs() {
  const sets = setsList(), cur = curSet();
  const priceOf = (s) => { const p = W.r?.perSet.find(x => x.set.id === s.id); return p ? Object.values(p.bundles).reduce((t, b) => t + (Number(b.total) || 0), 0) : 0; };
  return `<div class="etx-areas">
      ${sets.map(s => `<button type="button" class="etx-area ${s.id === cur.id ? "on" : ""}" data-area="${s.id}" aria-pressed="${s.id === cur.id}"><b>${esc(setName(s))}</b><small>${m$(priceOf(s))}${inPrice(s) ? "" : " · option, not in the price"}</small></button>`).join("")}
      <button type="button" class="pd-btn" data-act="addarea" data-guard title="Part of the job, priced with its own temperature">+ Add an area</button>
    </div>
    <div class="etx-optbar"><span><b>Options on this quote.</b> Each one has its own scope and price and gets its own line on the PDF. None of them change the total.</span>
      <button type="button" class="pd-btn" data-act="addoption" data-guard>+ Extra work they can add</button>
      <button type="button" class="pd-btn" data-act="addinstead" data-guard>+ Another way to do the job</button></div>
    ${sets.length > 1 ? `<div class="etx-row etx-areabar">
      <label class="etx-f"><span>Name</span><input class="input" data-areaname value="${esc(setName(cur))}"></label>
      ${cur.kind === "base" ? "" : `<div class="etx-f"><span>In the price?</span><div class="etx-seg" role="group" aria-label="In the price?"><button type="button" data-areain="1" aria-pressed="${inPrice(cur)}" data-guard>Yes, part of the job</button><button type="button" data-areain="0" aria-pressed="${!inPrice(cur)}" data-guard>No, a priced option</button></div></div>
      <button type="button" class="etx-link" data-act="delarea" data-guard>Remove</button>`}</div>` : ""}`;
}
function step3() {
  if (!W.q) return needQuote();
  const f = F(), set = curSet();
  const ex = W.sess.data.rfq?.extracted, manyAreas = (ex?.areas || []).length > 1;
  const pending = ex && !W.sess.data.scope_applied ? (ex.scope_items || []) : [];
  const lines = scopeLines(set), drafts = W.draftRows.filter(d => (d.setId || baseSet().id) === set.id);
  const lineRow = (l) => isWireLine(l) ? (num(l.qty) || !num(set.wire_guidance_linear_footage) ? `
    <tr><td>Wire Guidance</td><td>Linear feet<div class="etx-hint">${num(set.wire_guidance_linear_footage) || !num(l.qty) ? "The same number as the box under Equipment and materials. Changing either one changes both." : `<button type="button" class="etx-link" data-wireuse="${num(l.qty)}" data-guard>Fill in the materials, scrubber and slurry tanks for ${num(l.qty).toLocaleString("en-US")} ft</button>`}</div></td>
      <td><input type="number" min="0" step="1" class="input etx-n" data-wirefeet value="${esc(num(l.qty) || "")}" aria-label="Wire guidance linear feet"></td>
      <td class="etx-num" data-line-days="${l.id}">${lineDaysHtml(l)}</td>
      <td><button type="button" class="etx-x" data-wiredel="${l.id}" data-guard aria-label="Remove wire guidance">×</button></td></tr>` : "") : `
    <tr data-line="${l.id}">
      <td><select class="input etx-sel" data-lcat data-guard aria-label="Category">${CATS.map(c => `<option ${c === SECTION_CATEGORY[l.section_code] ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></td>
      <td><select class="input etx-sel" data-litem data-guard aria-label="Item">${l.productivity_rate_id ? itemOptions(SECTION_CATEGORY[l.section_code], l.productivity_rate_id) : `<option value="own" selected>${esc(l.label || "Own rate")} (${d1(l.custom_std_per_day)} a day)</option>` + itemOptions(SECTION_CATEGORY[l.section_code], null).replace("Pick the item…", "Switch to a listed item…")}</select>${l.notes && !String(l.notes).startsWith("auto:") ? `<div class="etx-hint">${esc(l.notes)}</div>` : ""}</td>
      <td><input type="number" min="0" step="any" class="input etx-n" data-lqty value="${esc(l.qty ?? "")}" aria-label="Quantity"></td>
      <td class="etx-num" data-line-days="${l.id}">${lineDaysHtml(l)}</td>
      <td><button type="button" class="etx-x" data-ldel="${l.id}" data-guard aria-label="Remove line">×</button></td>
    </tr>`;
  const draftRow = (d) => `
    <tr data-draft="${d.key}" class="etx-draft">
      <td><select class="input etx-sel" data-dcat data-guard aria-label="Category">${CATS.map(c => `<option ${c === d.category ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></td>
      <td><select class="input etx-sel" data-ditem data-guard aria-label="Item">${itemOptions(d.category, d.itemId)}${d.itemId === "own" ? OWN.replace("<option", "<option selected") : OWN}</select>${d.itemId === "own" ? `<div class="etx-row" style="margin-top:4px"><input type="number" min="0" step="any" class="input etx-n" data-drate value="${esc(d.rate || "")}" placeholder="how many a day" aria-label="How many a crew does in a day"><span class="etx-mut">a day for one crew</span></div>` : ""}${d.hint ? `<div class="etx-hint">RFQ: ${esc(d.hint)}</div>` : ""}</td>
      <td><input type="number" min="0" step="any" class="input etx-n" data-dqty value="${esc(d.qty ?? "")}" placeholder="count" aria-label="Quantity"></td>
      <td class="etx-num etx-mut">${d.itemId === "own" ? "needs a rate and a count" : d.itemId ? "needs a count" : "pick an item"}</td>
      <td><button type="button" class="etx-x" data-ddel="${d.key}" aria-label="Remove line">×</button></td>
    </tr>`;
  const mats = linesOf(set).filter(l => l.section_code === "materials_rack_install");
  const rental = (label) => linesOf(set).find(l => (l.section_code === "rentals_rack_install" || l.section_code === "other_rentals_rack_install") && String(l.label || "").toLowerCase().startsWith(label));
  const tele = rental("telehandler"), dump = rental("dumpster");
  const env = set?.installation_environment || "Ambient";
  const envOpts = (lookups().environment_factor || []).map(r => [r.key, r.key.replace(/ Temp .*/, "") + (num(r.value_num) !== 1 ? ` ×${num(r.value_num)}` : "")]);
  const days = lines.reduce((t, l) => ({ s: t.s + num(l.std_total), a: t.a + num(l.agg_total) }), { s: 0, a: 0 });
  const frames = pending.length ? 0 : num(f.frame_count);
  return `
    <div class="etx-sub" style="border-top:0;padding-top:0"><div class="etx-k">Kind of work</div>
      <div class="etx-chips">${WORK.map(([k, l]) => `<button type="button" class="etx-tog" data-work="${k}" aria-pressed="${(f.work_types || []).includes(k)}">${esc(l)}</button>`).join("")}</div>
    </div>
    ${pending.length ? `<div class="etx-note ai"><div><b>${pending.length} line${pending.length === 1 ? "" : "s"} from the RFQ${manyAreas ? `, in ${ex.areas.length} areas` : ""}.</b> ${pending.filter(i => i.productivity_item_id && i.quantity).length} matched to the rate catalog. Frames get no labor line unless our crew assembles them. Anything else unmatched waits for you to pick the item.</div>
        <div class="etx-sugg">${pending.map(i => `<span class="etx-chip ${i.confidence === "high" ? "good" : i.confidence === "medium" ? "info" : "warn"}">${i.optional ? "Option: " : ""}${i.quantity ? d1(i.quantity) + " × " : ""}${esc(plain(i) || i.category)}${manyAreas && i.area ? " · " + esc(i.area) : ""}</span>`).join("")}</div>
        <div class="etx-row"><button class="btn-primary" data-act="applyscope" data-guard>Add these lines</button><button class="pd-btn" data-act="skipscope" data-guard>Skip</button></div></div>` : ""}
    ${areaTabs()}
    <div class="etx-tablewrap"><table class="etx-table etx-lines">
      <thead><tr><th>Category</th><th>Item</th><th>Qty</th><th class="etx-num" title="Days at the standard / aggressive productivity rate">Days std / agg</th><th></th></tr></thead>
      <tbody>${lines.map(lineRow).join("")}${drafts.map(draftRow).join("")}
        ${!lines.length && !drafts.length ? `<tr><td colspan="5" class="etx-empty">No scope lines yet. Add what's on the BOM, or set the labor days yourself on step 4.</td></tr>` : ""}</tbody>
      <tfoot><tr><td colspan="3"><button type="button" class="pd-btn" data-act="addline" data-guard>+ Add a line</button></td>
        <td class="etx-num"><b>${d1(days.s)}</b> / <b>${d1(days.a)}</b></td><td></td></tr></tfoot>
    </table></div>
    ${frames ? `<div class="etx-mut">${d1(frames)} frames in the RFQ${f.frames_arrive === "knocked_down" ? "." : ", with no labor line because they come assembled."}</div>` : ""}
    ${(f.no_labor || []).length ? `<div class="etx-mut">No separate labor for: ${esc(f.no_labor.join(", "))}.</div>` : ""}
    <label class="etx-f wide"><span>Scope of work for the PDF (BOM summary)</span><textarea class="input" rows="4" data-f="bom" placeholder="e.g. 400 × 96in x 4in teardrop beams, 120 frames 42x288, 400 wire decks">${esc(f.bom || "")}</textarea></label>

    <div class="etx-sub"><div class="etx-k">Equipment and materials${setsList().length > 1 ? `: ${esc(setName(set))}` : ""}</div>
      <div class="etx-fg">
        <div class="etx-f wide"><span>Temperature</span>${seg("s:installation_environment", envOpts.length ? envOpts : [["Ambient", "Ambient"]], env, "data-guard")}</div>
        <label class="etx-f"><span>Scissor lifts per crew</span><input type="number" min="0" step="1" class="input etx-n" data-sattr="scissor_lifts_per_crew" value="${esc(set?.scissor_lifts_per_crew ?? 0)}"></label>
        <label class="etx-f"><span>Forklifts per crew</span><input type="number" min="0" step="1" class="input etx-n" data-sattr="forklifts_per_crew" value="${esc(set?.forklifts_per_crew ?? 0)}"></label>
        ${tele ? `<label class="etx-f"><span>Telehandler (weeks)</span><input type="number" min="0" step="1" class="input etx-n" data-rentqty="${tele.id}" value="${esc(tele.qty ?? 0)}"></label>` : ""}
        ${dump ? `<label class="etx-f"><span>Dumpsters (qty × $ each)</span><span class="etx-row"><input type="number" min="0" step="1" class="input etx-n" data-orq="${dump.id}" value="${esc(dump.qty ?? "")}" placeholder="0"><input type="number" min="0" step="1" class="input etx-n" data-orp="${dump.id}" value="${esc(dump.unit_price ?? "")}" placeholder="$"></span></label>` : ""}
      </div>
      <div class="etx-k" style="margin-top:10px">Wire guidance</div>
      <div class="etx-row"><label class="etx-f"><span>Linear feet</span><input type="number" min="0" step="1" class="input etx-n" data-sattr="wire_guidance_linear_footage" value="${esc(num(set?.wire_guidance_linear_footage) || "")}" placeholder="0"></label></div>
      <div id="etxWg">${wgHtml(set)}</div>
      <div class="etx-k" style="margin-top:10px">Materials OPI supplies</div>
      <div class="etx-tablewrap"><table class="etx-table etx-mats"><tbody>
        ${mats.map(l => `<tr data-mat="${l.id}"><td><input class="input" data-mlabel value="${esc(l.label || "")}" aria-label="Material"></td><td><input type="number" min="0" step="any" class="input etx-n" data-mqty value="${esc(l.qty ?? "")}" placeholder="qty" aria-label="Quantity"></td><td><input type="number" min="0" step="any" class="input etx-n" data-mprice value="${esc(l.unit_price ?? "")}" placeholder="$ each" aria-label="Price each"></td><td class="etx-num">${m$(l.ext_cost)}</td><td><button type="button" class="etx-x" data-ldel="${l.id}" data-guard aria-label="Remove">×</button></td></tr>`).join("")}
      </tbody></table></div>
      <div class="etx-row"><button type="button" class="pd-btn" data-act="addmat" data-guard>+ Material or fee</button>${f.permits === "yes" ? `<button type="button" class="pd-btn" data-act="addpermit" data-guard>+ Permit fee</button>` : ""}</div>
    </div>`;
}

// An add-on option uses the crew and lifts already on site; an alternate (`instead`)
// is the whole job done another way, so it carries its own trip and lifts.
// What the linear feet work out to, as the workbook does it (backend quoting/wire_guidance.py).
function wgHtml(set) {
  if (!set || !num(set.wire_guidance_linear_footage)) return `<div class="etx-mut">Enter the feet and the materials, labor, floor scrubber and slurry tanks fill in.</div>`;
  const NAME = { materials_wire_guidance: "Materials", wire_guidance_contract_labor: "Labor", rentals_wire_guidance: "Rental", wire_guidance_additional: "Added items", other_rentals_wire_guidance: "Rental" };
  const rows = linesOf(set).filter(l => NAME[l.section_code] && (num(l.qty) || num(l.ext_cost)));
  if (!rows.length) return `<div class="etx-mut">Working it out…</div>`;
  const rate = (l) => (W.q.rentalRates || []).find(r => r.id === l.rental_rate_id);
  const cell = (l) => {
    const labor = l.section_code === "wire_guidance_contract_labor", r = rate(l), own = /^auto:wg_/.test(l.notes || "") && String(l.notes).split(":")[2] && num(String(l.notes).split(":")[2]) !== num(l.qty);
    const fixed = l.section_code === "other_rentals_wire_guidance";
    return `<tr data-wg="${l.id}"><td>${esc(l.label || (r ? r.equipment_type : "") || itemOf(l)?.item_name || "")}<div class="etx-mut">${NAME[l.section_code]}${r ? `, by the ${esc(r.duration)}` : ""}${own ? " · typed by hand" : ""}</div></td>
      <td>${labor || fixed ? `${num(l.qty).toLocaleString("en-US")}` : `<input type="number" min="0" step="any" class="input etx-n" data-wgqty value="${esc(num(l.qty))}" aria-label="Quantity">`}</td>
      <td>${labor ? "" : l.line_kind === "free_form" ? `<input type="number" min="0" step="any" class="input etx-n" data-wgprice value="${esc(l.unit_price ?? "")}" aria-label="Cost each">` : m$(r ? r.price : l.unit_price)}</td>
      <td class="etx-num">${labor ? lineDaysHtml(l) + " days" : m$(l.ext_cost)}</td></tr>`;
  };
  const b = W.r?.perSet.find(p => p.set.id === set.id)?.bundles, tot = b ? ["wg_labor", "wg_additional"].reduce((t, k) => t + num(b[k]?.total), 0) : 0;
  return `<div class="etx-tablewrap"><table class="etx-table etx-mats"><thead><tr><th>Item</th><th>Qty</th><th>Cost each</th><th class="etx-num">Cost</th></tr></thead><tbody>${rows.map(cell).join("")}</tbody>
      <tfoot><tr><td colspan="3"><b>Price to the customer</b></td><td class="etx-num"><b>${m$(tot)}</b></td></tr></tfoot></table></div>
    <div class="etx-mut">One slurry tank for every 5,000 ft. ${num(W.r?.perSet.find(p => p.set.id === set.id)?.rollup.H44) > 0 ? `Management travel on this work is included, and shows under Installation.` : "Management travel is in the price."}</div>
    <div class="etx-row"><button type="button" class="pd-btn" data-wgadd="Line Drivers|5500" data-guard>+ Line drivers</button><button type="button" class="pd-btn" data-wgadd="Magnets|50" data-guard>+ Magnets</button><button type="button" class="pd-btn" data-wgadd="RFID Tags|" data-guard>+ RFID tags</button></div>`;
}
function wireWg(root) {
  $$("[data-wg]", root).forEach(tr => {
    const l = () => (W.q?.lines || []).find(x => x.id === Number(tr.getAttribute("data-wg")));
    $$("input", tr).forEach(i => i.addEventListener("change", async () => {
      const x = l(); if (!x) return;
      const over = i.hasAttribute("data-wgqty") ? { qty: num(i.value) } : { unit_price: num(i.value) };
      try { await putLine(x, over); setSaved("Saved"); } catch (e) { setSaved("Couldn't save: " + errText(e), true); }
      i.blur(); afterEdit();
    }));
  });
  $$("[data-wgadd]", root).forEach(b => b.addEventListener("click", async () => {
    const [label, price] = b.getAttribute("data-wgadd").split("|"), set = curSet();
    if (linesOf(set).some(l => l.section_code === "wire_guidance_additional" && l.label === label)) return;
    await saveLine({ metric_set_id: set.id, section_code: "wire_guidance_additional", line_kind: "free_form", sort_order: 5, label, qty: 1, unit_price: num(price), notes: null });
    root.innerHTML = wgHtml(set); wireWg(root);
  }));
}

async function newArea(label, { option = false, instead = false, env = null, sameTrip = true } = {}) {
  const r = await api("/quoting/metric-sets", { method: "POST", body: JSON.stringify({ estimate_id: W.q.estimateId, kind: "option", label }) });
  const b = baseSet(), patch = { scissor_lifts_per_crew: num(b?.scissor_lifts_per_crew), forklifts_per_crew: num(b?.forklifts_per_crew) };
  if (sameTrip && !instead) patch.mobilizations = 0;
  if (option && !instead) { patch.scissor_lifts_per_crew = 0; patch.forklifts_per_crew = 0; }
  if (option) patch.is_enabled = 0;
  if (env && env !== "Ambient") patch.installation_environment = env;
  await api(`/quoting/metric-sets/${r.id}`, { method: "PATCH", body: JSON.stringify(patch) });
  await reloadQuote();
  return W.q.sets.find(s => s.id === r.id);
}

// The RFQ's lines → the quote: each area gets its own tab (so its temperature only
// touches its own labor), optional work gets a tab that stays out of the price.
async function applyScope(skip = false) {
  const ex = W.sess.data.rfq?.extracted;
  if (!skip && ex && W.q) {
    const btn = $('[data-act="applyscope"]'); if (btn) { btn.disabled = true; btn.textContent = "Adding…"; }
    const areas = (ex.areas || []).length ? ex.areas : [{ name: "", environment: ex.environment }];
    const setOf = new Map([[areas[0].name, baseSet()]]);
    if (areas.length > 1) setF("base_area_name", areas[0].name);
    for (const a of areas.slice(1)) setOf.set(a.name, await newArea(a.name, { env: ENV_NAME[a.environment], sameTrip: F().same_trip !== "no" }));
    const drafts = [...W.draftRows];
    let frames = 0; const small = [];
    for (const it of ex.scope_items || []) {
      if (it.part === "frame" && !it.productivity_item_id) { if (!it.optional && it.action !== "remove") frames += num(it.quantity); continue; }
      if (it.part === "anchor" && it.action === "remove") continue;      // the "old floor anchors" question covers these
      let set = setOf.get(it.area) || baseSet();
      if (it.optional) {
        const instead = it.option_type === "instead", nm = `${instead ? "Instead" : "Option"}: ${it.option_name || it.description || "extra work"}`.slice(0, 60);
        if (!setOf.has(nm)) setOf.set(nm, await newArea(nm, { option: true, instead, env: set.installation_environment }));
        set = setOf.get(nm);
      }
      if (it.part === "hardware" && !it.productivity_item_id) {
        if (it.opi_supplies) await saveMaterial(set, null, { label: String(it.description || "Hardware").slice(0, 120), qty: num(it.quantity) || null, unit_price: 0 });
        small.push(`${it.quantity ? d1(it.quantity) + " × " : ""}${plain(it)}`);
        continue;
      }
      const cat = CATEGORY_SECTION[it.category] ? it.category : null;
      if (cat === "Wire Guidance" && num(it.quantity) > 0) {       // the feet drive every wire guidance row
        const cur = W.q.sets.find(s => s.id === set.id);
        if (num(cur.wire_guidance_linear_footage) !== num(it.quantity)) await patchSet(cur, { wire_guidance_linear_footage: num(it.quantity) });
        continue;
      }
      const item = it.productivity_item_id ? (W.q.prodRates || []).find(p => p.id === it.productivity_item_id) : null;
      if (item && num(it.quantity) > 0) { await addScope(set, item, num(it.quantity), it.description || null); continue; }
      drafts.push({ key: Math.random().toString(36).slice(2), setId: set.id, category: cat || "Teardrop Racking", itemId: item ? item.id : null,
                    qty: it.quantity || "", hint: it.description || "", part: it.part || "", action: it.action || "" });
    }
    if (frames) setF("frame_count", frames);
    if (small.length) setF("no_labor", small);
    const own = (ex.scope_items || []).filter(i => i.part === "anchor" && i.action !== "remove" && i.productivity_item_id && num(i.quantity) > 0);
    if (own.length) { setF("anchor_scope", "rfq"); if (own.some(i => i.opi_supplies)) await ACTIONS.setAnchorSupply("no"); }
    setDrafts(drafts);
    if (ex.frames_arrive === "knocked_down" && frames) await ACTIONS.setFrames("knocked_down");
    await syncDrillBits();
    scheduleSync();
  }
  W.sess.data.scope_applied = true;
  saveSession({ scope_applied: true });
  rerender();
}

// ── Step 4: Crew & schedule ──────────────────────────────────────────────────
function endHint() {
  const row = W.q?.row; const r = W.r;
  if (!row?.start_date || !r?.durationWeeks) return "";
  const d = new Date(row.start_date + "T00:00:00");
  d.setDate(d.getDate() + Math.ceil(r.durationWeeks * 7));
  return `About ${d.toISOString().slice(0, 10)} at ${d1(r.durationWeeks)} weeks.`;
}
function step4() {
  if (!W.q) return needQuote();
  const row = W.q.row, set = curSet(), many = setsList().length > 1;
  const sizes = (lookups().crew_size || []).map(r => [r.key, r.key]);
  const ovr = set?.rack_install_labor_day_override;
  return `
    <div class="etx-kpis">
      <div><span>Production days</span><b data-live="prod">${liveValue("prod")}</b><small>from the scope lines at this pace</small></div>
      <div><span>Labor days (crew-days)</span><b data-live="labor">${liveValue("labor")}</b><small>with the time adder × environment, rounded up</small></div>
      <div><span>Travel days</span><b data-live="travel">${liveValue("travel")}</b><small>per crew per trip × crews × trips</small></div>
      <div><span>On site</span><b data-live="dur">${liveValue("dur")}</b><small>(rack + downtime) ÷ crews + wire</small></div>
    </div>
    ${many ? `<div class="etx-mut">Labor days by hand, trips and downtime below are for <b>${esc(setName(set))}</b>. Switch areas on step 3.</div>` : ""}
    <div class="etx-fg">
      <div class="etx-f"><span>Crews</span>${seg("e:crew_count", [1, 2, 3, 4, 5, 6].map(n => [String(n), String(n)]), String(row.crew_count ?? ""), "data-guard")}</div>
      <div class="etx-f"><span>Crew size</span>${seg("e:crew_size", sizes.length ? sizes : [["Full", "Full"]], row.crew_size, "data-guard")}</div>
      <div class="etx-f wide"><span>Pace</span>
        <div class="etx-seg etx-pace" role="group">
          <button type="button" data-seg="e:estimate_type" data-v="Standard" aria-pressed="${(row.estimate_type || "Standard") === "Standard"}" data-guard>Standard <small data-live="stdPrice">${liveValue("stdPrice")}</small></button>
          <button type="button" data-seg="e:estimate_type" data-v="Aggressive" aria-pressed="${row.estimate_type === "Aggressive"}" data-guard>Aggressive <small data-live="aggPrice">${liveValue("aggPrice")}</small></button>
        </div>
        <div class="etx-mut">Standard ${d1(W.rStd?.productionDays)} production days, aggressive ${d1(W.rAgg?.productionDays)}.</div>
      </div>
      <label class="etx-f"><span>Labor days, set by hand</span><input type="number" min="0" step="0.5" class="input etx-n" data-sattr="rack_install_labor_day_override" value="${esc(num(ovr) > 0 ? ovr : "")}" placeholder="use the lines"><small class="etx-mut">For simple quotes or partial crews. Blank uses the scope lines.</small></label>
      <div class="etx-f"><span>Project-time adder</span>
        <span class="etx-row">${seg("e:project_time_budget_adder", [["Yes", "On"], ["No", "Off"]], row.project_time_budget_adder, "data-guard")}
        <input type="number" min="0" step="0.5" class="input etx-n" data-efnum="project_time_budget_pct" value="${esc(row.project_time_budget_pct ?? "")}" title="Percent"> %</span></div>
      <label class="etx-f"><span>Trips (mobilizations)</span><input type="number" min="0" step="1" class="input etx-n" data-sattr="mobilizations" value="${esc(num(set?.mobilizations) || "")}"></label>
      <div class="etx-f"><span>Break out mobilization?</span>${seg("e:breaking_out_mobilization", [["Yes", "Yes"], ["No", "No"]], row.breaking_out_mobilization, "data-guard")}</div>
      <label class="etx-f"><span>Downtime days</span><input type="number" min="0" step="0.5" class="input etx-n" data-sattr="downtime_labor_day_override" value="${esc(num(set?.downtime_labor_day_override) || "")}" placeholder="0"></label>
      <label class="etx-f"><span>Requested start</span><input type="date" class="input" data-edate="start_date" value="${esc(row.start_date || "")}"></label>
      <label class="etx-f"><span>Requested finish</span><input type="date" class="input" data-edate="end_date" value="${esc(row.end_date || "")}"><small class="etx-mut" data-live="end">${liveValue("end")}</small></label>
    </div>`;
}

// ── Step 5: Price review ─────────────────────────────────────────────────────
function similarTable() {
  const s = W.similar;
  if (!s) return `<div class="etx-empty">Similar jobs show once there's a customer, a state or some labor days.</div>`;
  if (!s.jobs.length) return `<div class="etx-empty">No similar past jobs found.</div>`;
  const chipFor = (st) => ({ won: "good", lost: "bad", declined: "quiet", sent: "info" }[st] || "quiet");
  return `
    <div class="etx-mut">${s.median_price_per_labor_day ? `Median ${s.median_basis === "won" ? "won " : ""}price per labor day: <b>${m$(s.median_price_per_labor_day)}</b>${W.r?.laborDays ? ` (this quote ${m$(W.r.price / W.r.laborDays)})` : ""}. ` : ""}${s.customer ? `This customer: ${s.customer.quotes} quotes, ${s.customer.won} won${s.customer.win_rate != null ? ` (${Math.round(s.customer.win_rate * 100)}%)` : ""}.` : ""}</div>
    <div class="etx-tablewrap"><table class="etx-table">
      <thead><tr><th>Job</th><th>Outcome</th><th class="etx-num">Price</th><th class="etx-num">Labor days</th><th class="etx-num">$ / day</th><th class="etx-num">OH&amp;P</th></tr></thead>
      <tbody>${s.jobs.map(j => `<tr>
        <td><b>${esc(j.title || "—")}</b><div class="etx-mut">${esc(j.customer_name || "")}${j.quote_number ? " · #" + esc(j.quote_number) : ""}${j.rfq_received_date ? " · " + esc(j.rfq_received_date) : ""} · <i>${esc(j.why.join(", "))}</i></div></td>
        <td><span class="etx-chip ${chipFor(j.status)}">${esc(j.status)}</span></td>
        <td class="etx-num">${m$(j.contract_value)}</td><td class="etx-num">${j.labor_days != null ? d1(j.labor_days) : "—"}</td>
        <td class="etx-num">${j.labor_days ? m$(j.contract_value / j.labor_days) : "—"}</td>
        <td class="etx-num">${j.ohp_pct != null ? d1(j.ohp_pct) + "%" : "—"}</td></tr>`).join("")}</tbody>
    </table></div>`;
}
function step5() {
  if (!W.q) return needQuote();
  const r = W.r, row = W.q.row;
  const cmp = (lbl, x, key) => `
    <div class="etx-cmp ${(row.estimate_type || "Standard") === key ? "on" : ""}">
      <div class="etx-k">${lbl}</div><b>${m$(x?.price)}</b>
      <div class="etx-mut">${d1(x?.laborDays)} labor days · ${d1(x?.durationWeeks)} wks · margin ${pctS(x?.margin)}</div>
      ${(row.estimate_type || "Standard") === key ? `<span class="etx-chip good">In use</span>` : `<button type="button" class="pd-btn" data-seg="e:estimate_type" data-v="${key}" data-guard>Use ${lbl.toLowerCase()}</button>`}
    </div>`;
  const bundles = r.bundles.filter(b => Math.abs(b.total) > 0.5).map(b => `
    <details class="etx-bundle"><summary><span>${esc(b.title)}</span><b>${m$(b.total)}</b></summary>
      ${b.lines.filter(([, v]) => Math.abs(v) > 0.5).map(([l, v]) => `<div><span>${esc(l)}</span><span>${m$(v)}</span></div>`).join("")}
    </details>`).join("") || `<div class="etx-empty">Nothing priced yet.</div>`;
  const tgt = (k, l) => `<label class="etx-f"><span>${l}</span><span class="etx-row"><input type="number" step="0.5" class="input etx-n" data-efnum="${k}" value="${esc(row[k] ?? "")}"> %</span></label>`;
  return `
    <div class="etx-kpis big">
      <div><span>Price to customer</span><b>${m$(r.price)}</b></div>
      <div><span>OH&amp;P</span><b>${m$(r.ohp)}</b><small>margin ${pctS(r.margin)}</small></div>
      <div><span>Cost</span><b>${m$(r.cost)}</b><small>buffer ${m$(r.buffer)}</small></div>
      <div><span>Labor days</span><b>${d1(r.laborDays)}</b><small>${d1(r.durationWeeks)} week${r.durationWeeks === 1 ? "" : "s"} on site</small></div>
    </div>
    <div class="etx-two">
      <div><div class="etx-k">Standard or aggressive pace</div><div class="etx-cmps">${cmp("Standard", W.rStd, "Standard")}${cmp("Aggressive", W.rAgg, "Aggressive")}</div>
        <div class="etx-mut">Rentals are sized for the pace in use; switching re-sizes them.</div></div>
      <div><div class="etx-k">What makes up the price</div>${bundles}</div>
    </div>
    <div class="etx-sub"><div class="etx-k">Margin targets (OH&amp;P)</div>
      <div class="etx-fg">${tgt("rack_install_profit_target", "Rack install")}${tgt("rental_rack_profit_target", "Rentals")}${tgt("mobilization_profit_target", "Mobilization")}${tgt("wire_guidance_profit_target", "Wire guidance")}</div></div>
    <div class="etx-sub"><div class="etx-k">Similar past jobs</div><div id="etxSimilar">${similarTable()}</div></div>`;
}

// ── Step 6: Deliver ──────────────────────────────────────────────────────────
const PDF_KEY = (id) => `opi_pdf_model_${id}`;
const pdfOpts = () => ({ bom: F().bom || "", dayRate: F().day_rate_on ? { days: num(F().day_rate_days), price: num(F().day_rate_price) } : null });
function step6() {
  if (!W.q) return needQuote();
  const r = W.r, row = W.q.row, f = F();
  const exc = currentExceptions().filter(x => x.sev === "bad" && !isAck(x.id));
  const openQ = locked() ? [] : openRequired(questionCtx());
  const checks = [
    [!!row.customer_display_name, "Customer", row.customer_display_name || "missing"],
    [!!(row.contact_id || row.contact_first), "Contact", [row.contact_first, row.contact_last].filter(Boolean).join(" ") || "none picked"],
    [r.laborDays > 0, "Labor days", r.laborDays > 0 ? d1(r.laborDays) : "none yet"],
    [r.price > 0, "Price", m$(r.price)],
    [!!(row.start_date || f.requested_start_date), "Start date", row.start_date || f.requested_start_date || "not given"],
    [!exc.length, "Red flags", exc.length ? `${exc.length} not cleared` : "none open"],
    [!openQ.length, "Questions", openQ.length ? `${openQ.length} not answered` : "all answered"],
  ];
  const sent = W.sent;
  return `
    <div class="etx-checks">${checks.map(([ok, l, v]) => `<div class="${ok ? "ok" : "no"}"><span>${ok ? "✓" : "!"}</span><b>${esc(l)}</b><small>${esc(String(v))}</small></div>`).join("")}</div>
    ${sent ? sentHtml(sent) : ""}
    ${customerQuestions().length ? `<div class="etx-note ${sent ? "" : "warn"}" data-custqs><b>Ask the customer (${customerQuestions().length})</b>
      <ol class="etx-qlist">${customerQuestions().map(q => `<li>${esc(q)}</li>`).join("")}</ol>
      <div class="etx-row"><button type="button" class="pd-btn" data-act="copyqs">Copy as an email</button><span class="etx-mut">${sent ? "They're in the email above too." : "They'll also be in the email you send with the quote."}</span></div></div>` : ""}
    <div data-pdf></div>`;
}
function sentHtml(s) {
  const row = W.q.row, f = F();
  const first = (row.contact_first || (f.contact_name || "").split(" ")[0] || "").trim();
  const body = `${first ? "Hi " + first + "," : "Hello,"}\n\nAttached is OnPoint Installers quote #${row.quote_number || ""} for ${row.quote_description || "the work"}${row.project_city ? " in " + [row.project_city, row.project_state].filter(Boolean).join(", ") : ""}: ${m$(s.total)}.\n\nWe've planned ${d1(W.r.laborDays)} labor days, about ${d1(W.r.durationWeeks)} weeks on site${row.start_date ? " starting around " + row.start_date : ""}. ${customerQuestions().length ? `Could you also confirm a few things for us?\n${customerQuestions().map((q, i) => `${i + 1}. ${q}`).join("\n")}\n\n` : ""}Let me know if you have any questions or want to adjust the scope.\n\nThank you,\n${row.quoted_by || ""}`;
  return `<div class="etx-note good"><b>Sent and filed.</b> ${esc(s.filename || "PDF")} is in the job's “4 Quotes” folder, the Pipeline row is updated (stage Sent) and this revision is locked.
    <div class="etx-k" style="margin-top:8px">Email to the customer</div>
    <textarea class="input etx-ta" rows="${customerQuestions().length ? 14 : 7}" data-email>${esc(body)}</textarea>
    <div class="etx-row"><button type="button" class="pd-btn" data-act="copyemail">Copy email text</button><a class="pd-btn" href="#/pipeline?q=${encodeURIComponent(row.quote_number || "")}">Open on the Pipeline</a></div></div>`;
}
// The draft PDF remembers what it was built with (_auto). A line nobody has touched
// follows the quote; a line someone reworded or repriced stays as they left it.
const stampAuto = (m) => ({ ...m, _auto: Object.fromEntries(m.lines.map((l, i) => [`${l.label}|${i}`, [l.description, l.qty, l.rate, l.amount]])) });
function followQuote(old, now) {
  const was = old._auto || {}, seen = new Set();
  const key = (l) => { const k = Object.keys(was).find(x => x.startsWith(l.label + "|") && !seen.has(x)); if (k) seen.add(k); return k; };
  const pool = now.lines.map(l => ({ ...l }));
  const lines = old.lines.map(l => {
    const a = was[key(l)], i = pool.findIndex(x => x.label === l.label), n = i >= 0 ? pool.splice(i, 1)[0] : null;
    if (!n) return a && String(a[0]) === String(l.description) && num(a[3]) === num(l.amount) && num(l.amount) ? null : l;   // gone from the quote
    const emptyScope = /Scope of work \(BOM\):\s*$/.test(l.description || "");
    const same = a ? String(a[0]) === String(l.description) : emptyScope, priced = a ? num(a[1]) === num(l.qty) && num(a[2]) === num(l.rate) && num(a[3]) === num(l.amount) : false;
    return { ...l, ...(same || emptyScope ? { description: n.description } : {}), ...(priced ? { qty: n.qty, rate: n.rate, amount: n.amount } : {}) };
  }).filter(Boolean);
  const at = lines.findIndex(l => /dumpster|payment terms/i.test(l.label || ""));
  const added = pool.filter(l => old._auto && !Object.keys(was).some(k => k.startsWith(l.label + "|")));
  lines.splice(at < 0 ? lines.length : at, 0, ...added);
  return { ...old, lines, _auto: now._auto };
}
async function mountDeliver() {
  const host = $("[data-pdf]");
  if (!host || !W.q) return;
  if (!W.dfl) W.dfl = await api("/estimates/pdf-defaults").catch(() => ({}));
  if (!W || !$("[data-pdf]")) return;
  const id = W.q.estimateId;
  let model = null;
  try { model = JSON.parse(localStorage.getItem(PDF_KEY(id)) || "null"); } catch (_) { model = null; }
  const isLocked = locked(), fresh = () => stampAuto(buildPdfModel(W.q, W.dfl, pdfOpts()));
  if (!(model && Array.isArray(model.lines))) model = fresh();
  else if (!isLocked) { model = followQuote(model, fresh()); try { localStorage.setItem(PDF_KEY(id), JSON.stringify(model)); } catch (_) { /* ignore */ } }
  const ed = mountPdfEditor(host, {
    model,
    onChange: (m) => { try { localStorage.setItem(PDF_KEY(id), JSON.stringify(m)); } catch (_) { /* ignore */ } },
    onPreview: (m, e) => callPdf(m, false).catch(err => e.setMessage("Preview failed: " + errText(err))),
    hintHtml: `Amounts come from the price on step 5. Edit the scope wording, bill-to and stipulations; the Estimate page's PDF tab shows the same draft.`,
    toolbar: { html: `<button type="button" data-rebuild class="text-[11px] font-semibold text-blue-600 hover:underline">↺ Rebuild from the price</button>`,
      wire: (root, api2) => root.querySelector("[data-rebuild]")?.addEventListener("click", () => {
        if (!confirm("Rebuild the PDF lines from the current price? Your wording edits on this quote will be replaced.")) return;
        const m = fresh();
        try { localStorage.setItem(PDF_KEY(id), JSON.stringify(m)); } catch (_) { /* ignore */ }
        api2.setModel(m);
      }) },
    actions: isLocked
      ? { html: `<span class="text-[11px] text-amber-700 font-semibold">Locked: sent already</span>` }
      : { html: `<button type="button" class="btn-primary" data-send>Save &amp; send</button>`,
          wire: (root, api2) => root.querySelector("[data-send]")?.addEventListener("click", () => saveAndSend(api2)) },
    footHtml: `<div class="text-[11px] text-black/45 px-1 text-right">Save &amp; send files the PDF in “4 Quotes”, updates the Pipeline and locks this revision.</div>`,
  });
  // A PDF built before the price changed would send stale amounts: say so.
  const priced = W.r?.price || 0, total = pdfModelTotal(ed.getModel());
  const pricedLines = ed.getModel().lines.filter(l => num(l.amount) > 0 && !/dumpster/i.test(l.label || ""));
  const pricedSum = pricedLines.reduce((s, l) => s + num(l.amount), 0);
  if (!isLocked && priced && Math.abs(pricedSum - priced) > 1) {
    ed.setMessage(`Heads up: the PDF lines add to ${m$(pricedSum)} but the price is ${m$(priced)}. Use “Rebuild from the price” unless the difference is on purpose.`);
  } else if (total && !isLocked) ed.setMessage("");
}
async function callPdf(model, save) {
  const resp = await fetch(`/api/estimates/${W.q.estimateId}/pdf`, {
    method: "POST", headers: { "Content-Type": "application/json", "Authorization": "Bearer " + getToken() },
    body: JSON.stringify(buildPdfPayload(model, save)),
  });
  if (!resp.ok) throw new Error((await resp.text()).slice(0, 200));
  if (save) return resp.json();
  window.open(URL.createObjectURL(await resp.blob()), "_blank");
  return null;
}
// The Estimate page's Save & Send, same three calls: file the PDF, update the
// Pipeline row, lock the revision.
async function saveAndSend(ed) {
  const bad = currentExceptions().filter(x => x.sev === "bad" && !isAck(x.id));
  const qc = questionCtx(), openQ = openRequired(qc);
  const msg = (openQ.length ? `Not answered yet:\n${openQ.map(s => "• " + txt(s.q.ask, qc)).join("\n")}\n\n` : "") + (bad.length ? `There ${bad.length === 1 ? "is 1 red flag" : `are ${bad.length} red flags`} not cleared (${bad.map(b => b.title).join("; ")}).\n\n` : "")
    + "Save & send this estimate?\n\nThis files the PDF in “4 Quotes”, updates the Pipeline row and locks this quote (start a new revision to edit later).";
  if (!confirm(msg)) return;
  const model = ed.getModel();
  ed.setMessage("Sending…");
  try {
    const j = await callPdf(model, true);
    if (W.q.row.opportunity_id) {
      try { await api(`/opportunities/by-estimate/${W.q.estimateId}/sync-metrics`, { method: "POST", body: JSON.stringify(syncMetrics(W.q, pdfModelTotal(model))) }); } catch (_) { /* filed anyway */ }
    }
    await api(`/estimates/${W.q.estimateId}/lock`, { method: "POST" });
    W.sent = { filename: j?.filename, total: pdfModelTotal(model) };
    saveSession({ sent: { at: new Date().toISOString(), total: W.sent.total, filename: W.sent.filename } }, true);
    W.q.row = await api(`/estimates/${W.q.estimateId}`);
    renderAll();
  } catch (e) { ed.setMessage("Send failed: " + errText(e)); }
}

// ── Live price panel ─────────────────────────────────────────────────────────
function currentExceptions() {
  return evaluateRules({ f: F(), row: W.q?.row || null, lines: W.q?.lines || [], r: W.r, similar: W.similar });
}
const isAck = (id) => !!(W.sess.data.acknowledged || {})[id];
function renderPanel() {
  const el = $("#etxPanel");
  if (!el || !W || !onPage()) return;
  const r = W.r;
  const exc = currentExceptions();
  const open = exc.filter(x => !isAck(x.id));
  const sim = W.similar?.jobs || [];
  const openN = locked() || unread() ? 0 : openRequired(questionCtx()).length, asks = customerQuestions();
  const price = r ? `
      <div class="etx-k">Price to customer</div>
      <div class="etx-pv">${m$(r.price)}</div>
      <div class="etx-pm"><span>Margin <b>${pctS(r.margin)}</b></span><span>OH&amp;P <b>${m$(r.ohp)}</b></span></div>
      <div class="etx-meters">
        <div><span>Labor days</span><b>${d1(r.laborDays)}</b></div>
        <div><span>On site</span><b>${d1(r.durationWeeks)} wk</b></div>
        <div><span>Crews</span><b>${r.crewCount || "—"}</b></div>
        <div><span>Travel days</span><b>${d1(r.travelDays)}</b></div>
      </div>
      <div class="etx-pace-mini"><span class="${r.estimateType === "Standard" ? "on" : ""}">Standard ${m$(W.rStd?.price)}</span><span class="${r.estimateType === "Aggressive" ? "on" : ""}">Aggressive ${m$(W.rAgg?.price)}</span></div>
      ${openN ? `<div class="etx-draftnote">Not final: ${openN} question${openN === 1 ? "" : "s"} still open</div>` : ""}
      <div class="etx-sync">${W.syncing ? "Updating rentals…" : "Same engine as the Estimate page"}</div>`
    : `<div class="etx-k">Price to customer</div><div class="etx-pv etx-mut">—</div><div class="etx-mut">Pricing starts once the customer is picked and the quote opens (step 2).</div>`;
  const sevIcon = { bad: "!", warn: "!", info: "i" };
  const excHtml = exc.length ? exc.map(x => `
      <div class="etx-exc ${x.sev} ${isAck(x.id) ? "ack" : ""}">
        <span class="etx-exc-i">${sevIcon[x.sev]}</span>
        <div><b>${esc(x.title)}</b><p>${esc(x.body)}</p>
          ${isAck(x.id) ? `<small>Checked</small>` : `<button type="button" data-ack="${x.id}">Checked</button>`} <button type="button" data-step="${x.step}" class="etx-exc-go">Step ${x.step}</button></div>
      </div>`).join("") : `<div class="etx-mut">Nothing flagged.</div>`;
  const simHtml = sim.length ? sim.slice(0, 3).map(j => `
      <div class="etx-simr"><div><b>${esc(j.title || "—")}</b><small>${esc(j.customer_name || "")} · ${esc(j.status)}</small></div><div class="etx-num"><b>${m$(j.contract_value)}</b><small>${j.labor_days != null ? d1(j.labor_days) + " d" : ""}</small></div></div>`).join("")
    + (W.similar?.median_price_per_labor_day ? `<div class="etx-mut">Median ${m$(W.similar.median_price_per_labor_day)} per labor day.</div>` : "")
    : `<div class="etx-mut">${W.similar ? "None found yet." : "Shows once there's a customer or a state."}</div>`;
  el.innerHTML = `
    <div class="etx-sheet ${W.sheetOpen ? "open" : ""}">
      <button type="button" class="etx-sheet-bar" data-act="sheet" aria-expanded="${W.sheetOpen}">
        <span><small>Price</small><b>${r ? m$(r.price) : "—"}</b></span>
        <span><small>Margin</small><b>${r ? pctS(r.margin) : "—"}</b></span>
        <span><small>Labor days</small><b>${r ? d1(r.laborDays) : "—"}</b></span>
        <span class="etx-sheet-f">${open.filter(x => x.sev !== "info").length ? `<em>${open.filter(x => x.sev !== "info").length}</em>` : ""}${W.sheetOpen ? "▾" : "▴"}</span>
      </button>
      <div class="etx-sheet-body">
        <div class="card etx-pc">${price}</div>
        ${asks.length && !locked() ? `<div class="card etx-pc"><div class="etx-hd"><div class="etx-k">For the customer</div><span class="etx-mut">${asks.length} question${asks.length === 1 ? "" : "s"}</span></div>
          <details class="etx-asks" ${W.asksOpen ? "open" : ""}><summary>Show them</summary><ol>${asks.map(a => `<li>${esc(a)}</li>`).join("")}</ol></details>
          <button type="button" class="pd-btn" data-act="copyqs">Copy as an email</button></div>` : ""}
        <div class="card etx-pc"><div class="etx-hd"><div class="etx-k">To check</div><span class="etx-mut">${open.length} open</span></div>${excHtml}</div>
        <div class="card etx-pc"><div class="etx-hd"><div class="etx-k">Similar past jobs</div>${sim.length > 3 ? `<button type="button" class="etx-link" data-step="5">all ${sim.length}</button>` : ""}</div>${simHtml}</div>
      </div>
    </div>`;
  const asksBox = $(".etx-asks", el); if (asksBox) asksBox.addEventListener("toggle", () => { W.asksOpen = asksBox.open; });
}

// ── events ───────────────────────────────────────────────────────────────────
async function onClick(e) {
  const t = e.target.closest("button, [data-step], [data-act]");
  if (!t || !W) return;
  if (t.hasAttribute("data-step") && !t.hasAttribute("data-seg")) { e.preventDefault(); goStep(Number(t.getAttribute("data-step"))); return; }
  if (t.hasAttribute("data-ack")) {
    const id = t.getAttribute("data-ack");
    W.sess.data.acknowledged = { ...(W.sess.data.acknowledged || {}), [id]: true };
    saveSession({ acknowledged: { [id]: true } });
    renderPanel(); renderRail();
    return;
  }
  const act = t.getAttribute("data-act");
  if (act === "sheet") { W.sheetOpen = !W.sheetOpen; renderPanel(); return; }
  if (act === "start") return startQuote();
  if (act === "nextq") {
    W.nudged = W.step;
    renderNav();
    const box = $(".etx-q.req"); if (box) { $$(".etx-q.req").forEach(b => b.classList.add("nudge")); box.scrollIntoView({ block: "center", behavior: "smooth" }); }
    return;
  }
  if (act === "copyqs") { try { await navigator.clipboard.writeText(customerEmail()); t.textContent = "Copied"; } catch (_) { window.prompt("Copy this:", customerEmail()); } return; }
  if (act === "read") return readRfq();
  if (act === "applyscope") return applyScope(false);
  if (act === "skipscope") return applyScope(true);
  if (act === "copyemail") { const ta = $("[data-email]"); try { await navigator.clipboard.writeText(ta.value); t.textContent = "Copied"; } catch (_) { ta.select(); } return; }
  if (locked() && act) return;
  if (act === "addline") { setDrafts([...W.draftRows, { key: Math.random().toString(36).slice(2), setId: curSet().id, category: "Teardrop Racking", itemId: null, qty: "", hint: "" }]); rerender(); return; }
  if (act === "addarea") {
    t.disabled = true;
    try { W.areaId = (await newArea(`Area ${setsList().length + 1}`, { sameTrip: F().same_trip !== "no" })).id; } catch (e) { setSaved("Couldn't add it: " + errText(e), true); }
    scheduleSync(); rerender(); $("[data-areaname]")?.select();
    return;
  }
  if (act === "addoption" || act === "addinstead") {
    const name = prompt(act === "addoption" ? "What's the extra work? (e.g. Wire decking)" : "What's different about this option? It starts as a copy of the main scope.");
    if (!name || !name.trim()) return;
    t.disabled = true; setSaved("Adding…");
    try {
      if (act === "addoption") W.areaId = (await newArea(`Option: ${name.trim()}`.slice(0, 60), { option: true })).id;
      else {
        const d = await api(`/quoting/metric-sets/${baseSet().id}/duplicate`, { method: "POST" });
        await api(`/quoting/metric-sets/${d.id}`, { method: "PATCH", body: JSON.stringify({ label: `Instead: ${name.trim()}`.slice(0, 60), is_enabled: 0 }) });
        await reloadQuote(); W.areaId = d.id;
      }
      setSaved("Saved");
    } catch (e) { setSaved("Couldn't add it: " + errText(e), true); }
    scheduleSync(); rerender();
    return;
  }
  if (act === "delarea") {
    const s = curSet();
    if (s.kind === "base" || !confirm(`Remove "${setName(s)}" and its lines from this quote?`)) return;
    try { await api(`/quoting/metric-sets/${s.id}`, { method: "DELETE" }); setDrafts(W.draftRows.filter(d => d.setId !== s.id)); W.areaId = null; await reloadQuote(); } catch (e) { setSaved("Couldn't remove it: " + errText(e), true); }
    scheduleSync(); rerender();
    return;
  }
  if (act === "addcontact") return addContactFromRfq();
  if (act === "addmat" || act === "addpermit") {
    const set = curSet();
    const n = (W.q.lines || []).filter(l => l.metric_set_id === set.id && l.section_code === "materials_rack_install").length;
    await saveLine({ metric_set_id: set.id, section_code: "materials_rack_install", line_kind: "free_form", sort_order: n,
      label: act === "addpermit" ? "Permits / fees" : "New material", qty: 1, unit_price: 0 });
    renderMain();
    return;
  }
}

async function addContactFromRfq() {
  const f = F(), cq = W.q?.row?.customer_qbo_id || f.customer_qbo_id;
  const parts = (f.contact_name || "").trim().split(/\s+/);
  try {
    const r = await api("/contacts", { method: "POST", body: JSON.stringify({ customer_qbo_id: cq, first_name: parts[0] || null,
      last_name: parts.slice(1).join(" ") || null, email: f.contact_email || null, phone: f.contact_phone || null, title: f.contact_title || null }) });
    await loadContacts();
    await pickContact(r.contact.id);
    renderMain();
  } catch (err) { setSaved("Couldn't add the contact: " + errText(err), true); }
}
async function pickContact(id) {
  const c = (W.contacts || []).find(x => String(x.id) === String(id));
  setF("contact_id", id ? Number(id) : null);
  if (W.q && !locked()) {
    await patchEstimate({ contact_first: c?.first_name || (c?.full_name || "").split(" ")[0] || null,
                          contact_last: c?.last_name || (c?.full_name || "").split(" ").slice(1).join(" ") || null });
    if (W.sess.opportunity_id) { try { await api(`/opportunities/${W.sess.opportunity_id}`, { method: "PATCH", body: JSON.stringify({ contact_id: id ? Number(id) : null }) }); } catch (_) { /* ignore */ } }
  }
}

function wireStep() {
  const main = $("#etxMain");
  // areas and options
  $$("[data-area]", main).forEach(b => b.addEventListener("click", () => { W.areaId = Number(b.getAttribute("data-area")); renderMain(); }));
  $$("[data-areain]", main).forEach(b => b.addEventListener("click", async () => { await patchSet(curSet(), { is_enabled: Number(b.getAttribute("data-areain")) }); rerender(); }));
  const an = $("[data-areaname]", main);
  if (an) an.addEventListener("change", async () => {
    const s = curSet(), v = an.value.trim(); if (!v) return;
    if (s.kind === "base") setF("base_area_name", v); else await patchSet(s, { label: v });
    renderMain();
  });
  // step-1 tabs
  $$("[data-itab]", main).forEach(b => b.addEventListener("click", () => {
    W.intakeTab = b.getAttribute("data-itab");
    if (W.intakeTab === "type" && !W.sess.data.rfq?.mode) saveSession({ rfq: { ...(W.sess.data.rfq || {}), mode: "manual" } });
    renderMain();
  }));
  // session fields (and, where the quote has a matching column, the quote too)
  $$("[data-f]", main).forEach(el => {
    const key = el.getAttribute("data-f"), ef = el.getAttribute("data-ef");
    el.addEventListener("input", () => {
      F()[key] = el.value;
      if (key === "project_title" || key === "customer_search") renderTop();
    });
    el.addEventListener("change", () => {
      setF(key, el.value);
      if (ef && W.q) patchEstimate({ [ef]: el.value || null });
      if (key === "state" || key === "city") { scheduleSimilar(); loadPractice(300); }
    });
  });
  const ta = $("[data-rfqtext]", main);
  if (ta) ta.addEventListener("change", () => saveSession({ rfq: { ...(W.sess.data.rfq || {}), text: ta.value } }));
  // files
  const fin = $("[data-files]", main), drop = $("[data-drop]", main);
  const addFiles = (list) => { for (const fl of list) if (!W.files.some(x => x.name === fl.name && x.size === fl.size)) W.files.push(fl); renderMain(); };
  if (fin) fin.addEventListener("change", () => addFiles(Array.from(fin.files || [])));
  if (drop) {
    drop.addEventListener("dragover", (ev) => { ev.preventDefault(); drop.classList.add("over"); });
    drop.addEventListener("dragleave", () => drop.classList.remove("over"));
    drop.addEventListener("drop", (ev) => { ev.preventDefault(); drop.classList.remove("over"); addFiles(Array.from(ev.dataTransfer?.files || [])); });
  }
  $$("[data-rmfile]", main).forEach(b => b.addEventListener("click", () => { W.files.splice(Number(b.getAttribute("data-rmfile")), 1); renderMain(); }));
  // segmented controls: f:<session key> | e:<estimate column> | s:<base-set column>
  $$("[data-seg]", main).forEach(b => b.addEventListener("click", async () => {
    if (locked() && !b.getAttribute("data-seg").startsWith("f:")) return;
    const [kind, key] = b.getAttribute("data-seg").split(":");
    const v = b.getAttribute("data-v");
    $$(`[data-seg="${b.getAttribute("data-seg")}"]`, main).forEach(x => x.setAttribute("aria-pressed", String(x === b)));
    if (kind === "f") { setF(key, v); renderPanel(); renderRail(); return; }
    if (kind === "e") { if (key === "crew_count") setF("crews_ok", true); await patchEstimate({ [key]: key === "crew_count" ? Number(v) : v }); if (["estimate_type", "crew_count"].includes(key) && W.step === 5) renderMain(); else if (key === "crew_size") renderMain(); return; }
    if (kind === "s") { 
      if (key === "installation_environment" && curSet()?.kind === "base") setF("environment", Object.keys(ENV_NAME).find(k => ENV_NAME[k] === v) || "ambient");
      await patchSet(curSet(), { [key]: v }); return;
    }
  }));
  // customer search
  const cq = $("[data-cust-q]", main), dd = $("[data-cust-dd]", main);
  if (cq) {
    let tmr = null;
    const search = async () => {
      const q = cq.value.trim();
      try {
        const list = (await api(`/contacts/customer-options?q=${encodeURIComponent(q)}&limit=12`)).customers || [];
        dd.innerHTML = list.length ? list.map(c => `<button type="button" data-cust="${esc(c.qbo_id)}" data-name="${esc(c.name)}">${esc(c.name)}</button>`).join("") : `<div class="etx-mut" style="padding:8px 10px">No match. Add the customer in QuickBooks first.</div>`;
        dd.hidden = false;
        $$("[data-cust]", dd).forEach(btn => btn.addEventListener("mousedown", (ev) => {
          ev.preventDefault();
          dd.hidden = true;
          pickCustomer(btn.getAttribute("data-cust"), btn.getAttribute("data-name"));
        }));
      } catch (_) { dd.hidden = true; }
    };
    cq.addEventListener("input", () => { clearTimeout(tmr); tmr = setTimeout(search, 220); });
    cq.addEventListener("focus", search);
    cq.addEventListener("blur", () => setTimeout(() => { if (dd) dd.hidden = true; }, 150));
  }
  $$('input[name="etxOpp"]', main).forEach(rb => rb.addEventListener("change", () => setF("opportunity_id", rb.value ? Number(rb.value) : null)));
  const csel = $("[data-contact]", main);
  if (csel) csel.addEventListener("change", () => pickContact(csel.value));
  if (W.step === 2) autoPickCustomer();
  if (W.step === 2 && W.contacts == null && (W.q?.row?.customer_qbo_id || F().customer_qbo_id)) {
    Promise.all([loadContacts(), W.oppOptions == null ? loadOppOptions() : null]).then(() => { if (W.step === 2) renderMain(); });
  }
  // work-type chips
  $$("[data-work]", main).forEach(b => b.addEventListener("click", () => {
    const k = b.getAttribute("data-work");
    const cur = new Set(F().work_types || []);
    cur.has(k) ? cur.delete(k) : cur.add(k);
    setF("work_types", [...cur]);
    b.setAttribute("aria-pressed", String(cur.has(k)));
    loadPractice(300); rerender();
  }));
  // scope lines (saved)
  $$("tr[data-line]", main).forEach(tr => {
    const id = Number(tr.getAttribute("data-line"));
    const line = () => W.q.lines.find(l => l.id === id);
    const cat = $("[data-lcat]", tr), item = $("[data-litem]", tr), qty = $("[data-lqty]", tr);
    cat.addEventListener("change", () => { item.innerHTML = itemOptions(cat.value, null); });
    const save = async () => {
      const l = line(); if (!l || !item.value) return;
      if (item.value === "own") {
        await saveLine({ metric_set_id: l.metric_set_id, section_code: l.section_code, line_kind: "productivity", sort_order: l.sort_order ?? 0, productivity_rate_id: null,
          custom_std_per_day: num(l.custom_std_per_day), custom_agg_per_day: num(l.custom_agg_per_day), qty: qty.value === "" ? null : Number(qty.value), label: l.label, notes: l.notes, qty_formula: null }, id);
        refreshLive();
        return;
      }
      const p = (W.q.prodRates || []).find(x => String(x.id) === item.value);
      if (p.category === "Wire Guidance") { await deleteLine(id); await setWireFeet(curSet(), num(qty.value)); return; }
      await saveLine({ metric_set_id: l.metric_set_id, section_code: CATEGORY_SECTION[p.category], line_kind: "productivity",
        sort_order: l.sort_order ?? 0, productivity_rate_id: p.id, qty: qty.value === "" ? null : Number(qty.value),
        label: l.label, notes: l.notes, qty_formula: null }, id);
      if (SECTION_CATEGORY[l.section_code] === "Anchors" || p.category === "Anchors") await syncDrillBits();
      refreshLive();
    };
    item.addEventListener("change", save);
    qty.addEventListener("change", save);
  });
  $$("[data-ldel]", main).forEach(b => b.addEventListener("click", async () => { await deleteLine(Number(b.getAttribute("data-ldel"))); await syncDrillBits(); rerender(); }));
  $$("[data-wirefeet]", main).forEach(i => i.addEventListener("change", () => setWireFeet(curSet(), i.value)));
  $$("[data-wireuse]", main).forEach(b => b.addEventListener("click", () => setWireFeet(curSet(), b.getAttribute("data-wireuse"))));
  $$("[data-wiredel]", main).forEach(b => b.addEventListener("click", async () => {
    const set = curSet(), id = Number(b.getAttribute("data-wiredel"));
    await setWireFeet(set, 0);                                    // clears the materials, scrubber and slurry rows too
    if (linesOf(set).some(l => l.id === id)) { await deleteLine(id); rerender(); }
  }));
  // scope lines (drafts → saved once an item is picked)
  $$("tr[data-draft]", main).forEach(tr => {
    const key = tr.getAttribute("data-draft");
    const d = () => W.draftRows.find(x => x.key === key);
    const cat = $("[data-dcat]", tr), item = $("[data-ditem]", tr), qty = $("[data-dqty]", tr);
    cat.addEventListener("change", () => { d().category = cat.value; d().itemId = null; item.innerHTML = itemOptions(cat.value, null) + OWN; });
    qty.addEventListener("input", () => { d().qty = qty.value; });
    const commit = async () => {
      const dr = d(); if (!dr) return;
      dr.qty = qty.value; dr.itemId = item.value || null;
      setDrafts([...W.draftRows]);
      const rate = $("[data-drate]", tr);
      if (rate) dr.rate = rate.value;
      if (dr.itemId === "own") {
        if (!rate) { renderMain(); $(`tr[data-draft="${key}"] [data-drate]`)?.focus(); return; }
        if (!(num(dr.qty) > 0) || !(num(dr.rate) > 0)) return;
        setDrafts(W.draftRows.filter(x => x.key !== key));
        await saveLine({ metric_set_id: curSet().id, section_code: CATEGORY_SECTION[cat.value] || "miscellaneous", line_kind: "productivity", sort_order: scopeLines().length, productivity_rate_id: null,
          custom_std_per_day: num(dr.rate), custom_agg_per_day: Math.round(num(dr.rate) * 115) / 100, qty: num(dr.qty), label: (dr.hint || "Own rate").slice(0, 120), notes: null });
        rerender();
        return;
      }
      if (!dr.itemId || !(num(dr.qty) > 0)) return;
      const p = (W.q.prodRates || []).find(x => String(x.id) === dr.itemId);
      setDrafts(W.draftRows.filter(x => x.key !== key));
      if (p.category === "Wire Guidance") { await setWireFeet(curSet(), num(dr.qty)); return; }
      await addScope(curSet(), p, num(dr.qty), dr.hint || null);
      if (p.category === "Anchors") await syncDrillBits();
      rerender();
    };
    item.addEventListener("change", commit);
    qty.addEventListener("change", commit);
    $("[data-drate]", tr)?.addEventListener("change", commit);
  });
  $$("[data-ddel]", main).forEach(b => b.addEventListener("click", () => { setDrafts(W.draftRows.filter(x => x.key !== b.getAttribute("data-ddel"))); rerender(); }));
  // base-set attributes (lifts, labor-day override, trips, downtime, WG feet)
  $$("[data-sattr]", main).forEach(inp => inp.addEventListener("change", () => {
    const k = inp.getAttribute("data-sattr");
    const v = inp.value === "" ? null : Number(inp.value);
    const nullable = ["rack_install_labor_day_override", "downtime_labor_day_override"].includes(k);
    if (k === "wire_guidance_linear_footage") { setWireFeet(curSet(), v); return; }
    if (k === "mobilizations") setF("trips_ok", true);
    if (/_per_crew$/.test(k) && curSet().kind === "base") { const b = { ...baseSet(), [k]: v || 0 }; setF("lift_count", `${num(b.scissor_lifts_per_crew)}-${num(b.forklifts_per_crew)}`); }
    patchSet(curSet(), { [k]: v == null ? (nullable ? null : 0) : v });
  }));
  // estimate numeric fields + dates
  $$("[data-efnum]", main).forEach(inp => inp.addEventListener("change", async () => {
    if (inp.getAttribute("data-efnum") === "project_time_budget_pct") setF("time_adder_ok", true);
    await patchEstimate({ [inp.getAttribute("data-efnum")]: inp.value === "" ? null : Number(inp.value) });
    syncDayRate();
  }));
  $$("[data-edate]", main).forEach(inp => inp.addEventListener("change", async () => {
    const k = inp.getAttribute("data-edate");
    await patchEstimate({ [k]: inp.value || null });
    setF(k === "start_date" ? "requested_start_date" : "requested_end_date", inp.value || "");
    if (W.sess.opportunity_id) { try { await api(`/opportunities/${W.sess.opportunity_id}`, { method: "PATCH", body: JSON.stringify({ [k === "start_date" ? "target_start_date" : "target_end_date"]: inp.value || null }) }); } catch (_) { /* ignore */ } }
    refreshLive();
  }));
  // rentals with a rate (telehandler weeks) and other rentals (dumpster qty × price)
  $$("[data-rentqty]", main).forEach(inp => inp.addEventListener("change", () => {
    const l = W.q.lines.find(x => x.id === Number(inp.getAttribute("data-rentqty")));
    if (!l) return;
    saveLine({ metric_set_id: l.metric_set_id, section_code: l.section_code, line_kind: l.line_kind, sort_order: l.sort_order ?? 0,
      rental_rate_id: l.rental_rate_id, label: l.label, qty: inp.value === "" ? 0 : Number(inp.value), notes: l.notes }, l.id);
  }));
  const orSave = (id) => {
    const l = W.q.lines.find(x => x.id === id);
    if (!l) return;
    const q = $(`[data-orq="${id}"]`, main).value, p = $(`[data-orp="${id}"]`, main).value;
    saveLine({ metric_set_id: l.metric_set_id, section_code: l.section_code, line_kind: l.line_kind, sort_order: l.sort_order ?? 0,
      label: l.label, qty: q === "" ? null : Number(q), unit_price: p === "" ? null : Number(p),
      mobilizations: l.mobilizations ?? 1, notes: l.notes }, l.id);
  };
  $$("[data-orq], [data-orp]", main).forEach(inp => inp.addEventListener("change", () => orSave(Number(inp.getAttribute("data-orq") || inp.getAttribute("data-orp")))));
  const wg = $("#etxWg", main); if (wg) wireWg(wg);
  // materials
  $$("tr[data-mat]", main).forEach(tr => {
    const id = Number(tr.getAttribute("data-mat"));
    const go = async () => {
      const l = W.q.lines.find(x => x.id === id); if (!l) return;
      const lab = $("[data-mlabel]", tr).value, q = $("[data-mqty]", tr).value, p = $("[data-mprice]", tr).value;
      const saved = await saveLine({ metric_set_id: l.metric_set_id, section_code: l.section_code, line_kind: "free_form", sort_order: l.sort_order ?? 0,
        label: lab, qty: q === "" ? null : Number(q), unit_price: p === "" ? null : Number(p), notes: l.notes }, id);
      if (saved) tr.querySelector(".etx-num").textContent = m$(saved.ext_cost);
    };
    $$("input", tr).forEach(i => i.addEventListener("change", go));
  });
}
