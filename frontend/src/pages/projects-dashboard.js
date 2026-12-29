// Projects dashboard (12/5): every open job for executives and PMs, then a
// working mode for one job. Replaces the PM board home and job page.
//
//   #/pm                  the dashboard: tiles (on site, starting in 30 days,
//                         open contract value, profit or open invoices, needs
//                         attention), a timeline of dated jobs coloured by stage
//                         with value and billed on every bar, "Needs attention",
//                         charts (invoiced and won by month, each PM's plate,
//                         crew pay coming up), My work. Crew forms to review
//                         are "Needs attention" items (open the job's Forms tab).
//                         PM chips filter everything; a PM starts on "My projects".
//                         "New & in setup" switches the page to the jobs still
//                         being set up (Project Setup's To do list): won, how
//                         long ago, start date, which setup step holds each one.
//                         A job there opens in Project Setup, where the work is.
//   #/pm/project/<id>     working mode: a rail of the jobs in the current filter
//                         (switch jobs without going back), the job's header,
//                         meters (crew-days, billed, spend vs budget, steps),
//                         dates, and its working tabs (pages/pm.js mountPmJobTabs:
//                         Steps one stage at a time, Work days, Checklists, Forms,
//                         Money, Documents, Contacts, Crew).
// Data: GET /api/pm/dashboard and /api/pm/dashboard/setup (backend/app/pm/
// dashboard.py), cached here so moving between the views and modes is instant.
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import { mountPmJobTabs, mountMyWork } from "./pm.js";
import { costCardHtml } from "../utils/jt-view.js";
import { mountReadyBox } from "../utils/closeout-ready.js";   // 12/14: the PM's "Ready for closeout"
import { allBody, wireAll, loadAll, allData, allTabCount } from "./projects-portfolio.js";
import { mountPmStartup } from "./pm-startup.js";   // 12/14: the PM's start-up steps, then the daily loop
import { briefSlot, openScopePane } from "../utils/job-brief.js";   // 12/28: scope and site under the job's name
import { mountPmWorkspace } from "./pm-workspace.js";   // 12/16: one timeline + persistent tabs (the new layout)

// 12/14: the PM's start-up steps on a dashboard row (backend pm/startup.py "su"):
// "Start-up 5/8" (red when a step is late), "Ready", or "Running".
const suTip = (su) => `${su.label}${su.late ? ` · late: ${su.late_why}` : ""}${su.next ? ` · next: ${su.next}` : ""}`;
const suChip = (j, long = false) => {
  const su = j.su;
  if (!su) return "";
  if (su.running && !long) return "";      // the timeline only flags jobs still in start-up
  const k = su.ready || su.running ? "good" : su.late ? "bad" : "warn";
  const t = long ? su.label + (su.late ? " · late" : "") : `${su.n}/${su.of}`;   // label: Start-up 5 of 8, Ready to start, Running
  return `<span class="pdb-st pdb-${k} pdb-su" title="${esc(suTip(su))}">${esc(t)}</span>`;
};
// 12/14: full screen working mode (remembered; Esc or the button leaves it)
const FULL_KEY = "opi_pm_full";
const fullOn = () => { try { return localStorage.getItem(FULL_KEY) === "1"; } catch (_) { return false; } };
const applyFull = (on) => document.documentElement.classList.toggle("pdb-fullscreen", !!on);
const setFull = (on) => { try { localStorage.setItem(FULL_KEY, on ? "1" : "0"); } catch (_) { /* private mode */ } applyFull(on); const b = document.getElementById("pdbFull"); if (b) { b.setAttribute("aria-pressed", String(!!on)); b.innerHTML = fullLabel(on); } };
const fullLabel = (on) => (on ? "⤡ Exit full screen" : "⤢ Full screen");
const fullBtn = () => `<button type="button" class="pd-btn pdb-fullbtn" id="pdbFull" aria-pressed="${fullOn()}" title="Give this job the whole window (Esc leaves)">${fullLabel(fullOn())}</button>`;
// 12/16 (owner): the job page is one timeline + tabs (pages/pm-workspace.js). The old
// layout (start-up card, Steps tab, side column) stays one click away until it's retired:
// the "Old layout" button, or #/pm/project/<id>?layout=old (remembered in localStorage).
const LAYOUT_KEY = "opi_pm_layout";
const oldLayout = () => { try { return localStorage.getItem(LAYOUT_KEY) === "old"; } catch (_) { return false; } };
const setLayout = (old) => { try { localStorage.setItem(LAYOUT_KEY, old ? "old" : "new"); } catch (_) { /* private mode */ } };
const layoutBtn = () => `<button type="button" class="pd-btn pdb-laybtn" data-pdb-layout="${oldLayout() ? "new" : "old"}" title="${oldLayout() ? "Back to the new layout: one timeline and the job's tabs" : "The layout before 12/16 (start-up card and Steps tab), while it's still here"}">${oldLayout() ? "New layout" : "Old layout"}</button>`;

// 12/8: the Job cost card (job cost & margin tracking, /api/jobtrack/job): per
// category spent so far vs the estimate, with the heads-up / over flags.
// Replaces "Budget by line" once loaded; that stays if the job has no data.
const JT = {};
function loadJobCost(id) {
  if (JT[id] !== undefined) return;
  JT[id] = null;
  api(`/jobtrack/job/${encodeURIComponent(id)}`).then((d) => {
    JT[id] = d;
    const el = document.getElementById("pdbJobCost");
    if (el && el.dataset.id === id) el.innerHTML = costCardHtml(d);
  }).catch(() => { JT[id] = false; });
}

const DAY = 864e5;
const KEY = "opi_pmdash";
const pd = (s) => { if (!s) return null; const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return new Date(y, m - 1, d); };
const days = (a, b) => Math.round((b - a) / DAY);
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const fd = (s) => { const d = typeof s === "string" ? pd(s) : s; return d ? `${MON[d.getMonth()]} ${d.getDate()}` : "—"; };
const m$ = (v) => { v = Math.round(v || 0); const a = Math.abs(v), s = v < 0 ? "-$" : "$"; return a >= 1e6 ? s + (a / 1e6).toFixed(a >= 1e7 ? 1 : 2) + "M" : a >= 1e4 ? s + Math.round(a / 1e3) + "K" : s + a.toLocaleString("en-US"); };
const pct = (a, b) => (b ? Math.max(0, Math.min(100, (a / b) * 100)) : 0);
const sn = (n) => String(n || "").split(" - ").slice(0, 2).join(" ");
const ini = (n) => (n ? n.split(" ").map((x) => x[0]).join("").slice(0, 2) : "?");
const G = {
  onsite: ["On site now", "var(--pdb-on)", "var(--pdb-on2)"],
  soon: ["Starting in the next 30 days", "var(--pdb-soon)", "var(--pdb-soon2)"],
  later: ["Later", "var(--pdb-later)", "var(--pdb-later2)"],
  nodates: ["Won, no dates yet", "var(--pdb-nod)", "#94a3b8"],
};
const ORDER = ["onsite", "soon", "later", "nodates"];
const PMC = ["#0f766e", "#1d4ed8", "#7c3aed", "#be185d", "#b45309", "#0369a1", "#4d7c0f", "#9f1239"];
const chip = (t, k) => `<span class="pdb-st pdb-${k}">${esc(t)}</span>`;

let D = null, loadedAt = 0, loading = null, again = null;
let SD = null, sLoadedAt = 0, sLoading = null;
let lastMode = null;
let FL = [], FR = [], PAST = {};   // open flags / help requests on every job, the reasons list, resolved counts per job
const loadFlags = () => api("/pm/flags").then((d) => { FL = d.flags || []; FR = d.reasons || []; PAST = d.past || {}; return FL; }).catch(() => FL);
const flagsOf = (id) => FL.filter((f) => f.entity_id === id);
// 12/7 (owner): a job keeps the record that it had issues once they're resolved
const pastOf = (id) => PAST[String(id)] || 0;
const pastMark = (id) => { const n = pastOf(id); return n ? `<span class="pdb-past" title="${n} past issue${n === 1 ? "" : "s"}, all resolved: see Issues on this job"><svg width="9" height="10" viewBox="0 0 9 10" aria-hidden="true"><path d="M1.5 9.5V1h5.5l-1.3 2 1.3 2H1.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>${n}<span class="sr-only"> past issue${n === 1 ? "" : "s"}</span></span>` : ""; };
const HIST = {};   // job id -> resolved flags, newest first (working mode)
const loadHist = (id) => api(`/pm/project/${encodeURIComponent(id)}/flags`).then((d) => { HIST[id] = (d.flags || []).filter((f) => f.resolved_at); return HIST[id]; }).catch(() => HIST[id] || []);
const ago = (iso) => { const m = Math.round((Date.now() - new Date(iso)) / 60000); return m < 60 ? `${Math.max(1, m)} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`; };
// v: "run" (jobs underway) or "setup" (new & in setup); sf: the setup view's tile, step and age filters
const st = { pm: null, kf: null, q: "", v: "run", sf: { t: "new", s: null, a: null } };
try { Object.assign(st, JSON.parse(localStorage.getItem(KEY) || "{}"), { kf: null, sf: { t: "new", s: null, a: null } }); } catch (_) { /* fresh */ }
const save = () => { try { localStorage.setItem(KEY, JSON.stringify({ pm: st.pm, q: st.q, v: st.v })); } catch (_) { /* private mode */ } };

/** Open the dashboard on "All projects" (the old All Projects page links here). */
export function showAllProjects() { st.v = "all"; save(); }

function loadSetup(fresh = false) {
  if (!fresh && SD && Date.now() - sLoadedAt < 60000) return Promise.resolve(SD);
  if (sLoading) return sLoading;
  sLoading = api(`/pm/dashboard/setup${fresh ? "?fresh=1" : ""}`).then((d) => { SD = d; sLoadedAt = Date.now(); return d; })
    .finally(() => { sLoading = null; });
  return sLoading;
}

async function load(fresh = false) {
  if (!fresh && D && Date.now() - loadedAt < 60000) return D;
  // a fresh load asked for while one is running waits for it, then loads again
  // (12/14: ticking start-up steps quickly left the header a step behind)
  if (loading) {
    if (!fresh) return loading;
    if (!again) again = loading.then(() => { again = null; return load(true); });   // one follow-up, however many asked
    return again;
  }
  loading = api(`/pm/dashboard${fresh ? "?fresh=1" : ""}`).then((d) => {
    const today = pd(d.today), soon = new Date(+today + 30 * DAY);
    for (const j of d.jobs) {
      j.g = ["active", "finishing"].includes(j.stage) ? "onsite" : !j.s || !j.ranges.length ? "nodates" : pd(j.s) <= soon ? "soon" : "later";
    }
    D = d; loadedAt = Date.now();
    if (st.pm == null || (st.pm !== "all" && st.pm !== "none" && !d.pms.includes(st.pm))) st.pm = d.me && d.jobs.some((j) => j.pms.includes(d.me)) ? d.me : "all";
    return d;
  }).finally(() => { loading = null; });
  return loading;
}

const pmColor = (n) => PMC[Math.max(0, (D?.pms || []).indexOf(n)) % PMC.length];
const hue = (j) => (j.stage === "finishing" ? ["var(--pdb-fin)", "var(--pdb-fin2)"] : [G[j.g][1], G[j.g][2]]);
const inPm = (j, p) => p === "all" || (p === "none" ? !j.pms.length : j.pms.includes(p));
const scoped = () => D.jobs.filter((j) => inPm(j, st.pm) && (!st.q || `${j.name} ${j.cust}`.toLowerCase().includes(st.q.toLowerCase())));
const filtered = () => scoped().filter((j) => !st.kf || (st.kf === "attn" ? j.alerts.length || j.od : st.kf === "open" || st.kf === "open2" ? true : j.g === st.kf));
const activePms = (J = D.jobs) => D.pms.filter((p) => p === st.pm || J.some((j) => j.pms.includes(p)));
const viewJobs = () => (st.v === "setup" ? (SD ? SD.jobs : []) : D.jobs);

// ── the page ────────────────────────────────────────────────────────────────
export async function projectsDashboardPage(routeFn, params = null) {
  let id = params && params.projectId ? String(params.projectId) : null;
  if (id && id.includes("?")) {          // #/pm/project/<id>?layout=old|new
    const [p, qs] = id.split("?");
    id = p;
    const lay = new URLSearchParams(qs).get("layout");
    if (lay) setLayout(lay === "old");
    history.replaceState(null, "", `#/pm/project/${encodeURIComponent(id)}`);
  }
  const mode = id ? "work" : "dash";
  const shell = (body) => setShell({
    title: "Projects dashboard",
    subtitle: id ? "Working on a job: switch jobs on the left, or go back to the dashboard" : "Every open job: what's on site, what's starting, what it's worth, and what needs a hand",
    bodyHtml: `<div class="pdb" id="pdb">${body}</div>`, showLogout: true, routeFn,
  });
  if (!D) shell(`<div class="text-sm text-white/60">Loading the dashboard…</div>`);
  try { await load(); }
  catch (e) { shell(`<div class="card p-5 text-sm text-red-700">Couldn't load the dashboard: ${esc(e?.message || String(e))}</div>`); return; }
  if ((location.hash.startsWith("#/pm/project/") ? "work" : location.hash === "#/pm" ? "dash" : null) !== mode) return;   // the user moved on

  const draw = () => {
    shell(mode === "work" ? workHtml(id) : dashHtml());
    wire(routeFn, mode, id);
  };
  const flip = lastMode && lastMode !== mode && document.startViewTransition && !matchMedia("(prefers-reduced-motion: reduce)").matches;
  lastMode = mode;
  if (flip) document.startViewTransition(draw); else draw();
  window.scrollTo({ top: 0 });
}

// ── dashboard ───────────────────────────────────────────────────────────────
function dashHtml() {
  return `
    <div class="pdb-vrow">
      <div class="pdb-views" id="pdbViews" role="tablist" aria-label="Which jobs">${viewTabs()}</div>
      <div class="pdb-tools">
        <input id="pdbQ" class="input pdb-search" type="search" placeholder="Search job or customer" value="${esc(st.q)}">
        <button type="button" class="pd-btn" id="pdbRefresh" title="Rebuild from the latest data">Refresh</button>
      </div>
    </div>
    <div class="pdb-chips" id="pdbPm" aria-label="Filter by PM">${pmChips()}</div>
    <div id="pdbFlags">${flagBanner()}</div>
    <div id="pdbBody">${st.v === "setup" ? setupBody() : st.v === "all" ? allBody(st) : runBody()}</div>
    <div id="pdbMyWork"></div>`;
}

function viewTabs() {
  const q = st.q.toLowerCase(), m = (j) => inPm(j, st.pm) && (!q || `${j.name} ${j.cust}`.toLowerCase().includes(q));
  const run = D.jobs.filter(m), su = SD ? SD.jobs.filter((j) => m(j) && j.kind === "new") : null;
  const v = (k, l, n, sub) => `<button type="button" role="tab" class="pdb-view" data-v="${k}" aria-selected="${st.v === k}"><b>${l}</b><span>${n}</span><small>${sub}</small></button>`;
  return v("run", "Underway", `${run.length} jobs · ${m$(run.reduce((s, j) => s + j.val, 0))}`, "on site, starting, scheduled")
    + v("setup", "New &amp; in setup", su ? `${su.length} jobs · ${m$(su.reduce((s, j) => s + j.val, 0))}` : "…", "won, being set up in Project Setup")
    + v("all", "All projects", allTabCount(st), "every job: stage, money, field activity");
}

function runBody() {
  return `
    <div class="pdb-kpis" id="pdbKpis">${kpis()}</div>
    <div class="pdb-r2">
      <div class="card pdb-c"><div class="pdb-hd"><h2>Timeline</h2><span class="pdb-sub" id="pdbTlSub"></span>
        <span class="pdb-r pdb-leg"><span><i style="background:var(--pdb-on)"></i>On site</span><span><i style="background:var(--pdb-fin)"></i>Finishing</span><span><i style="background:var(--pdb-soon)"></i>Next 30 days</span><span><i style="background:var(--pdb-later)"></i>Later</span></span></div>
        <div class="pdb-tl" id="pdbTl">${timeline()}</div><div id="pdbNod">${undated()}</div></div>
      <div class="card pdb-c pdb-attc"><div class="pdb-hd"><h2>Needs attention</h2><span class="pdb-sub" id="pdbAttSub"></span></div><div class="pdb-att" id="pdbAtt">${attention()}</div></div>
    </div>
    <div class="pdb-r3" id="pdbCharts">${charts()}</div>`;
}

function pmChips() {
  const J = st.v === "setup" ? viewJobs().filter((j) => j.kind === (st.sf.t === "review" ? "review" : "new")) : st.v === "all" && allData() ? allData().jobs : D.jobs;
  const ps = activePms(J), n = (p) => J.filter((j) => inPm(j, p)).length;
  const me = D.me && ps.includes(D.me) ? D.me : null;
  const opts = me ? [[me, "My projects"], ["all", "All PMs"], ...ps.filter((p) => p !== me).map((p) => [p, p])] : [["all", "All PMs"], ...ps.map((p) => [p, p])];
  if (J.some((j) => !j.pms.length) || st.pm === "none") opts.push(["none", "No PM yet"]);
  return `<span class="pdb-lab">PM</span>` + opts.map(([v, l]) => `<button type="button" class="pdb-chip" data-pm="${esc(v)}" aria-pressed="${v === st.pm}">${v !== "all" && v !== "none" ? `<span class="pdb-ini sm" style="--pmc:${pmColor(v)}">${esc(ini(v))}</span>` : ""}${esc(l)} <small>${n(v)}</small></button>`).join("");
}

function kpis() {
  const J = scoped(), sum = (a, f) => a.reduce((s, j) => s + (f(j) || 0), 0);
  const on = J.filter((j) => j.g === "onsite"), so = J.filter((j) => j.g === "soon");
  const val = sum(J, (j) => j.val), bil = sum(J, (j) => j.billed);
  const att = J.filter((j) => j.alerts.length || j.od), od = sum(J, (j) => j.od);
  const soonBy = fd(new Date(+pd(D.today) + 30 * DAY));
  const T = [
    ["onsite", "On site now", `${on.length} job${on.length === 1 ? "" : "s"}`, `${m$(sum(on, (j) => j.val))} of work on site`, "var(--pdb-on)"],
    ["soon", "Starting in 30 days", `${so.length} job${so.length === 1 ? "" : "s"}`, `${m$(sum(so, (j) => j.val))} starting by ${soonBy}`, "var(--pdb-soon)"],
    ["open", "Open contract value", m$(val), `<span class="pdb-mb"><i style="width:${pct(bil, val)}%"></i></span>${m$(bil)} billed · ${m$(val - bil)} left to bill`, "var(--pdb-brand)"],
    D.can_fin
      ? ["open2", "Estimated profit", m$(sum(J, (j) => j.profit)), `${val ? Math.round((sum(J, (j) => j.profit) / val) * 100) : 0}% margin on these jobs (estimate cost)`, "#0891b2"]
      : ["open2", "Open invoices", m$(sum(J, (j) => j.ar)), "billed, not yet paid by the customer", "#0891b2"],
    ["attn", "Needs attention", `${att.length} job${att.length === 1 ? "" : "s"}`, `${od} steps overdue · ${sum(J, (j) => j.alerts.length)} alerts`, "#e11d48"],
  ];
  return T.map(([k, l, v, c, h]) => `<button type="button" class="card pdb-kpi" data-k="${k}" style="--hue:${h}" aria-pressed="${st.kf === k}">
    <span class="k">${l}</span><span class="v${k === "attn" && att.length ? " bad" : ""}">${v}</span><span class="c">${c}</span></button>`).join("");
}

function timeline() {
  const J = filtered(), dated = J.filter((j) => j.g !== "nodates");
  const today = pd(D.today), t0 = new Date(+today - 21 * DAY), t1 = new Date(+today + 126 * DAY);
  const span = days(t0, t1), X = (d) => pct(days(t0, d), span);
  let ax = "", gl = "";
  for (let d = new Date(t0); d <= t1; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
    if (d.getDay() === 1) { gl += `<i class="gl" style="left:${X(d)}%"></i>`; ax += `<span class="w" style="left:${X(d)}%">${d.getDate()}</span>`; }
    if (d.getDate() === 1 || +d === +t0) ax += `<span class="m" style="left:calc(${X(d)}% + 3px)">${MON[d.getMonth()]}${d.getMonth() === 0 || +d === +t0 ? " " + d.getFullYear() : ""}</span>`;
  }
  const tod = `<i class="pdb-today" style="left:${X(today)}%"></i>`;
  let h = `<div class="pdb-tlh"><div class="pdb-tlh-l">Job · PM · value</div><div class="ax">${ax}<i class="pdb-today" style="left:${X(today)}%;top:auto;height:8px"><span>Today</span></i></div></div>`;
  for (const g of ["onsite", "soon", "later"]) {
    const R = dated.filter((j) => j.g === g).sort((a, b) => (a.s || "").localeCompare(b.s || ""));
    if (!R.length) continue;
    h += `<div class="pdb-tg" style="--hue:${G[g][1]}"><div><i class="sw"></i>${G[g][0]} <span class="n">${R.length} · ${m$(R.reduce((s, j) => s + j.val, 0))}</span></div><div class="trk">${tod}</div></div>`;
    for (const j of R) {
      const [c1, c2] = hue(j);
      let lab = 0;
      const bars = j.ranges.map((r) => {
        const a = pd(r.s), b = new Date(+pd(r.e) + DAY * (1 + (r.ov || 0)));
        if (b < t0 || a > t1) return "";
        const l = X(a < t0 ? t0 : a), w = Math.max(0.6, X(b > t1 ? t1 : b) - l);
        const tip = `${j.name}|${r.pk || "Dates"}: ${fd(r.s)} – ${fd(r.e)}${r.ov ? ` + ${r.ov} overage days` : ""}|${m$(j.val)} · ${Math.round(pct(j.billed, j.val))}% billed`;
        return `<span class="bar${a < t0 ? " cl" : ""}${b > t1 ? " cr" : ""}" style="left:${l}%;width:${w}%;--hue:${c1};--hue2:${c2}" data-tip="${esc(tip)}">${w > 9 && !lab++ ? esc(m$(j.val)) : ""}<span class="bf"><i style="width:${pct(j.billed, j.val)}%"></i></span></span>`;
      }).join("");
      const pm = j.pms[0];
      h += `<div class="pdb-tr" tabindex="0" role="button" data-j="${esc(j.id)}"><div class="nm">${pm ? `<span class="pdb-ini" style="--pmc:${pmColor(pm)}" title="${esc(j.pms.join(", "))}">${esc(ini(pm))}</span>` : `<span class="pdb-ini" style="--pmc:#94a3b8" title="No PM yet">?</span>`}${flagsOf(j.id).length ? `<span class="pdb-fl" title="${esc(flagsOf(j.id).map((f) => `${f.kind_label}: ${f.reason}`).join("; "))}">⚑</span>` : j.alerts.length || j.od ? `<i class="dot" title="${j.alerts.length} alerts, ${j.od} steps overdue"></i>` : ""}<b title="${esc(j.name)}">${esc(sn(j.name))}</b>${flagsOf(j.id).length ? "" : pastMark(j.id)}${suChip(j)}<span class="v">${m$(j.val)}</span></div><div class="trk">${gl}${tod}${bars}</div></div>`;
    }
  }
  if (!dated.length) h += `<div class="pdb-empty">No dated jobs for this filter.</div>`;
  return h;
}

function undated() {
  const nd = filtered().filter((j) => j.g === "nodates");
  if (!nd.length) return "";
  return `<div class="pdb-hd" style="margin:12px 0 0"><h2 style="font-size:13.5px">Won, no dates yet</h2><span class="pdb-sub">${nd.length} job${nd.length === 1 ? "" : "s"} · ${m$(nd.reduce((s, j) => s + j.val, 0))}: dates are set in Project Setup or Schedule2</span></div>
    <div class="pdb-nod">${nd.sort((a, b) => b.val - a.val).map((j) => `<button type="button" data-j="${esc(j.id)}">${esc(j.name)} · <b>${m$(j.val)}</b></button>`).join("")}</div>`;
}

function attItems() {
  const it = [];
  for (const j of filtered()) {
    for (const a of j.alerts) it.push({ j, sev: a.sev, t: a.text, w: a.sev === "bad" ? 5 : 3 });
    if (j.next && ["overdue", "due_today"].includes(j.next.state) && j.next.who !== "office")
      it.push({ j, sev: j.next.state === "overdue" ? "warn" : "info", t: `${j.next.state === "overdue" ? "Overdue" : "Due today"}: ${j.next.label}`, w: 2, step: 1 });
    if (j.today && j.today.daily === "missing") it.push({ j, sev: "bad", t: "No Daily Update from the crew today", w: 4 });
    if (j.su && j.su.late && !j.su.running) {
      const soon = j.s && days(pd(D.today), pd(j.s)) <= 7;
      it.push({ j, sev: soon ? "bad" : "warn", t: `Start-up late (${j.su.n} of ${j.su.of} done): ${j.su.late_why}`, w: soon ? 5 : 3 });
    }
    if (j.today && j.today.to_review) it.push({ j, sev: j.today.flags ? "bad" : "warn", t: `${j.today.to_review} crew form${j.today.to_review === 1 ? "" : "s"} to review${j.today.flags ? ` (${j.today.flags} red flag${j.today.flags === 1 ? "" : "s"})` : ""}`, w: j.today.flags ? 4 : 2, tab: "forms" });
  }
  return it.sort((a, b) => b.w - a.w || b.j.att - a.j.att);
}
function attention() {
  const it = attItems();
  return it.length ? it.slice(0, 50).map((x) => `<button type="button" class="pdb-ai" data-j="${esc(x.j.id)}"${x.tab ? ` data-tab="${x.tab}"` : ""}><span class="ic pdb-${x.sev === "bad" ? "bad" : x.sev === "warn" ? "warn" : "info"}">${x.sev === "bad" ? "!" : x.step ? "→" : "i"}</span><span class="t">${esc(x.t)}</span><span class="j">${esc(x.j.name)}${x.j.pms[0] ? " · " + esc(x.j.pms[0]) : ""}</span></button>`).join("")
    : `<p class="pdb-sub">Nothing needs attention for this filter.</p>`;
}

function charts() {
  let h = "";
  if (D.company) {
    const c = D.company, mo = [...new Set([...c.invoiced, ...c.won].map((r) => r.ym))].sort().slice(-13);
    const g = (a, ym) => (a.find((r) => r.ym === ym) || {}).amt || 0, mx = Math.max(1, ...mo.map((m) => Math.max(g(c.invoiced, m), g(c.won, m))));
    const lab = (ym) => { const [y, m] = ym.split("-"); return MON[m - 1] + (m === "01" ? " " + y.slice(2) : ""); };
    const cur = D.today.slice(0, 7);
    h += `<div class="card pdb-c"><div class="pdb-hd"><h2>Invoiced and won, by month</h2><span class="pdb-r pdb-leg"><span><i style="background:var(--pdb-on)"></i>Invoiced</span><span><i style="background:var(--pdb-later)"></i>Won (estimates accepted)</span></span></div>
      <div class="pdb-cols">${mo.map((m) => `<div class="col" data-tip="${esc(`${lab(m)}${m === cur ? " (to date)" : ""}|Invoiced ${m$(g(c.invoiced, m))}|Won ${m$(g(c.won, m))}`)}"><i style="height:${pct(g(c.invoiced, m), mx)}%;background:var(--pdb-on)${m === cur ? ";opacity:.5" : ""}"></i><i style="height:${pct(g(c.won, m), mx)}%;background:var(--pdb-later)${m === cur ? ";opacity:.5" : ""}"></i></div>`).join("")}</div>
      <div class="pdb-xl">${mo.map((m) => `<span>${lab(m)}</span>`).join("")}</div>
      <p class="pdb-sub" style="margin:8px 0 0">All of OPI from QuickBooks (the PM filter doesn't apply here). Open invoices ${m$(c.open_ar)}.</p></div>`;
  }
  const rows = activePms().map((p) => { const J = D.jobs.filter((j) => j.pms.includes(p)); return { p, J, v: J.reduce((s, j) => s + j.val, 0) }; }).sort((a, b) => b.v - a.v);
  const mv = Math.max(1, ...rows.map((r) => r.v));
  h += `<div class="card pdb-c"><div class="pdb-hd"><h2>Work on each PM's plate</h2><span class="pdb-sub">open contract value; click to filter</span></div><div class="pdb-hb">${rows.map((r) => `<button type="button" data-pm="${esc(r.p)}" class="${st.pm === r.p ? "sel" : ""}"><span class="nm">${esc(r.p)}</span><span class="tk" style="width:${Math.max(4, pct(r.v, mv))}%">${ORDER.map((k) => { const v = r.J.filter((j) => j.g === k).reduce((s, j) => s + j.val, 0); return v ? `<i style="width:${pct(v, r.v)}%;background:${G[k][1]}" data-tip="${esc(`${r.p}|${G[k][0]}: ${m$(v)}`)}"></i>` : ""; }).join("")}</span><span class="vv">${m$(r.v)}</span></button>`).join("")}</div>
    <div class="pdb-leg" style="margin-top:8px">${ORDER.map((k) => `<span><i style="background:${G[k][1]}"></i>${G[k][0].replace("Starting in the next", "Next")}</span>`).join("")}</div></div>`;
  const cpm = {}, cnt = {};
  for (const j of scoped()) for (const [d, v] of Object.entries(j.cp || {})) { cpm[d] = (cpm[d] || 0) + v; cnt[d] = (cnt[d] || 0) + 1; }
  const cp = Object.entries(cpm).filter(([, v]) => v >= 1000).sort(), cm = Math.max(1, ...cp.map(([, v]) => v));
  h += `<div class="card pdb-c"><div class="pdb-hd"><h2>Crew pay coming up</h2><span class="pdb-sub">from the app's pay schedules</span></div>
    ${cp.length ? `<div class="pdb-cols">${cp.map(([d, v]) => `<div class="col" data-tip="${esc(`Friday ${fd(d)}|${m$(v)} across ${cnt[d]} job${cnt[d] === 1 ? "" : "s"}`)}"><i style="height:${pct(v, cm)}%;background:var(--pdb-fin);width:60%;max-width:34px"></i></div>`).join("")}</div>
    <div class="pdb-xl">${cp.map(([d]) => `<span>${fd(d)}</span>`).join("")}</div>
    <p class="pdb-sub" style="margin:8px 0 0">Planned, not yet paid: ${m$(cp.reduce((s, [, v]) => s + v, 0))} over the next 10 weeks${st.pm !== "all" ? " for this filter" : ""}.</p>` : `<p class="pdb-sub">No crew pay planned for this filter.</p>`}</div>`;
  return h;
}

function flagBanner() {
  if (!FL.length) return "";
  const help = FL.filter((f) => f.kind === "help").length;
  return `<div class="pdb-flagban" role="alert"><div class="pdb-flaghd"><b>⚑ ${FL.length} open flag${FL.length === 1 ? "" : "s"}</b>
      <span>${help ? `${help} asking for help · ` : ""}open a job to see the note and resolve it</span></div>
    <div class="pdb-flaglist">${FL.map((f) => `<button type="button" class="pdb-flagit" data-j="${esc(f.entity_id)}">
      <span class="k ${f.kind}">${esc(f.kind_label)}</span><b>${esc(sn(f.job_name || f.entity_id))}</b><span class="r">${esc(f.reason)}</span>
      ${f.note ? `<span class="n">${esc(f.note.length > 90 ? f.note.slice(0, 90) + "…" : f.note)}</span>` : ""}
      <small>${esc((f.raised_by || "").split("@")[0])} · ${ago(f.raised_at)}</small></button>`).join("")}</div></div>`;
}

function refreshDash() {
  const set = (id, h) => { const e = document.getElementById(id); if (e) e.innerHTML = h; };
  set("pdbViews", viewTabs()); set("pdbPm", pmChips()); set("pdbFlags", flagBanner());
  if (st.v === "setup") { set("pdbBody", setupBody()); return; }
  if (st.v === "all") { const b = document.getElementById("pdbBody"); if (b) { b.innerHTML = allBody(st); wireAll(b, st, openAllJob); } return; }
  if (!document.getElementById("pdbKpis")) set("pdbBody", runBody());
  set("pdbKpis", kpis()); set("pdbTl", timeline()); set("pdbNod", undated());
  set("pdbAtt", attention()); set("pdbCharts", charts());
  const n = filtered().filter((j) => j.g !== "nodates").length, a = attItems().length;
  set("pdbTlSub", `${n} dated job${n === 1 ? "" : "s"}, 3 weeks back to 4 months ahead. The white line in a bar is how much is billed. 3/8 beside a job: its PM's start-up steps done (red = one is late).`);
  set("pdbAttSub", a ? `${a} item${a === 1 ? "" : "s"}, worst first` : "");
}

// ── new & in setup ──────────────────────────────────────────────────────────
const SHORT = { po: "Purchase order", qbo_project: "QuickBooks project", qbo_estimate: "Project estimate", first_invoice: "First invoice",
  dates: "Dates", details: "Job details", pm: "PM", crew: "Crew company", invoice_schedule: "Invoice schedule",
  crew_schedule: "Crew pay schedule", expense_schedule: "Expense schedule" };
const STAGEC = { QuickBooks: "var(--pdb-soon)", Assignment: "var(--pdb-later)", Schedules: "var(--pdb-fin)" };
const STATE = { done: ["Done", "#0d9488"], not_needed: ["Not needed", "#99d5cd"], todo: ["To do", "#e2e8f0"], waiting: ["Waiting on someone", "#fbbf24"], review: ["Back for re-review", "#fb7185"] };
const OPEN = ["todo", "waiting", "review"];
const AGE = [["a1", "0–7 days", 0, 7, "#fde68a"], ["a2", "8–14", 8, 14, "#fcd34d"], ["a3", "15–30", 15, 30, "#f59e0b"], ["a4", "31–60", 31, 60, "#d97706"], ["a5", "61+ days", 61, 1e9, "#b45309"]];
const sAge = (j) => (j.won ? days(pd(j.won), pd(SD.today)) : null);
const sTo = (j) => (j.s ? days(pd(SD.today), pd(j.s)) : null);
const notReady = (j) => j.done < j.total;
const STILE = {
  new: (j) => j.kind === "new",
  won30: (j) => j.kind === "new" && sAge(j) != null && sAge(j) <= 30,
  soon: (j) => j.kind === "new" && sTo(j) != null && sTo(j) <= 14 && notReady(j),
  old: (j) => j.kind === "new" && !j.s && sAge(j) != null && sAge(j) > 30,
  review: (j) => j.kind === "review",
};
const sScoped = () => SD.jobs.filter((j) => inPm(j, st.pm) && (!st.q || `${j.name} ${j.cust}`.toLowerCase().includes(st.q.toLowerCase())));
const sBase = () => sScoped().filter(STILE[st.sf.t] || STILE.new);
const sList = () => sBase().filter((j) => (!st.sf.s || j.steps.some((x) => x.k === st.sf.s && OPEN.includes(x.st)))
  && (!st.sf.a || ((b) => { const a = sAge(j); return a != null && a >= b[2] && a <= b[3]; })(AGE.find((b) => b[0] === st.sf.a))));
const sOpen = (j) => (SD.can_setup ? `#/setup?job=${encodeURIComponent(j.key)}` : j.pid ? `#/pm/project/${encodeURIComponent(j.pid)}` : null);

function setupBody() {
  if (!SD) return `<div class="card pdb-c"><p class="pdb-sub">Loading the jobs being set up…</p></div>`;
  return `<div class="pdb-kpis" id="pdbSKpis">${sKpis()}</div>
    <div class="pdb-r3 pdb-s2">${sCharts()}</div>
    <div class="card pdb-c" id="pdbSList">${sListHtml()}</div>`;
}

function sKpis() {
  const J = sScoped(), sum = (a) => a.reduce((s, j) => s + (j.val || 0), 0), n = (a) => `${a.length} job${a.length === 1 ? "" : "s"}`;
  const nw = J.filter(STILE.new), w30 = J.filter(STILE.won30), so = J.filter(STILE.soon), old = J.filter(STILE.old), rv = J.filter(STILE.review);
  const started = so.filter((j) => sTo(j) < 0).length;
  const steps = nw.reduce((s, j) => s + j.done, 0), tot = nw.reduce((s, j) => s + j.total, 0);
  const T = [
    ["new", "In setup", n(nw), `${m$(sum(nw))}<span class="pdb-mb"><i style="width:${pct(steps, tot)}%"></i></span>${steps} of ${tot} setup steps done`, "var(--pdb-brand)"],
    ["won30", "Won in the last 30 days", n(w30), `${m$(sum(w30))} of new work`, "var(--pdb-on)"],
    ["soon", "Starting within 2 weeks, not ready", n(so), so.length ? `${m$(sum(so))}${started ? ` · ${started} already started` : ""}: finish setup first` : "every job starting soon is set up", "#e11d48"],
    ["old", "Won 30+ days ago, no dates", n(old), old.length ? `${m$(sum(old))} waiting on a start date` : "every older win has dates", "var(--pdb-fin)"],
    ["review", "Running jobs to re-check", n(rv), "a change order, a date or crew pay that differs: back in Project Setup", "var(--pdb-later)"],
  ];
  return T.map(([k, l, v, c, h]) => `<button type="button" class="card pdb-kpi" data-sk="${k}" style="--hue:${h}" aria-pressed="${st.sf.t === k}">
    <span class="k">${l}</span><span class="v${(k === "soon" && so.length) ? " bad" : ""}">${v}</span><span class="c">${c}</span></button>`).join("");
}

function sCharts() {
  const B = sBase(), steps = SD.steps.map((x) => ({ ...x, n: B.filter((j) => j.steps.some((y) => y.k === x.k && OPEN.includes(y.st))).length }));
  const mx = Math.max(1, ...steps.map((x) => x.n));
  let h = `<div class="card pdb-c"><div class="pdb-hd"><h2>Where setup is held up</h2><span class="pdb-sub">jobs with each step still open; click to list them</span></div>
    <div class="pdb-hb pdb-hbw">${steps.map((x) => `<button type="button" data-ss="${x.k}" class="${st.sf.s === x.k ? "sel" : ""}"><span class="nm">${esc(SHORT[x.k] || x.label)}</span><span class="tk" style="width:${Math.max(x.n ? 4 : 0, pct(x.n, mx))}%" data-tip="${esc(`${x.label}|${x.n} of ${B.length} job${B.length === 1 ? "" : "s"} still open`)}"><i style="width:100%;background:${STAGEC[x.stage]}"></i></span><span class="vv">${x.n || "–"}</span></button>`).join("")}</div>
    <div class="pdb-leg" style="margin-top:8px">${Object.entries(STAGEC).map(([k, c]) => `<span><i style="background:${c}"></i>${k}</span>`).join("")}</div></div>`;
  const ag = AGE.map((b) => { const J = B.filter((j) => { const a = sAge(j); return a != null && a >= b[2] && a <= b[3]; }); return { b, n: J.length, v: J.reduce((s, j) => s + j.val, 0) }; });
  const am = Math.max(1, ...ag.map((x) => x.n));
  h += `<div class="card pdb-c"><div class="pdb-hd"><h2>Days since won</h2><span class="pdb-sub">how long these jobs have waited; click a column to list them</span></div>
    <div class="pdb-cols pdb-age">${ag.map((x) => `<button type="button" class="col${st.sf.a === x.b[0] ? " sel" : ""}" data-sa="${x.b[0]}" data-tip="${esc(`${x.b[1]} since won|${x.n} job${x.n === 1 ? "" : "s"} · ${m$(x.v)}`)}"><em>${x.n || ""}</em><i style="height:${pct(x.n, am)}%;background:${x.b[4]}"></i></button>`).join("")}</div>
    <div class="pdb-xl">${AGE.map((b) => `<span>${b[1]}</span>`).join("")}</div></div>`;
  return h;
}

function sListHtml() {
  const L = sList().sort((a, b) => (a.s || "9999").localeCompare(b.s || "9999") || (a.won || "").localeCompare(b.won || ""));
  const labels = Object.fromEntries(SD.steps.map((x) => [x.k, x.label]));
  const T = { new: "Jobs in setup", won30: "Won in the last 30 days", soon: "Starting within 2 weeks, not ready", old: "Won 30+ days ago, no dates", review: "Running jobs to re-check" }[st.sf.t];
  const fl = [st.sf.s ? `<button type="button" class="pdb-fx" data-sx="s">Step open: ${esc(SHORT[st.sf.s])} ×</button>` : "",
    st.sf.a ? `<button type="button" class="pdb-fx" data-sx="a">Won ${esc(AGE.find((b) => b[0] === st.sf.a)[1])} ago ×</button>` : ""].join("");
  const startChip = (j) => {
    const t = sTo(j);
    if (t == null) return chip("No dates", "q");
    if (t < 0) return chip(`Started ${fd(j.s)}`, notReady(j) ? "warn" : "good");
    return chip(`Starts ${fd(j.s)}`, t <= 14 && notReady(j) ? "bad" : "info");
  };
  const rows = L.map((j) => {
    const href = sOpen(j), tag = href ? "a" : "div", pm = j.pms[0], a = sAge(j);
    const f = j.flags.find((x) => x.tone === "bad") || j.flags.find((x) => x.tone === "warn");
    return `<${tag} class="pdb-sr"${href ? ` href="${href}"` : ""}>
      <span class="nm"><b title="${esc(j.name)}">${esc(j.name)}</b><small>${esc(j.cust || "")}${j.crews.length ? " · " + esc(j.crews.join(", ")) : ""}</small></span>
      <span class="pm">${pm ? `<span class="pdb-ini" style="--pmc:${pmColor(pm)}" title="${esc(j.pms.join(", "))}">${esc(ini(pm))}</span>` : `<span class="pdb-ini" style="--pmc:#94a3b8" title="No PM yet">?</span>`}</span>
      <span class="vl">${m$(j.val)}</span>
      <span class="ag" title="Won ${esc(fd(j.won))}">${a == null ? "—" : `${a} d`}</span>
      <span class="sd">${startChip(j)}</span>
      <span class="sg">${j.steps.map((x) => `<i style="background:${STATE[x.st]?.[1] || "#e2e8f0"}" data-tip="${esc(`${labels[x.k] || x.k}|${STATE[x.st]?.[0] || x.st}`)}"></i>`).join("")}<small>${j.done}/${j.total}</small></span>
      <span class="nx">${j.next ? esc(SHORT[j.next.k] || j.next.label) + (j.next.st === "waiting" ? " (waiting)" : j.next.st === "review" ? " (re-review)" : "") : "Ready"}${f ? `<small class="pdb-${f.tone === "bad" ? "bad" : "warn"}">${esc(f.text)}</small>` : ""}</span>
    </${tag}>`;
  }).join("");
  return `<div class="pdb-hd"><h2>${T}</h2><span class="pdb-sub">${L.length} job${L.length === 1 ? "" : "s"} · ${m$(L.reduce((s, j) => s + j.val, 0))}, soonest start first${SD.can_setup ? "; click one to work on it in Project Setup" : ""}</span>${fl}
      <span class="pdb-r pdb-leg">${Object.values(STATE).map(([l, c]) => `<span><i style="background:${c}"></i>${l}</span>`).join("")}</span></div>
    <div class="pdb-sl"><div class="pdb-sr hd"><span>Job</span><span>PM</span><span class="vl">Value</span><span class="ag">Won</span><span>Start</span><span class="sg">Setup steps</span><span class="nx">Next step</span></div>
    ${rows || `<div class="pdb-empty">No jobs for this filter.</div>`}</div>`;
}

// ── working mode ────────────────────────────────────────────────────────────
const railJobs = () => filtered().slice().sort((a, b) => ORDER.indexOf(a.g) - ORDER.indexOf(b.g) || ((b.alerts.length + b.od > 0) - (a.alerts.length + a.od > 0)) || (a.s || "9").localeCompare(b.s || "9"));

function railHtml(id) {
  let h = `<a class="pdb-back" href="#/pm">← Dashboard</a>`, lg = "";
  const R = railJobs();
  for (const j of R) {
    if (j.g !== lg) { h += `<div class="pdb-rg">${G[j.g][0]}</div>`; lg = j.g; }
    const n = j.alerts.length + (j.next && j.next.state === "overdue" && j.next.who !== "office" ? 1 : 0);
    h += `<a class="pdb-ri" href="#/pm/project/${encodeURIComponent(j.id)}" aria-current="${j.id === id}" style="--hue:${hue(j)[0]}"><i class="sw"></i><b>${flagsOf(j.id).length ? '<span class="pdb-fl">⚑</span> ' : ""}${esc(sn(j.name))}${flagsOf(j.id).length ? "" : pastMark(j.id)}</b>${n ? `<span class="bd">${n}</span>` : "<span></span>"}<small>${j.su && !j.su.running ? `${j.su.late ? "⚠ " : ""}Start-up ${j.su.n}/${j.su.of}${j.su.next ? ": " + esc(j.su.next) : ""}` : j.next ? esc(j.next.label) : "No open steps"}</small></a>`;
  }
  if (!R.length) h += `<div class="pdb-rg">No jobs in this filter</div>`;
  return h;
}

function meter(k, v, sm, p, col, c) {
  return `<div class="card pdb-c pdb-mt"><div class="k">${k}</div><div class="v">${v} <small>${sm}</small></div><div class="pdb-pb"><i style="width:${p}%;background:${col}"></i></div><div class="c">${c}</div></div>`;
}

// 12/6: Project Setup's real steps (the "New & in setup" data) when loaded; the
// board's quicker status rule until then.
function setupChip(j) {
  const su = SD && SD.jobs.find((x) => x.pid === j.id);
  if (SD) return su && su.done < su.total ? chip(`Project Setup ${su.done} of ${su.total} done`, "warn") : "";
  return j.setup ? chip(`Setup not finished: ${j.setup}`, "warn") : "";
}

function headHtml(j, id) {
  if (!j) {
    return `<div class="card pdb-c pdb-jh" style="--hue:var(--pdb-nod)"><div><h2 id="pdbJobName">Project ${esc(id)}</h2>
      <div class="meta">Not one of the open jobs on the dashboard (finished, or not started in the app yet). Its tabs still work below.</div>${briefSlot(id)}</div>
      <div class="pdb-nav">${fullBtn()}${layoutBtn()}<button type="button" class="pd-btn pdb-flagbtn" data-flagnew>⚑ Flag / Ask for help</button></div></div>`;
  }
  const R = railJobs(), ix = R.findIndex((x) => x.id === id), pv = R[ix - 1], nx = ix >= 0 ? R[ix + 1] : null;
  const [c1, c2] = hue(j), s0 = pd(j.s), e0 = pd(j.fin || j.e), today = pd(D.today);
  const cd = j.cd || {}, pl = cd.pl || j.wd || 0;
  const dcol = cd.q && cd.u > cd.q ? "var(--pdb-badc)" : cd.q && cd.u >= 0.9 * cd.q ? "var(--pdb-warnc)" : "var(--pdb-on)";
  const spr = j.sp.b ? j.sp.k / j.sp.b : 0, spc = spr > 1 ? "var(--pdb-badc)" : spr > 0.8 ? "var(--pdb-warnc)" : "var(--pdb-brand)";
  let jt = "";
  if (j.ranges.length) {
    const a = pd(j.ranges[0].s), b = new Date(Math.max(...j.ranges.map((r) => +pd(r.e) + DAY * (1 + (r.ov || 0)))));
    const lo = new Date(Math.min(+a, +today) - 3 * DAY), hi = new Date(Math.max(+b, +today) + 3 * DAY), sp = days(lo, hi), X = (d) => pct(days(lo, d), sp);
    jt = `<div class="pdb-jt" style="height:${16 + j.ranges.length * 28}px">${j.ranges.map((r, i) => { const x = pd(r.s), y = new Date(+pd(r.e) + DAY * (1 + (r.ov || 0))); const l = X(x), w = Math.max(1, X(y) - X(x)), txt = esc(`${r.pk || ""} ${fd(r.s)} – ${fd(r.e)}${r.ov ? ` +${r.ov} overage` : ""}`);
      const lab = w > 22 ? "" : l + w / 2 > 55 ? `<span class="pdb-jl" style="top:${16 + i * 28}px;right:calc(${100 - l}% + 6px)">${txt}</span>` : `<span class="pdb-jl" style="top:${16 + i * 28}px;left:calc(${l + w}% + 6px)">${txt}</span>`;
      return `<span class="bar" style="top:${16 + i * 28}px;left:${l}%;width:${w}%;--hue:${c1};--hue2:${c2}" data-tip="${esc(`${r.pk || "Dates"}|${fd(r.s)} – ${fd(r.e)}${r.ov ? ` + ${r.ov} overage days` : ""}`)}">${w > 22 ? txt : ""}</span>${lab}`; }).join("")}<i class="pdb-today" style="left:${X(today)}%"><span>Today</span></i></div>`;
  }
  const stageChip = j.stage === "finishing" ? chip("Finishing", "warn") : chip(G[j.g][0], j.g === "onsite" ? "good" : j.g === "soon" ? "info" : "q");
  return `<div class="card pdb-c pdb-jh" style="--hue:${c1}">
      <div class="min-w-0"><h2 id="pdbJobName">${esc(j.name)}</h2>
        <div class="meta">${esc(j.cust)} · PM ${esc(j.pms.join(", ") || "not set")} · ${s0 ? `${fd(s0)} – ${fd(e0)}${j.wd ? ` (${j.wd} work days)` : ""}` : "no dates yet"} · ${j.crews.length ? esc(j.crews.join(", ")) : "no crew yet"}</div>
        ${briefSlot(id)}
        <div class="pdb-chiprow">${stageChip}${suChip(j, true)}${setupChip(j)}${j.alerts.map((a) => chip(a.text, a.sev === "bad" ? "bad" : "warn")).join("")}</div></div>
      <div class="pdb-nav">
        ${fullBtn()}${layoutBtn()}
        <button type="button" class="pd-btn pdb-flagbtn" data-flagnew>⚑ Flag / Ask for help</button>
        <a class="pd-btn${pv ? "" : " off"}" ${pv ? `href="#/pm/project/${encodeURIComponent(pv.id)}"` : 'aria-disabled="true"'} title="Previous job (Alt+↑)">‹ Prev</a>
        <a class="pd-btn${nx ? "" : " off"}" ${nx ? `href="#/pm/project/${encodeURIComponent(nx.id)}"` : 'aria-disabled="true"'} title="Next job (Alt+↓)">Next ›</a></div>
    </div>
    <div class="pdb-meters">
      ${meter("Crew-days", cd.u || 0, `of ${pl || "?"} planned${cd.q ? ` · ${cd.q} quoted` : ""}`, pct(cd.u, cd.q || pl), dcol, esc(cd.src || ""))}
      ${meter("Billed", m$(j.billed), `of ${m$(j.val)}`, pct(j.billed, j.val), "var(--pdb-brand)", `${m$(j.ar)} open with the customer`)}
      ${meter("Spend vs budget", m$(j.sp.k), `of ${m$(j.sp.b)}`, pct(j.sp.k, j.sp.b), spc, "QuickBooks costs on this job vs the estimate's budget")}
      ${meter("Job steps", j.done, `of ${j.total} done`, pct(j.done, j.total), "var(--pdb-soon)", `${j.od} overdue${j.dt ? ` · ${j.dt} due today` : ""}`)}
    </div>
    ${jt ? `<div class="card pdb-c"><div class="pdb-hd" style="margin-bottom:0"><h2>Dates</h2><span class="pdb-sub">${j.ranges.length} range${j.ranges.length > 1 ? "s" : ""}; date changes go to the office for review</span></div>${jt}</div>` : ""}`;
}

function sideHtml(j) {
  if (!j) return "";
  const lines = j.sp.lines.length ? j.sp.lines.map((b) => {
    const p = b.bud ? b.sp / b.bud : 0, c = p > 1 ? "var(--pdb-badc)" : p > 0.8 ? "var(--pdb-warnc)" : "var(--pdb-brand)";
    return `<div class="pdb-bl"><span>${esc(b.b)}</span><span class="tabular-nums">${m$(b.sp)} / ${m$(b.bud)}</span><div class="pdb-pb"><i style="width:${pct(b.sp, b.bud)}%;background:${c}"></i></div></div>`;
  }).join("") : `<p class="pdb-sub">No budget lines yet.</p>`;
  const td = j.today || {};
  const today = j.g === "onsite" ? `<div class="card pdb-c"><div class="pdb-hd"><h2>Today</h2></div><div class="pdb-chiprow">
      ${td.work_day ? (td.daily === "in" ? chip("Daily Update in", "good") : td.daily === "missing" ? chip("No Daily Update yet", "bad") : chip("Daily Update due", "q")) : chip("Not a work day", "q")}
      ${td.to_confirm ? chip(`${td.to_confirm} crew-days to confirm`, "warn") : ""}${td.to_review ? chip(`${td.to_review} crew forms to review`, "warn") : ""}
      ${td.receipts ? chip(`${td.receipts} receipts since yesterday`, "info") : ""}</div></div>` : "";
  const su = SD && SD.jobs.find((x) => x.pid === j.id);
  const fl = su ? su.flags.filter((f) => f.tone !== "info" && !/^Dates set/.test(f.text)) : [];
  const setup = su && (su.done < su.total || fl.length) ? `<div class="card pdb-c"><div class="pdb-hd"><h2>Project Setup</h2><span class="pdb-sub">the office's steps</span></div>
      <div class="pdb-sub" style="color:#111827"><b>${su.done} of ${su.total} done</b>${su.next ? ` · next: ${esc(SHORT[su.next.k] || su.next.label)}` : ""}</div>
      <div class="pdb-mb"><i style="width:${pct(su.done, su.total)}%"></i></div>
      ${fl.map((f) => `<div class="pdb-sub" style="color:${f.tone === "bad" ? "#be123c" : "#92400e"};margin-top:4px">⚑ ${esc(f.text)}</div>`).join("")}</div>` : "";
  loadJobCost(j.id);
  return `${today}${setup}
    <div class="card pdb-c" id="pdbJobCost" data-id="${esc(j.id)}">${JT[j.id] ? costCardHtml(JT[j.id]) : `<div class="pdb-hd"><h2>Budget by line</h2><span class="pdb-sub">estimate vs QuickBooks</span></div>${lines}`}</div>
    <div class="card pdb-c"><div class="pdb-hd"><h2>Elsewhere in the app</h2></div><div class="pdb-links">
      <a class="pd-btn" href="#/setup?job=${encodeURIComponent(j.id)}">Project Setup</a>
      <a class="pd-btn" href="#/crew-payments?job=${encodeURIComponent(j.id)}">Crew pay</a>
      <a class="pd-btn" href="#/schedule2">Schedule2</a>
      <a class="pd-btn" href="#/entity/project/${encodeURIComponent(j.id)}">Project record</a></div></div>`;
}

const when = (s) => s ? new Date(String(s).replace(" ", "T")).toLocaleString([], { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "";
// mode (12/16, new layout): "alert" = one line per open flag above the job (they're
// managed on the Issues tab); "tab" = open + history inside the Issues tab (no card)
function flagBoxHtml(id, mode = "") {
  const F = flagsOf(id), H = HIST[id] || [];
  if (mode === "alert") {
    return F.length ? `<div class="pdb-flagbox pw-flagalert">${F.map((f) => `<div class="pdb-flagrow"><div class="min-w-0"><span class="k ${f.kind}">${esc(f.kind_label)}</span> <b>${esc(f.reason)}</b> <small>· ${esc(f.raised_by || "someone")} · ${ago(f.raised_at)}</small></div></div>`).join("")}
      <button type="button" class="pd-btn" data-pw-go="issues">Open on the Issues tab</button></div>` : "";
  }
  const open = F.length ? `<div class="pdb-flagbox">${F.map((f) => `<div class="pdb-flagrow" data-fid="${f.id}">
      <div class="min-w-0"><div><span class="k ${f.kind}">${esc(f.kind_label)}</span> <b>${esc(f.reason)}</b></div>
        ${f.note ? `<div class="n">${esc(f.note)}</div>` : ""}
        <small>Raised by ${esc(f.raised_by || "someone")} · ${ago(f.raised_at)}</small></div>
      <div class="pdb-flagres"><input class="input text-sm" data-resnote="${f.id}" placeholder="What was done (optional)">
        <button type="button" class="pd-btn" data-resolve="${f.id}">Resolve</button></div></div>`).join("")}</div>` : "";
  // 12/7 (owner): the resolved ones stay on the job as its issue history
  const hist = H.length ? `<details class="${mode === "tab" ? "pw-hist " : "card "}pdb-c pdb-hist"${H.length <= 3 ? " open" : ""}>
      <summary><h2>Issues on this job</h2><span class="pdb-sub">${H.length} resolved${F.length ? `, ${F.length} open above` : ""}</span></summary>
      <ol class="pdb-histl">${H.map((f) => `<li>
        <div class="hd"><span class="k ${f.kind}">${esc(f.kind_label)}</span> <b>${esc(f.reason)}</b></div>
        ${f.note ? `<div class="n">${esc(f.note)}</div>` : ""}
        <div class="m">Raised ${esc(when(f.raised_at))} by ${esc(f.raised_by || "someone")}</div>
        <div class="r"><b>Resolved</b> ${esc(when(f.resolved_at))} by ${esc(f.resolved_by || "someone")}${f.resolve_note ? `: ${esc(f.resolve_note)}` : " (no note)"}</div></li>`).join("")}</ol></details>` : "";
  return open + hist;
}

function openFlagModal(id, onSaved) {
  const ov = document.createElement("div");
  ov.className = "fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3";
  ov.setAttribute("aria-modal", "true");
  const reasons = FR.length ? FR : ["Other"];
  ov.innerHTML = `<div class="pm-modal-card" style="max-width:520px"><div class="pm-modal-body">
    <div class="text-base font-extrabold text-ink-900 mb-1">Flag this job</div>
    <div class="text-xs text-black/55 mb-3">The office and the job's PM get a bell alert, and the job shows a red banner on the Projects dashboard until someone resolves it. It doesn't change any dates or money.</div>
    <div class="pdb-fks mb-3"><button type="button" class="pd-btn" aria-pressed="true" data-fk="flag">⚑ Flag a problem</button><button type="button" class="pd-btn" aria-pressed="false" data-fk="help">Ask for help</button></div>
    <label class="pmc-f"><span>Reason</span><select class="input text-sm" data-fr>${reasons.map((r) => `<option>${esc(r)}</option>`).join("")}</select></label>
    <textarea class="input text-sm mt-2 w-full" rows="4" data-fn placeholder="What's going on, and what do you need?"></textarea>
    <div class="flex items-center gap-2 mt-3"><span class="text-xs flex-1" data-fm></span>
      <button type="button" class="pd-btn" data-fx>Cancel</button>
      <button type="button" class="btn-primary text-sm px-4 py-2 rounded-lg" data-fs>Raise flag</button></div></div></div>`;
  document.body.appendChild(ov);
  let kind = "flag";
  const close = () => { ov.remove(); document.removeEventListener("keydown", esc_); };
  const esc_ = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
  document.addEventListener("keydown", esc_);
  ov.querySelector("[data-fn]").focus();
  ov.addEventListener("click", async (e) => {
    if (e.target === ov || e.target.closest("[data-fx]")) { close(); return; }
    const k = e.target.closest("[data-fk]");
    if (k) { kind = k.dataset.fk; ov.querySelectorAll("[data-fk]").forEach((b) => b.setAttribute("aria-pressed", String(b === k))); ov.querySelector("[data-fs]").textContent = kind === "help" ? "Ask for help" : "Raise flag"; return; }
    const sv = e.target.closest("[data-fs]");
    if (!sv) return;
    const reason = ov.querySelector("[data-fr]").value, note = ov.querySelector("[data-fn]").value.trim(), m = ov.querySelector("[data-fm]");
    if (reason === "Other" && !note) { m.className = "text-xs flex-1 text-red-700"; m.textContent = "Add a note saying what's wrong."; return; }
    sv.disabled = true;
    try {
      await api(`/pm/project/${encodeURIComponent(id)}/flags`, { method: "POST", body: JSON.stringify({ kind, reason, note }) });
      close(); onSaved && onSaved();
    } catch (err) { sv.disabled = false; m.className = "text-xs flex-1 text-red-700"; m.textContent = `Couldn't save: ${err?.message || err}`; }
  });
}

function workHtml(id) {
  const j = D.jobs.find((x) => x.id === id);
  if (!oldLayout()) {
    return `<div class="pdb-work">
    <nav class="pdb-rail" id="pdbRail" aria-label="Jobs">${railHtml(id)}</nav>
    <div class="pdb-ws">
      <div id="pdbHead" class="pdb-ws">${headHtml(j, id)}</div>
      <div id="pdbFlagBox">${flagBoxHtml(id, "alert")}</div>
      <div id="pdbWs"></div>
    </div></div>`;
  }
  return `<div class="pdb-work">
    <nav class="pdb-rail" id="pdbRail" aria-label="Jobs">${railHtml(id)}</nav>
    <div class="pdb-ws">
      <div id="pdbHead" class="pdb-ws">${headHtml(j, id)}</div>
      <div id="pdbFlagBox">${flagBoxHtml(id)}</div>
      <div id="pdbStartup" class="pdb-ws"></div>
      <div id="pdbReady"></div>
      <div class="pdb-wcols${j ? "" : " one"}"><div id="pdbTabs"></div><div class="pdb-side" id="pdbSide">${sideHtml(j)}</div></div>
    </div></div>`;
}

// ── events ──────────────────────────────────────────────────────────────────
// All projects view: open jobs go to working mode; others to the page where their work is.
function openAllJob(id, j) {
  const e = encodeURIComponent(id);
  if (D.jobs.some((x) => x.id === String(id))) { location.hash = `#/pm/project/${e}`; return; }
  const s = j && j.status;
  location.hash = s === "setup" ? `#/setup?job=${e}` : s === "closing" || s === "ready_closeout" ? `#/closeout?job=${e}` : `#/entity/project/${e}`;
}
let pageAc = null;
let openTab = null;   // a tab to open in working mode (a "forms to review" item opens Forms)
function wire(routeFn, mode, id) {
  pageAc?.abort();
  pageAc = new AbortController();
  const sig = { signal: pageAc.signal };
  const root = document.getElementById("pdb");
  if (!root) return;
  window.addEventListener("hashchange", () => { if (!location.hash.startsWith("#/pm")) pageAc?.abort(); }, sig);

  let tip = document.getElementById("pdbTip");
  if (!tip) { tip = document.createElement("div"); tip.id = "pdbTip"; tip.className = "pdb-tip"; document.body.appendChild(tip); }
  tip.style.display = "none";
  pageAc.signal.addEventListener("abort", () => tip.remove());
  root.addEventListener("mousemove", (e) => {
    const t = e.target.closest("[data-tip]");
    if (!t) { tip.style.display = "none"; return; }
    const p = t.dataset.tip.split("|");
    tip.innerHTML = `<b>${esc(p[0])}</b>` + p.slice(1).map((x) => "<br>" + esc(x)).join("");
    tip.style.display = "block";
    const w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = Math.min(innerWidth - w - 8, e.clientX + 14) + "px";
    tip.style.top = (e.clientY + h + 20 > innerHeight ? e.clientY - h - 10 : e.clientY + 14) + "px";
  }, sig);
  root.addEventListener("mouseleave", () => { tip.style.display = "none"; }, sig);

  if (mode === "dash") {
    refreshDash();
    loadFlags().then(() => { const b = document.getElementById("pdbFlags"); if (b) { b.innerHTML = flagBanner(); const t = document.getElementById("pdbTl"); if (t) t.innerHTML = timeline(); } });
    root.addEventListener("click", (e) => {
      const t = e.target.closest("[data-j],[data-pm],[data-k],[data-v],[data-sk],[data-ss],[data-sa],[data-sx]");
      if (!t || !root.contains(t)) return;
      if (t.dataset.v) { if (t.dataset.v !== st.v) showView(t.dataset.v); return; }
      if (t.dataset.sk) { st.sf = { t: t.dataset.sk, s: null, a: null }; refreshDash(); return; }
      if (t.dataset.ss) { st.sf.s = st.sf.s === t.dataset.ss ? null : t.dataset.ss; refreshDash(); return; }
      if (t.dataset.sa) { st.sf.a = st.sf.a === t.dataset.sa ? null : t.dataset.sa; refreshDash(); return; }
      if (t.dataset.sx) { st.sf[t.dataset.sx] = null; refreshDash(); return; }
      if (t.dataset.j) { openTab = t.dataset.tab || null; location.hash = `#/pm/project/${encodeURIComponent(t.dataset.j)}`; return; }
      if (t.dataset.pm != null) { st.pm = st.pm === t.dataset.pm && t.closest(".pdb-hb") ? "all" : t.dataset.pm; save(); refreshDash(); mountQueues(); return; }
      if (t.dataset.k) { st.kf = st.kf === t.dataset.k ? null : t.dataset.k; refreshDash(); }
    }, sig);
    root.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.classList.contains("pdb-tr")) location.hash = `#/pm/project/${encodeURIComponent(e.target.dataset.j)}`; }, sig);
    let qt;
    document.getElementById("pdbQ")?.addEventListener("input", (e) => { clearTimeout(qt); qt = setTimeout(() => { st.q = e.target.value.trim(); save(); refreshDash(); }, 200); }, sig);
    document.getElementById("pdbRefresh")?.addEventListener("click", async (e) => {
      e.target.disabled = true;
      try { await Promise.all([load(true), st.v === "setup" || SD ? loadSetup(true) : null, st.v === "all" || allData() ? loadAll(true) : null]); refreshDash(); } finally { e.target.disabled = false; }
    }, sig);
    const showView = (v) => {
      st.v = v; save();
      const go = () => {
        refreshDash();
        if (v === "all" && !allData()) loadAll().then(() => { if (st.v === "all" && document.getElementById("pdb")) refreshDash(); })
          .catch((err) => { const b = document.getElementById("pdbBody"); if (b) b.innerHTML = `<div class="card pdb-c text-sm text-red-700">Couldn't load all projects: ${esc(err?.message || String(err))}</div>`; });
        if (v === "setup" && !SD) loadSetup().then(() => { if (st.v === "setup" && document.getElementById("pdb")) refreshDash(); })
          .catch((err) => { const b = document.getElementById("pdbBody"); if (b) b.innerHTML = `<div class="card pdb-c text-sm text-red-700">Couldn't load the jobs in setup: ${esc(err?.message || String(err))}</div>`; });
      };
      if (document.startViewTransition && !matchMedia("(prefers-reduced-motion: reduce)").matches) document.startViewTransition(go); else go();
    };
    // the setup view's count shows on its tab; fetch it in the background
    if (st.v === "setup" || (st.v === "all" && !allData())) showView(st.v);
    if (st.v !== "all") loadAll().then(() => { const e = document.getElementById("pdbViews"); if (e && document.getElementById("pdb")) e.innerHTML = viewTabs(); }).catch(() => {});
    else loadSetup().then(() => { const e = document.getElementById("pdbViews"); if (e && document.getElementById("pdb")) e.innerHTML = viewTabs(); }).catch(() => {});
    const mountQueues = () => {
      mountMyWork(document.getElementById("pdbMyWork"), D.me && st.pm === D.me ? D.me : null);
    };
    mountQueues();
    return;
  }

  // working mode
  const host = document.getElementById("pdbTabs");
  const changed = async () => {
    try {
      delete JT[id];
      await load(true);
      const j = D.jobs.find((x) => x.id === id);
      const rail = document.getElementById("pdbRail"), head = document.getElementById("pdbHead"), side = document.getElementById("pdbSide");
      if (rail) rail.innerHTML = railHtml(id);
      if (head) head.innerHTML = headHtml(j, id);
      if (side) side.innerHTML = sideHtml(j);
    } catch (_) { /* the tabs already show the change */ }
  };
  if (!SD) loadSetup().then(() => {
    if (location.hash !== `#/pm/project/${encodeURIComponent(id)}`) return;
    const j = D.jobs.find((x) => x.id === id), sd = document.getElementById("pdbSide"), hd = document.getElementById("pdbHead");
    if (sd) sd.innerHTML = sideHtml(j);
    if (hd) hd.innerHTML = headHtml(j, id);
  }).catch(() => {});
  const newLay = !oldLayout();
  let su = null, ws = null;
  const tabsApi = host && !newLay ? mountPmJobTabs(host, id, { onChange: () => { changed(); su?.reload(); }, ...(openTab ? { tab: openTab } : {}) }) : null;
  const drawFlags = () => {
    const b = document.getElementById("pdbFlagBox"); if (b) b.innerHTML = flagBoxHtml(id, newLay ? "alert" : "");
    const r = document.getElementById("pdbRail"); if (r) r.innerHTML = railHtml(id);
    ws?.refreshFlags();
  };
  const reFlags = () => Promise.all([loadFlags(), loadHist(id)]).then(drawFlags);
  reFlags();
  // 12/14: the start-up steps (pages/pm-startup.js); their buttons open this job's tabs
  // a tick shows on the header and the rail at once (the dashboard reload follows)
  const suChanged = (sum) => {
    const j = D.jobs.find((x) => x.id === id);
    if (j && sum) {
      j.su = { ...(j.su || {}), ...sum };
      const head = document.getElementById("pdbHead"), rail = document.getElementById("pdbRail");
      if (head) head.innerHTML = headHtml(j, id);
      if (rail) rail.innerHTML = railHtml(id);
    }
    changed();
  };
  if (newLay) {
    // 12/16: the new layout: timeline + tabs (pages/pm-workspace.js); su = its reload
    ws = mountPmWorkspace(document.getElementById("pdbWs"), id, {
      onChange: changed, onStartupChange: suChanged, tab: openTab,
      onFlag: () => openFlagModal(id, () => { reFlags(); ws?.reload(); }),
      flagsHtml: () => flagBoxHtml(id, "tab"),
    });
    su = ws;
  } else su = mountPmStartup(document.getElementById("pdbStartup"), id, {
    switchTab: tabsApi?.switchTab, onChange: suChanged, onFlag: () => openFlagModal(id, () => { reFlags(); su?.reload(); }),
  });
  // 12/14: full screen (remembered across jobs and visits; left when the page goes)
  applyFull(fullOn());
  pageAc.signal.addEventListener("abort", () => { if (!location.hash.startsWith("#/pm/project/")) applyFull(false); });
  if (!newLay) mountReadyBox(document.getElementById("pdbReady"), id);   // 12/14: Ready for closeout (utils/closeout-ready.js); the new layout has it in Completion
  root.addEventListener("click", async (e) => {
    if (e.target.closest("#pdbFull")) { setFull(!fullOn()); return; }
    const lb = e.target.closest("[data-pdb-layout]");
    if (lb) { setLayout(lb.dataset.pdbLayout === "old"); projectsDashboardPage(routeFn, { projectId: id }); return; }
    // the flag alert's "Open on the Issues tab" (outside the workspace's own handler)
    const fg = e.target.closest("#pdbFlagBox [data-pw-go]");
    if (fg) { ws?.switchTab(fg.dataset.pwGo); return; }
    if (e.target.closest("[data-scope-pane]")) { openScopePane(id, D.jobs.find((x) => x.id === id)?.name || ""); return; }
    if (e.target.closest("[data-flagnew]")) { openFlagModal(id, () => { reFlags(); su?.reload(); }); return; }
    const rb = e.target.closest("[data-resolve]");
    if (!rb) return;
    const fid = rb.dataset.resolve, note = root.querySelector(`[data-resnote="${fid}"]`)?.value.trim() || "";
    rb.disabled = true;
    try { await api(`/pm/flags/${fid}/resolve`, { method: "POST", body: JSON.stringify({ note }) }); await reFlags(); }
    catch (err) { rb.disabled = false; alert(`Couldn't resolve: ${err?.message || err}`); }
  }, sig);
  openTab = null;
  document.getElementById("pdbRail")?.querySelector("[aria-current=true]")?.scrollIntoView({ block: "nearest" });
  if (!D.jobs.some((x) => x.id === id)) {
    api(`/pm/project/${encodeURIComponent(id)}/lifecycle`).then((d) => { const n = document.getElementById("pdbJobName"); if (n && d?.job?.name) n.textContent = d.job.name; }).catch(() => {});
  }
  document.addEventListener("keydown", (e) => {
    if (e.target.closest("input,textarea,select,[contenteditable=true]")) return;
    if (e.key === "Escape" && ![...document.querySelectorAll("[aria-modal=true], .fixed.inset-0")].some((m) => m.offsetParent || m.getClientRects().length)) {
      if (fullOn()) { setFull(false); return; }      // Esc leaves full screen first, then the job
      location.hash = "#/pm"; return;
    }
    if (e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      const R = railJobs(), i = R.findIndex((x) => x.id === id), n = R[i + (e.key === "ArrowDown" ? 1 : -1)];
      if (n) { e.preventDefault(); location.hash = `#/pm/project/${encodeURIComponent(n.id)}`; }
    }
  }, sig);
}
