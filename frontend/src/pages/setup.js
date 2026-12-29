// Project Setup: every won job from "PO received" until it's ready to start, in one
// place. Left: the queue, with how far along each job is and what needs attention.
// Right: the selected job, worked top to bottom:
//
//   QuickBooks   PO on file, project + first estimate created (with a drafted
//                estimate to copy from), first invoice sent
//   Assignment   PM (with each PM's workload), crew offer (availability, send,
//                record the answer), dates and job details (the assignment editor)
//   Schedules    the invoice, crew pay and expense schedules the app builds once
//                dates are set, each reviewed and confirmed by staff
//
// Every step is a card (utils/stepcards.js) that opens in place to the tools for
// that step. Steps the data can answer complete themselves; the rest are marked
// here (backend/app/setup/routes.py).
import "../utils/estimate-pane.js";
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml } from "../utils/html.js";
import { openDocViewer, DOC_ICON } from "../utils/doc-viewer.js";
import { mountAssignmentPanel } from "./assignment-panel.js";
import { mountBillingPanel, openEstimateOfferModal } from "./billing.js";
import { mountPendingPlans } from "../utils/pending-plans.js";
// 12/8 (owner review): the shared Assignment & schedule panel on the Dates, Crew and Schedules cards
import { mountSchedulePanel, fmtD, pkgTimelineHtml, pkgDaysHtml, laborDaysOf } from "../utils/schedule-panel.js";
import { toDraftEntry, crewFieldsFor } from "../utils/crew-editor.js";
import { useOldView, setOldView } from "../utils/setup-overlay.js";
import { mountHistory } from "./setup-history.js";
import { stepCardHtml, bindStepCards, STATE_ICON } from "../utils/stepcards.js";
import { projectLink } from "../utils/ui.js";
import { toast } from "../utils/help.js";
import { openDocsOverlay } from "../utils/docs-overlay.js";
import { hasCapability } from "../api.js";

const day = (s) => s ? new Date(`${String(s).slice(0, 10)}T00:00:00`).toLocaleDateString([], { month: "short", day: "numeric", year: "2-digit" }) : "—";
const money0 = (n) => `${n < 0 ? "-" : ""}$${Math.round(Math.abs(n || 0)).toLocaleString()}`;
const money2 = (n) => `${n < 0 ? "-" : ""}$${Math.abs(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const chip = (txt, cls, title = "") => `<span class="inline-flex items-center text-[10px] font-bold rounded px-1.5 py-0.5 border whitespace-nowrap ${cls}"${title ? ` title="${escapeHtml(title)}"` : ""}>${escapeHtml(txt)}</span>`;
// 12/8 (#44): a flag that names a step (e.g. an unanswered crew offer) opens that step
const flagChip = (f, C) => f.step
  ? `<a href="#" data-jump="${escapeHtml(f.step)}" class="inline-flex items-center text-[10px] font-bold rounded px-1.5 py-0.5 border whitespace-nowrap hover:underline ${C[f.tone] || ""}" title="Open this step">${escapeHtml(f.text)} →</a>`
  : chip(f.text, C[f.tone]);
const C = {
  bad: "text-rose-700 bg-rose-50 border-rose-200",
  warn: "text-amber-700 bg-amber-50 border-amber-200",
  good: "text-emerald-700 bg-emerald-50 border-emerald-200",
  info: "text-sky-700 bg-sky-50 border-sky-200",
  quiet: "text-slate-600 bg-slate-100 border-black/10",
};
const STATE = {
  done: ["Done", C.good], not_needed: ["Not needed", C.quiet], todo: ["To do", C.warn],
  waiting: ["Waiting", C.info], locked: ["Later", C.quiet], review: ["Re-review", C.bad],
};
const ICON = {
  done: `<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><circle cx="10" cy="10" r="9" fill="#059669"/><path d="M6 10.5l2.5 2.5L14 7.5" stroke="#fff" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  not_needed: `<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><circle cx="10" cy="10" r="8.5" fill="#f1f5f9" stroke="#94a3b8"/><path d="M6.5 10h7" stroke="#64748b" stroke-width="2" stroke-linecap="round"/></svg>`,
  todo: `<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><circle cx="10" cy="10" r="8.5" fill="#fff" stroke="#d97706" stroke-width="2"/></svg>`,
  waiting: `<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><circle cx="10" cy="10" r="8.5" fill="#e0f2fe" stroke="#0284c7" stroke-width="1.5"/><path d="M10 6v4l2.5 1.5" stroke="#0284c7" stroke-width="1.8" fill="none" stroke-linecap="round"/></svg>`,
  locked: `<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><circle cx="10" cy="10" r="8.5" fill="#f8fafc" stroke="#cbd5e1" stroke-dasharray="2 2"/></svg>`,
  review: `<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><circle cx="10" cy="10" r="8.5" fill="#fff1f2" stroke="#e11d48" stroke-width="2"/><path d="M10 5.5v5.5M10 13.6v.4" stroke="#e11d48" stroke-width="2" stroke-linecap="round"/></svg>`,
};
// To do: new jobs being set up + projects a change sent back. All active: every
// live project (Setup, Ready, In progress), to edit in place.
// 2026-12-03 (#13/#14): "Set up" = every step done, nothing to answer (waiting to
// start or running); the job stays here until its work is done, then Closeout.
// 12/8 (owner + Ashley): Parked = reviewed, can't be scheduled yet (revisit later);
// Canceled = projects someone canceled, with who/when/why and Restore.
// 12/11 (Ashley): Ended = any project, ended or closed out included, found by
// search (/setup/find) and opened here as usual.
const VIEWS = [["todo", "To do"], ["review", "Back for re-review"], ["action", "Urgent"], ["setup", "Set up"], ["all", "All active"],
  ["ended", "Ended"], ["parked", "Parked"], ["canceled", "Canceled"]];
// "Fri 12/18/26"
const dow = (s) => s ? new Date(`${String(s).slice(0, 10)}T00:00:00`).toLocaleDateString("en-US", { weekday: "short", month: "2-digit", day: "2-digit", year: "2-digit" }).replace(",", "") : "—";
const MENU_I = "display:block;width:100%;text-align:left;background:none;border:0;border-radius:6px;padding:7px 10px;font-size:13px;font-weight:600;color:#111827;cursor:pointer";
const LIFE = { setup: C.warn, ready: C.info, in_progress: C.good, closing: C.warn, closed: C.quiet, on_hold: C.bad, canceled: C.quiet };
const MANUAL = { details: "Mark checked", invoice_schedule: "Mark reviewed", crew_schedule: "Mark reviewed", expense_schedule: "Mark reviewed" };

// 12/14 (owner): embed = { host, job, step } draws one job's Setup page (the
// same one Project Setup shows, no list or tiles) inside host: the "Assignment &
// schedule" overlay on Invoice & Pay Dates, Contractor Payments and Closeout
// (utils/setup-overlay.js), so it can't fall behind Setup again.
export async function setupPage(routeFn, embed = null) {
  let saved = {};
  try { saved = JSON.parse(sessionStorage.getItem("opi_setup") || "{}"); } catch (_) {}
  const isPhone = () => window.matchMedia("(max-width: 1023px)").matches;
  // Phones show the list or one job, not both: `open` = a job is open full width.
  // KPI tiles filter the list exactly (st.kpi), on top of the tab
  const KPI = {
    noqbo: ["Not in QuickBooks", (j) => stepOf(j, "qbo_project").state !== "done"],
    firstinv: ["First invoice to send", (j) => stepOf(j, "first_invoice").state === "todo"],
    soon: ["Starting soon with gaps", (j) => j.flags.some((f) => f.text.startsWith("Starts in"))],
    approve: ["Crew offers to approve", (j) => (j.offers_to_approve || 0) > 0],
    offers: ["Crew offers waiting", (j) => (j.offers_waiting || 0) > 0],
    jsdiff: ["Job Schedule differs", (j) => (j.job_schedule_differs || 0) > 0],
    crewdiff: ["Crew paid differs", (j) => (j.crew_paid_differs || 0) > 0],
    sched: ["Schedules to review", (j) => openIn(j, "Schedules")],
    review: ["Back for re-review", (j) => j.needs_review > 0 || j.unanswered_dates > 0],
  };
  const hashQ = new URLSearchParams((location.hash.split("?")[1] || ""));
  const want = embed ? String(embed.job) : hashQ.get("job");
  let wantStep = embed ? (embed.step || null) : hashQ.get("step");     // 12/7: a bell can open one step (e.g. crew_schedule)
  const st = { kpi: null, jobs: [], view: VIEWS.some(([k]) => k === saved.view) ? saved.view : "todo", q: "", pm: "",
    sel: want || saved.sel || null, open: !!want, cache: {}, scope: null, meta: {}, canceled: [] };
  if (want) st.view = "todo";
  const remember = () => { if (embed) return; try { sessionStorage.setItem("opi_setup", JSON.stringify({ view: st.view, sel: st.sel })); } catch (_) {} };

  if (embed) embed.host.innerHTML = `<style>.su-embedded [data-back]{display:none}</style><div id="suRoot" class="su-embedded"><div class="card p-6 text-sm text-black/45">Loading the job…</div></div>`;
  else setShell({
    title: "Project Setup",
    subtitle: "To do: new jobs (100% won) still being set up, and any project a change sent back for re-review (dates moved, a change order, the crew or the contract changed). Set up: every step done and nothing to answer, waiting to start or running. All active: every live project, to edit in place. A job stays in Setup until its work is done, then it moves to Closeout.",
    bodyHtml: `<div id="suRoot"><div class="card p-6 text-sm text-black/45">Loading won jobs…</div></div>`,
    routeFn,
  });
  const root = document.getElementById("suRoot");

  // B151 → Pipeline mirror on demand (same as the Pipeline page's button): the
  // run happens server-side; poll the run log until it lands, then reload.
  const b151 = { run: null, busy: false };
  const ago = (iso) => {
    if (!iso) return "never";
    const m = Math.round((Date.now() - new Date(String(iso).replace(" ", "T") + "Z").getTime()) / 60000);
    return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
  };
  function b151Line() {
    const r = b151.run;
    if (!r) return "";
    return r.ok ? `B151 read ${ago(r.finished_at)}` : `<span class="su-b151-bad" title="${escapeHtml(r.error || "")}">B151 read failed ${ago(r.started_at)}</span>`;
  }
  const paintB151 = () => {
    const t = document.getElementById("suB151Txt"); if (t) t.innerHTML = b151Line();
    const b = document.getElementById("suB151");
    if (b) { b.disabled = b151.busy; b.textContent = b151.busy ? "Reading the B151…" : "↻ Refresh from B151"; }
  };
  if (!embed) (async () => { try { b151.run = (await api("/review/runs")).b151 || null; } catch (_) {} paintB151(); })();
  async function refreshB151() {
    const before = b151.run?.started_at;
    b151.busy = true; paintB151();
    try {
      await api("/review/refresh?source=b151", { method: "POST" });
      for (let n = 0; n < 72; n++) {            // up to ~6 min
        await new Promise((r) => setTimeout(r, 5000));
        if (!document.body.contains(root)) return;
        const r = (await api("/review/runs")).b151;
        if (r && r.started_at !== before && r.finished_at) { b151.run = r; break; }
      }
      if (b151.run && !b151.run.ok) toast("B151 refresh failed: " + (b151.run.error || "unknown error"));
      else toast("B151 read. Newly won jobs are on the list.");
    } catch (e) { toast("B151 refresh failed: " + (e?.message || e)); }
    b151.busy = false;
    await load(true);
    paintB151();
  }

  // 2026-12-03 (feedback #14): one load (All active, which holds every To do
  // job; each row says in_todo) serves all four tabs, so every count shows.
  async function load(keepDetail = false) {
    if (embed) {
      try {
        st.jobs = [await api(`/setup/job/${encodeURIComponent(want)}`)];
        st.sel = want; st.open = true; st.view = "all";
        render(keepDetail);
      } catch (e) {
        root.innerHTML = `<div class="card p-6 text-sm text-red-700">Couldn't open this job's Setup: ${escapeHtml(e?.message || String(e))}</div>`;
      }
      return;
    }
    try {
      const [d, cx] = await Promise.all([api(`/setup/queue?scope=all`), api("/setup/canceled").catch(() => ({ projects: [] }))]);
      st.canceled = cx.projects || [];
      // 12/7 (owner test): a link to a job that isn't on Setup's lists (ended, in
      // Closeout) still opens it, with a note, instead of the list's first job.
      // every job opened from a link or the Ended search stays on the list
      const offs = st.jobs.filter((j) => j.off_list);
      st.jobs = d.jobs; st.scope = "all"; st.meta = d;
      if (want && !offs.some((j) => j.key === want) && !st.jobs.some((j) => j.key === want)) {
        try { st.jobs.unshift({ ...(await api(`/setup/job/${encodeURIComponent(want)}`)), off_list: true }); }
        catch (_) { /* not a won job at all: the list's first job opens */ }
      }
      for (const o of offs.reverse()) if (!st.jobs.some((j) => j.key === o.key)) st.jobs.unshift(o);
      if (want && st.view === "todo" && !st.jobs.some((j) => j.key === want && j.in_todo)) st.view = "all";
      const before = st.sel;
      fitSel();
      render(keepDetail && st.sel === before);
    } catch (e) {
      root.innerHTML = `<div class="card p-6 text-sm text-red-700">Couldn't load won jobs: ${escapeHtml(e?.message || String(e))}</div>`;
    }
  }

  const stepOf = (j, k) => j.steps.find((s) => s.key === k) || {};
  // a job shows under every stage that still has an open step (not just its first one)
  const openIn = (j, stage) => j.steps.some((x) => x.stage === stage && (x.state === "todo" || x.state === "waiting"));
  const needsAction = (j) => j.flags.some((f) => f.tone === "bad" || f.tone === "warn");
  // To do, Back for re-review and Urgent are To do jobs (in_todo); All active is
  // every row. Tab counts use the tab, PM and search filters, not the tile.
  function visible(view = st.view, useKpi = true) {
    const q = st.q.trim().toLowerCase();
    if (view === "ended") return st.jobs.filter((j) => j.off_list && (!q || `${j.project_name || ""} ${j.title || ""} ${j.quote_number || ""}`.toLowerCase().includes(q)));
    if (view === "canceled") {
      return st.canceled.filter((c) => !q || `${c.project_name || ""} ${c.customer || ""} ${c.reason || ""}`.toLowerCase().includes(q));
    }
    return st.jobs.filter((j) => {
      if (useKpi && st.kpi && KPI[st.kpi] && !KPI[st.kpi][1](j)) return false;
      if (view === "parked") { if (!j.parked) return false; }
      else if (view === "setup") { if (j.in_todo !== false || j.done !== j.total) return false; }
      else if (view !== "all" && j.in_todo === false) return false;
      if (view === "action" && !needsAction(j)) return false;
      if (view === "review" && !KPI.review[1](j)) return false;
      if (st.pm && !(j.pms || []).includes(st.pm)) return false;
      if (q && !`${j.project_name || ""} ${j.title || ""} ${j.quote_number || ""} ${j.dealer || ""} ${j.customer || ""}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  // 2026-11-16: the open job follows the list. Switching tab / tile / PM keeps
  // the open job when it's in the new list, else opens the list's first job
  // (none: an empty-tab note). Typing a search doesn't switch it.
  function fitSel() {
    const rows = visible();
    if (st.sel && rows.some((j) => j.key === st.sel)) return false;
    st.sel = rows[0]?.key || null;
    remember();
    return true;
  }

  function kpis() {
    const n = (k) => st.jobs.filter(KPI[k][1]).length;
    const tile = (k, caption, bad) => `<button type="button" class="card p-4 text-left su-kpi${st.kpi === k ? " on" : ""}" data-kpi="${k}" aria-pressed="${st.kpi === k}">
        <div class="text-[10px] uppercase tracking-wide font-bold text-black/45">${KPI[k][0]}</div>
        <div class="text-2xl font-extrabold tabular-nums ${bad && n(k) ? "text-rose-700" : ""}">${n(k)}</div>
        <div class="text-xs text-black/50">${caption}</div></button>`;
    return `<div class="su-kpis">
      ${tile("review", "Dates, change order, crew or contract changed", true)}
      ${tile("noqbo", "Won, project still to create", true)}
      ${tile("firstinv", "In QuickBooks, nothing invoiced")}
      ${tile("soon", "Within 14 days, no PM, crew or dates", true)}
      ${tile("approve", "The crew accepted in the crew portal: approve it", true)}
      ${tile("offers", "Sent, no answer yet")}
      ${tile("jsdiff", "The sheet says other dates or crews", true)}
      ${tile("crewdiff", "QuickBooks paid a crew the app or sheet doesn't show", true)}
      ${tile("sched", "Dates set, schedules not confirmed")}
    </div>`;
  }

  // the Ended search's results (projects not on the lists), under any tab
  function findHtml() {
    const q = st.q.trim();
    if (q.length < 2) return st.view === "ended" ? `<div class="p-4 text-sm text-black/50">Search above for an ended or closed-out project by name, project # or quote #, then open it here.</div>` : "";
    if (!st.find || st.find.q !== q) return `<div class="su-findh">Ended / closed projects <span class="text-black/40">searching…</span></div>`;
    const have = new Set(st.jobs.map((j) => j.key));
    const rows = st.find.rows.filter((p) => !have.has(p.key));
    if (!rows.length) return st.view === "ended" && !visible().length ? `<div class="p-4 text-sm text-black/50">No project matches “${escapeHtml(q)}”.</div>` : "";
    return `<div class="su-findh">Ended / closed projects</div>${rows.map((p) => `<button type="button" class="su-job su-found" data-find="${escapeHtml(p.key)}">
        <div class="font-bold text-sm truncate">${escapeHtml(p.name || p.key)}</div>
        <div class="text-[11.5px] text-black/50 truncate">${escapeHtml([p.start_date ? `${day(p.start_date)} – ${day(p.end_date)}` : "no dates"].join(" · "))}</div>
        <div class="flex flex-wrap gap-1 mt-1.5">${chip(p.life_label || "Project", LIFE[p.life_status] || C.quiet)}</div></button>`).join("")}`;
  }
  async function runFind() {
    const q = st.q.trim();
    if (q.length < 2) { st.find = null; refreshList(); return; }
    try {
      const r = await api(`/setup/find?q=${encodeURIComponent(q)}`);
      if (st.q.trim() === q) { st.find = { q, rows: r.projects || [] }; refreshList(); }
    } catch (_) { if (st.q.trim() === q) { st.find = { q, rows: [] }; refreshList(); } }
  }
  async function openFound(key, btn) {
    btn.disabled = true;
    try {
      const row = await api(`/setup/job/${encodeURIComponent(key)}`);
      st.jobs = [{ ...row, off_list: true }, ...st.jobs.filter((x) => x.key !== key)];
      st.sel = key; remember();
      st.open = true; root.classList.add("su-open");
      refreshList(); renderDetail();
      if (isPhone()) window.scrollTo(0, 0);
    } catch (err) {
      btn.disabled = false;
      toast(/404|not found/i.test(String(err?.status || "") + String(err?.message || err)) ? "That one can't open in Setup: there's no won job behind it." : `Couldn't open it: ${err?.message || err}`);
    }
  }
  function listHtml() {
    return listRows() + findHtml();
  }
  function listRows() {
    const rows = visible();
    if (!rows.length && st.view === "ended") return "";
    if (!rows.length) return `<div class="p-4 text-sm text-black/50">${st.view === "canceled" ? "No canceled projects." : st.view === "parked" ? "Nothing parked. Park a job from its More ▾ menu when you can't schedule it yet." : "No jobs here."}</div>`;
    if (st.view === "canceled") return rows.map((c) => `<button type="button" class="su-job${c.key === st.sel ? " on" : ""}" data-key="${escapeHtml(c.key)}" aria-current="${c.key === st.sel}">
        <div class="font-bold text-sm truncate">${escapeHtml(c.project_name)}</div>
        <div class="text-[11.5px] text-black/50 truncate">${escapeHtml([c.canceled_at ? `canceled ${dow(c.canceled_at)}` : "canceled", c.canceled_by].filter(Boolean).join(" · "))}</div>
        <div class="flex flex-wrap gap-1 mt-1.5">${chip("Canceled", C.quiet)}${c.reason ? chip(c.reason, C.quiet) : ""}</div>
      </button>`).join("");
    return rows.map((j) => {
      const pct = Math.round((100 * j.done) / j.total);
      return `<button type="button" class="su-job${j.key === st.sel ? " on" : ""}" data-key="${escapeHtml(j.key)}" aria-current="${j.key === st.sel}">
        <div class="flex items-start gap-2">
          <div class="min-w-0 flex-1">
            <div class="font-bold text-sm truncate">${escapeHtml(j.project_name || `${j.quote_number} · ${j.title}`)}</div>
            <div class="text-[11.5px] text-black/50 truncate">${escapeHtml([j.dealer, money0(j.value), j.start ? `starts ${day(j.start)}` : (j.won ? `won ${day(j.won)}` : "")].filter(Boolean).join(" · "))}</div>
          </div>
          <span class="text-[11px] font-bold tabular-nums text-black/55">${j.done}/${j.total}</span>
        </div>
        <div class="su-bar" aria-hidden="true"><span style="width:${pct}%"></span></div>
        <div class="flex flex-wrap gap-1 mt-1.5">${j.off_list ? chip("Not on Setup's lists", C.warn, "Opened from a link") : ""}${j.parked ? chip(j.parked.revisit_on ? `Parked till ${dow(j.parked.revisit_on)}` : "Parked", C.info, j.parked.note) : ""}${j.life ? chip(j.life.label, LIFE[j.life.status] || C.quiet, j.life.why || "") : ""}${chip(j.stage === "Ready" ? "Set up" : `Next: ${j.stage}`, j.stage === "Ready" ? C.good : C.quiet)}${j.flags.map((f) => chip(f.text, C[f.tone])).join("")}</div>
      </button>`;
    }).join("");
  }

  // 12/11 (Ashley): the search box's ✕ and Enter
  function clearSearch() {
    st.q = ""; st.find = null; clearTimeout(st.findT);
    const q = document.getElementById("suQ"); if (q) { q.value = ""; q.focus(); }
    const x = root.querySelector("[data-qclear]"); if (x) x.hidden = true;
    refreshList();
  }
  // the project number a job or found row starts with ("7769 - MAT …" → "7769")
  const numOf = (name) => { const m = String(name || "").trim().match(/^([0-9][0-9.]*)\b/); return m ? m[1] : ""; };
  // opens a job; a different tab first when this one doesn't show it
  function selectJob(key) {
    st.sel = key; st.open = true;
    if (!visible().some((j) => j.key === key)) {
      const j = st.jobs.find((x) => x.key === key);
      st.kpi = null; st.pm = ""; st.view = j && j.off_list ? "ended" : "all";
      remember(); render();
    } else { remember(); root.classList.add("su-open"); refreshList(); renderDetail(); }
    const el = document.querySelector(`.su-job[data-key="${CSS.escape(key)}"]`);
    if (el) el.scrollIntoView({ block: "center" });
    if (isPhone()) window.scrollTo(0, 0);
  }
  async function goToSearch() {
    const q = st.q.trim(); if (!q) return;
    const ql = q.toLowerCase();
    // 1) a job on the lists with that project or quote number (any tab)
    const exact = st.jobs.find((j) => numOf(j.project_name) === q || numOf(j.title) === q || String(j.quote_number || "") === q);
    let pick = exact;
    // 2) else the only job the search shows in this tab
    if (!pick) { const vis = visible(); if (vis.length === 1) pick = vis[0]; }
    if (pick) { selectJob(pick.key); return; }
    // 3) else ended / closed projects: the matching number, or the only result
    try {
      const r = await api(`/setup/find?q=${encodeURIComponent(q)}`);
      const rows = r.projects || [];
      const f = rows.find((p) => String(p.number || numOf(p.name)) === q) || (rows.length === 1 ? rows[0] : null)
        || rows.find((p) => String(p.name || "").toLowerCase().startsWith(ql));
      if (!f) { toast(rows.length ? `${rows.length} projects match “${q}”: pick one in the list.` : `No project matches “${q}”.`); st.find = { q, rows }; refreshList(); return; }
      const onList = st.jobs.find((j) => j.key === f.key);
      if (!onList) {
        const row = await api(`/setup/job/${encodeURIComponent(f.key)}`);
        st.jobs = [{ ...row, off_list: true }, ...st.jobs.filter((x) => x.key !== f.key)];
      }
      selectJob(f.key);
    } catch (err) { toast(`Couldn't open it: ${err?.message || err}`); }
  }

  function render(keepDetail) {
    if (embed) {      // one job, no list
      const keep = keepDetail ? document.getElementById("suDetail") : null;
      root.classList.add("su-open");
      root.innerHTML = `<div id="suDetail" class="grid gap-3 min-w-0" style="grid-template-columns:minmax(0,1fr)"></div>`;
      if (keep && st.sel) document.getElementById("suDetail").replaceWith(keep);
      else renderDetail();
      return;
    }
    const pms = [...new Set(st.jobs.flatMap((j) => j.pms || []))].sort();
    const counts = Object.fromEntries(VIEWS.map(([k]) => [k, visible(k, false).length]));
    const detailEl = keepDetail ? document.getElementById("suDetail") : null;
    root.classList.toggle("su-open", st.open);
    root.innerHTML = `
      ${kpis()}
      <div class="su-bar-row">
        <div class="tabs" role="tablist">${VIEWS.map(([k, l]) => `<button role="tab" class="tab" data-view="${k}" aria-selected="${st.view === k}">${l} <span class="tab-n">${counts[k]}</span></button>`).join("")}</div>
        <span class="su-qwrap"><input id="suQ" class="input text-sm su-q" placeholder="Search job, quote # or dealer" value="${escapeHtml(st.q)}" aria-label="Search projects (Enter opens a project number)"><button type="button" class="su-qx" data-qclear aria-label="Clear the search" title="Clear the search" ${st.q ? "" : "hidden"}>✕</button></span>
        ${st.kpi ? `<button type="button" class="su-filter" data-clearkpi>Showing: ${escapeHtml(KPI[st.kpi][0])} <span aria-hidden="true">✕</span></button>` : ""}
        <select id="suPm" class="input text-sm su-pm"><option value="">All PMs</option>${pms.map((p) => `<option${p === st.pm ? " selected" : ""}>${escapeHtml(p)}</option>`).join("")}</select>
        <span class="su-b151"><button type="button" class="pd-btn" id="suB151" ${b151.busy ? "disabled" : ""} title="Re-read the B151 Rolling Revenue tab from Google Drive now, so a job just marked 100% Won shows up here without waiting for tonight's update. (New QuickBooks projects still arrive with the nightly QuickBooks sync.)">${b151.busy ? "Reading the B151…" : "↻ Refresh from B151"}</button><span class="su-b151-txt" id="suB151Txt">${b151Line()}</span></span>
      </div>
      <div class="su-grid" id="suGrid">
        <div class="card su-list" id="suList">${listHtml()}</div>
        <div id="suDetail" class="grid gap-3 min-w-0" style="grid-template-columns:minmax(0,1fr)"></div>
      </div>`;
    if (detailEl && st.sel) document.getElementById("suDetail").replaceWith(detailEl);
    else renderDetail();
  }

  function refreshList() {
    const el = document.getElementById("suList");
    if (el) el.innerHTML = listHtml();
    // the tab counts follow the search, the PM and any job that just changed
    root.querySelectorAll(".su-bar-row [data-view]").forEach((b) => {
      const n = b.querySelector(".tab-n");
      if (n) n.textContent = visible(b.dataset.view, false).length;
    });
  }

  // ── Detail ───────────────────────────────────────────────────────────────
  // The job at a glance (header: every step, ticked or not), then one card per
  // stage with a step card per step. A step card opens in place to the tools for
  // that step: the PO, linking the project, the estimate next to the app's draft,
  // the PM workload, crew availability and offers, the PM / crew / dates editor,
  // and the schedules. The first step still to do opens on its own.
  const STAGES = ["QuickBooks", "Assignment", "Schedules"];
  const EDITOR_STEPS = ["pm", "crew", "dates", "details"];
  const SCHED_STEPS = ["invoice_schedule", "crew_schedule", "expense_schedule"];
  let D = null;   // the open job's detail state: { j, cards, editor, billing }

  // 2026-11-15: every step has a comment thread (opens under the step's head).
  const cmtBtn = (s) => `<button type="button" class="su-cmt-btn" data-cmt="${s.key}" title="Comments on this step">Comment${s.comments ? ` (${s.comments})` : ""}</button>`;
  function headParts(j, s) {
    const p = headParts0(j, s);
    return { ...p, actions: p.actions + cmtBtn(s) };
  }
  function headParts0(j, s) {
    const btns = [];
    if (s.state === "review") {
      const blocked = s.key === "dates" && j.unanswered_dates > 0;
      btns.push(`<button class="pd-btn" data-reviewed="${s.key}"${blocked ? ` disabled title="Answer the date changes below first"` : ""}>Reviewed</button>`);
      const hint = s.note ? `${noteLine(s.note)}` : "";
      return { key: s.key, state: s.state, label: s.label, detail: s.detail, actions: btns.join(""), hint };
    }
    if (s.mark) btns.push(`<button class="pd-btn" data-mark="${s.key}" data-status="">Undo</button>`);
    else if (MANUAL[s.key] && s.state === "todo") btns.push(`<button class="pd-btn" data-mark="${s.key}" data-status="${s.key === "details" ? "done" : "confirmed"}">${MANUAL[s.key]}</button>`);
    else if (s.state === "todo" && ["first_invoice", "po", "qbo_estimate"].includes(s.key)) {
      btns.push(`<button class="pd-btn" data-mark="${s.key}" data-status="done" title="Done outside what the app can see">Mark done</button>`);
      if (s.key === "first_invoice") btns.push(`<button class="pd-btn" data-mark="${s.key}" data-status="not_needed">Not needed</button>`);
    }
    const hint = s.state === "locked" ? (j.project_qbo_id ? "after the dates are set" : "after the project is in QuickBooks")
      : (s.note && s.state !== "done" ? noteLine(s.note) : "");
    return { key: s.key, state: s.state, label: s.label, detail: s.detail, actions: btns.join(""), hint };
  }

  const stageCount = (j, sg) => {
    const ss = j.steps.filter((s) => s.stage === sg);
    return `${ss.filter((s) => s.state === "done" || s.state === "not_needed").length}/${ss.length}`;
  };
  const stepLink = (s) => `<a href="#" class="su-step" data-jump="${s.key}">${ICON[s.state] || ICON.todo}<span>${escapeHtml(s.label)}</span></a>`;

  function renderDetail() {
    let box = document.getElementById("suDetail");
    const j = st.jobs.find((x) => x.key === st.sel);
    if (!box) return;
    // a fresh element per job, so listeners from the last job don't pile up
    const fresh = box.cloneNode(false); box.replaceWith(fresh); box = fresh;
    if (st.view === "canceled") { D = null; renderCanceled(box); return; }
    if (!j) {
      const label = st.kpi && KPI[st.kpi] ? KPI[st.kpi][0] : (VIEWS.find(([k]) => k === st.view) || [])[1];
      box.innerHTML = `<div class="card p-6 text-sm text-black/50">${st.view === "ended" ? "Search on the left for an ended or closed-out project, then open it here." : visible().length ? "Pick a job on the left." : `No jobs ${label ? `in ${escapeHtml(label)}` : "here"} right now.`}</div>`;
      D = null; return;
    }
    if (newViewFor(j)) { renderDetailNew(j, box); return; }
    D = { j, editor: null, billing: null };
    const intro = {
      QuickBooks: "",
      Assignment: j.project_qbo_id ? "" : "Opens once the project is in QuickBooks and the nightly sync brings it in. The PM, crew and dates are saved on the project.",
      Schedules: "Built by the app per estimate, from its package's dates: invoices on the payment terms; crew pay from the estimate's contract labor, first paid the second payday after the PO, then every other Friday (adding or removing a payment re-balances the rest); expenses per item on the usual timing (Assumptions page). Open each one, check it and confirm it.",
    };
    box.innerHTML = `
      <button type="button" class="su-back" data-back>← All jobs</button>
      ${j.off_list ? `<div class="su-offlist">This job isn't on Setup's lists${j.life ? ` (status: ${escapeHtml(j.life.label)}${j.life.why ? `, ${escapeHtml(j.life.why)}` : ""})` : ""}. It opened here from a link so you can finish what the link was about.</div>` : ""}
      <section class="card p-4" data-head>
        <div class="flex flex-wrap items-start gap-3">
          <div class="min-w-0 flex-1">
            <div class="text-lg font-extrabold leading-tight">${escapeHtml(j.project_name || j.title)}</div>
            <div class="text-xs text-black/55 mt-0.5">${escapeHtml([j.title !== j.project_name ? j.title : null, j.dealer ? `Dealer: ${j.dealer}` : null, `Quote #${j.quote_number}`, j.won ? `Won ${day(j.won)}` : null, j.pipeline_status].filter(Boolean).join(" · "))}</div>
          </div>
          ${headMoney(j)}
        </div>
        <div class="flex flex-wrap gap-2 mt-3 items-center" data-flags>
          ${j.life ? chip(`Status: ${j.life.label}`, LIFE[j.life.status] || C.quiet, "Worked out from the job: set up, started, ended, closed out") : ""}
          ${j.project_qbo_id ? `<button type="button" class="pd-btn" data-act="docs" title="The job's Documents folders (POs, drawings, offers, notes), over this page">📁 Documents</button>` : ""}
          ${j.project_qbo_id ? `<button class="pd-btn" data-act="history" title="Estimates, POs, Job Schedule, crew pay and invoices on one page (read-only)">Job history</button>` : ""}
          ${j.project_qbo_id ? `<button class="pd-btn" data-act="spview" title="The Dates, Crew and Schedules cards: the new shared Assignment &amp; schedule panel, or the old editors">${useOldView() ? "Use the new view" : "Use the old view"}</button>` : ""}
          ${moreMenuHtml(j)}
          ${j.flags.map((f) => flagChip(f, C)).join(" ")}
        </div>
        <div data-parkbox>${parkStripHtml(j)}</div>
        <div data-cancelbox style="display:none"></div>
        <div class="su-stages mt-3">${STAGES.map((sg) => `<div class="su-stage" data-stage="${sg}">
          <div class="flex items-center justify-between"><a href="#" class="text-[11px] uppercase tracking-wide font-bold text-black/50 hover:underline" data-jumpsec="${sg}">${sg}</a><div class="text-[11px] font-bold tabular-nums text-black/45" data-n>${stageCount(j, sg)}</div></div>
          <div class="grid gap-1 mt-1.5" data-links>${j.steps.filter((s) => s.stage === sg).map(stepLink).join("")}</div></div>`).join("")}</div>
        <div class="text-[11px] text-black/45 mt-2">Click a step to open it below.</div>
        <details class="su-hcmt mt-3" data-pcomments>
          <summary><span class="su-hcmt-t">Comments <span data-pcount>${j.comments ? `(${j.comments})` : ""}</span></span><span class="su-hcmt-add">Add comment</span></summary>
          <div class="mt-2">${projectCommentsShell(j)}</div>
        </details>
      </section>
      <section class="card p-4" data-history hidden>
        <div class="flex items-center gap-2"><h3 class="su-h flex-1">Job history</h3>
          <button type="button" class="su-linkbtn" data-histclose>Close</button></div>
        <div class="mt-2" data-histbody></div>
      </section>
      <div data-why>${whyHtml(j)}</div>
      ${STAGES.map((sg) => `<section class="card p-4 su-sec" id="su-${sg}">
        <div class="flex flex-wrap items-center gap-2"><h3 class="su-h flex-1">${sg} <span class="text-xs font-bold text-black/40 tabular-nums" data-n>${stageCount(j, sg)}</span></h3>
          <button type="button" class="su-linkbtn" data-openall="${sg}">Open all</button></div>
        ${intro[sg] ? `<div class="text-xs text-black/55 mt-1">${intro[sg]}</div>` : ""}
        <div class="grid gap-2 mt-2">${j.steps.filter((s) => s.stage === sg).map((s) => stepCardHtml(headParts(j, s))).join("")}</div>
      </section>`).join("")}`;

    box.querySelector("[data-back]")?.addEventListener("click", () => {
      st.open = false;
      root.classList.remove("su-open");
      document.querySelector(`.su-job[data-key="${CSS.escape(j.key)}"]`)?.scrollIntoView({ block: "center" });
    });
    box.querySelector("[data-act=docs]")?.addEventListener("click", () => openDocsOverlay(j.project_qbo_id, j.project_name || j.title));
    box.querySelector("[data-act=spview]")?.addEventListener("click", () => switchView(!useOldView()));
    wireMore(j, box);
    const hist = box.querySelector("[data-history]");
    box.querySelector("[data-act=history]")?.addEventListener("click", () => {
      hist.hidden = !hist.hidden;
      if (!hist.hidden) {
        const b = hist.querySelector("[data-histbody]");
        if (!b.dataset.loaded) { b.dataset.loaded = "1"; mountHistory(b, j.key); }
        hist.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
    hist?.querySelector("[data-histclose]")?.addEventListener("click", () => { hist.hidden = true; });
    // 2026-12-08 (#43): build each card from the job as it is NOW (reloadJob
    // refreshes D.j after every assignment save), not as it was when the job was
    // opened: a schedule card first opened after the dates were set said "set the
    // dates first".
    D.cards = bindStepCards(box, { onOpen: (key, body) => buildBody((D && D.j && D.j.key === j.key) ? D.j : j, key, body) });

    box.addEventListener("click", (e) => {
      const a = e.target.closest("[data-jump]");
      if (a) { e.preventDefault(); D.cards.open(a.dataset.jump); return; }
      const sec = e.target.closest("[data-jumpsec]");
      if (sec) { e.preventDefault(); document.getElementById(`su-${sec.dataset.jumpsec}`)?.scrollIntoView({ behavior: "smooth", block: "start" }); return; }
      const all = e.target.closest("[data-openall]");
      if (all) {
        const sg = all.dataset.openall;
        const keys = j.steps.filter((s) => s.stage === sg).map((s) => s.key);
        const anyClosed = keys.some((k) => !D.cards.isOpen(k));
        keys.forEach((k) => { const c = box.querySelector(`.sc[data-sc="${k}"]`); if (c && c.classList.contains("open") !== anyClosed) c.querySelector(".sc-head").click(); });
        all.textContent = anyClosed ? "Close all" : "Open all";
      }
    });
    wireMarks(j, box);
    wireComments(j, box);
    // open the first step still to do (without jumping the page there)
    const linked = wantStep && j.key === want && j.steps.some((s) => s.key === wantStep) ? wantStep : null;
    wantStep = null;   // only the first time the linked job opens
    const approve = j.offers_to_approve && j.steps.some((s) => s.key === "crew_schedule") ? "crew_schedule" : null;
    const next = j.steps.find((s) => s.state === "review") || j.steps.find((s) => s.state === "todo" || s.state === "waiting");
    if (linked || approve) D.cards.open(linked || approve, { scroll: !!linked });
    else if (next) D.cards.open(next.key, { scroll: false });
  }


  // ── 12/8 rebuild (owner): the compact job view ─────────────────────────
  // Default for any job in QuickBooks; "Use the old view" keeps the step cards.
  //   header   name, actions, flags, park strip + the panel's money tiles
  //            (Contract, Collected, Crew left to pay, Est. profit and margin)
  //   steps    the 11 steps in three short columns with their buttons (Reviewed,
  //            Mark reviewed, Mark checked…); a step's name opens its section below
  //   why      what reopened which step
  //   sections 12/10 (Ashley): one card per step, in order: QuickBooks (folded when
  //            done), Dates & packages, pending change orders, Project manager, Crew,
  //            Job details, Schedules; each opens in place (sectionsHtml)
  //   panel    Needs a look (above the sections), crew pay & offers (in Crew) and
  //            the money schedule (utils/schedule-panel.js).
  // Same endpoints, same derived steps: only the layout changed.
  const newViewFor = (j) => !useOldView() && !!j.project_qbo_id && !!j.project_internal_id;
  const SU2_CSS = `
.su2-steps{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-top:12px}
@media (max-width:1100px){.su2-steps{grid-template-columns:1fr}}
.su2-col{border:1px solid rgba(0,0,0,.14);border-radius:12px;overflow:hidden;background:#fff}
.su2-colh{display:flex;align-items:center;justify-content:space-between;padding:6px 10px;background:#eef2f6;border-bottom:1px solid rgba(0,0,0,.16);font-size:10.5px;font-weight:800;letter-spacing:.05em;text-transform:uppercase;color:#334155}
.su2-colh b{font-variant-numeric:tabular-nums;color:rgba(0,0,0,.5)}
.su2-step{display:flex;align-items:center;gap:6px;padding:4px 6px 4px 4px;border-bottom:1px solid rgba(0,0,0,.12);min-height:34px}
.su2-step:last-child{border-bottom:0}
.su2-step.on{background:#eff6ff;box-shadow:inset 3px 0 0 #2563eb}
.su2-step[data-state="review"]{background:#fff5f6}
.su2-step[data-state="review"].on{background:#eff6ff}
.su2-lab{flex:1;min-width:0;display:flex;align-items:center;gap:7px;background:none;border:0;padding:3px 4px;border-radius:7px;cursor:pointer;text-align:left;color:#111827}
.su2-lab:hover{background:rgba(37,99,235,.07)}
.su2-lab svg{flex:none}
.su2-tx{min-width:0;display:flex;flex-direction:column}
.su2-t{font-size:12.5px;font-weight:700;line-height:1.2}
.su2-d{font-size:11px;color:rgba(0,0,0,.52);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.su2-act{display:flex;gap:4px;flex:none;align-items:center}
.su2-act .pd-btn{font-size:11.5px;padding:3px 8px}
.su2-c{font-size:11px;font-weight:700;color:#475569;background:#f1f5f9;border:1px solid #e2e8f0;border-radius:999px;padding:1px 7px;cursor:pointer}
.su2-top{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.su2-why{padding:12px 14px}
.su2-why .su-why-item{padding:6px 10px}
#suDetail .su2-wrap{display:flex;flex-direction:column;gap:12px}
#suDetail .su2-why{padding:10px 14px;border-left:3px solid #e11d48}
#suDetail .su2-why-h{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:baseline;font-size:13px}
#suDetail .su2-why-h span{font-size:11.5px}
#suDetail .su2-why-list{list-style:none;margin:6px 0 0;padding:0;display:grid;gap:0}
#suDetail .su2-why-row{display:flex;flex-wrap:wrap;gap:2px 10px;align-items:baseline;font-size:12.5px;padding:5px 0;border-top:1px solid rgba(0,0,0,.1)}
#suDetail .su2-why-tx{flex:1 1 320px;min-width:0}
#suDetail .su2-why-steps{display:flex;flex-wrap:wrap;gap:4px}
#suDetail .su2-why-s{font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid #fecdd3;background:#fff1f2;color:#9f1239;cursor:pointer}
#suDetail .su2-why-s:hover{background:#ffe4e6}
#suDetail .su2-why-more summary{cursor:pointer;font-size:12px;color:#1d4ed8;padding:4px 0}
#suDetail .su3-sec{border-radius:16px;padding:0}
#suDetail .su3-sec > .sc-head{padding:12px 14px;border-radius:16px}
#suDetail .su3-sec > .sc-head .text-sm{font-size:15px;font-weight:800}
#suDetail .su3-sec > .sc-body{padding:0 14px 14px}
#suDetail .su3-sec.open{border-color:rgba(31,58,95,.25)}
#suDetail .su3-grp{padding:0;overflow:hidden}
#suDetail .su3-grph{display:flex;align-items:center;gap:8px;width:100%;padding:12px 14px;background:none;border:0;cursor:pointer;text-align:left;color:#111827}
#suDetail .su3-grph:hover{background:#f8fafc}
#suDetail .su3-grp.open .sc-chev{transform:rotate(90deg);color:#1f3a5f}
#suDetail .su3-gt{font-size:15px;font-weight:800}
#suDetail .su3-gn{font-size:11px;font-weight:700;color:rgba(0,0,0,.5);font-variant-numeric:tabular-nums}
#suDetail .su3-gs{font-size:12px;color:rgba(0,0,0,.55)}
#suDetail .su3-grpb{display:grid;gap:8px;padding:0 14px 14px}
#suDetail .su3-pend{padding:4px 14px 12px}
#suDetail .su3-pkgs{display:grid;gap:6px}
#suDetail .su3-pkg{border:1px solid rgba(0,0,0,.1);border-radius:10px;padding:7px 10px;font-size:13px;background:#f8fafc}
#suDetail .su3-pkg-s{font-size:12px;color:rgba(0,0,0,.6);margin-top:2px}
#suDetail .su3-more{border:1px solid rgba(0,0,0,.1);border-radius:10px;padding:7px 10px}
#suDetail .su3-more > summary{cursor:pointer;font-size:13px;font-weight:700}
#suDetail [data-sphead] .sp-tiles{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));width:100%;flex:1 1 100%;box-sizing:border-box}
@media (min-width:1700px){#suDetail [data-sphead] .sp-tiles{grid-template-columns:repeat(6,minmax(0,1fr))}}
@media (max-width:560px){#suDetail [data-sphead] .sp-tiles{grid-template-columns:repeat(2,minmax(0,1fr))}}
#suDetail [data-sphead] .sp-tile{min-width:0}
#suDetail [data-su-crews] .c{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.su-qwrap{position:relative;display:inline-flex;align-items:center;max-width:240px;flex:0 1 240px}
.su-qwrap .su-q{width:100%;max-width:none;padding-right:28px}
.su-qx{position:absolute;right:6px;top:50%;transform:translateY(-50%);border:0;background:transparent;color:rgba(0,0,0,.45);font-size:13px;line-height:1;padding:4px;border-radius:6px;cursor:pointer}
.su-qx:hover{color:#111827;background:#f1f5f9}
.su-findh{padding:10px 12px 4px;font-size:10.5px;font-weight:800;letter-spacing:.05em;text-transform:uppercase;color:rgba(0,0,0,.5);border-top:1px solid rgba(0,0,0,.1)}
#suDetail .su3-h{display:flex;align-items:center;gap:8px;margin:14px 0 6px;font-size:13.5px;font-weight:800;color:#111827}
#suDetail .su3-n{display:inline-grid;place-items:center;width:20px;height:20px;border-radius:999px;background:#1f3a5f;color:#fff;font-size:11px;font-weight:800}
#suDetail .su3-tbl{width:100%;border-collapse:collapse;font-size:12.5px}
#suDetail .su3-tbl th{text-align:left;font-size:10.5px;font-weight:800;letter-spacing:.04em;text-transform:uppercase;color:rgba(0,0,0,.5);padding:6px 8px;border-bottom:1px solid rgba(0,0,0,.14);white-space:nowrap}
#suDetail .su3-tbl td{padding:6px 8px;border-bottom:1px solid rgba(0,0,0,.08);vertical-align:middle}
#suDetail .su3-tbl .n{text-align:right;font-variant-numeric:tabular-nums}
#suDetail .su3-tbl .su3-pend-row td{color:rgba(0,0,0,.45);background:#fafafa}
#suDetail .su3-tbl .su3-tot td{font-weight:800;border-bottom:0;background:#f8fafc}
#suDetail .su3-kv{font-size:13px;border-collapse:collapse}
#suDetail .su3-kv th{text-align:left;font-weight:600;color:rgba(0,0,0,.55);padding:3px 16px 3px 0;white-space:nowrap;vertical-align:top}
#suDetail .su3-kv td{padding:3px 0}
#suDetail .su3-mrow{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;margin-top:5px;font-size:12px;color:rgba(0,0,0,.6)}
#suDetail .su3-mrow b{color:#111827}
#suDetail .su3-mtr{display:inline-flex;width:160px;height:8px;border-radius:999px;overflow:hidden;background:#eef2f6;flex:none}
#suDetail .su3-mtr i{display:block;height:100%}
#suDetail .su3-mtr .g{background:#059669}
#suDetail .su3-mtr .y{background:#f59e0b}
#suDetail .su3-mtr .b{background:#3b82f6}
#suDetail .su3-mtr .lb{background:#bfdbfe}
#suDetail .su3-mtr .l{background:#cbd5e1}
#suDetail .su3-mtr .n{background:#e5e7eb}
#suDetail .su3-mtr .r{background:#dc2626}
#suDetail .su3-tl{display:grid;gap:4px;margin-top:4px}
#suDetail .su3-tlrow{display:grid;grid-template-columns:120px minmax(0,1fr);gap:8px;align-items:center;min-height:24px}
#suDetail .su3-tln{font-size:12px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:flex;flex-direction:column;line-height:1.15}
#suDetail .su3-tln span{font-size:10.5px;font-weight:500;color:rgba(0,0,0,.5)}
#suDetail .su3-trk{position:relative;height:20px;background:#f1f5f9;border-radius:5px}
#suDetail .su3-bar{position:absolute;top:0;height:20px;border-radius:4px;color:#fff;font-size:10.5px;line-height:20px;padding:0 5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:3px}
#suDetail .su3-ov{background:repeating-linear-gradient(45deg,#f59e0b 0 4px,#fbbf24 4px 8px);color:#422006;font-weight:700}
#suDetail .su3-whole{background:#e2e8f0;color:#111827}
#suDetail .su3-off{position:absolute;top:-2px;width:3px;height:24px;background:#be123c;border-radius:2px}
#suDetail .su3-today{position:absolute;top:-3px;bottom:-3px;width:2px;background:#1f3a5f}
#suDetail .su3-axis{min-height:14px}
#suDetail .su3-axtrk{background:none;height:14px}
#suDetail .su3-axtrk span{position:absolute;top:0;font-size:10.5px;color:rgba(0,0,0,.5);white-space:nowrap;transform:translateX(-50%)}
#suDetail .su3-axtrk span:first-child{transform:none}
#suDetail .su3-axtrk span:last-child{transform:none}
@media(max-width:600px){#suDetail .su3-tlrow{grid-template-columns:80px minmax(0,1fr)}}
#suDetail .su3-fold > summary{cursor:pointer;font-size:13px;list-style:none;display:flex;flex-wrap:wrap;gap:2px 6px;align-items:baseline}
#suDetail .su3-fold > summary::-webkit-details-marker{display:none}
#suDetail .su3-fold > summary::before{content:"▸";color:rgba(0,0,0,.4);font-size:11px}
#suDetail .su3-fold[open] > summary::before{content:"▾"}
#suDetail .su3-fsum{font-size:12px;color:rgba(0,0,0,.55)}
#suDetail .su3-dq{margin-top:8px;background:#fef3c7;border:1px solid #fde68a;color:#78350f;border-radius:8px;padding:7px 10px;font-size:12.5px}
#suDetail .su3-dq .input{width:auto;padding:4px 8px}
#suDetail select.input{width:auto;max-width:min(100%,360px)}
#suDetail [data-crewall] select.input,#suDetail [data-pmtbl] select.input{padding:4px 8px;font-size:13px;height:32px}
#suDetail .su2-why-ask{margin-top:6px;font-size:12.5px;padding:6px 10px;border:1px dashed #fda4af;border-radius:8px;background:#fff7f8}
`;
  (function injectSu2() {
    if (document.getElementById("su2-css")) return;
    const el = document.createElement("style"); el.id = "su2-css"; el.textContent = SU2_CSS; document.head.appendChild(el);
  })();

  // 12/9: step details read "Wed 07/08/26", not 2026-07-08
  const isoTxt = (t) => (t ? String(t).replace(/\b(\d{4}-\d{2}-\d{2})\b/g, (x) => fmtD(x)) : t);
  function stripRow(j, s) {
    const p = headParts0(j, s);
    const tip = [isoTxt(s.detail), p.hint].filter(Boolean).join(" · ");
    return `<div class="su2-step${D && D.open === s.key ? " on" : ""}" data-step2="${s.key}" data-state="${s.state}">
      <button type="button" class="su2-lab" data-open2="${s.key}" title="${escapeHtml(tip || s.label)}" aria-expanded="${D && D.open === s.key}">${ICON[s.state] || ICON.todo}
        <span class="su2-tx"><span class="su2-t">${escapeHtml(s.label)}</span>${tip ? `<span class="su2-d">${escapeHtml(tip)}</span>` : ""}</span></button>
      <span class="su2-act">${p.actions}${s.comments ? `<button type="button" class="su2-c" data-cmt2="${s.key}" title="Comments on this step">${s.comments} 💬</button>` : ""}</span></div>`;
  }
  const stripCols = (j) => STAGES.map((sg) => `<div class="su2-col" data-stage="${sg}">
      <div class="su2-colh"><span>${sg}</span><b data-n>${stageCount(j, sg)}</b></div>
      <div data-links>${j.steps.filter((x) => x.stage === sg).map((x) => stripRow(j, x)).join("")}</div></div>`).join("");

  // 12/11 (owner, 7769): say why a job's money is read-only (books closed) and,
  // when it was closed out, let staff reopen it here with a note.
  async function booksBanner(j, box) {
    const el = box.querySelector("[data-booksbox]");
    let r;
    try { r = await api(`/closeout/job/${encodeURIComponent(j.project_qbo_id)}/forecast`); } catch { return; }
    if (!el?.isConnected || !r?.state?.closed) return;
    const pl = r.plans || {}, inn = pl.in || {}, out = pl.out || {};
    const sumIn = (inn.past_due || 0) + (inn.weeks || 0) + (inn.later || 0) + (pl.backlog_in || 0);
    const sumOut = (out.past_due || 0) + (out.weeks || 0) + (out.later || 0) + (pl.backlog_out || 0);
    const back = sumIn > 1 || sumOut > 1 ? ` Reopening brings back ${[sumIn > 1 ? `${money0(sumIn)} still to bill` : "", sumOut > 1 ? `${money0(sumOut)} still to pay (crew and expenses)` : ""].filter(Boolean).join(" and ")} into Cash Flow, Invoice & Pay Dates and Contractor Payments.` : "";
    const co = r.closed_out;
    el.innerHTML = co
      ? `<div class="su-offlist mt-3"><b>Books closed: this job is closed out</b>${co.by ? ` by ${escapeHtml(co.by)}` : ""}${co.at ? ` on ${new Date(`${co.at}Z`).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" })}` : ""}${co.note ? ` (“${escapeHtml(co.note)}”)` : ""}. Its schedules are read-only and its plans are out of Cash Flow.${back}
          <form class="flex flex-wrap gap-2 mt-2" data-reopen><input class="input text-sm flex-1" style="min-width:220px" name="note" maxlength="500" required placeholder="Why reopen? e.g. closed too early, still billing the last invoices">
          <button type="submit" class="btn-primary">Reopen this job</button><span class="text-xs self-center" data-rmsg></span></form></div>`
      : `<div class="su-offlist mt-3"><b>Books closed:</b> this job ended${r.state.last_day ? ` ${day(r.state.last_day)}` : ""}, before the app took over on ${day(r.cutover)}, so its schedules are read-only and out of Cash Flow. To work on it here, choose “Include in the cash forecast” for it on Project Closeout.${back}</div>`;
    el.querySelector("[data-reopen]")?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const f = ev.currentTarget, note = f.note.value.trim(), msg = f.querySelector("[data-rmsg]"), btn = f.querySelector("button");
      if (!note) return;
      btn.disabled = true; msg.textContent = "Reopening…";
      try {
        await api(`/closeout/job/${encodeURIComponent(j.project_qbo_id)}/reopen`, { method: "POST", body: JSON.stringify({ note }) });
        toast("Reopened: the books are open again");
        await reloadJob(j.key);
        const fresh = st.jobs.find((x) => x.key === j.key) || j;
        if (st.sel === j.key) renderDetailNew(fresh, box);
      } catch (er) { btn.disabled = false; msg.textContent = `Couldn't reopen: ${er?.message || er}`; }
    });
  }

  function renderDetailNew(j, box) {
    D = { j, newView: true, open: null, editor: null, billing: null };
    box.innerHTML = `<div class="su2-wrap">
      <button type="button" class="su-back" data-back>← All jobs</button>
      ${j.off_list ? `<div class="su-offlist">This job isn't on Setup's lists${j.life ? ` (status: ${escapeHtml(j.life.label)}${j.life.why ? `, ${escapeHtml(j.life.why)}` : ""})` : ""}. It opened here from a link so you can finish what the link was about.</div>` : ""}
      <section class="card p-4" data-head>
        <div class="flex flex-wrap items-start gap-3">
          <div class="min-w-0 flex-1">
            <div class="text-lg font-extrabold leading-tight">${escapeHtml(j.project_name || j.title)}</div>
            <div class="text-xs text-black/55 mt-0.5">${escapeHtml([j.title !== j.project_name ? j.title : null, j.dealer ? `Dealer: ${j.dealer}` : null, `Quote #${j.quote_number}`, j.won ? `Won ${day(j.won)}` : null, j.pipeline_status].filter(Boolean).join(" · "))}</div>
          </div>
          ${j.pending_n ? `<div class="text-right text-[11px] text-black/55">${j.pending_n} pending ${j.pending_n === 1 ? "estimate" : "estimates"} · ${money0(j.pending_total)}<div>not in the contract yet</div></div>` : ""}
        </div>
        <div class="su2-top mt-3" data-flags>
          ${j.life ? chip(`Status: ${j.life.label}`, LIFE[j.life.status] || C.quiet, "Worked out from the job: set up, started, ended, closed out") : ""}
          ${j.project_qbo_id ? `<button type="button" class="pd-btn" data-act="docs" title="The job's Documents folders (POs, drawings, offers, notes), over this page">📁 Documents<span data-docsn></span></button>` : ""}
          <button class="pd-btn" data-act="history" title="Estimates, POs, Job Schedule, crew pay and invoices on one page (read-only)">Job history</button>
          ${moreMenuHtml(j)}
          ${j.flags.map((f) => flagChip(f, C)).join(" ")}
        </div>
        <div data-parkbox>${parkStripHtml(j)}</div>
        <div data-booksbox></div>
        <div data-cancelbox style="display:none"></div>
        <div data-sphead><div class="text-xs text-black/45 mt-3">Loading the money…</div></div>
        <div class="su2-steps" data-steps>${stripCols(j)}</div>
        <details class="su-hcmt mt-3" data-pcomments>
          <summary><span class="su-hcmt-t">Comments <span data-pcount>${j.comments ? `(${j.comments})` : ""}</span></span><span class="su-hcmt-add">Add comment</span></summary>
          <div class="mt-2">${projectCommentsShell(j)}</div>
        </details>
      </section>
      <section class="card p-4" data-history hidden>
        <div class="flex items-center gap-2"><h3 class="su-h flex-1">Job history</h3>
          <button type="button" class="su-linkbtn" data-histclose>Close</button></div>
        <div class="mt-2" data-histbody></div>
      </section>
      <div data-why>${whyCompact(j)}</div>
      <div data-needs></div>
      ${sectionsHtml(j)}
      <div data-spmain></div>
    </div>`;

    box.querySelector("[data-back]")?.addEventListener("click", () => {
      st.open = false;
      root.classList.remove("su-open");
      document.querySelector(`.su-job[data-key="${CSS.escape(j.key)}"]`)?.scrollIntoView({ block: "center" });
    });
    box.querySelector("[data-act=docs]")?.addEventListener("click", () => openDocsOverlay(j.project_qbo_id, j.project_name || j.title));
    box.querySelector("[data-act=spview]")?.addEventListener("click", () => switchView(true));
    // 12/9 (#8): the Documents folders, with how many files are in them
    getDocs(j).then((files) => {
      const n = Array.isArray(files) ? files.length : Object.values(files || {}).reduce((t, v) => t + (Array.isArray(v) ? v.length : 0), 0);
      const el = box.querySelector("[data-docsn]");
      if (el && n) el.textContent = ` (${n})`;
    }).catch(() => {});
    wireMore(j, box);
    if (j.project_qbo_id) booksBanner(j, box);
    const hist = box.querySelector("[data-history]");
    box.querySelector("[data-act=history]")?.addEventListener("click", () => {
      hist.hidden = !hist.hidden;
      if (!hist.hidden) {
        const b = hist.querySelector("[data-histbody]");
        if (!b.dataset.loaded) { b.dataset.loaded = "1"; mountHistory(b, j.key); }
        hist.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
    hist?.querySelector("[data-histclose]")?.addEventListener("click", () => { hist.hidden = true; });

    // the panel: tiles in the header, the rest below
    const panel = box.querySelector("[data-spmain]");
    let moneyTimer = null;
    // 12/11: each Schedules step holds its part of the money schedule; the
    // elements outlive a folded step (the panel redraws into them)
    const mkSlot = () => { const el = document.createElement("div"); el.innerHTML = `<div class="text-xs text-black/45 py-2">Loading…</div>`; return el; };
    D.extra = {};
    D.slotEls = { inv: mkSlot(), crew: mkSlot(), exp: mkSlot() };
    D.pendEl = document.createElement("div");
    D.pendEl.className = "su-sub mt-3";
    D.pendEl.hidden = true;
    D.pendEl.innerHTML = `<h4 class="font-bold text-sm">Pending change orders</h4><div class="text-xs text-black/55 mt-0.5">Not in crew labor, days or totals until accepted. Plan one, or make an early offer anyway.</div><div data-pcp class="mt-2"></div>`;
    panel.hidden = true;
    mountSchedulePanel(panel, j.project_qbo_id, { parts: ["head", "needs", "money"], headSlot: box.querySelector("[data-sphead]"),
      slots: { needs: box.querySelector("[data-needs]"), ...D.slotEls },
      internalId: j.project_internal_id, oldView: () => switchView(true),
      onJump: (go) => jumpSection(go),
      onRender: (d) => { paintMeters(d); paintCrewsTile(d, j); },
      onChange: (kind) => {
        // an offer or "Set crew for all" in the panel: the editors and steps follow
        if (kind === "assign") { onAssignChange(D?.j || j, ["panel"]); return; }
        clearTimeout(moneyTimer); moneyTimer = setTimeout(() => reloadJob(j.key), 500);   // schedules: steps and flags follow
      } });

    // 12/10 (Ashley): each step is its own section, opened in place (stepcards)
    D.cards = bindStepCards(box, { onOpen: (key, body) => (SEC_BODY[key] || BODY[key] || (async (_j, b) => { b.innerHTML = ""; }))((D && D.j && D.j.key === j.key) ? D.j : j, body) });
    mountPendingCard(j);
    box.addEventListener("click", (e) => {
      const gt = e.target.closest("[data-grptoggle]");
      if (gt) { e.preventDefault(); setGroup(gt.closest("[data-grp]"), gt.getAttribute("aria-expanded") !== "true"); return; }
      const o = e.target.closest("[data-open2]");
      if (o) { e.preventDefault(); openStep(o.dataset.open2, true); return; }
      const c2 = e.target.closest("[data-cmt2]");
      if (c2) {
        e.preventDefault();
        openStep(c2.dataset.cmt2, true);
        box.querySelector(`.sc[data-sc="${c2.dataset.cmt2}"] > .sc-head [data-cmt]`)?.click();
        return;
      }
      const g = e.target.closest("[data-go2]");
      if (g) { panel._spJump?.(g.dataset.go2); return; }
      const a = e.target.closest("[data-jump]");     // "Why it came back" step buttons
      if (a) { e.preventDefault(); openStep(a.dataset.jump, true); }
    });
    wireMarks(j, box);
    wireComments(j, box);

    // open a step only when a link asked for it, or a crew offer waits for approval
    const linked = wantStep && j.key === want && j.steps.some((x) => x.key === wantStep) ? wantStep : null;
    wantStep = null;
    if (linked) openStep(linked, true);
    else if (j.offers_to_approve) setTimeout(() => jumpSection("tab:crew"), 900);
    // the first section with something to do is open; jump nowhere
  }

  // ── 12/11 (owner + Ashley, approved mock): three sections under the header ──
  //   QuickBooks   PO, project, estimates, first invoice
  //   Assignment   dates & packages, job details, PM, crew (who is on which dates)
  //   Schedules    invoices, crew pay (offers, crew bills, pending change orders),
  //                expenses: each step holds its part of the money schedule
  // A section is folded once every step in it is done; a step is open while it
  // needs something. The steps in the header's three cards jump to their step.
  const QB_KEYS = ["po", "qbo_project", "qbo_estimate", "first_invoice"];
  const AS_ORDER = ["dates", "details", "pm", "crew"];
  const GRP_T = { qb: "QuickBooks", as: "Assignment", sched: "Schedules" };
  const grpOf = (key) => (QB_KEYS.includes(key) ? "qb" : SCHED_STEPS.includes(key) ? "sched" : "as");
  const grpSteps = (j, kind) => {
    const ss = j.steps.filter((x) => grpOf(x.key) === kind);
    return kind === "as" ? ss.sort((a, b) => AS_ORDER.indexOf(a.key) - AS_ORDER.indexOf(b.key)) : ss;
  };
  const SLOT_OF = { invoice_schedule: "inv", crew_schedule: "crew", expense_schedule: "exp" };
  const STEP_OF_SLOT = { inv: "invoice_schedule", crew: "crew_schedule", exp: "expense_schedule" };
  const needsWork = (s) => s && (s.state === "todo" || s.state === "waiting" || s.state === "review");
  const doneish = (s) => s && (s.state === "done" || s.state === "not_needed" || s.state === "confirmed");
  function secParts(j, s) {
    const p = headParts(j, s);
    return { ...p, detail: isoTxt(s.detail), extra: (D && D.extra && D.extra[s.key]) || "" };
  }
  function grpHead(j, kind) {
    const ss = grpSteps(j, kind);
    const n = ss.filter(doneish).length, rev = ss.filter((x) => x.state === "review").length;
    const icon = rev ? STATE_ICON.review : n === ss.length ? STATE_ICON.done : STATE_ICON.todo;
    const sum = n === ss.length ? "All done · folded until you need it" : rev ? `${rev} to re-review` : `${ss.length - n} to do`;
    const what = { qb: "", as: "dates, job details, PM and crew", sched: "the money side: invoices, crew pay and offers, expenses" }[kind];
    return `<svg class="sc-chev" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M7 5l5 5-5 5" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>${icon}
      <span class="su3-gt">${GRP_T[kind]}</span><span class="su3-gn">${n}/${ss.length}</span><span class="su3-gs">${sum}${what && n !== ss.length ? ` · ${what}` : ""}</span>`;
  }
  function grpHtml(j, kind) {
    const ss = grpSteps(j, kind);
    const open = ss.some((x) => !doneish(x));
    return `<section class="card su3-grp${open ? " open" : ""}" data-grp="${kind}">
      <button type="button" class="su3-grph" data-grptoggle aria-expanded="${open}">${grpHead(j, kind)}</button>
      <div class="su3-grpb" data-grpbody${open ? "" : " hidden"}>${ss.map((x) => stepCardHtml({ ...secParts(j, x), open: needsWork(x) })).join("")}</div>
    </section>`;
  }
  function setGroup(el, on) {
    if (!el) return;
    el.classList.toggle("open", on);
    el.querySelector("[data-grptoggle]")?.setAttribute("aria-expanded", String(on));
    const b = el.querySelector("[data-grpbody]"); if (b) b.hidden = !on;
  }
  function sectionsHtml(j) {
    return `${grpHtml(j, "qb")}${grpHtml(j, "as")}${grpHtml(j, "sched")}`;
  }
  // pending change orders (plans, early offers) live in the Crew pay step
  function mountPendingCard(j) {
    return;   // 12/11: the Crew pay module shows pending change orders (crew pay, early offers)
    // eslint-disable-next-line no-unreachable
    if (!D || !D.pendEl || !j.project_qbo_id) return;
    const el = D.pendEl.querySelector("[data-pcp]");
    const show = () => { D.pendEl.hidden = !el.innerHTML.trim(); };
    Promise.resolve(mountPendingPlans(el, j.project_qbo_id, { mode: "estimate", openOffer: openEstimateOfferModal,
      onChange: () => onAssignChange(D?.j || j, ["pending"]) })).then(show).catch(() => {});
    new MutationObserver(show).observe(el, { childList: true });
  }
  function openStep(key, scroll = true) {
    const box = document.getElementById("suDetail");
    if (!box || !D || !D.cards) return;
    setGroup(box.querySelector(`[data-grp="${grpOf(key)}"]`), true);
    D.cards.open(key, { scroll });
    // the steps above may still be drawing (and growing): land on the step again
    if (scroll) {
      clearTimeout(D.scrollT);
      D.scrollT = setTimeout(() => {
        const c = box.querySelector(`.sc[data-sc="${CSS.escape(key)}"]`);
        if (!c) return;
        const r = c.getBoundingClientRect();
        if (r.top < 0 || r.top > innerHeight * 0.4) c.scrollIntoView({ block: "start" });
      }, 900);
    }
  }
  // "Needs a look" chips and the panel's jumps
  function jumpSection(go) {
    const box = document.getElementById("suDetail");
    if (!box || !D || !D.cards) return;
    const [k, id] = go.split(/:(.*)/s);
    if (k === "tab") { openStep(STEP_OF_SLOT[id] || "invoice_schedule", true); return; }
    if (STEP_OF_SLOT[k]) { openStep(STEP_OF_SLOT[k], false); return; }     // the panel flashes the row
    if (k === "est") { openStep("crew_schedule", false); box.querySelector("[data-spmain]")?._spJump?.(`crew:${id}`); return; }
    if (k === "pending") { openStep("crew_schedule", false); box.querySelector("[data-spmain]")?._spJump?.("crew:pending"); return; }
    openStep("dates", true);
  }
  // the step heads' meters, from the panel's data (it calls this after each draw)
  function paintMeters(d) {
    if (!D || !D.cards || !d) return;
    const box = document.getElementById("suDetail");
    const b = d.b || {}, est = b.estimates || {}, acc = est.accepted || [];
    const bar = (segs, tot) => `<span class="su3-mtr">${segs.filter((s) => s[0] > 0.5).map(([v, c, t]) => `<i class="${c}" style="width:${Math.min(100, (v / (tot || 1)) * 100)}%" title="${escapeHtml(t)}"></i>`).join("")}</span>`;
    const row = (h, txt) => `<div class="su3-mrow">${h}<span>${txt}</span></div>`;
    const LD = laborDaysOf(d.pk);
    D.extra.dates = row(LD.quoted ? bar([[Math.min(LD.planned, LD.quoted), "g", "scheduled"], [Math.max(0, LD.quoted - LD.planned), "l", "quoted, not scheduled"], [Math.max(0, LD.planned - LD.quoted), "r", "scheduled over the quote"]], Math.max(LD.planned, LD.quoted)) : "",
      `<b>${LD.anyPlan ? LD.planned : "—"} / ${LD.quoted || "—"} days</b> scheduled / quoted${LD.overage ? ` · +${LD.overage} overage` : ""}`);
    const tot = Number(est.contract_total) || 0, col = Number(est.collected) || 0, ar = Number(est.open_ar) || 0, left = Math.max(0, tot - col - ar);
    D.extra.invoice_schedule = acc.length ? row(bar([[col, "g", "collected"], [ar, "b", "sent, not paid"], [left, "l", "left to bill"]], tot),
      `${acc.length} estimate${acc.length === 1 ? "" : "s"} · <b>${money0(tot)}</b> · collected ${money0(col)} · sent A/R ${money0(ar)} · left ${money0(left)}`) : "";
    let lab = 0, hz = 0, accd = 0, sent = 0, none = 0;
    const cs = d.cpsSum;   // 12/11: the Crew pay module's own numbers (per-crew lines and offers)
    if (!cs) for (const a of acc) {
      const s = a.offer && a.offer.status;
      for (const i of (a.crew_installments || [])) {
        const amt = Number(i.amount) || 0;
        hz += Number(i.housing) || 0; lab += amt - (Number(i.housing) || 0);
        if (s === "accepted") accd += amt; else if (s === "sent" || s === "crew_accepted") sent += amt; else none += amt;
      }
    }
    let sched = lab + hz, paid = Number(b.crew && b.crew.paid_qbo) || 0;
    let pl = Math.min(paid, sched);
    const take = (v) => { const t = Math.min(v, pl); pl -= t; return v - t; };
    let a2 = take(accd), s2 = take(sent), n2 = take(none);
    // 12/11 (Ashley, 7769): paid over shows red. The module's `over` is paid past
    // a crew's own lines; a newer `paidTotal`/`overTotal`, if present, wins.
    let crewOver = 0;
    if (cs) {
      lab = cs.labor; hz = cs.housing; sched = cs.total; a2 = cs.accepted; s2 = cs.waiting; n2 = cs.notOffered;
      paid = Number(cs.paidTotal ?? cs.paidAll ?? cs.paid) || 0;   // paidAll: everything the crews were paid
      crewOver = Number(cs.over) || 0;
    }
    const overAll = Math.max(0, paid - sched, cs ? crewOver : 0);   // the module's `over` is the job's paid-over total
    // the over segment keeps a visible width (a few % of a big job is a sliver)
    const overSeg = overAll > 0.5 ? Math.max(overAll, Math.max(sched, paid) * 0.04) : 0;
    // 12/18 (Ashley): bills entered in QuickBooks but not paid yet, apart from paid
    const billedNP = Math.min(Number(cs && cs.billed) || 0, Math.min(paid, sched));
    D.extra.crew_schedule = sched > 0.5 || paid > 0.5 ? row(bar([[Math.min(paid, sched) - billedNP - (overSeg - overAll), "g", "paid in QuickBooks"], [billedNP, "y", "bill entered in QuickBooks, not paid yet"], [a2, "b", "accepted, not paid"], [s2, "lb", "offered, no answer"], [n2, "n", "not offered yet"], [overSeg, "r", `paid over the schedule by ${money0(overAll)}`]], Math.max(sched, paid)),
      `${money0(lab)} labor${hz ? ` + ${money0(hz)} housing` : ""} · paid ${money0(paid - (Number(cs && cs.billed) || 0))}${Number(cs && cs.billed) > 0.5 ? ` · <b style="color:#b45309">${money0(cs.billed)} billed, not paid yet</b>` : ""}${overAll > 0.5 ? ` · <b style="color:#be123c">paid over by ${money0(overAll)}</b>` : (crewOver > 0.5 ? ` · <b style="color:#b45309">${money0(crewOver)} paid past a crew's own payments</b>` : "")}${a2 > 0.5 ? ` · accepted ${money0(a2)}` : ""}${s2 > 0.5 ? ` · waiting ${money0(s2)}` : ""}${n2 > 0.5 ? ` · not offered ${money0(n2)}` : ""}${cs && cs.offersWaiting ? ` · <b style="color:#92400e">${cs.offersWaiting} offer${cs.offersWaiting === 1 ? "" : "s"} waiting for an answer</b>` : ""}${cs && cs.crewAccepted ? ` · <b style="color:#be123c">${cs.crewAccepted} to approve</b>` : ""}`) : "";
    const cats = (b.expenses && b.expenses.by_category) || [];
    const planned = cats.reduce((s, c) => s + (c.weekly || []).reduce((x, w) => x + (Number(w.amount) || 0), 0), 0);
    const actual = cats.reduce((s, c) => s + (Number(c.actual) || 0), 0);
    // 12/28 (owner): against the accepted estimates, like Cash Flow
    const estAll = cats.reduce((s, c) => s + (Number(c.estimated) || 0), 0), base = estAll || planned;
    D.extra.expense_schedule = base > 0.5 || actual > 0.5 ? row(bar([[Math.min(actual, base), "g", "spent"], [Math.max(0, base - actual), "l", "estimated, not spent"], [Math.max(0, actual - base), "r", "over the estimate"]], Math.max(base, actual)),
      `estimate <b>${money0(estAll)}</b> · scheduled ${money0(planned)} · actual ${money0(actual)}`) : "";
    for (const k of ["dates", ...SCHED_STEPS]) { const s = D.j.steps.find((x) => x.key === k); if (s) D.cards.setHead(k, secParts(D.j, s)); }
    if (box) wireMarks(D.j, box);
  }
  // 12/11 (mock): the timeline. One lane per package with a bar per date range
  // (labels inside), days-off ticks, the overage hatched after the job's last day,
  // a "Whole job" lane and a date axis (weekly ticks, monthly on long jobs).
  // 12/11 (Ashley): a "Crews" tile in the head: the crew companies on the job
  // (on its date ranges, or paid on an accepted estimate's crew pay lines).
  // The head belongs to the schedule panel, so the tile is added after each draw.
  function paintCrewsTile(d, j) {
    const head = document.querySelector("#suDetail [data-sphead] .sp-tiles");
    if (!head || !D || !D.j || D.j.key !== j.key) return;
    const gen = String(d && d.gen || 0);
    const draw = () => {
      const t = head.querySelector("[data-su-crews]") || head.appendChild(Object.assign(document.createElement("div"), { className: "sp-tile" }));
      t.setAttribute("data-su-crews", "");
      const cr = D.crews;
      if (!cr) { t.innerHTML = `<div class="l">Crews</div><div class="v">…</div>`; return; }
      const names = cr.names;
      t.title = names.length ? `Crew companies on this job: ${names.join(", ")}` : "No crew company on this job's dates or crew pay yet";
      t.innerHTML = `<div class="l">Crews</div><div class="v">${names.length || "—"}</div><div class="c" style="max-width:210px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${names.length ? escapeHtml(names.join(", ")) : "none assigned yet"}</div>`;
    };
    draw();
    if (D.crewsGen === gen) return;
    D.crewsGen = gen;
    api(`/crew-lines/project/${encodeURIComponent(j.project_qbo_id)}`).then((cl) => {
      if (!D || !D.j || D.j.key !== j.key) return;
      const by = new Map();
      for (const e of (cl && cl.estimates) || []) {
        if (e.counted === false || e.status === "rejected" || e.status === "pending") continue;
        for (const r of e.ranges || []) for (const c of r.crews || []) if (c.company_id) by.set(String(c.company_id), c.name || `Crew ${c.company_id}`);
        for (const l of e.lines || []) if (l.crew_id && (Number(l.amount) || 0) > 0) by.set(String(l.crew_id), l.crew_name || `Crew ${l.crew_id}`);
      }
      D.crews = { names: [...by.values()].sort((a, b) => a.localeCompare(b)) };
      draw();
    }).catch(() => { D.crews = { names: [] }; draw(); });
  }
  async function loadPkgSum(j, el) {
    if (!el || !j.project_qbo_id) return;
    let pk, bn;
    try { [pk, bn] = await Promise.all([api(`/packages/${encodeURIComponent(j.project_qbo_id)}`), getBundle(j, true)]); }
    catch (_) { el.innerHTML = ""; return; }
    const pkgs = (pk && pk.packages) || [];
    const tl = pk.timeline || {};
    const lines = ((bn && bn.schedule_items) || []).filter((x) => x.start_date && x.end_date && x.status !== "canceled");
    if (!tl.start || !lines.length) { el.innerHTML = `<div class="text-xs text-black/50">No dates yet: the timeline draws once a package has a date range.</div>`; return; }
    const iso = (v) => String(v).slice(0, 10);
    const T = (v) => { const [y, m, d] = iso(v).split("-").map(Number); return Date.UTC(y, m - 1, d) / 864e5; };
    const D2 = (n) => new Date(n * 864e5).toISOString().slice(0, 10);
    const ov = Number(tl.overage_days) || 0;
    const t0 = Math.min(...lines.map((x) => T(x.start_date)));
    const t1 = Math.max(T(tl.end) + ov, ...lines.map((x) => T(x.end_date)));
    const N = t1 - t0 + 1;
    const pct = (n) => `${(n / N) * 100}%`;
    const md = (n) => { const x = new Date(n * 864e5); return `${x.getUTCMonth() + 1}/${x.getUTCDate()}`; };
    const nwOf = (v) => { if (typeof v === "string") { try { return JSON.parse(v); } catch (_) { return null; } } return v; };
    const lastLine = lines.find((x) => String(x.id) === String(tl.last_line_id));
    const COLORS = ["#4f7f61", "#0e7490", "#7c5e10", "#6b21a8", "#9a3412"];
    const lane = (name, inner, sub) => `<div class="su3-tlrow"><div class="su3-tln" title="${escapeHtml(name)}">${escapeHtml(name)}${sub ? `<span>${sub}</span>` : ""}</div><div class="su3-trk">${inner}</div></div>`;
    let offTotal = 0;
    const lanes = pkgs.filter((p) => lines.some((x) => x.package_id === p.id)).map((p, i) => {
      const mine = lines.filter((x) => x.package_id === p.id).sort((a, b) => T(a.start_date) - T(b.start_date));
      const col = COLORS[i % COLORS.length];
      const bars = mine.map((x) => {
        const a = T(x.start_date), b = T(x.end_date), w = b - a + 1;
        const nw = nwOf(x.non_working) || {};
        let days = 0;
        const ticks = [];
        for (let n = a; n <= b; n++) {
          const ds = D2(n), dow = new Date(n * 864e5).getUTCDay();
          const off = (nw.dates || []).includes(ds) || (nw.weekends_off && (dow === 0 || dow === 6));
          if (off) { if ((nw.dates || []).includes(ds)) ticks.push(n); } else days++;
        }
        offTotal += (w - days);
        const lab = w / N > 0.22 ? `${md(a)} – ${md(b)} · ${days} day${days === 1 ? "" : "s"}` : w / N > 0.09 ? `${md(a)}–${md(b)}` : "";
        return `<span class="su3-bar" style="left:${pct(a - t0)};width:${pct(w)};background:${col}" title="${escapeHtml(`${p.name}: ${fmtD(iso(x.start_date))} – ${fmtD(iso(x.end_date))}, ${days} day${days === 1 ? "" : "s"}${nw.weekends_off ? " (weekends off)" : ""}`)}">${lab}</span>`
          + ticks.map((n) => `<span class="su3-off" style="left:calc(${pct(n - t0 + 0.5)} - 1px)" title="Day off ${md(n)}"></span>`).join("");
      }).join("");
      const ovBar = ov && lastLine && lastLine.package_id === p.id
        ? `<span class="su3-bar su3-ov" style="left:${pct(T(tl.end) + 1 - t0)};width:${pct(ov)}" title="${ov} overage day${ov === 1 ? "" : "s"} past the scheduled end">+${ov}</span>` : "";
      return lane(p.name, bars + ovBar, p.counted === false ? "pending" : `${p.planned_days ?? "—"}${p.quoted_days != null ? ` / ${p.quoted_days}` : ""} days`);
    }).join("");
    const LD = laborDaysOf(pk);
    const brk = (tl.breaks || []).map((b) => `${md(T(b.from))}–${md(T(b.to))}`);
    const whole = `<span class="su3-bar su3-whole" style="left:0;width:100%">${escapeHtml(`${fmtD(tl.start)} – ${fmtD(tl.finish || tl.end)} · ${LD.planned} days scheduled${ov ? ` + ${ov} overage` : ""}${LD.quoted ? ` · ${LD.quoted} quoted` : ""}${brk.length ? ` · no work ${brk.join(", ")}` : ""}${offTotal ? ` · ${offTotal} day${offTotal === 1 ? "" : "s"} off` : ""}`)}</span>`;
    // axis: a tick every week (Mondays), or the 1st of each month on long jobs
    const ticks = [];
    if (N <= 75) { for (let n = t0; n <= t1; n++) if (new Date(n * 864e5).getUTCDay() === 1) ticks.push([n, md(n)]); }
    else {
      const step = N > 400 ? 3 : 1;
      for (let n = t0; n <= t1; n++) { const x = new Date(n * 864e5); if (x.getUTCDate() === 1 && x.getUTCMonth() % step === 0) ticks.push([n, x.toLocaleDateString([], { month: "short", year: x.getUTCMonth() === 0 ? "2-digit" : undefined, timeZone: "UTC" })]); }
    }
    const today = T(new Date().toLocaleDateString("en-CA"));
    const todayMk = today >= t0 && today <= t1 ? `<span class="su3-today" style="left:${pct(today - t0 + 0.5)}" title="Today"></span>` : "";
    el.innerHTML = `<div class="su3-tl">
      ${lanes}
      ${lane("Whole job", whole + todayMk)}
      <div class="su3-tlrow su3-axis"><div></div><div class="su3-trk su3-axtrk"><span style="left:0">${md(t0)}</span>${ticks.filter(([n]) => (n - t0) / N > 0.06 && (t1 - n) / N > 0.06).map(([n, l]) => `<span style="left:${pct(n - t0)}">${escapeHtml(l)}</span>`).join("")}<span style="right:0;left:auto">${md(t1)}</span></div></div>
    </div>`;
  }
  // [1] estimates into packages: contract, contract labor, quoted days and how
  const HOW = {
    estimate: () => "on the estimate",
    rate_away: (e) => `${money0(e.contract_labor)} ÷ $1,600 out of town`,
    rate_local: (e) => `${money0(e.contract_labor)} ÷ $1,400 local`,
    no_labor: () => "materials only: no crew needed",
  };
  async function paintEstPk(j, el) {
    if (!el || !j.project_qbo_id) return;
    let pk;
    try { pk = await api(`/packages/${encodeURIComponent(j.project_qbo_id)}`); } catch (e) { el.innerHTML = `<div class="text-xs text-rose-700">Couldn't load the estimates: ${escapeHtml(e?.message || e)}</div>`; return; }
    const ests = (pk.estimates || []).filter((e) => e.accepted || e.status === "Pending")
      .sort((a, b) => (b.accepted - a.accepted) || (a.change_order - b.change_order) || String(a.doc_number).localeCompare(String(b.doc_number), undefined, { numeric: true }));
    if (!ests.length) { el.innerHTML = `<div class="text-xs text-black/50">No accepted or pending estimates yet.</div>`; return; }
    const pkgs = pk.packages || [];
    const acc = ests.filter((e) => e.accepted);
    const qd = (e) => (e.quoted_days != null ? Number(e.quoted_days) : null);
    const n1 = (v) => (v == null ? "—" : String(Math.round(v * 10) / 10));
    el.innerHTML = `<div class="overflow-x-auto"><table class="su3-tbl"><thead><tr><th>Estimate</th><th>Status</th><th class="n">Contract</th><th class="n">Contract labor</th><th class="n">Quoted days</th><th>How</th><th>Package</th></tr></thead><tbody>
      ${ests.map((e) => `<tr class="${e.accepted ? "" : "su3-pend-row"}">
        <td><button type="button" class="su-linkbtn font-bold" data-est-pane="${escapeHtml(e.qbo_id)}">#${escapeHtml(e.doc_number)}</button> <span class="text-black/55">${e.change_order ? "Change order" : "Original"}</span></td>
        <td>${chip(e.status || "", e.accepted ? C.good : C.warn)}</td>
        <td class="n">${money0(e.total)}</td><td class="n">${e.contract_labor != null ? money0(e.contract_labor) : "—"}</td>
        <td class="n">${e.accepted ? n1(qd(e)) : qd(e) != null ? `(${n1(qd(e))})` : "—"}</td>
        <td class="text-black/60">${e.quoted_how && HOW[e.quoted_how] ? HOW[e.quoted_how](e) : "no labor on the estimate"}${e.accepted ? "" : " · not counted until accepted"}</td>
        <td><select class="input text-xs" style="width:auto;padding:3px 6px;min-width:130px" data-estpkg="${escapeHtml(e.qbo_id)}">
          ${pkgs.map((p) => `<option value="${p.id}"${p.id === e.package_id ? " selected" : ""}>${escapeHtml(p.name)}</option>`).join("")}
          ${e.package_id == null ? `<option value="" selected>Not packaged</option>` : ""}<option value="new">+ New package</option></select>
          ${e.accepted && e.placed === false && e.package_id != null ? `<div class="mt-1 text-[11.5px]" style="color:#92400e">New since setup: same dates as this package? <button type="button" class="su-linkbtn font-bold" data-estkeep="${escapeHtml(e.qbo_id)}" data-pkid="${escapeHtml(String(e.package_id))}">Keep it here</button> or pick another package above.</div>` : ""}</td></tr>`).join("")}
      <tr class="su3-tot"><td colspan="2">Quoted (accepted)</td><td class="n">${money0(acc.reduce((s, e) => s + (Number(e.total) || 0), 0))}</td>
        <td class="n">${money0(acc.reduce((s, e) => s + (Number(e.contract_labor) || 0), 0))}</td><td class="n">${n1(acc.reduce((s, e) => s + (qd(e) || 0), 0))}</td><td colspan="2"></td></tr>
      </tbody></table></div>`;
    // 12/15 (#60, 7593): an estimate that arrived after setup asks where it belongs;
    // the old "Keep here" button wasn't on this table, so the Dates step stayed To do
    el.querySelectorAll("[data-estkeep]").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true;
      try {
        await api(`/packages/${encodeURIComponent(j.project_qbo_id)}/estimate/${encodeURIComponent(b.dataset.estkeep)}/package`, { method: "POST", body: JSON.stringify({ package_id: Number(b.dataset.pkid) }) });
        paintEstPk(D?.j || j, el);
        onAssignChange(D?.j || j, ["estpk"]);
      } catch (e) { b.disabled = false; toast(`Couldn't save it: ${e?.message || e}`); }
    }));
    el.querySelectorAll("[data-estpkg]").forEach((s) => s.addEventListener("change", async () => {
      if (!s.value) return;
      s.disabled = true;
      try {
        await api(`/packages/${encodeURIComponent(j.project_qbo_id)}/estimate/${encodeURIComponent(s.dataset.estpkg)}/package`, { method: "POST", body: JSON.stringify({ package_id: s.value }) });
        paintEstPk(D?.j || j, el);
        onAssignChange(D?.j || j, ["estpk"]);
      } catch (e) { s.disabled = false; toast(`Couldn't move it: ${e?.message || e}`); }
    }));
  }
  // the assignment bundle (PMs, crew companies, schedule lines), once per open job
  const getBundle = (j, fresh) => {
    if (!D) return Promise.resolve(null);
    if (fresh || !D.bundleP) D.bundleP = api(`/assignment/bundle?qbo_customer_id=${encodeURIComponent(j.project_internal_id)}`).catch(() => null);
    return D.bundleP;
  };
  const pmLabel = (pm) => (pm ? (`${pm.first_name || ""} ${pm.last_name || ""}`.trim() || pm.email || `PM ${pm.id}`) : "");
  const spanTxt = (p) => ((p.spans || []).length ? p.spans.map((x) => `${fmtD(x.start)} – ${fmtD(x.end)}`).join("<br>") : p.start ? `${fmtD(p.start)} – ${fmtD(p.end)}` : "no dates yet");
  async function paintPmTable(j, el) {
    if (!el || !j.project_qbo_id) return;
    const [pk, bn] = await Promise.all([api(`/packages/${encodeURIComponent(j.project_qbo_id)}`).catch(() => null), getBundle(j)]);
    if (!pk) { el.innerHTML = `<div class="text-xs text-rose-700">Couldn't load the estimates.</div>`; return; }
    const pms = (bn && bn.project_managers) || [];
    const ests = (pk.estimates || []).filter((e) => e.accepted || e.status === "Pending");
    const ids = [...new Set(ests.filter((e) => e.accepted).map((e) => String(e.pm_id || "")))];
    const allOne = ids.length === 1 && ids[0] ? ids[0] : "";
    const opt = (cur) => `<option value="">${cur ? "No PM" : "Pick a PM…"}</option>${pms.map((p) => `<option value="${p.id}"${String(p.id) === String(cur || "") ? " selected" : ""}>${escapeHtml(pmLabel(p))}</option>`).join("")}`;
    const rows = [];
    for (const p of pk.packages || []) {
      const mine = ests.filter((e) => e.package_id === p.id);
      mine.forEach((e, i) => rows.push(`<tr class="${e.accepted ? "" : "su3-pend-row"}">
        ${i === 0 ? `<td rowspan="${mine.length}" class="font-bold">${escapeHtml(p.name)}</td>` : ""}
        <td><button type="button" class="su-linkbtn font-bold" data-est-pane="${escapeHtml(e.qbo_id)}">#${escapeHtml(e.doc_number)}</button>${e.accepted ? "" : ` <span class="text-black/50">pending</span>`}</td>
        <td class="n">${money0(e.total)}</td>
        ${i === 0 ? `<td rowspan="${mine.length}" class="text-black/65" style="white-space:nowrap">${spanTxt(p)}</td>` : ""}
        <td><select class="input text-xs" style="width:auto;padding:3px 6px;min-width:150px" data-pmest="${escapeHtml(e.qbo_id)}">${opt(e.pm_id)}</select></td></tr>`));
    }
    el.innerHTML = `<div class="flex flex-wrap items-center gap-2"><b class="text-sm">PM for every estimate</b>
        <select class="input text-sm" style="width:auto;min-width:170px" data-pmall>${opt(allOne)}</select>
        <button type="button" class="pd-btn" data-pmallgo>Set for all</button>
        <span class="text-xs text-black/50">A new change order joins its package and takes that package's PM.</span></div>
      <div class="overflow-x-auto mt-2"><table class="su3-tbl"><thead><tr><th>Package</th><th>Estimate</th><th class="n">Value</th><th>Dates</th><th>PM</th></tr></thead><tbody>${rows.join("") || `<tr><td colspan="5" class="text-black/50">No estimates yet.</td></tr>`}</tbody></table></div>`;
    const save = async (pmId, estimates, ctl) => {
      ctl.disabled = true;
      try {
        await api(`/packages/${encodeURIComponent(j.project_qbo_id)}/pm`, { method: "POST", body: JSON.stringify({ pm_id: pmId ? Number(pmId) : null, estimates }) });
        paintPmTable(D?.j || j, el);
        onAssignChange(D?.j || j, ["pmtbl"]);
      } catch (e) { ctl.disabled = false; toast(`Couldn't save the PM: ${e?.message || e}`); }
    };
    el.querySelector("[data-pmallgo]").addEventListener("click", (ev) => {
      const v = el.querySelector("[data-pmall]").value;
      if (!v) { toast("Pick a PM first."); return; }
      save(v, null, ev.currentTarget);
    });
    el.querySelectorAll("[data-pmest]").forEach((s) => s.addEventListener("change", () => save(s.value, [s.dataset.pmest], s)));
  }
  // "Crew for every estimate": company + lead + slot on every dated range
  async function paintCrewAll(j, el) {
    if (!el || !j.project_internal_id) return;
    const bn = await getBundle(j);
    const cos = (bn && bn.companies) || [];
    if (!cos.length) { el.innerHTML = ""; return; }
    el.innerHTML = `<div class="flex flex-wrap items-center gap-2"><b class="text-sm">Crew for every estimate</b>
        <select class="input text-sm" style="width:auto;min-width:180px" data-caco><option value="">Pick a crew…</option>${cos.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join("")}</select>
        <select class="input text-sm" style="width:auto;min-width:140px" data-calead disabled><option value="">Lead TBD</option></select>
        <select class="input text-sm" style="width:auto;min-width:100px" data-caslot disabled><option value="">Slot…</option></select>
        <button type="button" class="pd-btn" data-cago>Set for all</button></div>
      <div class="text-xs text-black/50 mt-1">Puts this crew on every date range and makes it the crew paid for every accepted estimate with dates. A package without dates is skipped.</div>`;
    const co = el.querySelector("[data-caco]"), ld = el.querySelector("[data-calead]"), sl = el.querySelector("[data-caslot]");
    co.addEventListener("change", () => {
      const c = cos.find((x) => String(x.id) === co.value);
      ld.disabled = sl.disabled = !c;
      ld.innerHTML = `<option value="">Lead TBD</option>${((c && c.leads) || []).map((l) => `<option value="${l.id}">${escapeHtml(l.name)}</option>`).join("")}`;
      sl.innerHTML = `<option value="">Slot…</option>${c && c.code ? [1, 2, 3].map((n) => `<option>${escapeHtml(c.code)}${n}</option>`).join("") : ""}`;
    });
    el.querySelector("[data-cago]").addEventListener("click", async (ev) => {
      const b = ev.currentTarget;
      if (!co.value) { toast("Pick a crew company first."); return; }
      b.disabled = true;
      try {
        const r = await api(`/packages/${encodeURIComponent(j.project_qbo_id)}/crew`, { method: "POST", body: JSON.stringify({ crew_id: Number(co.value) }) });
        // the lead and slot go on each dated range that now carries the company
        if (ld.value || sl.value) {
          const fresh = await getBundle(j, true);
          for (const it of ((fresh && fresh.schedule_items) || []).filter((x) => x.start_date && x.status !== "canceled")) {
            const crews = (it.active_work_crews || []).map((x) => toDraftEntry(fresh, x));
            const hit = crews.find((x) => String(x.company_id) === co.value);
            if (!hit) continue;
            hit.lead_crew_id = ld.value ? Number(ld.value) : hit.lead_crew_id;
            hit.slot_code = sl.value || hit.slot_code;
            const iso = (x) => (x ? String(x).slice(0, 10) : null);
            const pmIds = (it.active_project_managers || []).map((a) => Number(a.project_manager_id));
            await api("/assignment/save", { method: "POST", body: JSON.stringify({
              schedule_item_id: it.id, qbo_customer_id: Number(j.project_internal_id), status: it.status || "not_started",
              start_date: iso(it.start_date), end_date: iso(it.end_date), wire_guidance: it.wire_guidance ? 1 : 0,
              travel_days: Number(it.travel_days) || 0, overage_days: Number(it.overage_days) || 0,
              equipment_type: it.equipment_type || null, notes: it.notes || null, non_working: it.non_working || null,
              project_manager_ids: pmIds,
              primary_project_manager_id: (it.active_project_managers || []).find((a) => a.is_primary)?.project_manager_id || (pmIds[0] || null),
              ...crewFieldsFor(fresh, crews) }) });
          }
        }
        if (r && r.skipped && r.skipped.length) toast(`Skipped (no dates yet): ${r.skipped.map((s) => `#${s}`).join(", ")}`);
        if (r && r.crew_note) toast(r.crew_note, null, 12000);
        b.disabled = false;
        getBundle(j, true);
        onAssignChange(D?.j || j, ["crewall"]);
      } catch (e) { b.disabled = false; toast(`Couldn't set the crew: ${e?.message || e}`); }
    });
  }
  const SCHED_INTRO = {
    invoice_schedule: "One section per estimate: dates, amounts, a status pill and the QuickBooks invoice that billed it. Type in any date, amount or label: it saves when you leave the field. Check it, then press “Mark reviewed”.",
    crew_schedule: "By crew company at the top, then each estimate's crew payments (edit in place) and its offer. The QuickBooks crew bills are at the bottom, by crew company. Check it, then press “Mark reviewed”.",
    expense_schedule: "One section per expense type: the planned rows (edit in place) and, folded, what QuickBooks has. Check it, then press “Mark reviewed”.",
  };
  const SEC_BODY = {
    dates: async (j, body) => {
      body.innerHTML = `<div class="text-xs text-black/55">Work top to bottom: put each estimate in a package, give each package its dates, add overage if needed, then check the timeline. Weekends count as labor days unless you mark them off. Pending estimates aren't counted.${j.target_start ? ` The quote targeted ${day(j.target_start)} to ${day(j.target_end)}.` : ""}</div>
        <div class="su3-h"><span class="su3-n">1</span>Estimates into packages</div><div data-estpk><div class="text-xs text-black/45">Loading…</div></div>
        <div class="su3-h"><span class="su3-n">2</span>Package dates, days off and overage</div>
        <div class="text-xs text-black/55">Change a date and it saves. A break in the work is another date range. A moved date asks why, inside its package.</div>
        <div data-part></div>
        <div data-dchanges class="mt-2"></div>
        <div class="su3-h"><span class="su3-n">3</span>Timeline</div><div data-pkgsum></div>`;
      paintEstPk(j, body.querySelector("[data-estpk]"));
      loadPkgSum(j, body.querySelector("[data-pkgsum]"));
      if (j.project_qbo_id) loadDateChanges(j, body.querySelector("[data-dchanges]"));
      // 12/11 compact: one block per package; each package's "why did it move?" goes inside it
      mountEditor(j, body.querySelector("[data-part]"), ["dates"], "", { noEstTable: true, noStrip: true, compact: true, afterMount: () => paintDchg() });
    },
    pm: async (j, body) => {
      // 12/11: availability folded, with a one-line summary of the assigned PM
      body.innerHTML = `<details class="su-sub su3-fold"><summary><b>PM availability</b><span data-rangetitle></span> <span data-pmsum class="su3-fsum"></span></summary>
          <div class="text-xs text-black/55 mt-1">Each PM's running and upcoming jobs and how many overlap these dates. Click a PM for their jobs on a timeline.</div>
          <div data-ranges></div><div data-pms class="text-xs text-black/45 mt-2">Loading…</div></details>
        <div class="su-sub mt-3" data-pmtbl><div class="text-xs text-black/45">Loading…</div></div>`;
      mountAvail(j, body);
      paintPmTable(j, body.querySelector("[data-pmtbl]"));
    },
    crew: async (j, body) => {
      const diffs = j.crew_diffs || [];
      body.innerHTML = `${diffs.length ? `<div class="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 mb-2 text-xs text-amber-900"><b>Crew paid differs.</b> ${diffs.map((x) => escapeHtml(x)).join(" · ")}. Check which crew is right before sending the next offer; the Job Schedule is reference only.</div>` : ""}
        <details class="su-sub su3-fold"><summary><b>Crew availability</b><span data-rangetitle></span> <span data-crewsum class="su3-fsum">${j.start ? "" : "· set the dates first"}</span></summary>
          <div class="text-xs text-black/55 mt-1">${j.start ? "This job's crews first. Pick a date range. Click a crew to see each day and what they're booked on. This job's own bookings don't count." : ""}</div>
          <div data-ranges></div><div data-avail class="text-xs text-black/45 mt-1.5">${j.start ? "Loading…" : "Set the dates first to see which crews are free."}</div></details>
        <div class="su-sub mt-3" data-crewall></div>
        <div class="su-sub mt-3"><h4 class="font-bold text-sm">Crews on site, per date range</h4>
          <div data-part class="mt-1"></div></div>`;
      if (j.start) mountAvail(j, body);
      paintCrewAll(j, body.querySelector("[data-crewall]"));
      mountEditor(j, body.querySelector("[data-part]"), ["crew"], "Crews are put on dates, more than one where they share a range. Who is paid, and how much, is set in Schedules › Crew pay.", { noEstTable: true, noStrip: true, compact: true });
    },
    invoice_schedule: (j, body) => schedBody(j, body, "invoice_schedule"),
    crew_schedule: (j, body) => schedBody(j, body, "crew_schedule"),
    expense_schedule: (j, body) => schedBody(j, body, "expense_schedule"),
  };
  SEC_BODY.details = (j, body) => BODY2.details(j, body);
  // a Schedules step holds its part of the money schedule (the panel draws it there)
  function schedBody(j, body, key) {
    body.innerHTML = `<div class="text-xs text-black/55 mb-2">${SCHED_INTRO[key]}</div>`;
    const el = D && D.slotEls && D.slotEls[SLOT_OF[key]];
    if (el) body.appendChild(el);
    // (pending change orders: their crew pay and early offers are in the Crew pay module)
  }
  // the step-by-step editors (assignment panel), one part each
  function mountEditor(j, slot, show, intro, extra) {
    if (!slot) return;
    slot.dataset.ap = "1";
    if (extra) slot._apExtra = extra;
    mountPart(j, slot, show, intro);
  }
  function refreshNew(row) {
    const box = document.getElementById("suDetail");
    if (!box) return;
    const steps = box.querySelector("[data-steps]");
    if (steps) steps.innerHTML = stripCols(row);
    if (D && D.cards) for (const s of row.steps) D.cards.setHead(s.key, secParts(row, s));
    for (const k of ["qb", "as", "sched"]) { const h = box.querySelector(`[data-grp="${k}"] [data-grptoggle]`); if (h) h.innerHTML = grpHead(row, k); }
    wireMarks(row, box);
    const why = box.querySelector("[data-why]");
    if (why) why.innerHTML = whyCompact(row);
    const pn = box.querySelector("[data-pcomments] [data-pcount]");
    if (pn) pn.textContent = row.comments ? `(${row.comments})` : "";
    const fl = box.querySelector("[data-flags]");
    if (fl) {
      fl.querySelectorAll(".inline-flex").forEach((c) => c.remove());
      fl.insertAdjacentHTML("afterbegin", row.life ? chip(`Status: ${row.life.label}`, LIFE[row.life.status] || C.quiet) : "");
      fl.insertAdjacentHTML("beforeend", row.flags.map((f) => flagChip(f, C)).join(" "));
    }
    const pb = box.querySelector("[data-parkbox]");
    if (pb) pb.innerHTML = parkStripHtml(row);
  }

  // Section bodies kept from the 12/8 drawers: Job details and the three schedules.
  const BODY2 = {
    // 12/9 (owner #10): wire guidance, travel, days off and equipment are edited
    // right here (the same editor as each package's "Dates, ranges & details").
    details: async (j, body) => {
      // 12/11 compact: one row per date range; the PO / estimate hints right under each package
      const intro = "Wire guidance, travel and equipment for each date range (its estimates share them). Changes save as you go; then press “Mark checked”.";
      body.innerHTML = `<div data-part></div>`;
      const slot = body.querySelector("[data-part]");
      if (!j.project_internal_id) slot.innerHTML = `<div class="text-xs text-black/50">Opens once the project is in QuickBooks.</div>`;
      else {
        slot.classList.add("su-embed");
        slot._apPart = { show: ["details", "notes"], intro };     // another card's change remounts it
        const sp = document.querySelector("#suDetail [data-spmain]")?._spData;    // what the panel already loaded
        // a save here refreshes the panel's copy too (its Dates editor shows the same fields)
        const onSaved = () => onAssignChange(j, ["details"]);    // the money panel reloads from there
        if (D) D.hintsP = null;     // fetched again each time the step opens
        slot._apMount = (fresh) => mountAssignmentPanel(slot, j.project_internal_id, onSaved, { show: ["details", "notes"], intro, noHoldCancel: true, compact: true,
          afterMount: (c) => paintPkHints(D?.j || j, c),
          preload: !fresh && sp && sp.bundle ? { bundle: sp.bundle, pk: sp.pk } : null });
        slot._apMount(false);
      }
    },
    invoice_schedule: async (j, body) => { body.innerHTML = `<div class="text-xs text-black/55">The customer invoices, in the Money schedule's Invoices tab, one section per estimate: dates, amounts, a status pill (to bill, sent, partly sent, past due, paid, retainage) and, on the same row, the QuickBooks invoice that billed it. Click any date or amount to change it. Check it, then press “Mark reviewed”.</div>`; },
    crew_schedule: async (j, body) => { body.innerHTML = `<div class="text-xs text-black/55">The crew payment schedule, in the Money schedule's Crew pay tab: set up per estimate (pay date, amount, the date the crew sends its invoice, housing, “Send offer”), then every payment by payday and crew company with what QuickBooks paid. Check it, then press “Mark reviewed”.</div>`; },
    expense_schedule: async (j, body) => { body.innerHTML = `<div class="text-xs text-black/55">The expense schedule, in the Money schedule's Expenses tab, one section per expense type with what QuickBooks has: lodging on Hotel Engine's monthly statements; materials, propane, rentals and travel at each month-end. Click a row to change it. Check it, then press “Mark reviewed”.</div>`; },
  };

  // ── Parked / Cancel (12/8, owner + Ashley) ───────────────────────────────
  function moreMenuHtml(j) {
    const items = [
      j.parked ? `<button type="button" style="${MENU_I}" data-act="unpark">Unpark: back to To do</button>`
        : `<button type="button" style="${MENU_I}" data-act="park">Park: revisit later…</button>`,
      j.project_qbo_id && !["canceled", "closed"].includes(j.life?.status)
        ? `<button type="button" style="${MENU_I};color:#be123c" data-act="cancelproj">Cancel project…</button>` : "",
      D && D.newView ? `<button type="button" style="${MENU_I};color:rgba(0,0,0,.6)" data-act="spview" title="Go back to the step cards with the old editors">Use the old view</button>` : "",
    ].join("");
    return `<span style="position:relative;display:inline-block"><button type="button" class="pd-btn" data-act="more" aria-expanded="false" aria-haspopup="true">More ▾</button>
      <span data-moremenu role="menu" style="display:none;position:absolute;left:0;top:calc(100% + 4px);z-index:40;background:#fff;border:1px solid rgba(0,0,0,.15);border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.14);padding:5px;min-width:210px">${items}</span></span>`;
  }
  function parkStripHtml(j) {
    const p = j.parked;
    if (!p) return "";
    const when = p.revisit_on ? `comes back to To do on <b>${escapeHtml(dow(p.revisit_on))}</b>` : "no revisit date: stays here until someone unparks it";
    return `<div class="mt-3 rounded-lg border border-sky-200 bg-sky-50 p-3 text-sm flex flex-wrap items-start gap-2">
      <div class="min-w-0 flex-1"><div class="font-bold text-sky-800">Parked: revisit later</div>
        <div class="text-black/70 mt-0.5">${escapeHtml(p.note)}</div>
        <div class="text-xs text-black/50 mt-1">Parked by ${escapeHtml(p.by || "someone")} on ${escapeHtml(dow(p.at))} · ${when}</div></div>
      <button type="button" class="pd-btn" data-act="unpark">Unpark</button></div>`;
  }
  function parkFormHtml() {
    return `<form class="mt-3 rounded-lg border border-black/15 bg-slate-50 p-3 grid gap-2" data-parkform>
      <div class="font-bold text-sm">Park this job: revisit later</div>
      <div class="text-xs text-black/55">It leaves To do for the Parked tab. Nothing else changes: no dates, schedules or Cash Flow. With a revisit date it comes back to To do on that day and you get a bell; without one it stays parked until someone unparks it.</div>
      <label class="text-xs font-bold text-black/60">Why it's parked<textarea class="input text-sm mt-1 w-full" rows="2" name="note" required placeholder="e.g. Customer hasn't given a start date; check back after their kickoff call"></textarea></label>
      <label class="text-xs font-bold text-black/60">Revisit on (optional)<input type="date" class="input text-sm mt-1" name="revisit_on" style="max-width:190px"></label>
      <div class="flex gap-2"><button type="submit" class="pd-btn" style="background:#4f7f61;color:#fff;border-color:#4f7f61">Park it</button><button type="button" class="pd-btn" data-act="parkcancel">Never mind</button></div>
    </form>`;
  }
  function cancelFormHtml(j) {
    return `<form class="mt-3 rounded-lg border border-rose-200 bg-rose-50 p-3 grid gap-2" data-cancelform>
      <div class="font-bold text-sm text-rose-800">Cancel ${escapeHtml(j.project_name || "this project")}?</div>
      <div class="text-xs text-black/60">Every schedule line is marked canceled, so the project leaves Setup, Schedules and Cash Flow. It stays in QuickBooks. You can bring it back from Setup's Canceled tab.</div>
      <label class="text-xs font-bold text-black/60">Why<input class="input text-sm mt-1 w-full" name="reason" required placeholder="e.g. Customer canceled"></label>
      <div class="flex gap-2"><button type="submit" class="pd-btn" style="background:#be123c;color:#fff;border-color:#be123c">Cancel the project</button><button type="button" class="pd-btn" data-act="cancelkeep">Keep it</button></div>
    </form>`;
  }
  function wireMore(j, box) {
    const menu = box.querySelector("[data-moremenu]");
    const btn = box.querySelector("[data-act=more]");
    const parkbox = box.querySelector("[data-parkbox]");
    const cancelbox = box.querySelector("[data-cancelbox]");
    const closeMenu = () => { if (menu) { menu.style.display = "none"; btn?.setAttribute("aria-expanded", "false"); } };
    btn?.addEventListener("click", (e) => {
      e.stopPropagation();
      const open = menu.style.display === "none";
      menu.style.display = open ? "block" : "none";
      btn.setAttribute("aria-expanded", String(open));
      if (open) {
        const off = (ev) => { if (!menu.contains(ev.target) && ev.target !== btn) { closeMenu(); document.removeEventListener("click", off, true); } };
        document.addEventListener("click", off, true);
      }
    });
    box.querySelector("[data-head]")?.addEventListener("click", async (e) => {
      const a = e.target.closest("[data-act]");
      if (!a) return;
      const act = a.dataset.act;
      if (act === "park") {
        closeMenu();
        parkbox.innerHTML = parkFormHtml();
        parkbox.querySelector("textarea")?.focus();
      } else if (act === "parkcancel") {
        parkbox.innerHTML = parkStripHtml(j);
      } else if (act === "unpark") {
        closeMenu(); a.disabled = true;
        try { await api(`/setup/job/${encodeURIComponent(j.key)}/unpark`, { method: "POST" }); toast("Unparked: it's back on To do."); await load(); }
        catch (err) { a.disabled = false; toast("Couldn't unpark: " + (err?.message || err)); }
      } else if (act === "cancelproj") {
        closeMenu();
        cancelbox.innerHTML = cancelFormHtml(j); cancelbox.style.display = "";
        cancelbox.querySelector("input")?.focus();
      } else if (act === "cancelkeep") {
        cancelbox.innerHTML = ""; cancelbox.style.display = "none";
      }
    });
    box.querySelector("[data-head]")?.addEventListener("submit", async (e) => {
      const f = e.target;
      e.preventDefault();
      const sub = f.querySelector("[type=submit]");
      if (f.matches("[data-parkform]")) {
        const note = f.note.value.trim();
        if (!note) { f.note.focus(); return; }
        sub.disabled = true;
        try {
          await api(`/setup/job/${encodeURIComponent(j.key)}/park`, { method: "POST", body: JSON.stringify({ note, revisit_on: f.revisit_on.value || null }) });
          toast(f.revisit_on.value ? `Parked until ${dow(f.revisit_on.value)}: it's under the Parked tab.` : "Parked: it's under the Parked tab until someone unparks it.");
          await load();
        } catch (err) { sub.disabled = false; toast("Couldn't park: " + (err?.message || err)); }
      } else if (f.matches("[data-cancelform]")) {
        const reason = f.reason.value.trim();
        if (!reason) { f.reason.focus(); return; }
        sub.disabled = true;
        try {
          await api(`/projects/${encodeURIComponent(j.project_qbo_id)}/status`, { method: "POST", body: JSON.stringify({ status: "canceled", reason }) });
          toast("Project canceled. It's under Setup's Canceled tab if it needs to come back.");
          await load();
        } catch (err) { sub.disabled = false; toast("Couldn't cancel: " + (err?.message || err)); }
      }
    });
  }

  function renderCanceled(box) {
    const c = st.canceled.find((x) => x.key === st.sel);
    if (!c) {
      box.innerHTML = `<div class="card p-6 text-sm text-black/50">${st.canceled.length ? "Pick a project on the left." : "No canceled projects. A project canceled from its More ▾ menu shows here, with who canceled it and why, and can be restored."}</div>`;
      return;
    }
    box.innerHTML = `
      <button type="button" class="su-back" data-back>← All jobs</button>
      <section class="card p-4">
        <div class="flex flex-wrap items-start gap-3">
          <div class="min-w-0 flex-1">
            <div class="text-lg font-extrabold leading-tight">${escapeHtml(c.project_name)}</div>
            <div class="text-xs text-black/55 mt-0.5">${escapeHtml(c.customer || "")}</div>
          </div>
          ${chip("Canceled", C.quiet)}
        </div>
        <dl class="grid gap-1 mt-3 text-sm" style="grid-template-columns:max-content 1fr;column-gap:14px">
          <dt class="text-black/50">Canceled by</dt><dd>${escapeHtml(c.canceled_by || "not recorded")}</dd>
          <dt class="text-black/50">When</dt><dd>${escapeHtml(c.canceled_at ? dow(c.canceled_at) : "not recorded")}</dd>
          <dt class="text-black/50">Why</dt><dd>${escapeHtml(c.reason || "not recorded")}</dd>
        </dl>
        <div class="text-xs text-black/55 mt-3">Canceled projects leave Setup, Schedules and Cash Flow but stay in QuickBooks. Restore puts every schedule line back; its status then follows its dates again.</div>
        <div class="flex flex-wrap gap-2 mt-3">
          <button type="button" class="pd-btn" data-act="restore">Restore…</button>
        </div>
        <form data-restoreform style="display:none" class="mt-3 rounded-lg border border-black/15 bg-slate-50 p-3 grid gap-2">
          <label class="text-xs font-bold text-black/60">Why it's coming back<input class="input text-sm mt-1 w-full" name="reason" required placeholder="e.g. Customer re-approved the work"></label>
          <div class="flex gap-2"><button type="submit" class="pd-btn" style="background:#4f7f61;color:#fff;border-color:#4f7f61">Restore the project</button><button type="button" class="pd-btn" data-act="restorecancel">Never mind</button></div>
        </form>
      </section>`;
    const form = box.querySelector("[data-restoreform]");
    box.querySelector("[data-back]")?.addEventListener("click", () => { st.open = false; root.classList.remove("su-open"); });
    box.querySelector("[data-act=restore]")?.addEventListener("click", () => { form.style.display = ""; form.reason.focus(); });
    box.querySelector("[data-act=restorecancel]")?.addEventListener("click", () => { form.style.display = "none"; });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const reason = form.reason.value.trim();
      if (!reason) { form.reason.focus(); return; }
      const sub = form.querySelector("[type=submit]"); sub.disabled = true;
      try {
        await api(`/projects/${encodeURIComponent(c.project_qbo_id)}/status`, { method: "POST", body: JSON.stringify({ status: "not_started", reason }) });
        toast("Restored. It's back on Setup's lists and in Cash Flow.");
        await load();
      } catch (err) { sub.disabled = false; toast("Couldn't restore: " + (err?.message || err)); }
    });
  }

  async function reloadJob(key) {
    try {
      const row = await api(`/setup/job/${encodeURIComponent(key)}`);
      const i = st.jobs.findIndex((x) => x.key === key);
      if (i >= 0) st.jobs[i] = st.jobs[i].off_list ? { ...row, off_list: true } : row;
      refreshList();
      if (st.sel === key && D && D.j.key === key && D.newView) { D.j = row; refreshNew(row); return; }
      if (st.sel === key && D && D.j.key === key) {
        D.j = row;
        // refresh the ticks and the card heads only, so open cards keep their state
        const box = document.getElementById("suDetail");
        for (const sg of STAGES) {
          box.querySelector(`[data-stage="${sg}"] [data-n]`).textContent = stageCount(row, sg);
          box.querySelector(`[data-stage="${sg}"] [data-links]`).innerHTML = row.steps.filter((s) => s.stage === sg).map(stepLink).join("");
          box.querySelector(`#su-${sg} [data-n]`).textContent = stageCount(row, sg);
        }
        for (const s of row.steps) D.cards.setHead(s.key, headParts(row, s));
        wireMarks(row, box);
        const why = box.querySelector("[data-why]");
        if (why) why.innerHTML = whyHtml(row);
        const pn = box.querySelector("[data-pcomments] [data-pcount]");
        if (pn) pn.textContent = row.comments ? `(${row.comments})` : "";
        const fl = box.querySelector("[data-flags]");
        if (fl) {
          fl.querySelectorAll(".inline-flex").forEach((c) => c.remove());
          fl.insertAdjacentHTML("afterbegin", row.life ? chip(`Status: ${row.life.label}`, LIFE[row.life.status] || C.quiet) : "");
          fl.insertAdjacentHTML("beforeend", row.flags.map((f) => flagChip(f, C)).join(" "));
        }
      }
    } catch (_) { /* the next full load catches up */ }
  }

  function wireMarks(j, sec) {
    sec.querySelectorAll("[data-reviewed]").forEach((b) => {
      if (b.dataset.wired) return;
      b.dataset.wired = "1";
      b.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        const note = "";   // 2026-11-19 (owner): no pop-ups; the step's Comment holds any note
        b.disabled = true;
        try {
          await api(`/setup/job/${encodeURIComponent(j.key)}/review/${b.dataset.reviewed}`, { method: "POST", body: JSON.stringify({ note }) });
          await reloadJob(j.key);
        } catch (e) { b.disabled = false; toast(`Couldn't save: ${e?.message || e}`); }
      });
    });
    sec.querySelectorAll("[data-mark]").forEach((b) => {
      if (b.dataset.wired) return;
      b.dataset.wired = "1";
      b.addEventListener("click", async () => {
        b.disabled = true;
        try {
          await api(`/setup/job/${encodeURIComponent(j.key)}/step/${b.dataset.mark}`, { method: "POST", body: JSON.stringify({ status: b.dataset.status || null }) });
          await reloadJob(j.key);
        } catch (e) { b.disabled = false; toast(`Couldn't save: ${e?.message || e}`); }
      });
    });
  }

  // ── Why it came back (open re-reviews, grouped by the change) ───────────
  const KIND_LABEL = { dates: "Dates moved", change_order: "Change order", crew: "Crew changed", contract: "Contract value changed" };
  const shortWho = (t) => String(t || "").replace(/([\w.+-]+)@[\w.-]+/g, "$1");
  function whyHtml(j) {
    const by = new Map();   // change text -> { kind, at, by, steps: [] }
    for (const s of j.steps || []) {
      const rv = s.review;
      if (!rv) continue;
      for (const piece of String(rv.reason || "").split(" · ").map((x) => x.trim()).filter(Boolean)) {
        if (!by.has(piece)) by.set(piece, { kind: rv.kind, at: rv.at, by: rv.by, steps: [] });
        const g = by.get(piece);
        if (!g.steps.some((x) => x.key === s.key)) g.steps.push(s);
        if (rv.at && (!g.at || rv.at < g.at)) g.at = rv.at;
      }
    }
    const n = j.unanswered_dates || 0;
    if (!by.size && !n) return "";
    const items = [...by.entries()].map(([txt, g]) => {
      const hasWho = /\(.*\)\s*$/.test(txt);
      const md = g.at ? `${Number(String(g.at).slice(5, 7))}/${Number(String(g.at).slice(8, 10))}` : "";
      const who = hasWho ? "" : ` <span class="text-black/55">(${escapeHtml(shortWho(g.by || "the app"))}${md ? `, ${md}` : ""})</span>`;
      return `<li class="su-why-item">
        <div class="text-sm"><b>${escapeHtml(KIND_LABEL[g.kind] || "Changed")}:</b> ${escapeHtml(shortWho(txt))}${who}</div>
        <div class="flex flex-wrap items-center gap-1.5 mt-1"><span class="text-[11px] text-black/55">Reopened:</span>${g.steps.map((s) =>
          `<button type="button" class="su-why-step" data-jump="${s.key}">${escapeHtml(s.label)}</button>`).join("")}</div>
      </li>`;
    }).join("");
    return `<section class="card p-4 su-why" aria-label="Why it came back">
      <h3 class="su-h">Why it came back</h3>
      <div class="text-xs text-black/55 mt-0.5">A change after setup reopened these steps. Check each one, then press Reviewed on it.</div>
      ${items ? `<ul class="grid gap-2 mt-2">${items}</ul>` : ""}
      ${n ? `<div class="su-why-ask mt-2"><b>${n} date change${n === 1 ? "" : "s"}</b> still need${n === 1 ? "s" : ""} a reason (why it moved, change order?). <button type="button" class="su-linkbtn" data-jump="dates">Answer in Dates</button></div>` : ""}
    </section>`;
  }

  // Compact "Why it came back" for the new job view: one line per change,
  // the reopened steps as small links; past two changes the rest fold away.
  function whyCompact(j) {
    const by = new Map();
    for (const s of j.steps || []) {
      const rv = s.review;
      if (!rv) continue;
      for (const piece of String(rv.reason || "").split(" · ").map((x) => x.trim()).filter(Boolean)) {
        if (!by.has(piece)) by.set(piece, { kind: rv.kind, at: rv.at, by: rv.by, steps: [] });
        const g = by.get(piece);
        if (!g.steps.some((x) => x.key === s.key)) g.steps.push(s);
        if (rv.at && (!g.at || rv.at < g.at)) g.at = rv.at;
      }
    }
    const n = j.unanswered_dates || 0;
    if (!by.size && !n) return "";
    const row = ([txt, g]) => {
      const hasWho = /\(.*\)\s*$/.test(txt);
      const md = g.at ? `${Number(String(g.at).slice(5, 7))}/${Number(String(g.at).slice(8, 10))}` : "";
      const who = hasWho ? "" : ` <span class="text-black/50">(${escapeHtml(shortWho(g.by || "the app"))}${md ? `, ${md}` : ""})</span>`;
      return `<li class="su2-why-row"><span class="su2-why-tx"><b>${escapeHtml(KIND_LABEL[g.kind] || "Changed")}:</b> ${escapeHtml(shortWho(txt))}${who}</span>
        <span class="su2-why-steps">${g.steps.map((s) => `<button type="button" class="su2-why-s" data-jump="${s.key}">${escapeHtml(s.label)}</button>`).join("")}</span></li>`;
    };
    const all = [...by.entries()];
    const head = all.slice(0, 2).map(row).join("");
    const rest = all.slice(2).map(row).join("");
    return `<section class="card su2-why" aria-label="Why it came back">
      <div class="su2-why-h"><b>Why it came back</b><span class="text-black/50">${all.length} change${all.length === 1 ? "" : "s"} reopened steps. Check each, then press Reviewed on it.</span></div>
      ${all.length ? `<ul class="su2-why-list">${head}</ul>` : ""}
      ${rest ? `<details class="su2-why-more"><summary>Show ${all.length - 2} more</summary><ul class="su2-why-list">${rest}</ul></details>` : ""}
      ${n ? `<div class="su2-why-ask"><b>${n} date change${n === 1 ? "" : "s"}</b> still need${n === 1 ? "s" : ""} a reason. <button type="button" class="su-linkbtn" data-jump="dates">Answer in Dates</button></div>` : ""}
    </section>`;
  }

  // ── Comments: the project's thread and one per step ─────────────────────
  const cmtWhen = (at) => { const d = new Date(String(at).replace(" ", "T")); return isNaN(d) ? "" : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); };
  const cmtList = (rows, labels, showStep) => rows.length
    ? rows.map((c) => `<li class="su-cmt-item">
        <div class="text-[11px] text-black/55"><b class="text-ink-900">${escapeHtml(shortWho(c.by || "someone"))}</b> · ${escapeHtml(cmtWhen(c.at))}${showStep && c.step_key ? ` · on <i>${escapeHtml(labels[c.step_key] || c.step_key)}</i>` : ""}</div>
        <div class="text-sm whitespace-pre-line mt-0.5">${escapeHtml(c.body)}</div></li>`).join("")
    : `<li class="text-xs text-black/50">No comments yet.</li>`;
  const cmtForm = (ph) => `<form class="grid gap-1.5" data-cform>
      <textarea class="input text-sm" rows="2" maxlength="5000" placeholder="${escapeHtml(ph)}" data-cbody required></textarea>
      <div class="flex flex-wrap items-center gap-3">
        <label class="inline-flex items-center gap-1.5 text-xs text-black/70"><input type="checkbox" data-cnotify> Alert the office</label>
        <button type="submit" class="pd-btn ml-auto">Post comment</button>
      </div></form>`;
  // 2026-11-18: the project's contract is every accepted estimate (latest version),
  // with this quote's amount and the pending change orders under it.
  function headMoney(j) {
    const tip = "Every accepted estimate on the project in QuickBooks (latest version of each). Rejected ones are left out.";
    if (j.contract == null) {
      return `<div class="text-right"><div class="text-[10px] uppercase tracking-wide font-bold text-black/45">Order value</div><div class="font-extrabold tabular-nums">${money0(j.value)}</div>
        <div class="text-[11px] text-black/45">Contract once the project is in QuickBooks</div></div>`;
    }
    const sub = [j.value && Math.abs(j.value - j.contract) > 0.5 ? `This quote ${money0(j.value)}` : null,
      j.pending_n ? `${j.pending_n} pending ${j.pending_n === 1 ? "estimate" : "estimates"} ${money0(j.pending_total)}` : null].filter(Boolean);
    return `<div class="text-right" title="${escapeHtml(tip)}"><div class="text-[10px] uppercase tracking-wide font-bold text-black/45">Contract${j.estimates_n > 1 ? ` · ${j.estimates_n} estimates` : ""}</div>
      <div class="text-lg font-extrabold tabular-nums leading-tight">${money0(j.contract)}</div>
      ${sub.map((x) => `<div class="text-[11px] text-black/50 tabular-nums">${escapeHtml(x)}</div>`).join("")}</div>`;
  }

  function projectCommentsShell(j) {
    return `<div class="flex flex-wrap items-center gap-2"><div class="text-xs text-black/55 flex-1">Notes for everyone working the job. Kept with who wrote it and when.</div>
        <label class="inline-flex items-center gap-1.5 text-xs text-black/60"><input type="checkbox" data-pall> Include step comments</label></div>
      <div class="mt-2">${cmtForm("Comment on the project…")}</div>
      <ul class="su-cmt-list mt-2" data-clist><li class="text-xs text-black/50">Loading…</li></ul>`;
  }
  async function loadThread(j, host, step, all = false) {
    const list = host.querySelector("[data-clist]");
    try {
      const q = step ? `?step=${encodeURIComponent(step)}` : (all ? "?all=1" : "");
      const r = await api(`/setup/job/${encodeURIComponent(j.key)}/comments${q}`);
      st.meta.step_labels = r.labels || st.meta.step_labels || {};
      list.innerHTML = cmtList(r.comments || [], st.meta.step_labels, all);
    } catch (e) { list.innerHTML = `<li class="text-xs text-rose-700">Couldn't load the comments: ${escapeHtml(e?.message || String(e))}</li>`; }
  }
  function wireThread(j, host, step) {
    const form = host.querySelector("[data-cform]");
    form?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const ta = form.querySelector("[data-cbody]");
      const body = ta.value.trim();
      if (!body) return;
      const btn = form.querySelector("button[type=submit]");
      btn.disabled = true;
      try {
        const nt = form.querySelector("[data-cnotify]").checked;
        await api(`/setup/job/${encodeURIComponent(j.key)}/comments`, { method: "POST",
          body: JSON.stringify({ step_key: step || null, body, notify: nt }) });
        ta.value = ""; form.querySelector("[data-cnotify]").checked = false;
        toast(nt ? "Comment posted. The office was alerted." : "Comment posted");
        const all = !step && host.querySelector("[data-pall]")?.checked;
        await loadThread(j, host, step, all);
        await reloadJob(j.key);
      } catch (err) { toast(`Couldn't post: ${err?.message || err}`); }
      finally { btn.disabled = false; }
    });
  }
  function wireComments(j, box) {
    const pc = box.querySelector("[data-pcomments]");
    if (pc) {
      wireThread(j, pc, null);
      let loaded = false;
      pc.addEventListener("toggle", () => { if (pc.open && !loaded) { loaded = true; loadThread(j, pc, null); } });
      pc.querySelector("[data-pall]")?.addEventListener("change", (e) => loadThread(j, pc, null, e.target.checked));
    }
    box.addEventListener("click", (e) => {
      const b = e.target.closest("[data-cmt]");
      if (!b) return;
      e.preventDefault(); e.stopPropagation();
      const card = b.closest(".sc");
      const key = b.dataset.cmt;
      let th = card.querySelector(":scope > [data-cthread]");
      if (th) { th.remove(); return; }
      th = document.createElement("div");
      th.className = "su-cthread";
      th.dataset.cthread = key;
      th.innerHTML = `${cmtForm(`Comment on “${(j.steps.find((s) => s.key === key) || {}).label || key}”…`)}<ul class="su-cmt-list mt-2" data-clist><li class="text-xs text-black/50">Loading…</li></ul>`;
      card.querySelector(".sc-head").after(th);
      wireThread(j, th, key);
      loadThread(j, th, key);
      th.querySelector("[data-cbody]")?.focus();
    });
  }

  // ── Shared loaders (cached per job) ─────────────────────────────────────
  function getDocs(j) {
    const k = `docs:${j.key}`;
    if (!st.cache[k]) {
      st.cache[k] = (j.project_qbo_id ? api(`/documents/project/${encodeURIComponent(j.project_qbo_id)}`) : api(`/documents/opportunity/${j.opportunity_id}`))
        .then((d) => d.files || {}).catch((e) => { delete st.cache[k]; throw e; });
    }
    return st.cache[k];
  }
  function getDraft(j) {
    const k = `draft:${j.key}`;
    if (!st.cache[k]) st.cache[k] = api(`/setup/job/${encodeURIComponent(j.key)}/estimate-draft`).catch((e) => { delete st.cache[k]; throw e; });
    return st.cache[k];
  }
  const docBtn = (f) => `<button class="pd-btn su-doc" data-doc="${f.id}" data-fn="${escapeHtml(f.filename)}" title="${escapeHtml(f.filename)}">${DOC_ICON}<span class="truncate">${escapeHtml(f.filename)}</span></button>`;
  const wireDocs = (el) => el.querySelectorAll("[data-doc]").forEach((b) => b.addEventListener("click", () => openDocViewer({ id: Number(b.dataset.doc), filename: b.dataset.fn })));
  const copyBtn = (v, label = "Copy") => `<button class="su-copy" data-copy="${escapeHtml(String(v))}" title="Copy ${escapeHtml(String(v))}">${label}</button>`;
  const wireCopy = (el) => el.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(b.dataset.copy); const t = b.textContent; b.textContent = "Copied"; setTimeout(() => { b.textContent = t; }, 1200); }
    catch (_) { toast(b.dataset.copy); }
  }));

  // ── Step bodies ─────────────────────────────────────────────────────────
  async function buildBody(j, key, body) {
    const fn = BODY[key];
    if (!fn) { body.innerHTML = ""; return; }
    await fn(j, body);
  }
  const BODY = {
    po: bodyPo, qbo_project: bodyProject, qbo_estimate: bodyEstimate, first_invoice: bodyFirstInvoice,
    pm: bodyPm, crew: bodyCrew, dates: bodyDates, details: bodyDetails,
    invoice_schedule: (j, b) => bodySchedule(j, b, "invoice_schedule"), crew_schedule: (j, b) => bodySchedule(j, b, "crew_schedule"),
    expense_schedule: (j, b) => bodySchedule(j, b, "expense_schedule"),
  };

  // A note on a step that can't be done yet: a reason, an expected date (PO), a
  // note. Saving alerts the office (bell).
  const noteLine = (n) => `Note: ${[noteReason(n), n.expected_date ? `expected ${day(n.expected_date)}` : null, n.note].filter(Boolean).join(" · ")} (${(n.by || "").split("@")[0]}, ${day(n.at)})`;
  const noteReason = (n) => { for (const list of Object.values(st.meta.note_reasons || {})) { const hit = list.find(([k]) => k === n.reason_code); if (hit) return hit[1]; } return n.reason_code; };
  function noteForm(j, step, title) {
    const reasons = (st.meta.note_reasons || {})[step] || [];
    const sx = j.steps.find((s) => s.key === step) || {};
    const cur = sx.note;
    // 2026-11-19 (owner): once the step is done the "not done yet?" form folds away.
    const fold = sx.state === "done" || sx.state === "not_needed";
    const form = `<form class="${fold ? "" : "su-sub mt-3 "}grid gap-2" data-noteform="${step}">
      ${fold ? "" : `<h4 class="font-bold text-sm">${title}</h4>`}
      ${cur ? `<div class="text-xs text-black/60">Last note: ${escapeHtml(noteLine(cur))}</div>` : ""}
      <div class="flex flex-wrap gap-2 items-end">
        <label class="text-xs grid gap-1"><span class="text-black/55">Why</span><select name="reason" class="input text-sm"><option value="">Pick one…</option>${reasons.map(([k, l]) => `<option value="${k}">${escapeHtml(l)}</option>`).join("")}</select></label>
        ${step === "po" ? `<label class="text-xs grid gap-1"><span class="text-black/55">Expected</span><input name="expected" type="date" class="input text-sm"></label>` : ""}
        <label class="text-xs grid gap-1" style="flex:1;min-width:200px"><span class="text-black/55">Note</span><input name="note" class="input text-sm" placeholder="Anything the office should know"></label>
        <button type="submit" class="btn-primary text-sm">Save and notify</button>
      </div></form>`;
    return fold ? `<details class="su-sub mt-3"><summary class="text-xs font-semibold text-black/60 cursor-pointer">${title}</summary><div class="mt-2">${form}</div></details>` : form;
  }
  function wireNoteForm(j, body) {
    body.querySelectorAll("[data-noteform]").forEach((f) => f.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(f);
      if (!fd.get("reason") && !fd.get("note")) { toast("Pick a reason or write a note."); return; }
      try {
        await api(`/setup/job/${encodeURIComponent(j.key)}/note`, { method: "POST", body: JSON.stringify({ step: f.dataset.noteform, reason_code: fd.get("reason") || null, note: fd.get("note") || null, expected_date: fd.get("expected") || null }) });
        toast("Saved. The office was notified.");
        await reloadJob(j.key);
        f.reset();
      } catch (e) { toast(`Couldn't save: ${e?.message || e}`); }
    }));
  }

  async function bodyPo(j, body) {
    const [files, d, ex] = await Promise.all([getDocs(j).catch(() => ({})), getDraft(j).catch(() => null),
      j.project_qbo_id ? api(`/setup/job/${encodeURIComponent(j.key)}/estimates`).catch(() => null) : null]);
    // 2026-11-24 (owner): every PO file on the job (any of its pipeline items),
    // with its PO number, total and the estimate(s) it's tied to
    const parsed = ex?.po_files || [];
    const pos = parsed.length ? parsed : (files["5_purchase_orders"] || []).filter((f) => !f.link_only);
    const po = parsed.length ? null : d?.po;
    const done = (j.steps.find((s) => s.key === "po") || {}).state === "done";
    const poTable = parsed.length ? `<div class="overflow-x-auto"><table class="w-full text-xs su-table">
        <thead><tr><th class="text-left">PO file</th><th class="text-left">PO #</th><th class="text-right">PO total</th><th class="text-left">For estimate</th></tr></thead>
        <tbody>${parsed.map((f) => `<tr>
          <td><button type="button" class="su-linkbtn text-left" data-doc="${f.document_id}" data-fn="${escapeHtml(f.filename)}">${escapeHtml(f.filename)}</button></td>
          <td class="tabular-nums">${f.po_number ? escapeHtml(f.po_number) : `<span class="text-black/40">not read</span>`}</td>
          <td class="text-right tabular-nums">${f.total != null ? money2(f.total) : `<span class="text-black/40">not read</span>`}</td>
          <td>${f.estimates.length ? f.estimates.map((n) => `#${escapeHtml(n)}`).join(", ") : `<span class="text-black/40">${f.names_estimates?.length ? `names #${f.names_estimates.map(escapeHtml).join(", #")}` : "none"}</span>`}</td>
        </tr>`).join("")}</tbody></table></div>
        <div class="text-[11px] text-black/45 mt-1">Each estimate's tie (and a way to set it by hand) is under Project estimate created.</div>` : "";
    body.innerHTML = `
      <div class="text-[10px] uppercase tracking-wide font-bold text-black/45 mb-1">Purchase order files</div>
      ${parsed.length ? poTable : pos.length ? pos.map(docBtn).join("") : `<div class="text-xs text-black/55">No PO in the job's folder (5 Purchase Orders) yet.</div>`}
      <label class="su-drop mt-2" data-drop><input type="file" accept=".pdf,.png,.jpg,.jpeg,.heic,.doc,.docx,.xlsx,.msg,.eml" multiple hidden>
        <span><b>Drop the PO here</b> or click to upload. It's saved in the job's 5 Purchase Orders folder.</span></label>
      ${po ? `<div class="su-facts mt-2">
          <div><span>PO number</span><b>${escapeHtml(po.po_number || "not read")}</b></div>
          <div><span>PO total</span><b>${po.total != null ? money2(po.total) : "not read"}</b></div>
          <div><span>Order value on the pipeline</span><b>${money2(j.value)}</b></div>
        </div>
        ${po.total != null && Math.abs(po.total - (j.value || 0)) > 1 ? `<div class="su-warn mt-2">The PO total and the pipeline's order value differ by ${money2(po.total - (j.value || 0))}.</div>` : ""}
        ${po.snippet ? `<details class="mt-2"><summary class="text-xs font-semibold text-black/60 cursor-pointer">What the app read from the PO</summary><pre class="su-snippet">${escapeHtml(po.snippet)}</pre></details>` : ""}` : ""}
      ${done ? "" : noteForm(j, "po", "No PO yet?")}`;
    wireDocs(body);
    wireNoteForm(j, body);
    const drop = body.querySelector("[data-drop]");
    const input = drop.querySelector("input");
    const upload = async (fileList) => {
      const list = [...fileList];
      if (!list.length) return;
      drop.classList.add("busy"); drop.querySelector("span").textContent = `Uploading ${list.length} file${list.length === 1 ? "" : "s"}…`;
      try {
        for (const f of list) {
          const fd = new FormData(); fd.append("file", f);
          const where = j.opportunity_id ? `opportunity/${j.opportunity_id}` : `project/${encodeURIComponent(j.project_qbo_id)}`;
          await api(`/documents/${where}?folder=5_purchase_orders`, { method: "POST", body: fd });
        }
        delete st.cache[`docs:${j.key}`]; delete st.cache[`draft:${j.key}`];
        toast("PO uploaded.");
        await reloadJob(j.key);
        bodyPo(D?.j || j, body);
      } catch (e) { drop.classList.remove("busy"); toast(`Couldn't upload: ${e?.message || e}`); }
    };
    input.addEventListener("change", () => upload(input.files));
    drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
    drop.addEventListener("dragleave", () => drop.classList.remove("over"));
    drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); upload(e.dataTransfer.files); });
  }

  async function bodyProject(j, body) {
    if (j.project_qbo_id) {
      // 12/11 (owner): what it's linked to; the work happens on this page
      const kv = (k, v) => (v ? `<tr><th>${k}</th><td>${v}</td></tr>` : "");
      body.innerHTML = `<table class="su3-kv">
        ${kv("QuickBooks project", `<b>${escapeHtml(j.project_name || j.project_qbo_id)}</b>`)}
        ${kv("Customer", escapeHtml([j.customer || j.dealer, j.dealer && j.customer && j.dealer !== j.customer ? `(dealer ${j.dealer})` : ""].filter(Boolean).join(" ")))}
        ${kv("Linked quote", escapeHtml([`Quote #${j.quote_number}`, j.title, j.won ? `won ${day(j.won)}` : ""].filter(Boolean).join(" · ")))}
        </table>`;
      return;
    }
    const d = await getDraft(j).catch(() => null);
    const name = `${j.quote_number} - ${j.title}`;
    const sib = j.same_site?.sibling_quote;
    body.innerHTML = `
      <ol class="su-howto"><li>In QuickBooks, add a project under <b>${escapeHtml(d?.source?.customer || j.dealer || "the dealer")}</b> named like <b>${escapeHtml(name)}</b> ${copyBtn(name)} (the office's usual form is "number - company - city, ST").</li>
        <li>The nightly sync links it here by its number. To link it now, search for it below.</li></ol>
      ${j.same_site ? `<div class="su-sub mt-2"><div class="text-sm">${sib ? `Quote <b>${escapeHtml(sib)}</b> has the same title and is already in QuickBooks as` : "Same site already in QuickBooks:"} <b>${escapeHtml(j.same_site.name)}</b>.</div>
          <div class="text-xs text-black/55 mt-0.5">${sib ? "If this quote is a revision or an option of that job, link it there and it leaves this list as its own job." : "If this is added scope on that job (a change order), link it there."}</div>
          <button class="pd-btn mt-2" data-link="${escapeHtml(j.same_site.qbo_id)}">Link to ${escapeHtml(j.same_site.name)}</button></div>` : ""}
      <div class="flex flex-wrap gap-2 mt-2 items-center"><input data-findproj class="input text-sm" style="max-width:280px" placeholder="Search QuickBooks projects"><div data-projhits class="flex flex-wrap gap-1.5"></div></div>`;
    wireCopy(body);
    const linkTo = async (qboId, nm) => {
      try {
        await api(`/opportunities/${j.opportunity_id}`, { method: "PATCH", body: JSON.stringify({ project_qbo_id: String(qboId) }) });
        st.sel = String(qboId); remember(); delete st.cache[`draft:${j.key}`]; delete st.cache[`docs:${j.key}`];
        await load();
      } catch (e) { toast(`Couldn't link: ${e?.message || e}`); }
    };
    body.querySelector("[data-link]")?.addEventListener("click", (e) => linkTo(e.currentTarget.dataset.link, j.same_site.name));
    const find = body.querySelector("[data-findproj]");
    let t;
    find.addEventListener("input", () => {
      clearTimeout(t);
      t = setTimeout(async () => {
        const hits = body.querySelector("[data-projhits]");
        const q = find.value.trim();
        if (q.length < 2) { hits.innerHTML = ""; return; }
        try {
          const r = await api(`/opportunities/project-options?q=${encodeURIComponent(q)}&limit=8`);
          hits.innerHTML = r.projects.map((p) => `<button class="pd-btn" data-pick="${escapeHtml(p.qbo_id)}" data-name="${escapeHtml(p.name)}">${escapeHtml(p.name)}</button>`).join("") || `<span class="text-xs text-black/45">No match.</span>`;
          hits.querySelectorAll("[data-pick]").forEach((b) => b.addEventListener("click", () => linkTo(b.dataset.pick, b.dataset.name)));
        } catch (_) { /* typing on: the next search retries */ }
      }, 250);
    });
  }

  // The app's draft of the first estimate (copy-ready). Once the project has its
  // estimate in QuickBooks, the card shows that estimate next to the draft instead,
  // with the office's checks, and the draft folds away under "The app's draft".
  // 2026-11-18: every estimate on the project, one line each (original first,
  // then change orders), expandable to how it ties to its PO. Before the project
  // has an estimate, the app's copy-ready draft of the first one shows instead.
  const EST_ST = { Accepted: C.good, Converted: C.good, Closed: C.good, Pending: C.warn, Rejected: C.quiet };
  function estimatesHtml(x) {
    const tie = (e) => e.ties === "no_po" ? chip("No PO (set)", C.quiet, "Set by hand: this estimate has no PO of its own")
      : e.ties === true ? chip("Ties to PO", C.good) : e.ties === false ? chip("PO differs", C.bad)
      : e.po_number ? chip("PO not on file", C.warn) : chip("No PO", C.quiet);
    // 2026-11-24 (owner): tie the estimate to a PO file by hand when the match misses
    const files = x.po_files || [];
    const tieSel = (e) => {
      const cur = e.po_link ? (e.po_link.no_po ? "none" : String(e.po_link.document_id)) : "auto";
      const auto = e.po_link ? "Automatic match" : `Automatic match${e.po ? ` (${e.po.po_number ? "PO #" + e.po.po_number : e.po.filename})` : " (none found)"}`;
      return `<label class="flex flex-wrap items-center gap-2 text-xs mt-2"><span class="font-semibold text-black/60">Tie to PO</span>
        <select class="input text-xs py-1" data-potie="${escapeHtml(e.qbo_id)}" style="width:auto;max-width:min(100%,360px)">
          <option value="auto"${cur === "auto" ? " selected" : ""}>${escapeHtml(auto)}</option>
          ${files.map((f) => `<option value="${f.document_id}"${cur === String(f.document_id) ? " selected" : ""}>${escapeHtml([f.po_number ? "PO #" + f.po_number : f.filename, f.total != null ? money2(f.total) : null, f.po_number ? f.filename : null].filter(Boolean).join(" · "))}</option>`).join("")}
          <option value="none"${cur === "none" ? " selected" : ""}>No PO for this estimate</option>
        </select>
        ${e.po_link ? `<span class="text-black/45">set by ${escapeHtml(e.po_link.by || "someone")} ${day(e.po_link.at)}</span>` : ""}</label>`;
    };
    const ico = (ok) => ok === true ? ICON.done : ok === false ? ICON.review || ICON.todo : ICON.todo;
    // 2026-12-04 (#38): money the customer pays that goes straight back out (a permit)
    const ptBox = (e) => `<div class="su-pt mt-3${e.pass_through_suggest ? " su-pt-sug" : ""}">
        <label class="flex items-start gap-2 text-sm"><input type="checkbox" data-pt="${escapeHtml(e.qbo_id)}"${e.pass_through ? " checked" : ""}>
          <span><b>Pass-through</b>: the customer pays it and OPI pays it straight back out, like a permit.
          <span class="block text-xs text-black/55">No PM, crew, dates or crew pay for this estimate. Cash Flow counts it once it's invoiced, with a bill for the same amount going out two weeks after the customer pays, so it isn't income.</span></span></label>
        ${e.pass_through ? `<div class="text-xs text-black/45 mt-1">Marked by ${escapeHtml(e.pass_through.by || "someone")}${e.pass_through.at ? " " + day(e.pass_through.at) : ""}</div>`
          : e.pass_through_suggest ? `<div class="text-xs mt-1" style="color:#92400e">Every priced line on this estimate is a permit or a GC license, so it's probably a pass-through.</div>` : ""}
      </div>`;
    // 12/8 (#46): pending ones are listed in the "Pending: not approved yet" group below
    const rows = x.estimates.filter((e) => e.status !== "Pending").map((e) => {
      const off = !["Accepted", "Converted", "Closed", "Pending"].includes(e.status);
      return `<details class="su-est${off ? " su-est-off" : ""}">
        <summary>
          <span class="su-est-no">#${escapeHtml(e.doc_number || "")}</span>
          ${chip(e.original ? "Original" : "Change order", e.original ? C.info : C.quiet)}
          <span class="text-xs text-black/55">${day(e.date)}</span>
          ${chip(e.status || "?", EST_ST[e.status] || C.quiet)}
          ${e.reopened ? chip("Re-review", C.bad, "This estimate sent the job back for re-review") : ""}
          ${e.pass_through ? chip("Pass-through", C.info, "Billed to the customer and paid straight back out: no crew, PM or dates, and Cash Flow nets it to zero")
            : e.pass_through_suggest ? chip("Pass-through?", C.warn, "Every priced line is a permit or GC license. Open it to mark it pass-through.") : ""}
          <span class="ml-auto flex items-center gap-2">${off ? "" : tie(e)}<b class="tabular-nums">${money2(e.total)}</b></span>
        </summary>
        <div class="su-est-body">
          <div class="text-xs text-black/55">${[e.accepted_date ? `Accepted ${day(e.accepted_date)}` : null, e.created ? `Created ${day(e.created)}` : null,
            e.po_number ? `PO # on the estimate: ${escapeHtml(e.po_number)}` : "No PO number on the estimate"].filter(Boolean).join(" · ")}
            · <button type="button" class="su-linkbtn" data-est-pane="${escapeHtml(String(e.qbo_id))}">See the estimate line by line</button></div>
          <div class="grid gap-1 mt-2">${e.checks.map((c) => `<div class="flex items-start gap-2 text-sm">${ico(c.ok)}<span>${escapeHtml(c.text)}</span></div>`).join("")}</div>
          <div class="su-est-terms mt-2">
            <div><span>Estimate terms</span>${escapeHtml(e.terms?.text || "Not on the estimate")}</div>
            <div><span>PO terms</span>${e.po ? escapeHtml(e.po.terms?.text || "Not found on the PO") : "No PO on file"}</div>
          </div>
          ${e.po ? `<button type="button" class="pd-btn mt-2" data-doc="${e.po.document_id}" data-fn="${escapeHtml(e.po.filename)}">${DOC_ICON || ""} Open the PO</button>` : ""}
          ${off || !files.length ? "" : tieSel(e)}
          ${["Accepted", "Converted", "Closed"].includes(e.status) ? ptBox(e) : ""}
        </div>
      </details>`;
    }).join("");
    return `<div class="su-est-tot">
        <div><span>Contract (accepted)</span><b>${money2(x.accepted_total)}</b><em>${x.accepted_n} estimate${x.accepted_n === 1 ? "" : "s"}</em></div>
        ${x.pending_n ? `<div><span>Pending</span><b>${money2(x.pending_total)}</b><em>${x.pending_n} not accepted yet</em></div>` : ""}
        ${x.other_n ? `<div><span>Rejected / other</span><b>${x.other_n}</b><em>not counted</em></div>` : ""}
      </div>
      <div class="grid gap-1.5 mt-3">${rows}</div>
      <div data-pcp-slot></div>
      <div class="text-[11px] text-black/45 mt-2">Amounts are QuickBooks' bottom line, so discounts and deducts count. Open a line to see how it ties to its PO.</div>`;
  }

  async function bodyEstimate(j, body) {
    if (j.project_qbo_id) {
      const x = await api(`/setup/job/${encodeURIComponent(j.key)}/estimates`);
      if ((x.estimates || []).length) {
        const paint = (data, openId) => {
          body.innerHTML = estimatesHtml(data);
          wireDocs(body);
          mountPendingPlans(body.querySelector("[data-pcp-slot]"), j.project_qbo_id, { mode: "estimate", openOffer: openEstimateOfferModal });
          if (openId) body.querySelector(`[data-potie="${CSS.escape(openId)}"],[data-pt="${CSS.escape(openId)}"]`)?.closest("details")?.setAttribute("open", "");
          body.querySelectorAll("[data-pt]").forEach((cb) => cb.addEventListener("change", async () => {
            const q = cb.dataset.pt, on = cb.checked;
            cb.disabled = true;
            try {
              const r = await api(`/setup/job/${encodeURIComponent(j.key)}/estimate/${encodeURIComponent(q)}/pass-through`, { method: "POST", body: JSON.stringify({ on }) });
              toast(on ? "Marked pass-through. Its PM, crew, dates and crew pay steps are no longer needed." : "No longer pass-through.");
              paint(r, q);
              reloadJob(j.key);
            } catch (er) { cb.disabled = false; cb.checked = !on; toast(`Couldn't save: ${er?.message || er}`); }
          }));
          body.querySelectorAll("[data-potie]").forEach((sel) => sel.addEventListener("change", async () => {
            const v = sel.value, q = sel.dataset.potie;
            const payload = v === "auto" ? { clear: true } : v === "none" ? { no_po: true } : { document_id: Number(v) };
            sel.disabled = true;
            try {
              const r = await api(`/setup/job/${encodeURIComponent(j.key)}/estimate/${encodeURIComponent(q)}/po`, { method: "POST", body: JSON.stringify(payload) });
              toast(v === "auto" ? "Back to the automatic match." : "Saved.");
              paint(r, q);
            } catch (er) { sel.disabled = false; toast(`Couldn't save: ${er?.message || er}`); }
          }));
        };
        paint(x);
        return;
      }
    }
    const d = await getDraft(j);
    const canSync = hasCapability("qbo.sync");
    body.innerHTML = `<div class="flex flex-wrap items-center gap-2"><div class="text-xs text-black/55 flex-1">Not in QuickBooks yet. The app drafted it from the estimator's estimate and the PO: copy it in, then this step ticks itself after the next sync (or press Sync now).</div>
        ${canSync && j.project_qbo_id ? `<button class="pd-btn" data-qbosync title="Pull the latest estimates and invoices from QuickBooks now">Sync now</button>` : ""}</div>
      <div data-draft class="mt-2"></div>
      ${noteForm(j, "qbo_estimate", "Estimate not done yet?")}`;
    draftHtml(j, d, body.querySelector("[data-draft]"));
    wireNoteForm(j, body);
    body.querySelector("[data-qbosync]")?.addEventListener("click", async (e) => {
      const b = e.currentTarget; b.disabled = true; b.textContent = "Syncing…";
      try { await api("/qbo/sync/transactions", { method: "POST" }); delete st.cache[`draft:${j.key}`]; await reloadJob(j.key); toast("QuickBooks synced."); bodyEstimate(D?.j || j, body); }
      catch (er) { b.disabled = false; b.textContent = "Sync now"; toast(`Couldn't sync: ${er?.message || er}`); }
    });
  }

  function draftHtml(j, d, el) {
    if (!d.groups) {
      el.innerHTML = `${(d.warnings || []).map((w) => `<div class="su-warn">${escapeHtml(w)}</div>`).join("")}`;
      return;
    }
    const site = (j.project_name || "").split(" - ").slice(1).join(" - ");
    const steps = [
      j.project_qbo_id ? null : `In QuickBooks, add a project under <b>${escapeHtml(d.source?.customer || j.dealer || "the dealer")}</b> named <b>${escapeHtml(`${j.quote_number} - ${site || j.title}`)}</b>.`,
      `Copy estimate <b>#${escapeHtml(d.source?.doc_number || j.quote_number)}</b> onto the project with the PO line at the top and the line amounts below (OH&amp;P spread into the other lines).`,
      d.first_invoice?.amount ? `Send the first invoice: <b>${d.first_invoice.percent}% = ${money2(d.first_invoice.amount)}</b> (per the payment terms).` : null,
    ].filter(Boolean);
    el.innerHTML = `
      ${(d.warnings || []).map((w) => `<div class="su-warn">${escapeHtml(w)}</div>`).join("")}
      <ol class="su-howto">${steps.map((x) => `<li>${x}</li>`).join("")}</ol>
      <div class="text-xs mt-2 flex flex-wrap gap-x-6 gap-y-1"><span><span class="text-black/45">From:</span> estimate #${escapeHtml(d.source?.doc_number || "")} on ${escapeHtml(d.source?.customer || "")} (${escapeHtml(d.source?.status || "")}, ${money2(d.source?.total)})</span>
        ${d.po ? `<span><span class="text-black/45">PO:</span> ${escapeHtml(d.po.po_number || "number not read")} · ${d.po.total != null ? money2(d.po.total) : "total not read"}</span>` : ""}</div>
      <div class="su-poline mt-2"><div class="text-[10px] uppercase tracking-wide font-bold text-black/45">PO line (top of the estimate)</div>
        <pre>${escapeHtml(d.po_line || "")}</pre>${copyBtn(d.po_line || "", "Copy line")}</div>
      <div class="overflow-x-auto mt-2"><table class="w-full text-xs su-table">
        <thead><tr><th class="text-left">Group / line</th><th class="text-right">Quote</th><th class="text-right">Project estimate</th><th></th></tr></thead>
        <tbody>${d.groups.map((g) => `
          <tr class="su-grp"><td>${escapeHtml(g.name)}${g.ohp_spread ? ` <span class="text-black/45 font-normal">· OH&amp;P ${money0(g.ohp_spread)} spread</span>` : ""}</td><td></td><td class="text-right tabular-nums">${money2(g.total)}</td><td></td></tr>
          ${g.lines.filter((l) => Math.abs(l.amount) > 0.004 || Math.abs(l.was) > 0.004).map((l) => `<tr><td class="pl-4">${escapeHtml(l.item || "")}</td>
            <td class="text-right tabular-nums text-black/50">${money2(l.was)}</td><td class="text-right tabular-nums font-semibold${l.amount !== l.was ? " text-sky-800" : ""}">${money2(l.amount)}</td>
            <td class="text-right">${copyBtn(l.amount.toFixed(2))}</td></tr>`).join("")}`).join("")}
          <tr class="su-total"><td>Total</td><td class="text-right tabular-nums text-black/50">${money2(d.groups.reduce((t, g) => t + g.lines.reduce((u, l) => u + l.was, 0), 0))}</td><td class="text-right tabular-nums">${money2(d.total)}</td><td></td></tr>
        </tbody></table></div>
      ${d.terms ? `<div class="text-xs text-black/55 mt-2"><span class="font-semibold text-black/70">Payment terms:</span> ${escapeHtml(d.terms.replace(/\s+/g, " ").slice(0, 220))}</div>` : ""}`;
    wireCopy(el);
  }

  // 2026-11-18: one line per accepted estimate: its first invoice from QuickBooks
  // (number, amount, sent, due, expected, terms, status; expected editable while
  // unpaid), or, if none yet, whether one is needed (the app's default from the
  // billing rule, or the office's choice) and the planned first row.
  async function bodyFirstInvoice(j, body) {
    if (!j.project_qbo_id) {
      body.innerHTML = `<div class="text-sm text-black/55">Opens once the project is in QuickBooks.</div>${noteForm(j, "first_invoice", "First invoice not sent yet?")}`;
      wireNoteForm(j, body);
      return;
    }
    const fi = await api(`/setup/job/${encodeURIComponent(j.key)}/first-invoice`);
    const ests = fi.estimates || [];
    const dateIn = (name, v, label, hint) => `<label class="text-xs grid gap-1"><span class="text-black/55" title="${escapeHtml(hint || "")}">${label}</span><input type="date" name="${name}" value="${escapeHtml(v || "")}" class="input text-sm"></label>`;
    const stCls = (s) => s === "Paid" ? C.good : s === "Partly paid" ? C.info : C.warn;
    const rows = ests.map((e) => {
      const head = `<td><button type="button" class="ap-est-link" data-est-pane="${escapeHtml(String(e.qbo_id))}" title="See this estimate line by line"><b>#${escapeHtml(e.doc_number || "")}</b></button> ${chip(e.change_order ? "Change order" : "Original", e.change_order ? C.quiet : C.info)}<div class="text-[11px] text-black/50 tabular-nums">${money0(e.total)}</div></td>`;
      if (e.invoice) {
        const i = e.invoice, open = i.balance > 0.01;
        return `<tr>${head}
          <td class="font-semibold">#${escapeHtml(i.doc_number || "")}</td>
          <td class="text-right tabular-nums">${money2(i.amount)}${i.pct != null ? `<div class="text-[11px] text-black/45">${i.pct}%</div>` : ""}</td>
          <td>${day(i.date)}</td><td>${day(i.due)}</td>
          <td>${open ? `<input type="date" class="input text-xs py-1" data-invexp="${escapeHtml(i.qbo_id)}" value="${escapeHtml(i.expected || "")}" title="When the money is expected to land (blank = the due date). Cash Flow follows.">${i.expected_set ? "" : `<div class="text-[10px] text-black/40">same as the due date</div>`}` : `<span class="text-black/45">—</span>`}</td>
          <td>${escapeHtml(i.terms || "—")}</td>
          <td>${chip(i.status, stCls(i.status))}${i.balance > 0.01 && i.balance < i.amount - 0.01 ? `<div class="text-[11px] text-black/50">${money2(i.balance)} open</div>` : ""}</td></tr>`;
      }
      const sel = `<select class="input text-xs py-1" data-need="${escapeHtml(e.qbo_id)}" title="${escapeHtml(e.default_reason)}">
          <option value="needed"${e.need === "needed" ? " selected" : ""}>Needs a first invoice${!e.need_set && e.need === "needed" ? " (default)" : ""}</option>
          <option value="not_needed"${e.need === "not_needed" ? " selected" : ""}>No first invoice needed${!e.need_set && e.need === "not_needed" ? " (default)" : ""}</option>
        </select>${e.need_set ? ` <button type="button" class="su-linkbtn" data-needreset="${escapeHtml(e.qbo_id)}" title="Back to the app's default: ${escapeHtml(e.default_reason)}">reset</button>` : ""}`;
      const p = e.planned;
      return `<tr class="${e.need === "needed" ? "su-diff" : ""}">${head}
        <td colspan="7"><div class="flex flex-wrap items-center gap-2">${chip(e.need === "needed" ? "Not sent yet" : "Not needed", e.need === "needed" ? C.warn : C.quiet)} ${sel}
          <span class="text-[11px] text-black/50">${e.need_set ? `Set by ${escapeHtml(shortWho(e.need_by || ""))}` : escapeHtml(e.default_reason)}</span></div>
          ${e.need === "needed" && p ? `<form class="flex flex-wrap gap-2 items-end mt-2" data-msform="${p.id}">
            <div class="text-xs"><div class="text-black/55">Planned</div><b class="tabular-nums">${money2(p.amount)}</b>${p.pct != null ? ` <span class="text-black/45">(${p.pct}%)</span>` : ""}</div>
            ${dateIn("invoice_date", p.invoice_date, "Send date")}${dateIn("due_date", p.due_date, "Due date")}${dateIn("expected_paid_date", p.expected_paid_date, "Expected paid", "Blank = the due date")}
            <button type="submit" class="pd-btn">Save dates</button></form>` : ""}</td></tr>`;
    }).join("");
    // 2026-12-03 (feedback #8): QuickBooks is read nightly; say when, and pull
    // an invoice sent since then on demand
    const qs = fi.qbo_synced || {};
    const canSync = hasCapability("qbo.sync");
    const syncLine = `<div class="flex flex-wrap items-center gap-2 mb-2 text-[11px] text-black/55">
        <span>QuickBooks last read ${qs.at ? `<b class="text-ink-900">${escapeHtml(ago(qs.at))}</b>` : "<b>never</b>"}${qs.last_failed ? ` <span class="text-rose-700">(the last try failed)</span>` : ""}. An invoice sent since then shows after the next read.</span>
        ${canSync ? `<button type="button" class="pd-btn" data-fisync title="Read the latest estimates and invoices from QuickBooks now">Sync now</button>` : `<span>The nightly read runs at 3 AM.</span>`}</div>`;
    body.innerHTML = syncLine + (ests.length ? `
      <div class="overflow-x-auto"><table class="w-full text-xs su-table">
        <thead><tr><th class="text-left">Estimate</th><th class="text-left">Invoice</th><th class="text-right">Amount</th><th class="text-left">Sent</th><th class="text-left">Due</th><th class="text-left">Expected paid</th><th class="text-left">Terms</th><th class="text-left">Status</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
      <div class="text-[11px] text-black/45 mt-1">Each accepted estimate's first invoice in QuickBooks. Change orders and small estimates are billed once, at completion, so they need no first invoice unless you say so. For one that does, its Send, Due and Expected paid dates here are the first row of its invoice schedule. Expected paid dates feed Billing &amp; Schedule and Cash Flow.</div>
      ${noteForm(j, "first_invoice", "First invoice not sent yet?")}`
      : `<div class="text-sm text-black/55">No accepted estimate on the project yet.</div>${noteForm(j, "first_invoice", "First invoice not sent yet?")}`);
    wireNoteForm(j, body);
    body.querySelector("[data-fisync]")?.addEventListener("click", async (e) => {
      const b = e.currentTarget; b.disabled = true; b.textContent = "Reading QuickBooks…";
      try {
        await api("/qbo/sync/transactions", { method: "POST" });
        delete st.cache[`draft:${j.key}`];
        await reloadJob(j.key);
        toast("QuickBooks read.");
        bodyFirstInvoice(D?.j || j, body);
      } catch (er) { b.disabled = false; b.textContent = "Sync now"; toast(`Couldn't sync: ${er?.message || er}`); }
    });
    const after = async (msg) => { toast(msg); await reloadJob(j.key); };
    body.querySelectorAll("[data-invexp]").forEach((inp) => inp.addEventListener("change", async () => {
      try {
        await api(`/invoices/qbo-invoice/${encodeURIComponent(inp.dataset.invexp)}/expected`, { method: "PATCH", body: JSON.stringify({ expected_paid_date: inp.value || null, via: "project_setup" }) });
        toast(inp.value ? "Expected date saved. Cash Flow follows." : "Expected date cleared: back to the due date.");
      } catch (e) { toast(`Couldn't save: ${e?.message || e}`); }
    }));
    body.querySelectorAll("[data-need]").forEach((sel) => sel.addEventListener("change", async () => {
      try {
        await api(`/setup/job/${encodeURIComponent(j.key)}/first-invoice/${encodeURIComponent(sel.dataset.need)}/need`, { method: "POST", body: JSON.stringify({ need: sel.value }) });
        await after(sel.value === "needed" ? "Marked: needs a first invoice." : "Marked: no first invoice needed.");
      } catch (e) { toast(`Couldn't save: ${e?.message || e}`); }
    }));
    body.querySelectorAll("[data-needreset]").forEach((b) => b.addEventListener("click", async () => {
      try {
        await api(`/setup/job/${encodeURIComponent(j.key)}/first-invoice/${encodeURIComponent(b.dataset.needreset)}/need`, { method: "POST", body: JSON.stringify({ need: null }) });
        await after("Back to the app's default.");
      } catch (e) { toast(`Couldn't save: ${e?.message || e}`); }
    }));
    body.querySelectorAll("[data-msform]").forEach((f) => f.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(f), patch = {};
      for (const [k, v] of fd.entries()) patch[k] = v || null;
      try {
        const r = await api(`/invoices/milestone/${f.dataset.msform}`, { method: "PATCH", body: JSON.stringify({ ...patch, via: "project_setup" }) });
        for (const k of ["invoice_date", "due_date", "expected_paid_date"]) {
          const inp = f.querySelector(`[name="${k}"]`);
          if (inp && r && k in r) inp.value = r[k] || "";
        }
        toast(r && r.due_from_terms ? `Saved. Due date set from the terms (${r.due_from_terms.replace("due = ", "")}).` : "Saved. Billing & Schedule and Cash Flow follow.");
      } catch (e) { toast(`Couldn't save: ${e?.message || e}`); }
    }));
  }

  // Each Assignment card shows only its part of the assignment editor (the same
  // editor as the project workspace), and each Schedules card only its part of
  // the Billing panel.
  // 12/8: switch the Dates, Crew and Schedules cards between the new panel and the old editors
  function switchView(old) {
    // keep the cards that were open (the redraw would otherwise only open the next step to do)
    const box = document.getElementById("suDetail");
    const was = [...(box?.querySelectorAll(".sc.open[data-sc]") || [])].map((c) => c.dataset.sc);
    const y = window.scrollY;
    setOldView(old); renderDetail();
    was.forEach((k) => { if (D?.cards && !D.cards.isOpen(k)) D.cards.open(k, { scroll: false }); });
    window.scrollTo(0, y);
  }
  function mountPart(j, slot, show, intro) {
    if (!slot) return;
    if (!j.project_internal_id) { slot.innerHTML = `<div class="text-xs text-black/50">Opens once the project is in QuickBooks.</div>`; return; }
    if (slot._apMount) { slot._apMount(true); return; }   // the new view's Job details drawer: its own editor, fresh data
    slot.classList.add("su-embed");
    slot._apPart = { show, intro };     // so another card's change can remount it (#18)
    if (!slot.dataset.ap && !useOldView() && j.project_qbo_id && (show.includes("dates") || show.includes("crew"))) {
      mountSchedulePanel(slot, j.project_qbo_id, { parts: ["who"], internalId: j.project_internal_id, oldView: () => switchView(true),
        onChange: (kind) => { if (kind === "assign") onAssignChange(j, show); } });
      return;
    }
    // 12/10: the step sections leave Park / Cancel to the header's More menu
    mountAssignmentPanel(slot, j.project_internal_id, () => onAssignChange(j, show), { show, intro, ...(slot.dataset.ap ? { noHoldCancel: true } : {}), ...(slot._apExtra || {}) });
  }
  function onAssignChange(j, from = []) {
    clearTimeout(st.assignTimer);
    st.assignFrom = new Set([...(st.assignFrom || []), ...from]);
    st.assignTimer = setTimeout(async () => {
      const before = D?.j;
      const changed = st.assignFrom; st.assignFrom = null;
      // 2026-12-02 (feedback #9): the "why did it move?" form shows straight
      // away, right under the dates just edited. Loading it records the change
      // on the server, so it goes first and the job row below already counts it.
      const dc = document.querySelector('#suDetail .sc[data-sc="dates"] [data-dchanges]');
      if (dc) await loadDateChanges(D?.j || j, dc);
      else if (D?.newView && j.project_qbo_id) await api(`/setup/job/${encodeURIComponent(j.key)}/dates`).catch(() => null);
      await reloadJob(j.key);
      const fresh = D?.j;
      // 12/8 new view: a date change to answer opens the Dates step (its why form)
      if (D?.newView && fresh && (fresh.unanswered_dates || 0) > (before?.unanswered_dates || 0) && !D.cards.isOpen("dates")) D.cards.open("dates");
      // 12/10: the editors are separate from the money panel: it follows their saves
      // (not its own: a change made in the panel already redrew it)
      if (D?.newView && fresh) {
        if ([...changed].some((k) => k !== "panel")) document.querySelector("#suDetail [data-spmain]")?._spReload?.("assign");
        const ps = document.querySelector("#suDetail [data-pkgsum]");
        if (ps) loadPkgSum(fresh, ps);
        // 12/11: the estimates → packages table, the PM table and the crew picker follow
        if (!changed.has("estpk")) { const ep = document.querySelector("#suDetail [data-estpk]"); if (ep) paintEstPk(fresh, ep); }
        if (!changed.has("pmtbl")) { const pt = document.querySelector("#suDetail [data-pmtbl]"); if (pt) paintPmTable(fresh, pt); }
        if (changed.has("crew") || changed.has("dates")) D.bundleP = null;
      }
      // 2026-11-19 (owner): the PM and crew availability follow every change
      // (a PM just picked shows this job in their list straight away).
      if (fresh) {
        delete st.cache[`ranges:${fresh.key}`];
        const av = document.querySelector('#suDetail .sc[data-sc="crew"] [data-avail]');
        if (av && fresh.start) mountAvail(fresh, av.closest(".sc"));
        const pm = document.querySelector('#suDetail .sc[data-sc="pm"] [data-pms]');
        if (pm) { st.cache.pms = null; mountAvail(fresh, pm.closest(".sc")); }
        // 2026-12-03 (feedback #18): the other cards' editors (dates, PM, crew,
        // details) are separate copies: redraw them so a package or date range
        // added in one shows in the rest. The card that changed redraws itself.
        document.querySelectorAll("#suDetail .sc [data-part].su-embed").forEach((slot) => {
          const p = slot._apPart;
          if (!p || p.show.some((k) => changed.has(k))) return;
          mountPart(fresh, slot, p.show, p.intro);
        });
        // Schedules are built from the packages' dates: rebuild the open ones
        // after a dates / package change, or once the job first has dates.
        const datesMoved = changed.has("dates") || (!!fresh.start !== !!before?.start)
          || fresh.start !== before?.start || fresh.end !== before?.end;
        // 12/8 (#43): a crew company change redraws the crew payments card (its
        // crew, schedule and offer follow the estimate's crew).
        const crewMoved = changed.has("crew");
        if (datesMoved || crewMoved) {
          for (const key of SCHED_STEPS) {
            if (!datesMoved && key !== "crew_schedule") continue;
            const body = document.querySelector(`#suDetail .sc[data-sc="${key}"] > .sc-body`);
            if (body && body.querySelector("[data-billing-slot]")) bodySchedule(fresh, body, key);
          }
        }
      }
    }, 600);
  }
  // 2026-11-24 (owner): availability per date range. A long job with breaks is
  // never free for its whole span, and a change order is about its own dates;
  // defaults to the next range that isn't finished, with the whole job a click away.
  async function availRanges(j) {
    const k = `ranges:${j.key}`;
    if (!st.cache[k]) st.cache[k] = (j.project_qbo_id ? api(`/setup/job/${encodeURIComponent(j.key)}/dates`).then((d) => d.lines || []) : Promise.resolve([])).catch(() => []);
    return (await st.cache[k]).filter((l) => l.start_date && l.end_date)
      .map((l) => ({ start: String(l.start_date).slice(0, 10), end: String(l.last_day || l.end_date).slice(0, 10), status: l.status }));
  }
  function pickRange(j, lines) {
    const cur = (st.availRange || {})[j.key];
    if (cur === "all" || lines.length < 2) return { start: j.start, end: j.end, all: true };
    if (cur != null && lines[cur]) return { ...lines[cur], idx: cur };
    const today = new Date().toISOString().slice(0, 10);
    let idx = lines.findIndex((l) => l.status !== "completed" && l.end >= today);
    if (idx < 0) idx = lines.length - 1;
    return { ...lines[idx], idx };
  }
  async function mountAvail(j, box) {
    if (!box) return;
    const lines = await availRanges(j);
    const sel = pickRange(j, lines);
    const jr = { ...j, start: sel.start, end: sel.end };
    const rg = box.querySelector("[data-ranges]");
    if (rg) {
      const b = (label, v, on, title) => `<button type="button" class="su-rchip${on ? " on" : ""}" data-rng="${v}" title="${escapeHtml(title || "")}">${label}</button>`;
      rg.innerHTML = lines.length < 2 ? "" : `<div class="flex flex-wrap gap-1.5 mt-2">${lines.map((l, i) =>
        b(`#${i + 1} · ${day(l.start)} to ${day(l.end)}`, i, sel.idx === i, l.status === "completed" ? "Finished" : "")).join("")}${b("Whole job", "all", !!sel.all, `${day(j.start)} to ${day(j.end)}`)}</div>`;
      rg.querySelectorAll("[data-rng]").forEach((x) => x.addEventListener("click", () => {
        st.availRange = { ...(st.availRange || {}), [j.key]: x.dataset.rng === "all" ? "all" : Number(x.dataset.rng) };
        document.querySelectorAll('#suDetail .sc[data-sc="crew"], #suDetail .sc[data-sc="pm"]').forEach((sc) => mountAvail(j, sc));
      }));
    }
    const t = box.querySelector("[data-rangetitle]");
    if (t) t.textContent = jr.start ? ` · ${day(jr.start)} to ${day(jr.end)}` : "";
    const crewEl = box.querySelector("[data-avail]"), pmEl = box.querySelector("[data-pms]");
    if (crewEl && jr.start) loadAvailability(jr, crewEl);
    if (pmEl) loadPmWorkload(jr, pmEl);
  }
  const partSlot = (title) => `<div class="su-sub mt-3"><h4 class="font-bold text-sm">${title}</h4><div data-part class="mt-2"></div></div>`;

  async function bodyPm(j, body) {
    body.innerHTML = `<div class="su-sub"><h4 class="font-bold text-sm">PM availability<span data-rangetitle></span></h4>
        <div class="text-xs text-black/55 mt-0.5">Each PM's running and upcoming jobs and how many overlap these dates. Click a PM for their jobs on a timeline.</div>
        <div data-ranges></div>
        <div data-pms class="text-xs text-black/45 mt-2">Loading…</div></div>${partSlot("Assign the PM(s)")}`;
    mountAvail(j, body);
    mountPart(j, body.querySelector("[data-part]"), ["pm"], "Pick the PM for each estimate, or set one PM for all of them. A PM can be set before there are dates. Saves as you go.");
  }
  const CREW_INTRO = "Two things are set here. Per estimate: the crew company that gets paid for it (its crew payments and offer follow it), or set one for all. Per date range (below each package): who is on site (crew boss, leads, slots). They're usually the same company; an estimate whose paid crew isn't on site in its package is flagged. A crew needs dates, so set each package's dates first; the list is sorted by who's free. The offer is sent per estimate from Schedules → Crew payments.";
  async function bodyCrew(j, body) {
    // 12/6: the crew mismatch shown in the header also shows here, where it's fixed
    const diffs = j.crew_diffs || [];
    body.innerHTML = `
      ${diffs.length ? `<div class="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 mb-2 text-xs text-amber-900"><b>Crew paid differs.</b> ${diffs.map((x) => escapeHtml(x)).join(" · ")}. Check which crew is right before sending the offer; the Job Schedule is reference only.</div>` : ""}
      <div class="su-sub"><h4 class="font-bold text-sm">Crew availability<span data-rangetitle></span></h4>
        <div class="text-xs text-black/55 mt-0.5">${j.start ? "Pick a date range. Click a crew to see each day (each week on long jobs) and what they're booked on. This job's own bookings don't count." : ""}</div>
        <div data-ranges></div>
        <div data-avail class="text-xs text-black/45 mt-1.5">${j.start ? "Loading…" : "Set the dates first (Start and end dates) to see which crews are free."}</div></div>
      ${partSlot("Crew company per estimate")}`;
    if (j.start) mountAvail(j, body);
    mountPart(j, body.querySelector("[data-part]"), ["crew"], CREW_INTRO);
  }
  async function bodyDates(j, body) {
    body.innerHTML = `<div class="text-xs text-black/55">${j.target_start ? `The quote targeted ${day(j.target_start)} to ${day(j.target_end)}${j.labor_days ? ` (${j.labor_days} labor days${j.travel_days ? `, ${j.travel_days} travel` : ""})` : ""}. ` : ""}Quoted end = the end the price was built on (green on the Job Schedule). Overage days = calendar days worked past it (orange). Moving a date sends the job back here and asks why.</div>
      ${partSlot("Start, end and overage for each set of dates")}
      <div data-pcp-slot></div>
      <div data-dchanges class="mt-2"></div>`;
    if (j.project_qbo_id) loadDateChanges(j, body.querySelector("[data-dchanges]"));
    // the new view shows the pending change orders in their own card
    if (j.project_qbo_id && useOldView()) mountPendingPlans(body.querySelector("[data-pcp-slot]"), j.project_qbo_id, { mode: "dates", openOffer: openEstimateOfferModal });
    mountPart(j, body.querySelector("[data-part]"), ["dates"], "Each package has its own dates; a change order with its own dates gets its own package. Overage days are only for running past the scheduled end without a change order. Changes save, with why they moved.");
  }
  async function bodyDetails(j, body) {
    body.innerHTML = `<div class="text-xs text-black/55">Wire guidance, travel days and equipment, then press "Mark checked". Hints below come from the PO and the estimate.</div>
      <div data-hints class="mt-2 text-xs text-black/45">${j.project_qbo_id || j.opportunity_id ? "Looking for hints…" : ""}</div>
      ${partSlot("Job details")}`;
    loadHints(j, body.querySelector("[data-hints]"));
    mountPart(j, body.querySelector("[data-part]"), ["details"], "Wire guidance, travel days and equipment for each package (shared by its estimates).");
  }
  async function bodySchedule(j, body, key) {
    const only = { invoice_schedule: "invoice", crew_schedule: "crew", expense_schedule: "expense" }[key];
    const what = { invoice: "The customer invoices: contract value, dates, what's paid, sent and due, the invoice schedule (edit any row), the QuickBooks invoices and pending change orders.",
      crew: "The crew payment schedule per estimate: pay date, amount, the date the crew sends its invoice, and a comment (payroll Fridays). Each estimate's offer is sent from its card: the offer email carries the schedule as a table, and marking it sent saves the email and the schedule in the job's 7 Notes folder.",
      expense: "The expense schedule per item: lodging on Hotel Engine's monthly statements; materials, propane, rentals and travel at each month-end. Edit any row; ↺ takes a row back to the app's plan." }[only];
    body.innerHTML = `<div class="text-xs text-black/55">${what} Check it, fix any date or amount, then press "Mark reviewed".</div><div data-billing-slot class="mt-2"></div>`;
    const slot = body.querySelector("[data-billing-slot]");
    if (!j.project_qbo_id || !j.start) { slot.innerHTML = `<div class="text-xs text-black/50">${j.project_qbo_id ? "Set the start and end dates first. The schedules are built from them." : "Opens once the project is in QuickBooks and has dates."}</div>`; return; }
    slot.classList.add("su-embed");
    if (!useOldView()) {
      mountSchedulePanel(slot, j.project_qbo_id, { parts: only === "invoice" ? ["needs", "money"] : ["money"], tab: { invoice: "inv", crew: "crew", expense: "exp" }[only],
        internalId: j.project_internal_id, oldView: () => switchView(true) });
      return;
    }
    mountBillingPanel(slot, j.project_qbo_id, { only });
  }

  // ── Date changes: why it moved, change order? (and the end-date history) ─
  async function loadDateChanges(j, el) {
    if (!el) return;
    let d;
    try { d = await api(`/setup/job/${encodeURIComponent(j.key)}/dates`); }
    catch (e) { el.textContent = `Couldn't load the date history: ${e?.message || e}`; return; }
    const open = d.changes.filter((c) => !c.answered_at);
    const seen = new Set((el.dataset.open || "").split(",").filter(Boolean));
    const fresh = el.dataset.loaded ? open.find((c) => !seen.has(String(c.id))) : null;
    el.dataset.open = open.map((c) => c.id).join(",");
    el.dataset.loaded = "1";
    el._dchg = { j, d };
    renderDateChanges(el, fresh);
  }
  // 12/11: the Dates step's package blocks redraw after each save: put their
  // "why did it move?" forms back from the last load
  function paintDchg() {
    const el = document.querySelector('#suDetail .sc[data-sc="dates"] [data-dchanges]');
    if (el && el._dchg) renderDateChanges(el, null);
  }
  function renderDateChanges(el, fresh) {
    const { j, d } = el._dchg;
    const reasons = d.reasons || [];
    const open = d.changes.filter((c) => !c.answered_at);
    const done = d.changes.filter((c) => c.answered_at);
    const rlabel = Object.fromEntries(reasons);
    const coTxt = { yes: "change order needed", no: "no change order", sent: "change order already sent" };
    const who = (c) => escapeHtml(c.source === "job_schedule" ? "from the Job Schedule" : shortWho(c.changed_by || ""));
    const reasonOpts = `<option value="">Pick one…</option>${reasons.filter(([k]) => k !== "on_hold").map(([k, l]) => `<option value="${k}">${escapeHtml(l)}</option>`).join("")}`;
    const coOpts = `<option value="">Pick one…</option><option value="no">No</option><option value="yes">Yes (opens a to-do)</option><option value="sent">Already sent</option>`;
    const fields = (btn) => `<div class="flex flex-wrap gap-2 items-end">
            <label class="text-xs grid gap-1"><span class="text-black/55">Why did it move?</span><select name="reason" class="input text-sm" required>${reasonOpts}</select></label>
            <label class="text-xs grid gap-1"><span class="text-black/55">Change order needed?</span><select name="co" class="input text-sm" required>${coOpts}</select></label>
            <label class="text-xs grid gap-1" style="flex:1;min-width:180px"><span class="text-black/55">Note</span><input name="note" class="input text-sm" placeholder="What happened"></label>
            <button class="btn-primary text-sm" type="submit">${btn}</button>
          </div>`;
    // 12/11 (mock): a change to a package's date range is asked inside that package
    const host = el.closest(".sc");
    const slots = host ? [...host.querySelectorAll("[data-pk-dchg]")] : [];
    const slotOf = new Map();
    for (const s of slots) for (const sid of (s.dataset.sids || "").split(",").filter(Boolean)) slotOf.set(sid, s);
    const placed = open.filter((c) => c.schedule_item_id != null && slotOf.has(String(c.schedule_item_id)));
    const loose = open.filter((c) => !placed.includes(c));
    slots.forEach((s) => { s.innerHTML = ""; });
    for (const c of placed) {
      slotOf.get(String(c.schedule_item_id)).insertAdjacentHTML("beforeend", `<form class="su3-dq" data-answer="${c.id}">
        <div><b>${escapeHtml(c.summary)}</b> <span class="text-black/55">· ${who(c)} ${day(c.changed_at)}. Why did it move?</span></div>
        <div class="flex flex-wrap gap-2 items-center mt-1">
          <select name="reason" class="input text-sm" required aria-label="Why did it move?">${reasonOpts.replace("Pick one…", "Why? Pick one…")}</select>
          <select name="co" class="input text-sm" required aria-label="Change order needed?">${coOpts.replace("Pick one…", "Change order needed?")}</select>
          <input name="note" class="input text-sm" style="flex:1;min-width:160px;width:auto" placeholder="Note: what happened" aria-label="Note">
          <button class="btn-primary text-sm" type="submit">Save</button></div></form>`);
    }
    // 2026-12-03 (feedback #16): two or more open: answer them all at once (the
    // ticked ones), or still one at a time
    const many = open.length >= 2;
    el.innerHTML = `
      ${open.length ? `<div class="su-warn"><b>${open.length} date change${open.length === 1 ? "" : "s"} to answer.</b> Why did it move, and is a change order needed?${placed.length ? " Each is asked inside its package above." : ""} Saving the last answer clears this step.</div>
        ${many ? `<details class="mt-2"><summary class="text-xs font-semibold text-black/60 cursor-pointer">Answer all ${open.length} the same way</summary><form class="su-sub grid gap-2 mt-2" data-answerall>
          <div class="grid gap-1">${open.map((c) => `<label class="inline-flex items-start gap-2 text-sm"><input type="checkbox" class="mt-1" data-pick value="${c.id}" checked>
            <span><b>${escapeHtml(c.summary)}</b> <span class="text-black/50 text-xs">· ${who(c)} ${day(c.changed_at)}</span></span></label>`).join("")}</div>
          ${fields("Save for the ticked ones")}</form></details>` : ""}
        ${loose.length ? `<div class="grid gap-2 mt-2">${loose.map((c) => `<form class="su-sub grid gap-2" data-answer="${c.id}">
          <div class="text-sm"><b>${escapeHtml(c.summary)}</b> <span class="text-black/50 text-xs">· ${who(c)} ${day(c.changed_at)}</span></div>
          ${fields("Save")}</form>`).join("")}</div>` : ""}` : ""}
      ${done.length ? `<details class="mt-2"${open.length || slots.length ? "" : " open"}><summary class="text-xs font-semibold text-black/60 cursor-pointer">Date history (${done.length})</summary>
        <div class="overflow-x-auto mt-1"><table class="w-full text-xs su-table"><thead><tr><th class="text-left">When</th><th class="text-left">Change</th><th class="text-left">Why</th><th class="text-left">By</th></tr></thead>
        <tbody>${done.map((c) => `<tr><td>${day(c.changed_at)}</td><td>${escapeHtml(c.summary)}</td><td>${escapeHtml([rlabel[c.reason_code] || c.reason_code, coTxt[c.co_needed], c.note].filter(Boolean).join(" · "))}</td><td class="text-black/55">${escapeHtml(c.source === "job_schedule" ? "Job Schedule" : c.changed_by || "")}</td></tr>`).join("")}</tbody></table></div></details>` : (open.length || slots.length ? "" : `<div class="text-xs text-black/45">No date changes since setup.</div>`)}`;
    if (fresh) {   // a change just made: bring its form into view and start on "why"
      const f = (host || el).querySelector(`[data-answer="${fresh.id}"]`) || el.querySelector("[data-answerall]");
      f?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      f?.querySelector("select")?.focus({ preventScroll: true });
    }
    el.querySelector("[data-answerall]")?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const f = ev.currentTarget, fd = new FormData(f);
      const ids = [...f.querySelectorAll("[data-pick]:checked")].map((x) => Number(x.value));
      if (!ids.length) { toast("Tick at least one date change."); return; }
      const btn = f.querySelector("button[type=submit]");
      btn.disabled = true;
      try {
        await api(`/setup/job/${encodeURIComponent(j.key)}/date-changes/answer`, { method: "POST",
          body: JSON.stringify({ ids, reason_code: fd.get("reason"), co_needed: fd.get("co"), note: fd.get("note") || null }) });
        await reloadJob(j.key);
        loadDateChanges(D?.j || j, el);
      } catch (e) { btn.disabled = false; toast(`Couldn't save: ${e?.message || e}`); }
    });
    const forms = [...el.querySelectorAll("[data-answer]"), ...slots.flatMap((s) => [...s.querySelectorAll("[data-answer]")])];
    forms.forEach((f) => f.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(f);
      const btn = f.querySelector("button[type=submit]");
      if (btn) btn.disabled = true;
      try {
        await api(`/setup/date-change/${f.dataset.answer}`, { method: "POST", body: JSON.stringify({ reason_code: fd.get("reason"), co_needed: fd.get("co"), note: fd.get("note") || null }) });
        await reloadJob(j.key);
        loadDateChanges(D?.j || j, el);
      } catch (e) { if (btn) btn.disabled = false; toast(`Couldn't save: ${e?.message || e}`); }
    }));
  }

  // ── Job-detail hints from the PO and the estimate ───────────────────────
  async function loadHints(j, el) {
    if (!el || (!j.project_qbo_id && !j.opportunity_id)) return;
    let d;
    try { d = await api(`/setup/job/${encodeURIComponent(j.key)}/hints`); } catch (_) { el.textContent = ""; return; }
    const lab = { wire: "Wire guidance", travel: "Travel", equipment: "Equipment" };
    const any = Object.values(d).some((v) => v.length);
    el.className = "mt-2";
    el.innerHTML = any ? `<div class="su-facts">${Object.entries(lab).map(([k, l]) => `<div><span>${l}</span><b class="font-normal text-xs">${(d[k] || []).length ? d[k].slice(0, 3).map((h) => `<div class="mb-1"><span class="text-black/45">${escapeHtml(h.source)}:</span> ${escapeHtml(h.text)}</div>`).join("") : '<span class="text-black/40">nothing found</span>'}</b></div>`).join("")}</div>`
      : `<div class="text-xs text-black/45">No wire, travel or equipment words in the PO or the estimate.</div>`;
  }

  // 12/11 (mock): Job details shows the hints under each package, one short line
  // per estimate (and the PO under the first package); click a line for all of it
  async function paintPkHints(j, c) {
    const slots = [...((c || document).querySelectorAll("[data-pk-hints]"))];
    if (!slots.length || !D) return;
    if (!j.project_qbo_id && !j.opportunity_id) { slots.forEach((s) => { s.innerHTML = ""; }); return; }
    if (!D.hintsP) D.hintsP = api(`/setup/job/${encodeURIComponent(j.key)}/hints`).catch(() => null);
    const d = await D.hintsP;
    const lab = { wire: "Wire", travel: "Travel", equipment: "Equipment" };
    const bySrc = {};
    for (const [k, list] of Object.entries(d || {})) for (const h of list || []) (bySrc[h.source] ||= []).push({ k, ...h });
    const line = (title, hs) => {
      const short = Object.keys(lab).filter((k) => hs.some((h) => h.k === k)).map((k) => `${lab[k]}: ${hs.find((h) => h.k === k).text}`).join(" · ");
      return `<details><summary><b>${escapeHtml(title)}</b> · ${escapeHtml(short)}</summary>
        <div class="apc-full">${hs.map((h) => `<div><b>${lab[h.k]}:</b> ${escapeHtml(h.text)}</div>`).join("")}</div></details>`;
    };
    for (const s of slots) {
      const docs = (s.dataset.docs || "").split(",").filter(Boolean);
      const parts = [];
      if (s.dataset.first === "1" && bySrc.PO) parts.push(line("From the PO", bySrc.PO));
      for (const doc of docs) { const hs = bySrc[`Estimate #${doc}`]; if (hs) parts.push(line(`From #${doc}`, hs)); }
      s.innerHTML = parts.length ? `<div class="apc-hint">${parts.join("")}</div>`
        : `<div class="text-[11px] text-black/40 pb-1">No wire, travel or equipment words in ${s.dataset.first === "1" ? "the PO or " : ""}this package's estimates.</div>`;
    }
  }

  // ── PM workload (click a PM for their jobs on a timeline) ───────────────
  async function loadPmWorkload(j, el) {
    let d = st.cache.pms;
    try { d = st.cache.pms = d || await api("/tracker/pm-schedule"); }
    catch (e) { el.textContent = "PM workload needs access to the Tracker."; return; }
    const today = d.today, s = j.start, e = j.end;
    const rows = d.pms.map((p) => {
      const live = p.items.filter((i) => i.status !== "completed" && i.status !== "canceled" && (!i.end || i.end >= today));
      const now = live.filter((i) => i.start && i.start <= today);
      const overlap = s && e ? live.filter((i) => i.start && i.end && i.start <= e && i.end >= s && i.entity_id !== j.project_qbo_id) : [];
      const next = live.filter((i) => i.start && i.start > today).length;
      return { p, live, now: now.length, next, overlap };
    }).sort((a, b) => (a.overlap.length - b.overlap.length) || (a.now - b.now));
    // 12/11: the folded availability's one-line summary (the assigned PM first)
    const sumEl = el.closest(".sc, .su-sub")?.querySelector("[data-pmsum]") || el.closest("details")?.querySelector("[data-pmsum]");
    if (sumEl) {
      const mine = rows.filter((r) => (j.pms || []).includes(r.p.name));
      const one = (r) => `${r.p.name}: ${r.now} running, ${r.next} coming up · ${!s ? "no dates yet" : r.overlap.length ? `${r.overlap.length} job${r.overlap.length > 1 ? "s" : ""} on these dates` : "free on these dates"}`;
      sumEl.textContent = mine.length ? `· ${mine.map(one).join(" | ")}`
        : s ? `· no PM yet · ${rows.filter((r) => !r.overlap.length).length} of ${rows.length} free on these dates` : "· no PM yet";
    }
    el.className = "overflow-x-auto mt-2";
    el.innerHTML = `<table class="w-full text-xs su-table su-clicktable"><thead><tr><th class="text-left">PM</th><th class="text-right">Running now</th><th class="text-right">Coming up</th><th class="text-left">${s ? "Busy on these dates" : "On these dates"}</th><th></th></tr></thead>
      <tbody>${rows.map(({ p, now, next, overlap }, i) => `<tr data-pmrow="${i}" class="su-rowbtn${(j.pms || []).includes(p.name) ? " su-mine" : ""}" tabindex="0" aria-expanded="false"><td class="font-semibold">${escapeHtml(p.name)}${(j.pms || []).includes(p.name) ? " (assigned)" : ""}</td>
        <td class="text-right tabular-nums">${now}</td><td class="text-right tabular-nums">${next}</td>
        <td>${s ? (overlap.length ? `${overlap.length} job${overlap.length > 1 ? "s" : ""}` : chip("Free", C.good)) : '<span class="text-black/40">Set dates first</span>'}</td>
        <td class="text-right text-black/40">▸</td></tr>`).join("")}</tbody></table>`;
    el.querySelectorAll("[data-pmrow]").forEach((tr) => {
      const toggle = () => {
        const nx = tr.nextElementSibling;
        if (nx?.classList.contains("su-drill")) { nx.remove(); tr.setAttribute("aria-expanded", "false"); tr.lastElementChild.textContent = "▸"; return; }
        const r = rows[Number(tr.dataset.pmrow)];
        const drill = document.createElement("tr");
        drill.className = "su-drill";
        drill.innerHTML = `<td colspan="5">${pmTimeline(r, j, today)}</td>`;
        tr.after(drill);
        tr.setAttribute("aria-expanded", "true"); tr.lastElementChild.textContent = "▾";
      };
      tr.addEventListener("click", (ev) => { if (!ev.target.closest("a")) toggle(); });
      tr.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggle(); } });
    });
  }

  const addDays = (iso, n) => { const t = new Date(`${iso}T00:00:00`); t.setDate(t.getDate() + n); return t.toISOString().slice(0, 10); };
  const dayDiff = (a, b) => Math.round((new Date(`${b}T00:00:00`) - new Date(`${a}T00:00:00`)) / 86400000);
  function pmTimeline({ p, live }, j, today) {
    const dated = live.filter((i) => i.start && i.end).sort((a, b) => a.start.localeCompare(b.start));
    const undated = live.filter((i) => !i.start || !i.end);
    let ws = addDays([today, j.start].filter(Boolean).sort()[0], -7);
    let we = addDays([today, j.end].filter(Boolean).sort().pop(), 28);
    if (dayDiff(ws, we) < 60) we = addDays(ws, 60);
    if (dayDiff(ws, we) > 180) we = addDays(ws, 180);
    const span = dayDiff(ws, we);
    const pos = (d) => Math.max(0, Math.min(100, (100 * dayDiff(ws, d)) / span));
    const shown = dated.filter((i) => i.end >= ws && i.start <= we);
    const band = j.start && j.end ? `<span class="su-tl-band" style="left:${pos(j.start)}%;width:${Math.max(0.8, pos(j.end) - pos(j.start))}%"></span>` : "";
    const todayLine = `<span class="su-tl-today" style="left:${pos(today)}%"></span>`;
    const months = [];
    for (let m = new Date(`${ws.slice(0, 7)}-01T00:00:00`); m.toISOString().slice(0, 10) <= we; m.setMonth(m.getMonth() + 1)) {
      const iso = m.toISOString().slice(0, 10);
      if (iso >= ws) months.push(`<span class="su-tl-month" style="left:${pos(iso)}%">${m.toLocaleDateString([], { month: "short" })}</span>`);
    }
    return `<div class="su-tl">
      <div class="su-tl-row su-tl-axis"><div></div><div class="su-tl-track">${months.join("")}</div></div>
      ${shown.map((i) => {
        const mine = i.entity_id === j.project_qbo_id;
        const over = !mine && j.start && j.end && i.start <= j.end && i.end >= j.start;
        return `<div class="su-tl-row"><div class="su-tl-name"><a href="${projectLink(i.entity_id)}" title="${escapeHtml(i.name)}">${escapeHtml(i.name)}</a><span>${day(i.start)} to ${day(i.end)}${i.primary ? "" : " · backup PM"}</span></div>
          <div class="su-tl-track">${band}${todayLine}<span class="su-tl-bar${mine ? " mine" : over ? " over" : ""}" style="left:${pos(i.start < ws ? ws : i.start)}%;width:${Math.max(0.8, pos(i.end > we ? we : i.end) - pos(i.start < ws ? ws : i.start))}%" title="${escapeHtml(`${i.name}: ${i.start} to ${i.end}`)}"></span></div></div>`;
      }).join("") || `<div class="text-xs text-black/50 py-1">No dated jobs in this window.</div>`}
      <div class="su-tl-legend"><span><i class="su-tl-key band"></i>This job's dates</span><span><i class="su-tl-key over"></i>Overlaps this job</span><span><i class="su-tl-key"></i>Other jobs</span><span><i class="su-tl-key today"></i>Today</span></div>
      ${undated.length ? `<div class="text-xs text-black/55 mt-1">${undated.length} more assigned job${undated.length > 1 ? "s" : ""} without dates: ${undated.slice(0, 6).map((i) => `<a class="underline" href="${projectLink(i.entity_id)}">${escapeHtml(i.name)}</a>`).join(", ")}${undated.length > 6 ? "…" : ""}</div>` : ""}
    </div>`;
  }

  // ── Crew availability (click a crew for each day and its bookings) ─────
  async function loadAvailability(j, el) {
    if (!el) return;
    el.textContent = "Loading…";
    let d;
    try { d = await api(`/offers/crew-availability?start=${j.start}&end=${j.end}${j.project_qbo_id ? `&exclude_entity=${encodeURIComponent(j.project_qbo_id)}` : ""}`); }
    catch (e) { el.textContent = `Couldn't load availability: ${e?.message || e}`; return; }
    st.availWeekly = (d.companies[0]?.days || []).length > 92;
    // 12/11: this job's own crews first (on any of its date ranges), then by who's free
    let mineIds = new Set();
    try {
      const bn = D && D.j && D.j.key === j.key ? await getBundle(D.j) : null;
      mineIds = new Set(((bn && bn.schedule_items) || []).filter((x) => x.status !== "canceled")
        .flatMap((x) => x.active_work_crews || []).map((w) => String(w.company_id)).filter((x) => x && x !== "null"));
    } catch (_) { /* order by who's free only */ }
    const rows = [...d.companies].sort((a, b) => (Number(mineIds.has(String(b.id))) - Number(mineIds.has(String(a.id)))) || (b.min_free_weekdays - a.min_free_weekdays));
    const sumEl = el.closest("details")?.querySelector("[data-crewsum]");
    if (sumEl) {
      const mine = rows.filter((c) => mineIds.has(String(c.id)));
      sumEl.textContent = mine.length ? `· ${mine.map((c) => `${c.name}: ${c.min_free_weekdays} of ${c.capacity} free besides this job`).join(" | ")}`
        : `· no crew on site yet · ${rows.filter((c) => c.min_free_weekdays > 0).length} of ${rows.length} companies have someone free`;
    }
    el.className = "overflow-x-auto mt-1.5";
    el.innerHTML = `<table class="w-full text-xs su-table su-clicktable"><thead><tr><th class="text-left">Crew company</th><th class="text-left">Boss</th><th class="text-right">Free the whole time</th><th class="text-left">Booked on</th><th></th></tr></thead>
      <tbody>${rows.map((c, i) => `<tr data-crow="${i}" class="su-rowbtn${mineIds.has(String(c.id)) ? " su-mine" : ""}" tabindex="0" aria-expanded="false"><td class="font-semibold">${escapeHtml(c.name)}${mineIds.has(String(c.id)) ? " (on this job)" : ""}</td><td>${escapeHtml(c.boss_name || "")}</td>
        <td class="text-right">${chip(`${c.min_free_weekdays} of ${c.capacity}`, c.min_free_weekdays > 0 ? C.good : C.bad)}</td>
        <td class="text-black/55 su-avail-booked">${escapeHtml([...new Set((c.bookings || []).map((b) => b.project))].filter((p) => p).slice(0, 2).join("; "))}${(c.time_off || []).length ? ` ${chip("time off", C.warn)}` : ""}</td>
        <td class="text-right text-black/40">▸</td></tr>`).join("")}</tbody></table>`;
    el.querySelectorAll("[data-crow]").forEach((tr) => {
      const toggle = () => {
        const nx = tr.nextElementSibling;
        if (nx?.classList.contains("su-drill")) { nx.remove(); tr.setAttribute("aria-expanded", "false"); tr.lastElementChild.textContent = "▸"; return; }
        const c = rows[Number(tr.dataset.crow)];
        const drill = document.createElement("tr");
        drill.className = "su-drill";
        drill.innerHTML = `<td colspan="5">${crewDays(c)}</td>`;
        tr.after(drill);
        tr.setAttribute("aria-expanded", "true"); tr.lastElementChild.textContent = "▾";
        drill.querySelector("[data-offer-crew]")?.addEventListener("click", () => {
          const sel = document.querySelector('#suDetail .sc[data-sc="crew"] [data-pk-crewall]');
          if (sel) { sel.value = String(c.id); sel.closest(".ap-proj")?.querySelector("[data-pk-crewall-go]")?.click(); return; }
          const ca = document.querySelector("#suDetail [data-caco]");   // 12/11: the Crew step's "Crew for every estimate"
          if (ca && [...ca.options].some((o) => o.value === String(c.id))) {
            ca.value = String(c.id); ca.dispatchEvent(new Event("change"));
            ca.closest("[data-crewall]")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
            ca.focus(); return;
          }
          const ps = document.querySelector("#suDetail [data-sp-crewall]");   // 12/8 new view: the panel's "Set crew for all"
          if (ps && [...ps.options].some((o) => o.value === String(c.id))) { ps.value = String(c.id); ps.closest(".sp-bar")?.querySelector("[data-sp-crewall-go]")?.click(); }
        });
      };
      tr.addEventListener("click", (ev) => { if (!ev.target.closest("a")) toggle(); });
      tr.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggle(); } });
    });
  }
  function crewDays(c) {
    const wd = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    const byProj = {};
    for (const b of c.bookings || []) (byProj[b.project || "—"] ||= { entity_id: b.entity_id, rows: [] }).rows.push(b);
    const canOffer = !!document.querySelector('#suDetail .sc[data-sc="crew"] [data-pk-crewall]') || !!document.querySelector("#suDetail [data-sp-crewall]") || !!document.querySelector("#suDetail [data-caco]");
    // long jobs (over ~3 months): one box per week = the fewest crews free on a weekday that week
    const weeks = [];
    if (st.availWeekly) {
      for (const x of c.days || []) {
        const t = new Date(`${x.date}T00:00:00`); const mon = new Date(t); mon.setDate(t.getDate() - ((t.getDay() + 6) % 7));
        const k = mon.toISOString().slice(0, 10);
        let w = weeks[weeks.length - 1];
        if (!w || w.k !== k) { w = { k, free: null, off: 0 }; weeks.push(w); }
        if (x.weekday < 5) { w.free = w.free == null ? x.free : Math.min(w.free, x.free); w.off = Math.max(w.off, x.off); }
      }
    }
    const grid = st.availWeekly
      ? `<div class="su-days">${weeks.map((w) => `<div class="su-day${(w.free ?? 1) <= 0 ? " full" : ""}${w.off ? " off" : ""}" title="${escapeHtml(`Week of ${w.k}: at least ${w.free ?? "—"} free of ${c.capacity} every weekday`)}">
          <span>wk</span><b>${w.free ?? "—"}</b><span>${new Date(`${w.k}T00:00:00`).toLocaleDateString([], { month: "numeric", day: "numeric" })}</span></div>`).join("")}</div>
        <div class="text-[11px] text-black/50 mt-1">Long job: one box per week, the fewest crews free on any weekday that week, out of ${c.capacity}. Red = fully booked.</div>`
      : `<div class="su-days">${(c.days || []).map((x) => `<div class="su-day${x.weekday >= 5 ? " wkend" : ""}${x.free <= 0 ? " full" : ""}${x.off ? " off" : ""}" title="${escapeHtml(`${x.date}: ${x.booked} booked, ${x.off} off, ${x.free} free of ${c.capacity}`)}">
        <span>${wd[x.weekday]}</span><b>${x.free}</b><span>${new Date(`${x.date}T00:00:00`).getDate()}</span></div>`).join("")}</div>
      <div class="text-[11px] text-black/50 mt-1">Crews free each day, out of ${c.capacity}. Red = fully booked.</div>`;
    return `${grid}
      ${Object.keys(byProj).length ? `<div class="grid gap-0.5 mt-2">${Object.entries(byProj).map(([name, g]) => `<div class="text-xs"><a class="font-semibold underline" href="${g.entity_id ? projectLink(g.entity_id) : "#"}">${escapeHtml(name)}</a>
          <span class="text-black/55">${g.rows.map((b) => `${escapeHtml(b.slot || "")}${b.lead ? ` ${escapeHtml(b.lead)}` : ""} ${day(b.from)} to ${day(b.thru)}`).join("; ")}</span></div>`).join("")}</div>` : `<div class="text-xs text-black/55 mt-2">Not booked on anything during this job.</div>`}
      ${(c.time_off || []).length ? `<div class="text-xs text-amber-800 mt-1">Time off: ${(c.time_off || []).map((t) => escapeHtml(`${t.lead || "whole company"} ${t.start || t.from || ""} to ${t.end || t.thru || ""}`)).join("; ")}</div>` : ""}
      ${canOffer ? `<button type="button" class="pd-btn mt-2" data-offer-crew>Use ${escapeHtml(c.name)} for every estimate</button>` : ""}`;
  }

  const remountEditor = (j) => {
    const slot = document.querySelector('#suDetail .sc[data-sc="crew"] [data-part]');
    if (slot) mountPart(j, slot, ["crew"], CREW_INTRO);
  };
  // ── Events ──────────────────────────────────────────────────────────────
  root.addEventListener("click", (e) => {
    const kp = e.target.closest("[data-kpi]");
    if (kp) { st.kpi = st.kpi === kp.dataset.kpi ? null : kp.dataset.kpi; st.view = "all"; st.open = false; fitSel(); render(); return; }
    if (e.target.closest("[data-clearkpi]")) { st.kpi = null; render(!fitSel()); return; }
    if (e.target.closest("#suB151")) { if (!b151.busy) refreshB151(); return; }
    const v = e.target.closest("[data-view]");
    if (v && root.contains(v) && !v.closest("#suDetail")) {
      st.view = v.dataset.view; st.kpi = null; st.open = false; remember();
      fitSel(); render();
      return;
    }
    if (e.target.closest("[data-qclear]")) { clearSearch(); return; }
    const fd = e.target.closest("[data-find]");
    if (fd) { openFound(fd.dataset.find, fd); return; }
    const job = e.target.closest(".su-job");
    if (job) {
      st.sel = job.dataset.key; remember();
      root.querySelectorAll(".su-job").forEach((b) => { b.classList.toggle("on", b === job); b.setAttribute("aria-current", String(b === job)); });
      st.open = true;
      root.classList.add("su-open");
      renderDetail();
      if (isPhone()) window.scrollTo(0, 0);
    }
  });
  root.addEventListener("input", (e) => {
    if (e.target.id === "suQ") {
      st.q = e.target.value; refreshList(); clearTimeout(st.findT); st.findT = setTimeout(runFind, 300);
      const x = root.querySelector("[data-qclear]"); if (x) x.hidden = !st.q;
    }
  });
  // 12/11 (Ashley): Enter on a project number (or the only match) opens it
  root.addEventListener("keydown", (e) => {
    if (e.target.id === "suQ" && e.key === "Enter") { e.preventDefault(); goToSearch(); }
    else if (e.target.id === "suQ" && e.key === "Escape" && st.q) { e.preventDefault(); clearSearch(); }
  });
  root.addEventListener("change", (e) => {
    if (e.target.id === "suPm") { st.pm = e.target.value; if (fitSel()) renderDetail(); refreshList(); }
  });

  load();
}
