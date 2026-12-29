// PM workspace (12/16, owner feedback): one job's working page in two parts, so
// it no longer reads as two checklists ("Get the job ready" above a "Steps" tab).
//
//   A. The TIMELINE (when things happen): five stages that open in order.
//        1 Get the job ready   the start-up steps (pages/pm-startup.js, embedded),
//                              with the related Steps-list rows inside each one
//        2 Pre-construction    the week before: procurement, start date and
//                              deliveries with the customer, text threads, and
//                              what the kickoff checklists say about materials,
//                              site access and safety
//        3 Day 1               crew on site, before photos and BOLs, first Daily
//                              Update, Day 1 email, layout confirmed
//        4 Running             the daily loop: Daily Updates by the deadline,
//                              crew days to confirm, forms to review, the
//                              customer update, receipts, flags, change orders
//        5 Completion          completion form and photos, email, off-rent,
//                              videos, Mark complete, Ready for closeout
//   B. The TABS (what is managed all job long): Project, Customer, Crew, Money,
//      Issues, Notes & office changes. Each holds the existing panels
//      (pages/pm.js, pm-lifecycle.js, kickoff.js); a timeline step never keeps
//      its own copy of a form, it opens the tab where the thing lives.
//
// Mounted by the Projects dashboard's working mode (pages/projects-dashboard.js,
// #/pm/project/<id>). The old layout (start-up card + Steps tab) stays reachable
// with the "Old layout" button (localStorage opi_pm_layout = old) until it's retired.
// Data: the same endpoints as before; no new backend.
//   GET /api/pm/project/<id>/startup     start-up steps + the running loop (pm/startup.py)
//   GET /api/pm/project/<id>/lifecycle   Steps list, today, crew-days, spend, estimates, emails (pm/lifecycle.py)
//   GET /api/pm/project/<id>/job, /crew-leads, /changes, /flags, /workdays; /api/documents/project/<id>
import { api } from "../api.js";
import { escapeHtml as esc } from "../utils/html.js";
import { shareChip, handleShareClick } from "../utils/doc-share.js";
import { openDocViewer } from "../utils/doc-viewer.js";
import { costCardHtml } from "../utils/jt-view.js";
import { loadBrief, scopeLine } from "../utils/job-brief.js";
import { mountReadyBox } from "../utils/closeout-ready.js";
import { composePortal } from "../utils/messages.js";
import { mountPmStartup } from "./pm-startup.js";
import { mountKickoffPanel } from "./kickoff.js";
import { daysMeter, spendMeter, jobCardHtml, openCompleteModal, UPLOADS, mountPmSchedule, openChecklistPdf, openEmailComposer } from "./pm-lifecycle.js";
import { mountPmDocuments, mountPmFinancialsTab, mountPmFormsTab, mountPmContacts, mountPmCrewTab, mountPmReceiptsTab,
  submissionRowHtml, openSubmissionModal } from "./pm.js";

const pd = (s) => { if (!s) return null; const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return new Date(y, m - 1, d); };
const md = (s) => { const d = pd(s); return d ? d.toLocaleDateString([], { month: "short", day: "numeric" }) : ""; };
const dd = (a, b) => { const x = pd(a), y = pd(b); return x && y ? Math.round((y - x) / 864e5) : null; };   // days from a to b
const money = (n) => `${n < 0 ? "-" : ""}$${Math.round(Math.abs(n || 0)).toLocaleString("en-US")}`;
const pc = (t, k) => `<span class="pdb-st pdb-${k}">${esc(t)}</span>`;
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

// ── the timeline ────────────────────────────────────────────────────────────
const STAGES = [
  { key: "ready", n: 1, label: "Get the job ready", when: "from the day you're assigned until a week before the start" },
  { key: "precon", n: 2, label: "Pre-construction", when: "the week before the start" },
  { key: "day1", n: 3, label: "Day 1", when: "the first work day" },
  { key: "running", n: 4, label: "Running", when: "every work day: the daily loop" },
  { key: "completion", n: 5, label: "Completion", when: "the last day, then Mark complete and the office's Closeout" },
];
// Steps-list rows (pm/lifecycle.py STEPS) shown inside a start-up step: the same
// job, the same moment, so they sit together instead of in a second checklist.
const SUB = {
  assigned: ["setup_ready", "crew_offer"],
  customer_call: ["kickoff_email", "checklist_sent", "cost_findings"],
  review: ["precall_planning"],
  crew_lead: ["crew_setup"],
  crew_call: ["crew_kickoff", "crew_email"],
};
// Steps-list rows that say exactly what a start-up step says (same evidence):
// the start-up step stands for them.
//   customer_kickoff = customer_call (the call date on the checklist / kickoff files)
//   workdays_set + forms_set = workdays + forms (the PM's Management setup)
const SAME_AS = { customer_kickoff: "customer_call", workdays_set: "workdays", forms_set: "forms" };
const STAGE_STEPS = {
  precon: ["procurement_check", "start_confirm", "text_threads"],
  day1: ["before_photos", "day1_email", "day1_kickoff"],
  completion: ["completion_media", "completion_email", "off_rent", "marketing_videos", "pm_complete"],
};
// a Steps-list step added later lands in the stage its own stage maps to
const LC_STAGE = { handoff: "ready", pm_setup: "ready", precon: "precon", day1: "day1", daily: "running", completion: "completion" };

const ST = {
  done: ["Done", "good"], not_needed: ["Not needed", "q"], optional: ["Optional", "q"], not_recorded: ["Not recorded", "q"],
  waiting: ["Waiting", "q"], overdue: ["Overdue", "bad"], due_today: ["Due today", "warn"], due_soon: ["Due soon", "info"], later: ["Later", "q"],
};
const WHO = { pm: "PM", crew: "Crew", office: "Office", auto: "App" };
const FIN = (s) => s === "done" || s === "not_needed";
const COUNTED = (s) => !["optional", "not_recorded"].includes(s.state);

// what the kickoff checklists say (lifecycle customer_review / crew_review)
const CHECKS = {
  materials: {
    label: "Materials and equipment confirmed",
    hint: "From the kickoff checklists. Answer them there; open items show here until they're settled.",
    keys: [["customer", "bom_received", "BOM / count sheet received"], ["customer", "truck_count", "Truck count"],
      ["customer", "materials_onsite", "Materials on site"], ["customer", "opi_materials", "On Point providing materials"],
      ["customer", "opi_rentals", "On Point providing rentals"], ["crew", "rentals_reviewed", "Rental equipment reviewed with the crew"]],
  },
  site: {
    label: "Site access and safety paperwork",
    hint: "From the kickoff checklists: access, hours, orientations and PPE the site needs.",
    keys: [["customer", "building_open", "Building open and accessible"], ["customer", "lockbox", "Lockbox or door keypad"],
      ["customer", "dock_door_access", "Dock door access"], ["customer", "work_hours", "Work hours confirmed"],
      ["customer", "safety_orientations", "Site safety orientations"], ["customer", "ear_eye_protection", "Ear or eye protection"],
      ["crew", "safety_reviewed", "Safety requirements reviewed with the crew"], ["crew", "hard_hats_vests", "OPI hard hats and vests"]],
  },
};

// ── the tabs ────────────────────────────────────────────────────────────────
const TABS = [
  { k: "project", l: "Project", subs: [["overview", "Overview"], ["documents", "Documents"]] },
  { k: "customer", l: "Customer", subs: [["contacts", "Contacts"], ["emails", "Emails"], ["checklist", "Kickoff checklist"]] },
  { k: "crew", l: "Crew", subs: [["crews", "Crews and codes"], ["days", "Crew days"], ["forms", "Forms and daily updates"], ["checklist", "Kickoff checklist"], ["contacts", "Crew contacts"]] },
  { k: "money", l: "Money", subs: [["budget", "Budget vs spent"], ["billing", "Billing and spend"], ["receipts", "Receipts"]] },
  { k: "issues", l: "Issues", subs: [] },
  { k: "notes", l: "Notes & office changes", subs: [] },
];
const TAB_BY = Object.fromEntries(TABS.map((t) => [t.k, t]));
// Old tab names still come from buttons and links (start-up steps, the Steps
// list, Money's own buttons, the dashboard's "forms to review"): where they live now.
function route(t, sub) {
  switch (t) {
    case "lifecycle": case "timeline": return null;
    case "schedule": case "workdays": return ["crew", "days"];
    case "forms": return ["crew", "forms"];
    case "crew": return ["crew", "crews"];
    case "contacts": return ["customer", "contacts"];
    case "checklists": case "kickoff": return sub === "crew" ? ["crew", "checklist"] : ["customer", "checklist"];
    case "money": case "financials": case "billing": return ["money", "billing"];
    case "receipts": return ["money", "receipts"];
    case "budget": return ["money", "budget"];
    case "documents": return ["project", "documents", sub || null];
    case "emails": return ["customer", "emails"];
    case "changes": return ["notes"];
    case "overview": return ["project", "overview"];
    default: return TAB_BY[t] ? [t, sub || null] : ["project", "overview"];
  }
}
const TAB_KEY = "opi_pw_tab";
const L_VIEWS = new Set(["project:overview", "customer:emails", "money:budget", "issues:"]);
const _open = new Map();   // job id -> Set of stages the user opened / closed (else the current stage is open)

export function mountPmWorkspace(host, id, opts = {}) {
  if (!host) return null;
  host._pwAc?.abort();
  const ac = host._pwAc = new AbortController();
  const sig = { signal: ac.signal };
  window.addEventListener("hashchange", () => ac.abort(), { once: true, signal: ac.signal });
  const q = encodeURIComponent(id);

  let S = null, L = null, lErr = "", docs = null, job = null, cl = null, toReview = 0, redFlags = 0, openFlags = 0;
  let tab = "project", sub = "overview", arg = null;
  try { const v = sessionStorage.getItem(TAB_KEY); if (v) { const [a, b] = v.split(":"); if (TAB_BY[a]) { tab = a; sub = b || (TAB_BY[a].subs[0] || [])[0] || null; } } } catch (_) { /* private mode */ }
  if (opts.tab) { const r = route(opts.tab); if (r) [tab, sub, arg] = [r[0], r[1] || null, r[2] || null]; }

  host.innerHTML = `<div class="pw" data-pw>
    <div class="pw-grid">
      <section class="card pw-tl" data-pw-tl aria-label="Job timeline">
        <div class="pw-tl-h"><h2>Timeline</h2><span class="pdb-sub">when things happen, in order. The stage you're in is open; each step opens the tab where its work lives.</span></div>
        <div data-pw-banners></div>
        <ol class="pw-stages">${STAGES.map((st) => `<li class="pw-stage" data-pw-st="${st.key}">
          <button type="button" class="pw-sh" data-pw-toggle="${st.key}" aria-expanded="false" aria-controls="pwSb-${st.key}"></button>
          <div class="pw-sb" id="pwSb-${st.key}" data-pw-body="${st.key}" hidden>${st.key === "ready"
            ? `<p class="pw-intro">Do these in order when you get the job. Anyone in the office can tick a step for the PM; it shows who did.</p><div data-pw-startup></div>` : ""}</div></li>`).join("")}</ol>
      </section>
      <section class="card pw-tabs" id="pwTabs" aria-label="Job tabs">
        <div class="pw-tabbar"><div class="tabs" role="tablist" data-pw-tabbar></div></div>
        <div class="pw-subbar" data-pw-subbar></div>
        <div data-pm-tabbody data-pw-tabbody></div>
      </section>
    </div></div>`;
  const root = host.querySelector("[data-pw]");
  const $ = (s) => root.querySelector(s);

  // ── loading ──
  const loadLc = async () => {
    try {
      [L, docs] = await Promise.all([api(`/pm/project/${q}/lifecycle`), api(`/documents/project/${q}`).catch(() => null)]);
      lErr = "";
    } catch (e) { lErr = e?.message || String(e); }
    if (ac.signal.aborted) return;
    drawTimeline();
    su?.redraw();
    if (L_VIEWS.has(`${tab}:${tab === "issues" ? "" : sub || ""}`)) showTab();   // views drawn from the lifecycle data
  };
  const loadSide = async () => {
    [job, cl] = await Promise.all([api(`/pm/project/${q}/job`).catch(() => null), api(`/pm/project/${q}/crew-leads`).catch(() => null)]);
    if (ac.signal.aborted) return;
    drawTimeline();
    if (tab === "project" && sub === "overview") showTab();
  };
  const refreshBadges = async () => {
    try {
      const r = await api(`/forms/submissions?project_qbo_id=${q}`);
      const open = (r.submissions || []).filter((x) => x.status !== "reviewed");
      toReview = open.length; redFlags = open.filter((x) => x.red_flag).length;
    } catch (_) { /* badges are best-effort */ }
    try { const f = await api(`/pm/project/${q}/flags`); openFlags = (f.flags || []).filter((x) => !x.resolved_at).length; } catch (_) { /* same */ }
    if (!ac.signal.aborted) drawTabbar();
  };
  window.addEventListener("pm-form-reviewed", refreshBadges, sig);
  // after any change: the timeline, then the dashboard's header and rail
  const changed = () => { loadLc(); opts.onChange && opts.onChange(); };

  // ── the start-up steps, embedded in stage 1 ──
  const su = mountPmStartup($("[data-pw-startup]"), id, {
    embed: true,
    switchTab: (t, s) => switchTab(t, s),
    sub: (key) => subRows(key),
    onLoad: (d) => { S = d; drawTimeline(); },
    onChange: (sum) => { opts.onStartupChange ? opts.onStartupChange(sum) : opts.onChange?.(); loadLc(); },
    onFlag: () => opts.onFlag && opts.onFlag(),
  });

  // ── a Steps-list row (full in stages 2, 3, 5; compact inside a start-up step) ──
  const lcStep = (k) => L && L.stages.flatMap((s) => s.steps).find((s) => s.key === k);
  const lcActions = (s) => {
    const b = [];
    if (s.email) b.push(`<button type="button" class="pd-btn${FIN(s.state) ? "" : " pw-main"}" data-pw-email="${esc(s.email)}">${FIN(s.state) ? "Email again" : "Write email"}</button>`);
    if (s.form) b.push(`<button type="button" class="pd-btn" data-pw-go="checklists:${esc(s.form)}">Open checklist</button>`);
    if (s.pdf) b.push(`<button type="button" class="pd-btn" data-pw-pdf="${esc(s.pdf)}">Checklist PDF</button>`);
    if (s.tab) b.push(`<button type="button" class="pd-btn" data-pw-go="${esc(s.tab)}">${{ crew: "Crews and codes", schedule: "Crew days", forms: "Forms" }[s.tab] || "Open"}</button>`);
    if (s.key === "pm_complete") {
      return b.concat(s.state === "done" ? [`<button type="button" class="pd-btn" data-pw-reopen>Reopen</button>`]
        : [`<button type="button" class="btn-primary text-sm px-3 py-1.5 rounded-lg" data-pw-complete>Mark complete</button>`]).join("");
    }
    if (s.key === "setup_ready") return b.join("");
    if (s.key === "crew_offer") return s.state === "done" ? "" : `<a class="pd-btn" href="#/setup?job=${q}" title="The office records an offer accepted outside the app in Project Setup → Schedules → Crew payments">In Project Setup</a>`;
    if (s.ticked) b.push(`<button type="button" class="pd-btn" data-pw-step="${s.key}" data-st="open" title="Undo the tick">Reopen</button>`);
    else if (!FIN(s.state)) {
      b.push(`<button type="button" class="pd-btn" data-pw-step="${s.key}" data-st="done">Mark done</button>`);
      b.push(`<button type="button" class="pd-btn" data-pw-step="${s.key}" data-st="not_needed">Not needed</button>`);
    }
    return b.join("");
  };
  const dot = (state) => `<span class="pw-dot ${FIN(state) ? "ok" : state === "overdue" ? "late" : ["due_today", "due_soon"].includes(state) ? "due" : ["optional", "not_recorded"].includes(state) ? "q" : ""}" aria-hidden="true">${FIN(state) ? "✓" : ""}</span>`;
  const lcRow = (s, compact = false) => {
    if (!s) return "";
    const [l, k] = ST[s.state] || [s.state, "q"];
    const fin = FIN(s.state), muted = fin || !COUNTED(s);
    const when = fin ? [s.when && md(s.when), s.how, s.by].filter(Boolean).join(" · ")
      : s.state === "overdue" ? `Was due ${md(s.due)}` : s.due ? `Due ${md(s.due)}` : (s.how || "");
    return `<div class="pw-row${compact ? " sub" : ""}${muted ? " muted" : ""}${s.state === "overdue" ? " late" : ""}">
      ${dot(s.state)}
      <div class="pw-rm"><div class="pw-rl"><b>${esc(s.label)}</b><span class="pw-who">${WHO[s.who] || esc(s.who)}</span>${pc(l, k)}</div>
        ${when ? `<div class="pw-rh">${esc(when)}</div>` : ""}
        ${!muted && s.hint && !compact ? `<div class="pw-rhint">${esc(s.hint)}</div>` : ""}
        ${s.note && s.ticked ? `<div class="pw-rh">Note: ${esc(s.note)}</div>` : ""}
        ${s.key === "setup_ready" ? setupDetail() : ""}
        ${UPLOADS[s.key] && !compact ? UPLOADS[s.key].map(([f, lab]) => uploadBox(f, lab)).join("") : ""}
        <div class="pw-ra">${lcActions(s)}</div></div></div>`;
  };
  // inside a start-up step: its related Steps-list rows
  const subRows = (key) => {
    const ks = (SUB[key] || []).filter((k) => lcStep(k));
    if (!L || !ks.length) return "";
    return `<div class="pw-subs">${ks.map((k) => lcRow(lcStep(k), true)).join("")}</div>`;
  };
  const setupDetail = () => {
    const su0 = L && L.setup;
    if (!su0) return "";
    const fl = su0.flags.filter((f) => f.tone !== "info" && !/^Dates set/.test(f.text));
    if (!su0.open.length && !fl.length) return "";
    return `<div class="pw-rh"><b>Project Setup: ${su0.done} of ${su0.total} steps done.</b>${su0.open.length ? ` Still open: ${su0.open.map((x) => esc(x.label.replace(/ \(.*\)$/, "")) + (x.state === "review" ? " (re-review)" : x.state === "waiting" ? " (waiting)" : "")).join("; ")}.` : ""}
      ${fl.map((f) => `<div class="${f.tone === "bad" ? "text-rose-700" : "text-amber-800"}">⚑ ${esc(f.text)}</div>`).join("")}
      <a class="underline" href="#/setup?job=${encodeURIComponent(su0.key)}">Open in Project Setup</a></div>`;
  };

  // upload boxes (before photos + BOLs, completion form + photos): the files go
  // to the job's Documents folder the step reads, so the step ticks itself
  const isImg = (n) => /\.(png|jpe?g|gif|webp|heic|heif)$/i.test(String(n || ""));
  const uploadBox = (f, lab) => {
    const fs = (docs && docs.files && docs.files[f]) || [], shown = fs.slice(0, 6);
    return `<div class="pw-drop" data-pw-upfolder="${esc(f)}" data-pw-uplabel="${esc(lab)}">
        <span>Drop ${esc(/^[A-Z][a-z]/.test(lab) ? lab[0].toLowerCase() + lab.slice(1) : lab)} here, or</span> <button type="button" class="pd-btn" data-pw-pick>Choose files</button></div>
      ${docs ? `<div class="pml-upf"><div class="pml-upf-h"><span>${fs.length ? `${plural(fs.length, "file")} in ${esc(lab)}` : `Nothing in ${esc(lab)} yet`}</span>
          <button type="button" class="pml-upf-go" data-pw-go="documents:${esc(f)}">Open the folder in Documents →</button></div>
        ${shown.map((x) => `<div class="pml-upf-row">
          <button type="button" class="pml-upf-th" data-pw-docview="${x.id}" data-docname="${esc(x.filename || "")}" title="View ${esc(x.filename || "")}">${isImg(x.filename) && !x.link_only ? `<img data-pw-img="${x.id}" alt="">` : `<span>${esc((String(x.filename || "").split(".").pop() || "file").slice(0, 4).toUpperCase())}</span>`}</button>
          <button type="button" class="pml-upf-n" data-pw-docview="${x.id}" data-docname="${esc(x.filename || "")}">${esc(x.filename || "(unnamed)")}<small>${x.created_at ? md(x.created_at) : ""}${x.uploaded_by ? ` · ${esc(x.uploaded_by)}` : ""}</small></button>
          ${shareChip(x)}</div>`).join("")}
        ${fs.length > shown.length ? `<div class="text-[11px] text-black/45">${fs.length - shown.length} more in the folder.</div>` : ""}</div>` : ""}`;
  };
  const upload = async (files, folder, label) => {
    files = [...(files || [])].filter((f) => f.size > 0 && f.size <= 100 * 1024 * 1024);
    if (!files.length) return;
    const box = root.querySelector(`[data-pw-upfolder="${CSS.escape(folder)}"]`);
    let ok = 0; const bad = [];
    for (const [i, f] of files.entries()) {
      if (box) box.firstElementChild.textContent = `Uploading ${i + 1} of ${files.length}: ${f.name}…`;
      const fd = new FormData(); fd.append("file", f);
      try { await api(`/documents/project/${q}?folder=${encodeURIComponent(folder)}`, { method: "POST", body: fd }); ok++; }
      catch (err) { bad.push(`${f.name}: ${err?.message || err}`); }
    }
    if (bad.length) alert(`${ok} uploaded to ${label}. Not uploaded: ${bad.join("; ")}`);
    changed();
  };

  // ── stage state ──
  const today = () => (L && L.today_date) || (S && S.today) || new Date().toLocaleDateString("en-CA");
  const stageSteps = (k) => {
    if (!L) return [];
    const all = L.stages.flatMap((s) => s.steps);
    const listed = new Set([...Object.values(SUB).flat(), ...Object.values(STAGE_STEPS).flat(), ...Object.keys(SAME_AS)]);
    const extra = all.filter((s) => !listed.has(s.key) && LC_STAGE[s.stage] === k);
    return [...(STAGE_STEPS[k] || []).map(lcStep).filter(Boolean), ...extra];
  };
  const current = () => {
    const j = L && L.job, t = today(), sm = S && S.summary;
    if (!j) return sm && sm.running ? "running" : "ready";
    if ((L.pm && L.pm.completed_on) || j.stage === "done") return "completion";
    if (!j.start || t < j.start) return sm && sm.ready ? "precon" : "ready";
    const fin = j.finish || j.end;
    if (dd(j.start, t) <= 1 && !(fin && dd(t, fin) <= 0)) return "day1";
    if (fin && dd(t, fin) <= 2) return "completion";
    return "running";
  };
  // {state: done|now|late|todo, chip}
  const stageInfo = (k, cur) => {
    const order = STAGES.findIndex((s) => s.key === k), ci = STAGES.findIndex((s) => s.key === cur);
    if (k === "ready") {
      const sm = S && S.summary;
      if (!sm) return { state: k === cur ? "now" : "todo", chip: pc("Loading…", "q") };
      if (sm.ready) return { state: "done", chip: pc(`Ready ${sm.ready_at ? md(sm.ready_at) : ""}`.trim(), "good") };
      if (sm.legacy) return { state: "done", chip: pc("Started before these steps were tracked", "info") };
      return { state: sm.late ? "late" : k === cur ? "now" : "todo", chip: pc(`${sm.n} of ${sm.of}${sm.late ? ` · ${sm.late_n} late` : ""}`, sm.late ? "bad" : k === cur ? "warn" : "q") };
    }
    if (k === "running") {
      if (order < ci || (L && L.pm && L.pm.completed_on)) return { state: "done", chip: pc("Work days over", "good") };
      if (k !== cur) return { state: "todo", chip: pc("Every work day", "q") };
      const td = (L && L.today) || {};
      const late = td.daily === "missing";
      return { state: late ? "late" : "now", chip: td.work_day ? (td.daily === "in" ? pc("Today's Daily Update is in", "good") : late ? pc("Daily Update missing today", "bad") : pc("Daily Update due today", "warn")) : pc("Not a work day today", "q") };
    }
    const ss = stageSteps(k).filter(COUNTED);
    const n = ss.filter((s) => FIN(s.state)).length, late = ss.some((s) => s.state === "overdue");
    const extra = k === "day1" ? day1Derived() : k === "precon" && L ? [checkState(CHECKS.materials), checkState(CHECKS.site)] : [];
    const xn = extra.filter((x) => x.ok).length;
    const tot = ss.length + extra.length, done = n + xn;
    if (tot && done === tot) return { state: "done", chip: pc(`${done} of ${tot} done`, "good") };
    return { state: late ? "late" : k === cur ? "now" : "todo", chip: pc(`${done} of ${tot}${late ? " · overdue" : ""}`, late ? "bad" : k === cur ? "warn" : "q") };
  };

  // Day 1 facts the app already has (no tick: they come from the crew's records)
  const day1Derived = () => {
    if (!L || !L.job.start) return [];
    const t = today(), started = L.job.start <= t, cd = L.crew_days || {}, last = S && S.running && S.running.daily && S.running.daily.last;
    return [
      { key: "onsite", label: "Crew checked in on site", ok: started && (cd.used || 0) > 0,
        how: !started ? `Starts ${md(L.job.start)}` : cd.used ? `${plural(cd.used, "crew-day")} worked so far (${cd.source || "crew days"})` : "Not confirmed yet: confirm the first day on Crew days",
        go: ["schedule", "Crew days"] },
      { key: "daily1", label: "First Daily Update from the crew", ok: !!(last && last >= L.job.start),
        how: last && last >= L.job.start ? `Latest ${md(last)}` : started ? "None in the app yet" : "Due on the first work day, by the deadline",
        go: ["forms", "Forms and daily updates"] },
    ];
  };
  const factRow = (x) => `<div class="pw-row${x.ok ? " muted" : ""}">${dot(x.ok ? "done" : "")}
      <div class="pw-rm"><div class="pw-rl"><b>${esc(x.label)}</b><span class="pw-who">${x.who || "Crew"}</span>${x.ok ? pc("Done", "good") : pc(x.chip || "Not yet", x.tone || "q")}</div>
        ${x.how ? `<div class="pw-rh">${x.how}</div>` : ""}${x.extra || ""}
        <div class="pw-ra">${(x.btns || [x.go]).filter(Boolean).map(([g, l]) => `<button type="button" class="pd-btn" data-pw-go="${esc(g)}">${esc(l)}</button>`).join("")}</div></div></div>`;

  // Pre-construction: what the kickoff checklists answered
  const checkState = (c) => {
    const rv = { customer: L.customer_review, crew: L.crew_review };
    let filled = 0, open = [], blank = 0, cost = [];
    for (const [form, key] of c.keys) {
      const r = rv[form];
      if (!r || !r.answered) { blank++; continue; }
      const o = r.open.find((x) => x.key === key);
      if (!o) filled++;
      else if (o.kind === "blank") blank++;
      else open.push(o.text);
      const ci = r.cost.find((x) => x.key === key);
      if (ci) cost.push(ci.text);
    }
    return { filled, open, blank, cost, ok: filled === c.keys.length };
  };
  const checkRow = (c) => {
    const { filled, open, blank, cost, ok } = checkState(c), tot = c.keys.length;
    const how = `${filled} of ${tot} answered on the kickoff checklists${blank ? ` · ${blank} not answered yet` : ""}`;
    const extra = (open.length ? `<div class="pw-rh text-amber-800">To confirm: ${esc(open.join("; "))}</div>` : "")
      + (cost.length ? `<div class="pw-rh text-amber-800">Usually costs money: ${esc(cost.join("; "))}</div>` : "")
      + `<div class="pw-rhint">${esc(c.hint)}</div>`;
    return factRow({ label: c.label, ok, who: "PM", how: esc(how), extra, chip: open.length ? "To confirm" : "Open", tone: open.length ? "warn" : "q",
      btns: [["checklists:customer", "Customer checklist"], ["checklists:crew", "Crew checklist"]] });
  };
  const travelRow = () => {
    const a = job && job.assignment;
    if (!a) return "";
    const bits = [a.travel_days ? `${plural(a.travel_days, "travel day")}` : "No travel days set", a.equipment ? `equipment: ${a.equipment}` : ""].filter(Boolean).join(" · ");
    return `<div class="pw-row muted pw-info">${dot("q")}
      <div class="pw-rm"><div class="pw-rl"><b>Housing and travel</b><span class="pw-who">Office</span>${pc("Set in Project Setup", "q")}</div>
        <div class="pw-rh">${esc(bits)}. Housing and travel are booked with the crew pay in Project Setup; check they match the dates.</div>
        <div class="pw-ra"><a class="pd-btn" href="#/setup?job=${q}">Project Setup</a></div></div></div>`;
  };

  // Running: the daily loop, every work day (was "While the job runs" + the Steps list's "Today")
  const runningHtml = () => {
    const td = (L && L.today) || {}, r = S && S.running, j = L && L.job, t = today();
    const dlh = L ? (L.deadline_hour > 12 ? `${L.deadline_hour - 12} PM` : `${L.deadline_hour} AM`) : "7 PM";
    const tile = (title, body, btns) => `<div class="pw-tile"><div class="pw-tk">${title}</div>${body}<div class="pw-ra">${btns}</div></div>`;
    const lines = td.daily_lines && td.daily_lines.of > 1 ? ` (${td.daily_lines.in} of ${td.daily_lines.of} crews)` : "";
    const dailyNow = !j || !j.start || t < j.start ? pc(`Starts ${md(j && j.start) || "when dated"}`, "q")
      : !td.work_day ? pc((j.finish && t > j.finish) ? "The work days are over" : "Not a work day today", "q")
        : td.daily === "in" ? pc(`Daily Update in${lines}`, "good") : td.daily === "photos" ? pc(`${td.photos} photos in, no Daily Update form`, "good")
          : td.daily === "missing" ? pc(`No Daily Update by ${dlh}${lines}`, "bad") : pc(`Daily Update due by ${dlh}${lines}`, "warn");
    const dl = r && r.daily;
    const cust = r && r.customer && r.customer.last ? `${md(r.customer.last)} (${plural(dd(r.customer.last, t), "day")} ago)${r.customer.subject ? `: ${esc(r.customer.subject)}` : ""}` : "No email to the customer recorded in the app yet";
    const cos = (L && L.estimates || []).filter((e) => e.co);
    const fl = r && r.flags;
    return `<p class="pw-intro">Every work day: hear from the crew by ${dlh}, confirm the crew days, keep the customer and OPI up to date, log receipts.</p>
      <div class="pw-meters">${L ? daysMeter(L.crew_days) + spendMeter(L.spend) : ""}</div>
      <div class="pw-tiles">
      ${tile("Daily Update from the crew", `<div>${dailyNow}</div>
        ${dl ? `<div class="pw-tl2">Last one: ${dl.last ? md(dl.last) : "none yet"}</div>
          ${dl.on_app ? `<div class="pw-tl2${dl.missed_n ? " bad" : ""}">${dl.missed_n ? `Missed in the last 2 weeks: ${dl.missed.map(md).join(", ")}` : "No missed days in the last 2 weeks"}</div>`
            : `<div class="pw-tl2 bad">The crew isn't sending Daily Updates in the app yet: set their forms and share the crew link (Crew tab)</div>`}` : ""}`,
        `<button type="button" class="pd-btn" data-pw-go="forms">Forms and daily updates</button>`)}
      ${tile("Crew days", `<div class="pw-tl2">${dl ? `${dl.worked} of ${dl.planned} crew-days worked · ${dl.left} ahead` : ""}</div>
        <div>${(td.to_confirm || (dl && dl.to_confirm)) ? pc(`${td.to_confirm || dl.to_confirm} to confirm`, "warn") : pc("Nothing to confirm", "good")}</div>`,
        `<button type="button" class="pd-btn" data-pw-go="schedule">Confirm days</button>`)}
      ${tile("Crew forms to review", `<div>${td.to_review ? pc(`${plural(td.to_review, "form")}${td.flags ? ` · ⚑ ${td.flags} red flag${td.flags === 1 ? "" : "s"}` : ""}`, td.flags ? "bad" : "warn") : pc("Nothing to review", "good")}</div>
        <div class="pw-tl2">Daily Updates, photos, videos, drawings and checklists the crew sent</div>`,
        `<button type="button" class="pd-btn" data-pw-go="forms">Review</button><a class="pd-btn" href="#/field?p=${q}&pmview=1">Crew portal view</a>`)}
      ${tile("The customer", `<div>${td.customer_update === "sent" ? pc("Update sent today", "good") : td.work_day ? pc("Update not sent today", "warn") : ""}</div>
        <div class="pw-tl2">Last contact: ${cust}</div>`,
        `<button type="button" class="pd-btn pw-main" data-pw-email="daily">Write customer update</button><button type="button" class="pd-btn" data-pw-go="emails">Emails</button>`)}
      ${tile("Receipts", `<div class="pw-tl2">${r && r.receipts.n ? `${r.receipts.n} logged · ${money(r.receipts.amount)}` : "None logged yet"}</div>
        <div class="pw-tl2">${td.receipts ? `${td.receipts} since yesterday` : "None since yesterday"}</div>`,
        `<button type="button" class="pd-btn" data-pw-go="receipts">Log a receipt</button>`)}
      ${tile("Issues and change orders", `<div>${fl && fl.open ? pc(`${plural(fl.open, "open flag")}`, "bad") : pc("No open flags", "good")}</div>
        <div class="pw-tl2">${cos.length ? `${plural(cos.length, "change order")}: ${cos.filter((e) => e.status === "Pending").length} waiting on the customer` : "No change orders"}</div>`,
        `<button type="button" class="pd-btn" data-pw-go="issues">Issues</button><button type="button" class="pd-btn pdb-flagbtn" data-flagnew>⚑ Flag / tell the office</button>`)}
      </div>`;
  };

  const stageBody = (k) => {
    if (!L) return lErr ? `<p class="text-sm text-red-700">Couldn't load the job's steps: ${esc(lErr)}</p>` : `<p class="pdb-sub">Loading…</p>`;
    if (k === "precon") {
      return `<p class="pw-intro">The week before the start: materials and equipment, site access and safety, housing, and the customer reminder.</p>
        ${stageSteps("precon").map((s) => lcRow(s)).join("")}${checkRow(CHECKS.materials)}${checkRow(CHECKS.site)}${travelRow()}`;
    }
    if (k === "day1") return `${day1Derived().map(factRow).join("")}${stageSteps("day1").map((s) => lcRow(s)).join("")}`;
    if (k === "running") return runningHtml();
    if (k === "completion") {
      return `<p class="pw-intro">The crew files the completion form (the customer signs it in the crew portal) with the final photos; you email the customer, release equipment and lodging, then Mark complete. The office closes the books in Closeout.</p>
        ${stageSteps("completion").map((s) => lcRow(s)).join("")}
        <div class="pw-ready" data-pw-ready></div>`;
    }
    return "";
  };

  const drawBanners = () => {
    const b = $("[data-pw-banners]");
    if (!b) return;
    const out = [];
    if (L && L.pm && L.pm.completed_on) out.push(`<div class="pml-banner good"><b>Marked complete ${md(L.pm.completed_on)}</b>${L.pm.completed_by ? ` by ${esc(L.pm.completed_by)}` : ""}. It's in the office's Closeout now.${L.pm.complete_note ? ` Note: ${esc(L.pm.complete_note)}` : ""}
      <button type="button" class="pd-btn" data-pw-reopen>Reopen</button></div>`);
    if (L && L.ready && L.ready.status === "setup") out.push(`<div class="pml-banner warn"><b>The office hasn't finished Project Setup for this job.</b> ${esc(L.ready.why || "")}. Dates, crews and money may still change; you'll get an alert when they do.</div>`);
    else if (L && L.ready && L.ready.needs_review) out.push(`<div class="pml-banner info"><b>The office is re-checking part of the setup</b> after a change. <button type="button" class="pd-btn" data-pw-go="notes">See the office changes</button></div>`);
    b.innerHTML = out.join("");
  };

  function drawTimeline() {
    const cur = current();
    const set = _open.get(id);
    drawBanners();
    for (const st of STAGES) {
      const li = root.querySelector(`[data-pw-st="${st.key}"]`);
      if (!li) continue;
      const info = stageInfo(st.key, cur);
      // the current stage is open; so is an unfinished start-up that's late
      const open = set ? set.has(st.key) : st.key === cur || (st.key === "ready" && info.state === "late");
      li.className = `pw-stage ${info.state}${st.key === cur ? " cur" : ""}`;
      const h = li.querySelector("[data-pw-toggle]");
      h.setAttribute("aria-expanded", String(open));
      h.innerHTML = `<span class="pw-num" aria-hidden="true">${info.state === "done" ? "✓" : st.n}</span>
        <span class="pw-st"><b>${esc(st.label)}</b>${st.key === cur ? `<em>Now</em>` : ""}<small>${esc(st.when)}</small></span>
        <span class="pw-sc">${info.chip}</span><span class="pw-chev" aria-hidden="true">›</span>`;
      const body = li.querySelector("[data-pw-body]");
      body.hidden = !open;
      if (st.key !== "ready" && open) {
        body.innerHTML = stageBody(st.key);
        if (st.key === "completion") mountReadyBox(body.querySelector("[data-pw-ready]"), id, { onChange: () => opts.onChange && opts.onChange() });
      }
    }
    // photo thumbnails in the upload boxes: a signed URL each, only for the few shown
    root.querySelectorAll("[data-pw-img]:not([src])").forEach(async (img) => {
      img.onerror = () => { img.replaceWith(Object.assign(document.createElement("span"), { textContent: "IMG" })); };
      try { const r = await api(`/documents/file/${img.dataset.pwImg}/url`); if (r.url) img.src = r.url; } catch (_) { /* the name still shows */ }
    });
  }

  // ── tabs ──
  function drawTabbar() {
    const bar = $("[data-pw-tabbar]");
    if (!bar) return;
    const badge = (k) => k === "crew" && toReview ? ` <span class="pw-badge" title="${plural(toReview, "crew form")} to review">${toReview}</span>`
      : k === "issues" && (openFlags + redFlags) ? ` <span class="pw-badge bad" title="${plural(openFlags, "open flag")}, ${plural(redFlags, "red-flag crew form")} to review">${openFlags + redFlags}</span>` : "";
    bar.innerHTML = TABS.map((t) => `<button type="button" role="tab" class="tab" data-pw-tab="${t.k}" aria-selected="${t.k === tab}">${esc(t.l)}${badge(t.k)}</button>`).join("");
    const sb = $("[data-pw-subbar]"), T = TAB_BY[tab];
    sb.innerHTML = T.subs.length ? `<div class="pw-subtabs" role="tablist">${T.subs.map(([k, l]) => `<button type="button" role="tab" data-pw-sub="${k}" aria-selected="${k === sub}">${esc(l)}${k === "forms" && toReview ? ` <span class="pw-badge">${toReview}</span>` : ""}</button>`).join("")}</div>` : "";
    sb.hidden = !T.subs.length;
  }

  function switchTab(t, s = null) {
    const r = route(t, s);
    if (!r) { $("[data-pw-tl]")?.scrollIntoView({ block: "start", behavior: "smooth" }); return; }
    [tab, sub, arg] = [r[0], r[1] || (TAB_BY[r[0]].subs[0] || [])[0] || null, r[2] || null];
    drawTabbar(); showTab();
    $("#pwTabs")?.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  function showTab() {
    try { sessionStorage.setItem(TAB_KEY, `${tab}:${sub || ""}`); } catch (_) { /* private mode */ }
    const old = $("[data-pw-tabbody]");
    if (!old) return;
    // a fresh element per view: panels attach click handlers to their host
    const el = old.cloneNode(false);
    old.replaceWith(el);
    const a = arg; arg = null;
    const go = (t, s) => switchTab(t, s);
    const k = `${tab}:${sub || ""}`;
    if (k === "project:overview") viewOverview(el);
    else if (k === "project:documents") mountPmDocuments(el, id, a);
    else if (k === "customer:contacts" || k === "crew:contacts") { el.classList.toggle("pw-crewfirst", tab === "crew"); mountPmContacts(el, id); }
    else if (k === "customer:emails") viewEmails(el);
    else if (k === "customer:checklist") mountKickoffPanel(el, id, { openForm: "customer" });
    else if (k === "crew:checklist") mountKickoffPanel(el, id, { openForm: "crew" });
    else if (k === "crew:crews") mountPmCrewTab(el, id);
    else if (k === "crew:days") mountPmSchedule(el, id, go);
    else if (k === "crew:forms") mountPmFormsTab(el, id);
    else if (k === "money:budget") viewBudget(el);
    else if (k === "money:billing") mountPmFinancialsTab(el, id, go);
    else if (k === "money:receipts") mountPmReceiptsTab(el, id);
    else if (tab === "issues") viewIssues(el);
    else if (tab === "notes") viewNotes(el);
    else viewOverview(el);
  }

  // Project › Overview: who's on the job, the schedule, the scope (estimates), links
  function viewOverview(el) {
    if (!L || !job) { el.innerHTML = `<div class="p-5 text-sm text-black/40">Loading the job…</div>`; return; }
    const cd = L.crew_days || {};
    const ranges = (L.ranges || []).map((r) => `<div class="pml-kv"><span>${esc(r.package || "Dates")}</span><b>${md(r.start)} → ${md(r.end)}${r.overage ? ` +${r.overage} overage` : ""}</b></div>`).join("");
    const sched = `<div class="pml-card"><div class="pml-card-h">Schedule <button type="button" class="pd-btn" data-pw-go="schedule">Crew days</button></div>
      ${ranges || `<div class="text-xs text-black/45">No dates yet.</div>`}
      <div class="pml-kv"><span>Crew-days quoted</span><b>${cd.quoted ? `${cd.estimated ? "≈" : ""}${cd.quoted}` : "—"}</b></div>
      <div class="pml-kv"><span>Planned</span><b>${cd.planned ?? "—"}</b></div>
      <div class="pml-kv"><span>Used so far</span><b>${cd.used ?? 0}${cd.unconfirmed ? ` <span class="text-amber-700">(${cd.unconfirmed} to confirm)</span>` : ""}</b></div>
      <div class="pml-kv"><span>Still ahead</span><b>${cd.left ?? 0}</b></div>
      ${cd.sheet ? `<div class="text-[11px] text-black/45 mt-1" title="Ashley's Job Schedule, shown as a check only">Check: the Job Schedule shows ${cd.sheet.used} used of ${cd.sheet.planned}${cd.sheet.used !== cd.used ? " (differs)" : ""}</div>` : ""}
      <div class="text-[11px] text-black/45 mt-1">From ${esc(cd.source || "the schedule")}. Date changes go to the office for review.</div></div>`;
    const ests = L.estimates || [];
    const fileBtn = (f, l) => {
      const fs = Object.entries((docs && docs.files) || {}).filter(([k]) => k === f || k.startsWith(`${f}/`)).flatMap(([, v]) => v);
      if (!fs.length) return docs ? `<button type="button" class="pd-btn" data-pw-go="documents:${f}" title="Nothing filed yet: open the folder to add it">${l} <small>none yet</small></button>` : "";
      return fs.length === 1 ? `<button type="button" class="pd-btn" data-pw-docview="${fs[0].id}" data-docname="${esc(fs[0].filename || "")}" title="${esc(fs[0].filename || "")}">${l}</button>`
        : `<button type="button" class="pd-btn" data-pw-go="documents:${f}" title="${fs.length} files: opens the folder">${l} <small>${fs.length}</small></button>`;
    };
    const scope = `<div class="pml-card"><div class="pml-card-h">Scope <button type="button" class="pd-btn" data-pw-go="money">Money</button></div>
      <div class="text-xs text-ink-900 mb-2" data-pw-scope></div>
      <div class="pw-links mb-2"><button type="button" class="pd-btn pw-main" data-scope-pane>Full scope and BOM</button>
        ${fileBtn("4_quotes", "Quote")}${fileBtn("5_purchase_orders", "PO")}${fileBtn("2_drawings_calcs", "Drawings")}${fileBtn("3_bill_of_materials", "BOM file")}</div>
      ${ests.length ? `<table class="pml-budget"><thead><tr><th>Estimate</th><th>Amount</th></tr></thead><tbody>${ests.map((e) => `<tr><td>${e.qbo_id ? `<button type="button" class="jb-est-link" data-est-pane="${esc(e.qbo_id)}" title="See this estimate line by line">#${esc(e.doc || "")}</button>` : `#${esc(e.doc || "")}`}${e.co ? " <span class=\"text-[10px] font-bold text-black/50\">change order</span>" : ""}
          <div class="text-[10px] text-black/45">${esc(e.status || "no status")}${e.work && (e.work.start || e.work.end) ? ` · work ${md(e.work.start)}–${md(e.work.finish || e.work.end)}` : ""}</div></td><td>${money(e.total)}</td></tr>`).join("")}</tbody></table>`
        : `<div class="text-xs text-black/45">No estimates found for this job.</div>`}</div>`;
    const links = `<div class="pml-card"><div class="pml-card-h">Elsewhere in the app</div><div class="pw-links">
      <a class="pd-btn" href="#/setup?job=${q}">Project Setup</a><a class="pd-btn" href="#/crew-payments?job=${q}">Crew pay</a>
      <a class="pd-btn" href="#/schedule2">Schedule2</a><a class="pd-btn" href="#/entity/project/${q}">Project record</a>
      <a class="pd-btn" href="#/field?p=${q}&pmview=1">Crew portal view</a>
</div></div>`;
    const jc = jobCardHtml(job.assignment, cl).replace(/data-goto=/g, "data-pw-go=");
    el.innerHTML = `<div class="p-4 sm:p-5"><div class="pml-cards">${jc}${sched}${scope}${links}</div></div>`;
    loadBrief(id).then((b) => { const t = el.querySelector("[data-pw-scope]"); if (t) t.textContent = scopeLine(b); }).catch(() => {});
  }

  // Customer › Emails: every customer email template and what was recorded
  const EMAILS = [
    ["kickoff_schedule", "Schedule the kickoff call", "After you're assigned"],
    ["customer_kickoff", "Kickoff recap with the checklist PDF", "Within 24 hours of the kickoff call"],
    ["start_confirm", "Start date and material delivery", "The week before the start"],
    ["day1", "Day 1: on site, before photos", "The first work day"],
    ["daily", "Progress update", "Each work day; starts from the last one"],
    ["completion", "Completion with the signed form", "The last day"],
    ["crew_kickoff", "Crew boss: kickoff checklist and expectations", "To the crew, after the crew kickoff call"],
  ];
  function viewEmails(el) {
    if (!L) { el.innerHTML = `<div class="p-5 text-sm text-black/40">Loading…</div>`; return; }
    const msgs = L.messages || [];
    const lastOf = (k) => msgs.find((m) => m.kind === k);
    el.innerHTML = `<div class="p-4 sm:p-5">
      <div class="text-sm font-extrabold text-ink-900">Write an email</div>
      <div class="text-[11px] text-black/50 mb-2">Each opens a ready-made email (Leo's templates) to the job's main contacts. Send it from your own email, then press Mark as sent: it's recorded below and filed to "7 Notes". The photo links open the customer portal.</div>
      <div class="pw-emails">${EMAILS.map(([k, l, w]) => { const m = lastOf(k);
        return `<div class="pw-email"><div class="min-w-0"><b>${esc(l)}</b><small>${esc(w)}${m ? ` · last ${m.status === "sent" ? "sent" : "marked not needed"} ${md(m.at)}` : ""}</small></div>
          <button type="button" class="pd-btn${k === "daily" ? " pw-main" : ""}" data-pw-email="${k}">Write</button></div>`; }).join("")}</div>
      <div class="text-sm font-extrabold text-ink-900 mt-4 mb-1">Emails recorded on this job</div>
      ${msgs.length ? msgs.map((m) => `<div class="pml-msg"><span class="text-[11px] text-black/45 tabular-nums w-16 shrink-0">${md(m.at)}</span>
          <div class="min-w-0 flex-1"><div class="text-xs font-semibold text-ink-900 truncate">${esc(m.subject || m.label)}</div>
            <div class="text-[11px] text-black/50 truncate">${m.status === "sent" ? "Sent" : "Not needed"}${m.to_addr ? ` to ${esc(m.to_addr)}` : ""}${m.note ? ` · ${esc(m.note)}` : ""}${m.by_email ? ` · ${esc(m.by_email)}` : ""}</div></div></div>`).join("")
        : `<div class="text-xs text-black/45 py-2">No emails recorded yet.</div>`}
      <div class="text-[11px] text-black/45 mt-3">Text threads with the customer and the crew aren't in the app yet; tick "text threads started" in Pre-construction.</div></div>`;
  }

  // Money › Budget vs spent: the job cost card (per category vs the estimate) and the money facts
  async function viewBudget(el) {
    const sp = (L && L.spend) || {};
    const facts = `<div class="pml-card"><div class="pml-card-h">Contract and billing <button type="button" class="pd-btn" data-pw-go="billing">Billing and spend</button></div>
      <div class="pml-kv"><span>Contract</span><b>${money(sp.contract)}${sp.pending_contract ? ` <span class="text-black/45">+ ${money(sp.pending_contract)} pending</span>` : ""}</b></div>
      <div class="pml-kv"><span>Invoiced</span><b>${money(sp.invoiced)}</b></div>
      <div class="pml-kv"><span>Owed by the customer</span><b>${money(sp.open_ar)}</b></div>
      <div class="pml-kv"><span>Spent so far (incl. receipts not in QuickBooks yet)</span><b>${money(sp.known)}${sp.budget ? ` of ${money(sp.budget)}` : ""}</b></div></div>`;
    const lines = (sp.lines || []).filter((l) => l.budget || l.spent);
    const budget = `<div class="pml-card"><div class="pml-card-h">Budget lines <button type="button" class="pd-btn" data-pw-go="receipts">Receipts</button></div>${lines.length ? `<table class="pml-budget"><thead><tr><th>Budget line</th><th>Spent</th><th>Budget</th></tr></thead><tbody>
      ${lines.map((l) => { const p = l.budget ? l.spent / l.budget : null; const cls = p == null ? "" : p > 1 ? "over" : p >= 0.8 ? "warn" : "";
        return `<tr><td>${esc(l.bucket)}<div class="pmb-bar ${cls}"><i style="width:${Math.min(100, Math.round((p || 0) * 100))}%"></i></div></td>
          <td class="${cls}">${money(l.spent)}${l.waiting ? `<div class="text-[10px] text-black/45">${money(l.waiting)} not in QB yet</div>` : ""}</td><td>${money(l.budget)}</td></tr>`; }).join("")}</tbody></table>`
      : `<div class="text-xs text-black/45">No budget lines yet.</div>`}</div>`;
    el.innerHTML = `<div class="p-4 sm:p-5"><div class="pml-cards">${facts}${budget}</div><div class="pw-jc mt-3" data-pw-jc><div class="text-xs text-black/40">Loading the job cost…</div></div></div>`;
    const jc = await api(`/jobtrack/job/${q}`).catch(() => null);
    const box = el.querySelector("[data-pw-jc]");
    if (box) box.innerHTML = jc ? costCardHtml(jc) : `<div class="text-xs text-black/45">No job cost tracking for this job yet.</div>`;
  }

  // a kickoff checklist's open items: answers still to confirm, and the ones not answered yet
  const openItems = (rv, who, form) => {
    if (!rv || !rv.answered || !rv.open.length) return "";
    const conf = rv.open.filter((o) => o.kind === "confirm"), blank = rv.open.filter((o) => o.kind === "blank");
    return `<div class="pw-h3 mt-3" style="font-size:13px">Open items on the ${who} Kickoff Checklist (${rv.open.length})
        <button type="button" class="pd-btn" data-pw-go="checklists:${form}">Open checklist</button></div>
      <ul class="pml-list">${conf.map((o) => `<li>${esc(o.text)}</li>`).join("")}${blank.length ? `<li class="text-black/50">${blank.length} not answered: ${esc(blank.slice(0, 8).map((o) => o.text.replace(": not answered yet", "")).join(", "))}${blank.length > 8 ? "…" : ""}</li>` : ""}</ul>`;
  };

  // Issues: flags and requests for help, red-flag crew forms, change orders, kickoff findings that cost money
  async function viewIssues(el) {
    el.innerHTML = `<div class="p-4 sm:p-5 pw-issues">
      <section><div class="pw-h3">Flags and requests for help <button type="button" class="pd-btn pdb-flagbtn" data-flagnew>⚑ Flag / Ask for help</button></div>
        <div class="text-[11px] text-black/50 mb-2">A date, crew, scope or safety problem: flag it so the office and the execs see it. Resolved ones stay as the job's issue history.</div>
        <div data-pw-flaghost>${opts.flagsHtml ? opts.flagsHtml() : ""}</div></section>
      <section><div class="pw-h3">Red flags from the crew</div><div data-pw-redflags class="grid gap-2"><div class="text-xs text-black/40">Loading…</div></div></section>
      <section><div class="pw-h3">Change orders</div><div data-pw-cos></div></section>
      <section><div class="pw-h3">Kickoff checklists: findings that cost money, open items</div><div data-pw-cost></div></section></div>`;
    const fh = el.querySelector("[data-pw-flaghost]");
    if (fh && !fh.textContent.trim()) fh.innerHTML = `<div class="text-xs text-black/45">No flags on this job.</div>`;
    // change orders (from the lifecycle's estimates)
    const cos = ((L && L.estimates) || []).filter((e) => e.co);
    el.querySelector("[data-pw-cos]").innerHTML = (cos.length ? `<table class="pml-budget pml-cos"><thead><tr><th>Change order</th><th>Amount</th></tr></thead><tbody>
      ${cos.map((e) => { const w = e.work && (e.work.start || e.work.end) ? `Work ${md(e.work.start)}–${md(e.work.finish || e.work.end)}` : "No work dates yet";
        const stl = e.status === "Pending" ? "Waiting on the customer" : e.status === "Rejected" ? "Declined" : (e.invoiced ? "Approved · invoiced" : "Approved · not invoiced");
        return `<tr><td>#${esc(e.doc || "")} <span class="text-[11px] font-semibold ${e.status === "Pending" ? "text-amber-700" : e.status === "Rejected" ? "text-black/45" : "text-emerald-700"}">${esc(stl)}</span><div class="text-[10px] text-black/45">${esc(w)}</div></td><td>${money(e.total)}</td></tr>`; }).join("")}</tbody></table>`
      : `<div class="text-xs text-black/45">No change orders on this job.</div>`)
      + `<div class="text-[11px] text-black/45 mt-1">Something the customer should pay for? Tell the office (flag it): they write the change order in QuickBooks, and it shows here once it's synced.</div>`;
    // kickoff findings
    const cost = L ? [...(L.customer_review?.cost || []).map((c) => ["Customer", c]), ...(L.crew_review?.cost || []).map((c) => ["Crew", c])] : [];
    const seen = new Set(), uniq = cost.filter(([, c]) => !seen.has(c.key) && seen.add(c.key));
    const cf = lcStep("cost_findings");
    el.querySelector("[data-pw-cost]").innerHTML = (uniq.length ? `<ul class="pml-list">${uniq.map(([f, c]) => `<li>${esc(c.text)}${c.note ? ` <span class="text-black/45">(${esc(c.note)})</span>` : ""} <span class="text-black/40">· ${f} checklist</span></li>`).join("")}</ul>`
      : `<div class="text-xs text-black/45">${L && (L.customer_review?.answered || L.crew_review?.answered) ? "Nothing on the kickoff checklists that usually costs money." : "The kickoff checklists aren't filled in yet."}</div>`)
      + (cf ? lcRow(cf, true) : "")
      + openItems(L && L.customer_review, "Customer", "customer") + openItems(L && L.crew_review, "Crew", "crew");
    // red-flag crew forms
    const rf = el.querySelector("[data-pw-redflags]");
    try {
      const r = await api(`/forms/submissions?project_qbo_id=${q}`);
      const xs = (r.submissions || []).filter((x) => x.red_flag);
      rf.innerHTML = xs.length ? xs.map((s) => submissionRowHtml(s, { showStatus: true })).join("") : `<div class="text-xs text-black/45">No crew form on this job raised a red flag.</div>`;
    } catch (e) { rf.innerHTML = `<div class="text-xs text-red-700">Couldn't load the crew forms: ${esc(e?.message || String(e))}</div>`; }
    if (!el._pwIssues) {
      el._pwIssues = true;
      el.addEventListener("click", (e) => {
        const b = e.target.closest("[data-sub]");
        if (b && el.contains(b)) openSubmissionModal(b.dataset.sub, () => { viewIssues(el); refreshBadges(); });
      });
    }
  }

  // Notes & office changes: one log (the office's changes, notes on steps and
  // crew days, flags, emails), newest first, plus Project Setup's state
  async function viewNotes(el) {
    el.innerHTML = `<div class="p-5 text-sm text-black/40">Loading the log…</div>`;
    const [ch, fl, wd, ms] = await Promise.all([
      api(`/pm/project/${q}/changes`).catch((e) => ({ error: e?.message || String(e), changes: [] })),
      api(`/pm/project/${q}/flags`).catch(() => ({ flags: [] })),
      api(`/pm/project/${q}/workdays`).catch(() => null),
      api(`/messages/project/${q}`).catch(() => null),
    ]);
    if (!el.isConnected) return;
    const log = [];
    for (const c of ch.changes || []) log.push({ at: c.at, k: "office", what: c.what, text: c.text, who: c.who });
    for (const s of (L ? L.stages.flatMap((x) => x.steps) : [])) if (s.note && s.ticked) log.push({ at: s.when, k: "note", what: "Step", text: `${s.label}: ${s.note}`, who: s.by });
    for (const s of (S ? S.steps : [])) {
      if (s.note) log.push({ at: s.at, k: "note", what: "Start-up", text: `${s.label}: ${s.note}`, who: s.by });
      for (const it of s.items || []) if (it.note) log.push({ at: it.at, k: "note", what: "Review", text: `${it.label}: ${it.note}`, who: it.by });
    }
    if (wd) for (const l of wd.lines || []) for (const [day, c] of Object.entries((wd.cells || {})[String(l.row)] || {})) {
      if (c && c.note) log.push({ at: day, k: "note", what: "Crew day", text: `${l.company}${l.lead ? ` · ${l.lead}` : ""}, ${md(day)}: ${c.note}`, who: c.by });
    }
    for (const f of fl.flags || []) {
      log.push({ at: f.raised_at, k: "flag", what: f.kind_label || "Flag", text: `${f.reason}${f.note ? `: ${f.note}` : ""}`, who: f.raised_by });
      if (f.resolved_at) log.push({ at: f.resolved_at, k: "flag", what: "Resolved", text: `${f.reason}${f.resolve_note ? `: ${f.resolve_note}` : ""}`, who: f.resolved_by });
    }
    for (const m of (L && L.messages) || []) log.push({ at: m.at, k: "email", what: "Email", text: `${m.subject || m.label}${m.to_addr ? ` (to ${m.to_addr})` : ""}${m.status !== "sent" ? " · marked not needed" : ""}`, who: m.by_email });
    // messages with this job attached (utils/messages.js)
    for (const m of (ms && ms.items) || []) log.push({ at: m.at, k: "msg", what: m.portal ? (m.from_portal ? `From the ${m.portal}` : `To the ${m.portal}`) : m.reply ? "Reply" : "Message", text: m.portal ? m.body : `${m.subject}: ${m.body}`, who: `${m.sender} to ${m.to || "the office"}`, link: m.mine ? `#/messages?id=${m.thread}` : null });
    log.sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
    const a = job && job.assignment;
    const su0 = L && L.setup;
    const KIND = [["all", "Everything"], ["office", "From the office"], ["note", "Notes"], ["flag", "Flags"], ["email", "Emails"], ["msg", "Messages"]];
    let f = "all";
    const draw = () => {
      const xs = log.filter((x) => f === "all" || x.k === f);
      el.innerHTML = `<div class="p-4 sm:p-5">
        ${su0 ? `<div class="pml-card mb-3"><div class="pml-card-h">Project Setup (the office's steps) <a class="pd-btn" href="#/setup?job=${encodeURIComponent(su0.key)}">Open</a></div>
          <div class="text-xs text-ink-900"><b>${su0.done} of ${su0.total} done</b>${su0.open.length ? ` · still open: ${esc(su0.open.map((x) => x.label.replace(/ \(.*\)$/, "") + (x.state === "review" ? " (re-review)" : "")).join("; "))}` : ""}</div>
          ${su0.flags.filter((x) => x.tone !== "info" && !/^Dates set/.test(x.text)).map((x) => `<div class="text-[11px] ${x.tone === "bad" ? "text-rose-700" : "text-amber-800"} mt-0.5">⚑ ${esc(x.text)}</div>`).join("")}
          ${L.ready && L.ready.needs_review ? `<div class="text-[11px] text-sky-800 mt-1">The office is re-checking part of the setup after a change.</div>` : ""}</div>` : ""}
        ${a && a.notes ? `<div class="pml-card mb-3"><div class="pml-card-h">The office's notes on the schedule</div><div class="text-xs text-black/70 whitespace-pre-wrap">${esc(a.notes)}</div></div>` : ""}
        <div class="pw-filters" role="group" aria-label="Show">${KIND.map(([k, l]) => `<button type="button" class="pw-fil" data-pw-fil="${k}" aria-pressed="${k === f}">${l} <small>${k === "all" ? log.length : log.filter((x) => x.k === k).length}</small></button>`).join("")}<button type="button" class="pd-btn ml-auto" data-pw-write>Message the customer or a crew</button></div>
        ${ch.error ? `<div class="text-xs text-red-700 my-2">Couldn't load the office changes: ${esc(ch.error)}</div>` : ""}
        ${ms ? "" : `<div class="text-xs text-red-700 my-2">Couldn't load the messages. Open this tab again to retry.</div>`}
        <div class="pw-log">${xs.length ? xs.slice(0, 150).map((x) => `<div class="pml-msg"><span class="text-[11px] text-black/45 tabular-nums w-16 shrink-0">${md(x.at)}</span>
            <div class="min-w-0 flex-1"><div class="text-xs text-ink-900"><span class="pw-lk ${x.k}">${esc(x.what)}</span> <span${x.k === "msg" ? ` class="whitespace-pre-wrap"` : ""}>${esc(x.text || "")}</span></div>
              ${x.who ? `<div class="text-[11px] text-black/45">${esc(x.who)}${x.link ? ` · <a class="underline" href="${x.link}">Open the conversation</a>` : ""}</div>` : ""}</div></div>`).join("")
          : `<div class="text-xs text-black/45 py-2">Nothing here yet.</div>`}</div>
        <div class="text-[11px] text-black/45 mt-2">Office changes cover the last 60 days (dates, crews, PM, schedules and setup; not your own). Notes come from steps, crew days and flags; messages are the ones sent with this job attached; emails you record are filed to "7 Notes" in Documents.</div></div>`;
      el.querySelectorAll("[data-pw-fil]").forEach((b) => b.addEventListener("click", () => { f = b.dataset.pwFil; draw(); }));
      el.querySelector("[data-pw-write]")?.addEventListener("click", () => composePortal(id, () => viewNotes(el)));
    };
    draw();
  }

  // ── events ──
  root.addEventListener("click", async (e) => {
    const t = e.target.closest("button,a");
    if (!t || !root.contains(t)) return;
    const inTl = !!t.closest("[data-pw-tl]");
    if (t.dataset.pwToggle) {
      const k = t.dataset.pwToggle;
      const set = _open.get(id) || new Set([...root.querySelectorAll("[data-pw-toggle][aria-expanded=true]")].map((b) => b.dataset.pwToggle));
      if (set.has(k)) set.delete(k); else set.add(k);
      _open.set(id, set);
      drawTimeline();
      return;
    }
    if (t.dataset.pwTab) { if (t.dataset.pwTab !== tab) { tab = t.dataset.pwTab; sub = (TAB_BY[tab].subs[0] || [])[0] || null; drawTabbar(); showTab(); } return; }
    if (t.dataset.pwSub) { if (t.dataset.pwSub !== sub) { sub = t.dataset.pwSub; drawTabbar(); showTab(); } return; }
    if (t.dataset.pwGo) { const [g, s] = t.dataset.pwGo.split(/:(.*)/s); switchTab(g, s || null); return; }
    if (t.dataset.pwDocview) { openDocViewer({ id: Number(t.dataset.pwDocview), filename: t.dataset.docname || "" }); return; }
    if (t.dataset.pwEmail) { openEmailComposer(id, t.dataset.pwEmail, changed); return; }
    if (t.dataset.pwPdf) { openChecklistPdf(id, t.dataset.pwPdf, t); return; }
    if (t.hasAttribute("data-pw-complete")) { openCompleteModal(id, changed); return; }
    if (t.hasAttribute("data-pw-reopen")) {
      if (!confirm("Reopen this job? It leaves the office's Closeout and comes back to your board.")) return;
      t.disabled = true;
      try { await api(`/pm/project/${q}/complete`, { method: "DELETE" }); changed(); }
      catch (err) { t.disabled = false; alert(err?.message || String(err)); }
      return;
    }
    if (t.dataset.pwStep) {
      const state = t.dataset.st;
      let note = null;
      if (state === "not_needed") { note = window.prompt("Why isn't it needed? (optional)", ""); if (note === null) return; }
      t.disabled = true;
      try { await api(`/pm/project/${q}/step`, { method: "POST", body: JSON.stringify({ key: t.dataset.pwStep, state, note }) }); changed(); }
      catch (err) { t.disabled = false; alert(`Couldn't save: ${err?.message || err}`); }
      return;
    }
    if (!inTl) return;
    // timeline-only: upload boxes and their files
    if (t.dataset.share) { await handleShareClick(e, (fid) => Object.values(docs?.files || {}).flat().find((x) => String(x.id) === String(fid))); return; }
    if (t.hasAttribute("data-pw-pick")) {
      const z = t.closest("[data-pw-upfolder]");
      const inp = document.createElement("input");
      inp.type = "file"; inp.multiple = true;
      inp.onchange = () => upload(inp.files, z.dataset.pwUpfolder, z.dataset.pwUplabel);
      inp.click();
    }
  }, sig);
  root.addEventListener("dragover", (e) => { const z = e.target.closest("[data-pw-upfolder]"); if (z) { e.preventDefault(); z.classList.add("over"); } }, sig);
  root.addEventListener("dragleave", (e) => { const z = e.target.closest("[data-pw-upfolder]"); if (z && !z.contains(e.relatedTarget)) z.classList.remove("over"); }, sig);
  root.addEventListener("drop", (e) => {
    const z = e.target.closest("[data-pw-upfolder]");
    if (!z) return;
    e.preventDefault(); z.classList.remove("over");
    upload(e.dataTransfer?.files, z.dataset.pwUpfolder, z.dataset.pwUplabel);
  }, sig);

  drawTimeline();
  drawTabbar();
  showTab();
  loadLc();
  loadSide();
  refreshBadges();
  return {
    switchTab,
    reload: () => { loadLc(); su?.reload(); },
    // the dashboard redraws its flags: the Issues tab follows
    refreshFlags: () => {
      const fh = root.querySelector("[data-pw-flaghost]");
      if (fh && opts.flagsHtml) fh.innerHTML = opts.flagsHtml() || `<div class="text-xs text-black/45">No flags on this job.</div>`;
      refreshBadges();
      loadLc();
    },
  };
}
