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
import {
  loadQuote, computeQuote, syncAutoRows, buildPdfModel, syncMetrics,
  CATEGORY_SECTION, SECTION_CATEGORY, orderedSets,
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
      ${sessions.length ? `<div class="etx-tablewrap"><table class="etx-table"><thead><tr><th>Job</th><th>Quote</th><th>Where</th><th class="etx-num">Value</th><th>Updated</th></tr></thead><tbody>${rows}</tbody></table></div>`
        : `<div class="etx-empty">Nothing yet. Start one above.</div>`}
    </div>`;
  $$("[data-open]").forEach(tr => {
    const go = () => { location.hash = `#/estimating/${tr.getAttribute("data-open")}`; };
    tr.addEventListener("click", go);
    tr.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
  });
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
        step: 1, files: [], draftRows: [], contacts: null, lookupsLive: null, oppOptions: null,
        syncing: false, sheetOpen: false, intakeTab: null, sent: null, dfl: null, readMsg: "" };
  try {
    const [{ session }, status] = await Promise.all([
      api(`/estimating/sessions/${sid}`),
      api("/estimating/status").catch(() => ({ claude_ready: false })),
    ]);
    W.sess = session; W.claudeReady = !!status.claude_ready; W.step = session.step || 1;
    W.sess.data = W.sess.data || {}; W.sess.data.f = W.sess.data.f || {};
    if (session.estimate_id) await reloadQuote();
    else W.lookupsLive = await api("/quoting/lookup-values").catch(() => ({}));
  } catch (e) {
    $("#etxMain").innerHTML = `<div class="etx-empty" style="color:#b91c1c">Couldn't open: ${esc(errText(e))}</div>`;
    return;
  }
  $("#etx").addEventListener("click", onClick);
  renderAll();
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
      await syncAutoRows(W.q);
      if (!W || W.sid !== sid) return;
      W.q.lines = await api(`/quoting/metric-lines?estimate_id=${W.q.estimateId}`);
    } catch (_) { /* the panel keeps the last numbers */ }
    if (!W || W.sid !== sid) return;
    W.syncing = false;
    recompute();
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
  $("#etxRail").innerHTML = STEPS.map(s => {
    const st = W.step === s.n ? "cur" : stepState(s.n);
    const flags = exc.filter(x => x.step === s.n && !isAck(x.id) && x.sev !== "info").length;
    return `<button type="button" class="etx-st ${st}" data-step="${s.n}" ${W.step === s.n ? 'aria-current="step"' : ""}>
      <span class="etx-st-n">${st === "done" ? "✓" : s.n}</span>
      <span class="etx-st-t"><b>${esc(s.title)}</b><small>${esc(s.sub)}</small></span>
      ${flags ? `<span class="etx-st-f" title="${flags} to check">${flags}</span>` : ""}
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
  let nextBtn = "";
  if (s === 2 && !W.q) nextBtn = `<button class="btn-primary" data-act="start">Log the RFQ and open the quote →</button>`;
  else if (next) nextBtn = `<button class="btn-primary" data-step="${s + 1}">Next: ${esc(next.title)} →</button>`;
  $("#etxNav").innerHTML = `${s > 1 ? `<button class="btn-outline" data-step="${s - 1}">← Back</button>` : "<span></span>"}${nextBtn}`;
}

function guideHtml(step) {
  const s = STEPS[step - 1];
  const asked = W.sess.data.asked || {};
  return `<div class="etx-guide">
    <div class="etx-guide-q"><div class="etx-k">Questions to ask</div>
      ${s.ask.map((q, i) => { const k = `s${step}q${i}`; return `<label class="etx-ask"><input type="checkbox" data-ask="${k}" ${asked[k] ? "checked" : ""}><span>${esc(q)}</span></label>`; }).join("")}
    </div>
    <div class="etx-guide-r"><div class="etx-k">Reference</div><p>${esc(s.ref)}</p></div>
  </div>`;
}

function renderMain() {
  if (!onPage()) return;
  const s = STEPS[W.step - 1];
  const body = [null, step1, step2, step3, step4, step5, step6][W.step]();
  $("#etxMain").innerHTML = `
    <div class="etx-sh"><span class="etx-sn">Step ${s.n} of 6</span><h2>${esc(s.title)}</h2><span class="etx-mut">${esc(s.sub)}</span></div>
    ${guideHtml(W.step)}
    <div class="etx-body" data-body>${body}</div>`;
  wireStep();
  if (locked()) $$("#etxMain input, #etxMain select, #etxMain textarea, #etxMain button[data-guard]").forEach(el => { if (!el.closest("[data-pdf]") && !el.hasAttribute("data-ask")) el.disabled = true; });
  if (W.step === 6) mountDeliver();
}

function goStep(n) {
  n = Math.max(1, Math.min(6, n));
  if (n === W.step) return;
  if (n === 5 && !W.sess.data.price_reviewed && W.q) { W.sess.data.price_reviewed = true; saveSession({ price_reviewed: true }); }
  W.step = n;
  saveSession({});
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
      <input type="file" multiple data-files accept=".pdf,.xlsx,.xlsm,.csv,.txt,.docx,.eml,.png,.jpg,.jpeg,.gif,.webp,.heic" id="etxFiles">
      <label for="etxFiles"><b>Add attachments</b> or drop them here <small>PDF drawings, Excel BOMs, Word, .eml, photos</small></label>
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
      ${(ex.missing_info_questions || []).length ? `<div class="etx-k" style="margin-top:8px">Ask the customer</div><ul>${ex.missing_info_questions.map(q => `<li>${esc(q)}</li>`).join("")}</ul>` : ""}
      ${(ex.special_requirements || []).length ? `<div class="etx-k" style="margin-top:8px">Special requirements</div><ul>${ex.special_requirements.map(q => `<li>${esc(q)}</li>`).join("")}</ul>` : ""}
      ${(ex.scope_items || []).length ? `<div class="etx-mut">${ex.scope_items.length} scope line${ex.scope_items.length === 1 ? "" : "s"} found; they're waiting on step 3.</div>` : ""}
    </div>` : "";
  const type = `
    ${rfq.filled?.length ? `<div class="etx-note ai">Claude filled ${rfq.filled.length} field${rfq.filled.length === 1 ? "" : "s"} (marked in violet). Check them against the email.</div>` : ""}
    <div class="etx-fg">
      <label class="etx-f wide"><span>Job / description</span><input class="input${ai("project_title")}" data-f="project_title" value="${esc(f.project_title || "")}" placeholder="Customer - City ST - Rack Install"></label>
      <label class="etx-f"><span>RFQ received</span><input type="date" class="input${ai("rfq_received_date")}" data-f="rfq_received_date" value="${esc(f.rfq_received_date || "")}"></label>
      <label class="etx-f"><span>Quote due back</span><input type="date" class="input${ai("bid_due_date")}" data-f="bid_due_date" value="${esc(f.bid_due_date || "")}"></label>
      <label class="etx-f"><span>Requested start</span><input type="date" class="input${ai("requested_start_date")}" data-f="requested_start_date" value="${esc(f.requested_start_date || "")}"></label>
      <label class="etx-f"><span>Requested finish</span><input type="date" class="input${ai("requested_end_date")}" data-f="requested_end_date" value="${esc(f.requested_end_date || "")}"></label>
      <label class="etx-f"><span>Customer (company)</span><input class="input${ai("customer_search")}" data-f="customer_search" value="${esc(f.customer_search || f.customer_name || "")}" placeholder="Who sent it"></label>
      <label class="etx-f"><span>Contact name</span><input class="input${ai("contact_name")}" data-f="contact_name" value="${esc(f.contact_name || "")}"></label>
      <label class="etx-f"><span>Contact email</span><input class="input${ai("contact_email")}" data-f="contact_email" value="${esc(f.contact_email || "")}"></label>
      <label class="etx-f"><span>Contact phone</span><input class="input${ai("contact_phone")}" data-f="contact_phone" value="${esc(f.contact_phone || "")}"></label>
      <label class="etx-f wide"><span>Notes for the quote</span><textarea class="input" rows="2" data-f="notes">${esc(f.notes || "")}</textarea></label>
    </div>`;
  return `
    <div class="tabs" role="tablist">
      <button class="tab" role="tab" aria-selected="${tab === "read"}" data-itab="read">Read it for me</button>
      <button class="tab" role="tab" aria-selected="${tab === "type"}" data-itab="type">Type it in</button>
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
    rack_tall: ex.rack_height_over_25ft, environment: ex.environment, equipment_power: ex.equipment_power,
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
    patch.bom = ex.scope_items.filter(i => i.description).map(i => `${i.quantity ? d1(i.quantity) + " × " : ""}${i.description}`).join("\n");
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
  renderAll();
}

// ── Step 2: Customer & site ──────────────────────────────────────────────────
function seg(name, opts, cur, attrs = "") {
  return `<div class="etx-seg" role="group">${opts.map(([v, l]) => `<button type="button" data-seg="${name}" data-v="${esc(v)}" aria-pressed="${String(cur) === String(v)}" ${attrs}>${esc(l)}</button>`).join("")}</div>`;
}
function step2() {
  const f = F(), row = W.q?.row;
  const lk = lookups();
  const rate = (k) => ((lk.labor_crew_cost || []).find(r => r.key === k) || {}).value_num;
  const travel = row ? row.one_way_travel_hrs : f.travel_hrs;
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
      <div class="etx-f wide"><span>One-way travel time (hours)</span>
        <div class="etx-row">
          <input type="number" step="0.25" min="0" class="input etx-n" data-travel value="${esc(travel ?? "")}">
          ${seg("travelq", [["1", "Local ≤1 h"], ["3", "3 h"], ["6", "6 h"], ["8", "8 h"], ["12", "12 h"]], travel)}
        </div>
        <div class="etx-mut">Labor rate per full crew-day: local ${m$(rate("Local"))}, out of town ${m$(rate("Out of Town"))}. ${W.q ? `This job: <b data-live="rate">${liveValue("rate")}</b>, travel days per crew per trip <b data-live="tdpc">${liveValue("tdpc")}</b>.` : "Travel days show once the quote opens."}</div>
      </div>
      <div class="etx-f"><span>Union site?</span>${seg("f:union_site", YNU, f.union_site || "unknown")}</div>
      <div class="etx-f"><span>Prevailing wage?</span>${seg("f:prevailing_wage", YNU, f.prevailing_wage || "unknown")}</div>
      <div class="etx-f"><span>Operating facility?</span>${seg("f:occupied", YNU, f.occupied || "unknown")}</div>
      <div class="etx-f"><span>Nights / weekends?</span>${seg("f:night_weekend", YNU, f.night_weekend || "unknown")}</div>
    </div>
    ${!W.q ? `<div class="etx-note">Next: this logs the RFQ on the Pipeline (stage <b>Quoting</b>), gives it a quote number and opens the quote with the workbook's default inputs.</div>` : ""}`;
}

async function loadContacts() {
  const cq = W.q?.row?.customer_qbo_id || F().customer_qbo_id;
  if (!cq) { W.contacts = null; return; }
  try { W.contacts = (await api(`/contacts/customer/${encodeURIComponent(cq)}`)).contacts || []; }
  catch (_) { W.contacts = []; }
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
  const env = { freezer: "Freezer Temp 20-32 Degrees", blast_freezer: "Blast Freezer Temp -20 to 20 Degrees" }[f.environment];
  if (set && env && (set.installation_environment || "Ambient") === "Ambient") setP.installation_environment = env;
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
function scopeLines() {
  const b = baseSet();
  return (W.q?.lines || []).filter(l => b && l.metric_set_id === b.id && l.line_kind === "productivity" && SECTION_CATEGORY[l.section_code])
    .sort((x, y) => (x.sort_order ?? 0) - (y.sort_order ?? 0) || x.id - y.id);
}
function itemOptions(cat, cur) {
  const list = catalogFor(cat);
  return `<option value="">Pick the item…</option>` + list.map(p => `<option value="${p.id}" ${String(p.id) === String(cur) ? "selected" : ""}>${esc(p.item_name)}${p.unit ? " (" + esc(p.unit) + ")" : ""}</option>`).join("");
}
function step3() {
  if (!W.q) return needQuote();
  const f = F(), row = W.q.row, set = baseSet();
  const ex = W.sess.data.rfq?.extracted;
  const pending = ex && !W.sess.data.scope_applied ? (ex.scope_items || []) : [];
  const lines = scopeLines();
  const lineRow = (l) => `
    <tr data-line="${l.id}">
      <td><select class="input etx-sel" data-lcat data-guard>${CATS.map(c => `<option ${c === SECTION_CATEGORY[l.section_code] ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></td>
      <td><select class="input etx-sel" data-litem data-guard>${itemOptions(SECTION_CATEGORY[l.section_code], l.productivity_rate_id)}</select>${l.notes && !String(l.notes).startsWith("auto:") ? `<div class="etx-hint">${esc(l.notes)}</div>` : ""}</td>
      <td><input type="number" min="0" step="any" class="input etx-n" data-lqty value="${esc(l.qty ?? "")}"></td>
      <td class="etx-num" data-line-days="${l.id}">${lineDaysHtml(l)}</td>
      <td><button type="button" class="etx-x" data-ldel="${l.id}" data-guard aria-label="Remove line">×</button></td>
    </tr>`;
  const draftRow = (d) => `
    <tr data-draft="${d.key}" class="etx-draft">
      <td><select class="input etx-sel" data-dcat data-guard>${CATS.map(c => `<option ${c === d.category ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></td>
      <td><select class="input etx-sel" data-ditem data-guard>${itemOptions(d.category, d.itemId)}</select>${d.hint ? `<div class="etx-hint">RFQ: ${esc(d.hint)}</div>` : ""}</td>
      <td><input type="number" min="0" step="any" class="input etx-n" data-dqty value="${esc(d.qty ?? "")}"></td>
      <td class="etx-num etx-mut">pick an item</td>
      <td><button type="button" class="etx-x" data-ddel="${d.key}" aria-label="Remove line">×</button></td>
    </tr>`;
  const others = orderedSets(W.q.sets).filter(s => s.kind !== "base" && Number(s.is_enabled) === 1);
  const mats = (W.q.lines || []).filter(l => set && l.metric_set_id === set.id && l.section_code === "materials_rack_install");
  const rental = (label) => (W.q.lines || []).find(l => set && l.metric_set_id === set.id && (l.section_code === "rentals_rack_install" || l.section_code === "other_rentals_rack_install") && String(l.label || "").toLowerCase().startsWith(label));
  const tele = rental("telehandler"), dump = rental("dumpster");
  const env = set?.installation_environment || "Ambient";
  const envOpts = (lookups().environment_factor || []).map(r => [r.key, r.key.replace(/ Temp .*/, "") + (num(r.value_num) !== 1 ? ` ×${num(r.value_num)}` : "")]);
  return `
    <div class="etx-sub"><div class="etx-k">Kind of work</div>
      <div class="etx-chips">${WORK.map(([k, l]) => `<button type="button" class="etx-tog" data-work="${k}" aria-pressed="${(f.work_types || []).includes(k)}">${esc(l)}</button>`).join("")}</div>
    </div>
    ${pending.length ? `<div class="etx-note ai"><b>${pending.length} line${pending.length === 1 ? "" : "s"} from the RFQ.</b> ${pending.filter(i => i.productivity_item_id && i.quantity).length} matched to the rate catalog; the rest need you to pick the item.
        <div class="etx-sugg">${pending.map(i => `<span class="etx-chip ${i.confidence === "high" ? "good" : i.confidence === "medium" ? "info" : "warn"}">${i.quantity ? d1(i.quantity) + " × " : ""}${esc(i.description || i.category)}</span>`).join("")}</div>
        <div class="etx-row"><button class="btn-primary" data-act="applyscope" data-guard>Add these lines</button><button class="pd-btn" data-act="skipscope" data-guard>Skip</button></div></div>` : ""}
    <div class="etx-tablewrap"><table class="etx-table etx-lines">
      <thead><tr><th>Category</th><th>Item</th><th>Qty</th><th class="etx-num" title="Days at the standard / aggressive productivity rate">Days std / agg</th><th></th></tr></thead>
      <tbody>${lines.map(lineRow).join("")}${W.draftRows.map(draftRow).join("")}
        ${!lines.length && !W.draftRows.length ? `<tr><td colspan="5" class="etx-empty">No scope lines yet. Add what's on the BOM, or set the labor days yourself on step 4.</td></tr>` : ""}</tbody>
      <tfoot><tr><td colspan="3"><button type="button" class="pd-btn" data-act="addline" data-guard>+ Add a line</button></td>
        <td class="etx-num"><b data-live="prodStd">${liveValue("prodStd")}</b> / <b data-live="prodAgg">${liveValue("prodAgg")}</b></td><td></td></tr></tfoot>
    </table></div>
    ${others.length ? `<div class="etx-mut">This quote also has ${others.length} option tab${others.length === 1 ? "" : "s"} (${others.map(s => esc(s.label || "Option")).join(", ")}); edit those in the full workspace. Their totals are in the price.</div>` : ""}
    <label class="etx-f wide"><span>Scope of work for the PDF (BOM summary)</span><textarea class="input" rows="3" data-f="bom" placeholder="e.g. 400 × 96in x 4in teardrop beams, 120 frames 42x288, 400 wire decks">${esc(f.bom || "")}</textarea></label>

    <div class="etx-sub"><div class="etx-k">Equipment &amp; site conditions</div>
      <div class="etx-fg">
        <div class="etx-f"><span>Lift power allowed</span>${seg("e:equipment_requirement", [["Electric", "Electric"], ["LP (Liquid Propane)", "Propane"]], row.equipment_requirement, "data-guard")}</div>
        <div class="etx-f"><span>Rack height</span>${seg("e:rack_height", [["Shorter than 25' (300\")", "Under 25 ft"], ["Taller than 25' (300\")", "Over 25 ft"]], row.rack_height, "data-guard")}</div>
        <div class="etx-f wide"><span>Temperature zone</span>${seg("s:installation_environment", envOpts.length ? envOpts : [["Ambient", "Ambient"]], env, "data-guard")}</div>
        <label class="etx-f"><span>Scissor lifts per crew</span><input type="number" min="0" step="1" class="input etx-n" data-sattr="scissor_lifts_per_crew" value="${esc(set?.scissor_lifts_per_crew ?? 0)}"></label>
        <label class="etx-f"><span>Forklifts per crew</span><input type="number" min="0" step="1" class="input etx-n" data-sattr="forklifts_per_crew" value="${esc(set?.forklifts_per_crew ?? 0)}"></label>
        ${tele ? `<label class="etx-f"><span>Telehandler (weeks)</span><input type="number" min="0" step="1" class="input etx-n" data-rentqty="${tele.id}" value="${esc(tele.qty ?? 0)}"></label>` : ""}
        ${dump ? `<label class="etx-f"><span>Dumpsters (qty × $ each)</span><span class="etx-row"><input type="number" min="0" step="1" class="input etx-n" data-orq="${dump.id}" value="${esc(dump.qty ?? "")}" placeholder="0"><input type="number" min="0" step="1" class="input etx-n" data-orp="${dump.id}" value="${esc(dump.unit_price ?? "")}" placeholder="$"></span></label>` : ""}
        <label class="etx-f"><span>Wire guidance linear feet</span><input type="number" min="0" step="1" class="input etx-n" data-sattr="wire_guidance_linear_footage" value="${esc(num(set?.wire_guidance_linear_footage) || "")}" placeholder="0"></label>
        <div class="etx-f"><span>Customer supplies anchors?</span>${seg("f:anchors_by_customer", YNU, f.anchors_by_customer || "unknown")}</div>
        <div class="etx-f"><span>Seismic?</span>${seg("f:seismic", YNU, f.seismic || "unknown")}</div>
        <div class="etx-f"><span>Multi-level / mezzanine?</span>${seg("f:multi_level", YNU, f.multi_level || "unknown")}</div>
        <div class="etx-f"><span>Permits on OPI?</span>${seg("f:permits", YNU, f.permits || "unknown")}</div>
      </div>
      <div class="etx-k" style="margin-top:10px">Materials OPI supplies</div>
      <div class="etx-tablewrap"><table class="etx-table etx-mats"><tbody>
        ${mats.map(l => `<tr data-mat="${l.id}"><td><input class="input" data-mlabel value="${esc(l.label || "")}"></td><td><input type="number" min="0" step="any" class="input etx-n" data-mqty value="${esc(l.qty ?? "")}" placeholder="qty"></td><td><input type="number" min="0" step="any" class="input etx-n" data-mprice value="${esc(l.unit_price ?? "")}" placeholder="$ each"></td><td class="etx-num">${m$(l.ext_cost)}</td><td><button type="button" class="etx-x" data-ldel="${l.id}" data-guard aria-label="Remove">×</button></td></tr>`).join("")}
      </tbody></table></div>
      <div class="etx-row"><button type="button" class="pd-btn" data-act="addmat" data-guard>+ Material or fee</button>${num(f.permits) || f.permits === "yes" ? `<button type="button" class="pd-btn" data-act="addpermit" data-guard>+ Permit fee</button>` : ""}</div>
    </div>`;
}

async function applyScope(skip = false) {
  const ex = W.sess.data.rfq?.extracted;
  if (!skip && ex && W.q) {
    const set = baseSet();
    let so = scopeLines().length;
    for (const it of ex.scope_items || []) {
      const cat = CATEGORY_SECTION[it.category] ? it.category : null;
      const item = it.productivity_item_id ? (W.q.prodRates || []).find(p => p.id === it.productivity_item_id) : null;
      if (item && num(it.quantity) > 0) {
        await saveLine({ metric_set_id: set.id, section_code: CATEGORY_SECTION[item.category], line_kind: "productivity",
          sort_order: so++, productivity_rate_id: item.id, qty: num(it.quantity), label: null,
          notes: it.description ? `RFQ: ${it.description}`.slice(0, 250) : null });
      } else {
        W.draftRows.push({ key: Math.random().toString(36).slice(2), category: cat || "Teardrop Racking", itemId: null,
                           qty: it.quantity || "", hint: it.description || "" });
      }
    }
  }
  W.sess.data.scope_applied = true;
  saveSession({ scope_applied: true });
  renderMain();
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
  const row = W.q.row, set = baseSet();
  const sizes = (lookups().crew_size || []).map(r => [r.key, r.key]);
  const ovr = set?.rack_install_labor_day_override;
  return `
    <div class="etx-kpis">
      <div><span>Production days</span><b data-live="prod">${liveValue("prod")}</b><small>from the scope lines at this pace</small></div>
      <div><span>Labor days (crew-days)</span><b data-live="labor">${liveValue("labor")}</b><small>with the time adder × environment, rounded up</small></div>
      <div><span>Travel days</span><b data-live="travel">${liveValue("travel")}</b><small>per crew per trip × crews × trips</small></div>
      <div><span>On site</span><b data-live="dur">${liveValue("dur")}</b><small>(rack + downtime) ÷ crews + wire</small></div>
    </div>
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
function step6() {
  if (!W.q) return needQuote();
  const r = W.r, row = W.q.row, f = F();
  const exc = currentExceptions().filter(x => x.sev === "bad" && !isAck(x.id));
  const checks = [
    [!!row.customer_display_name, "Customer", row.customer_display_name || "missing"],
    [!!(row.contact_id || row.contact_first), "Contact", [row.contact_first, row.contact_last].filter(Boolean).join(" ") || "none picked"],
    [r.laborDays > 0, "Labor days", r.laborDays > 0 ? d1(r.laborDays) : "none yet"],
    [r.price > 0, "Price", m$(r.price)],
    [!!(row.start_date || f.requested_start_date), "Start date", row.start_date || f.requested_start_date || "not given"],
    [!exc.length, "Red flags", exc.length ? `${exc.length} not cleared` : "none open"],
  ];
  const sent = W.sent;
  return `
    <div class="etx-checks">${checks.map(([ok, l, v]) => `<div class="${ok ? "ok" : "no"}"><span>${ok ? "✓" : "!"}</span><b>${esc(l)}</b><small>${esc(String(v))}</small></div>`).join("")}</div>
    ${sent ? sentHtml(sent) : ""}
    <div data-pdf></div>`;
}
function sentHtml(s) {
  const row = W.q.row, f = F();
  const first = (row.contact_first || (f.contact_name || "").split(" ")[0] || "").trim();
  const body = `${first ? "Hi " + first + "," : "Hello,"}\n\nAttached is OnPoint Installers quote #${row.quote_number || ""} for ${row.quote_description || "the work"}${row.project_city ? " in " + [row.project_city, row.project_state].filter(Boolean).join(", ") : ""}: ${m$(s.total)}.\n\nWe've planned ${d1(W.r.laborDays)} labor days, about ${d1(W.r.durationWeeks)} weeks on site${row.start_date ? " starting around " + row.start_date : ""}. Let me know if you have any questions or want to adjust the scope.\n\nThank you,\n${row.quoted_by || ""}`;
  return `<div class="etx-note good"><b>Sent and filed.</b> ${esc(s.filename || "PDF")} is in the job's “4 Quotes” folder, the Pipeline row is updated (stage Sent) and this revision is locked.
    <div class="etx-k" style="margin-top:8px">Email to the customer</div>
    <textarea class="input etx-ta" rows="7" data-email>${esc(body)}</textarea>
    <div class="etx-row"><button type="button" class="pd-btn" data-act="copyemail">Copy email text</button><a class="pd-btn" href="#/pipeline?q=${encodeURIComponent(row.quote_number || "")}">Open on the Pipeline</a></div></div>`;
}
async function mountDeliver() {
  const host = $("[data-pdf]");
  if (!host || !W.q) return;
  if (!W.dfl) W.dfl = await api("/estimates/pdf-defaults").catch(() => ({}));
  if (!W || !$("[data-pdf]")) return;
  const id = W.q.estimateId;
  let model = null;
  try { model = JSON.parse(localStorage.getItem(PDF_KEY(id)) || "null"); } catch (_) { model = null; }
  if (!(model && Array.isArray(model.lines))) model = buildPdfModel(W.q, W.dfl, { bom: F().bom || "" });
  const isLocked = locked();
  const ed = mountPdfEditor(host, {
    model,
    onChange: (m) => { try { localStorage.setItem(PDF_KEY(id), JSON.stringify(m)); } catch (_) { /* ignore */ } },
    onPreview: (m, e) => callPdf(m, false).catch(err => e.setMessage("Preview failed: " + errText(err))),
    hintHtml: `Amounts come from the price on step 5. Edit the scope wording, bill-to and stipulations; the Estimate page's PDF tab shows the same draft.`,
    toolbar: { html: `<button type="button" data-rebuild class="text-[11px] font-semibold text-blue-600 hover:underline">↺ Rebuild from the price</button>`,
      wire: (root, api2) => root.querySelector("[data-rebuild]")?.addEventListener("click", () => {
        if (!confirm("Rebuild the PDF lines from the current price? Your wording edits on this quote will be replaced.")) return;
        const m = buildPdfModel(W.q, W.dfl, { bom: F().bom || "" });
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
  const msg = (bad.length ? `There ${bad.length === 1 ? "is 1 red flag" : `are ${bad.length} red flags`} not cleared (${bad.map(b => b.title).join("; ")}).\n\n` : "")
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
        <div class="card etx-pc"><div class="etx-hd"><div class="etx-k">To check</div><span class="etx-mut">${open.length} open</span></div>${excHtml}</div>
        <div class="card etx-pc"><div class="etx-hd"><div class="etx-k">Similar past jobs</div>${sim.length > 3 ? `<button type="button" class="etx-link" data-step="5">all ${sim.length}</button>` : ""}</div>${simHtml}</div>
      </div>
    </div>`;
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
  if (act === "read") return readRfq();
  if (act === "applyscope") return applyScope(false);
  if (act === "skipscope") return applyScope(true);
  if (act === "copyemail") { const ta = $("[data-email]"); try { await navigator.clipboard.writeText(ta.value); t.textContent = "Copied"; } catch (_) { ta.select(); } return; }
  if (locked() && act) return;
  if (act === "addline") { W.draftRows.push({ key: Math.random().toString(36).slice(2), category: "Teardrop Racking", itemId: null, qty: "", hint: "" }); renderMain(); return; }
  if (act === "addcontact") return addContactFromRfq();
  if (act === "addmat" || act === "addpermit") {
    const set = baseSet();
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
  // questions-to-ask ticks
  $$("[data-ask]", main).forEach(cb => cb.addEventListener("change", () => {
    W.sess.data.asked = { ...(W.sess.data.asked || {}), [cb.getAttribute("data-ask")]: cb.checked };
    saveSession({ asked: { [cb.getAttribute("data-ask")]: cb.checked } });
  }));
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
      if (key === "state" || key === "city") scheduleSimilar();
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
  // segmented controls: f:<session key> | e:<estimate column> | s:<base-set column> | travelq
  $$("[data-seg]", main).forEach(b => b.addEventListener("click", async () => {
    if (locked() && !b.getAttribute("data-seg").startsWith("f:")) return;
    const [kind, key] = b.getAttribute("data-seg").split(":");
    const v = b.getAttribute("data-v");
    if (kind === "travelq") { const inp = $("[data-travel]", main); inp.value = v; inp.dispatchEvent(new Event("change")); return; }
    $$(`[data-seg="${b.getAttribute("data-seg")}"]`, main).forEach(x => x.setAttribute("aria-pressed", String(x === b)));
    if (kind === "f") { setF(key, v); renderPanel(); renderRail(); return; }
    if (kind === "e") { await patchEstimate({ [key]: key === "crew_count" ? Number(v) : v }); if (["estimate_type", "crew_count"].includes(key) && W.step === 5) renderMain(); else if (key === "crew_size") renderMain(); return; }
    if (kind === "s") { await patchSet(baseSet(), { [key]: v }); return; }
  }));
  const trav = $("[data-travel]", main);
  if (trav) trav.addEventListener("change", async () => {
    const v = trav.value === "" ? "" : Number(trav.value);
    setF("travel_hrs", v);
    $$('[data-seg="travelq"]', main).forEach(x => x.setAttribute("aria-pressed", String(String(x.getAttribute("data-v")) === String(trav.value))));
    if (W.q) await patchEstimate({ one_way_travel_hrs: v === "" ? null : v });
    refreshLive();
  });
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
        $$("[data-cust]", dd).forEach(btn => btn.addEventListener("mousedown", async (ev) => {
          ev.preventDefault();
          const f = F();
          f.customer_qbo_id = btn.getAttribute("data-cust"); f.customer_name = btn.getAttribute("data-name");
          f.opportunity_id = null; f.contact_id = null;
          saveSession({ f: { customer_qbo_id: f.customer_qbo_id, customer_name: f.customer_name, opportunity_id: null, contact_id: null } });
          dd.hidden = true;
          W.contacts = null; W.oppOptions = null;
          renderMain(); renderTop();
          await Promise.all([loadContacts(), loadOppOptions()]);
          const want = (f.contact_name || "").toLowerCase();
          const match = want && (W.contacts || []).find(c => (c.full_name || "").toLowerCase() === want || (f.contact_email && (c.email || "").toLowerCase() === f.contact_email.toLowerCase()));
          if (match) { f.contact_id = match.id; saveSession({ f: { contact_id: match.id } }); }
          renderMain();
          scheduleSimilar();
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
    renderPanel(); renderRail();
  }));
  // scope lines (saved)
  $$("tr[data-line]", main).forEach(tr => {
    const id = Number(tr.getAttribute("data-line"));
    const line = () => W.q.lines.find(l => l.id === id);
    const cat = $("[data-lcat]", tr), item = $("[data-litem]", tr), qty = $("[data-lqty]", tr);
    cat.addEventListener("change", () => { item.innerHTML = itemOptions(cat.value, null); });
    const save = async () => {
      const l = line(); if (!l || !item.value) return;
      const p = (W.q.prodRates || []).find(x => String(x.id) === item.value);
      await saveLine({ metric_set_id: l.metric_set_id, section_code: CATEGORY_SECTION[p.category], line_kind: "productivity",
        sort_order: l.sort_order ?? 0, productivity_rate_id: p.id, qty: qty.value === "" ? null : Number(qty.value),
        label: l.label, notes: l.notes, qty_formula: null }, id);
      refreshLive();
    };
    item.addEventListener("change", save);
    qty.addEventListener("change", save);
  });
  $$("[data-ldel]", main).forEach(b => b.addEventListener("click", async () => { await deleteLine(Number(b.getAttribute("data-ldel"))); renderMain(); }));
  // scope lines (drafts → saved once an item is picked)
  $$("tr[data-draft]", main).forEach(tr => {
    const key = tr.getAttribute("data-draft");
    const d = () => W.draftRows.find(x => x.key === key);
    const cat = $("[data-dcat]", tr), item = $("[data-ditem]", tr), qty = $("[data-dqty]", tr);
    cat.addEventListener("change", () => { d().category = cat.value; d().itemId = null; item.innerHTML = itemOptions(cat.value, null); });
    qty.addEventListener("input", () => { d().qty = qty.value; });
    const commit = async () => {
      const dr = d(); if (!dr) return;
      dr.qty = qty.value; dr.itemId = item.value || null;
      if (!dr.itemId) return;
      const p = (W.q.prodRates || []).find(x => String(x.id) === dr.itemId);
      W.draftRows = W.draftRows.filter(x => x.key !== key);
      await saveLine({ metric_set_id: baseSet().id, section_code: CATEGORY_SECTION[p.category], line_kind: "productivity",
        sort_order: scopeLines().length, productivity_rate_id: p.id, qty: dr.qty === "" ? null : Number(dr.qty),
        label: null, notes: dr.hint ? `RFQ: ${dr.hint}`.slice(0, 250) : null });
      renderMain();
    };
    item.addEventListener("change", commit);
    qty.addEventListener("change", () => { if (item.value) commit(); });
  });
  $$("[data-ddel]", main).forEach(b => b.addEventListener("click", () => { W.draftRows = W.draftRows.filter(x => x.key !== b.getAttribute("data-ddel")); renderMain(); }));
  // base-set attributes (lifts, labor-day override, trips, downtime, WG feet)
  $$("[data-sattr]", main).forEach(inp => inp.addEventListener("change", () => {
    const k = inp.getAttribute("data-sattr");
    const v = inp.value === "" ? null : Number(inp.value);
    const nullable = ["rack_install_labor_day_override", "downtime_labor_day_override"].includes(k);
    patchSet(baseSet(), { [k]: v == null ? (nullable ? null : 0) : v });
  }));
  // estimate numeric fields + dates
  $$("[data-efnum]", main).forEach(inp => inp.addEventListener("change", () => patchEstimate({ [inp.getAttribute("data-efnum")]: inp.value === "" ? null : Number(inp.value) })));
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
