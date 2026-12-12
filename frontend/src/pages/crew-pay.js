// Crew pay review (2026-12-05, for Shanna): every open job's crew pay on one page.
//
//   Pay Fridays   crews down the side, every other Friday across: what was paid
//                 and what is still to pay, expandable to each crew's jobs
//   Jobs          one row per job: estimate, schedule, paid, left, next payment
//   Pay runs      (12/11, feedback #51) each payday: who to pay, labor + housing,
//                 by crew company and job, to approve or hold
//   Paperwork     crew forms missing (kept apart from the money questions)
//
// A job opens in a side pane, READ-ONLY since 12/9: the app's crew payment
// schedule by pay Friday and crew company, the burndown, the Drive Payment
// Schedule compared (the app is the record; the sheet is never written), the
// QuickBooks bills matched to each payment, and the change log. Changes are made
// under "Assignment & schedule" (utils/setup-overlay.js).
// Data: GET /api/crew-payments/review (backend/app/crewpay/review.py).
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import { toast } from "../utils/help.js";
import { openDocViewer } from "../utils/doc-viewer.js";
import { openSetupOverlay } from "../utils/setup-overlay.js";
import { openFormsPanel } from "./crew-payments.js";

const DAY = 864e5;
// Read-only overview pieces (12/9); the rest of the pane's CSS is .cpr in styles.css.
(function css() {
  if (document.getElementById("cpo-css")) return;
  const s = document.createElement("style");
  s.id = "cpo-css";
  s.textContent = `
.cpr .cpo tfoot td{border-top:1px solid rgba(0,0,0,.18);border-bottom:0;padding-top:6px}
.cpr .cpo tr.hl td{background:#fef9c3}
.cpr .cpo-quiet{font-size:12px;color:var(--faint);margin-top:6px}
.cpr .cpo-bd{border:1px solid var(--line);border-radius:10px;padding:8px 10px}
.cpr .cpo-bdh{display:flex;gap:4px 10px;align-items:baseline;flex-wrap:wrap;font-size:13px;margin-bottom:6px}
.cpr .cpo-bdh .r{margin-left:auto;font-size:12px;font-weight:700}
.cpr .cpo-bar{position:relative;height:10px;border-radius:6px;background:#e7f0fb;overflow:visible}
.cpr .cpo-paid{position:absolute;left:0;top:0;bottom:0;border-radius:6px;background:#16a34a}
.cpr .cpo-due{position:absolute;top:-3px;bottom:-3px;width:2px;background:#1c2430;border-radius:1px}
.cpr .cpo-lod{margin-top:8px;font-size:12.5px}
.cpr .cpo-lod summary{cursor:pointer;padding:4px 0}
.cpr .neg{color:var(--bad);font-weight:700}
.cpr .pr{padding:12px 14px;display:grid;gap:12px}
.cpr .pr-day{border:1px solid var(--line);border-radius:12px;background:#fff}
.cpr .pr-dh{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center;padding:10px 12px;border-bottom:1px solid var(--line)}
.cpr .pr-dh b{font-size:14px}
.cpr .pr-dh .r{margin-left:auto;font-size:12.5px;color:var(--mut);font-variant-numeric:tabular-nums}
.cpr .pr-crew td{background:#f8fafc;font-weight:700}
.cpr .pr table{width:100%;border-collapse:collapse;font-size:12.5px}
.cpr .pr td,.cpr .pr th{padding:5px 8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
.cpr .pr th{font-size:11px;color:var(--mut);font-weight:700;white-space:nowrap}
.cpr .pr .n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.cpr .pr .act{white-space:nowrap;text-align:right}
.cpr .pr .act .pd-btn{padding:2px 8px;font-size:12px}
.cpr .pr-hold{display:flex;gap:6px;align-items:center;margin-top:4px}
.cpr .pr-hold input{flex:1;min-width:140px}
.cpr .pr-note{font-size:12px;color:var(--mut);padding:10px 14px 0}
.cpr .pr .link{background:none;border:0;padding:0;color:#0369a1;text-decoration:underline;text-underline-offset:2px;cursor:pointer;font-weight:600;text-align:left}`;
  document.head.appendChild(s);
})();
const pd = (s) => { const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return new Date(y, m - 1, d); };
const addD = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const md = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
const mdy = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const wd = (d) => d.toLocaleDateString("en-US", { weekday: "short" });
const money = (v) => (v < 0 ? "−$" : "$") + Math.round(Math.abs(v || 0)).toLocaleString("en-US");
const k$ = (v) => { const a = Math.abs(v), s = v < 0 ? "−$" : "$"; return a >= 1e6 ? s + (a / 1e6).toFixed(2) + "M" : a >= 1e4 ? s + Math.round(a / 1e3) + "K" : a >= 1e3 ? s + (a / 1e3).toFixed(1) + "K" : s + Math.round(a); };
const utcDay = (s) => { const d = new Date(String(s).replace(" ", "T") + (/[zZ+]/.test(String(s).slice(10)) ? "" : "Z")); return isNaN(d) ? pd(s) : d; };   // audit times are stored in UTC
const num = (s) => { const v = Number(String(s).replace(/[$,\s]/g, "")); return Number.isFinite(v) ? v : null; };

const SL = { good: "Good", look: "Needs a look", ahead: "Paid ahead", over: "Over the estimate", nosched: "No schedule" };
const RANK = { over: 0, nosched: 1, ahead: 2, look: 3, good: 4 };
const PAPER = new Set(["no_forms"]);
const DRIVE = new Set(["app_edit", "file"]);
const OPEN = ["hold", "update_schedule", "still_owed", "create_schedule", "record_in_qbo", "fix_sheet", "fix_setup", "tag_in_qbo", "not_recorded", "get_form", "move_in_qbo"];
const isOpenIssue = (i) => !i.decision || i.changed || OPEN.includes(i.decision.status);
const LINE = {
  paid: ["Paid", "st-paid"], early: ["Paid early", "st-early"], more: ["Paid more", "st-more"], part: ["Part paid", "st-late"],
  marked: ["Marked paid", "st-pending"], unpaid: ["Not paid", "st-late"], due: ["Due", "st-due"], planned: ["Planned", "st-pending"],
};
const SRC = { sheet: "From the Drive sheet", app: "Made in the app", sheet_covered: "Covered by another estimate's sheet" };
const LS = "opi_crewpay";

export async function crewPayPage(routeFn) {
  setShell({
    title: "Contractor Payments",
    subtitle: "Crew pay for every open job: what each crew is scheduled, what QuickBooks paid, and what needs a look.",
    bodyHtml: `<div id="cpr" class="cpr"><div class="card p-6 text-sm text-black/45">Loading crew pay…</div></div>`,
    routeFn,
  });
  const root = document.getElementById("cpr");
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(LS) || "{}"); } catch { saved = {}; }
  const st = { v: saved.v || "fri", q: "", crew: "", scope: saved.scope || "open", focus: "", open: new Set(), job: null, jobCrew: null, jobK: null, deciding: null, extra: {} };
  const keep = () => localStorage.setItem(LS, JSON.stringify({ v: st.v, scope: st.scope }));
  let D = null;
  let J, ANCHOR, curK, TODAY, byE;

  // The checks come from a saved snapshot that rebuilds in the background after
  // an edit (Setup's crew pay, a decision): while it says "refreshing", ask again
  // so the page doesn't keep showing the old figures.
  let again = null;
  async function load() {
    D = await api("/crew-payments/review");
    index();
    clearTimeout(again);
    if (D.snapshot?.refreshing) again = setTimeout(() => { if (root.isConnected && !st.deciding) refresh(); }, 6000);
  }
  try { await load(); } catch (e) {
    root.innerHTML = `<div class="card p-6 text-sm text-red-700">Couldn't load crew pay: ${esc(e?.message || String(e))}</div>`;
    return;
  }

  // ---------- derived ----------
  const friOf = (k) => addD(ANCHOR, k * 14);
  const isOff = (d) => d.getDay() !== 5 || Math.round((d - ANCHOR) / DAY) % 14 !== 0;
  const TOL = (v) => Math.max(D.rules.tol_abs || 250, (D.rules.tol_pct || 0.05) * Math.abs(v));
  const short = (e) => { const n = (J[e]?.name || e).split(" - "); return n.length > 1 ? `${n[0]} ${n[1]}` : n[0]; };
  const place = (e) => (J[e]?.name || "").split(" - ").slice(2).join(" - ");
  function index() {
    J = D.jobs; ANCHOR = pd(D.anchor); curK = D.k_now; TODAY = pd(D.asof);
    byE = {};
    const g = (e) => (byE[e] ||= { pairs: [], scheds: [], lines: [], bills: [], lodg: [], issues: [] });
    D.pairs.forEach((p) => g(p.e).pairs.push(p));
    D.scheds.forEach((s) => g(s.e).scheds.push(s));
    D.lines.forEach((l) => { l.dd = l.date ? pd(l.date) : null; g(l.e).lines.push(l); });
    D.bills.forEach((b) => { b.dd = pd(b.date); g(b.e).bills.push(b); });
    D.lodging.forEach((x) => g(x.e).lodg.push(x));
    D.issues.forEach((i) => g(i.entity_id).issues.push(i));
  }
  const E = (e) => byE[e] || { pairs: [], scheds: [], lines: [], bills: [], lodg: [], issues: [] };
  const crewsOf = (e) => E(e).pairs.map((p) => p.crew);
  // 12/11 (owner): a closed-out job's crew pay still scheduled is off Cash Flow, so it isn't counted as owed here
  const shutJ = (e) => !!J[e]?.closed_out;
  const isOpenJob = (e) => ["active", "upcoming"].includes(J[e]?.state);
  const inScope = (e) => J[e] && (isOpenJob(e) || st.scope === "recent");
  const matches = (e) => {
    if (!inScope(e)) return false;
    if (st.focus && J[e].status !== st.focus) return false;
    if (st.crew && !crewsOf(e).includes(st.crew)) return false;
    if (st.q) { const h = `${J[e].name} ${J[e].pm || ""} ${crewsOf(e).join(" ")}`.toLowerCase(); if (!h.includes(st.q)) return false; }
    return true;
  };
  const pill = (e) => `<span class="pill p-${J[e].status}">${SL[J[e].status]}</span>`;
  const tot = (e, f) => E(e).pairs.reduce((t, p) => t + (p[f] || 0), 0);
  const budget = (e) => J[e].labor_est || 0;   // accepted estimates only: pending change orders are shown beside it, not counted

  // ---------- frame ----------
  root.innerHTML = `
    <div class="cpr-tb">
      <div class="cpr-sum" id="cpChips" role="group" aria-label="Show only"></div>
      <span class="cpr-asof" id="cpAsof"></span>
    </div>
    <div class="cpr-tb">
      <input class="input cpr-q" id="cpQ" type="search" placeholder="Search job, PM or crew" aria-label="Search">
      <select class="input cpr-sel" id="cpCrew" aria-label="Crew company"><option value="">All crews</option></select>
      <select class="input cpr-sel" id="cpScope" aria-label="Which jobs"><option value="open">Open jobs</option><option value="recent">Open + finished in the last 90 days</option></select>
      <div class="tabs" role="tablist" aria-label="View">
        <button class="tab" role="tab" data-v="fri">Pay Fridays</button>
        <button class="tab" role="tab" data-v="runs">Pay runs<span class="tab-n" id="cpRunsN"></span></button>
        <button class="tab" role="tab" data-v="jobs">Jobs</button>
        <button class="tab" role="tab" data-v="paper">Paperwork<span class="tab-n" id="cpPaperN"></span></button>
      </div>
      <div class="cpr-next" id="cpNext"></div>
      <span class="cpr-right">
        <details class="cpr-more"><summary class="pd-btn">Key</summary><div class="cpr-menu" id="cpKey"></div></details>
        <details class="cpr-more"><summary class="pd-btn">More</summary><div class="cpr-menu cpr-links">
          <a href="#/crew-payments/checks?tab=issues">All checks (every job, <span id="cpOther"></span> outside these jobs)</a>
          <a href="#/crew-payments/checks?tab=forms">Crew forms on file</a>
        </div></details>
      </span>
    </div>
    <div class="cpr-main card" id="cpMain">
      <div class="cpr-view" id="vFri"></div>
      <div class="cpr-view" id="vRuns" hidden></div>
      <div class="cpr-view" id="vJobs" hidden></div>
      <div class="cpr-view" id="vPaper" hidden></div>
      <aside class="cpr-pane" id="cpPane" aria-label="Job crew pay" aria-hidden="true"><div class="cpr-ph" id="cpPh"></div><div class="cpr-pb" id="cpPb"></div></aside>
    </div>`;
  const $ = (s) => root.querySelector(s);
  const main = $("#cpMain"), pane = $("#cpPane");
  const ac = new AbortController();
  const on = (t, ev, fn) => t.addEventListener(ev, fn, { signal: ac.signal });
  on(window, "hashchange", () => { if (!location.hash.startsWith("#/crew-payments")) ac.abort(); });
  const fit = () => { const top = main.getBoundingClientRect().top + scrollY; main.style.height = Math.max(440, innerHeight - top - (innerWidth < 1024 ? 90 : 18)) + "px"; };

  function fillCrews() {
    const all = [...new Set(D.pairs.map((p) => p.crew))].filter(Boolean).sort();
    $("#cpCrew").innerHTML = `<option value="">All crews</option>` + all.map((c) => `<option${c === st.crew ? " selected" : ""}>${esc(c)}</option>`).join("");
  }
  fillCrews();
  $("#cpScope").value = st.scope;
  $("#cpOther").textContent = D.other_checks;

  // ---------- chips, next Fridays, key ----------
  function chips() {
    const es = Object.keys(J).filter((e) => inScope(e) && (!st.crew || crewsOf(e).includes(st.crew)));
    const n = (s) => es.filter((e) => J[e].status === s).length;
    $("#cpChips").innerHTML = ["over", "nosched", "ahead", "look", "good"].map((s) => `<button class="sc" type="button" data-f="${s}" aria-pressed="${st.focus === s}" title="Show only these jobs"><i class="dot-${s}"></i><b>${n(s)}</b>${SL[s].toLowerCase()}</button>`).join("")
      + `<span class="sc sc-q">${es.length} jobs · ${new Set(es.flatMap(crewsOf)).size} crews</span>`;
    const due = (k) => D.lines.filter((l) => l.k === k && inScope(l.e) && (!st.crew || l.crew === st.crew) && l.state !== "marked" && !shutJ(l.e)).reduce((t, l) => t + Math.max(0, l.amount - l.got), 0);
    $("#cpNext").innerHTML = `<span>Next pay Fridays</span>` + [0, 1, 2, 3].map((i) => curK + i).map((k) => `<button class="nf" type="button" data-k="${k}" title="Still to pay that Friday"><span>${md(friOf(k))}</span><b>${k$(due(k))}</b></button>`).join("");
    const pap = D.issues.filter((i) => PAPER.has(i.type) && inScope(i.entity_id)).length;
    $("#cpPaperN").textContent = pap ? ` ${pap}` : "";
    $("#cpAsof").textContent = `As of ${mdy(TODAY)} · QuickBooks and Drive refresh nightly; your edits show at once`;
  }
  $("#cpKey").innerHTML = `
    <div class="k"><span class="sw" style="background:#fff;border:1px solid rgba(0,0,0,.12)">$4.9K</span><span>Coming up: still to pay that Friday.</span></div>
    <div class="k"><span class="sw" style="background:#ecfdf5;color:#047857">$4.9K</span><span>Past Friday, paid in QuickBooks about as scheduled (small figure = what was scheduled).</span></div>
    <div class="k"><span class="sw" style="background:#fffbeb;color:#b45309">$0</span><span>Past Friday, paid less than scheduled (or not yet).</span></div>
    <div class="k"><span class="sw" style="background:#eff6ff;color:#1d4ed8">$2.1K</span><span>Paid with nothing scheduled that Friday.</span></div>
    <div class="k"><span class="sw" style="background:#fff;border:1px solid rgba(0,0,0,.12);position:relative">$1K<i style="position:absolute;top:0;right:0;border-style:solid;border-width:0 9px 9px 0;border-color:transparent #f59e0b transparent transparent"></i></span><span>A payment dated off a pay Friday; it's shown on the nearest pay Friday.</span></div>
    <div class="k" style="color:rgba(0,0,0,.56)">Pay Fridays: every other Friday from ${mdy(ANCHOR)}, worked out from the schedules (${D.on_cycle[0]} of ${D.on_cycle[1]} Friday payments fall on them). Paid means QuickBooks Contract Labor bills plus the crew's own Lodging bills, matched to the payment due that Friday.</div>`;

  // ---------- Pay Fridays ----------
  function cellsFor(lines, bills, k0, k1) {
    const by = {};
    lines.forEach((l) => { if (l.k == null || l.k < k0 || l.k > k1) return; const c = (by[l.k] ||= { plan: 0, due: 0, paid: 0, early: 0, off: [] }); c.plan += l.amount; if (l.state !== "marked" && !shutJ(l.e)) c.due += Math.max(0, l.amount - l.got); if (l.k > curK) c.early += Math.min(l.got, l.amount); if (l.dd && isOff(l.dd)) c.off.push(l); });
    bills.forEach((b) => { if (b.k < k0 || b.k > k1) return; (by[b.k] ||= { plan: 0, due: 0, paid: 0, early: 0, off: [] }).paid += b.amount; });
    return by;
  }
  function cellHtml(c, k, attrs) {
    const tdc = k < curK ? "past" : k === curK ? "curc" : "";
    if (!c || (!c.plan && !c.paid)) return `<td class="${tdc}"><span class="cell empty"></span></td>`;
    let cls, a, s = "";
    if (k < curK) {
      if (c.plan && c.paid < c.plan - TOL(c.plan)) { cls = "short"; a = k$(c.paid); s = `of ${k$(c.plan)}`; }
      else if (!c.plan) { cls = "extra"; a = k$(c.paid); s = "paid"; }
      else { cls = "ok"; a = k$(c.paid); s = Math.abs(c.paid - c.plan) > 1 ? `sched. ${k$(c.plan)}` : "paid"; }
    } else if (k === curK) {
      cls = c.paid && c.paid >= c.plan - TOL(c.plan) ? "ok" : "plan"; a = k$(c.plan || c.paid); s = c.paid ? `${k$(c.paid)} paid` : +friOf(k) === +TODAY ? "due today" : "next";
    } else { cls = c.plan ? "plan" : "extra"; a = k$(c.plan || c.paid); s = c.early > 1 ? `${k$(c.early)} paid early` : !c.plan ? "paid early" : ""; }
    const off = c.off.length ? " off" : "";
    const tip = c.off.length ? ` title="${esc(c.off.map((l) => `${money(l.amount)} dated ${wd(l.dd)} ${md(l.dd)}, not a pay Friday`).join("; "))}"` : "";
    return `<td class="${tdc}"><button type="button" class="cell ${cls}${off}"${tip} ${attrs} data-k="${k}"><span class="a">${a}</span>${s ? `<span class="s">${s}</span>` : ""}</button></td>`;
  }
  const leftOf = (lines) => lines.filter((l) => l.state !== "marked" && !shutJ(l.e)).reduce((t, l) => t + Math.max(0, l.amount - l.got), 0);
  function renderFri() {
    const es = new Set(Object.keys(J).filter(matches));
    const I = D.lines.filter((l) => es.has(l.e) && (!st.crew || l.crew === st.crew));
    const B = D.bills.filter((b) => es.has(b.e) && (!st.crew || b.crew === st.crew));
    const ks = I.filter((l) => l.k != null).map((l) => l.k);
    const k0 = curK - 6, k1 = Math.min(curK + 30, Math.max(curK + 8, ...ks));
    const crews = [...new Set(D.pairs.filter((p) => es.has(p.e) && (!st.crew || p.crew === st.crew)).map((p) => p.crew))];
    const rows = crews.map((c) => ({ c, I: I.filter((l) => l.crew === c), B: B.filter((b) => b.crew === c) })).map((x) => ({ ...x, left: leftOf(x.I) }))
      .sort((a, b) => b.left - a.left || a.c.localeCompare(b.c));
    const auto = !!(st.q || st.focus);
    let h = `<table class="pf"><thead><tr><th class="c1">Crew · job</th><th class="c2">Left to pay</th>`;
    for (let k = k0; k <= k1; k++) { const f = friOf(k); h += `<th class="fri${k === curK ? " cur" : ""}" data-col="${k}"><span class="d">${md(f)}${f.getMonth() === 0 && f.getDate() <= 14 ? ` ’${String(f.getFullYear()).slice(2)}` : ""}</span>${k === curK ? (+f === +TODAY ? "Today" : "Next") : k < curK ? "paid" : "planned"}</th>`; }
    h += `</tr></thead><tbody>`;
    if (!rows.length) h += `<tr><td colspan="${k1 - k0 + 3}"><div class="empty-note">No crew pay matches. Clear the search or the filter.</div></td></tr>`;
    rows.forEach((x) => {
      const open = auto || st.open.has(x.c);
      const jobsHere = D.pairs.filter((p) => p.crew === x.c && es.has(p.e)).map((p) => p.e);
      const bad = jobsHere.filter((e) => J[e].status !== "good").length;
      h += `<tr class="crew"><td class="c1"><button type="button" class="rowlab" data-crew="${esc(x.c)}" aria-expanded="${open}"><span class="tw">${open ? "▾" : "▸"}</span><span class="nm">${esc(x.c)}<small>${jobsHere.length} job${jobsHere.length === 1 ? "" : "s"}${bad ? ` · ${bad} need${bad === 1 ? "s" : ""} a look` : ""}</small></span></button></td><td class="c2"><b>${k$(x.left)}</b></td>`;
      const cc = cellsFor(x.I, x.B, k0, k1);
      for (let k = k0; k <= k1; k++) h += cellHtml(cc[k], k, `data-crewcell="${esc(x.c)}"`);
      h += `</tr>`;
      if (!open) return;
      jobsHere.sort((a, b) => leftOf(x.I.filter((l) => l.e === b)) - leftOf(x.I.filter((l) => l.e === a))).forEach((e) => {
        const ji = x.I.filter((l) => l.e === e), jb = x.B.filter((b) => b.e === e);
        const jc = cellsFor(ji, jb, k0, k1);
        h += `<tr class="proj${st.job === e && st.jobCrew === x.c ? " hl" : ""}"><td class="c1"><button type="button" class="rowlab" data-job="${esc(e)}" data-jc="${esc(x.c)}"><span class="nm">${esc(short(e))}<small>${esc(J[e].pm || "")}${shutJ(e) ? " · closed out" : J[e].state === "finished" ? " · finished" : J[e].state === "upcoming" ? " · not started" : ""}</small></span>${pill(e)}</button></td><td class="c2">${ji.length ? k$(leftOf(ji)) : '<span class="faint">no schedule</span>'}</td>`;
        for (let k = k0; k <= k1; k++) h += cellHtml(jc[k], k, `data-job="${esc(e)}" data-jc="${esc(x.c)}"`);
        h += `</tr>`;
      });
    });
    h += `</tbody><tfoot><tr><td class="c1">Total<small>${rows.length} crew${rows.length === 1 ? "" : "s"}</small></td><td class="c2">${k$(rows.reduce((t, x) => t + x.left, 0))}</td>`;
    const tc = cellsFor(I, B, k0, k1);
    for (let k = k0; k <= k1; k++) { const c = tc[k]; h += `<td>${c ? (k < curK ? `${k$(c.paid)}<small>sched. ${k$(c.plan)}</small>` : `${k$(c.plan)}${k === curK && c.paid ? `<small>${k$(c.paid)} paid</small>` : ""}`) : "—"}</td>`; }
    h += `</tr></tfoot></table>`;
    const v = $("#vFri"), keepX = v.scrollLeft, keepY = v.scrollTop, first = !v.dataset.done;
    v.innerHTML = h;
    if (first) { v.dataset.done = 1; goK(curK - 2, false); } else { v.scrollLeft = keepX; v.scrollTop = keepY; }
  }
  function goK(k, smooth = true) {
    const v = $("#vFri"), th = v.querySelector(`th[data-col="${k}"]`) || v.querySelector(`th[data-col="${curK}"]`); if (!th) return;
    const stick = v.querySelector("thead .c1").offsetWidth + v.querySelector("thead .c2").offsetWidth;
    v.scrollTo({ left: Math.max(0, th.offsetLeft - stick - 4), behavior: smooth ? "smooth" : "auto" });
  }

  // ---------- Jobs ----------
  function renderJobs() {
    const es = Object.keys(J).filter(matches).sort((a, b) => RANK[J[a].status] - RANK[J[b].status] || (J[a].name || "").localeCompare(J[b].name || ""));
    let h = `<table class="jt"><thead><tr><th>Job</th><th>Crews</th><th>Labor estimate</th><th>Lodging in estimate</th><th>Scheduled</th><th>Paid</th><th>Left to pay</th><th title="Labor paid (paid minus the crew's housing) against the labor estimate">Labor vs estimate</th><th>Next payment</th></tr></thead><tbody>`;
    if (!es.length) h += `<tr><td colspan="9"><div class="empty-note">No jobs match.</div></td></tr>`;
    es.forEach((e) => {
      const j = J[e], P = E(e).pairs, b = budget(e), paid = tot(e, "paid"), hz = tot(e, "housing"), s = tot(e, "schedule"), left = tot(e, "left"), ov = paid - hz - b;
      const nx = P.filter((p) => p.next_date).sort((a, c) => a.next_date.localeCompare(c.next_date));
      const nd = nx[0]?.next_date, na = nx.filter((p) => p.next_date === nd).reduce((t, p) => t + p.next_amount, 0);
      const op = st.open.has("job:" + e);
      h += `<tr class="job" data-job="${esc(e)}"><td><button class="tw2" type="button" data-xj="${esc(e)}" aria-label="Show crews" aria-expanded="${op}">${op ? "▾" : "▸"}</button><span class="nm">${esc(short(e))}</span> ${pill(e)}${j.drive_differs ? ` <span class="pill p-drive" title="The Drive Payment Schedule differs from the app">Drive differs</span>` : ""}<small>${esc(place(e))} · ${esc(j.pm || "no PM")} · ${j.start ? md(pd(j.start)) : "?"} – ${j.end ? md(pd(j.end)) : "?"}${j.state === "finished" ? " · finished" : j.state === "upcoming" ? " · not started" : ""}</small></td>
        <td>${P.length}</td><td>${money(j.labor_est)}${j.labor_pend ? `<small>+ ${money(j.labor_pend)} pending</small>` : ""}</td>
        <td>${j.lodging_est ? money(j.lodging_est) : "—"}${hz ? `<small>${money(hz)} paid with the crew</small>` : j.lodging_pend ? `<small>+ ${money(j.lodging_pend)} pending</small>` : ""}</td>
        <td>${money(s)}</td><td>${money(paid)}</td><td>${shutJ(e) ? `<span class="faint" title="Closed out on Project Closeout: what's still scheduled isn't owed">closed out</span>` : money(left)}</td>
        <td>${!b ? '<span class="faint">no labor estimate</span>' : ov > TOL(b) ? `<span class="neg">${money(ov)} over</span>` : ov < -TOL(b) ? (j.state === "finished" ? `<span>${money(-ov)} under</span>` : `<span class="faint">${money(-ov)} not paid yet</span>`) : '<span class="posok">on estimate</span>'}</td>
        <td>${nd ? `${md(pd(nd))}<small>${money(na)}</small>` : "—"}</td></tr>`;
      if (op) P.forEach((p) => {
        const ahead = p.has_sched && p.paid - p.to_date > TOL(p.to_date);
        h += `<tr class="sub"><td style="padding-left:34px">${esc(p.crew)}${!p.has_sched ? ' <span class="pill p-nosched">No schedule</span>' : ""}${ahead ? ` <span class="pill p-ahead">${money(p.paid - p.to_date)} ahead</span>` : ""}</td><td></td><td></td><td>${p.housing ? `${money(p.housing)} housing` : ""}</td><td>${money(p.schedule)}</td><td>${money(p.paid)}</td><td>${money(p.left)}</td><td></td><td>${p.next_date ? `${md(pd(p.next_date))}<small>${money(p.next_amount)}</small>` : "—"}</td></tr>`;
      });
    });
    $("#vJobs").innerHTML = h + `</tbody></table>`;
  }

  // ---------- Paperwork ----------
  function renderPaper() {
    const list = D.issues.filter((i) => PAPER.has(i.type) && inScope(i.entity_id) && (!st.q || (J[i.entity_id]?.name || "").toLowerCase().includes(st.q)));
    $("#vPaper").innerHTML = `<div class="pw"><h2>Crew forms missing</h2><p>Kept apart from the money questions: the job is running or finished and the crew's forms aren't on file. They clear once the form is in the project's documents.</p>
      ${list.length ? `<table><thead><tr><th>Job</th><th>Crew</th><th>What's missing</th><th></th></tr></thead><tbody>${list.map((i) => `<tr><td><button class="pd-btn" type="button" data-job="${esc(i.entity_id)}">${esc(short(i.entity_id))}</button></td><td>${esc(i.crew || "")}</td><td>${esc(i.detail || "")}</td><td><button class="pd-btn" type="button" data-forms="${esc(i.entity_id)}">View forms</button></td></tr>`).join("")}</tbody></table>` : `<div class="empty-note">Nothing missing for these jobs.${st.scope === "open" ? ' Switch to "Open + finished in the last 90 days" to see finished jobs.' : ""}</div>`}</div>`;
  }

  // ---------- side pane ----------
  function openJob(e, crew, k) {
    st.job = e; st.jobCrew = crew || null; st.jobK = k ?? null; st.deciding = null;
    renderPane(true);
    pane.classList.add("open"); pane.setAttribute("aria-hidden", "false");
    $("#cpX")?.focus({ preventScroll: true });
    if (st.v === "fri") renderFri();
    requestAnimationFrame(() => { const hl = $("#cpPb tr.hl"); if (hl) hl.scrollIntoView({ block: "center" }); });
    if (!st.extra[e]) api(`/crew-payments/job/${encodeURIComponent(e)}`).then((x) => { st.extra[e] = x; if (st.job === e) renderPane(); }).catch(() => {});
  }
  function issueHtml(i) {
    const types = D.issue_types[i.type] || { decisions: [["explained", "Explained"]] };
    let h = `<div class="iss s${i.severity}" data-key="${esc(i.key)}"><b>${esc(i.label)}${i.crew ? ` · ${esc(i.crew)}` : ""}${i.amount ? ` · ${money(Math.abs(i.amount))}` : ""}</b><div class="dt">${esc(i.detail || "")}</div>`;
    if (i.decision && st.deciding !== i.key) {
      h += `<div class="done${isOpenIssue(i) ? " still" : ""}">${i.changed ? "Changed since it was decided · " : ""}${esc(i.decision.label)}${i.decision.note ? `: “${esc(i.decision.note)}”` : ""} · ${esc((i.decision.by || "").split("@")[0])} ${i.decision.at ? md(utcDay(i.decision.at)) : ""} <button type="button" class="lnk" data-redo="${esc(i.key)}">Change</button></div>`;
    } else if (st.deciding === i.key) {
      h += `<form class="dec" data-decide="${esc(i.key)}"><select class="input" name="status">${types.decisions.map(([k, l]) => `<option value="${k}"${i.decision?.status === k ? " selected" : ""}>${esc(l)}</option>`).join("")}</select><input class="input" name="note" maxlength="500" placeholder="Note (optional)" value="${esc(i.decision?.note || "")}"><button class="btn-primary" type="submit">Save</button><button class="pd-btn" type="button" data-cancel>Cancel</button>${i.decision ? `<button class="pd-btn" type="button" data-clear="${esc(i.key)}">Clear</button>` : ""}</form>`;
    } else {
      h += `<div class="acts">${types.decisions.map(([k, l]) => `<button class="pd-btn" type="button" data-dec="${esc(i.key)}" data-st="${k}">${esc(l)}</button>`).join("")}</div>`;
    }
    return h + `</div>`;
  }
  // 12/9 (owner): the pane is a READ-ONLY overview of the job's crew pay, in the
  // order a reviewer reads it: (a) the app's payment schedule by pay Friday and
  // crew company, (b) the burndown per crew company, (c) the Drive Payment
  // Schedule compared, (d) what QuickBooks paid (crew bills are tagged to the
  // PROJECT, not an estimate, so they match by crew and payday), (e) the change
  // log. Editing lives in "Assignment & schedule" (utils/setup-overlay.js).
  // Review decisions on "What needs a look" stay: they note the review, they
  // don't change the schedule. Rejected estimates are hidden; estimates with no
  // payments of their own fold into one quiet line.
  function renderPane(top = false) {
    const e = st.job; if (!e || !J[e]) return;
    const j = J[e], X = E(e), b = budget(e), paid = tot(e, "paid"), hz = tot(e, "housing"), s = tot(e, "schedule"), left = tot(e, "left"), ov = paid - hz - b;
    const jobNo = (j.name || "").split(" - ")[0].trim();
    const estLabel = (x) => x.est ? `${x.est === jobNo ? "est." : "change order"} ${x.est}` : "no estimate";
    $("#cpPh").innerHTML = `<div style="flex:1;min-width:0"><h2>${esc(j.name)}</h2><div class="meta">${pill(e)}<span>${esc(j.pm || "no PM")}</span><span>·</span><span>${j.start ? mdy(pd(j.start)) : "?"} – ${j.end ? mdy(pd(j.end)) : "?"}</span><span>·</span><span>${esc({ active: "Running", upcoming: "Not started", finished: "Finished" }[j.state] || j.state)}</span>${j.contract ? `<span>·</span><span>contract ${money(j.contract)}</span>` : ""}</div>
      <div class="meta" style="margin-top:6px"><button class="pd-btn" type="button" id="cpBilling" title="Change the crew, dates, offers or crew payments: the same editors as Project Setup">Assignment &amp; schedule</button><span class="faint">This overview is read-only; changes are made under Assignment &amp; schedule.</span></div></div><button class="x2" type="button" id="cpX" aria-label="Close">×</button>`;
    const iss = X.issues.filter((i) => !PAPER.has(i.type) && !DRIVE.has(i.type)).sort((a, c) => isOpenIssue(c) - isOpenIssue(a) || a.severity - c.severity);
    const nOpen = iss.filter(isOpenIssue).length;
    let h = `<div class="figs">
        <div class="fig"><span>Labor estimate</span><b>${money(j.labor_est)}</b><small>${j.labor_pend ? `+ ${money(j.labor_pend)} pending` : "&nbsp;"}</small></div>
        <div class="fig"><span>Lodging estimate</span><b>${money(j.lodging_est)}</b><small>${hz ? `${money(hz)} paid with the crew` : "none with the crew"}</small></div>
        <div class="fig"><span>Scheduled</span><b>${money(s)}</b><small>${X.pairs.length} crew compan${X.pairs.length === 1 ? "y" : "ies"}</small></div>
        <div class="fig${b && ov > TOL(b) ? " bad" : ""}"><span>Paid (QuickBooks)</span><b>${money(paid)}</b><small>${!b ? "no labor estimate" : ov > TOL(b) ? `labor ${money(ov)} over` : "labor within estimate"}</small></div>
        <div class="fig"><span>Left to pay</span><b>${money(left)}</b><small>${X.pairs.filter((p) => p.next_date).length ? `next ${md(pd(X.pairs.filter((p) => p.next_date).sort((a, c) => a.next_date.localeCompare(c.next_date))[0].next_date))}` : "&nbsp;"}</small></div></div>`;
    if (iss.length) {
      h += `<div class="sec"><h3>What needs a look <span class="c">${nOpen ? `${nOpen} open` : "nothing open"}${iss.length > nOpen ? ` · ${iss.length - nOpen} decided` : ""}</span></h3>`;
      if (j.lodging_est > 1000 && !hz && b && ov > TOL(b)) h += `<div class="hz"><b>Housing inside crew pay?</b> The estimate has ${money(j.lodging_est)} of lodging and none is recorded with the crew. If the crew housed itself, set each payment's housing under Assignment &amp; schedule: the labor part then compares to the labor estimate.</div>`;
      h += iss.map(issueHtml).join("") + `</div>`;
    }

    // which schedules count: Rejected estimates are hidden; schedules with no payments fold into one line
    const shown = X.scheds.filter((x) => x.est_status !== "Rejected");
    const withLines = shown.filter((x) => X.lines.some((l) => l.sid === x.id));
    const quiet = shown.filter((x) => !X.lines.some((l) => l.sid === x.id));
    const sids = new Set(withLines.map((x) => x.id));
    const schedOf = Object.fromEntries(X.scheds.map((x) => [x.id, x]));
    const lineNo = {}; withLines.forEach((x) => X.lines.filter((l) => l.sid === x.id).sort((a, c) => a.seq - c.seq || a.id - c.id).forEach((l, i) => (lineNo[l.id] = i + 1)));

    // (a) the payment schedule, by pay Friday and crew company
    const rows = {};
    X.lines.filter((l) => sids.has(l.sid)).forEach((l) => {
      const key = `${l.date || "~"}|${l.crew}`;
      const r = rows[key] ||= { date: l.date, dd: l.dd, crew: l.crew, amount: 0, housing: 0, got: 0, lines: [], k: l.k };
      r.amount += l.amount; r.housing += l.housing || 0; r.got += l.got || 0; r.lines.push(l);
    });
    const order = ["more", "part", "unpaid", "due", "early", "marked", "planned", "paid"];
    const rowState = (r) => { const sts = r.lines.map((l) => l.state); return sts.every((x) => x === "paid") ? "paid" : order.find((x) => sts.includes(x)) || sts[0]; };
    const rs = Object.values(rows).sort((a, c) => (a.date || "9999").localeCompare(c.date || "9999") || a.crew.localeCompare(c.crew));
    const crews = [...new Set(rs.map((r) => r.crew))];
    h += `<div class="sec"><h3>Crew payment schedule <span class="c">what the app plans to pay, by pay Friday and crew company</span></h3>`;
    if (!rs.length) h += `<div class="note">No crew payments scheduled in the app for this job yet. Build them under Assignment &amp; schedule.</div>`;
    else {
      h += `<div class="ox"><table class="qb cpo"><thead><tr><th>Pay Friday</th>${crews.length > 1 ? "<th>Crew company</th>" : ""}<th class="n">Amount</th><th class="n">Housing</th><th class="n">Paid</th><th>Status</th><th>From</th></tr></thead><tbody>${rs.map((r) => {
        const [lab, cls] = LINE[rowState(r)] || [rowState(r), "st-pending"];
        const from = r.lines.map((l) => `${estLabel(schedOf[l.sid] || {})} #${lineNo[l.id] || ""}`).join(" + ");
        const hl = r.k != null && st.jobK != null && r.k === st.jobK && (!st.jobCrew || r.crew === st.jobCrew);
        return `<tr class="${hl ? "hl" : ""}"><td>${r.date ? `${mdy(pd(r.date))}${r.dd && isOff(r.dd) ? `<span class="offt">${wd(r.dd)}, not a pay Friday</span>` : ""}` : `<span class="faint">No pay date yet</span>`}</td>${crews.length > 1 ? `<td>${esc(r.crew)}</td>` : ""}<td class="n">${money(r.amount)}</td><td class="n">${r.housing ? money(r.housing) : '<span class="faint">—</span>'}</td><td class="n">${r.got ? money(r.got) : '<span class="faint">—</span>'}</td><td><span class="st ${cls}">${lab}</span></td><td class="faint">${esc(from)}</td></tr>`;
      }).join("")}</tbody><tfoot>${crews.map((c) => { const cr = rs.filter((r) => r.crew === c); return `<tr><td><b>${crews.length > 1 ? esc(c) : `${cr.length} payment${cr.length === 1 ? "" : "s"}`}</b></td>${crews.length > 1 ? `<td class="faint">${cr.length} payment${cr.length === 1 ? "" : "s"}</td>` : ""}<td class="n"><b>${money(cr.reduce((t, r) => t + r.amount, 0))}</b></td><td class="n">${money(cr.reduce((t, r) => t + r.housing, 0))}</td><td class="n">${money(cr.reduce((t, r) => t + r.got, 0))}</td><td colspan="2"></td></tr>`; }).join("")}</tfoot></table></div>`;
    }
    X.pairs.filter((p) => !p.has_sched).forEach((p) => {
      h += `<div class="note" style="margin-top:6px"><b>${esc(p.crew)}: no schedule.</b> ${p.paid ? `QuickBooks shows ${money(p.paid)} paid to this crew on this job, but it has no crew pay schedule.` : "Assigned in Project Setup, with no crew pay schedule yet."}</div>`;
    });
    if (quiet.length) {
      const cov = quiet.filter((x) => x.source === "sheet_covered"), none = quiet.filter((x) => x.source !== "sheet_covered");
      const nm = (xs) => xs.map((x) => estLabel(x).replace(/^est\. /, "")).join(", ");
      h += `<div class="cpo-quiet">${cov.length ? `${cov.length} ${cov.length === 1 ? "estimate has" : "estimates have"} no crew payments of ${cov.length === 1 ? "its" : "their"} own (${esc(nm(cov))}): the labor is paid on another estimate's Payment Schedule.` : ""}${none.length ? ` ${none.length} ${none.length === 1 ? "estimate has" : "estimates have"} no crew pay planned (${esc(nm(none))}).` : ""}</div>`;
    }
    h += `</div>`;

    // (b) burndown per crew company
    h += `<div class="sec"><h3>Burndown <span class="c">scheduled vs paid, per crew company</span></h3><div class="stack">`;
    h += X.pairs.filter((p) => p.has_sched || p.schedule).map((p) => {
      const sch = p.schedule || 0, pct = sch ? Math.min(100, (p.paid / sch) * 100) : 0, due = sch ? Math.min(100, ((p.to_date || 0) / sch) * 100) : 0;
      const behind = (p.to_date || 0) - p.paid;
      return `<div class="cpo-bd"><div class="cpo-bdh"><b>${esc(p.crew)}</b><span class="faint">${money(p.paid)} paid of ${money(sch)} scheduled · ${money(p.left)} left${p.housing ? ` · ${money(p.housing)} housing` : ""}</span>${p.next_date ? `<span class="r">next ${money(p.next_amount)} on ${md(pd(p.next_date))}</span>` : ""}</div>
        <div class="cpo-bar" title="Paid ${money(p.paid)} · due by today ${money(p.to_date || 0)} · scheduled ${money(sch)}"><span class="cpo-paid" style="width:${pct.toFixed(1)}%"></span>${sch ? `<i class="cpo-due" style="left:${due.toFixed(1)}%"></i>` : ""}</div>
        <div class="faint" style="font-size:11.5px;margin-top:3px">Due by today ${money(p.to_date || 0)}${Math.abs(behind) > TOL(p.to_date || 0) ? ` · <span class="${behind > 0 ? "neg" : ""}">${behind > 0 ? `${money(behind)} not paid yet` : `${money(-behind)} paid ahead`}</span>` : " · on track"}</div></div>`;
    }).join("") || `<div class="note">${X.pairs.length ? "No crew on this job has a payment schedule yet." : "No crew on this job yet."}</div>`;
    const unsched = X.pairs.filter((p) => !(p.has_sched || p.schedule) && p.paid);
    if (unsched.length) h += `<div class="faint" style="font-size:12px">Paid with no schedule: ${unsched.map((p) => `${esc(p.crew)} ${money(p.paid)}`).join(" · ")}.</div>`;
    if (b) h += `<div class="faint" style="font-size:12px">Against the labor estimate: ${money(paid - hz)} labor paid of ${money(b)} (${Math.round(((paid - hz) / b) * 100)}%).</div>`;
    h += `</div></div>`;

    // (c) the Drive Payment Schedule, compared
    const drv = withLines.concat(quiet).filter((x) => x.sheet);
    const other = D.other_files[e] || [];
    h += `<div class="sec"><h3>Drive Payment Schedule <span class="c">the sheet is compared, never written; differences in red</span></h3>`;
    if (!drv.length) h += `<div class="note">No Drive Payment Schedule matched this job${withLines.some((x) => x.source === "app") ? ": its schedule was made in the app" : ""}.</div>`;
    drv.forEach((x) => {
      const f = x.sheet, sh = f.rows.filter((r) => r.amount), ap = X.lines.filter((l) => l.sid === x.id).sort((a, c) => a.seq - c.seq || a.id - c.id);
      h += `<div class="sch"><div class="sh"><b>${esc(f.name)}</b><span class="pill p-est">${esc(estLabel(x))}</span>${f.modified ? `<span class="faint">edited ${mdy(pd(f.modified))}</span>` : ""}<button type="button" class="lnk" data-sheet="${esc(f.fid)}" data-fn="${esc(f.name)}">View sheet</button><span class="r">sheet ${money(sh.reduce((t, r) => t + (r.amount || 0), 0))} · app ${money(ap.reduce((t, l) => t + l.amount, 0))}</span></div>
        <div class="ox"><table class="mini"><thead><tr><th>#</th><th>App date</th><th>Sheet date</th><th>App amount</th><th>Sheet amount</th><th>Sheet paid</th></tr></thead><tbody>${Array.from({ length: Math.max(sh.length, ap.length) }, (_, i) => { const r = sh[i], a = ap[i]; const dd = !r || !a || (r.date || "") !== (a.date || ""), da = !r || !a || Math.abs((r.amount || 0) - a.amount) > 0.5; return `<tr><td>${i + 1}</td><td>${a?.date ? md(pd(a.date)) : "—"}</td><td class="${dd ? "df" : ""}">${r ? (r.date ? md(pd(r.date)) : "blank") : "—"}</td><td>${a ? money(a.amount) : "—"}</td><td class="${da ? "df" : ""}">${r ? money(r.amount) : "—"}</td><td>${r?.paid ? "✓" : ""}</td></tr>`; }).join("")}</tbody></table></div>
        ${x.cmp.length ? `<div class="cmp"><b>The app and the sheet differ</b> <span class="faint">(the app now, against the sheet as read last night)</span><ul>${x.cmp.map((c) => `<li>${esc(c)}</li>`).join("")}</ul></div>` : `<div class="cmp ok">The app and the Drive sheet match.</div>`}
        <div class="path" style="padding:0 10px 8px">${esc(f.path || "")}${f.ptd != null ? ` · paid to date on the sheet ${money(f.ptd)}` : ""}</div></div>`;
    });
    if (other.length) h += `<div class="note" style="margin-top:6px"><b>Other Drive sheets in this job's folder:</b> ${other.map((f) => `<button type="button" class="lnk" data-sheet="${esc(f.fid)}" data-fn="${esc(f.name)}">${esc(f.name)}</button> (${f.rows} rows, ${money(f.total)})`).join("; ")}</div>`;
    h += `</div>`;

    // (d) QuickBooks actuals
    const qb = X.bills.slice().sort((a, c) => c.date.localeCompare(a.date));
    const lineLbl = {}; withLines.forEach((x) => X.lines.filter((l) => l.sid === x.id).forEach((l) => (lineLbl[l.id] = `${l.date ? md(pd(l.date)) : "undated"} · ${estLabel(x)} #${lineNo[l.id] || ""}`)));
    const byc = {}; qb.forEach((bl) => (byc[bl.crew] = (byc[bl.crew] || 0) + bl.amount));
    h += `<div class="sec"><h3>Paid in QuickBooks <span class="c">${Object.entries(byc).map(([c, v]) => `${esc(c)} ${money(v)}`).join(" · ") || "nothing yet"}</span></h3>
      <div class="faint" style="font-size:12px;margin-bottom:6px">QuickBooks tags crew bills to the project, not to an estimate, so each bill is matched to a scheduled payment by crew and pay date.</div>`;
    if (qb.length) h += `<div class="ox"><table class="qb"><thead><tr><th>Date</th><th>Crew</th><th class="n">Amount</th><th>For</th><th>Matched payment</th><th>Description</th></tr></thead><tbody>${qb.slice(0, 50).map((bl) => `<tr><td>${mdy(bl.dd)}</td><td>${esc(bl.crew)}</td><td class="n">${money(bl.amount)}</td><td>${bl.kind === "housing" ? "Lodging" : "Labor"} · ${esc(bl.type)}${bl.doc ? ` #${esc(bl.doc)}` : ""}</td><td>${bl.line ? esc(lineLbl[bl.line] || "") : '<span class="faint">none</span>'}</td><td>${esc(bl.desc || "")}</td></tr>`).join("")}</tbody></table></div>${qb.length > 50 ? `<div class="note">${qb.length - 50} older payments not shown.</div>` : ""}`;
    else h += `<div class="note">No crew bills on this job in QuickBooks yet.</div>`;
    const extras = X.bills.filter((bl) => !bl.line && X.pairs.some((p) => p.crew === bl.crew && p.has_sched));
    if (extras.length) h += `<div class="note" style="margin-top:6px"><b>Paid with no scheduled payment:</b> ${extras.map((bl) => `${esc(bl.crew)} ${money(bl.amount)} on ${md(bl.dd)}${bl.kind === "housing" ? " (lodging)" : ""}`).join("; ")}. No scheduled payment was due near these dates.</div>`;
    const est = j.lodging_est;   // accepted estimates only
    const hotels = X.lodg.filter((x) => !x.crew).reduce((t, x) => t + x.amount, 0), toCrew = X.lodg.filter((x) => x.crew).reduce((t, x) => t + x.amount, 0);
    const inPay = X.scheds.reduce((t, x) => t + (x.lodging || 0), 0);
    const leftL = est - hotels - Math.max(toCrew, inPay);
    if (est || X.lodg.length) {
      h += `<details class="cpo-lod"><summary><b>Lodging and housing</b> <span class="faint">estimate ${money(est)} · hotels ${money(hotels)} · crew's Lodging bills ${money(toCrew)} · in the crew's payments ${money(inPay)} · <span class="${leftL < -TOL(est) ? "neg" : ""}">left ${money(leftL)}</span></span></summary>`;
      h += X.lodg.length ? `<div class="ox"><table class="qb"><thead><tr><th>Date</th><th>Paid to</th><th class="n">Amount</th><th>Account</th><th>Is</th></tr></thead><tbody>${X.lodg.slice().sort((a, c) => c.date.localeCompare(a.date)).slice(0, 30).map((x) => `<tr><td>${mdy(pd(x.date))}</td><td>${esc(x.vendor || "")}</td><td class="n">${money(x.amount)}</td><td>${esc(x.acct || "")}</td><td>${x.crew ? `<span class="pill p-look">Crew housing · ${esc(x.crew)}</span>` : "Hotel / travel"}</td></tr>`).join("")}</tbody></table></div>` : `<div class="note">No lodging bills on this job in QuickBooks.</div>`;
      h += `</details>`;
    }
    h += `</div>`;

    // (e) pending change orders + change log (loaded on open)
    const xx = st.extra[e];
    h += `<div class="sec"><h3>Change log <span class="c">every change to this job's crew pay and offers in the app</span></h3>`;
    if (!xx) h += `<div class="note">Loading the change log…</div>`;
    else {
      if (xx.pending?.length) h += `<div class="note" style="margin-bottom:6px"><b>Pending change orders</b> (labor counted in the estimate above): ${xx.pending.map((p) => `${esc(p.title || (p.doc_number ? `Estimate ${p.doc_number}` : "Change order"))} ${money(p.amount || 0)}`).join("; ")}</div>`;
      const ACT = { "crew_payment.update": "Changed a payment", "crew_payment.add": "Added a payment", "crew_payment.delete": "Removed a payment", "crew_payment.approved": "Approved", "crew_payment.hold": "Put on hold", "crew_schedule.lodging": "Set housing", "crew_schedule.crew": "Changed the crew", "crew_schedule.generate": "Built a schedule", "crew_schedule.delete": "Removed a schedule", "crew_review.decision": "Recorded a decision" };
      const det = (l) => { const ch = l.detail?.changes; return ch ? Object.entries(ch).map(([k2, v]) => `${k2.replace(/_/g, " ")}: ${v[0] ?? "blank"} to ${v[1] ?? "blank"}`).join("; ") : l.detail?.note || ""; };
      const li = (l) => `<li><span class="faint">${md(utcDay(l.at))} ${esc((l.who || "").split("@")[0])}</span> ${esc(ACT[l.action] || String(l.action).replace(/[._]/g, " "))}${det(l) ? `: ${esc(det(l))}` : ""}</li>`;
      const lg = xx.log || [];
      h += lg.length ? `<ul class="dl">${lg.slice(0, 10).map(li).join("")}</ul>${lg.length > 10 ? `<details class="cpo-lod"><summary>Show ${lg.length - 10} older change${lg.length - 10 === 1 ? "" : "s"}</summary><ul class="dl">${lg.slice(10, 200).map(li).join("")}</ul></details>` : ""}` : `<div class="note">No changes in the app yet.</div>`;
    }
    h += `</div>`;
    const pb = $("#cpPb"), y = pb.scrollTop;
    pb.innerHTML = h;
    pb.scrollTop = top ? 0 : y;
  }
  function closeJob() { pane.classList.remove("open"); pane.setAttribute("aria-hidden", "true"); st.job = null; st.jobCrew = null; if (st.v === "fri") renderFri(); }

  // ---------- saving ----------
  async function refresh(msg) {
    st.extra = {};               // each job's extra detail is fetched again
    await load();
    if (R) R = null;             // pay runs load again when shown
    chips(); renderView(); if (st.job) renderPane();
    if (msg) toast(msg);
  }
  async function decide(key, status, note) {
    const i = D.issues.find((x) => x.key === key);
    try {
      await api("/crew-payments/decision", { method: "POST", body: JSON.stringify({ key, entity_id: i?.entity_id || null, status, amount: null, note: note || null, fingerprint: i?.fingerprint || "" }) });
      st.deciding = null;
      await refresh(status ? "Decision saved" : "Decision cleared");
    } catch (err) { toast(`Couldn't save: ${err?.message || err}`); }
  }

  // ---------- Pay runs (12/11, feedback #51) ----------
  // Each payday from the app's crew pay lines (/crew-payments: unpaid payments
  // from a week back to six weeks ahead): crew company, then job and estimate,
  // with labor + housing = what to send. Approve / Hold is a record for whoever
  // runs payroll (financial sign-off); a hold note is typed in place.
  let R = null, rAgain = null;
  async function loadRuns() {
    try {
      R = await api("/crew-payments");
      clearTimeout(rAgain);
      if (R.snapshot?.refreshing) rAgain = setTimeout(() => { if (root.isConnected && st.v === "runs" && !st.holding) loadRuns(); }, 8000);
    } catch (err) { R = { error: err?.message || String(err), runs: [] }; }
    const n = (R.runs || []).length; const el = $("#cpRunsN"); if (el) el.textContent = n ? ` ${n}` : "";
    if (st.v === "runs") renderRuns();
  }
  function renderRuns() {
    const v = $("#vRuns");
    if (!R) { v.innerHTML = `<div class="pr-note">Loading pay runs…</div>`; loadRuns(); return; }
    if (R.error) { v.innerHTML = `<div class="pr-note neg">Couldn't load pay runs: ${esc(R.error)}</div>`; return; }
    const sign = !!R.can_sign;
    const q = st.q;
    const rows = (R.runs || []).filter((r) => (!st.crew || r.crew === st.crew) && (!q || `${r.job} ${r.crew} ${r.pm || ""}`.toLowerCase().includes(q)));
    const todayIso = iso(TODAY);
    let h = `<div class="pr-note">Who to pay each payday, from the crew pay lines set up in Project Setup: labor plus the housing paid to the crew. ${sign ? "Approve or hold each payment; it's a record for whoever runs payroll (the app doesn't send money)." : "Approving or holding a payment needs sign-off access, which an admin can give from Users."}</div><div class="pr">`;
    if (!rows.length) h += `<div class="note">No unpaid crew payments from last week to six weeks out${st.crew || q ? " with these filters" : ""}.</div>`;
    const dates = [...new Set(rows.map((r) => r.date))];
    for (const dt of dates) {
      const g = rows.filter((r) => r.date === dt);
      const lab = g.reduce((t, r) => t + (r.labor ?? r.amount), 0), hz = g.reduce((t, r) => t + (r.housing || 0), 0), tot = g.reduce((t, r) => t + r.amount, 0);
      const ok = g.filter((r) => r.approval?.decision === "approved").length, held = g.filter((r) => r.approval?.decision === "hold").length;
      h += `<section class="pr-day"><div class="pr-dh"><b>${mdy(pd(dt))}</b>${dt < todayIso ? `<span class="pill p-look">Date passed, no matching payment yet</span>` : ""}
        <span class="r">${g.length} payment${g.length === 1 ? "" : "s"} · labor ${money(lab)}${hz ? ` + housing ${money(hz)}` : ""} = <b>${money(tot)}</b> · ${ok} approved${held ? ` · ${held} on hold` : ""}</span>
        ${sign ? `<button class="pd-btn" type="button" data-rall="${esc(dt)}">Approve all without a flag</button>` : ""}</div>
        <div class="ox"><table><thead><tr><th>Crew · job</th><th>Estimate</th><th class="n">Labor</th><th class="n">Housing</th><th class="n">Total</th><th>Check</th><th></th></tr></thead><tbody>`;
      for (const c of [...new Set(g.map((r) => r.crew))].sort()) {
        const cg = g.filter((r) => r.crew === c);
        const cl = cg.reduce((t, r) => t + (r.labor ?? r.amount), 0), ch = cg.reduce((t, r) => t + (r.housing || 0), 0), ct = cg.reduce((t, r) => t + r.amount, 0);
        h += `<tr class="pr-crew"><td>${esc(c)}</td><td class="faint">${cg.length} payment${cg.length === 1 ? "" : "s"}</td><td class="n">${money(cl)}</td><td class="n">${ch ? money(ch) : "—"}</td><td class="n">${money(ct)}</td><td colspan="2"></td></tr>`;
        for (const r of cg) {
          const after = r.paid_on_job + r.amount, over = r.budget > 0 && after > r.budget * 1.1, a = r.approval;
          h += `<tr><td style="padding-left:20px"><button type="button" class="link" data-job="${esc(r.entity_id)}" data-jc="${esc(r.crew)}">${esc(r.job)}</button>${r.note ? `<div class="faint">${esc(r.note)}</div>` : ""}</td>
            <td>${r.estimate ? `#${esc(r.estimate)}` : '<span class="faint">—</span>'}</td>
            <td class="n">${money(r.labor ?? r.amount)}</td><td class="n">${r.housing ? money(r.housing) : '<span class="faint">—</span>'}</td><td class="n"><b>${money(r.amount)}</b></td>
            <td>${over ? `<span class="pill p-over" title="Paid so far plus this payment is ${money(after)}, more than 10% over the ${money(r.budget)} labor + housing budget">Over budget if paid</span>` : ""}${r.approval_lapsed ? `<span class="pill p-look">Changed since approved</span>` : ""}
              ${a ? `<div><span class="st ${a.decision === "hold" ? "st-more" : "st-paid"}">${a.decision === "hold" ? "On hold" : "Approved"}</span> <span class="faint">${esc(a.by || "")}${a.note ? ` · ${esc(a.note)}` : ""}</span></div>` : ""}
              ${st.holding === r.id ? `<form class="pr-hold" data-rhold="${r.id}"><input class="input text-sm" name="note" maxlength="300" placeholder="Why is it on hold?" required><button class="pd-btn" type="submit">Hold</button><button class="pd-btn" type="button" data-rcancel>Cancel</button></form>` : ""}</td>
            <td class="act">${sign ? (a ? `<button class="pd-btn" type="button" data-rappr="clear" data-id="${r.id}">Undo</button>` : `<button class="pd-btn" type="button" data-rappr="approved" data-id="${r.id}">Approve</button> <button class="pd-btn" type="button" data-rappr="hold" data-id="${r.id}">Hold</button>`) : ""}</td></tr>`;
        }
      }
      h += `</tbody></table></div></section>`;
    }
    v.innerHTML = h + `</div>`;
    if (st.holding) v.querySelector(`form[data-rhold] input`)?.focus();
  }
  async function approveRuns(ids, decision, note) {
    try {
      await api("/crew-payments/approval", { method: "POST", body: JSON.stringify({ ids, decision, note }) });
      st.holding = null;
      await loadRuns();
      toast(decision === "approved" ? `Approved ${ids.length === 1 ? "" : `${ids.length} payments`}`.trim() : decision === "hold" ? "Put on hold" : "Cleared");
    } catch (err) { toast(`Couldn't save: ${err?.message || err}`); }
  }

  // ---------- render + events ----------
  function renderView() {
    $("#vFri").hidden = st.v !== "fri"; $("#vRuns").hidden = st.v !== "runs"; $("#vJobs").hidden = st.v !== "jobs"; $("#vPaper").hidden = st.v !== "paper";
    root.querySelectorAll("[data-v]").forEach((x) => x.setAttribute("aria-selected", String(x.dataset.v === st.v)));
    if (st.v === "fri") renderFri(); else if (st.v === "runs") renderRuns(); else if (st.v === "jobs") renderJobs(); else renderPaper();
  }
  function render() { chips(); renderView(); }

  on($("#cpQ"), "input", (ev) => { st.q = ev.target.value.trim().toLowerCase(); render(); });
  on($("#cpCrew"), "change", (ev) => { st.crew = ev.target.value; render(); });
  on($("#cpScope"), "change", (ev) => { st.scope = ev.target.value; keep(); render(); });
  on($("#cpChips"), "click", (ev) => { const b = ev.target.closest("[data-f]"); if (!b) return; st.focus = st.focus === b.dataset.f ? "" : b.dataset.f; render(); });
  on($("#cpNext"), "click", (ev) => { const b = ev.target.closest("[data-k]"); if (!b) return; if (st.v !== "fri") { st.v = "fri"; keep(); renderView(); } goK(+b.dataset.k); });
  root.querySelectorAll("[data-v]").forEach((b) => on(b, "click", () => { st.v = b.dataset.v; keep(); renderView(); }));
  on($("#vFri"), "click", (ev) => {
    const cr = ev.target.closest("[data-crew]"); if (cr) { const c = cr.dataset.crew; st.open.has(c) ? st.open.delete(c) : st.open.add(c); renderFri(); return; }
    const cc = ev.target.closest("[data-crewcell]"); if (cc) { st.open.add(cc.dataset.crewcell); renderFri(); return; }
    const jb = ev.target.closest("[data-job]"); if (jb) openJob(jb.dataset.job, jb.dataset.jc, jb.dataset.k != null ? +jb.dataset.k : null);
  });
  on($("#vRuns"), "click", (ev) => {
    const ap = ev.target.closest("[data-rappr]");
    if (ap) {
      const id = Number(ap.dataset.id);
      if (ap.dataset.rappr === "clear") { approveRuns([id], null, null); return; }
      if (ap.dataset.rappr === "hold") { st.holding = id; renderRuns(); return; }
      approveRuns([id], "approved", null); return;
    }
    if (ev.target.closest("[data-rcancel]")) { st.holding = null; renderRuns(); return; }
    const all = ev.target.closest("[data-rall]");
    if (all) {
      const dt = all.dataset.rall;
      const ids = (R.runs || []).filter((r) => r.date === dt && (!st.crew || r.crew === st.crew) && !r.approval && !(r.budget > 0 && r.paid_on_job + r.amount > r.budget * 1.1)).map((r) => r.id);
      if (!ids.length) { toast("Nothing to approve: every payment there is decided or flagged."); return; }
      if (all.dataset.sure !== "1") { all.dataset.sure = "1"; all.textContent = `Approve ${ids.length} payment${ids.length === 1 ? "" : "s"}? Click again`; setTimeout(() => { if (all.isConnected) { all.dataset.sure = ""; all.textContent = "Approve all without a flag"; } }, 4000); return; }
      approveRuns(ids, "approved", null); return;
    }
    const jb = ev.target.closest("[data-job]");
    if (jb) {
      const e = jb.dataset.job;
      if (J[e]) openJob(e, jb.dataset.jc);       // a job outside the page's scope opens its crew pay in Setup
      else openSetupOverlay({ qboId: e, name: jb.textContent.trim(), moneyTab: "crew", onClose: (changed) => { if (changed) refresh(); } });
    }
  });
  on($("#vRuns"), "submit", (ev) => {
    const f = ev.target.closest("[data-rhold]"); if (!f) return;
    ev.preventDefault();
    const note = String(new FormData(f).get("note") || "").trim(); if (!note) return;
    approveRuns([Number(f.dataset.rhold)], "hold", note);
  });
  on($("#vJobs"), "click", (ev) => {
    const x = ev.target.closest("[data-xj]"); if (x) { const k = "job:" + x.dataset.xj; st.open.has(k) ? st.open.delete(k) : st.open.add(k); renderJobs(); return; }
    const jb = ev.target.closest("tr[data-job]"); if (jb) openJob(jb.dataset.job);
  });
  on($("#vPaper"), "click", (ev) => {
    const fm = ev.target.closest("[data-forms]"); if (fm) { openFormsPanel(fm.dataset.forms, J[fm.dataset.forms]?.name); return; }
    const jb = ev.target.closest("[data-job]"); if (jb) openJob(jb.dataset.job);
  });
  on(pane, "click", (ev) => {
    const t = ev.target;
    if (t.closest("#cpX")) return closeJob();
    if (t.closest("#cpBilling")) { const e = st.job; openSetupOverlay({ qboId: e, name: J[e]?.name, moneyTab: "crew", onClose: (changed) => { if (changed) { st.extra[e] = null; refresh(); } } }); return; }
    const sh = t.closest("[data-sheet]"); if (sh) { openDocViewer({ drive: sh.dataset.sheet, filename: sh.dataset.fn }); return; }
    const dc = t.closest("[data-dec]"); if (dc) { st.deciding = dc.dataset.dec; renderPane(); const sel = pane.querySelector(`form[data-decide] select`); if (sel) { sel.value = dc.dataset.st; pane.querySelector("form[data-decide] input")?.focus(); } return; }
    const rd = t.closest("[data-redo]"); if (rd) { st.deciding = rd.dataset.redo; renderPane(); return; }
    if (t.closest("[data-cancel]")) { st.deciding = null; renderPane(); return; }
    const cl = t.closest("[data-clear]"); if (cl) { decide(cl.dataset.clear, null, null); return; }
  });
  on(pane, "submit", (ev) => {
    const form = ev.target.closest("[data-decide]"); if (!form) return;
    ev.preventDefault();
    const fd = new FormData(form);
    decide(form.dataset.decide, fd.get("status"), fd.get("note"));
  });
  on(document, "keydown", (ev) => { if (ev.key === "Escape" && pane.classList.contains("open") && !document.querySelector(".dv-backdrop, .pd-backdrop")) closeJob(); });
  on(window, "resize", fit);
  // back on this tab (after editing in Setup in another one): show the current figures
  on(document, "visibilitychange", () => { if (document.visibilityState === "visible" && root.isConnected && !st.deciding) refresh().catch(() => {}); });
  fit();
  render();
  const want = new URLSearchParams(location.hash.split("?")[1] || "").get("job");
  if (want && J[want]) openJob(want);
}
