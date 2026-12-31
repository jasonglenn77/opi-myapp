// Crews (2026-12-14, owner): one page for everything about crews on projects.
// It grew out of the crew pay review (2026-12-05, for Shanna) and keeps its URL
// (#/crew-payments), its Pay Fridays grid, its Pay runs and its job side pane.
//
//   Tiles         the exec summary: projects needing a crew → crew assigned →
//                 offer sent → offer accepted → crew pay schedule reviewed (each
//                 tile shows the projects still missing that step), offers
//                 waiting, the next 4 pay Fridays, payments left, job health
//   Projects      one row per open project: crews and their offers, the
//                 schedule-reviewed step, scheduled / paid / left, next payment;
//                 a row opens to its crew pay lines
//   Crews         one row per crew company: jobs, offers, money, next payment;
//                 a row opens to its jobs and its pay lines by date
//   Pay Fridays   crews down the side, every other Friday across
//   Pay runs      (12/11, feedback #51) each payday: who to pay, to approve or hold.
//                 12/15: built by the hub from the same pay lines as Pay Fridays
//                 (D.runs), so a payment on one is on the other
//   Offers        every crew offer on the open projects: sent, answered, ended
//   Checks        crew forms missing + links to every crew pay check
//
// Crew, offer and schedule edits are made in Project Setup: "Edit crews" opens
// Setup's own job page at the crew step in an overlay (utils/setup-overlay.js),
// and the page reloads when it closes with changes. The job side pane is
// read-only (12/9). 12/14 (owner): an offer sent outside the app is recorded in
// Setup's crew step ("Offer sent outside the app" opens it); it's a real offer,
// tagged "Outside the app" here. The page itself edits only crew contacts on the
// Crews tab: crew boss name, phone, email and each crew lead's name, phone, email
// (GET/PATCH /crew-payments/contacts). 12/15: these emails are how crews sign in
// on the one login page (crewauth send_crew_link sends the sign-in link).
// "Paid in full" (hub.py): QuickBooks paid the scheduled crew pay; those
// projects get their own tile so the office confirms them in Setup, not chases.
// Data: GET /api/crew-payments/hub (backend/app/crewpay/hub.py, on top of
// review.py). Money per job and crew is added up here from the pay lines (moneyOf).
// 12/15 (owner): the hub is served from a saved copy when nothing changed (fast);
// "refreshing" means a newer one is being built, so the page asks again. Every
// tab count is set from the same data on every render (counts()). Finished jobs
// with crew pay still owed (books open) count as open. Older schedules not tied
// to a current estimate are reference only (D.ref_lines), never in a total.
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import { toast } from "../utils/help.js";
import { payRunFile, sendPayRun } from "../utils/pay-run-send.js";
import { openDocViewer } from "../utils/doc-viewer.js";
import { openSetupOverlay } from "../utils/setup-overlay.js";
import { openFormsPanel } from "./crew-payments.js";

const DAY = 864e5;
// Read-only overview pieces (12/9) and the hub (12/14); the rest of the page's
// CSS is .cpr in styles.css.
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
.cpr .pr-acts{display:flex;flex-wrap:wrap;gap:6px}
.cpr .pr-sent{flex-basis:100%;font-size:12px;color:var(--mut)}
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
.cpr .pr .link{background:none;border:0;padding:0;color:#0369a1;text-decoration:underline;text-underline-offset:2px;cursor:pointer;font-weight:600;text-align:left}
/* hub tiles (on the dark page: white cards) */
.cpr .hub-row{display:flex;gap:8px;flex-wrap:wrap;align-items:stretch}
.cpr .hub-t{font:inherit;text-align:left;background:#fff;color:var(--ink);border:2px solid transparent;border-radius:14px;padding:9px 12px 8px;min-width:150px;flex:1 1 150px;cursor:pointer;box-shadow:0 1px 2px rgba(0,0,0,.25);display:flex;flex-direction:column;gap:1px}
.cpr .hub-t:hover{border-color:#a7c4b1}
.cpr .hub-t[aria-pressed=true]{border-color:#4f7f61;box-shadow:0 0 0 2px rgba(79,127,97,.35)}
.cpr .hub-t .l{font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.04em;color:var(--mut)}
.cpr .hub-t b{font-size:24px;line-height:1.15;font-variant-numeric:tabular-nums}
.cpr .hub-t b small{font-size:13px;font-weight:700;color:var(--faint);margin-left:4px}
.cpr .hub-t .c{font-size:12px;color:var(--mut)}
.cpr .hub-t .c em{font-style:normal;font-weight:700;color:var(--look)}
.cpr .hub-t .bar{height:5px;border-radius:4px;background:#eef2f7;margin-top:5px;overflow:hidden}
.cpr .hub-t .bar i{display:block;height:100%;background:#4f7f61;border-radius:4px}
.cpr .hub-t.bad b{color:var(--bad)}
.cpr .hub-t.static{cursor:default}.cpr .hub-t.static:hover{border-color:transparent}
.cpr .hub-arrow{align-self:center;color:rgba(255,255,255,.35);font-weight:800}
.cpr .hub-rule{font-size:12px;color:rgba(255,255,255,.6);display:flex;gap:4px 12px;flex-wrap:wrap;align-items:center}
.cpr .hub-rule details{position:relative}
.cpr .hub-rule summary{cursor:pointer;color:rgba(255,255,255,.85);text-decoration:underline;text-underline-offset:2px;list-style:none}
.cpr .hub-rule summary::-webkit-details-marker{display:none}
.cpr .hub-rule ul{position:absolute;z-index:40;top:22px;left:0;background:#fff;color:var(--ink);border-radius:12px;box-shadow:0 12px 30px rgba(0,0,0,.45);padding:10px 14px 10px 28px;width:min(560px,90vw);font-size:12.5px;margin:0}
.cpr .hub-rule li{margin:3px 0}
.cpr .hub-nf{display:flex;gap:5px;flex-wrap:wrap;margin-top:4px}
.cpr .hub-nf .nf{border-color:rgba(0,0,0,.12);background:#f8fafc;color:var(--ink);padding:2px 7px;font-size:12px}
.cpr .hub-nf .nf span{color:var(--mut)}
.cpr .hub-nf .nf b{font-size:12.5px;line-height:1.3}
.cpr .hub-filt{font:inherit;font-size:12.5px;font-weight:700;border:0;background:#fff;color:var(--ink);border-radius:999px;padding:4px 10px;cursor:pointer}
/* hub tables */
.cpr .ht{width:100%;min-width:1100px}
.cpr .ht th{position:sticky;top:0;z-index:2;background:#fff;text-align:right;font-size:12px;color:var(--mut);font-weight:700;padding:9px 10px;border-bottom:1px solid rgba(0,0,0,.14);white-space:nowrap}
.cpr .ht th.l,.cpr .ht td.l{text-align:left}
.cpr .ht td{padding:8px 10px;border-bottom:1px solid var(--line);text-align:right;vertical-align:top;font-size:13px}
.cpr .ht tr.r:hover td{background:#f8fafc}
.cpr .ht .nm{font-weight:700}
.cpr .ht small{display:block;color:var(--faint);font-size:11.5px;font-weight:500}
.cpr .ht tr.x>td{background:#f8fafc;padding:10px 12px 14px 34px;text-align:left}
.cpr .ht .acts{white-space:nowrap}
.cpr .ht .acts .pd-btn{padding:3px 9px;font-size:12px}
.cpr .hc{display:inline-flex;flex-direction:column;align-items:flex-start;border-radius:9px;padding:2px 8px;margin:0 4px 4px 0;font-size:12px;font-weight:700;line-height:1.25;border:1px solid transparent;text-align:left}
.cpr .hc span{font-size:11px;font-weight:600}
.cpr .o-acc{background:var(--goodbg);color:var(--good)}
.cpr .o-sent{background:var(--bluebg);color:var(--blue)}
.cpr .o-appr{background:var(--badbg);color:var(--bad)}
.cpr .o-none{background:var(--nonebg);color:var(--none)}
.cpr .o-end{background:var(--lookbg);color:var(--look)}
.cpr .o-miss{background:#fff;color:var(--bad);border-color:#fecdd3}
.cpr .rv{font-size:12px;font-weight:700;white-space:nowrap}
.cpr .rv.ok{color:var(--good)}.cpr .rv.re{color:var(--look)}.cpr .rv.no{color:var(--faint);font-weight:600}
.cpr .xin{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px;font-size:12.5px}
.cpr .xin .r{margin-left:auto;display:flex;gap:6px}
.cpr .xt{width:100%;font-size:12.5px;background:#fff;border:1px solid var(--line);border-radius:10px;border-collapse:separate;border-spacing:0;overflow:hidden}
.cpr .xt th{font-size:11px;color:var(--mut);font-weight:700;text-align:left;padding:5px 8px;border-bottom:1px solid var(--line);background:#fff;white-space:nowrap}
.cpr .xt td{padding:5px 8px;border-bottom:1px solid rgba(0,0,0,.05);text-align:left;vertical-align:top}
.cpr .xt .n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.cpr .xt tr.done td{color:var(--faint)}
.cpr .xh{font-size:12px;font-weight:800;margin:10px 0 5px;color:#334155}
.cpr .ofc{display:flex;gap:6px;flex-wrap:wrap;padding:12px 14px 4px}
.cpr .ofc .sc{border-color:rgba(0,0,0,.12);background:#f8fafc;color:var(--ink)}
.cpr .ofc .sc b{color:var(--ink)}
.cpr .ofc .sc[aria-pressed=true]{background:#111827;color:#fff;border-color:#111827}.cpr .ofc .sc[aria-pressed=true] b{color:#fff}
.cpr .ofn{font-size:12px;color:var(--mut);padding:2px 14px 8px}
.cpr .ck{padding:14px 16px;display:grid;gap:10px;max-width:1080px}
.cpr .ck a.lk{display:block;border:1px solid var(--line);border-radius:12px;padding:10px 12px;color:var(--ink);text-decoration:none}
.cpr .ck a.lk:hover{background:#f8fafc}
.cpr .ck a.lk b{display:block}.cpr .ck a.lk span{font-size:12.5px;color:var(--mut)}
.cpr .tabs .tab{flex:none}
/* 12/14: outside-the-app tag, paid in full, crew contacts */
.cpr .o-pf{background:#ecfdf5;color:#047857;border:1px solid #a7f3d0}
.cpr span.hc-tag{display:inline-block;font-size:10.5px;font-weight:800;text-transform:uppercase;letter-spacing:.03em;border-radius:6px;padding:0 5px;margin-left:4px;border:1px dashed currentColor;vertical-align:1px}
.cpr .rv.pf{color:#047857}
.cpr .ocov{font-size:11.5px;color:var(--mut);margin-top:2px}
.cpr .ocov b{color:var(--ink)}
.cpr .ctbar{display:flex;gap:6px 14px;flex-wrap:wrap;align-items:center;padding:10px 14px;border-bottom:1px solid var(--line);font-size:12.5px}
.cpr .ctbar b.big{font-size:14px}
.cpr .ctbar .r{margin-left:auto}
.cpr .ctt{width:100%;font-size:12.5px;border-collapse:collapse}
.cpr .ctt th{font-size:11px;color:var(--mut);font-weight:700;text-align:left;padding:5px 6px;border-bottom:1px solid var(--line);white-space:nowrap}
.cpr .ctt td{padding:4px 6px;border-bottom:1px solid rgba(0,0,0,.05);vertical-align:middle}
.cpr .ctt tr.boss td{background:#f8fafc;font-weight:700}
.cpr .ctt .input{font-size:12.5px;padding:4px 7px;width:100%;min-width:110px}
.cpr .ctt td.role{white-space:nowrap;width:1%}
.cpr .ctt td.sv{white-space:nowrap;width:1%}
.cpr .ctt td,.cpr .ctt th{text-align:left}
.cpr .ctt input.input.bad{border-color:#e11d48;box-shadow:0 0 0 2px rgba(225,29,72,.22)}
.cpr .ctt tr.boss .input{font-weight:400}
.cpr .ctt [data-ct-save]:disabled{opacity:.45;cursor:default}
.cpr .ctsm{display:block;color:var(--faint);font-size:11.5px;font-weight:500}
@media(max-width:700px){.cpr .hub-arrow{display:none}.cpr .hub-t{min-width:130px;padding:7px 10px}.cpr .hub-t b{font-size:20px}.cpr .hub-rule>span{display:none}}`;
  document.head.appendChild(s);
})();
const pd = (s) => { const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return new Date(y, m - 1, d); };
const addD = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const md = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
const mdy = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const wd = (d) => d.toLocaleDateString("en-US", { weekday: "short" });
const money = (v) => (v < 0 ? "−$" : "$") + Math.round(Math.abs(v || 0)).toLocaleString("en-US");
// 12/16 (#61): a daily-rate pay line: "$500/day × 10 est. days"
const dailyTxt = (l) => (l && l.rate ? `${money(l.rate)}/day × ${(Math.round(Number(l.days || 0) * 100) / 100).toLocaleString("en-US")} est. day${Number(l.days) === 1 ? "" : "s"}` : "");
const dailySub = (l) => (l && l.rate ? `<small class="faint" style="display:block;font-weight:400" title="A daily rate: the crew is paid for the days actually worked">${dailyTxt(l)}</small>` : "");
const k$ = (v) => { const a = Math.abs(v), s = v < 0 ? "−$" : "$"; return a >= 1e6 ? s + (a / 1e6).toFixed(2) + "M" : a >= 1e4 ? s + Math.round(a / 1e3) + "K" : a >= 1e3 ? s + (a / 1e3).toFixed(1) + "K" : s + Math.round(a); };
const utcDay = (s) => { const d = new Date(String(s).replace(" ", "T") + (/[zZ+]/.test(String(s).slice(10)) ? "" : "Z")); return isNaN(d) ? pd(s) : d; };   // audit times are stored in UTC
const num = (s) => { const v = Number(String(s).replace(/[$,\s]/g, "")); return Number.isFinite(v) ? v : null; };
// MM/DD/YY. A stored time (UTC) is shown on the office's day; a typed date (no time) as is.
const d8 = (d) => `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}/${String(d.getFullYear()).slice(2)}`;
const dt = (s) => (!s ? null : String(s).length <= 10 || / 00:00:00$/.test(String(s)) ? pd(s) : utcDay(s));
const d8s = (s) => (s ? d8(dt(s)) : "");

const SL = { good: "Good", look: "Needs a look", ahead: "Paid ahead", over: "Over the estimate", nosched: "No schedule" };
const RANK = { over: 0, nosched: 1, ahead: 2, look: 3, good: 4 };
const PAPER = new Set(["no_forms"]);
const DRIVE = new Set(["app_edit", "file"]);
const OPEN = ["hold", "update_schedule", "still_owed", "create_schedule", "record_in_qbo", "fix_sheet", "fix_setup", "tag_in_qbo", "not_recorded", "get_form", "move_in_qbo"];
const isOpenIssue = (i) => !i.decision || i.changed || OPEN.includes(i.decision.status);
const LINE = {
  paid: ["Paid", "st-paid"], early: ["Paid early", "st-early"], more: ["Paid more", "st-more"], part: ["Part paid", "st-late"],
  marked: ["Marked paid", "st-pending"], unpaid: ["Not paid", "st-late"], due: ["Due", "st-due"], planned: ["Planned", "st-pending"],
  covered: ["Covered by other payments", "st-paid"], billed: ["Bill entered, not paid", "st-due"],
};
const DONE = ["paid", "early", "more", "marked", "covered"];
// 12/15 (owner): the money row's boxes, each a filter on every tab
const FLAGS = {
  sched: "Scheduled, still to pay", pastdue: "Past due, not paid", overpaid: "Overpaid",
  ahead: "Paid ahead", unrec: "Not reconciled", nosched: "Crew with no schedule",
};
const SRC = { sheet: "From the Drive sheet", app: "Made in the app", sheet_covered: "Covered by another estimate's sheet" };
const LS = "opi_crewpay";
// crew offers: chip class + the word on a project's crew chip
const OFFER = {
  none: ["o-none", "no offer in the app"], sent: ["o-sent", "offer sent"], crew_accepted: ["o-appr", "said yes: approve it"],
  accepted: ["o-acc", "accepted"], declined: ["o-end", "declined"], not_approved: ["o-end", "not approved"],
  withdrawn: ["o-end", "withdrawn"], replaced: ["o-end", "replaced"],
};
const OFFER_TABS = [
  ["", "All"], ["sent", "Waiting for the crew"], ["crew_accepted", "Needs office approval"], ["accepted", "Accepted"],
  ["declined", "Declined"], ["not_approved", "Not approved"], ["withdrawn", "Withdrawn"], ["replaced", "Replaced by a revised offer"],
];
// the funnel: each step counted among the projects that need a crew. 12/14: a
// project paid in full isn't chased for its offer or schedule review (chase: true);
// it shows in the "Paid in full, not reviewed" tile instead.
const STAGES = [
  { k: "assigned", label: "Crew assigned", has: (p) => p.assigned, without: "without a crew company on every estimate" },
  { k: "sent", label: "Offer sent", has: (p) => p.offer_sent, without: "with a crew still to be sent an offer", chase: true },
  { k: "accepted", label: "Offer accepted", has: (p) => p.offer_accepted, without: "with a crew offer not accepted yet", chase: true },
  { k: "reviewed", label: "Schedule reviewed", has: (p) => p.reviewed, without: "with the crew payment schedule not reviewed", chase: true },
];
const pfOpen = (p) => p.needs_crew && p.paid_full && !p.reviewed;
const EMAIL_RE = /^[^@\s,;]+@[^@\s,;]+\.[A-Za-z]{2,}$/;
const VIEWS = ["proj", "crews", "fri", "runs", "offers", "checks"];

export async function crewPayPage(routeFn) {
  setShell({
    title: "Crews",
    subtitle: "Every crew on every open project: who's assigned, crew offers, the pay schedule and what's left to pay. Changes are made in Project Setup.",
    bodyHtml: `<div id="cpr" class="cpr"><div class="card p-6 text-sm text-black/45">Loading crews…</div></div>`,
    routeFn,
  });
  const root = document.getElementById("cpr");
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(LS) || "{}"); } catch { saved = {}; }
  const hp = new URLSearchParams(location.hash.split("?")[1] || "");
  const v0 = hp.get("v") || saved.v;
  const st = { v: VIEWS.includes(v0) ? v0 : v0 === "paper" ? "checks" : "proj", q: "", crew: "", pm: "", scope: saved.scope || "open", focus: "", flag: "", stage: "",
    offF: hp.get("offer") || "", open: new Set(), job: null, jobCrew: null, jobK: null, deciding: null, extra: {},
    ctAll: false };
  let C = null;            // crew contacts (Crews tab), loaded when first shown
  let CB = null;           // 12/16: the crew portal switch (Crews can see pay & lead checklists)
  const keep = () => localStorage.setItem(LS, JSON.stringify({ v: st.v, scope: st.scope }));
  let D = null, H = null, P = {};
  let J, ANCHOR, curK, TODAY, byE, FL = {};

  // The checks come from a saved snapshot that rebuilds in the background after
  // an edit (Setup's crew pay, a decision): while it says "refreshing", ask again
  // so the page doesn't keep showing the old figures.
  // 12/15: "refreshing" = the saved copy is being rebuilt: ask again (not fresh) until it's done
  let again = null, tries = 0;
  async function load(fresh = false) {
    D = await api(`/crew-payments/hub${fresh ? "?fresh=1" : ""}`);
    index();
    clearTimeout(again);
    if (D.snapshot?.refreshing && tries < 12) {
      tries += 1;
      again = setTimeout(() => { if (root.isConnected && !st.deciding && !st.holding && !root.querySelector("[data-dirty]")) refresh(null, false).catch(() => {}); }, 5000);
    } else tries = 0;
  }
  try { await load(); } catch (e) {
    root.innerHTML = `<div class="card p-6 text-sm text-red-700">Couldn't load crews: ${esc(e?.message || String(e))}</div>`;
    return;
  }

  // ---------- derived ----------
  const friOf = (k) => addD(ANCHOR, k * 14);
  const isOff = (d) => d.getDay() !== 5 || Math.round((d - ANCHOR) / DAY) % 14 !== 0;
  const TOL = (v) => Math.max(D.rules.tol_abs || 250, (D.rules.tol_pct || 0.05) * Math.abs(v));
  // 12/15: a payment still to pay: nothing paid on it yet, or short by more than the tolerance (as review.owes)
  const owes = (l) => l.amount - l.got > (l.got > 0.004 ? TOL(l.amount) : 0.004);
  const nameOf = (e) => P[e]?.name || J[e]?.name || e;
  const short = (e) => { const n = nameOf(e).split(" - "); return n.length > 1 ? `${n[0]} ${n[1]}` : n[0]; };
  const place = (e) => nameOf(e).split(" - ").slice(2).join(" - ");
  function index() {
    J = D.jobs; ANCHOR = pd(D.anchor); curK = D.k_now; TODAY = pd(D.asof); H = D.hub; P = H.projects;
    byE = {};
    const g = (e) => (byE[e] ||= { pairs: [], scheds: [], lines: [], bills: [], lodg: [], issues: [] });
    D.pairs.forEach((p) => g(p.e).pairs.push(p));
    D.scheds.forEach((s) => g(s.e).scheds.push(s));
    D.lines.forEach((l) => { l.dd = l.date ? pd(l.date) : null; g(l.e).lines.push(l); });
    D.bills.forEach((b) => { b.dd = pd(b.date); g(b.e).bills.push(b); });
    D.lodging.forEach((x) => g(x.e).lodg.push(x));
    D.issues.forEach((i) => g(i.entity_id).issues.push(i));
    D.ref_lines ||= [];
    D.ref_lines.forEach((l) => g(l.e).ref = [...(g(l.e).ref || []), l]);
    D.runs ||= [];
  }
  // per job: the money row's boxes (scheduled, past due, overpaid, paid ahead, not
  // reconciled, no schedule); run after every load, once the helpers below exist
  function computeFlags() {
    FL = {};
    Object.keys(J).forEach((e) => {
      const X = byE[e] || { pairs: [], lines: [], bills: [], issues: [] }, shut = shutJ(e);
      const own = shut ? [] : (X.lines || []).filter((l) => l.state !== "marked" && owes(l));
      const sched = own.filter((l) => l.k != null && l.k >= curK), past = own.filter((l) => l.k != null && l.k < curK);
      const sum = (xs) => xs.reduce((t, l) => t + Math.max(0, l.amount - l.got), 0);
      const opn = (X.issues || []).filter((i) => isOpenIssue(i));
      const overS = (X.pairs || []).filter((p) => p.has_sched && p.paid > p.schedule + TOL(p.schedule));
      const unB = (X.bills || []).filter((b) => !b.line && (X.pairs || []).some((p) => p.crew === b.crew && p.has_sched));
      const mk = (X.lines || []).filter((l) => l.state === "marked");
      FL[e] = {
        sched: sched.length, schedAmt: sum(sched), pastdue: past.length, pastAmt: sum(past),
        overEst: J[e].status === "over" || opn.some((i) => i.type === "over_est"), overSched: overS.length,
        overpaid: (J[e].status === "over" || opn.some((i) => i.type === "over_est") || overS.length) ? 1 : 0,
        ahead: opn.some((i) => i.type === "ahead") ? 1 : 0,
        unB: unB.length, unBAmt: unB.reduce((t, b) => t + b.amount, 0), marked: mk.length, unrec: unB.length + mk.length,
        nosched: opn.some((i) => i.type === "crew_no_sched") ? 1 : 0,
      };
    });
  }
  const flagOk = (e) => !st.flag || !!(FL[e] && FL[e][st.flag]);
  const E = (e) => byE[e] || { pairs: [], scheds: [], lines: [], bills: [], lodg: [], issues: [] };
  const crewsOf = (e) => [...new Set([...E(e).pairs.map((p) => p.crew), ...(P[e]?.crews || []).map((c) => c.name)])];
  // 12/11 (owner): a closed-out job's crew pay still scheduled is off Cash Flow, so it isn't counted as owed here
  // 12/15: the Cash Flow rule: books closed (closed out, or ended before 10/1 and not included) -> nothing owed
  const shutJ = (e) => !!(J[e]?.closed_out || J[e]?.books_closed);
  const shutWord = (e) => (J[e]?.closed_out ? "closed out" : "books closed");
  // open = running or not started, or (12/15, 5235) finished with crew pay still owed
  const isOpenJob = (e) => ["active", "upcoming"].includes(J[e]?.state) || (J[e]?.owed || 0) > 0;
  const pmOf = (e) => P[e]?.pm || J[e]?.pm || "";
  const pmOk = (e) => !st.pm || pmOf(e).split(", ").includes(st.pm);
  const inScope = (e) => J[e] && (isOpenJob(e) || st.scope === "recent") && pmOk(e);
  const matches = (e) => {
    if (!inScope(e)) return false;
    if (st.focus && J[e].status !== st.focus) return false;
    if (!flagOk(e)) return false;
    if (st.crew && !crewsOf(e).includes(st.crew)) return false;
    if (st.q) { const h = `${J[e].name} ${pmOf(e)} ${crewsOf(e).join(" ")}`.toLowerCase(); if (!h.includes(st.q)) return false; }
    return true;
  };
  const pill = (e) => J[e] ? `<span class="pill p-${J[e].status}">${SL[J[e].status]}</span>` : "";
  const tot = (e, f) => E(e).pairs.reduce((t, p) => t + (p[f] || 0), 0);
  const budget = (e) => J[e].labor_est || 0;   // accepted estimates only: pending change orders are shown beside it, not counted
  // Money for a job (and one crew): scheduled = its crew pay lines; paid = the
  // QuickBooks bills matched to the job and crew; left = what the lines still
  // need (marked-paid lines and closed-out jobs owe nothing, as on Pay Fridays);
  // a payment is "left" while it's short by more than the tolerance.
  function moneyOf(e, crew) {
    const X = E(e), shut = shutJ(e);
    const ls = X.lines.filter((l) => !crew || l.crew === crew);
    const live = shut ? [] : ls.filter((l) => l.state !== "marked");
    const rem = live.filter(owes);
    const past = rem.filter((l) => l.k != null && l.k < curK), fut = rem.filter((l) => l.k != null && l.k >= curK);
    const nk = fut.length ? Math.min(...fut.map((l) => l.k)) : null;
    const owe = (xs) => xs.reduce((t, l) => t + Math.max(0, l.amount - l.got), 0);
    return {
      sched: ls.reduce((t, l) => t + l.amount, 0), paid: X.pairs.filter((p) => !crew || p.crew === crew).reduce((t, p) => t + p.paid, 0),
      left: owe(rem), n: rem.length, past: past.length, pastAmt: owe(past), nextK: nk, nextAmt: nk == null ? 0 : owe(fut.filter((l) => l.k === nk)),
    };
  }
  // The project list: open projects (hub.py), plus jobs finished in the last 90
  // days when that scope is picked (crew pay only: no setup steps for those).
  function plist() {
    const L = H.open_ids.map((e) => P[e]);
    if (st.scope === "recent") {
      Object.keys(J).filter((e) => !P[e] && J[e].state === "finished").forEach((e) => L.push({
        id: e, name: J[e].name, pm: J[e].pm, start: J[e].start, end: J[e].end, state: "finished", finished: true, health: J[e].status,
        crews: E(e).pairs.filter((p) => p.has_sched || p.paid).map((p) => ({ name: p.crew, offer: null })),
      }));
    }
    return L;
  }
  const crewNames = (p) => [...new Set([...(p.crews || []).map((c) => c.name), ...E(p.id).pairs.filter((x) => x.has_sched || x.paid).map((x) => x.crew)])];
  const pBase = (p) => pmOk(p.id) && (!st.crew || crewNames(p).includes(st.crew));
  const pMatch = (p) => {
    if (!pBase(p)) return false;
    if (st.focus && p.health !== st.focus) return false;
    if (!flagOk(p.id)) return false;
    if (st.stage === "needs" && !p.needs_crew) return false;
    if (st.stage === "waiting" && !(p.offers_waiting || p.offers_to_approve)) return false;
    if (st.stage === "paidfull" && (p.finished || !pfOpen(p))) return false;
    const sg = STAGES.find((x) => x.k === st.stage);
    if (sg && (p.finished || !p.needs_crew || sg.has(p) || (sg.chase && p.paid_full))) return false;
    if (st.q && !`${p.name} ${p.pm || ""} ${crewNames(p).join(" ")}`.toLowerCase().includes(st.q)) return false;
    return true;
  };
  computeFlags();
  const stateWord = (p) => (p.finished || p.state === "finished") && (J[p.id]?.owed || 0) > 0 ? "finished, crew pay still owed" : p.finished || p.state === "finished" ? "finished" : p.state === "active" ? "running" : p.state === "upcoming" ? "not started" : p.start ? "in setup" : "in setup, no dates";

  // ---------- frame ----------
  root.innerHTML = `
    <div class="hub-row" id="cpFunnel" role="group" aria-label="Crews on open projects"></div>
    <div class="hub-rule" id="cpRule"></div>
    <div class="hub-row" id="cpMoney"></div>
    <div class="cpr-tb">
      <input class="input cpr-q" id="cpQ" type="search" placeholder="Search job, PM or crew" aria-label="Search">
      <select class="input cpr-sel" id="cpPm" aria-label="Project manager"><option value="">All PMs</option></select>
      <select class="input cpr-sel" id="cpCrew" aria-label="Crew company"><option value="">All crews</option></select>
      <select class="input cpr-sel" id="cpScope" aria-label="Which jobs"><option value="open">Open + crew pay owed</option><option value="recent">Open + finished in the last 90 days</option></select>
      <span id="cpFilt"></span>
      <span class="cpr-right">
        <details class="cpr-more"><summary class="pd-btn">Key</summary><div class="cpr-menu" id="cpKey"></div></details>
        <details class="cpr-more"><summary class="pd-btn">More</summary><div class="cpr-menu cpr-links">
          <a href="#/crew-payments/checks?tab=issues">All checks (every job, <span id="cpOther"></span> outside these jobs)</a>
          <a href="#/crew-payments/checks?tab=forms">Crew forms on file</a>
          <a href="#/setup">Project Setup</a>
        </div></details>
      </span>
    </div>
    <div class="cpr-tb">
      <div class="tabs" role="tablist" aria-label="View">
        <button class="tab" role="tab" data-v="proj">Projects<span class="tab-n" id="cpProjN"></span></button>
        <button class="tab" role="tab" data-v="crews">Crews<span class="tab-n" id="cpCrewsN"></span></button>
        <button class="tab" role="tab" data-v="fri">Pay Fridays<span class="tab-n" id="cpFriN"></span></button>
        <button class="tab" role="tab" data-v="runs">Pay runs<span class="tab-n" id="cpRunsN"></span></button>
        <button class="tab" role="tab" data-v="offers">Offers<span class="tab-n" id="cpOffN"></span></button>
        <button class="tab" role="tab" data-v="checks">Checks<span class="tab-n" id="cpPaperN"></span></button>
      </div>
      <div class="cpr-sum" id="cpChips" role="group" aria-label="Job health"></div>
      <span class="cpr-asof" id="cpAsof"></span>
    </div>
    <div class="cpr-main card" id="cpMain">
      <div class="cpr-view" id="vProj"></div>
      <div class="cpr-view" id="vCrews" hidden></div>
      <div class="cpr-view" id="vFri" hidden></div>
      <div class="cpr-view" id="vRuns" hidden></div>
      <div class="cpr-view" id="vOffers" hidden></div>
      <div class="cpr-view" id="vChecks" hidden></div>
      <aside class="cpr-pane" id="cpPane" aria-label="Job crew pay" aria-hidden="true"><div class="cpr-ph" id="cpPh"></div><div class="cpr-pb" id="cpPb"></div></aside>
    </div>`;
  const $ = (s) => root.querySelector(s);
  const main = $("#cpMain"), pane = $("#cpPane");
  const ac = new AbortController();
  const on = (t, ev, fn) => t.addEventListener(ev, fn, { signal: ac.signal });
  on(window, "hashchange", () => { if (!location.hash.startsWith("#/crew-payments")) ac.abort(); });
  const fit = () => { const top = main.getBoundingClientRect().top + scrollY; main.style.height = Math.max(440, innerHeight - top - (innerWidth < 1024 ? 90 : 18)) + "px"; };

  function fillSelects() {
    const all = [...new Set([...D.pairs.map((p) => p.crew), ...Object.values(P).flatMap((p) => p.crews.map((c) => c.name))])].filter(Boolean).sort();
    $("#cpCrew").innerHTML = `<option value="">All crews</option>` + all.map((c) => `<option${c === st.crew ? " selected" : ""}>${esc(c)}</option>`).join("");
    const pms = [...new Set([...Object.values(P), ...Object.values(J)].flatMap((p) => String(p.pm || "").split(", ")).filter(Boolean))].sort();
    $("#cpPm").innerHTML = `<option value="">All PMs</option>` + pms.map((c) => `<option${c === st.pm ? " selected" : ""}>${esc(c)}</option>`).join("");
  }
  fillSelects();
  $("#cpScope").value = st.scope;
  $("#cpOther").textContent = D.other_checks;

  // ---------- tiles, chips, key ----------
  function tiles() {
    const ps = H.open_ids.map((e) => P[e]).filter(pBase);
    const need = ps.filter((p) => p.needs_crew);
    const pct = (n) => (need.length ? Math.round((n / need.length) * 100) : 0);
    let h = `<button class="hub-t" type="button" data-stage="needs" aria-pressed="${st.stage === "needs"}" title="Show the projects that need a crew">
        <span class="l">Need a crew</span><b>${need.length}<small>of ${ps.length}</small></b><span class="c">open projects</span></button>`;
    STAGES.forEach((sg) => {
      const n = need.filter(sg.has).length, miss = need.length - n;
      // 12/14: a project paid in full isn't chased for its offer or schedule review
      const pf = sg.chase ? need.filter((p) => !sg.has(p) && p.paid_full).length : 0, chase = miss - pf;
      const cap = miss ? `${chase ? `<em>${chase}</em> to chase` : "none to chase"}${pf ? ` · ${pf} paid in full` : ""}` : "all done";
      h += `<span class="hub-arrow" aria-hidden="true">→</span><button class="hub-t" type="button" data-stage="${sg.k}" aria-pressed="${st.stage === sg.k}" title="Show the ${chase} project${chase === 1 ? "" : "s"} ${sg.without}${pf ? ` (${pf} paid in full are left out: see Paid in full, not reviewed)` : ""}">
        <span class="l">${sg.label}</span><b>${n}<small>${pct(n)}%</small></b><span class="c">${cap}</span><span class="bar"><i style="width:${pct(n)}%"></i></span></button>`;
    });
    const pfn = need.filter(pfOpen).length;
    h += `<button class="hub-t" type="button" data-stage="paidfull" aria-pressed="${st.stage === "paidfull"}" title="Projects whose crews QuickBooks has already paid in full but whose crew payment schedule isn't marked reviewed in Setup: confirm them in Setup instead of chasing the offer" style="flex:0 1 170px">
        <span class="l">Paid in full, not reviewed</span><b>${pfn}</b><span class="c">${pfn ? "confirm in Setup, no chasing" : "none waiting"}</span></button>`;
    const offs = H.offers.filter((o) => pmOk(o.e) && (!st.crew || o.crew === st.crew));
    const wait = offs.filter((o) => o.status === "sent").length, appr = offs.filter((o) => o.status === "crew_accepted").length;
    h += `<button class="hub-t${appr ? " bad" : ""}" type="button" data-stage="waiting" aria-pressed="${st.stage === "waiting"}" title="Show the projects with an offer waiting for an answer or for the office's approval" style="flex:0 1 170px">
        <span class="l">Offers waiting</span><b>${wait + appr}</b><span class="c">${wait} on the crew · ${appr ? `<em>${appr} need approval</em>` : "0 need approval"}</span></button>`;
    $("#cpFunnel").innerHTML = h;
    $("#cpRule").innerHTML = `<span>${esc(H.rules.open)} ${esc(H.rules.needs_crew)}</span><details><summary>How each step is counted</summary><ul>${["needs_crew", "offers", "reviewed", "outside", "paid_full"].filter((k) => H.rules[k]).map((k) => `<li>${esc(H.rules[k])}</li>`).join("")}<li>Offers are counted per estimate and crew company: "2 of 3 estimates" means 2 of the 3 estimates this crew is still to be paid on have an offer.</li><li>Crew assigned: Project Setup's "Crew company assigned" step is done (every accepted estimate has its crew company).</li><li>A change that reopens the schedule step in Setup (a new crew, new dates, a change order) counts as not reviewed until it's re-checked. A crew change shows as "Crew changed" on the project; the crew still counts as assigned.</li><li>Money: the app's crew pay lines, matched to QuickBooks Contract Labor and the crew's own Lodging bills.</li></ul></details>`;
    // money row
    const es = new Set(plist().filter(pBase).map((p) => p.id));
    const due = (k) => D.lines.filter((l) => l.k === k && es.has(l.e) && (!st.crew || l.crew === st.crew) && l.state !== "marked" && !shutJ(l.e) && owes(l)).reduce((t, l) => t + Math.max(0, l.amount - l.got), 0);
    const ks = [0, 1, 2, 3].map((i) => curK + i), four = ks.reduce((t, k) => t + due(k), 0);
    // 12/15 (owner): scheduled, past due, overpaid, paid ahead, not reconciled, no schedule: each a count and a filter
    const js = [...es].filter((e) => J[e] && FL[e]);
    const M = js.map((e) => (st.crew ? moneyOf(e, st.crew) : null));
    const sumF = (f) => js.reduce((t, e, i) => t + (st.crew ? ({ sched: M[i].n - M[i].past, schedAmt: M[i].left - M[i].pastAmt, pastdue: M[i].past, pastAmt: M[i].pastAmt }[f] ?? FL[e][f]) : FL[e][f]) || 0, 0);
    const jn = (f) => js.filter((e) => FL[e][f]).length;
    const box = (f, label, big, sub, bad, tip) => `<button class="hub-t${bad ? " bad" : ""}" type="button" data-flag="${f}" aria-pressed="${st.flag === f}" style="flex:1 1 112px;min-width:112px" title="${esc(tip)}"><span class="l">${label}</span><b>${big}</b><span class="c">${sub}</span></button>`;
    const nS = sumF("sched"), nP = sumF("pastdue"), overE = js.filter((e) => FL[e].overEst).length, overS = js.filter((e) => FL[e].overSched).length;
    const unB = sumF("unB"), unBAmt = sumF("unBAmt"), mk = sumF("marked");
    $("#cpMoney").innerHTML = `
      <div class="hub-t static" style="flex:1.5 1 250px"><span class="l">Next 4 pay Fridays</span><b>${money(four)}</b>
        <div class="hub-nf" id="cpNext">${ks.map((k) => `<button class="nf" type="button" data-k="${k}" title="Still to pay that Friday: open it on Pay Fridays"><span>${d8(friOf(k))}</span><b>${k$(due(k))}</b></button>`).join("")}</div></div>
      ${box("sched", "Scheduled", `${nS}<small>${k$(sumF("schedAmt"))}</small>`, `payments still to pay, ${jn("sched")} job${jn("sched") === 1 ? "" : "s"}`, false, "Crew payments from this pay Friday on, not paid yet: show only these jobs")}
      ${box("pastdue", "Past due", `${nP}<small>${k$(sumF("pastAmt"))}</small>`, nP ? `<em>not paid after their pay Friday</em>` : "none", nP > 0, "Crew payments whose pay Friday has passed with no QuickBooks bill to match: show only these jobs")}
      ${box("overpaid", "Overpaid", `${jn("overpaid")}<small>jobs</small>`, `${overE} over the estimate · ${overS} over the schedule`, jn("overpaid") > 0, "Labor paid above the accepted estimates, or a crew paid more than its whole pay schedule: show only these jobs")}
      ${box("ahead", "Paid ahead", `${jn("ahead")}<small>jobs</small>`, "more than scheduled so far", false, "A crew paid more than its schedule through the next pay Friday, still within the estimate: show only these jobs")}
      ${box("unrec", "Not reconciled", `${unB + mk}<small>${unB ? k$(unBAmt) : ""}</small>`, `${unB} bill${unB === 1 ? "" : "s"} with no scheduled payment · ${mk} marked paid, no bill`, false, "QuickBooks crew bills that match no scheduled payment, and payments marked paid in the app with no QuickBooks bill: show only these jobs")}
      ${box("nosched", "No schedule", `${jn("nosched")}<small>jobs</small>`, "a crew paid or assigned, no pay lines", jn("nosched") > 0, "A crew paid on the job, or assigned to a running job, with no crew pay schedule: show only these jobs")}`;
  }
  function chips() {
    tiles();
    const es = plist().filter(pBase).map((p) => p.id).filter((e) => J[e]);
    const n = (s) => es.filter((e) => J[e].status === s).length;
    $("#cpChips").innerHTML = ["look", "good"].map((s) => `<button class="sc" type="button" data-f="${s}" aria-pressed="${st.focus === s}" title="Show only these jobs"><i class="dot-${s}"></i><b>${n(s)}</b>${SL[s].toLowerCase()}</button>`).join("");
    const sg = STAGES.find((x) => x.k === st.stage);
    const fl = [st.stage === "needs" ? "Projects that need a crew" : st.stage === "waiting" ? "Projects with an offer waiting" : st.stage === "paidfull" ? "Paid in full, schedule not reviewed" : sg ? `Projects ${sg.without}${sg.chase ? " (not paid in full)" : ""}` : "", st.focus ? SL[st.focus] : "", st.flag ? FLAGS[st.flag] : ""].filter(Boolean);
    $("#cpFilt").innerHTML = fl.length ? `<button class="hub-filt" type="button" id="cpClear" title="Show every project again">${esc(fl.join(" · "))} ✕</button>` : "";
    $("#cpAsof").textContent = `As of ${mdy(TODAY)} · QuickBooks and Drive refresh nightly; your edits show at once${D.snapshot?.refreshing ? " · updating…" : ""}`;
    counts();
  }
  // 12/15 (owner: "the counts sometimes disappear"): every tab's count, from the
  // same data and filters, set on every render and tab change (0 shows as 0)
  const runRows = () => D.runs.filter((r) => (!st.crew || r.crew === st.crew) && pmOk(String(r.entity_id)) && flagOk(String(r.entity_id))
    && (!st.q || `${r.job} ${r.crew} ${r.pm || ""}`.toLowerCase().includes(st.q)));
  const friCrews = () => { const es = new Set(Object.keys(J).filter(matches)); return new Set(D.pairs.filter((p) => es.has(p.e) && (!st.crew || p.crew === st.crew)).map((p) => p.crew)).size; };
  function counts() {
    const set = (id, n) => { const el = $(id); if (el) el.textContent = ` ${n}`; };
    set("#cpProjN", plist().filter(pMatch).length);
    set("#cpCrewsN", crewRows().length);
    set("#cpFriN", friCrews());
    set("#cpRunsN", runRows().length);
    set("#cpOffN", H.offers.filter((o) => ["sent", "crew_accepted"].includes(o.status) && pmOk(o.e) && (!st.crew || o.crew === st.crew)).length);
    set("#cpPaperN", D.issues.filter((i) => PAPER.has(i.type) && inScope(i.entity_id)).length);
  }
  $("#cpKey").innerHTML = `
    <div class="k"><span class="sw o-acc" style="background:#ecfdf5;color:#047857">MTY</span><span>Crew chip: the crew's offer. Green accepted, blue sent (waiting), red said yes in the crew portal and needs the office's OK, amber withdrawn / declined, grey no offer in the app. "Outside the app" means the offer was recorded in Setup as sent outside the app (email, text, phone).</span></div>
    <div class="k"><span class="sw" style="background:#fff;border:1px solid rgba(0,0,0,.12)">$4.9K</span><span>Coming up: still to pay that Friday.</span></div>
    <div class="k"><span class="sw" style="background:#ecfdf5;color:#047857">$4.9K</span><span>Past Friday, paid in QuickBooks about as scheduled (small figure = what was scheduled).</span></div>
    <div class="k"><span class="sw" style="background:#fffbeb;color:#b45309">$0</span><span>Past Friday, paid less than scheduled (or not yet).</span></div>
    <div class="k"><span class="sw" style="background:#eff6ff;color:#1d4ed8">$2.1K</span><span>Paid with nothing scheduled that Friday.</span></div>
    <div class="k"><span class="sw" style="background:#fff;border:1px solid rgba(0,0,0,.12);position:relative">$1K<i style="position:absolute;top:0;right:0;border-style:solid;border-width:0 9px 9px 0;border-color:transparent #f59e0b transparent transparent"></i></span><span>A payment dated off a pay Friday; it's shown on the nearest pay Friday.</span></div>
    <div class="k" style="color:rgba(0,0,0,.56)">Pay Fridays: every other Friday from ${mdy(ANCHOR)}, worked out from the schedules (${D.on_cycle[0]} of ${D.on_cycle[1]} Friday payments fall on them). Paid means QuickBooks Contract Labor bills plus the crew's own Lodging bills, matched to the payment due that Friday, counted once QuickBooks has paid them: a bill entered but not paid yet shows as "Bill entered, not paid" and stays on Pay runs. Left to pay = what the payments still need; a payment counts as left while nothing is paid on it, or it's short by more than ${money(D.rules.tol_abs || 250)} or ${Math.round((D.rules.tol_pct || 0.05) * 100)}%. Money paid on a job beyond what matched a pay Friday (early, in a lump, or more than a payment) covers the payments still short, oldest first ("Covered by other payments"). Older schedules not tied to a current estimate are shown for reference only and never counted.</div>`;

  // ---------- Pay Fridays ----------
  function cellsFor(lines, bills, k0, k1) {
    const by = {};
    lines.forEach((l) => { if (l.k == null || l.k < k0 || l.k > k1) return; const c = (by[l.k] ||= { plan: 0, due: 0, paid: 0, early: 0, off: [] }); c.plan += l.amount; if (l.state !== "marked" && !shutJ(l.e) && owes(l)) c.due += Math.max(0, l.amount - l.got); if (l.k > curK) c.early += Math.min(l.got, l.amount); if (l.dd && isOff(l.dd)) c.off.push(l); });
    bills.forEach((b) => { if (b.k < k0 || b.k > k1) return; (by[b.k] ||= { plan: 0, due: 0, paid: 0, early: 0, off: [] }).paid += b.amount - (b.open || 0); });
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
  const leftOf = (lines) => lines.filter((l) => l.state !== "marked" && !shutJ(l.e) && owes(l)).reduce((t, l) => t + Math.max(0, l.amount - l.got), 0);
  function renderFri() {
    const es = new Set(Object.keys(J).filter(matches));
    const I = D.lines.filter((l) => es.has(l.e) && (!st.crew || l.crew === st.crew));
    const B = D.bills.filter((b) => es.has(b.e) && (!st.crew || b.crew === st.crew));
    const ks = I.filter((l) => l.k != null).map((l) => l.k);
    // 12/15: back far enough to show every payment still owed (as on Pay runs)
    const owedKs = I.filter((l) => l.k != null && l.k < curK && l.state !== "marked" && !shutJ(l.e) && owes(l)).map((l) => l.k);
    const k0 = Math.min(curK - 6, ...owedKs), k1 = Math.min(curK + 30, Math.max(curK + 8, ...ks));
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
        h += `<tr class="proj${st.job === e && st.jobCrew === x.c ? " hl" : ""}"><td class="c1"><button type="button" class="rowlab" data-job="${esc(e)}" data-jc="${esc(x.c)}"><span class="nm">${esc(short(e))}<small>${esc(J[e].pm || "")}${shutJ(e) ? ` · ${shutWord(e)}` : J[e].state === "finished" ? " · finished" : J[e].state === "upcoming" ? " · not started" : ""}</small></span>${pill(e)}</button></td><td class="c2">${ji.length ? k$(leftOf(ji)) : '<span class="faint">no schedule</span>'}</td>`;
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

  // ---------- Projects ----------
  // One row per project: its crews (each with its offer), the schedule-reviewed
  // step, the money, the next payment. A row opens to its crew pay lines.
  const editBtn = (e, label = "Edit crews") => `<button class="pd-btn" type="button" data-edit="${esc(e)}" title="Open this job's crew step in Project Setup: assign a crew, send or record an offer, change pay lines, mark the schedule reviewed">${label}</button>`;
  function crewChip(c, p, compact = false) {
    if (c.offer == null) return `<span class="hc o-none">${esc(c.name)}</span>`;
    const [cls, word] = OFFER[c.offer] || OFFER.none;
    let sub = word;
    if (c.offer === "accepted") sub = `accepted ${d8s(c.answered_at)}`;
    else if (c.offer === "sent") sub = `sent ${d8s(c.sent_at)} · ${c.waiting_days} day${c.waiting_days === 1 ? "" : "s"}`;
    else if (c.offer === "crew_accepted") sub = `said yes ${d8s(c.answered_at)}: approve it`;
    else if (c.offer === "none" && !c.needs_offer) sub = "on the dates only";
    else if (c.offer === "none" && c.on_pay && !(c.not_offered || []).length) sub = "all paid, no offer needed";
    // 12/14: offers are per estimate: "2 of 3 estimates accepted"
    const owed = (c.owed || []).length, acc = owed - (c.not_accepted || []).length;
    if (owed && (owed > 1 || acc < owed) && c.offer !== "none") sub += ` · ${acc} of ${owed} estimate${owed === 1 ? "" : "s"} accepted`;
    else if (owed && c.offer === "none" && owed > 1) sub += ` · ${owed} estimates to offer`;
    if (c.paid_full) sub += " · paid in full";
    const outside = !!c.outside || (c.via_outside || []).length > 0;
    const where = [c.on_estimate && "on an estimate", c.on_dates && "on the dates", c.on_pay && "on crew pay lines"].filter(Boolean).join(", ")
      + ((c.not_offered || []).length ? `; no offer yet for estimate ${c.not_offered.map((x) => "#" + x).join(", ")}` : "")
      + ((c.via_outside || []).length ? `; offer recorded as sent outside the app for estimate ${c.via_outside.map((x) => "#" + x).join(", ")}` : "")
      + (c.paid_full ? `; QuickBooks paid ${money(c.paid)} of ${money(c.sched)} scheduled` : "");
    const tag = outside ? `<span class="hc-tag">Outside the app</span>` : "";
    return `<span class="hc ${cls}" title="${esc(c.name)}${where ? `: ${esc(where)}` : ""}${c.offers > 1 ? ` · ${c.offers} offers in all` : ""}">${compact ? `<span>${esc(sub)}${tag}</span>` : `<span style="font-size:12px;font-weight:700">${esc(c.name)}${tag}</span><span>${esc(sub)}</span>`}</span>`;
  }
  // 12/14: the offer step per estimate (read-only; offers are sent or recorded in Setup)
  function offersPerEstimate(p) {
    let h = "";
    const rows = p.crews.flatMap((c) => (c.owed || []).map((est) => ({ c, est })));
    if (rows.length) {
      h += `<div class="xh">Offers per estimate <span class="faint" style="font-weight:600">(each estimate the crew is still to be paid on needs one)</span></div><div class="ox"><table class="xt"><thead><tr><th>Crew company</th><th>Estimate</th><th>Offer</th></tr></thead><tbody>${rows.map(({ c, est }) => {
        const no = (c.not_offered || []).includes(est), na = (c.not_accepted || []).includes(est), out = (c.via_outside || []).includes(est);
        return `<tr><td>${esc(c.name)}</td><td>${est ? `#${esc(est)}` : '<span class="faint">no estimate</span>'}</td><td>${no ? '<span class="hc o-miss">No offer yet</span>' : na ? '<span class="hc o-sent">Sent, not accepted</span>' : '<span class="hc o-acc">Accepted</span>'}${out ? '<span class="hc-tag" style="color:#475569">Outside the app</span>' : ""}</td></tr>`;
      }).join("")}</tbody></table></div>`;
    } else if (p.assigned && !p.has_lines) {
      h += `<div class="faint" style="font-size:12.5px;margin:6px 0">No crew pay lines yet, so no offer is counted. Offers are counted per estimate once the crew pay lines are built in Setup.</div>`;
    }
    return h;
  }
  function crewsCell(p) {
    if (p.finished) return (p.crews.map((c) => crewChip(c, p)).join("") || '<span class="faint">—</span>');
    if (!p.needs_crew) return `<span class="faint" title="${esc(p.assign_detail)}">No crew needed</span>`;
    let h = p.crews.map((c) => crewChip(c, p)).join("");
    if (!p.assigned) h += `<span class="hc o-miss" title="${esc(p.assign_detail || "No crew company assigned yet")}">No crew yet<span>${esc((p.assign_detail.match(/no crew yet: ([^·]+)/) || [])[1] || "assign in Setup")}</span></span>`;
    if (p.crew_reopened) h += `<span class="hc o-end" title="${esc(p.crew_reopened)}">Crew changed<span>re-check in Setup</span></span>`;
    if (p.offer_n) h += `<div class="ocov" title="Each estimate a crew is still to be paid on needs its own offer">Offers: <b>${p.offer_acc_n} of ${p.offer_n}</b> estimate${p.offer_n === 1 ? "" : "s"} accepted${p.offer_sent_n > p.offer_acc_n ? `, ${p.offer_sent_n - p.offer_acc_n} sent` : ""}</div>`;
    return h;
  }
  function reviewedCell(p) {
    if (p.finished) return '<span class="rv no">—</span>';
    if (!p.needs_crew) return '<span class="rv no">not needed</span>';
    if (p.reviewed) return `<span class="rv ok" title="Marked reviewed in Project Setup">✓ Reviewed</span><small>${esc(p.reviewed_by || "")} ${d8s(p.reviewed_at)}</small>`;
    if (p.sched_reopened) return `<span class="rv re" title="${esc(p.sched_reopened)}">Reopened</span><small>a change: re-check it</small>`;
    if (p.paid_full) return `<span class="rv pf" title="${esc(p.paid_why || "")}. Not marked reviewed: confirm the schedule in Setup.">Paid in full</span><small>not reviewed: confirm in Setup</small>`;
    if (p.sched_state === "locked") return `<span class="rv no">Not yet</span><small>needs dates first</small>`;
    return `<span class="rv no">Not yet</span>`;
  }
  const nextCell = (m) => m.nextK != null ? `${d8(friOf(m.nextK))}<small>${money(m.nextAmt)}</small>` : '<span class="faint">—</span>';
  function linesTable(lines, opts = {}) {
    if (!lines.length) return `<div class="note">${opts.empty || "No crew pay lines in the app yet."}</div>`;
    const schedOf = Object.fromEntries(D.scheds.map((x) => [x.id, x]));
    return `<div class="ox"><table class="xt"><thead><tr><th>Pay date</th>${opts.job ? "<th>Job</th>" : ""}${opts.crew ? "<th>Crew company</th>" : ""}<th class="n">Amount</th><th class="n">Housing</th><th class="n">Paid</th><th>Status</th><th>Estimate</th></tr></thead><tbody>${lines.map((l) => {
      const [lab, cls] = LINE[l.state] || [l.state, "st-pending"];
      const sc = schedOf[l.sid] || {};
      return `<tr class="${DONE.includes(l.state) ? "done" : ""}"${l.cover ? ` title="${esc(`${money(l.cover)} of it from money paid on other dates`)}"` : ""}><td>${l.dd ? d8(l.dd) : '<span class="faint">no date</span>'}${l.dd && isOff(l.dd) ? `<span class="offt">${wd(l.dd)}, not a pay Friday</span>` : ""}</td>${opts.job ? `<td><button type="button" class="lnk" data-job="${esc(l.e)}" data-jc="${esc(l.crew)}" data-k="${l.k ?? ""}">${esc(short(l.e))}</button></td>` : ""}${opts.crew ? `<td>${esc(l.crew)}</td>` : ""}<td class="n">${money(l.amount)}${dailySub(l)}</td><td class="n">${l.housing ? money(l.housing) : '<span class="faint">—</span>'}</td><td class="n">${l.got ? money(l.got) : '<span class="faint">—</span>'}</td><td><span class="st ${cls}">${lab}</span></td><td class="faint">${sc.est ? `#${esc(sc.est)}` : "—"}${sc.counted === false ? " (not counted)" : ""}</td></tr>`;
    }).join("")}</tbody></table></div>`;
  }
  function projDetail(p) {
    const e = p.id, X = E(e);
    const ls = X.lines.slice().sort((a, c) => (a.date || "9999").localeCompare(c.date || "9999") || a.crew.localeCompare(c.crew) || a.seq - c.seq);
    const offs = H.offers.filter((o) => o.e === e);
    let h = `<div class="xin"><b>${esc(nameOf(e))}</b><span class="faint">${esc(p.pm || "no PM")} · ${p.start ? d8(pd(p.start)) : "no dates"}${p.end ? ` – ${d8(pd(p.end))}` : ""} · ${stateWord(p)}</span>
      <span class="r">${J[e] ? `<button class="pd-btn" type="button" data-job="${esc(e)}" title="Schedule vs QuickBooks, the Drive sheet and the change log (read-only)">Crew pay details</button>` : ""}${editBtn(e, "Edit in Project Setup")}</span></div>`;
    if (!p.finished && p.needs_crew) {
      h += `<div class="faint" style="font-size:12.5px;margin-bottom:6px">Crew step in Setup: ${esc(p.assign_detail || "—")}${p.crew_reopened ? ` · <b style="color:var(--look)">reopened:</b> ${esc(p.crew_reopened)}` : ""}. Crew pay schedule: ${p.reviewed ? `reviewed by ${esc(p.reviewed_by || "someone")} ${d8s(p.reviewed_at)}` : esc(p.sched_reopened ? `reopened: ${p.sched_reopened}` : p.sched_detail || "not reviewed")}.</div>`;
      if (p.paid_full && !p.reviewed) h += `<div class="note" style="margin-bottom:6px"><b>Paid in full.</b> ${esc(p.paid_why || "")}. The schedule isn't marked reviewed: confirm it in Setup (${editBtn(e, "Open in Setup")}) rather than chasing the offer.</div>`;
      h += offersPerEstimate(p);
    }
    const crews = [...new Set(ls.map((l) => l.crew))];
    h += `<div class="xh">Crew pay schedule${crews.length > 1 ? " (every crew company)" : ""}</div>` + linesTable(ls, { crew: crews.length > 1, empty: J[e] ? "No crew pay lines in the app yet: build them in Project Setup's crew pay step." : "No crew pay lines yet. They're built in Project Setup once the dates and crew are set." });
    if (offs.length) {
      h += `<div class="xh">Crew offers</div><div class="ox"><table class="xt"><thead><tr><th>Sent</th><th>Crew</th><th>Estimate</th><th class="n">Offer</th><th>Status</th><th>Answer</th></tr></thead><tbody>${offs.slice().reverse().map((o) => `<tr><td>${d8s(o.sent_at)}<small class="faint" style="display:block">${esc(o.sent_by || "")}</small></td><td>${esc(o.crew || "")}</td><td>${o.est ? `#${esc(o.est)}` : "whole job"}</td><td class="n">${offerAmt(o)}</td><td>${offerChip(o)}</td><td>${offerAnswer(o)}</td></tr>`).join("")}</tbody></table></div>`;
    }
    return h;
  }
  function renderProjects() {
    const ps = plist().filter(pMatch).map((p) => ({ p, m: moneyOf(p.id, st.crew || null) }));
    const stg = (p) => p.finished ? 9 : !p.needs_crew ? 8 : p.offers_to_approve ? 0 : !p.assigned ? 1 : p.paid_full && !p.reviewed ? 4.5 : !p.offer_sent ? 2 : !p.offer_accepted ? 3 : !p.reviewed ? 4 : 5;
    ps.sort((a, b) => stg(a.p) - stg(b.p) || (a.p.start || "9999").localeCompare(b.p.start || "9999") || a.p.name.localeCompare(b.p.name));
    let h = `<table class="ht"><thead><tr><th class="l">Project</th><th class="l">Crews and their offers</th><th class="l">Crew pay schedule</th><th>Scheduled</th><th>Paid</th><th>Left to pay</th><th>Next payment</th><th class="l">Health</th><th></th></tr></thead><tbody>`;
    if (!ps.length) h += `<tr><td colspan="9"><div class="empty-note">No projects match. Clear the search or the filter.</div></td></tr>`;
    ps.forEach(({ p, m }) => {
      const e = p.id, op = st.open.has("p:" + e);
      h += `<tr class="r"><td class="l"><button class="tw2" type="button" data-xpand="${esc(e)}" aria-label="Show the pay schedule" aria-expanded="${op}">${op ? "▾" : "▸"}</button><button type="button" class="lnk nm" style="font-size:13.5px;color:var(--ink)" data-xpand="${esc(e)}">${esc(short(e))}</button>
          <small>${esc(place(e))} · ${esc(p.pm || "no PM")} · ${p.start ? d8(pd(p.start)) : "no dates"}${p.end ? `–${d8(pd(p.end))}` : ""} · ${stateWord(p)}</small></td>
        <td class="l" style="max-width:340px">${crewsCell(p)}</td><td class="l">${reviewedCell(p)}</td>
        <td>${m.sched ? money(m.sched) : '<span class="faint">—</span>'}</td><td>${m.paid ? money(m.paid) : '<span class="faint">—</span>'}</td>
        <td>${shutJ(e) ? `<span class="faint">${shutWord(e)}</span>` : m.sched ? `${money(m.left)}<small>${m.n} payment${m.n === 1 ? "" : "s"}${m.past ? `, <span class="neg">${m.past} past due</span>` : ""}</small>` : '<span class="faint">—</span>'}</td>
        <td>${nextCell(m)}</td><td class="l">${J[e] ? pill(e) : '<span class="faint">—</span>'}</td><td class="acts">${editBtn(e)}${!p.finished && p.needs_crew ? ` <button class="pd-btn" type="button" data-edit="${esc(e)}" title="Open this job's crew step in Project Setup: on the estimate's crew, open the offer and pick &quot;Sent outside the app&quot; to record when it went out (and if it was accepted)">Offer sent outside the app</button>` : ""}</td></tr>`;
      if (op) h += `<tr class="x"><td colspan="9">${projDetail(p)}</td></tr>`;
    });
    $("#vProj").innerHTML = h + `</tbody></table>`;
  }

  // ---------- Crews ----------
  // One row per crew company across the listed projects: its jobs, offers and
  // money; it opens to each job and every pay line by date (the pay schedule per crew).
  function crewRows() {
    const ps = plist().filter((p) => pmOk(p.id) && (!st.focus || p.health === st.focus) && flagOk(p.id));
    const by = {};
    ps.forEach((p) => crewNames(p).forEach((c) => { (by[c] ||= { name: c, jobs: new Set() }).jobs.add(p.id); }));
    return Object.values(by).filter((r) => (!st.crew || r.name === st.crew) && (!st.q || r.name.toLowerCase().includes(st.q) || [...r.jobs].some((e) => nameOf(e).toLowerCase().includes(st.q)))).map((r) => {
      const jobs = [...r.jobs];
      const ms = jobs.map((e) => moneyOf(e, r.name));
      const offs = H.offers.filter((o) => o.crew === r.name && r.jobs.has(o.e));
      const nk = Math.min(...ms.filter((m) => m.nextK != null).map((m) => m.nextK));
      return {
        ...r, jobs, offs, sched: ms.reduce((t, m) => t + m.sched, 0), paid: ms.reduce((t, m) => t + m.paid, 0), left: ms.reduce((t, m) => t + m.left, 0),
        n: ms.reduce((t, m) => t + m.n, 0), past: ms.reduce((t, m) => t + m.past, 0), nextK: Number.isFinite(nk) ? nk : null,
        nextAmt: Number.isFinite(nk) ? ms.filter((m) => m.nextK === nk).reduce((t, m) => t + m.nextAmt, 0) : 0,
        running: jobs.filter((e) => (P[e]?.state || J[e]?.state) === "active").length,
      };
    }).sort((a, b) => b.left - a.left || a.name.localeCompare(b.name));
  }
  // 12/14 (owner): "start entering emails next to each crew boss and next to each
  // crew lead". work_crews: a company row is the boss, a child row is a lead.
  async function loadContacts() {
    // 12/16: the crew portal switch comes with the contacts (a failure just hides it)
    const sw = api("/crew-portal/staff/settings").then((x) => { CB = x; }).catch(() => { CB = { error: true }; });
    try { C = await api("/crew-payments/contacts"); } catch (err) { C = { error: err?.message || String(err), companies: [] }; }
    await sw;
    if (st.v === "crews" && !root.querySelector("[data-dirty]")) renderCrews();
  }
  const coByName = (n) => (C?.companies || []).find((c) => c.name === n);
  function ctCounts() {
    const cos = (C?.companies || []).filter((c) => c.active);
    const leads = cos.flatMap((c) => c.leads.filter((l) => l.active));
    return { cos: cos.length, coE: cos.filter((c) => c.email).length, leads: leads.length, leadE: leads.filter((l) => l.email).length };
  }
  function ctTable(cos) {
    const row = (co, x, boss) => `<tr class="${boss ? "boss" : ""}" data-ct="${x.id}"><td class="role">${boss ? `${esc(co.name)}<span class="ctsm">crew boss</span>` : `<span class="ctsm" style="padding-left:14px">crew lead</span>`}</td>
      <td><input class="input" name="${boss ? "boss_name" : "name"}" value="${esc((boss ? x.boss_name : x.name) || "")}" data-orig="${esc((boss ? x.boss_name : x.name) || "")}" placeholder="${boss ? "Boss's name" : "Lead's name"}" maxlength="120" aria-label="${boss ? `${esc(co.name)} boss name` : "Crew lead name"}"></td>
      <td><input class="input" name="phone" type="tel" value="${esc(x.phone || "")}" data-orig="${esc(x.phone || "")}" placeholder="Phone" maxlength="64" aria-label="Phone"></td>
      <td><input class="input" name="email" type="email" value="${esc(x.email || "")}" data-orig="${esc(x.email || "")}" placeholder="Email" maxlength="255" aria-label="Email"></td>
      <td class="sv"><button class="pd-btn" type="button" data-ct-save="${x.id}" disabled>Save</button></td>
      <td class="sv"><span class="cb-va"><button class="pd-btn" type="button" data-viewas="${x.id}" title="Open the crew portal as ${boss ? `${esc(co.name)}'s boss` : `crew lead ${esc(x.name || "")}`} sees it (read-only, new tab)">${boss ? "View as crew boss" : "View as crew lead"}</button></span></td></tr>`;
    return `<div class="ox"><table class="ctt"><thead><tr><th>Who</th><th>Name</th><th>Phone</th><th>Email</th><th></th><th>Crew portal</th></tr></thead><tbody>${cos.map((co) => row(co, co, true) + co.leads.filter((l) => l.active).map((l) => row(co, l, false)).join("")).join("")}</tbody></table></div>`;
  }
  function ctBar() {
    if (!C) return `<div class="ctbar">Loading crew contacts…</div>`;
    if (C.error) return `<div class="ctbar"><span class="neg">Couldn't load crew contacts: ${esc(C.error)}</span></div>`;
    const k = ctCounts();
    return `<div class="ctbar" id="ctBar"><b class="big">Crew contacts</b><span>Crew bosses with an email: <b>${k.coE} of ${k.cos}</b></span><span>Crew leads with an email: <b>${k.leadE} of ${k.leads}</b></span><span class="faint">A boss or lead signs in on the login page with this email (we send them a sign-in link).</span>
      <span class="r"><button class="pd-btn" type="button" data-ct-all aria-expanded="${st.ctAll}">${st.ctAll ? "Hide the contact list" : "Edit every crew's contacts"}</button></span></div>${cbBar()}${st.ctAll ? `<div style="padding:8px 14px 12px">${ctTable(C.companies.filter((c) => c.active))}</div>` : ""}`;
  }
  // 12/16 (owner): crew bosses can see their pay and their crew leads' checklists in
  // the crew portal once this is on (off by default). View as crew boss / crew lead
  // opens the crew portal read-only in a new tab, on or off.
  function cbBar() {
    if (!CB || CB.error) return "";
    const on = !!CB.crews_see_pay_and_leads;
    const by = CB.updated_by && !String(CB.updated_by).startsWith("migration") ? ` · last changed by ${esc(String(CB.updated_by).split("@")[0])}${CB.updated_at ? ` on ${esc(String(CB.updated_at).slice(0, 10))}` : ""}` : "";
    return `<div class="ctbar" id="cbBar"><label class="cb-sw"><input type="checkbox" data-cb-switch ${on ? "checked" : ""}> Crews can see pay &amp; lead checklists</label>
      <span class="faint">${on ? "On: each crew boss sees their company's pay and their crew leads' daily forms in the crew portal. Leads never see pay." : "Off: crews see the crew portal as before. Use View as crew boss / crew lead (open a crew below, or the contact list) to check it first."}${by}</span></div>`;
  }
  async function setCbSwitch(input) {
    const on = input.checked;
    input.disabled = true;
    try {
      CB = await api("/crew-portal/staff/settings", { method: "PUT", body: JSON.stringify({ crews_see_pay_and_leads: on }) });
      toast(on ? "On: crew bosses can see pay & lead checklists" : "Off: crews can't see pay & lead checklists");
      const bar = $("#cbBar"); if (bar) bar.outerHTML = cbBar();
    } catch (err) { input.checked = !on; input.disabled = false; toast(`Couldn't change it: ${err?.message || err}`); }
  }
  // Open the tab first (in the click) so the browser doesn't block it, then point it at
  // the crew portal with the preview session (kept in that tab only).
  async function viewAsCrew(id) {
    const w = window.open("", "_blank");
    try {
      const r = await api("/crew-portal/staff/preview", { method: "POST", body: JSON.stringify({ crew_id: id }) });
      const url = `${location.origin}${location.pathname}#/field?preview=${encodeURIComponent(r.session)}`;
      if (w) w.location.href = url; else location.href = url;
    } catch (err) {
      if (w) w.close();
      toast(`Couldn't open the preview: ${err?.message || err}`);
    }
  }
  function ctLine(name) {
    const co = coByName(name);
    if (!C || !co) return "";
    const bits = [co.boss_name ? esc(co.boss_name) : "boss name not set", co.email ? esc(co.email) : '<span style="color:var(--look)">no email</span>', co.phone ? esc(co.phone) : "no phone"];
    const le = co.leads.filter((l) => l.active), lw = le.filter((l) => l.email).length;
    return `<small>Boss: ${bits.join(" · ")}${le.length ? ` · leads with an email ${lw} of ${le.length}` : ""}</small>`;
  }
  async function saveContact(tr) {
    const id = Number(tr.dataset.ct), body = {};
    let bad = null;
    tr.querySelectorAll("input[name]").forEach((i) => {
      const v = i.value.trim();
      if (v !== (i.dataset.orig || "")) body[i.name] = v || null;
      if (i.name === "email" && v && !EMAIL_RE.test(v)) bad = v;
    });
    if (bad) { toast(`"${bad}" isn't an email address`); return; }
    if (!Object.keys(body).length) return;
    const btn = tr.querySelector("[data-ct-save]"); btn.disabled = true; btn.textContent = "Saving…";
    try {
      await api(`/crew-payments/contacts/${id}`, { method: "PATCH", body: JSON.stringify(body) });
      // keep the loaded list current (every copy of this row: the full list and the crew's own)
      (C.companies || []).forEach((co) => { [co, ...co.leads].forEach((x) => { if (x.id === id) Object.entries(body).forEach(([k, v]) => { x[k] = v; }); }); });
      root.querySelectorAll(`tr[data-ct="${id}"]`).forEach((r) => {
        r.querySelectorAll("input[name]").forEach((i) => { if (i.name in body) { i.value = body[i.name] || ""; i.dataset.orig = i.value; } i.classList.remove("bad"); });
        delete r.dataset.dirty; const b = r.querySelector("[data-ct-save]"); b.disabled = true; b.textContent = "Saved";
      });
      const bar = $("#ctBar"); if (bar) { const k = ctCounts(); bar.querySelectorAll("span b")[0].textContent = `${k.coE} of ${k.cos}`; bar.querySelectorAll("span b")[1].textContent = `${k.leadE} of ${k.leads}`; }
      toast("Contact saved");
    } catch (err) { btn.disabled = false; btn.textContent = "Save"; toast(`Couldn't save: ${err?.message || err}`); }
  }
  function renderCrews() {
    const rows = crewRows();
    $("#cpCrewsN").textContent = ` ${rows.length}`;
    if (!C) loadContacts();
    let h = ctBar() + `<table class="ht"><thead><tr><th class="l">Crew company</th><th>Jobs</th><th class="l">Offers</th><th>Scheduled</th><th>Paid</th><th>Left to pay</th><th>Payments left</th><th>Next payment</th></tr></thead><tbody>`;
    if (!rows.length) h += `<tr><td colspan="8"><div class="empty-note">No crews match.</div></td></tr>`;
    rows.forEach((r) => {
      const op = st.open.has("c:" + r.name);
      const n = (s) => r.offs.filter((o) => o.status === s).length;
      const oc = [n("crew_accepted") && `<span class="hc o-appr">${n("crew_accepted")} need approval</span>`, n("sent") && `<span class="hc o-sent">${n("sent")} waiting</span>`, n("accepted") && `<span class="hc o-acc">${n("accepted")} accepted</span>`].filter(Boolean).join("") || '<span class="faint">none on these jobs</span>';
      h += `<tr class="r"><td class="l"><button class="tw2" type="button" data-xcrew="${esc(r.name)}" aria-expanded="${op}" aria-label="Show this crew's jobs and pay schedule">${op ? "▾" : "▸"}</button><button type="button" class="lnk nm" style="font-size:13.5px;color:var(--ink)" data-xcrew="${esc(r.name)}">${esc(r.name)}</button>${r.name === "No crew set" ? '<small>pay lines with no crew company: set it in Setup</small>' : ctLine(r.name)}</td>
        <td>${r.jobs.length}<small>${r.running} running</small></td><td class="l">${oc}</td><td>${money(r.sched)}</td><td>${money(r.paid)}</td><td>${money(r.left)}</td>
        <td>${r.n}${r.past ? `<small class="neg">${r.past} past due</small>` : ""}</td><td>${r.nextK != null ? `${d8(friOf(r.nextK))}<small>${money(r.nextAmt)}</small>` : '<span class="faint">—</span>'}</td></tr>`;
      if (!op) return;
      const co = coByName(r.name);
      let x = co ? `<div class="xh" style="margin-top:0">Contacts</div>${ctTable([co])}` : "";
      x += `<div class="xh"${co ? "" : ' style="margin-top:0"'}>Jobs</div><div class="ox"><table class="xt"><thead><tr><th>Job</th><th>Offer</th><th class="n">Scheduled</th><th class="n">Paid</th><th class="n">Left to pay</th><th class="n">Payments left</th><th>Next payment</th><th></th></tr></thead><tbody>`;
      r.jobs.map((e) => ({ e, m: moneyOf(e, r.name), c: (P[e]?.crews || []).find((c) => c.name === r.name) })).sort((a, b) => b.m.left - a.m.left).forEach(({ e, m, c }) => {
        x += `<tr><td><button type="button" class="lnk" data-job="${esc(e)}" data-jc="${esc(r.name)}"${J[e] ? "" : " disabled"}>${esc(short(e))}</button><small class="faint" style="display:block">${esc(pmOf(e) || "no PM")} · ${stateWord(P[e] || { finished: true })}</small></td>
          <td>${c ? crewChip(c, P[e], true) : '<span class="faint">—</span>'}</td><td class="n">${money(m.sched)}</td><td class="n">${money(m.paid)}</td><td class="n">${shutJ(e) ? shutWord(e) : money(m.left)}</td><td class="n">${m.n}${m.past ? ` <span class="neg">(${m.past} past due)</span>` : ""}</td><td>${m.nextK != null ? `${d8(friOf(m.nextK))} · ${money(m.nextAmt)}` : "—"}</td><td class="acts" style="text-align:right">${editBtn(e)}</td></tr>`;
      });
      x += `</tbody></table></div>`;
      const ls = r.jobs.flatMap((e) => E(e).lines.filter((l) => l.crew === r.name)).sort((a, c) => (a.date || "9999").localeCompare(c.date || "9999") || a.e.localeCompare(c.e));
      const toPay = ls.filter((l) => !shutJ(l.e) && l.state !== "marked" && owes(l)), done = ls.filter((l) => !toPay.includes(l));
      x += `<div class="xh">Pay schedule: ${toPay.length} payment${toPay.length === 1 ? "" : "s"} left</div>` + linesTable(toPay, { job: true, empty: "Nothing left to pay this crew on these jobs." });
      if (done.length) x += `<details class="cpo-lod"><summary>${done.length} paid or closed payment${done.length === 1 ? "" : "s"}</summary>${linesTable(done, { job: true })}</details>`;
      h += `<tr class="x"><td colspan="8">${x}</td></tr>`;
    });
    $("#vCrews").innerHTML = h + `</tbody></table>`;
  }

  // ---------- Offers ----------
  const offerAmt = (o) => `${money(o.labor)}${o.housing ? `<small class="faint" style="display:block">+ ${money(o.housing)} housing</small>` : ""}${o.basis === "daily" && o.day_rate ? `<small class="faint" style="display:block">${money(o.day_rate)}/day × ${o.days || "?"}</small>` : ""}`;
  const offerChip = (o) => `<span class="hc ${(OFFER[o.status] || OFFER.none)[0]}">${esc(o.word)}${o.conditional ? "<span>on a pending change order</span>" : ""}</span>`;
  function offerAnswer(o) {
    const bits = [];
    if (o.status === "crew_accepted") bits.push(`Crew said yes ${d8s(o.answered_at)} ${esc(o.via || "")}`);
    if (o.status === "accepted" || (o.approved_at && o.status !== "crew_accepted")) bits.push(`Accepted ${d8s(o.answered_at || o.approved_at)} ${esc(o.via || "")}${o.approved_by ? ` · approved by ${esc(o.approved_by)} ${d8s(o.approved_at)}` : ""}`);
    if (o.status === "declined") bits.push(`Declined ${d8s(o.ended?.at)}${o.ended?.by ? ` (recorded by ${esc(o.ended.by)})` : ""}`);
    if (["withdrawn", "not_approved", "replaced"].includes(o.status)) bits.push(`${o.status === "not_approved" ? "Not approved" : o.status === "replaced" ? "Set aside for a revised offer" : "Withdrawn"} ${d8s(o.ended?.at)}${o.ended?.by ? ` by ${esc(o.ended.by)}` : ""}`);
    if (o.note) bits.push(`<span class="faint">${esc(o.note)}</span>`);
    if (o.proof) bits.push(`<button type="button" class="lnk" data-proof="${o.proof_id}" data-fn="${esc(o.proof)}">Proof: ${esc(o.proof)}</button>`);
    return bits.join("<br>") || '<span class="faint">—</span>';
  }
  function renderOffers() {
    const base = H.offers.filter((o) => pmOk(o.e) && (!st.crew || o.crew === st.crew) && (!st.q || `${nameOf(o.e)} ${o.crew || ""} ${pmOf(o.e)}`.toLowerCase().includes(st.q)));
    const tabsH = `<div class="ofc" role="group" aria-label="Offer status">${OFFER_TABS.map(([k, l]) => `<button class="sc" type="button" data-of="${k}" aria-pressed="${st.offF === k}"><b>${k ? base.filter((o) => o.status === k).length : base.length}</b>${l}</button>`).join("")}</div>`;
    const list = base.filter((o) => !st.offF || o.status === st.offF).sort((a, b) => (a.status === "crew_accepted" ? 0 : a.status === "sent" ? 1 : 2) - (b.status === "crew_accepted" ? 0 : b.status === "sent" ? 1 : 2) || String(b.sent_at).localeCompare(String(a.sent_at)));
    let h = tabsH + `
      <div class="ofn">Every crew offer on the open projects, newest first (offers waiting on top). Sent, accepted and approved come from the offer itself; who withdrew one comes from the app's change log. Click a row to open the job's crew step in Project Setup.</div>`;
    h += `<table class="ht"><thead><tr><th class="l">Sent</th><th class="l">Job</th><th class="l">Crew company</th><th class="l">Estimate</th><th>Offer</th><th class="l">Status</th><th class="l">Answer</th><th>Waiting</th></tr></thead><tbody>`;
    if (!list.length) h += `<tr><td colspan="8"><div class="empty-note">No crew offers${st.offF ? " with this status" : ""} on these projects.</div></td></tr>`;
    list.forEach((o) => {
      h += `<tr class="r" style="cursor:pointer" data-edit="${esc(o.e)}" title="Open this job's crew step in Project Setup"><td class="l">${d8s(o.sent_at)}<small>${o.sent_by ? `by ${esc(o.sent_by)}` : ""}${o.outside ? " · recorded, sent outside the app" : ""}${o.emailed_to ? ` · emailed ${esc(o.emailed_to)}` : ""}</small></td>
        <td class="l"><span class="nm">${esc(short(o.e))}</span><small>${esc(pmOf(o.e) || "no PM")}</small></td><td class="l">${esc(o.crew || "—")}</td><td class="l">${o.est ? `#${esc(o.est)}` : '<span class="faint">whole job</span>'}${o.revises ? '<small>revised offer</small>' : ""}</td>
        <td>${offerAmt(o)}</td><td class="l">${offerChip(o)}${o.outside ? '<span class="hc-tag" style="color:#475569">Outside the app</span>' : ""}</td><td class="l" style="max-width:360px">${offerAnswer(o)}</td>
        <td>${o.waiting_days != null ? `<b${o.waiting_days > 7 ? ' class="neg"' : ""}>${o.waiting_days} day${o.waiting_days === 1 ? "" : "s"}</b>` : '<span class="faint">—</span>'}</td></tr>`;
    });
    $("#vOffers").innerHTML = h + `</tbody></table>`;
  }

  // ---------- Checks ----------
  function renderChecks() {
    const list = D.issues.filter((i) => PAPER.has(i.type) && inScope(i.entity_id) && (!st.q || (J[i.entity_id]?.name || "").toLowerCase().includes(st.q)));
    const open = D.issues.filter((i) => !PAPER.has(i.type) && !DRIVE.has(i.type) && inScope(i.entity_id) && isOpenIssue(i)).length;
    $("#vChecks").innerHTML = `<div class="ck">
      <a class="lk" href="#/crew-payments/checks?tab=issues"><b>Crew pay checks: every job</b><span>${open} open on these jobs (they also show in each job's crew pay details), ${D.other_checks} on other jobs. Over the estimate, paid ahead, no schedule, Drive differs…</span></a>
      <a class="lk" href="#/crew-payments/checks?tab=forms"><b>Crew forms on file</b><span>Every crew form the app has, by job.</span></a>
    </div>
    <div class="pw"><h2>Crew forms missing</h2><p>Kept apart from the money questions: the job is running or finished and the crew's forms aren't on file. They clear once the form is in the project's documents.</p>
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
    const mo = moneyOf(e, null);   // 12/15: payments past their pay Friday and not paid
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
        <div class="fig"><span>Left to pay</span><b>${shutJ(e) ? esc(shutWord(e)) : money(mo.left)}</b><small>${shutJ(e) ? "nothing counted as owed" : mo.past ? `<span class="neg">${money(mo.pastAmt)} past due</span>` : X.pairs.filter((p) => p.next_date).length ? `next ${md(pd(X.pairs.filter((p) => p.next_date).sort((a, c) => a.next_date.localeCompare(c.next_date))[0].next_date))}` : "&nbsp;"}</small></div></div>`;
    if (iss.length) {
      h += `<div class="sec"><h3>What needs a look <span class="c">${nOpen ? `${nOpen} open` : "nothing open"}${iss.length > nOpen ? ` · ${iss.length - nOpen} decided` : ""}</span></h3>`;
      if (j.lodging_est > 1000 && !hz && b && ov > TOL(b)) h += `<div class="hz"><b>Housing inside crew pay?</b> The estimate has ${money(j.lodging_est)} of lodging and none is recorded with the crew. If the crew housed itself, set each payment's housing under Assignment &amp; schedule: the labor part then compares to the labor estimate.</div>`;
      h += iss.map(issueHtml).join("") + `</div>`;
    }

    // which schedules count: Rejected estimates are hidden; schedules with no payments fold into one line
    const shown = X.scheds.filter((x) => x.est_status !== "Rejected" && !x.older);   // older ones: their own read-only list below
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
    const order = ["more", "part", "unpaid", "billed", "due", "early", "covered", "marked", "planned", "paid"];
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
        return `<tr class="${hl ? "hl" : ""}"><td>${r.date ? `${mdy(pd(r.date))}${r.dd && isOff(r.dd) ? `<span class="offt">${wd(r.dd)}, not a pay Friday</span>` : ""}` : `<span class="faint">No pay date yet</span>`}</td>${crews.length > 1 ? `<td>${esc(r.crew)}</td>` : ""}<td class="n">${money(r.amount)}${r.lines.map(dailySub).join("")}</td><td class="n">${r.housing ? money(r.housing) : '<span class="faint">—</span>'}</td><td class="n">${r.got ? money(r.got) : '<span class="faint">—</span>'}</td><td><span class="st ${cls}">${lab}</span></td><td class="faint">${esc(from)}</td></tr>`;
      }).join("")}</tbody><tfoot>${crews.map((c) => { const cr = rs.filter((r) => r.crew === c); return `<tr><td><b>${crews.length > 1 ? esc(c) : `${cr.length} payment${cr.length === 1 ? "" : "s"}`}</b></td>${crews.length > 1 ? `<td class="faint">${cr.length} payment${cr.length === 1 ? "" : "s"}</td>` : ""}<td class="n"><b>${money(cr.reduce((t, r) => t + r.amount, 0))}</b></td><td class="n">${money(cr.reduce((t, r) => t + r.housing, 0))}</td><td class="n">${money(cr.reduce((t, r) => t + r.got, 0))}</td><td colspan="2"></td></tr>`; }).join("")}</tfoot></table></div>`;
    }
    X.pairs.filter((p) => !p.has_sched).forEach((p) => {
      h += `<div class="note" style="margin-top:6px"><b>${esc(p.crew)}: no schedule.</b> ${p.paid ? `QuickBooks shows ${money(p.paid)} paid to this crew on this job, but it has no crew pay schedule.` : "Assigned in Project Setup, with no crew pay schedule yet."}</div>`;
    });
    // 12/15 (owner #58/#59): schedules not tied to an estimate on the job: reference only, in no total
    const olds = X.scheds.filter((x) => x.older), refL = X.ref || [];
    if (olds.length) {
      const ids = [...new Set(olds.map((x) => x.id))];
      h += `<details class="cpo-lod"><summary><b>Older schedules not tied to a current estimate (${ids.length})</b> <span class="faint">read-only, for reference: not in any total, not on Pay Fridays or Pay runs</span></summary>`;
      h += ids.map((id) => {
        const x = olds.find((o) => o.id === id), ls = refL.filter((l) => l.sid === id).sort((a, c) => (a.date || "9999").localeCompare(c.date || "9999") || a.seq - c.seq);
        return `<div class="note" style="margin-top:6px"><b>${esc(x.est ? (/^\d+$/.test(x.est) ? `#${x.est}` : x.est) : "No estimate")}</b> ${esc(x.file || SRC[x.source] || "")} · ${money(x.ref_total || 0)} · ${ls.length} payment${ls.length === 1 ? "" : "s"}${ls.length ? `<div class="ox" style="margin-top:4px"><table class="qb"><thead><tr><th>Pay date</th><th>Crew</th><th class="n">Amount</th><th class="n">Housing</th><th>Note</th></tr></thead><tbody>${ls.map((l) => `<tr><td>${l.date ? mdy(pd(l.date)) : '<span class="faint">no date</span>'}</td><td>${esc(l.crew)}</td><td class="n">${money(l.amount)}</td><td class="n">${l.housing ? money(l.housing) : "—"}</td><td>${esc(l.note || "")}</td></tr>`).join("")}</tbody></table></div>` : ""}</div>`;
      }).join("") + `</details>`;
    }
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
    const byc = {}; qb.forEach((bl) => (byc[bl.crew] = (byc[bl.crew] || 0) + bl.amount - (bl.open || 0)));
    const qbOpen = qb.reduce((t, bl) => t + (bl.open || 0), 0);
    // 12/16 (Ashley): a bill entered in QuickBooks isn't paid until QuickBooks records the bill payment
    const payCell = (bl) => bl.pay === "open" ? `<span class="st st-due">Entered, not paid</span>${bl.due ? `<div class="faint">due ${md(pd(bl.due))}</div>` : ""}`
      : bl.pay === "part" ? `<span class="st st-late">Part paid</span><div class="faint">${money(bl.open)} still open${bl.due ? `, due ${md(pd(bl.due))}` : ""}</div>`
      : `<span class="st st-paid">Paid</span>${bl.paid_on && bl.paid_on !== bl.date ? `<div class="faint">${md(pd(bl.paid_on))}</div>` : ""}`;
    h += `<div class="sec"><h3>Paid in QuickBooks <span class="c">${Object.entries(byc).map(([c, v]) => `${esc(c)} ${money(v)}`).join(" · ") || "nothing yet"}${qbOpen > 0.5 ? ` · ${money(qbOpen)} entered, not paid yet` : ""}</span></h3>
      <div class="faint" style="font-size:12px;margin-bottom:6px">QuickBooks tags crew bills to the project, not to an estimate, so each bill is matched to a scheduled payment by crew and pay date.</div>`;
    if (qb.length) h += `<div class="ox"><table class="qb"><thead><tr><th>Date</th><th>Crew</th><th class="n">Amount</th><th>For</th><th>Paid?</th><th>Matched payment</th><th>Description</th></tr></thead><tbody>${qb.slice(0, 50).map((bl) => `<tr><td>${mdy(bl.dd)}</td><td>${esc(bl.crew)}</td><td class="n">${money(bl.amount)}</td><td>${bl.kind === "housing" ? "Lodging" : "Labor"} · ${esc(bl.type)}${bl.doc ? ` #${esc(bl.doc)}` : ""}</td><td>${payCell(bl)}</td><td>${bl.line ? esc(lineLbl[bl.line] || "") : '<span class="faint">none</span>'}</td><td>${esc(bl.desc || "")}</td></tr>`).join("")}</tbody></table></div>${qb.length > 50 ? `<div class="note">${qb.length - 50} older payments not shown.</div>` : ""}`;
    else h += `<div class="note">No crew bills on this job in QuickBooks yet.</div>`;
    const extras = X.bills.filter((bl) => !bl.line && X.pairs.some((p) => p.crew === bl.crew && p.has_sched));
    const cov = X.lines.reduce((t, l) => t + (l.cover || 0), 0);
    if (extras.length) h += `<div class="note" style="margin-top:6px"><b>Not reconciled: paid with no scheduled payment:</b> ${extras.map((bl) => `${esc(bl.crew)} ${money(bl.amount)} on ${md(bl.dd)}${bl.kind === "housing" ? " (lodging)" : ""}`).join("; ")}. No scheduled payment was due near these dates.${cov > 0.5 ? ` The money still counts: ${money(cov)} of it covers payments that were short ("Covered by other payments").` : ""}</div>`;
    const mk = X.lines.filter((l) => l.state === "marked");
    if (mk.length) h += `<div class="note" style="margin-top:6px"><b>Not reconciled: marked paid with no QuickBooks bill:</b> ${mk.map((l) => `${esc(l.crew)} ${money(l.amount)}${l.date ? ` on ${md(pd(l.date))}` : ""}`).join("; ")}.</div>`;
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
  async function refresh(msg, fresh = true) {
    if (fresh) st.extra = {};    // each job's extra detail is fetched again
    await load(fresh);           // after a change: built now; otherwise the saved copy (rebuilt when anything changed)
    computeFlags();
    fillSelects(); chips(); renderView(); if (st.job) renderPane();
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
  // Each payday: crew company, then job and estimate, with labor + housing =
  // what to send. Approve / Hold is a record for whoever runs payroll (financial
  // sign-off); a hold note is typed in place. 12/15 (owner, 5235): built by the
  // hub from the same pay lines as Pay Fridays (D.runs): every payment still to
  // pay on a job whose books are open, past its date or due in the next 6 weeks.
  function renderRuns() {
    const v = $("#vRuns");
    const sign = !!D.can_sign;
    const rows = runRows();
    const todayIso = iso(TODAY);
    let h = `<div class="pr-note">Who to pay each payday, from the crew pay lines set up in Project Setup: labor plus the housing paid to the crew. The same payments as Pay Fridays: everything still to pay up to six weeks out, and anything past its date that QuickBooks shows no payment for. ${sign ? "Approve or hold each payment; it's a record for whoever runs payroll (the app doesn't send money)." : "Approving or holding a payment needs sign-off access, which an admin can give from Users."}</div><div class="pr">`;
    if (!rows.length) h += `<div class="note">No crew payments still to pay up to six weeks out${st.crew || st.q || st.flag ? " with these filters" : ""}.</div>`;
    const dates = [...new Set(rows.map((r) => r.date))];
    for (const dt of dates) {
      const g = rows.filter((r) => r.date === dt);
      const lab = g.reduce((t, r) => t + (r.labor ?? r.amount), 0), hz = g.reduce((t, r) => t + (r.housing || 0), 0), tot = g.reduce((t, r) => t + r.amount, 0);
      const part = g.reduce((t, r) => t + (r.got || 0), 0), billedD = g.reduce((t, r) => t + (r.billed || 0), 0);
      const ok = g.filter((r) => r.approval?.decision === "approved").length, held = g.filter((r) => r.approval?.decision === "hold").length;
      h += `<section class="pr-day"><div class="pr-dh"><b>${mdy(pd(dt))}</b>${dt < todayIso ? `<span class="pill p-look">Date passed, no matching payment yet</span>` : ""}
        <span class="r">${g.length} payment${g.length === 1 ? "" : "s"} · labor ${money(lab)}${hz ? ` + housing ${money(hz)}` : ""} = <b>${money(tot)}</b>${part > 0.5 ? ` · ${money(part)} already paid, <b>${money(tot - part)}</b> left` : ""}${billedD > 0.5 ? ` · ${money(billedD)} entered in QuickBooks, not paid yet` : ""} · ${ok} approved${held ? ` · ${held} on hold` : ""}</span>
        ${dayActions(dt, sign)}</div>
        <div class="ox"><table><thead><tr><th>Crew · job</th><th>Estimate</th><th class="n">Labor</th><th class="n">Housing</th><th class="n">Total</th><th>Check</th><th></th></tr></thead><tbody>`;
      for (const c of [...new Set(g.map((r) => r.crew))].sort()) {
        const cg = g.filter((r) => r.crew === c);
        const cl = cg.reduce((t, r) => t + (r.labor ?? r.amount), 0), ch = cg.reduce((t, r) => t + (r.housing || 0), 0), ct = cg.reduce((t, r) => t + r.amount, 0);
        h += `<tr class="pr-crew"><td>${esc(c)}</td><td class="faint">${cg.length} payment${cg.length === 1 ? "" : "s"}</td><td class="n">${money(cl)}</td><td class="n">${ch ? money(ch) : "—"}</td><td class="n">${money(ct)}</td><td colspan="2"></td></tr>`;
        for (const r of cg) {
          const after = r.paid_on_job + r.amount, over = r.budget > 0 && after > r.budget * 1.1, a = r.approval;
          h += `<tr><td style="padding-left:20px"><button type="button" class="link" data-job="${esc(r.entity_id)}" data-jc="${esc(r.crew)}" data-k="${r.k ?? ""}">${esc(r.job)}</button>${r.note ? `<div class="faint">${esc(r.note)}</div>` : ""}${r.got > 0.5 ? `<div class="faint">Part paid: ${money(r.got)} matched, ${money(r.left)} left</div>` : ""}${r.billed > 0.5 ? `<div><span class="st st-due">Bill entered, not paid</span> <span class="faint">${(r.open_bills || []).map((b) => `${b.doc ? `#${esc(b.doc)} ` : ""}${money(b.open)} entered ${md(pd(b.date))}${b.due ? `, due ${md(pd(b.due))}` : ""}`).join("; ") || money(r.billed)}</span></div>` : ""}</td>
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
  // 12/30 (Julie): the whole payday, whatever the page is filtered to. Send shows once
  // every payment is approved or on hold.
  const dayRows = (dt) => D.runs.filter((r) => r.date === dt);
  function dayActions(dt, sign) {
    const all = dayRows(dt), open = all.filter((r) => !r.approval).length, ok = all.some((r) => r.approval?.decision === "approved"), s = (D.sends || {})[dt];
    return `<span class="pr-acts">${sign && open ? `<button class="pd-btn" type="button" data-rall="${esc(dt)}">Approve all without a flag</button>` : ""}
      ${ok && !open ? `<button class="${s && !s.changed ? "pd-btn" : "btn-primary"}" type="button" data-rsend="${esc(dt)}">${s ? "Send again" : "Send pay run"}</button>` : ""}
      <button class="pd-btn" type="button" data-rfile="${esc(dt)}" data-fmt="xlsx">Excel</button><button class="pd-btn" type="button" data-rfile="${esc(dt)}" data-fmt="pdf">PDF</button></span>
      ${s ? `<span class="pr-sent">Sent ${new Date(s.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} by ${esc(s.by)} to ${esc(s.to.join(", "))}${s.changed ? ` <span class="pill p-look">Changed since it was sent</span>` : ""}</span>` : ""}`;
  }
  async function approveRuns(ids, decision, note) {
    try {
      await api("/crew-payments/approval", { method: "POST", body: JSON.stringify({ ids, decision, note }) });
      st.holding = null;
      await refresh(null, false);     // approvals are read live: the saved copy comes back with them
      toast(decision === "approved" ? `Approved ${ids.length === 1 ? "" : `${ids.length} payments`}`.trim() : decision === "hold" ? "Put on hold" : "Cleared");
    } catch (err) { toast(`Couldn't save: ${err?.message || err}`); }
  }

  // ---------- render + events ----------
  const VIEW_EL = { proj: "#vProj", crews: "#vCrews", fri: "#vFri", runs: "#vRuns", offers: "#vOffers", checks: "#vChecks" };
  function renderView() {
    Object.entries(VIEW_EL).forEach(([k, s]) => { $(s).hidden = st.v !== k; });
    root.querySelectorAll("[data-v]").forEach((x) => x.setAttribute("aria-selected", String(x.dataset.v === st.v)));
    ({ proj: renderProjects, crews: renderCrews, fri: renderFri, runs: renderRuns, offers: renderOffers, checks: renderChecks })[st.v]();
    counts();
  }
  function render() { chips(); renderView(); }
  const show = (v) => { st.v = v; keep(); renderView(); };
  // Every change goes through Project Setup's own page for the job; the hub
  // reloads (fresh, past the server's short cache) when it closes with changes.
  function edit(e) {
    openSetupOverlay({ qboId: e, name: nameOf(e), moneyTab: "crew", onClose: (changed) => { if (changed) { st.extra[e] = null; refresh("Updated from Project Setup"); } } });
  }

  on($("#cpQ"), "input", (ev) => { st.q = ev.target.value.trim().toLowerCase(); render(); });
  on($("#cpCrew"), "change", (ev) => { st.crew = ev.target.value; render(); });
  on($("#cpPm"), "change", (ev) => { st.pm = ev.target.value; render(); });
  on($("#cpScope"), "change", (ev) => { st.scope = ev.target.value; keep(); render(); });
  on($("#cpFunnel"), "click", (ev) => {
    const b = ev.target.closest("[data-stage]"); if (!b) return;
    st.stage = st.stage === b.dataset.stage ? "" : b.dataset.stage;
    if (st.stage && st.v !== "proj") st.v = "proj";
    keep(); render();
  });
  on($("#cpMoney"), "click", (ev) => {
    const k = ev.target.closest("[data-k]");
    if (k) { if (st.v !== "fri") show("fri"); goK(+k.dataset.k); return; }
    const fg = ev.target.closest("[data-flag]"); if (fg) { st.flag = st.flag === fg.dataset.flag ? "" : fg.dataset.flag; render(); return; }
    const f = ev.target.closest("[data-f]"); if (f) { st.focus = st.focus === f.dataset.f ? "" : f.dataset.f; render(); }
  });
  on($("#cpChips"), "click", (ev) => { const b = ev.target.closest("[data-f]"); if (!b) return; st.focus = st.focus === b.dataset.f ? "" : b.dataset.f; render(); });
  on($("#cpFilt"), "click", (ev) => { if (ev.target.closest("#cpClear")) { st.stage = ""; st.focus = ""; st.flag = ""; render(); } });
  root.querySelectorAll("[data-v]").forEach((b) => on(b, "click", () => show(b.dataset.v)));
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
    const sn = ev.target.closest("[data-rsend]");
    if (sn) { const dt = sn.dataset.rsend; sendPayRun({ date: dt, label: mdy(pd(dt)), rows: dayRows(dt), onSent: () => refresh(null, false) }); return; }
    const fl = ev.target.closest("[data-rfile]");
    if (fl) { payRunFile(`file?date=${fl.dataset.rfile}&`, fl.dataset.rfile, fl.dataset.fmt); return; }
    const all = ev.target.closest("[data-rall]");
    if (all) {
      const dt = all.dataset.rall;
      const ids = runRows().filter((r) => r.date === dt && !r.approval && !(r.budget > 0 && r.paid_on_job + r.amount > r.budget * 1.1)).map((r) => r.id);
      if (!ids.length) { toast("Nothing to approve: every payment there is decided or flagged."); return; }
      if (all.dataset.sure !== "1") { all.dataset.sure = "1"; all.textContent = `Approve ${ids.length} payment${ids.length === 1 ? "" : "s"}? Click again`; setTimeout(() => { if (all.isConnected) { all.dataset.sure = ""; all.textContent = "Approve all without a flag"; } }, 4000); return; }
      approveRuns(ids, "approved", null); return;
    }
    const jb = ev.target.closest("[data-job]");
    if (jb) {
      const e = jb.dataset.job;
      if (J[e]) openJob(e, jb.dataset.jc, jb.dataset.k ? +jb.dataset.k : null);       // a job outside the page's scope opens its crew pay in Setup
      else edit(e);
    }
  });
  on($("#vRuns"), "submit", (ev) => {
    const f = ev.target.closest("[data-rhold]"); if (!f) return;
    ev.preventDefault();
    const note = String(new FormData(f).get("note") || "").trim(); if (!note) return;
    approveRuns([Number(f.dataset.rhold)], "hold", note);
  });
  // Projects, Crews, Offers, Checks: expand, open the side pane, or edit in Setup
  const lists = (ev) => {
    const t = ev.target;
    const pf = t.closest("[data-proof]"); if (pf) { openDocViewer({ id: Number(pf.dataset.proof), filename: pf.dataset.fn }); return; }
    // 12/14: crew contacts
    if (t.closest("[data-ct-all]")) { st.ctAll = !st.ctAll; renderCrews(); return; }
    const cs = t.closest("[data-ct-save]"); if (cs) { saveContact(cs.closest("tr")); return; }
    const va = t.closest("[data-viewas]"); if (va) { viewAsCrew(Number(va.dataset.viewas)); return; }
    if (t.closest("tr[data-ct]")) return;
    const ed = t.closest("[data-edit]"); if (ed) { edit(ed.dataset.edit); return; }
    const xp = t.closest("[data-xpand]"); if (xp) { const k = "p:" + xp.dataset.xpand; st.open.has(k) ? st.open.delete(k) : st.open.add(k); renderView(); return; }
    const xc = t.closest("[data-xcrew]"); if (xc) { const k = "c:" + xc.dataset.xcrew; st.open.has(k) ? st.open.delete(k) : st.open.add(k); renderView(); return; }
    const fm = t.closest("[data-forms]"); if (fm) { openFormsPanel(fm.dataset.forms, J[fm.dataset.forms]?.name); return; }
    const of = t.closest("[data-of]"); if (of) { st.offF = of.dataset.of; renderOffers(); return; }
    const jb = t.closest("[data-job]"); if (jb && J[jb.dataset.job]) openJob(jb.dataset.job, jb.dataset.jc || null, jb.dataset.k ? +jb.dataset.k : null);
  };
  ["#vProj", "#vCrews", "#vOffers", "#vChecks"].forEach((s) => on($(s), "click", lists));
  on($("#vCrews"), "change", (ev) => { const sw = ev.target.closest("[data-cb-switch]"); if (sw) setCbSwitch(sw); });
  on($("#vCrews"), "input", (ev) => {
    const tr = ev.target.closest("tr[data-ct]"); if (!tr) return;
    const ins = [...tr.querySelectorAll("input[name]")];
    const dirty = ins.some((i) => i.value.trim() !== (i.dataset.orig || ""));
    if (dirty) tr.dataset.dirty = "1"; else delete tr.dataset.dirty;
    const b = tr.querySelector("[data-ct-save]"); b.disabled = !dirty; b.textContent = "Save";
    if (ev.target.name === "email") ev.target.classList.toggle("bad", !!ev.target.value.trim() && !EMAIL_RE.test(ev.target.value.trim()));
  });
  on($("#vCrews"), "keydown", (ev) => { if (ev.key === "Enter") { const tr = ev.target.closest("tr[data-ct]"); if (tr && tr.dataset.dirty) { ev.preventDefault(); saveContact(tr); } } });
  on(pane, "click", (ev) => {
    const t = ev.target;
    if (t.closest("#cpX")) return closeJob();
    if (t.closest("#cpBilling")) { edit(st.job); return; }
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
  // (12/15: the saved copy, rebuilt only when something changed: no full rebuild on every tab switch)
  on(document, "visibilitychange", () => { if (document.visibilityState === "visible" && root.isConnected && !st.deciding && !st.holding && !root.querySelector("[data-dirty]") && !document.querySelector(".pd-backdrop")) refresh(null, false).catch(() => {}); });
  fit();
  render();
  const want = hp.get("job");
  if (want && J[want]) openJob(want);
  else if (want && P[want]) { st.v = "proj"; st.open.add("p:" + want); renderView(); }
}
