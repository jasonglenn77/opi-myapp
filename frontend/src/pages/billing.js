// Billing & Schedule panel — reorganized around the ESTIMATE (Slice 2).
// From /api/billing/project/{id}: a project roll-up, then one invoice schedule
// per estimate (35/35/30, needs-review until confirmed), crew payments grouped
// into per-crew rollups (single lump per pay date; reassigning an estimate's
// crew splits the rollup), a pending-estimate tray, and shared project expenses
// (est-vs-actual by category + a weekly cash-out schedule).
import { api, getMe } from "../api.js";
import { escapeHtml } from "../utils/html.js";
import { mountConsistencyChip } from "../utils/crew-consistency.js";
import { timeOffRangeLabel } from "../utils/crew-editor.js";
import { openDocViewer, DOC_ICON } from "../utils/doc-viewer.js";
import { mountPendingPlans } from "../utils/pending-plans.js";

const money = (n) => (n == null || n === "" ? "—" : "$" + Math.round(Number(n)).toLocaleString("en-US"));
const money2 = (n) => (n == null || n === "" ? "—" : "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 }));

// ── confidence encoding ─────────────────────────────────────────────────────
const DOT = {
  realized:  '<span class="inline-block w-2.5 h-2.5 rounded-full bg-ink-900 align-middle"></span>',
  committed: '<span class="inline-block w-2.5 h-2.5 rounded-full bg-ink-900 align-middle"></span>',
  partial:   '<span class="inline-block w-2.5 h-2.5 rounded-full bg-amber-500 align-middle"></span>',
  scheduled: '<span class="inline-block w-2.5 h-2.5 rounded-full bg-emerald-500 align-middle"></span>',
  retainage: '<span class="inline-block w-2.5 h-2.5 rounded-full align-middle bl-ret-dot"></span>',
  estimated: '<span class="inline-block w-2.5 h-2.5 rounded-full border-[1.5px] border-black/40 align-middle"></span>',
  undated:   '<span class="inline-block w-2.5 h-2.5 rounded-full border-[1.5px] border-amber-500 align-middle"></span>',
};
const PILL = {
  Paid:          "text-emerald-700 bg-emerald-50 border border-emerald-200",
  "Sent · A/R":  "text-ink-900 bg-black/[0.06] border border-black/15",
  "Bill · A/P":  "text-ink-900 bg-black/[0.06] border border-black/15",
  Scheduled:     "text-emerald-700 bg-transparent border border-emerald-300",
  "To bill":     "text-emerald-700 bg-transparent border border-emerald-300",
  "Not paid":    "text-rose-700 bg-rose-50 border border-rose-200",
  "Not spent":   "text-rose-700 bg-rose-50 border border-rose-200",
  Allocated:     "text-black/45 bg-transparent border border-black/15",
  "Needs a date": "text-amber-700 bg-amber-50 border border-amber-200",
};
// Held retainage (paid except a held-back 5-15%) — its own colour: money that
// comes at release, not overdue A/R.
const RET_PILL = "bl-ret-pill";
function pill(label) {
  const cls = PILL[label] || (String(label).startsWith("Partial") ? "text-amber-700 bg-amber-50 border border-amber-200"
    : String(label).startsWith("Retainage") ? RET_PILL : PILL.Allocated);
  return `<span class="inline-flex items-center gap-1 text-[10.5px] font-bold px-2 py-0.5 rounded-full whitespace-nowrap ${cls}">${escapeHtml(label)}</span>`;
}
// Milestone aligned to an actual QBO invoice (billing/align.py) — its dates,
// amount and status follow that invoice; the status pill names it on hover
// (zero extra width: the milestone table is already at full card width).
const qboTitle = (m) => m.qbo_invoice_doc ? ` title="QuickBooks invoice #${escapeHtml(m.qbo_invoice_doc)} — dates, amount and status follow the invoice"` : "";
// 0084: how an expense row was produced — links to the Assumptions page, where
// the timing profile and payment lag behind it are shown with their evidence.
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const stayMonth = (billDate) => { const d = new Date(`${billDate}T00:00:00`); d.setMonth(d.getMonth() - 1); return `${MONTHS[d.getMonth()]} ${d.getFullYear()}`; };
const basisChip = (w) => (w.edited || !w.basis || w.basis === "manual") ? "" : w.basis === "auto_lodging" && w.week_of
  ? `<a href="#/assumptions" class="ml-1.5 inline-flex items-center text-[10px] font-bold text-sky-700 bg-sky-50 border border-sky-200 rounded px-1 py-0.5" title="Estimated: ${stayMonth(w.week_of)} stays, billed on Hotel Engine's monthly statement and paid a few days later. Dates come from Hotel Engine's billing history (click for the numbers). The real statement replaces this when it posts.">est. · Hotel Engine · ${stayMonth(w.week_of).split(" ")[0].slice(0, 3)} stays</a>`
  : w.basis === "auto_month_end"
  ? `<span class="ml-1.5 inline-flex items-center text-[10px] font-bold text-sky-700 bg-sky-50 border border-sky-200 rounded px-1 py-0.5" title="Billed at the end of the month: the estimate is split evenly over the month-ends the work runs">month-end</span>`
  : w.basis === "auto_profile"
  ? `<a href="#/assumptions" class="ml-1.5 inline-flex items-center text-[10px] font-bold text-sky-700 bg-sky-50 border border-sky-200 rounded px-1 py-0.5" title="Placed by this category's timing profile measured from QuickBooks history; paid date = bill week + the measured bill-to-payment lag. Click to see the numbers.">auto · history</a>`
  : `<a href="#/assumptions" class="ml-1.5 inline-flex items-center text-[10px] font-bold text-slate-600 bg-slate-50 rounded px-1 py-0.5" style="border:1px solid #e2e8f0" title="Estimate spread evenly across the project weeks (no timing profile for this category). Click to see the rules.">auto · even</a>`;
// 0087: where an invoice row's dates come from. auto = job dates + OPI's billing
// history (re-placed when the job dates move); manual = typed by a person.
const INV_RULE = { deposit: "the deposit's measured timing before the start date", mobilization: "the job's start date",
  final: "the job's end date", full: "the job's end date" };
const invKind = (label) => { const s = (label || "").toLowerCase();
  return s.includes("deposit") ? "deposit" : (s.includes("mobiliz") || s.includes("progress")) ? "mobilization"
    : (s.includes("in full") || s.startsWith("full invoice")) ? "full" : (s.includes("final") || s.includes("completion") || s.includes("balance to bill")) ? "final" : null; };
const dateBasisChip = (m) => {
  if (m.qbo_invoice_id || m.date_basis === "invoice") return "";
  if (m.date_basis === "manual") return `<span style="width:fit-content" class="mt-0.5 flex items-center gap-1 text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200 rounded px-1 py-0.5" title="A person set these dates, so the app won't move them when the job dates change">manual dates<button type="button" data-autodates="${m.id}" class="font-bold text-blue-600 hover:underline" title="Hand the dates back to the app: invoice on ${escapeHtml(INV_RULE[invKind(m.label)] || "the job dates")}, due and expected paid from history">↺ auto</button></span>`;
  const k = invKind(m.label);
  if (!k) return "";
  return `<a href="#/assumptions" style="width:fit-content" class="mt-0.5 flex items-center text-[10px] font-bold text-sky-700 bg-sky-50 border border-sky-200 rounded px-1 py-0.5" title="Estimated: invoiced on ${escapeHtml(INV_RULE[k])}; due = the net terms; expected paid = how long customers have taken to pay this kind of invoice (measured from QuickBooks). Moves with the job dates until the invoice is sent or a person edits a date. Click to see the numbers.">auto · history</a>`;
};
const editedChip = (e) => e ?`<span class="ml-1.5 inline-flex items-center text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200 rounded px-1 py-0.5" title="Hand-edited — preserved when the schedule refreshes">✎ edited</span>` : "";

// Assignment-workflow glue (#4): corner toast after the offer-accept confirm —
// did the crew land on the project schedule? (shared .doc-toast style)
const assignToast = (r) => {
  if (!r || r.assigned === undefined) return;
  const t = document.createElement("div");
  t.className = "doc-toast";
  t.textContent = r.assigned
    ? "Crew assigned to the project schedule ✓"
    : (r.assign_error ? "Offer accepted — schedule assignment failed: " + r.assign_error : "Already on the schedule");
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 4000);
};

// 2026-11-19 (owner): no pop-ups while editing. Problems show in a small note
// in the corner for a few seconds; the page stays where it is.
export function panelNote(_container, msg) {
  let n = document.getElementById("blNote");
  if (!n) {
    n = document.createElement("div");
    n.id = "blNote"; n.className = "bl-note"; n.setAttribute("role", "status");
    document.body.appendChild(n);
  }
  n.textContent = msg; n.hidden = false;
  clearTimeout(n._t); n._t = setTimeout(() => { n.hidden = true; }, 7000);
}
// Every scrollable box around the panel (the page, Project Setup's detail
// column, the Cash Flow drawer) keeps its place when the panel re-draws.
const scrollState = (el) => {
  const out = [[document.scrollingElement || document.documentElement, window.scrollY]];
  for (let p = el && el.parentElement; p; p = p.parentElement) {
    const cs = getComputedStyle(p);
    if (/(auto|scroll)/.test(cs.overflowY) && p.scrollHeight > p.clientHeight) out.push([p, p.scrollTop]);
  }
  return () => { for (const [p, t] of out) { if (p === document.scrollingElement || p === document.documentElement) window.scrollTo(0, t); else p.scrollTop = t; } };
};

const addDaysIso = (iso, n) => { const t = new Date(`${String(iso).slice(0, 10)}T00:00:00`); t.setDate(t.getDate() + n); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`; };
const OFFER_CHIP = { accepted: ["Offer accepted", "bl-oc-ok"], crew_accepted: ["Offer to approve", "bl-oc-warn"], sent: ["Offer sent", "bl-oc-sent"], declined: ["Declined", "bl-oc-bad"] };
const VIA = { phone: "by phone", email: "by email", text: "by text", in_person: "in person", portal: "in the crew portal", other: "outside the app" };
const offerChip = (o, a, short) => {
  if (o && OFFER_CHIP[o.status]) { const [t, c] = OFFER_CHIP[o.status]; return `<span class="bl-oc ${c}">${short ? t.replace("Offer ", "") : t}</span>`; }
  if (a && !a.crew_id) return `<span class="bl-oc bl-oc-quiet">${short ? "no crew" : "No crew yet"}</span>`;
  return `<span class="bl-oc bl-oc-warn">${short ? "not sent" : "Offer not sent"}</span>`;
};

// ── inline-edit cells (patch on change; kind → PATCH endpoint) ───────────────
const EDIT_BASE = "bg-transparent border border-transparent hover:border-black/20 focus:border-blue-500 focus:bg-white rounded px-1.5 py-1 text-[12.5px] outline-none";
// 2026-11-19 (owner): dates read mm/dd/yy (type one, or pick it from the small
// calendar button) and amounts read 12,345.67, so the tables fit without a
// sideways scrollbar.
const mdy = (iso) => { if (!iso) return ""; const [y, m, d] = String(iso).slice(0, 10).split("-"); return `${m}/${d}/${y.slice(2)}`; };
export function parseDateInput(s) {
  s = String(s || "").trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  let y, mo, d;
  if (m) { [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]; }
  else {
    m = s.match(/^(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{2,4}))?$/);
    if (!m) throw new Error(`"${s}" is not a date (mm/dd/yy)`);
    mo = Number(m[1]); d = Number(m[2]);
    y = m[3] ? Number(m[3]) : new Date().getFullYear();
    if (y < 100) y += 2000;
  }
  const t = new Date(y, mo - 1, d);
  if (t.getFullYear() !== y || t.getMonth() !== mo - 1 || t.getDate() !== d) throw new Error(`"${s}" is not a date (mm/dd/yy)`);
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
const fmtNum = (v) => { if (v === "" || v == null || !isFinite(Number(v))) return ""; const n = Number(v); return n.toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 }); };
export const parseNumInput = (s) => { const t = String(s ?? "").replace(/[$,\s]/g, ""); if (t === "") return null; const n = Number(t); if (!isFinite(n)) throw new Error(`"${s}" is not an amount`); return n; };
const eInput = (kind, id, field, value, type = "text", extra = "") => {
  const v = value == null ? "" : String(value);
  if (type === "date") return `<span class="bl-dt"><input data-edit="${kind}" data-id="${id}" data-field="${field}" data-date type="text" inputmode="numeric" placeholder="mm/dd/yy" value="${escapeHtml(mdy(v))}" class="${EDIT_BASE} w-[5.6rem] pr-5 tabular-nums ${extra}"><button type="button" class="bl-dt-btn" data-dtpick tabindex="-1" title="Pick a date" aria-label="Pick a date"><svg viewBox="0 0 20 20" width="12" height="12" fill="currentColor"><path d="M6 2v2H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2V2h-2v2H8V2H6zm-2 6h12v8H4V8z"/></svg></button><input type="date" class="bl-dt-hidden" tabindex="-1" aria-hidden="true"></span>`;
  if (type === "number") return `<input data-edit="${kind}" data-id="${id}" data-field="${field}" data-num type="text" inputmode="decimal" value="${escapeHtml(fmtNum(v))}" class="${EDIT_BASE} w-[6.2rem] text-right tabular-nums font-semibold ${extra}">`;
  return `<input data-edit="${kind}" data-id="${id}" data-field="${field}" type="text" value="${escapeHtml(v)}" class="${EDIT_BASE} w-full ${extra}">`;
};
const eSelect = (kind, id, field, value, opts) =>
  `<select data-edit="${kind}" data-id="${id}" data-field="${field}" class="${EDIT_BASE} font-semibold">${opts.map((o) => `<option ${o === value ? "selected" : ""}>${escapeHtml(o)}</option>`).join("")}</select>`;
const delBtn = (kind, id) => `<button data-del="${kind}" data-id="${id}" class="ml-2 text-black/25 hover:text-red-600 text-[13px] align-middle" title="Remove row">✕</button>`;
const addBtn = (kind, sid, label) => `<div class="px-4 py-2 border-t border-black/[0.06]"><button data-add="${kind}" data-sid="${sid ?? ""}" class="text-[12px] font-semibold text-blue-600 hover:underline">+ ${escapeHtml(label)}</button></div>`;

// 2026-12-03 (#22c): "Clear all payments" on a schedule with open rows; an
// estimate with crew labor and no payment rows gets "Build from dates" (its
// package's dates; disabled with a hint until the package has dates).
const crewPlanBtns = (a) => {
  const rows = a.crew_installments || [];
  const open = rows.filter((i) => i.status !== "paid").length;
  if (a.crew_schedule_id && open) {
    return `<div class="px-4 pb-2"><button type="button" data-crew-clear="${a.crew_schedule_id}" data-open="${open}" class="text-[11.5px] font-semibold text-black/50 hover:underline hover:text-red-600" title="Remove every open payment on this estimate's schedule (paid ones stay). Refresh leaves it empty until you build it again or add payments.">Clear all payments</button></div>`;
  }
  if (rows.length || !(Number(a.labor) || 0) || a.crew_covered_by) return "";
  const dated = !!(a.est_start && a.est_end);
  return `<div class="px-4 pb-2 flex items-center gap-2 flex-wrap"><button type="button" class="pd-btn" data-crew-build="${escapeHtml(String(a.qbo_id))}" ${dated ? "" : "disabled"}
      title="${dated ? "Build this estimate's crew payments from its package dates" : "Set this estimate's package dates first"}">Build from dates</button>
    <span class="text-[11px] text-black/45">${dated ? `Payments every other Friday, ${shortDate(a.est_start)} to ${shortDate(a.est_end)}.` : "Set this estimate's package dates first. Until then its labor shows on Cash Flow as \"crew labor not scheduled\"."}</span></div>`;
};

// stacked burn-down bar from labelled segments [{w, cls, label}]
function burnBar(segments) {
  const total = segments.reduce((a, s) => a + s.v, 0) || 1;
  const seg = (s) => {
    const pct = Math.max(0, (s.v / total) * 100);
    if (pct <= 0) return "";
    return `<div class="h-full flex items-center justify-center text-[10px] font-bold tabular-nums overflow-hidden whitespace-nowrap ${s.cls}" style="width:${pct}%" title="${escapeHtml(s.title || "")}">${pct > 11 ? escapeHtml(s.label) : ""}</div>`;
  };
  return `<div class="flex h-6 rounded-md overflow-hidden border border-black/10 bg-black/[0.04]">${segments.map(seg).join("")}</div>`;
}

const SEG = {
  realized:  "bg-emerald-700 text-white",
  committed: "bg-ink-900 text-white",
  scheduled: "bg-emerald-200 text-ink-900",
  estimated: "text-black/45 [background-image:repeating-linear-gradient(135deg,transparent,transparent_5px,rgba(0,0,0,.12)_5px,rgba(0,0,0,.12)_6px)]",
};

const ymd = (s) => (s ? String(s).slice(0, 10) : "—");
const shortDate = (s) => {
  if (!s) return "—";
  const [y, m, d] = String(s).slice(0, 10).split("-");
  return `${Number(m)}/${Number(d)}/${y.slice(2)}`;
};

const STATUS_PILL = {
  completed:       ["Complete", "text-emerald-700 bg-emerald-50 border-emerald-200"],
  in_progress:     ["In progress", "text-emerald-700 bg-emerald-50 border-emerald-200"],
  on_hold:         ["On hold", "text-slate-700 bg-slate-100 border-slate-400"],
  not_started:     ["Not started", "text-slate-700 bg-slate-100 border-slate-300"],
  pending:         ["Pending", "text-amber-800 bg-amber-50 border-amber-300"],
  needs_attention: ["Needs attention", "text-rose-700 bg-rose-50 border-rose-200"],
  canceled:        ["Canceled", "text-black/50 bg-black/10 border-black/15"],
};
const LIFE_TONE = {
  good:  "text-emerald-700 bg-emerald-50 border-emerald-200",
  info:  "text-sky-700 bg-sky-50 border-sky-200",
  warn:  "text-amber-800 bg-amber-50 border-amber-300",
  bad:   "text-rose-700 bg-rose-50 border-rose-200",
  quiet: "text-slate-700 bg-slate-100 border-slate-300",
};

// Warm cache: entity-detail calls prefetchBilling() the moment a project opens,
// so by the time the user clicks the Billing tab the bundle is already loading
// (or done). The bundle also auto-generates schedules on first fetch, so warming
// it early hides that one-time cost.
const _prefetch = new Map(); // entityId -> Promise<bundle|null>

export function prefetchBilling(entityId) {
  if (!entityId || _prefetch.has(entityId)) return;
  _prefetch.set(entityId, api(`/billing/project/${encodeURIComponent(entityId)}`).catch(() => null));
}

/** 0078: forget a warmed bundle (e.g. after a hold shifted the dates). */
export function dropBillingPrefetch(entityId) { _prefetch.delete(entityId); }

// opts.only: "invoice" | "crew" | "expense" shows just that part (Project Setup's
// schedule steps); the contract / dates bar and the banners always show.
export async function mountBillingPanel(container, entityId, opts = {}) {
  if (opts.only) container.dataset.blOnly = opts.only; else delete container.dataset.blOnly;
  container.innerHTML = `<div class="p-6 text-sm text-black/50">Loading billing & schedule…</div>`;
  let d = null;
  if (_prefetch.has(entityId)) {
    d = await _prefetch.get(entityId);
    _prefetch.delete(entityId); // one-shot; edits/regenerate re-fetch fresh
  }
  if (!d) {
    try {
      d = await api(`/billing/project/${encodeURIComponent(entityId)}`);
    } catch (e) {
      container.innerHTML = `<div class="p-6 text-sm text-red-600">Couldn't load billing data: ${escapeHtml(e?.message || "error")}</div>`;
      return;
    }
  }
  render(container, entityId, d);
}

// 2026-11-18: sections someone opened stay open when the panel re-draws after a
// save (adding / removing a row used to fold everything up).
// 2026-12-02 (feedback #10): a section with a fixed key (data-okey) is matched
// by it. Its header text changes on an edit (the "Doesn't balance · short $X"
// chip comes and goes), which made the crew estimate fold up after every save.
const _sumKey = (sm) => sm.parentElement?.dataset.okey
  || sm.textContent.replace(/\$[\d,.]+|\d[\d,.]*/g, "").replace(/\s+/g, " ").trim().slice(0, 40);

function render(container, entityId, d) {
  const _wasOpen = new Set([...container.querySelectorAll("details[open] > summary")].map(_sumKey));
  const p = d.project, k = d.kpis;
  const est = d.estimates || { accepted: [], pending: [], needs_review: 0, contract_total: 0, collected: 0, open_ar: 0, invoiced_qbo: 0 };
  const roll = d.crew_rollups || { rollups: [], total_labor: 0, total_paid: 0 };
  const inv = d.invoices, crew = d.crew, exp = d.expenses;
  const crews = d.crews || [];
  const terms = d.terms || { percents: [35, 35, 30], net_days: 30, label: "35 / 35 / 30 · net-30", custom: false };
  let [stLabel, stCls] = STATUS_PILL[p.operational_status] || [p.operational_status || "—", "text-slate-700 bg-slate-100 border-slate-300"];
  // 2026-12-03 (#36): show the lifecycle status every other page uses (Setup /
  // Ready / In progress / Closing / Closed / On hold / Canceled), not the old
  // "Complete"; operational_status still drives the books internally.
  if (p.lifecycle && p.lifecycle.label) { stLabel = p.lifecycle.label; stCls = LIFE_TONE[p.lifecycle.tone] || LIFE_TONE.quiet; }
  // 0078: an active hold — "On hold until 12/7/26" (remaining items below are
  // already shifted to after the resume date).
  if (p.hold) stLabel = `On hold until ${shortDate(p.hold.expected_resume)}${p.hold.shift_days ? ` · shifted ${p.hold.shift_days}d` : ""}`;
  // Crew Model v2 (CR3): assignable choices are COMPANIES ("MTY · Jesse
  // Rosales Jr."); leads stay in the list only so legacy child assignments
  // resolve to a readable "MTY · Gustavo Ramirez" label.
  const crewName = (id) => { const c = crews.find((x) => String(x.id) === String(id)); return c ? (c.label || c.name) : null; };
  // Multi-crew split (item #3): estimate_qbo_id -> ordered allocations
  // [{company_crew_id, name, pct}]. Absent/empty = single-crew mode.
  const splits = d.crew_splits || {};
  const splitOf = (eq) => { const s = splits[eq]; return (s && s.length >= 2) ? s : null; };
  const fmtPct = (p) => (Number(p) === Math.round(Number(p)) ? String(Math.round(Number(p))) : String(Math.round(Number(p) * 100) / 100));
  const splitLabel = (s) => "Split: " + s.map((a) => `${a.name} ${fmtPct(a.pct)}%`).join(" · ");
  // Crew "paid" = ALL actual Contract-Labor bills (any vendor, incl. crews not
  // registered/assigned in the app) — not just the assigned rollups.
  const crewPaid = crew.paid_qbo != null ? crew.paid_qbo : roll.total_paid;
  // Total contract labor = the estimates' Contract Labor (works even before the
  // bi-weekly schedules are generated, e.g. a project with no dates yet).
  const crewLaborEst = est.accepted.reduce((s, a) => s + (a.labor || 0), 0) || roll.total_labor;
  const crewLeft = Math.max(0, crewLaborEst - crewPaid);
  // 2026-11-24: estimates folded into another estimate's Drive Payment Schedule
  // ('sheet_covered'): the holder's rows carry their labor too.
  const coveredLabor = (holderQboId) => {
    const h = est.accepted.find((x) => String(x.qbo_id) === String(holderQboId));
    if (!h) return 0;
    // only the part the sheet carries: a covered estimate can hold its own row
    // for labor the sheet can't include (gsync payment_import, 'labor_not_on_sheet')
    return est.accepted.filter((x) => x.crew_covered_by && String(x.crew_covered_by.doc) === String(h.doc))
      .reduce((t, x) => t + Math.max(0, (Number(x.labor) || 0) - (Number(x.crew_scheduled) || 0)), 0);
  };
  const crewOrphans = est.crew_orphans || [];

  // ── roll-up KPIs + burn bars ──
  const kpi = (label, val, cls = "", sub = "") =>
    `<div class="px-4 py-3 bg-white"><div class="text-[10.5px] font-bold uppercase tracking-wide text-black/40 mb-1">${label}</div><div class="text-lg font-bold tabular-nums ${cls}">${money(val)}</div>${sub ? `<div class="text-[10.5px] text-black/45 tabular-nums">${sub}</div>` : ""}</div>`;
  const burnRow = (label, sub, bar) =>
    `<div class="mb-3"><div class="flex justify-between items-baseline text-[12px] mb-1"><span class="font-semibold text-ink-900">${escapeHtml(label)}</span><span class="text-black/50">${escapeHtml(sub)}</span></div>${bar}</div>`;
  const invBar = burnBar([
    { v: est.collected, cls: SEG.realized, label: money(est.collected) + " paid", title: "Collected" },
    { v: Math.max(0, est.invoiced_qbo - est.collected), cls: SEG.committed, label: money(est.invoiced_qbo - est.collected) + " A/R", title: "Invoiced, unpaid" },
    { v: Math.max(0, est.contract_total - est.invoiced_qbo), cls: SEG.scheduled, label: money(est.contract_total - est.invoiced_qbo) + " to bill", title: "Not yet invoiced" },
  ]);
  const crewBar = burnBar([
    { v: Math.min(crewPaid, crewLaborEst), cls: SEG.realized, label: money(Math.min(crewPaid, crewLaborEst)) + " paid", title: "Paid to crews (all bills)" },
    { v: crewLeft, cls: SEG.scheduled, label: money(crewLeft) + " left", title: "Scheduled" },
    { v: Math.max(0, crewPaid - crewLaborEst), cls: "bg-red-600 text-white", label: money(Math.max(0, crewPaid - crewLaborEst)) + " over", title: "Paid beyond the estimate" },
  ]);
  const expSpent = exp.spent_qbo || 0, expEst = exp.estimate_total || 0;
  const expBar = burnBar([
    { v: Math.min(expSpent, expEst), cls: SEG.committed, label: money(Math.min(expSpent, expEst)) + " spent", title: "Spent (QBO)" },
    { v: Math.max(0, expEst - expSpent), cls: SEG.scheduled, label: money(Math.max(0, expEst - expSpent)) + " left", title: "Left to spend" },
    { v: Math.max(0, expSpent - expEst), cls: "bg-red-600 text-white", label: money(Math.max(0, expSpent - expEst)) + " over", title: "Over the estimate" },
  ]);

  // ── banners ──
  const reviewList = est.accepted.filter((a) => !a.confirmed);
  const banner = est.needs_review > 0 ? `
    <div class="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 flex items-center gap-3">
      <span class="w-6 h-6 rounded-md bg-amber-500 text-white flex items-center justify-center font-extrabold shrink-0">!</span>
      <div class="text-[13px] text-amber-900"><b>${est.needs_review} estimate${est.needs_review > 1 ? "s" : ""} need${est.needs_review > 1 ? "" : "s"} review</b> (${reviewList.map((a) => "#" + escapeHtml(a.doc)).join(", ")}): accepted in QuickBooks after the job was set up, usually a change order. Check ${est.needs_review > 1 ? "their" : "its"} invoice schedule below, then mark <b>Invoice schedule reviewed</b> on Project Setup${container.dataset.blOnly ? "" : ` (<a class="underline font-semibold" href="#/setup?job=${encodeURIComponent(entityId)}">open it</a>)`}.</div>
    </div>` : "";
  const completePrompt = p.appears_complete ? `
    <div class="rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-3 flex items-center gap-3">
      <span class="w-6 h-6 rounded-md bg-emerald-600 text-white flex items-center justify-center font-extrabold shrink-0">✓</span>
      <div class="text-[13px] text-emerald-900 flex-1"><b>This project looks complete</b>: every invoice is billed and paid. Close the books on Project Closeout when its last bills are in.</div>
      <a href="#/closeout" class="text-[12px] font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg px-3 py-1.5 whitespace-nowrap">Open Project Closeout</a>
    </div>` : "";
  const driftPrompt = (p.drift && p.drift.length) ? `
    <div class="rounded-xl border border-blue-300 bg-blue-50 px-4 py-3 flex items-center gap-3">
      <span class="w-6 h-6 rounded-md bg-blue-600 text-white flex items-center justify-center font-extrabold shrink-0">↻</span>
      <div class="text-[13px] text-blue-900 flex-1"><b>Schedule is out of date.</b> ${p.drift.map(escapeHtml).join("; ")}. Refresh to rebuild the untouched schedules (your edits are kept).</div>
      <button data-refresh class="text-[12px] font-bold text-white bg-blue-600 hover:bg-blue-700 rounded-lg px-3 py-1.5 whitespace-nowrap">↻ Refresh now</button>
    </div>` : "";
  const needsDates = !p.has_dates ? `
    <div class="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 flex items-center gap-3">
      <span class="w-6 h-6 rounded-md bg-amber-500 text-white flex items-center justify-center font-extrabold shrink-0">!</span>
      <div class="text-[13px] text-amber-900"><b>No dates yet.</b> Set the start and end on <b>Project Setup</b>${container.dataset.blOnly ? "" : ` (<a class="underline font-semibold" href="#/setup?job=${encodeURIComponent(entityId)}">open it</a>)`} and the crew &amp; invoice schedules build from them.</div>
    </div>` : "";

  // collapsible actuals disclosure
  const actualsBlock = (title, count, innerHtml, open = "") => `
    <details${open} class="group/act border-t border-black/[0.06] bg-black/[0.012]">
      <summary class="px-4 py-2 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-wide text-black/40 hover:text-black/60">
        <svg class="w-3 h-3 transition-transform group-open/act:rotate-90" viewBox="0 0 20 20" fill="currentColor"><path d="M7 5l6 5-6 5z"/></svg>
        ${escapeHtml(title)} <span class="text-black/30">(${count})</span>
      </summary><div class="px-4 pb-3 overflow-x-auto">${innerHtml}</div></details>`;

  // ── INVOICES section: one card per estimate (schedule + actual invoices) ──
  // % and $ are BOTH editable and linked live (data-estval on the row lets the
  // input handler recompute the other field before the autosave persists both).
  // Expected paid = when the cash realistically lands; blank falls back to the
  // due date (the cash-flow forecast uses expected ?? due ?? invoice).
  // A row that IS a QuickBooks invoice has one expected-paid date: the
  // invoice's (edited here or under "Actual invoices"; Cash Flow follows).
  const msExpected = (m, acts) => {
    if (!m.qbo_invoice_id) return eInput("milestone", m.id, "expected_paid_date", m.expected_paid_date, "date");
    const x = (acts || []).find((a) => String(a.qbo_id) === String(m.qbo_invoice_id));
    if (!x || x.balance <= 0.01 || x.status === "Retainage") return `<span class="tabular-nums text-black/40 px-1.5">${x && x.balance <= 0.01 ? "paid" : "—"}</span>`;
    return eInput("qboinv", x.qbo_id, "expected_paid_date", x.expected_paid_date || x.due_date, "date");
  };
  const milestoneRow = (m, estVal, acts) => `
    <tr class="border-b border-black/5" data-ms-row data-estval="${estVal || 0}">
      <td class="py-1 pl-4 pr-3"><span class="flex items-center gap-2">${DOT[m.tier]}${eInput("milestone", m.id, "label", m.label || "Milestone", "text", "font-semibold min-w-[7rem]")}</span></td>
      <td class="py-1 px-2"><span class="flex items-center gap-0.5"><input data-edit="milestone" data-id="${m.id}" data-field="pct" type="number" step="0.1" min="0" value="${m.pct ? Math.round(m.pct * 10) / 10 : ""}" class="${EDIT_BASE} ms-pct-w text-right tabular-nums"><span class="text-black/40 text-[11px]">%</span></span></td>
      <td class="py-1 px-2">${eInput("milestone", m.id, "invoice_date", m.invoice_date, "date")}${dateBasisChip(m)}</td>
      <td class="py-1 px-2">${eInput("milestone", m.id, "due_date", m.due_date, "date")}</td>
      <td class="py-1 px-2">${msExpected(m, acts)}</td>
      <td class="py-1 px-2 text-right"><input data-edit="milestone" data-id="${m.id}" data-field="amount" data-num type="text" inputmode="decimal" value="${m.amount != null ? escapeHtml(fmtNum(Math.round(m.amount * 100) / 100)) : ""}" class="${EDIT_BASE} w-[6.2rem] text-right tabular-nums font-semibold ml-auto"></td>
      <td class="py-1 pl-2 pr-4 text-right whitespace-nowrap"><span${m.tier === "retainage" ? ` title="QuickBooks invoice #${escapeHtml(m.qbo_invoice_doc || "")} is paid except ${money(m.retainage_held)} the customer is holding back (retainage) — expected at release, not overdue"` : qboTitle(m)}>${pill(m.tier === "retainage" ? `Retainage · ${money(m.retainage_held)}` : m.status_label)}</span>${m.date_basis === "manual" ? "" : editedChip(m.edited)}${delBtn("milestone", m.id)}</td>
    </tr>`;
  const invEstimateCard = (a) => {
    const nr = !a.confirmed;
    const statusPill = nr
      ? `<span class="text-[10.5px] font-bold px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200">● Needs review</span>`
      : `<span class="text-[10.5px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">Confirmed</span>`;
    const rows = a.milestones.map((m) => milestoneRow(m, a.value, a.invoice_actuals)).join("");
    // Σ reconciliation footer: milestone total vs the estimate's value.
    const msTotal = a.milestones.reduce((s, m) => s + (m.amount || 0), 0);
    const msPct = a.value ? Math.round((msTotal / a.value) * 1000) / 10 : 0;
    // The schedule adds up to the estimate automatically (un-overridden rows
    // true up on every load); only hand-set amounts can pull it off — then say
    // so plainly, with the gap and a one-click way back to automatic.
    const off = Math.round((msTotal - (a.value || 0)) * 100) / 100;
    const msOff = Math.abs(off) > 0.5;
    const ss = a.schedule_sum_state || (msOff ? "user_override" : "ok");
    const gap = `${money2(Math.abs(off))} ${off < 0 ? "short of" : "over"} the estimate`;
    let sumLine = "";
    if (a.milestones.length && !msOff) {
      sumLine = `<div class="px-4 py-1.5 border-t border-black/[0.06] text-[11px] tabular-nums text-black/45" title="The rows you haven't set by hand adjust automatically so the schedule always totals the current QuickBooks estimate">Σ ${money2(msTotal)} of ${money2(a.value)} (${msPct}%) · adds up to the estimate</div>`;
    } else if (a.milestones.length && ss === "overbilled") {
      sumLine = `<div class="bl-sum-warn"><span class="bl-sum-ico">!</span><div><b>Invoiced ${gap}.</b> QuickBooks invoices total more than estimate #${escapeHtml(a.doc || "")} (Σ ${money2(msTotal)} of ${money2(a.value)}). Raise the estimate or add a change-order estimate in QuickBooks.</div></div>`;
    } else if (a.milestones.length) {
      sumLine = `<div class="bl-sum-warn"><span class="bl-sum-ico">!</span><div><b>You changed this schedule — it's ${gap}.</b> Σ ${money2(msTotal)} of ${money2(a.value)} (${msPct}%). Rows with an amount you set by hand don't adjust automatically; fix an amount, or let the app balance it.</div>${a.schedule_id ? `<button type="button" data-autobal="${a.schedule_id}" class="bl-sum-btn" title="Clear your hand-set amounts on the not-yet-invoiced rows so they adjust to add up to the estimate again (dates and names are kept)">Balance automatically</button>` : ""}</div>`;
    }
    const acts = a.invoice_actuals || [];
    const actTotal = acts.reduce((s, x) => s + (x.amount || 0), 0);
    const actuals = acts.length ? actualsBlock("Actual invoices in QuickBooks", acts.length,
      `<table class="w-full text-[12px]"><thead><tr class="text-[10px] text-black/40 text-left"><th class="pb-1 font-bold">Invoice #</th><th class="font-bold">Sent</th><th class="font-bold">Due</th><th class="font-bold bl-th-in0" title="When the cash is expected. Same date as the invoice's row in the schedule above; the Cash Flow forecast uses it (blank = the due date). Saved in the app only.">Expected paid</th><th class="text-right font-bold">Amount</th><th class="text-right font-bold">Status</th></tr></thead>
       <tbody>${acts.map((x) => `<tr class="border-t border-black/[0.05]"><td class="py-1.5 tabular-nums font-semibold">${escapeHtml(x.doc_number || "—")}</td><td class="py-1.5 tabular-nums text-black/60">${shortDate(x.txn_date)}</td><td class="py-1.5 tabular-nums text-black/60">${shortDate(x.due_date)}</td><td class="py-1 tabular-nums">${x.balance > 0.01 && x.status !== "Retainage" ? `${eInput("qboinv", x.qbo_id, "expected_paid_date", x.expected_paid_date || x.due_date, "date")}${!x.expected_paid_date ? `<div class="text-[10px] text-black/40">the due date</div>` : ""}` : `<span class="text-black/30">—</span>`}</td><td class="py-1.5 text-right tabular-nums font-semibold">${money(x.amount)}</td><td class="py-1.5 text-right">${pill(x.status === "Paid" ? "Paid" : x.status === "Retainage" ? `Retainage held · ${money(x.balance)}` : x.status === "Partial" ? `Partial · ${money(x.balance)} A/R` : "Sent · A/R")}</td></tr>`).join("")}</tbody>
       <tfoot><tr class="border-t-2 border-black/15 font-bold"><td class="py-1.5" colspan="4">Total invoiced <span class="font-normal text-black/45">vs ${money(a.value)} est</span></td><td class="py-1.5 text-right tabular-nums">${money(actTotal)}</td><td></td></tr></tfoot></table>`) : "";
    return `<details open class="group card overflow-hidden mb-3 ${nr ? "border-amber-300" : ""}">
      <summary class="flex items-center gap-2 px-4 py-3 border-b border-black/10 bg-black/[0.02] cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden flex-wrap">
        <svg class="w-3.5 h-3.5 text-black/30 transition-transform group-open:rotate-90 shrink-0" viewBox="0 0 20 20" fill="currentColor"><path d="M7 5l6 5-6 5z"/></svg>
        <span class="text-sm font-bold text-ink-900">Estimate <span class="text-blue-700">#${escapeHtml(a.doc || "—")}</span></span>
        <span class="text-[11.5px] text-black/50 tabular-nums" title="${escapeHtml(`Estimate dated ${shortDate(a.txn_date)}${a.accepted_date ? `; marked accepted in QuickBooks on ${shortDate(a.accepted_date)}` : "; QuickBooks has no accepted date on it"}`)}">${a.accepted_date ? `Accepted ${shortDate(a.accepted_date)}` : "Accepted (no date in QuickBooks)"}</span>
        ${statusPill}
        ${nr ? `<span class="text-[10.5px] font-bold text-amber-800 bg-amber-50 border border-amber-200 rounded-full px-2 py-0.5" title="Accepted after the job was set up. Mark Invoice schedule reviewed on Project Setup once it's checked.">Needs review</span>` : ""}
        <span class="ml-auto flex items-center gap-2.5 text-[11.5px] tabular-nums flex-wrap justify-end">
          ${a.paid > 0.5 ? `<span class="text-emerald-700 font-semibold">${money(a.paid)} paid</span>` : ""}
          ${a.sent_ar > 0.5 ? `<span class="text-ink-900 font-semibold">${money(a.sent_ar)} sent · A/R</span>` : ""}
          ${a.retainage_held > 0.5 ? `<span class="bl-ret-txt font-semibold" title="Paid except the retainage the customer is holding back">${money(a.retainage_held)} retainage held</span>` : ""}
          ${a.to_bill > 0.5 ? `<span class="text-emerald-600 font-semibold">${money(a.to_bill)} to bill</span>` : ""}
          <span class="text-[13px] font-bold text-ink-900 border-l border-black/15 pl-2.5">${money(a.value)}</span>
        </span>
      </summary>
      <div class="overflow-x-auto"><table class="w-full text-[12.5px] bl-ms"><thead><tr class="text-[10px] font-bold uppercase tracking-wide text-black/40 border-b border-black/10">
        <th class="py-2 pl-4 pr-3 text-left bl-th-ms">Milestone</th><th class="py-2 px-2 text-right bl-th-pct">%</th><th class="py-2 px-2 text-left bl-th-in">Invoice</th><th class="py-2 px-2 text-left bl-th-in">Due</th><th class="py-2 px-2 text-left bl-th-in" title="When the cash is expected to land. On a sent invoice it is the invoice's date (also under Actual invoices); Cash Flow uses it">Expected paid</th><th class="py-2 px-2 text-right bl-th-inr">Amount</th><th class="py-2 pl-2 pr-4 text-right bl-th-st">Status</th>
      </tr></thead><tbody>${rows}</tbody></table></div>
      ${sumLine}
      ${a.schedule_id ? addBtn("milestone", a.schedule_id, "Add invoice milestone") : ""}
      ${actuals}
    </details>`;
  };

  // ── RETAINAGE: invoices paid except a held-back portion (billing/retainage.py) ──
  const ret = est.retainage || { held: 0, invoices: [] };
  const retHeld = ret.held || 0;
  const retainageBlock = retHeld > 0.5 ? `
    <div class="bl-ret-card mb-3">
      <div class="bl-ret-head">
        <span class="bl-ret-pill text-[10.5px] font-bold px-2 py-0.5 rounded-full">Retainage</span>
        <span class="text-[13px] font-bold text-ink-900">${money(retHeld)} held on ${ret.invoices.length} invoice${ret.invoices.length === 1 ? "" : "s"}</span>
        <span class="text-[11.5px] text-black/55">paid except the part the customer holds back until the job is done — expected at release, not overdue A/R${ret.release_expected ? ` · release expected ~${shortDate(ret.release_expected)}` : ""}</span>
      </div>
      <div class="overflow-x-auto"><table class="w-full text-[12px]"><thead><tr class="text-[10px] text-black/40 text-left">
        <th class="py-1 pl-4 font-bold">Invoice #</th><th class="font-bold">Estimate</th><th class="font-bold">Invoice date</th><th class="text-right font-bold">Invoice</th><th class="text-right font-bold">Held</th><th class="text-right font-bold">%</th><th class="text-right pr-4 font-bold">Held since</th>
      </tr></thead><tbody>${ret.invoices.map((x) => `<tr class="border-t border-black/[0.05]">
        <td class="py-1.5 pl-4 tabular-nums font-semibold">${escapeHtml(x.doc || "—")}</td>
        <td class="tabular-nums text-black/60">${x.estimate_doc ? "#" + escapeHtml(x.estimate_doc) : "—"}</td>
        <td class="tabular-nums text-black/60">${shortDate(x.txn_date)}</td>
        <td class="text-right tabular-nums">${money(x.amount)}</td>
        <td class="text-right tabular-nums font-bold bl-ret-txt">${money(x.held)}</td>
        <td class="text-right tabular-nums text-black/60">${x.pct}%</td>
        <td class="text-right pr-4 tabular-nums text-black/60">${shortDate(x.held_since)}${x.age_days != null ? ` <span class="text-black/40">· ${x.age_days}d</span>` : ""}</td>
      </tr>`).join("")}</tbody></table></div>
    </div>` : "";

  // ── CREW section: rollup payment blocks (header) + per-estimate assignment rows ──
  const rollupBlock = (g) => {
    const cn = g.crew_name || "Unassigned";
    // "Other crews paid" — actual Contract-Labor cash to vendors that aren't an
    // assigned crew (unassigned estimates, or paid to a different vendor on a
    // legacy project). No schedule/offer — just the reconciling actual bills.
    if (g.is_other) {
      const rows = (g.vendors || []).map((v) => `<tr class="border-b border-black/[0.04]"><td class="py-1 pl-4 pr-3 text-black/70 font-semibold">${escapeHtml(v.vendor)}</td><td class="py-1 pl-2 pr-4 text-right tabular-nums font-semibold text-ink-900">${money(v.amount)}</td></tr>`).join("");
      return `<div class="rounded-xl border border-amber-200 overflow-hidden mb-3">
        <div class="flex items-center gap-2 px-4 py-2.5 bg-amber-50 border-b border-amber-200 flex-wrap">
          <span class="text-[10.5px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-300">Other crews</span>
          <span class="text-[13px] font-bold text-ink-900">${escapeHtml(cn)}</span>
          <span class="ml-auto tabular-nums text-[13px]"><b class="text-ink-900">${money(g.paid_qbo)}</b> <span class="text-black/45">paid</span></span>
        </div>
        <div class="overflow-x-auto"><table class="w-full text-[12.5px]"><tbody>${rows}</tbody></table></div>
        <div class="px-4 py-2 text-[11px] text-amber-800 bg-amber-50/60 border-t border-amber-200">Contract-Labor paid to crews not assigned to an estimate here. Assign the estimate to one of these crews to fold it into a rollup.</div>
      </div>`;
    }
    // 2026-11-24 (owner, 5184): each chip says what the estimate has SCHEDULED in
    // this roll-up and, when that isn't its own labor, why (covered by another
    // estimate's Drive schedule, holds that schedule, or simply off).
    const chips = g.estimates.map((e) => {
      const ea = est.accepted.find((x) => String(x.qbo_id) === String(e.qbo_id));
      const base = `#${escapeHtml(e.doc || "—")}`;
      if (e.orphan) return `<span class="text-[10.5px] font-semibold px-2 py-0.5 rounded border border-rose-200 bg-rose-50 text-rose-700" title="This schedule's estimate is no longer on this job in QuickBooks">${base} · ${money(e.labor)} scheduled · estimate not on this job in QuickBooks</span>`;
      if (e.covered_by && !(e.labor > 0.5)) return `<span class="text-[10.5px] font-semibold px-2 py-0.5 rounded border border-black/10 bg-black/[0.02] text-black/45" title="Folded into the job's Drive Payment Schedule${e.covered_by.file ? ` (${escapeHtml(e.covered_by.file)})` : ""}">${base} · in #${escapeHtml(e.covered_by.doc || "?")}'s schedule</span>`;
      const lab = ea ? Number(ea.labor) || 0 : null;
      const held = coveredLabor(e.qbo_id);
      const target = lab == null ? null : lab + held;
      const labTxt = target != null && Math.abs(target - e.labor) > 1
        ? ` · <span class="text-amber-700">${money(lab)} labor${held ? ` + ${money(held)} it covers` : ""}</span>`
        : (held ? ` <span class="text-black/40">(incl. ${money(held)} it covers)</span>` : "");
      return `<span class="text-[10.5px] font-semibold px-2 py-0.5 rounded border border-black/10 bg-black/[0.02] text-black/60">${base} · ${money(e.labor)} scheduled${labTxt}${e.split_pct ? ` <span class="text-indigo-700 font-bold">· ${fmtPct(e.split_pct)}% split</span>` : ""}</span>`;
    }).join("");
    const insts = g.installments.map((i) => `
      <tr class="border-b border-black/5"><td class="py-1 pl-4 pr-3 tabular-nums text-black/60"><span class="flex items-center gap-2">${DOT[i.tier] || ""}${i.undated ? `<span class="font-semibold text-amber-700">No date yet</span>` : shortDate(i.pay_date)}</span></td><td class="py-1 px-2 text-right tabular-nums font-semibold text-ink-900">${money(i.amount)}</td><td class="py-1 pl-2 pr-4 text-right">${pill(i.status_label)}</td></tr>`).join("");
    const orphanNote = g.orphan_labor > 0.5 ? `<div class="px-4 py-2 text-[11.5px] text-rose-700 bg-rose-50 border-b border-rose-200">${money(g.orphan_labor)} here is on ${g.estimates.filter((e) => e.orphan).map((e) => "#" + escapeHtml(e.doc || "?")).join(", ")}, which ${g.estimates.filter((e) => e.orphan).length > 1 ? "are" : "is"} no longer on this job in QuickBooks. It's still counted below; check whether its payments are already in another schedule before removing it.</div>` : "";
    const fig = (v, label, cls = "text-ink-900") => `<span><b class="${cls}">${money(v)}</b> <span class="text-black/45">${label}</span></span>`;
    const headFigs = `<span class="ml-auto tabular-nums text-[12.5px] flex items-center gap-x-3 flex-wrap justify-end">
        ${fig(g.paid_qbo, "paid")}
        ${fig(g.scheduled_left || 0, "scheduled", "text-emerald-700")}
        ${(g.undated_left || 0) > 0.5 ? fig(g.undated_left, "no date yet", "text-amber-700") : ""}
        <span class="text-black/45">of <b class="text-ink-900">${money(g.labor)}</b> labor</span>
        ${g.paid_qbo > g.labor + 0.5 ? `<span class="font-bold text-red-600">${money(g.paid_qbo - g.labor)} over</span>` : ""}
      </span>`;
    // 2026-11-19 (owner): offers are sent per estimate (below), not per roll-up.
    const offerLine = "";
    return `<div class="rounded-xl border border-blue-300 overflow-hidden mb-3">
      <div class="flex items-center gap-2 px-4 py-2.5 bg-blue-50 border-b border-blue-200 flex-wrap">
        <span class="text-[10.5px] font-bold px-2 py-0.5 rounded-full bg-blue-100 text-blue-700 border border-blue-200">Rollup</span>
        <span class="text-[13px] font-bold text-ink-900">${escapeHtml(cn)}</span>
        <span class="text-[11.5px] text-black/45">covers ${g.estimates.length} estimate${g.estimates.length > 1 ? "s" : ""}</span>
        ${headFigs}
      </div>
      <div class="px-4 py-2 flex flex-wrap gap-1.5 border-b border-black/[0.05]">${chips}</div>
      ${orphanNote}
      <div class="overflow-x-auto"><table class="w-full text-[12.5px]"><thead><tr class="text-[10px] font-bold uppercase tracking-wide text-black/40 border-b border-black/10"><th class="py-2 pl-4 pr-3 text-left">Rollup pay date</th><th class="py-2 px-2 text-right">Amount (lump)</th><th class="py-2 pl-2 pr-4 text-right">Status</th></tr></thead><tbody>${insts || `<tr><td colspan="3" class="px-4 py-3 text-black/40 text-[12px]">No installments — add assignment dates.</td></tr>`}</tbody></table></div>
      ${offerLine}
    </div>`;
  };
  // 2026-11-24 (owner, 5184): labor vs what this estimate's own payment rows add
  // up to, so a schedule that doesn't balance shows without opening it.
  const balanceOf = (a) => {
    const lab = (Number(a.labor) || 0) + (Number(a.crew_housing_placed) || 0), held = coveredLabor(a.qbo_id);   // #32/#39: + housing typed on the payments
    const sched = a.crew_scheduled != null ? Number(a.crew_scheduled) : (a.crew_installments || []).reduce((x, i) => x + (Number(i.amount) || 0), 0);
    const covered = a.crew_covered_by && sched < 0.5;
    return { lab, held, target: lab + held, sched, off: Math.round((sched - lab - held) * 100) / 100, covered };
  };
  // 2026-12-04 (#32): who pays for housing. Usually OPI books it (the Lodging
  // plan); now and then the crew's payments include it, itemized on the offer.
  const housingLine = (a, complete) => {
    const hz = Number(a.crew_housing) || 0, lb = Number(a.lodging_budget) || 0;
    if (!a.crew_schedule_id || (!hz && lb < 0.5)) return "";
    if (complete) return hz ? `<div class="px-4 pb-1 text-[11.5px] text-black/55">Includes ${money(hz)} housing (from the ${money(lb)} lodging budget).</div>` : "";
    // 2026-12-04 (#39): the housing is typed on the payment lines; the next open
    // payment nobody typed takes the rest, so the lines add up to the amount
    const placed = Number(a.crew_housing_placed) || 0, left = Math.round((hz - placed) * 100) / 100;
    const state = !hz ? "" : Math.abs(left) <= 0.5
      ? ` <span class="text-emerald-700 font-semibold">All ${money(hz)} is on the payments.</span>`
      : left > 0 ? ` <b class="text-amber-700">${money(left)} left to place: type it in the Housing column.</b>`
      : ` <b class="text-rose-700">The payments have ${money(-left)} more housing than ${money(hz)}: lower a line or change the amount.</b>`;
    return `<div class="bl-housing mx-3 mb-2" data-housing-box="${a.crew_schedule_id}" data-lb="${lb}" data-hz="${hz}">${hz
      ? `<span><b>Housing: ${money(hz)} is paid with the crew</b> (from the ${money(lb)} lodging budget, so the Lodging plan is ${money(Math.max(0, lb - hz))}). Type each payment's housing in the Housing column; the next open payment you haven't typed takes the rest, so they add up to ${money(hz)}.${state}</span> <button type="button" class="su-linkbtn" data-housing-edit>Change the amount</button>`
      : `<span>Housing: OPI books it (lodging budget ${money(lb)}).</span> <button type="button" class="su-linkbtn" data-housing-edit>Crew pays for its own housing? Include it in the payments</button>`}</div>`;
  };
  const balanceSummary = (a) => {
    const b = balanceOf(a);
    const hz = Number(a.crew_housing) || 0;
    const figs = `<span class="tabular-nums text-[12px] text-black/55">Labor <b class="text-ink-900">${money(Number(a.labor) || 0)}</b>${hz ? ` + housing <b class="text-ink-900">${money(hz)}</b>` : ""} · Scheduled <b class="text-ink-900">${money(b.sched)}</b></span>`;
    // #39: housing not yet typed on the payments
    const hzLeft = hz ? Math.round((hz - (Number(a.crew_housing_placed) || 0)) * 100) / 100 : 0;
    const hzChip = Math.abs(hzLeft) > 0.5 && !p.books_closed ? `<span class="text-[10.5px] font-bold px-2 py-0.5 rounded-full text-amber-700 bg-amber-50 border border-amber-200">Housing ${hzLeft > 0 ? `${money(hzLeft)} to place` : `over by ${money(-hzLeft)}`}</span>` : "";
    if (b.covered) return `${figs}<span class="text-[10.5px] font-bold px-2 py-0.5 rounded-full text-indigo-700 bg-indigo-50 border border-indigo-200" title="Its labor is paid in the job's Drive Payment Schedule${a.crew_covered_by.file ? ` (${escapeHtml(a.crew_covered_by.file)})` : ""}">Covered by #${escapeHtml(a.crew_covered_by.doc || "?")}'s schedule</span>`;
    if (b.held) {
      const n = est.accepted.filter((x) => x.crew_covered_by && String(x.crew_covered_by.doc) === String(a.doc) && (Number(x.labor) || 0) - (Number(x.crew_scheduled) || 0) > 0.5).length;
      const note = `<span class="text-[11px] text-black/45 tabular-nums">holds the Drive schedule for ${n} more estimate${n === 1 ? "" : "s"} (${money(b.held)} labor)</span>`;
      return `${figs}${note}${Math.abs(b.off) > 1 ? `<span class="text-[10.5px] font-bold px-2 py-0.5 rounded-full text-amber-700 bg-amber-50 border border-amber-200">Doesn't balance · ${b.off > 0 ? "over" : "short"} ${money(Math.abs(b.off))}</span>` : ""}`;
    }
    if (Math.abs(b.off) <= 1 || (!b.lab && !b.sched)) return figs + hzChip;
    const none = b.sched < 0.5;
    return `${figs}${hzChip}<span class="text-[10.5px] font-bold px-2 py-0.5 rounded-full ${none ? "text-amber-700 bg-amber-50 border border-amber-200" : "text-rose-700 bg-rose-50 border border-rose-200"}">${none ? "Not scheduled" : `Doesn't balance · ${b.off > 0 ? "over" : "short"} ${money(Math.abs(b.off))}`}</span>`;
  };
  const crewEstimateRow = (a) => {
    const complete = p.books_closed;
    const split = splitOf(a.qbo_id);
    // the composed schedule for this estimate carries the per-company share
    // burn (installment "split" entries + "split_summary" subtotals)
    const compSched = split ? (crew.schedules || []).find((s) => String(s.estimate_qbo_id) === String(a.qbo_id)) : null;
    const splitByInst = {};
    if (compSched) (compSched.installments || []).forEach((i) => { if (i.split) splitByInst[i.id] = i.split; });
    const shareChips = (i) => {
      const entries = splitByInst[i.id];
      if (!entries) return "";
      const chips = entries.map((se) => {
        const paidUp = (se.remaining || 0) <= 0.5;
        const cls = paidUp ? "text-emerald-700 bg-emerald-50 border border-emerald-200" : "text-indigo-700 bg-indigo-50 border border-indigo-200";
        return `<span class="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full whitespace-nowrap ${cls}" title="${escapeHtml(se.name)} · ${fmtPct(se.pct)}% — ${paidUp ? "paid" : money(se.remaining) + " remaining"}">${escapeHtml(se.name)} · ${fmtPct(se.pct)}% · ${money(se.amount)}${paidUp ? " ✓" : ""}</span>`;
      }).join("");
      return `<tr class="border-b border-black/5"><td colspan="${hzCol ? 4 : 3}" class="pb-1.5 pl-6 pr-4"><span class="flex flex-wrap gap-1.5">${chips}</span></td></tr>`;
    };
    const lead = Number(a.crew_invoice_lead_days ?? 7);
    const sendOf = (i) => i.send_invoice_date || (i.pay_date ? addDaysIso(i.pay_date, -lead) : null);
    // 2026-12-04 (#39): housing paid with the crew is typed per payment
    const hzCol = (Number(a.crew_housing) || 0) > 0 || (a.crew_installments || []).some((i) => Number(i.housing) > 0);
    const hzCell = (i) => !hzCol ? "" : `<td class="py-1 px-1 text-right">${complete
      ? `<span class="tabular-nums text-black/60">${i.housing ? money(i.housing) : ""}</span>`
      : `${eInput("installment", i.id, "housing", i.housing ? Math.round(i.housing * 100) / 100 : null, "number", `ml-auto ${i.housing_typed ? "" : "text-black/45 font-normal"}`)}${i.housing && !i.housing_typed ? `<div class="text-[10px] text-black/45 pr-1.5" title="Nobody typed this line's housing: it takes what's left of the housing amount">the rest</div>` : ""}`}</td>`;
    const insts = (a.crew_installments || []).map((i) => `
      <tr class="${split ? "" : "border-b border-black/5"}">
        <td class="py-1 pl-3 pr-1">${complete ? `<span class="tabular-nums text-black/60">${shortDate(i.pay_date)}</span>` : eInput("installment", i.id, "pay_date", i.pay_date, "date")}</td>
        <td class="py-1 px-1 text-right">${complete ? `<span class="tabular-nums font-semibold">${money(i.amount)}</span>` : eInput("installment", i.id, "amount", Math.round(i.amount * 100) / 100, "number", "ml-auto")}${hzCol && i.housing ? `<div class="text-[10px] text-black/45 tabular-nums pr-1.5" title="This payment's labor: the amount minus its housing">${money(i.labor ?? (i.amount - i.housing))} labor</div>` : ""}</td>
        ${hzCell(i)}
        <td class="py-1 px-1">${complete ? `<span class="tabular-nums text-black/60">${shortDate(sendOf(i))}</span>` : eInput("installment", i.id, "send_invoice_date", sendOf(i), "date", i.send_invoice_date ? "" : "text-black/45")}</td>
        <td class="py-1 px-1 w-full">${complete ? `<span class="text-black/60">${escapeHtml(i.note || "")}</span>` : eInput("installment", i.id, "note", i.note || "", "text", "min-w-[8rem]")}</td>
        <td class="py-1 pl-1 pr-3 text-right whitespace-nowrap">${i.status === "paid" ? pill("Paid") : ""}${i.amount_edited ? `<span class="bl-typed" title="Amount typed by hand: kept when the schedule re-balances">typed</span>` : ""}${complete ? "" : delBtn("installment", i.id)}</td>
      </tr>${split ? shareChips(i) : ""}`).join("");
    // per-company paid/remaining subtotals (split mode, from the server burn)
    const splitTotals = (compSched && compSched.split_summary) ? `
      <div class="px-4 pb-2">
        ${compSched.split_summary.map((t) => `<div class="flex items-center gap-2 py-1 text-[11.5px] border-t border-black/[0.05]">
          <span class="font-semibold text-ink-900">${escapeHtml(t.name)}</span>
          <span class="text-black/45">${fmtPct(t.pct)}%</span>
          <span class="ml-auto tabular-nums text-black/55">${money(t.scheduled)} scheduled</span>
          <span class="tabular-nums font-semibold text-emerald-700">${money(t.paid)} paid</span>
          <span class="tabular-nums font-semibold ${t.remaining > 0.5 ? "text-ink-900" : "text-black/35"}">${money(t.remaining)} remaining</span>
        </div>`).join("")}
      </div>` : "";
    // crew assignment lives OUTSIDE the <summary> so clicks reach the delegated
    // handler (a stopPropagation in the summary was swallowing them).
    const assignRow = complete
      ? `<div class="px-4 py-1.5 text-[11.5px] text-black/55">Crew assigned: <b class="text-ink-900">${escapeHtml(split ? splitLabel(split) : (crewName(a.crew_id) || "—"))}</b> · books closed <span class="text-black/40">(actual payments may differ — see rollup + Other crews above)</span></div>`
      : `<div class="px-4 py-1.5 text-[11.5px] text-black/55">Crew: <b class="text-ink-900">${escapeHtml(split ? splitLabel(split) : (crewName(a.crew_id) || "not picked yet"))}</b> <span class="text-black/40">(picked per estimate on Project Setup${container.dataset.blOnly ? ", under Crew" : ""})</span>${container.dataset.blOnly ? "" : ` <a class="text-[11px] font-semibold text-blue-600 hover:underline" href="#/setup?job=${encodeURIComponent(entityId)}">change it there →</a>`}</div>`;
    // where the installments came from — the Payment Schedule file opens in the viewer
    const cs = a.crew_source || {};
    const srcLine = cs.source && String(cs.source).startsWith("sheet")
      ? `<div class="px-4 py-1 text-[11.5px] text-black/55 flex items-center gap-1.5 flex-wrap">First copied from the crew Payment Schedule in Google Drive${cs.source_modified ? ` (file updated ${escapeHtml(shortDate(cs.source_modified))})` : ""}. Edit it here: the sheet is read for reference only and never changes it (Data Review lists where they differ).
          ${cs.source_doc_id ? `<button type="button" data-srcdoc="${cs.source_doc_id}" data-srcname="${escapeHtml(cs.source_file_name || "Payment Schedule")}" class="src-doc-btn" title="Open the file this schedule was read from">${DOC_ICON} ${escapeHtml(cs.source_file_name || "Payment Schedule")}</button>` : ""}</div>`
      : cs.source ? `<div class="px-4 py-1 text-[11.5px] text-black/45">No crew payment schedule entered for this estimate: the estimate's labor split evenly across bi-weekly paydays.</div>` : "";
    return `<details class="group/ce border-b border-black/[0.06]" data-okey="crew-est:${escapeHtml(String(a.qbo_id))}"${a.offer && a.offer.status === "crew_accepted" ? " open" : ""}>
      <summary class="flex items-center gap-2 px-4 py-2 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden hover:bg-black/[0.015] flex-wrap">
        <svg class="w-3 h-3 text-black/30 transition-transform group-open/ce:rotate-90 shrink-0" viewBox="0 0 20 20" fill="currentColor"><path d="M7 5l6 5-6 5z"/></svg>
        <span class="text-[12.5px] font-semibold text-ink-900">Estimate #${escapeHtml(a.doc || "—")}</span>
        ${balanceSummary(a)}
        ${offerChip(a.offer, a)}
        ${cs.source_doc_id ? `<button type="button" data-srcdoc="${cs.source_doc_id}" data-srcname="${escapeHtml(cs.source_file_name || "Payment Schedule")}" class="src-doc-btn" title="These payments were read from this Payment Schedule. Click to view it here.">${DOC_ICON} Payment Schedule</button>` : ""}
        <span class="ml-auto text-[11px] ${split ? "font-bold text-indigo-700" : "text-black/40"}">${escapeHtml(split ? splitLabel(split) : (crewName(a.crew_id) || "Unassigned"))}</span>
      </summary>
      ${assignRow}
      ${srcLine}
      <div class="overflow-x-auto px-1 pb-1"><table class="w-full text-[12px] bl-crew"><thead><tr class="text-[10px] font-bold uppercase tracking-wide text-black/40 text-left"><th class="py-1 pl-3 pr-1 bl-th-c">Pay date</th><th class="py-1 px-1 text-right bl-th-cr">Amount</th>${hzCol ? `<th class="py-1 px-1 text-right bl-th-cr" title="This payment's housing part (included in the amount). Type it on the payments you choose.">Housing</th>` : ""}<th class="py-1 px-1 bl-th-c" title="The date the crew sends its invoice for this payment (pay date minus ${lead} days unless changed)">Send invoice</th><th class="py-1 px-1 bl-th-c">Comment</th><th></th></tr></thead><tbody>${insts || `<tr><td colspan="${hzCol ? 6 : 5}" class="px-4 py-2 text-black/40">No schedule — add dates.</td></tr>`}</tbody></table></div>
      ${(a.crew_installments || []).length ? (() => {
        const tot = Math.round((a.crew_installments || []).reduce((x, i) => x + (Number(i.amount) || 0), 0) * 100) / 100;
        const bal = balanceOf(a);
        // folded into another estimate's Drive schedule: nothing to re-balance here
        if (bal.covered) return `<div class="px-4 pb-1 text-[11.5px] text-indigo-700">This estimate's ${money(bal.lab)} labor is paid in #${escapeHtml(a.crew_covered_by.doc || "?")}'s schedule (the job's Drive Payment Schedule${a.crew_covered_by.file ? `, ${escapeHtml(a.crew_covered_by.file)}` : ""}), so it has no payments of its own.</div>`;
        // holds that schedule: compare to its labor plus the labor it covers; a
        // re-balance would squeeze the whole job's rows into one estimate's labor
        if (bal.held) return Math.abs(bal.off) <= 1
          ? `<div class="px-4 pb-1 text-[11.5px] tabular-nums text-black/50">Total ${money(tot)} = ${money(bal.lab)} labor on #${escapeHtml(a.doc || "")} + ${money(bal.held)} on the estimates this schedule covers.</div>`
          : `<div class="px-4 pb-1 text-[11.5px] tabular-nums text-amber-700 font-semibold">Total ${money(tot)}, but #${escapeHtml(a.doc || "")} and the estimates this schedule covers have ${money(bal.target)} labor (${bal.off > 0 ? "over" : "short"} by ${money(Math.abs(bal.off))}). Fix the rows here; Re-balance isn't offered because it would fit them to #${escapeHtml(a.doc || "")}'s labor alone.</div>`;
        const hz = Number(a.crew_housing_placed) || 0, tgt = (Number(a.labor) || 0) + hz;   // #32/#39: + the housing typed on the payments
        const tgtTxt = hz ? `${money(a.labor)} labor + ${money(hz)} housing on the payments` : `${money(a.labor)} contract labor`;
        const off = tot - tgt;
        const kept = a.crew_sum_ok_total != null && Math.abs(Number(a.crew_sum_ok_total) - tot) < 0.5;
        if (Math.abs(off) <= 1) return `<div class="px-4 pb-1 text-[11.5px] tabular-nums text-black/50">Total ${money(tot)} of ${tgtTxt}. Adding or removing a payment re-balances the payments nobody typed.</div>`;
        if (kept) return `<div class="px-4 pb-1 text-[11.5px] tabular-nums text-black/55">Total ${money(tot)} of ${tgtTxt}: ${off > 0 ? "over" : "short"} by ${money(Math.abs(off))}, kept that way on purpose. <button type="button" class="su-linkbtn" data-crew-rebal="${a.crew_schedule_id}">Re-balance instead</button></div>`;
        return complete ? `<div class="px-4 pb-1 text-[11.5px] tabular-nums text-rose-700 font-semibold">Total ${money(tot)} of ${tgtTxt} (${off > 0 ? "over" : "short"} by ${money(Math.abs(off))})</div>`
          : `<div class="bl-sum-warn mx-3 mb-2"><span class="bl-sum-ico">!</span><div><b>The payments ${off > 0 ? "come to more than" : "come to less than"} the contract ${hz ? "labor + housing" : "labor"}: ${money(tot)} of ${money(tgt)} (${off > 0 ? "over" : "short"} by ${money(Math.abs(off))}).</b> Re-balance the open payments, or keep it this way if you are paying the crew ${off > 0 ? "more" : "less"} on purpose.</div>
              <span class="flex gap-1.5 flex-wrap"><button type="button" class="bl-sum-btn" data-crew-rebal="${a.crew_schedule_id}">Re-balance</button><button type="button" class="bl-sum-btn" data-crew-keep="${a.crew_schedule_id}">Keep it</button></span></div>`;
      })() : ""}
      ${!complete && a.crew_schedule_id && a.crew_dates_confirmed === false ? `<div class="mx-4 mb-2 flex items-center gap-2 flex-wrap text-[11.5px] rounded-lg border border-amber-200 bg-amber-50 text-amber-800 px-2.5 py-1.5">
          <b>Check and confirm the payment dates.</b> The first payment is the second payday after the PO (the estimate's accepted date), then every other Friday.
          <button type="button" class="ml-auto pd-btn" data-confirm-dates="${a.crew_schedule_id}">Dates are right</button></div>` : ""}
      ${housingLine(a, complete)}
      ${splitTotals}
      ${!complete && a.crew_schedule_id ? addBtn("installment", a.crew_schedule_id, "Add payment") : ""}
      ${complete ? "" : crewPlanBtns(a)}
      ${complete ? "" : estOfferLine(a)}
    </details>`;
  };
  // 2026-11-24 (owner, 5184): a schedule whose estimate is no longer on this job
  // in QuickBooks: shown, labeled, read-only (counted in its roll-up above).
  const orphanRow = (o) => `<details class="group/ce border-b border-black/[0.06] bg-rose-50">
      <summary class="flex items-center gap-2 px-4 py-2 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden flex-wrap">
        <svg class="w-3 h-3 text-black/30 transition-transform group-open/ce:rotate-90 shrink-0" viewBox="0 0 20 20" fill="currentColor"><path d="M7 5l6 5-6 5z"/></svg>
        <span class="text-[12.5px] font-semibold text-ink-900">Estimate #${escapeHtml(o.doc || "—")}</span>
        <span class="tabular-nums text-[12px] text-black/55">Scheduled <b class="text-ink-900">${money(o.scheduled)}</b></span>
        <span class="text-[10.5px] font-bold px-2 py-0.5 rounded-full text-rose-700 bg-rose-50 border border-rose-200">Estimate not on this job in QuickBooks</span>
        ${o.source_doc_id ? `<button type="button" data-srcdoc="${o.source_doc_id}" data-srcname="${escapeHtml(o.source_file_name || "Payment Schedule")}" class="src-doc-btn" title="The file this schedule was read from">${DOC_ICON} ${escapeHtml(o.source_file_name || "Payment Schedule")}</button>` : ""}
        <span class="ml-auto text-[11px] text-black/40">${escapeHtml(o.crew_name || crewName(o.crew_id) || "Unassigned")}</span>
      </summary>
      <div class="px-4 py-1.5 text-[11.5px] text-rose-800">This schedule was read${o.source_file_name ? ` from ${escapeHtml(o.source_file_name)}` : ""} for estimate #${escapeHtml(o.doc || "?")}, which is no longer on this job in QuickBooks (deleted, or its number now belongs to another estimate). Its ${money(o.scheduled)} is still counted in the roll-up above. Check whether its payments are already in another schedule before it's removed.</div>
      <div class="overflow-x-auto px-1 pb-2"><table class="w-full text-[12px]"><tbody>${(o.installments || []).map((i) => `<tr class="border-b border-black/5"><td class="py-1 pl-3 pr-3 tabular-nums text-black/60">${i.pay_date ? shortDate(i.pay_date) : `<span class="font-semibold text-amber-700">No date yet</span>`}</td><td class="py-1 px-2 text-right tabular-nums font-semibold">${money(i.amount)}</td><td class="py-1 px-2 w-full text-black/55">${escapeHtml(i.note || "")}</td></tr>`).join("")}</tbody></table></div>
    </details>`;
  // 2026-11-19 (owner): one crew offer per estimate / change order.
  const estOfferLine = (a) => {
    const o = a.offer, cn = (o && o.crew_name) || crewName(a.crew_id) || "the crew";
    const lab = Number(a.labor) || 0;
    const btns = (more) => `<span class="ml-auto flex items-center gap-2.5 flex-wrap">${more}<button type="button" data-est-script="${escapeHtml(a.qbo_id)}" class="text-[11.5px] font-semibold text-blue-600 hover:underline" title="See the offer email, open it in your email and save a copy in 7 Notes">Email the offer</button></span>`;
    const outside = `<button type="button" data-est-outside="${escapeHtml(a.qbo_id)}" class="text-[11.5px] font-semibold text-black/50 hover:underline" title="The offer went out by email, text or the Drive sheet: record when (and if it was accepted)">Sent outside the app</button>`;
    const proj = o && o.project_level ? ` <span class="text-black/45">(one offer for the whole project, before offers per estimate)</span>` : "";
    const proof = o && o.proof_document_id ? ` · <button type="button" data-srcdoc="${o.proof_document_id}" data-srcname="${escapeHtml(o.proof_name || "")}" class="text-[11.5px] font-semibold text-blue-600 hover:underline" title="Open the email or receipt">📎 ${escapeHtml(o.proof_name || "Proof")}</button>` : "";
    const noteLine = o && o.response_note ? `<span class="bl-offer-note">${escapeHtml(o.response_note)}</span>` : "";
    // 12/8 (owner): "Change offer" on an accepted offer: it's set aside, the crew stays
    // on the job, the payments are fixed here and a revised offer goes out.
    const change = o ? `<button type="button" data-offer-change="${o.id}" class="text-[11.5px] font-semibold text-black/55 hover:underline" title="Made a mistake? Set this offer aside, fix the dates or payments and send a revised offer. The crew stays on the job.">Change offer…</button>` : "";
    const rev = o && o.revises ? ` <span class="bl-offer-rev" title="This is a revised offer">Revised${o.sent_at ? ` ${shortDate(o.sent_at)}` : ""}, replaces the offer ${o.revises.status_was === "accepted" ? "accepted" : "the crew accepted"}${o.revises.responded_at ? ` ${shortDate(o.revises.responded_at)}` : ""}${o.revises.labor_amount ? ` (${money(o.revises.labor_amount)})` : ""}</span>` : "";
    if (o && o.status === "accepted") return `<div class="bl-offer bl-offer-ok"><b>✓ Offer accepted</b> ${escapeHtml(cn)} · ${money(o.labor_amount || lab)}${o.responded_at ? ` · ${shortDate(o.responded_at)}` : ""}${o.accepted_via ? ` ${escapeHtml(VIA[o.accepted_via] || "")}` : ""}${proof}${proj}${rev}${btns(change)}${noteLine}</div>`;
    if (o && o.status === "crew_accepted") return `<div class="bl-offer bl-offer-approve"><b>${escapeHtml(cn)} accepted ${o.revises ? "the revised offer " : ""}in the crew portal</b>${o.responded_at ? ` ${shortDate(o.responded_at)}` : ""} · ${money(o.labor_amount || lab)}. Approve it to put the crew on this job.${proj}${rev}${btns(`<button type="button" data-offer-approve="${o.id}" class="text-[12px] font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg px-3 py-1">Approve</button><button type="button" data-offer-noapprove="${o.id}" class="text-[11.5px] font-semibold text-rose-700 hover:underline">Not approved…</button>${change}`)}${noteLine}</div>`;
    if (o && o.status === "sent") return `<div class="bl-offer bl-offer-sent"><b>${o.revises ? "Revised offer sent" : "Offer sent"}</b> to ${escapeHtml(cn)}${o.sent_at ? ` ${shortDate(o.sent_at)}` : ""}, no answer yet${proj}${rev}${btns(`<button type="button" data-offer-accept="${o.id}" class="text-[11.5px] font-bold text-emerald-700 hover:underline" title="The crew accepted by phone, email or text: record it with a note and the email">Record accepted…</button><button type="button" data-offer-withdraw="${o.id}" class="text-[11.5px] font-semibold text-black/50 hover:underline">Withdraw</button>`)}</div>`;
    if (!a.crew_id) return `<div class="bl-offer bl-offer-none">Pick the crew company for this estimate (Assignment) to send its offer.</div>`;
    const aside = o && o.status === "replaced"
      ? `<b>Changing the offer.</b> The offer ${escapeHtml(cn)} accepted${o.responded_at ? ` ${shortDate(o.responded_at)}` : ""} (${money(o.labor_amount || lab)}) is set aside; the crew stays on this job. Fix the dates or payments on this card, then send the revised offer. The crew accepts it again and you approve it again. `
      : "";
    if (!(a.crew_installments || []).length) return `<div class="bl-offer bl-offer-none">${aside}Offer: build this payment schedule first (it goes out with the offer).</div>`;
    return `<div class="bl-offer ${aside ? "bl-offer-sent" : "bl-offer-none"}">${aside || (o && o.status === "declined" ? `<b>${escapeHtml(cn)} declined.</b> ${escapeHtml(cn)} · ${money(lab)}` : `<b>Offer not sent</b> ${escapeHtml(cn)} · ${money(lab)}`)}${btns(`${outside}<button type="button" data-est-send="${escapeHtml(a.qbo_id)}" class="text-[12px] font-bold text-white bg-blue-600 hover:bg-blue-700 rounded-lg px-3 py-1">${aside ? "Send revised offer…" : "Send offer…"}</button>`)}</div>`;
  };
  const crewActualsTotal = (crew.actuals || []).reduce((s, a) => s + (a.amount || 0), 0);
  // On a complete project the actual bills ARE the story — surface them open, with
  // every crew that was paid (incl. crews never registered/assigned in the app).
  const crewActualsOpen = p.books_closed ? " open" : "";
  const crewActuals = (crew.actuals && crew.actuals.length) ? actualsBlock("Actual crew bills in QuickBooks — all crews paid", crew.actuals.length, (() => {
    const byV = {}; crew.actuals.forEach((a) => { (byV[a.vendor || "—"] ||= []).push(a); });
    return Object.keys(byV).sort().map((v) => { const rows = byV[v]; const sub = rows.reduce((s, a) => s + a.amount, 0);
      return `<div class="mb-2"><div class="flex justify-between text-[11px] font-bold text-ink-900 border-b border-black/10 pb-1 mb-1"><span>${escapeHtml(v)}</span><span class="tabular-nums text-black/55">${money(sub)}</span></div>
        <table class="w-full text-[12px]"><tbody>${rows.map((a) => `<tr class="border-b border-black/[0.04]"><td class="py-1 pr-3 text-black/50">Contract Labor</td><td class="py-1 pr-3 tabular-nums text-black/60">${a.doc ? "#" + escapeHtml(a.doc) : ""}</td><td class="py-1 pr-3 tabular-nums text-black/60">${shortDate(a.date)}</td><td class="py-1 text-right tabular-nums font-semibold">${money(a.amount)}</td></tr>`).join("")}</tbody></table></div>`;
    }).join("") + `<div class="flex justify-between text-[12px] font-bold border-t-2 border-black/15 pt-1.5"><span>Total paid to crews</span><span class="tabular-nums">${money(crewActualsTotal)}</span></div>`;
  })(), crewActualsOpen) : "";

  // ── EXPENSES section: per-category (est-vs-actual header; editable weekly
  //    schedule + actuals inside). Weekly rows edit like invoices/crew. ──
  const expenseComplete = p.books_closed;
  const expenseCat = (c) => {
    const over = c.variance > 0.5;
    const weekly = (c.weekly || []).map((w) => `
      <tr class="border-b border-black/5">
        <td class="py-1 pl-6 pr-2"><span class="flex items-center gap-2">${w.estimate_doc && (c.by_estimate || []).length > 1 ? `<span class="text-[10px] font-bold text-black/40">#${escapeHtml(w.estimate_doc)}</span>` : ""}${DOT[w.tier]}${expenseComplete ? `<span class="tabular-nums text-black/60">${shortDate(w.week_of)}</span>` : eInput("expinst", w.id, "week_of", w.week_of, "date")}</span></td>
        <td class="py-1 px-2">${expenseComplete ? `<span class="tabular-nums text-black/60">${w.expected_paid_date ? shortDate(w.expected_paid_date) : "—"}</span>` : eInput("expinst", w.id, "expected_paid_date", w.expected_paid_date, "date")}</td>
        <td class="py-1 px-2 text-right">${expenseComplete ? `<span class="tabular-nums font-semibold">${money(w.amount)}</span>` : eInput("expinst", w.id, "amount", Math.round(w.amount), "number", "ml-auto")}</td>
        <td class="py-1 pl-2 pr-4 text-right whitespace-nowrap">${pill(w.status_label)}${w.amount_edited ? `<span class="bl-typed" title="Amount typed by hand: kept when the plan re-balances">typed</span>` : editedChip(w.edited)}${basisChip(w)}${!expenseComplete && w.edited && w.app ? `<button type="button" data-exp-revert="${w.id}" class="bl-revert" title="Back to the app's plan: ${escapeHtml(`${shortDate(w.app.week_of)}, ${money(w.app.amount)}`)}">↺</button>` : ""}${expenseComplete ? "" : delBtn("expinst", w.id)}</td>
      </tr>`).join("");
    // 2026-11-19 (owner): each plan (item x estimate) adds up to what the estimate
    // has for it; when it doesn't, say so: Re-balance or Keep it.
    const groups = (c.by_estimate || []);
    const sumWarn = expenseComplete ? "" : groups.map((b) => {
      const off = Math.round((b.planned - b.target) * 100) / 100;
      if (Math.abs(off) <= 1 || !b.target) return "";
      const key = `${escapeHtml(c.category)}|${escapeHtml(b.estimate_qbo_id || "")}`;
      const who = b.doc ? `#${escapeHtml(b.doc)}'s ` : "The ";
      if (b.kept_total != null && Math.abs(b.kept_total - b.planned) < 0.5)
        return `<div class="px-6 py-1 text-[11.5px] text-black/55 tabular-nums">${who}${escapeHtml(c.category.toLowerCase())} plan: ${money(b.planned)} of ${money(b.target)}, kept that way on purpose. <button type="button" class="su-linkbtn" data-exp-rebal="${key}">Re-balance instead</button></div>`;
      return `<div class="bl-sum-warn"><span class="bl-sum-ico">!</span><div><b>${who}${escapeHtml(c.category.toLowerCase())} rows come to ${money(b.planned)}, the estimate has ${money(b.target)} (${off > 0 ? "over" : "short"} by ${money(Math.abs(off))}).</b> Re-balance the rows nobody typed, or keep it this way on purpose.</div>
        <span class="flex gap-1.5 flex-wrap"><button type="button" class="bl-sum-btn" data-exp-rebal="${key}">Re-balance</button><button type="button" class="bl-sum-btn" data-exp-keep="${key}">Keep it</button></span></div>`;
    }).join("");
    const addRows = expenseComplete ? "" : (groups.length > 1
      ? `<div class="px-4 py-2 border-t border-black/[0.06] flex flex-wrap gap-3">${groups.map((b) => `<button data-add="expinst" data-sid="${escapeHtml(c.category)}" data-eq="${escapeHtml(b.estimate_qbo_id || "")}" class="text-[12px] font-semibold text-blue-600 hover:underline">+ Add a payment${b.doc ? ` (#${escapeHtml(b.doc)})` : ""}</button>`).join("")}</div>`
      : `<div class="px-4 py-2 border-t border-black/[0.06]"><button data-add="expinst" data-sid="${escapeHtml(c.category)}" data-eq="${escapeHtml(groups[0]?.estimate_qbo_id || "")}" class="text-[12px] font-semibold text-blue-600 hover:underline">+ Add expense payment</button></div>`);
    const acts = c.actuals || [];
    const actuals = acts.length ? actualsBlock("Actual expenses in QuickBooks", acts.length,
      `<table class="w-full text-[12px]"><tbody>${acts.map((a) => `<tr class="border-b border-black/[0.04]"><td class="py-1 pr-3 font-semibold">${escapeHtml(a.vendor || "—")}</td><td class="py-1 pr-3 text-black/50">${escapeHtml(a.source_item || "")}</td><td class="py-1 pr-3 tabular-nums text-black/60">${shortDate(a.date)}</td><td class="py-1 text-right tabular-nums font-semibold">${money(a.amount)}</td></tr>`).join("")}</tbody></table>`) : "";
    return `<details class="group/ec border-b border-black/[0.06]" data-okey="exp-cat:${escapeHtml(String(c.category))}">
      <summary class="flex items-center gap-2 px-4 py-2.5 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden hover:bg-black/[0.015] flex-wrap">
        <svg class="w-3 h-3 text-black/30 transition-transform group-open/ec:rotate-90 shrink-0" viewBox="0 0 20 20" fill="currentColor"><path d="M7 5l6 5-6 5z"/></svg>
        <span class="text-[13px] font-bold text-ink-900">${escapeHtml(c.category)}</span>
        <span class="ml-auto flex items-center gap-3 text-[12px] tabular-nums">
          <span class="text-black/50">est ${money(c.estimated)}</span>
          <span class="font-semibold ${over ? "text-red-600" : "text-ink-900"}">actual ${money(c.actual)}</span>
          <span class="${over ? "text-red-600 font-bold" : "text-emerald-700"}">${over ? "over " + money(c.variance) : money(c.remaining) + " left"}</span>
        </span>
      </summary>
      <div class="bg-black/[0.012]">
        ${c.timing_note ? `<div class="px-6 pt-2 pb-1 text-[11.5px] text-sky-900">${escapeHtml(c.timing_note)}</div>` : ""}
        ${c.category === "Lodging" && est.accepted.some((x) => Number(x.crew_housing) > 0) ? `<div class="px-6 pt-1 pb-1 text-[11.5px] text-sky-900">${est.accepted.filter((x) => Number(x.crew_housing) > 0).map((x) => `${money(x.crew_housing)} of #${escapeHtml(x.doc || "")}'s lodging budget is paid with the crew, inside its crew payments`).join("; ")}. This plan covers the rest.</div>` : ""}
        ${(c.by_estimate || []).length > 1 || (c.by_estimate || [])[0]?.doc ? `<div class="px-6 pt-2 pb-1 text-[11.5px] text-black/60 flex flex-wrap gap-x-3 gap-y-1"><span class="font-bold text-black/45 uppercase text-[10px] tracking-wide">Planned per estimate</span>${c.by_estimate.map((b) => `<span class="tabular-nums">${b.doc ? `#${escapeHtml(b.doc)}` : "Whole project"} <b class="text-ink-900">${money(b.planned)}</b>${b.target && Math.abs(b.planned - b.target) > 1 ? ` <span class="text-black/45">of ${money(b.target)}</span>` : ""}</span>`).join("")}</div>` : ""}
        ${["Materials", "Propane", "Rentals", "Travel"].includes(c.category) ? `<div class="px-6 pt-1 text-[11.5px] text-sky-900">Billed at the end of each month: the estimate is split evenly over the month-ends the work runs, each paid that month-end.</div>` : ""}
        <div class="overflow-x-auto"><table class="w-full text-[12.5px]"><thead><tr class="text-[10px] font-bold uppercase tracking-wide text-black/40 border-b border-black/10"><th class="py-1.5 pl-6 text-left bl-th-exp0" title="When the vendor's bill is expected (an estimate unless a person edited it)">Expected bill date</th><th class="py-1.5 px-2 text-left bl-th-in" title="When the cash is expected to leave the bank. The Cash Flow forecast uses this date (blank = the bill date)">Expected paid</th><th class="py-1.5 px-2 text-right bl-th-inr">Amount</th><th class="py-1.5 pl-2 pr-4 text-right">Status</th></tr></thead><tbody>${weekly || `<tr><td colspan="4" class="px-6 py-2 text-black/40 text-[12px]">No schedule — add dates + estimate.</td></tr>`}</tbody></table></div>
        ${sumWarn}
        ${addRows}
        ${actuals}
      </div>
    </details>`;
  };

  // ── pending change orders (bottom of the invoice section) ──
  // From the Change Orders tab (app drafts + estimates sent/pending in QBO);
  // falls back to the QBO pending estimates when the CO list isn't available.
  const pcos = est.pending_cos || est.pending.map((e) => ({ doc_number: e.doc, amount: e.value, status: "sent", source: "qbo", kind: "change_order" }));
  const pcoTotal = pcos.reduce((s, c) => s + (c.amount || 0), 0);
  const pendingTray = pcos.length ? `
    <div class="rounded-xl border border-dashed border-amber-300 mt-1" style="background:rgba(255,251,235,.55)">
      <div class="flex items-center gap-2 px-4 py-2.5 flex-wrap">
        <span class="text-[10.5px] font-bold uppercase tracking-wide text-amber-800">Pending change orders: not billing yet</span>
        <a href="#" data-goto-cos class="text-[11px] font-semibold text-blue-600 hover:underline">Change Orders tab →</a>
        <span class="ml-auto tabular-nums text-[12.5px] font-bold text-ink-900">${money(pcoTotal)}</span>
      </div>
      ${pcos.map((c) => `<div class="flex items-center gap-2 px-4 py-1.5 text-[12.5px] flex-wrap" style="border-top:1px solid rgba(253,230,138,.7)">
        <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${c.status === "draft" ? "bg-slate-100 text-slate-600 border border-slate-300" : "bg-amber-50 text-amber-700 border border-amber-200"}">${c.status === "draft" ? "Draft (app)" : "Sent · awaiting approval"}</span>
        <span class="font-semibold text-ink-900">${c.kind === "change_order" && c.co_number ? `CO ${c.co_number}` : "Estimate"}${c.doc_number ? ` <span class="text-blue-700">#${escapeHtml(c.doc_number)}</span>` : ""}</span>
        ${c.title ? `<span class="text-black/60">${escapeHtml(c.title)}</span>` : ""}
        ${c.txn_date ? `<span class="text-black/40 text-[11px]">${shortDate(c.txn_date)}</span>` : ""}
        <span class="ml-auto tabular-nums font-semibold">${money(c.amount)}</span>
      </div>`).join("")}
      <div class="px-4 py-2 text-[11px] text-black/45" style="border-top:1px solid rgba(253,230,138,.7)">Not in the invoice schedule or the cash-flow forecast. Once it's accepted in QuickBooks it gets its own invoice schedule here automatically. To line up a crew before then, plan it under Crew payments (tentative dates and crew pay, and a conditional crew offer).</div>
    </div>` : "";

  const contribHtml = buildContribution(inv, crew, exp);

  container.innerHTML = `
    <div class="p-4 sm:p-5 space-y-4 max-w-5xl">

      <!-- meta bar -->
      <div class="card px-4 py-3 flex items-center gap-4 flex-wrap">
        <div>
          <div class="text-[16px] font-bold text-ink-900">${escapeHtml(p.name || "Project")}</div>
          <div class="flex gap-4 flex-wrap text-[12.5px] text-black/60 mt-1">
            <span>Contract <b class="tabular-nums text-ink-900">${money(est.contract_total)}</b></span>
            <span>Dates <b class="tabular-nums text-ink-900">${shortDate(p.start_date)} → ${shortDate(p.end_date)}</b></span>
            <span>Status <span class="inline-flex items-center text-[11px] font-bold px-2 py-0.5 rounded-full border ${stCls}">${stLabel}</span></span>
            ${p.books_closed ? `<span class="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide text-black/60 bg-black/[0.06] border border-black/15 px-2 py-0.5 rounded-full" title="${p.books && p.books.why === "ended_before_cutover" ? "Ended before Oct 1 2026: its plans aren't in the cash forecast. Include it on Project Closeout if money is still to come or go." : "Closed out on Project Closeout"}">🔒 Books closed</span>` : p.books && p.books.finished ? `<span class="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide text-sky-800 bg-sky-50 border border-sky-200 px-2 py-0.5 rounded-full" title="Finished: its plans stay in the cash forecast until it's closed out on Project Closeout">Finished · books open until closed out</span>` : ""}
          </div>
        </div>
        <!-- 12/7 (owner): the always-on "Refresh" and admin "rebuild all" are gone. Refresh
             shows only when it's needed (the "Schedule is out of date" banner below), and each
             schedule has its own Build/Rebuild from dates. -->
      </div>

      ${banner}
      ${completePrompt}
      ${driftPrompt}
      ${needsDates}

      <!-- project roll-up -->
      <div data-bl-sec="summary" class="bl-kpis grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-px bg-black/10 border border-black/10 rounded-xl overflow-hidden">
        ${container.dataset.blOnly === "invoice" ? `
        ${kpi("Invoice total", est.contract_total)}
        ${kpi("Paid", est.collected, "text-emerald-700")}
        ${kpi("Sent, A/R", Math.max(0, est.invoiced_qbo - est.collected), "", retHeld > 0.5 ? `<span class="bl-ret-txt font-semibold">incl. ${money(retHeld)} retainage</span>` : "")}
        ${kpi("To bill", Math.max(0, est.contract_total - est.invoiced_qbo))}
        <div class="bg-white px-3 py-2.5 lg:col-span-2"><div class="text-[10px] uppercase tracking-wide font-bold text-black/45">Project schedule</div>
          <div class="text-[15px] font-extrabold tabular-nums text-ink-900">${shortDate(p.start_date)} → ${shortDate(p.end_date)}</div>
          <div class="text-[11px] text-black/45">Each estimate's invoices follow its package's dates</div></div>` : `
        ${kpi("Contract", est.contract_total)}
        ${kpi("Collected", est.collected, "text-emerald-700")}
        ${kpi("Open A/R", est.open_ar, "", retHeld > 0.5 ? `<span class="bl-ret-txt font-semibold">incl. ${money(retHeld)} retainage</span>` : "")}
        ${kpi("Crew paid", crewPaid, "text-black/60")}
        ${kpi("Crew left", crewLeft, "text-black/60")}
        ${kpi("Expenses", exp.estimate_total, "text-black/60")}`}
      </div>
      <div class="card p-4 sm:p-5" data-bl-sec="cash">
        <div class="text-sm font-bold text-ink-900 mb-3">Cash summary — paid vs. expected</div>
        ${burnRow("Customer invoices", money(est.contract_total) + " · " + est.accepted.length + " estimate" + (est.accepted.length === 1 ? "" : "s"), invBar)}
        ${(() => { const nr = roll.rollups.filter((r) => !r.is_other).length; return burnRow("Crew payments", money(crewLaborEst) + " · " + nr + " rollup" + (nr === 1 ? "" : "s"), crewBar); })()}
        ${burnRow("Project expenses", money(exp.estimate_total) + " estimate", expBar)}
        <div class="flex gap-4 flex-wrap mt-3 pt-3 border-t border-black/10 text-[11px] text-black/55">
          <span class="inline-flex items-center gap-1.5"><i class="w-2.5 h-2.5 rounded-sm bg-emerald-700"></i>Paid / collected</span>
          <span class="inline-flex items-center gap-1.5"><i class="w-2.5 h-2.5 rounded-sm bg-ink-900"></i>Invoiced · spent</span>
          <span class="inline-flex items-center gap-1.5"><i class="w-2.5 h-2.5 rounded-sm bg-emerald-200"></i>Scheduled / left</span>
        </div>
      </div>

      <!-- INVOICES -->
      <details open class="group card overflow-hidden" data-bl-sec="invoice">
        <summary class="flex items-center gap-2 px-4 py-3 border-b border-black/10 bg-black/[0.02] cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden">
          <svg class="w-3.5 h-3.5 text-black/30 transition-transform group-open:rotate-90 shrink-0" viewBox="0 0 20 20" fill="currentColor"><path d="M7 5l6 5-6 5z"/></svg>
          <span class="text-sm font-bold text-ink-900">Customer invoices</span>
          <button data-terms-pill title="Change the invoice terms for this project" class="terms-pill inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">${escapeHtml(terms.label)} ▾</button>
          <span class="ml-auto tabular-nums text-[13px] font-bold text-ink-900">${money(est.contract_total)}</span>
        </summary>
        <div class="p-3">
          ${retainageBlock}
          ${est.accepted.map(invEstimateCard).join("") || `<div class="p-4 text-sm text-black/45">No accepted estimates yet.</div>`}
          ${pendingTray}
        </div>
      </details>

      <!-- CREW PAYMENTS -->
      <details open class="group card overflow-hidden" data-bl-sec="crew">
        <summary class="flex items-center gap-2 px-4 py-3 border-b border-black/10 bg-black/[0.02] cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden">
          <svg class="w-3.5 h-3.5 text-black/30 transition-transform group-open:rotate-90 shrink-0" viewBox="0 0 20 20" fill="currentColor"><path d="M7 5l6 5-6 5z"/></svg>
          <span class="text-sm font-bold text-ink-900">Crew payments</span>
          <span class="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide text-indigo-700 bg-indigo-50 border border-indigo-200 px-2 py-0.5 rounded-full">rollup by crew · bi-weekly</span>
          ${p.books_closed ? "" : `<span class="flex items-center gap-1 flex-wrap" title="Crew offer per estimate">${est.accepted.filter((a) => (Number(a.labor) || 0) > 0).map((a) => `<span class="bl-ofh">#${escapeHtml(a.doc || "")} ${offerChip(a.offer, a, true)}</span>`).join("")}</span>`}
          <span class="ml-auto text-[12px] tabular-nums text-black/55"><b class="text-ink-900">${money(crewLaborEst)}</b> labor${Math.abs((roll.total_labor || 0) - crewLaborEst) > 1 && roll.rollups.some((r) => !r.is_other) ? ` · <span title="What the crew payment schedules add up to">roll-ups <b class="text-ink-900">${money(roll.total_labor)}</b></span>${(roll.orphan_labor || 0) > 0.5 ? ` <span class="text-rose-700">(incl. ${money(roll.orphan_labor)} on an estimate not on this job)</span>` : ""}` : ""}</span>
        </summary>
        <div class="p-3">
          ${crewCheckBanner(d.crew_check)}
          ${(d.crew_check && (d.crew_check.diffs || []).length) ? "" : `<div class="px-1 pb-2" data-ccx-slot></div>`}
          ${roll.rollups.map(rollupBlock).join("") || `<div class="p-4 text-sm text-black/45">No crew schedules yet — add assignment dates.</div>`}
          ${est.accepted.length || crewOrphans.length ? `<div class="mt-1"><div class="text-[10.5px] font-bold uppercase tracking-wide text-black/40 px-1 mb-1">Crew assignment per estimate</div><div class="rounded-xl border border-black/10 overflow-hidden">${est.accepted.map(crewEstimateRow).join("")}${crewOrphans.map(orphanRow).join("")}</div></div>` : ""}
          ${p.books_closed ? "" : `<div data-pcp-slot></div>`}
        </div>
        ${crewActuals}
      </details>

      <!-- EXPENSES -->
      <details open class="group card overflow-hidden" data-bl-sec="expense">
        <summary class="flex items-center gap-2 px-4 py-3 border-b border-black/10 bg-black/[0.02] cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden">
          <svg class="w-3.5 h-3.5 text-black/30 transition-transform group-open:rotate-90 shrink-0" viewBox="0 0 20 20" fill="currentColor"><path d="M7 5l6 5-6 5z"/></svg>
          <span class="text-sm font-bold text-ink-900">Project expenses</span>
          <span class="text-[11.5px] text-black/45">estimated vs. actual by line item · when the cash goes out</span>
          <span class="ml-auto tabular-nums text-[12px] text-black/55">${money(exp.estimate_total)} est · ${money(exp.spent_qbo)} actual</span>
        </summary>
        ${(exp.by_category && exp.by_category.length) ? exp.by_category.map(expenseCat).join("") : `<div class="px-4 py-4 text-[12.5px] text-black/45">No estimate cost lines to plan from.</div>`}
      </details>

      <div data-bl-sec="contrib">${contribHtml}</div>
    </div>`;
  if (_wasOpen.size) container.querySelectorAll("details > summary").forEach((sm) => { if (_wasOpen.has(_sumKey(sm))) sm.parentElement.open = true; });
  const only = container.dataset.blOnly;
  if (only) {
    // 12/8: a comma list shows several parts (the schedule panel's Money summary: "summary,cash,contrib")
    const parts = new Set(String(only).split(","));
    container.querySelectorAll("[data-bl-sec]").forEach((el) => {
      const k = el.dataset.blSec;
      el.style.display = parts.has(k) || (parts.has("invoice") && k === "summary") ? "" : "none";
    });
  }

  // CR5 B3: crew-consistency chip near the crew section (fetched lazily so the
  // tab renders without waiting on it; re-fetched on every re-render so crew
  // reassignments move the chip).
  mountConsistencyChip(container, entityId);
  // 12/8 (#46): pending change orders: plan them and send a conditional crew offer
  const pcpSlot = container.querySelector("[data-pcp-slot]");
  if (pcpSlot) mountPendingPlans(pcpSlot, entityId, { mode: "crew", openOffer: openEstimateOfferModal });

  const post = async (url, label, btn) => {
    const orig = btn ? btn.textContent : null;
    if (btn) { btn.disabled = true; btn.textContent = label; }
    try {
      const fresh = await api(url, { method: "POST" });
      render(container, entityId, fresh);
    } catch (err) {
      if (btn) { btn.disabled = false; btn.textContent = orig; }
      panelNote(container, "Failed: " + (err?.message || "error"));
    }
  };

  container.querySelectorAll("[data-refresh]").forEach((b) =>
    b.addEventListener("click", (e) => post(`/billing/project/${encodeURIComponent(entityId)}/regenerate`, "↻ Refreshing…", e.currentTarget)));

  const reload = async () => {
    const restore = scrollState(container);
    try {
      const fresh = await api(`/billing/project/${encodeURIComponent(entityId)}`);
      const h = container.offsetHeight;
      if (h) container.style.minHeight = `${h}px`;
      render(container, entityId, fresh);
      restore();
      requestAnimationFrame(() => { container.style.minHeight = ""; restore(); });
    } catch (_) {}
    // every edit ends in a reload: let the Cash Flow drawer know the plan changed
    window.dispatchEvent(new CustomEvent("opi:billing-changed", { detail: { entityId } }));
  };
  const root = container.firstElementChild; // replaced every render → no listener stacking

  // Two-way % ↔ $ on milestone rows: typing in one recomputes the other LIVE
  // (amount = round(estimate × pct, 2); pct = amount / estimate, 1 decimal).
  // The change handler below then persists BOTH so stored pct and amount agree.
  root?.addEventListener("input", (e) => {
    const el = e.target.closest('[data-edit="milestone"]');
    if (!el) return;
    const field = el.getAttribute("data-field");
    if (field !== "pct" && field !== "amount") return;
    const row = el.closest("[data-ms-row]");
    const estVal = Number(row?.getAttribute("data-estval") || 0);
    if (!row || !estVal) return;
    const other = row.querySelector(`[data-edit="milestone"][data-field="${field === "pct" ? "amount" : "pct"}"]`);
    let v; try { v = parseNumInput(el.value); } catch (_) { return; }
    if (!other || v == null) return;
    if (field === "pct") other.value = fmtNum(Math.round(estVal * v) / 100);
    else other.value = Math.round((v / estVal) * 1000) / 10;
  });

  root?.addEventListener("change", async (e) => {
    // inline field edits (invoice milestones / expense items)
    const el = e.target.closest("[data-edit]");
    if (!el) return;
    const kind = el.getAttribute("data-edit"), id = el.getAttribute("data-id"), field = el.getAttribute("data-field");
    let val = el.value;
    try {
      if (el.type === "number") val = val === "" ? null : Number(val);
      else if (el.hasAttribute("data-num")) val = parseNumInput(val);
      else if (el.hasAttribute("data-date")) { val = parseDateInput(val); el.value = mdy(val); }
    } catch (err) { panelNote(container, err.message); return; }
    const url = { milestone: `/invoices/milestone/${id}`, installment: `/payments/installment/${id}`, item: `/expenses/item/${id}`, expinst: `/expenses/expense-installment/${id}`, qboinv: `/invoices/qbo-invoice/${encodeURIComponent(id)}/expected` }[kind];
    if (!url) return;
    let payload = { [field]: val };
    // milestone % / $ save BOTH fields (kept in sync live by the input handler)
    if (kind === "milestone" && (field === "pct" || field === "amount") && val != null) {
      const estVal = Number(el.closest("[data-ms-row]")?.getAttribute("data-estval") || 0);
      if (estVal > 0) {
        payload = field === "pct"
          ? { pct: Math.round(val * 10) / 10, amount: Math.round(estVal * val) / 100 }
          : { amount: Math.round(val * 100) / 100, pct: Math.round((val / estVal) * 1000) / 10 };
      }
    }
    el.disabled = true;
    try { await api(url, { method: "PATCH", body: JSON.stringify(payload) }); await reload(); }
    catch (err) { el.disabled = false; panelNote(container, "Save failed: " + (err?.message || "error")); }
  });

  root?.addEventListener("click", async (e) => {
    const dp = e.target.closest("[data-dtpick]");
    if (dp) {
      e.preventDefault();
      const txt = dp.previousElementSibling, hid = dp.nextElementSibling;
      try { hid.value = parseDateInput(txt.value) || ""; } catch (_) { hid.value = ""; }
      hid.onchange = () => { if (!hid.value) return; txt.value = mdy(hid.value); txt.dispatchEvent(new Event("change", { bubbles: true })); };
      try { hid.showPicker(); } catch (_) { hid.click(); }
      return;
    }
    const ab = e.target.closest("[data-autobal]");
    if (ab) {
      ab.disabled = true; ab.textContent = "Balancing…";
      try { await api(`/invoices/schedule/${ab.getAttribute("data-autobal")}/auto-balance`, { method: "POST" }); await reload(); }
      catch (err) { ab.disabled = false; ab.textContent = "Balance automatically"; panelNote(container, "Failed: " + (err?.message || "error")); }
      return;
    }
    if (e.target.closest("[data-goto-cos]")) {
      e.preventDefault();
      const tab = document.querySelector('#tabBar [data-tab="changeorders"]');
      if (tab) tab.click();
      else location.hash = `#/entity/project/${encodeURIComponent(entityId)}?tab=changeorders`;   // from the Cash Flow drawer
      return;
    }
    const ad = e.target.closest("[data-autodates]");
    if (ad) {
      ad.disabled = true; ad.textContent = "…";
      try { await api(`/invoices/milestone/${ad.getAttribute("data-autodates")}`, { method: "PATCH", body: JSON.stringify({ auto_dates: true, via: "billing" }) }); await reload(); }
      catch (err) { ad.disabled = false; ad.textContent = "↺ auto"; panelNote(container, "Failed: " + (err?.message || "error")); }
      return;
    }
    const sd = e.target.closest("[data-srcdoc]");
    if (sd) {
      e.preventDefault();
      openDocViewer({ id: Number(sd.getAttribute("data-srcdoc")), filename: sd.getAttribute("data-srcname") || "" });
      return;
    }
    // terms pill lives inside a <details> summary — stop the toggle, open editor
    const tpill = e.target.closest("[data-terms-pill]");
    if (tpill) {
      e.preventDefault();
      e.stopPropagation();
      openTermsEditor(entityId, d, terms, container);
      return;
    }
    // record a sent offer as accepted (office-side)
    const oAccept = e.target.closest("[data-offer-accept]");
    if (oAccept) {
      // 12/6 (owner): the crew accepted outside the portal (phone, email, text):
      // record how, when, a note, and attach the email as proof.
      const line = oAccept.closest(".bl-offer");
      if (!line || line.nextElementSibling?.matches("[data-accept-form]")) return;
      const oid = oAccept.getAttribute("data-offer-accept");
      const t0 = new Date(), iso0 = `${t0.getFullYear()}-${String(t0.getMonth() + 1).padStart(2, "0")}-${String(t0.getDate()).padStart(2, "0")}`;
      const f = document.createElement("form");
      f.setAttribute("data-accept-form", "");
      f.className = "bl-outside";
      f.innerHTML = `<b class="text-[12px]">Crew accepted outside the portal</b>
        <label>How <select name="via" class="input text-xs py-1"><option value="phone">Phone call</option><option value="email">Email</option><option value="text">Text</option><option value="in_person">In person</option><option value="other">Other</option></select></label>
        <label>When <input name="when" type="text" value="${mdy(iso0)}" placeholder="mm/dd/yy" class="input text-xs py-1 w-[6rem]"></label>
        <label class="bl-outside-note">Note <input name="note" type="text" placeholder="e.g. Ruben accepted on a call with Ashley" class="input text-xs py-1 w-full"></label>
        <label class="bl-outside-file">Email or receipt <input name="file" type="file" accept=".pdf,.png,.jpg,.jpeg,.heic,.eml,.msg,.doc,.docx,.txt" class="text-xs"></label>
        <button type="submit" class="bl-sum-btn">Record accepted</button><button type="button" data-accept-cancel class="text-[11.5px] text-black/50 hover:underline">Cancel</button>`;
      line.after(f);
      f.querySelector("[data-accept-cancel]").addEventListener("click", () => f.remove());
      f.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const fd = new FormData(f), btn = f.querySelector("[type=submit]");
        let when;
        try { when = parseDateInput(fd.get("when")); } catch (err) { panelNote(container, err.message); return; }
        btn.disabled = true;
        try {
          let proof = null;
          const file = fd.get("file");
          if (file && file.size) {
            const up = new FormData(); up.append("file", file);
            const u = await api(`/documents/project/${encodeURIComponent(entityId)}?folder=7_notes`, { method: "POST", body: up });
            proof = u && u.id ? u.id : null;
          }
          const r = await api(`/offers/${oid}/respond`, { method: "POST", body: JSON.stringify({ status: "accepted", via: fd.get("via"), accepted_date: when, note: String(fd.get("note") || "").trim() || null, proof_document_id: proof }) });
          assignToast(r);
          await reload();
        } catch (err) { btn.disabled = false; panelNote(container, "Couldn't record it: " + (err?.message || "error")); }
      });
      return;
    }
    const oApprove = e.target.closest("[data-offer-approve]");
    if (oApprove) {
      oApprove.disabled = true;
      try {
        const r = await api(`/offers/${oApprove.getAttribute("data-offer-approve")}/approve`, { method: "POST", body: JSON.stringify({}) });
        assignToast(r);
        await reload();
      } catch (err) { oApprove.disabled = false; panelNote(container, "Couldn't approve: " + (err?.message || "error")); }
      return;
    }
    const oNo = e.target.closest("[data-offer-noapprove]");
    if (oNo) {
      const line = oNo.closest(".bl-offer");
      if (!line || line.nextElementSibling?.matches("[data-noapprove-form]")) return;
      const f = document.createElement("form");
      f.setAttribute("data-noapprove-form", "");
      f.className = "bl-outside";
      f.innerHTML = `<b class="text-[12px]">Not approved: the offer is withdrawn</b>
        <label class="bl-outside-note">Why <input name="note" type="text" required placeholder="e.g. Dates moved; sending a new offer" class="input text-xs py-1 w-full"></label>
        <button type="submit" class="bl-sum-btn">Withdraw the offer</button><button type="button" data-no-cancel class="text-[11.5px] text-black/50 hover:underline">Cancel</button>`;
      line.after(f);
      f.querySelector("[data-no-cancel]").addEventListener("click", () => f.remove());
      f.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        try {
          await api(`/offers/${oNo.getAttribute("data-offer-noapprove")}/not-approved`, { method: "POST", body: JSON.stringify({ note: new FormData(f).get("note") }) });
          await reload();
        } catch (err) { panelNote(container, "Couldn't save: " + (err?.message || "error")); }
      });
      return;
    }
    // 12/8 (owner): Change offer: confirm in place (no pop-up), then set it aside
    const oChange = e.target.closest("[data-offer-change]");
    if (oChange) {
      const line = oChange.closest(".bl-offer");
      if (!line || line.nextElementSibling?.matches("[data-change-form]")) return;
      const f = document.createElement("form");
      f.setAttribute("data-change-form", "");
      f.className = "bl-outside";
      f.innerHTML = `<b class="text-[12px]">Change this offer?</b>
        <span class="text-[12px] text-black/60">It's set aside and the crew stays on the job. Fix the dates or payments on this card, then send the revised offer: the crew accepts it again and you approve it again.</span>
        <button type="submit" class="bl-sum-btn">Change the offer</button><button type="button" data-ch-cancel class="text-[11.5px] text-black/50 hover:underline">Cancel</button>`;
      line.after(f);
      f.querySelector("[data-ch-cancel]").addEventListener("click", () => f.remove());
      f.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const b = f.querySelector("button[type=submit]"); b.disabled = true;
        try {
          await api(`/offers/${oChange.getAttribute("data-offer-change")}/change`, { method: "POST" });
          await reload();
        } catch (err) { b.disabled = false; panelNote(container, "Couldn't change the offer: " + (err?.message || "error")); }
      });
      return;
    }
    const oWithdraw = e.target.closest("[data-offer-withdraw]");
    if (oWithdraw) {
      try { await api(`/offers/${oWithdraw.getAttribute("data-offer-withdraw")}/withdraw`, { method: "POST" }); await reload(); }
      catch (err) { panelNote(container, "Withdraw failed: " + (err?.message || "error")); }
      return;
    }
    const xr = e.target.closest("[data-exp-revert],[data-exp-rebal],[data-exp-keep]");
    if (xr) {
      xr.disabled = true;
      let url;
      if (xr.dataset.expRevert) url = `/expenses/expense-installment/${xr.dataset.expRevert}/revert`;
      else {
        const [cat, q] = (xr.dataset.expRebal || xr.dataset.expKeep).split("|");
        url = `/expenses/project/${encodeURIComponent(entityId)}/category/${encodeURIComponent(cat)}/${xr.dataset.expRebal ? "rebalance" : "keep"}${q ? `?estimate_qbo_id=${encodeURIComponent(q)}` : ""}`;
      }
      try { await api(url, { method: "POST" }); await reload(); }
      catch (err) { xr.disabled = false; panelNote(container, "Couldn't save: " + (err?.message || "error")); }
      return;
    }
    const cc = e.target.closest("[data-crew-clear]");
    if (cc) {
      if (!confirm(`Clear all ${cc.dataset.open} open payment${cc.dataset.open === "1" ? "" : "s"} on this estimate's crew schedule? Paid ones stay. Refresh won't put them back; use "Build from dates" or "Add payment".`)) return;
      cc.disabled = true;
      try { await api(`/payments/schedule/${cc.dataset.crewClear}/clear`, { method: "POST" }); await reload(); }
      catch (err) { cc.disabled = false; panelNote(container, "Couldn't clear: " + (err?.message || "error")); }
      return;
    }
    const cb = e.target.closest("[data-crew-build]");
    if (cb) {
      if (cb.disabled) return;
      cb.disabled = true;
      try { await api(`/billing/project/${encodeURIComponent(entityId)}/estimate/${encodeURIComponent(cb.dataset.crewBuild)}/crew-schedule/build`, { method: "POST" }); await reload(); }
      catch (err) { cb.disabled = false; panelNote(container, "Couldn't build: " + (err?.message || "error")); }
      return;
    }
    // 2026-12-04 (#32): housing in the crew's payments (inline, no pop-up)
    const hzEdit = e.target.closest("[data-housing-edit]");
    if (hzEdit) {
      const box = hzEdit.closest("[data-housing-box]");
      const lb = Number(box.dataset.lb) || 0, hz = Number(box.dataset.hz) || 0;
      box.innerHTML = `<div class="flex flex-col gap-1.5 w-full">
        <b>Who pays for housing on this estimate?</b>
        <label class="flex items-center gap-2"><input type="radio" name="hz-${box.dataset.housingBox}" value="opi" ${hz ? "" : "checked"}> OPI books it (the usual way: the Lodging plan pays the hotel bills)</label>
        <label class="flex items-center gap-2 flex-wrap"><input type="radio" name="hz-${box.dataset.housingBox}" value="crew" ${hz ? "checked" : ""}> Included in the crew's payments:
          <input data-hz-amt type="text" inputmode="decimal" class="${EDIT_BASE} border-black/20 bg-white w-[7rem] text-right tabular-nums" value="${fmtNum(hz || lb)}">
          <span class="text-black/50">of the ${money(lb)} lodging budget</span></label>
        <span class="text-black/55">Included: the Lodging plan drops by this amount and a Housing column opens on the payments. Type each payment's housing there (the next payment you haven't typed takes the rest). The offer itemizes Labor / Housing / Total.</span>
        <span class="flex gap-1.5"><button type="button" class="bl-sum-btn" data-hz-save>Save</button><button type="button" class="bl-sum-btn" data-hz-cancel>Cancel</button></span></div>`;
      return;
    }
    if (e.target.closest("[data-hz-cancel]")) { await reload(); return; }
    const hzSave = e.target.closest("[data-hz-save]");
    if (hzSave) {
      const box = hzSave.closest("[data-housing-box]");
      const crew = box.querySelector('input[type=radio][value="crew"]').checked;
      let amount = null;
      if (crew) {
        try { amount = parseNumInput(box.querySelector("[data-hz-amt]").value); } catch (err) { panelNote(container, err.message); return; }
        if (!(amount > 0)) { panelNote(container, "Type the housing amount the crew is paid"); return; }
      }
      hzSave.disabled = true;
      try { await api(`/payments/schedule/${box.dataset.housingBox}/housing`, { method: "PUT", body: JSON.stringify({ amount }) }); await reload(); }
      catch (err) { hzSave.disabled = false; panelNote(container, "Couldn't save the housing: " + (err?.message || "error")); }
      return;
    }
    const rb = e.target.closest("[data-crew-rebal],[data-crew-keep]");
    if (rb) {
      const sid = rb.dataset.crewRebal || rb.dataset.crewKeep;
      rb.disabled = true;
      try { await api(`/payments/schedule/${sid}/${rb.dataset.crewRebal ? "rebalance" : "keep-total"}`, { method: "POST" }); await reload(); }
      catch (err) { rb.disabled = false; panelNote(container, "Couldn't save: " + (err?.message || "error")); }
      return;
    }
    const es = e.target.closest("[data-est-script],[data-est-send]");
    if (es) {
      const a = est.accepted.find((x) => String(x.qbo_id) === String(es.dataset.estScript || es.dataset.estSend));
      if (!a) return;
      const canSend = !!a.crew_id && (!a.offer || a.offer.status === "declined" || a.offer.status === "replaced");   // 12/8: revised offer
      openEstimateOfferModal({ entityId, a, project: p, crewLabel: crewName(a.crew_id) || "the crew", canSend, onSent: reload });
      return;
    }
    const eo = e.target.closest("[data-est-outside]");
    if (eo) {
      const line = eo.closest(".bl-offer");
      if (!line || line.nextElementSibling?.matches("[data-outside-form]")) return;
      const a = est.accepted.find((x) => String(x.qbo_id) === String(eo.dataset.estOutside));
      const f = document.createElement("form");
      f.setAttribute("data-outside-form", "");
      f.className = "bl-outside";
      const today = new Date(); const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
      f.innerHTML = `<b class="text-[12px]">Offer sent outside the app</b>
        <label>Sent <input name="sent" type="text" placeholder="mm/dd/yy" value="${mdy(iso)}" class="input text-xs py-1 w-[6rem]" required></label>
        <label>Accepted <input name="accepted" type="text" placeholder="mm/dd/yy (if it was)" class="input text-xs py-1 w-[8.5rem]"></label>
        <label>How <select name="via" class="input text-xs py-1"><option value="phone">Phone call</option><option value="email">Email</option><option value="text">Text</option><option value="in_person">In person</option><option value="other">Other</option></select></label>
        <label class="bl-outside-note">Note <input name="note" type="text" placeholder="Optional" class="input text-xs py-1 w-full"></label>
        <label class="bl-outside-file">Signed offer or email <input name="file" type="file" accept=".pdf,.png,.jpg,.jpeg,.heic,.doc,.docx,.xlsx,.eml,.msg" class="text-xs"></label>
        <button type="submit" class="bl-sum-btn">Record it</button><button type="button" data-outside-cancel class="text-[11.5px] text-black/50 hover:underline">Cancel</button>`;
      line.after(f);
      f.querySelector("[data-outside-cancel]").addEventListener("click", () => f.remove());
      f.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const fd = new FormData(f);
        let sent, acc;
        try { sent = parseDateInput(fd.get("sent")); acc = parseDateInput(fd.get("accepted")); }
        catch (err) { panelNote(container, err.message); return; }
        if (!sent) { panelNote(container, "When was it sent?"); return; }
        try {
          let proof = null;
          const file = fd.get("file");
          if (file && file.size) {
            const up = new FormData(); up.append("file", file);
            const u = await api(`/documents/project/${encodeURIComponent(entityId)}?folder=7_notes`, { method: "POST", body: up });
            proof = u && u.id ? u.id : null;
          }
          await api(`/offers/project/${encodeURIComponent(entityId)}/outside`, { method: "POST", body: JSON.stringify({ crew_id: Number(a.crew_id), labor_amount: Number(a.labor) || null, sent_date: sent, accepted_date: acc, estimate_qbo_id: a.qbo_id, via: fd.get("via"), note: String(fd.get("note") || "").trim() || null, proof_document_id: proof }) });
          panelNote(container, acc ? "Recorded: sent and accepted." : "Recorded as sent.");
          await reload();
        } catch (err) { panelNote(container, "Couldn't record it: " + (err?.message || "error")); }
      });
      return;
    }
    const cd = e.target.closest("[data-confirm-dates]");
    if (cd) {
      cd.disabled = true;
      try { await api(`/payments/schedule/${cd.getAttribute("data-confirm-dates")}/confirm-dates`, { method: "POST" }); await reload(); }
      catch (err) { cd.disabled = false; panelNote(container, "Couldn't confirm: " + (err?.message || "error")); }
      return;
    }
    const add = e.target.closest("[data-add]");
    const del = e.target.closest("[data-del]");
    if (add) {
      const kind = add.getAttribute("data-add"), sid = add.getAttribute("data-sid");
      const eq = add.getAttribute("data-eq");
      const url = { milestone: `/invoices/schedule/${sid}/milestone`, installment: `/payments/schedule/${sid}/installment`, item: `/expenses/project/${encodeURIComponent(entityId)}/item`, expinst: `/expenses/project/${encodeURIComponent(entityId)}/category/${encodeURIComponent(sid)}/installment${eq ? `?estimate_qbo_id=${encodeURIComponent(eq)}` : ""}` }[kind];
      if (!url) return;
      add.disabled = true;
      try { await api(url, { method: "POST", body: JSON.stringify({}) }); await reload(); }
      catch (err) { add.disabled = false; panelNote(container, "Add failed: " + (err?.message || "error")); }
    } else if (del) {
      const kind = del.getAttribute("data-del"), id = del.getAttribute("data-id");
      const url = { milestone: `/invoices/milestone/${id}`, installment: `/payments/installment/${id}`, item: `/expenses/item/${id}`, expinst: `/expenses/expense-installment/${id}` }[kind];
      if (!url) return;
      try { await api(url, { method: "DELETE" }); await reload(); }
      catch (err) { panelNote(container, "Delete failed: " + (err?.message || "error")); }
    }
  });
}

// ── invoice-terms editor (0058) ─────────────────────────────────────────────
// The "35 / 35 / 30 · net-30" pill opens this. Percent split = comma list that
// must sum to 100 (max 6 parts); net days ≥ 0. Apply PUTs the project terms —
// the backend re-seeds every estimate's schedule, keeping invoiced/paid
// milestones and redistributing the remaining value over the new split's
// remaining lines.
const TERM_PRESETS = [
  { p: [35, 35, 30], n: 30 },
  { p: [50, 50], n: 30 },
  { p: [20, 20, 60], n: 10 },
  { p: [100], n: 30 },
];

function parseTermPercents(s) {
  const parts = String(s || "").split(",").map((x) => x.trim()).filter((x) => x !== "");
  if (!parts.length || parts.length > 6) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => !isFinite(n) || n <= 0)) return null;
  const sum = nums.reduce((a, b) => a + b, 0);
  if (Math.abs(sum - 100) > 0.1) return null;
  return nums.map((n) => Math.round(n * 100) / 100);
}

function openTermsEditor(entityId, d, terms, container) {
  const est = d.estimates || { accepted: [] };
  const nScheds = est.accepted.filter((a) => a.schedule_id).length;
  // mirrors the backend lock rule: stored status sent/paid OR QBO burn-down
  // tier realized/committed (fully paid / fully invoiced)
  const nKept = est.accepted.reduce((s, a) =>
    s + (a.milestones || []).filter((m) => ["sent", "paid", "partial", "retainage"].includes(m.status)
      || ["realized", "committed", "retainage"].includes(m.tier) || m.qbo_invoice_id).length, 0);
  const overlay = document.createElement("div");
  overlay.className = "fixed inset-0 z-[100] bg-black/40 flex items-center justify-center p-4";
  overlay.style.zIndex = "100";   // above the Cash Flow project drawer
  overlay.innerHTML = `<div class="bg-white rounded-2xl shadow-xl w-full max-w-md p-5">
    <div class="text-base font-bold text-ink-900 mb-1">Invoice terms</div>
    <div class="text-[12px] text-black/55 mb-3">Percent split of each estimate's value + days to pay. Applying re-seeds the milestone schedules below; milestones already invoiced or paid are kept.</div>
    <div class="flex flex-wrap gap-1.5 mb-3">${TERM_PRESETS.map((pr, i) =>
      `<button data-preset="${i}" class="tp-preset">${pr.p.join(" / ")} · net-${pr.n}</button>`).join("")}</div>
    <label class="block text-[11px] font-bold uppercase tracking-wide text-black/45 mb-1">Percent split (comma list, sums to 100)</label>
    <input data-tp-pct type="text" value="${escapeHtml((terms.percents || []).join(", "))}" class="tp-input mb-3" placeholder="35, 35, 30">
    <label class="block text-[11px] font-bold uppercase tracking-wide text-black/45 mb-1">Net days</label>
    <input data-tp-net type="number" min="0" step="1" value="${terms.net_days != null ? terms.net_days : 30}" class="tp-input tp-input-sm">
    <div data-tp-err class="text-[11.5px] text-red-600 font-semibold mt-2 hidden"></div>
    <div class="mt-4 flex items-center justify-end gap-2">
      <button data-close class="rounded-lg bg-slate-100 text-slate-700 px-3 py-1.5 text-sm font-semibold hover:bg-slate-200">Cancel</button>
      <button data-apply class="btn-primary text-sm px-4 py-1.5">Apply to this project</button>
    </div></div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });
  overlay.querySelector("[data-close]").addEventListener("click", close);
  const pctEl = overlay.querySelector("[data-tp-pct]");
  const netEl = overlay.querySelector("[data-tp-net]");
  const errEl = overlay.querySelector("[data-tp-err]");
  overlay.querySelectorAll("[data-preset]").forEach((b) => b.addEventListener("click", () => {
    const pr = TERM_PRESETS[Number(b.getAttribute("data-preset"))];
    pctEl.value = pr.p.join(", ");
    netEl.value = pr.n;
    errEl.classList.add("hidden");
  }));
  overlay.querySelector("[data-apply]").addEventListener("click", async (e) => {
    const percents = parseTermPercents(pctEl.value);
    const netDays = Number(netEl.value);
    let err = null;
    if (!percents) err = "Percent split must be 1–6 positive numbers that sum to 100 (±0.1).";
    else if (!Number.isInteger(netDays) || netDays < 0 || netDays > 365) err = "Net days must be a whole number between 0 and 365.";
    if (err) { errEl.textContent = err; errEl.classList.remove("hidden"); return; }
    if (!confirm(`Apply ${percents.join("/")} net-${netDays} to this project?\n\nRe-seed ${nScheds} schedule${nScheds === 1 ? "" : "s"}; ${nKept} invoiced/paid milestone${nKept === 1 ? "" : "s"} kept. Other milestone rows (including hand-edits) are rebuilt on the new split.`)) return;
    const btn = e.currentTarget;
    btn.disabled = true; btn.textContent = "Applying…";
    try {
      const fresh = await api(`/billing/project/${encodeURIComponent(entityId)}/terms`,
        { method: "PUT", body: JSON.stringify({ percents, net_days: netDays }) });
      close();
      render(container, entityId, fresh);
    } catch (err2) {
      btn.disabled = false; btn.textContent = "Apply to this project";
      errEl.textContent = "Save failed: " + (err2?.message || "error");
      errEl.classList.remove("hidden");
    }
  });
}

// ── multi-crew split editor (item #3) ──────────────────────────────────────
// Rows of company select + pct; 2+ companies, pcts sum to 100. Save POSTs the
// allocation list (server re-validates: parents only, sum 100 ±0.1); the
// header crew becomes the FIRST allocation's company. "Revert to single"
// posts an empty list — back to today's single-crew behavior.
// 2026-12-04 (#36): opened from Project Setup's Crew card (the crew is picked
// there); onSaved gets the fresh billing bundle.
export function openCrewSplitEditor(entityId, estimateQboId, crews, existing, onSaved) {
  const companies = (crews || []).filter((c) => c.is_company);
  const fmtPct = (p) => (Number(p) === Math.round(Number(p)) ? String(Math.round(Number(p))) : String(Math.round(Number(p) * 100) / 100));
  let rows = (existing && existing.length >= 2)
    ? existing.map((a) => ({ company_crew_id: a.company_crew_id, pct: a.pct }))
    : (() => {   // start from the estimate's current crew when there is one
        const first = (existing && existing[0] && existing[0].company_crew_id) || (companies[0] ? companies[0].id : "");
        const other = companies.find((c) => String(c.id) !== String(first));
        return [{ company_crew_id: first, pct: 50 }, { company_crew_id: other ? other.id : "", pct: 50 }];
      })();
  const overlay = document.createElement("div");
  overlay.className = "fixed inset-0 z-[100] bg-black/40 flex items-center justify-center p-4";
  overlay.style.zIndex = "100";   // above the Cash Flow project drawer
  overlay.innerHTML = `<div class="bg-white rounded-2xl shadow-xl w-full max-w-md p-5">
    <div class="text-base font-bold text-ink-900 mb-1">Split crew payments — estimate ${escapeHtml(estimateQboId)}</div>
    <div class="text-[12px] text-black/55 mb-3">One payment schedule (same dates); each installment's amount is divided across the companies by these percentages. The first company becomes the estimate's primary crew.</div>
    <div data-split-rows></div>
    <button data-split-add class="text-[12px] font-semibold text-blue-600 hover:underline mt-1">+ Add company</button>
    <div data-split-sum class="text-[12px] font-semibold mt-2"></div>
    <div data-split-err class="text-[11.5px] text-red-600 font-semibold mt-1 hidden"></div>
    <div class="mt-4 flex items-center justify-end gap-2 flex-wrap">
      ${existing && existing.length >= 2 ? `<button data-split-revert class="mr-auto text-[12px] font-semibold text-black/45 hover:text-red-600 hover:underline">Revert to single crew</button>` : ""}
      <button data-close class="rounded-lg bg-slate-100 text-slate-700 px-3 py-1.5 text-sm font-semibold hover:bg-slate-200">Cancel</button>
      <button data-split-save class="btn-primary text-sm px-4 py-1.5">Save split</button>
    </div></div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });
  overlay.querySelector("[data-close]").addEventListener("click", close);
  const rowsEl = overlay.querySelector("[data-split-rows]");
  const sumEl = overlay.querySelector("[data-split-sum]");
  const errEl = overlay.querySelector("[data-split-err]");
  const drawSum = () => {
    const sum = rows.reduce((s, r) => s + (Number(r.pct) || 0), 0);
    const ok = Math.abs(sum - 100) <= 0.1;
    sumEl.innerHTML = `Total: <span class="tabular-nums ${ok ? "text-emerald-700" : "text-amber-700"}">${fmtPct(sum)}%</span>${ok ? " ✓" : " — must sum to 100"}`;
  };
  const draw = () => {
    rowsEl.innerHTML = rows.map((r, i) => `
      <div class="flex items-center gap-2 py-1.5 border-b border-black/[0.06]">
        <select data-split-co="${i}" class="flex-1 min-w-0 text-[12.5px] border border-black/15 rounded px-1.5 py-1 bg-white text-ink-900">
          ${companies.map((c) => `<option value="${c.id}" ${String(c.id) === String(r.company_crew_id) ? "selected" : ""}>${escapeHtml(c.label || c.name)}</option>`).join("")}
        </select>
        <input data-split-pct="${i}" type="number" min="0.01" max="100" step="0.01" value="${r.pct}" style="width:5.5rem" class="text-right tabular-nums text-[12.5px] border border-black/15 rounded px-1.5 py-1 bg-white text-ink-900">
        <span class="text-black/40 text-[11px]">%</span>
        <button data-split-del="${i}" class="text-black/25 hover:text-red-600 text-[13px]" title="Remove">✕</button>
      </div>`).join("");
    drawSum();
    rowsEl.querySelectorAll("[data-split-co]").forEach((el) => el.addEventListener("change", () => { rows[Number(el.getAttribute("data-split-co"))].company_crew_id = Number(el.value); }));
    rowsEl.querySelectorAll("[data-split-pct]").forEach((el) => el.addEventListener("input", () => { rows[Number(el.getAttribute("data-split-pct"))].pct = el.value === "" ? 0 : Number(el.value); drawSum(); }));
    rowsEl.querySelectorAll("[data-split-del]").forEach((el) => el.addEventListener("click", () => { rows.splice(Number(el.getAttribute("data-split-del")), 1); draw(); }));
  };
  draw();
  overlay.querySelector("[data-split-add]").addEventListener("click", () => {
    const used = new Set(rows.map((r) => String(r.company_crew_id)));
    const next = companies.find((c) => !used.has(String(c.id)));
    rows.push({ company_crew_id: next ? next.id : (companies[0] ? companies[0].id : ""), pct: 0 });
    draw();
  });
  const postSplit = async (allocations, btn, busyLabel) => {
    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = busyLabel;
    try {
      const fresh = await api(`/billing/project/${encodeURIComponent(entityId)}/estimate/${encodeURIComponent(estimateQboId)}/crew-split`,
        { method: "POST", body: JSON.stringify({ allocations }) });
      close();
      if (onSaved) onSaved(fresh);
    } catch (err) {
      btn.disabled = false; btn.textContent = orig;
      errEl.textContent = "Save failed: " + (err?.message || "error");
      errEl.classList.remove("hidden");
    }
  };
  overlay.querySelector("[data-split-save]").addEventListener("click", (e) => {
    const sum = rows.reduce((s, r) => s + (Number(r.pct) || 0), 0);
    let err = null;
    if (rows.length < 2) err = "A split needs at least 2 companies (use Revert to go back to one crew).";
    else if (rows.some((r) => !r.company_crew_id)) err = "Pick a company on every row.";
    else if (new Set(rows.map((r) => String(r.company_crew_id))).size !== rows.length) err = "Each company may appear only once.";
    else if (rows.some((r) => !(Number(r.pct) > 0))) err = "Every percentage must be greater than 0.";
    else if (Math.abs(sum - 100) > 0.1) err = `Percentages must sum to 100 (currently ${fmtPct(sum)}).`;
    if (err) { errEl.textContent = err; errEl.classList.remove("hidden"); return; }
    errEl.classList.add("hidden");
    postSplit(rows.map((r) => ({ company_crew_id: Number(r.company_crew_id), pct: Number(r.pct) })), e.currentTarget, "Saving…");
  });
  overlay.querySelector("[data-split-revert]")?.addEventListener("click", (e) => {
    postSplit([], e.currentTarget, "Reverting…");
  });
}

// Scripted rollup crew offer — estimates + labor + total + payment schedule,
// ready to copy/email. Built from one crew rollup group.
// Parse "6467 - TVH - Olathe, KS" -> { company: "TVH", location: "Olathe, KS" }.
// OPI project display names are "<num> - <company> - <city, ST>".
function parseProjectName(name) {
  const parts = String(name || "").split(" - ");
  if (parts.length >= 3 && /^\d+$/.test(parts[0].trim()))
    return { company: parts[1].trim(), location: parts.slice(2).join(" - ").trim() };
  if (parts.length === 2) return { company: parts[0].trim(), location: parts[1].trim() };
  return { company: String(name || "").trim(), location: "" };
}

const DOW = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
function longDate(iso) {
  if (!iso) return "";
  const d = new Date(iso.slice(0, 10) + "T00:00:00");
  return `${d.getMonth() + 1}/${d.getDate()}`;
}
function dowOf(iso) {
  if (!iso) return "";
  return DOW[new Date(iso.slice(0, 10) + "T00:00:00").getDay()];
}

// 2026-11-22 (owner): who QuickBooks paid vs the app's paid crew vs the crews on
// the Job Schedule sheet (backend app/crewcheck.py), called out when they differ.
function crewCheckBanner(cc) {
  if (!cc || !(cc.diffs || []).length) return "";
  const list = (xs) => (xs && xs.length ? xs.map(escapeHtml).join(", ") : "none");
  const paid = (cc.paid || []).map((x) => `${escapeHtml(x.name)} ${money(x.amount)}`).join(", ") || "nothing yet";
  return `<div class="mx-1 mb-2 rounded-lg border border-amber-200 bg-amber-50 text-amber-900 px-3 py-2 text-[12px]">
      <div class="font-bold">Crew paid differs</div>
      <ul class="list-disc pl-4 mt-1 space-y-0.5">${cc.diffs.map((x) => `<li>${escapeHtml(x.text)}</li>`).join("")}</ul>
      <div class="mt-1.5 text-[11.5px] text-amber-900/80">QuickBooks paid: ${paid} · App's paid crew: ${list(cc.app_paid)} · On site in the app: ${list(cc.onsite)} · Job Schedule: ${cc.on_sheet ? list(cc.sheet) : "job not on the synced tabs"}</div>
      <div class="mt-1 text-[11.5px] text-amber-900/80">If QuickBooks shows the right crew, set it under Crew assignment per estimate below (crew payments follow it). If the Job Schedule is wrong, let whoever keeps the sheet know. A crew that helped on part of the job can be split across crews.</div>
    </div>`;
}

// 2026-11-19 (owner): the offer is per estimate, and its payment schedule is a
// grid like OPI's Drive Payment Schedule, so it pastes into Outlook as a table.
// 12/8 (owner, #45 follow-up): a daily-rate payment's basis, "3 days × $1,400"
// (+ housing). Days = the payment's labor ÷ the rate, to the half day; "about N
// days" when it doesn't divide evenly. Same rule in offers/docs.py daily_basis.
export function dailyBasis(amount, housing, rate) {
  const m2 = (n) => "$" + (Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).replace(/\.00$/, "");
  const hz = Number(housing) || 0, r = Number(rate) || 0;
  if (!r) return "";
  const d = ((Number(amount) || 0) - hz) / r, half = Math.round(d * 2) / 2;
  const n = `${half}`;
  return `${Math.abs(d - half) < 0.01 ? "" : "about "}${n} day${half === 1 ? "" : "s"} × ${m2(r)}${hz ? ` + ${m2(hz)} housing` : ""}`;
}

function estimateOffer(a, project, crewLabel) {
  const num = (String(project?.name || "").match(/^\s*(\d+)\s*-/) || [])[1] || "";
  const { company, location } = parseProjectName(project?.name);
  const insts = (a.crew_installments || []).filter((i) => i.pay_date).slice().sort((x, y) => String(x.pay_date).localeCompare(String(y.pay_date)));
  const lead = Number(a.crew_invoice_lead_days ?? 7);
  const sendOf = (i) => i.send_invoice_date || addDaysIso(i.pay_date, -lead);
  const total = insts.reduce((t, i) => t + (Number(i.amount) || 0), 0);
  const paid = insts.filter((i) => i.status === "paid").reduce((t, i) => t + (Number(i.amount) || 0), 0);
  // 2026-12-04 (#32): housing paid inside the crew's payments: the offer shows
  // Labor / Housing / Total per payment; "labor" here is the contract value.
  const hz = Number(a.crew_housing) || 0;
  const labor = (Number(a.labor) + hz) || total;
  // 2026-12-03 (#21): the estimate's own package dates (a change order's, not
  // the project's); a package with no dates yet shows TBD.
  const start = a.est_start || null;
  const end = a.est_end || null;
  const md = (iso) => { if (!iso) return "TBD"; const [y, m, d] = String(iso).slice(0, 10).split("-"); return `${Number(m)}/${Number(d)}/${y}`; };
  const m2 = (n) => "$" + (Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const scope = (a.offer_scope || "").trim() || "[Add the Installation (Labor) scope from the estimate]";
  // 2026-12-03 (#28): a daily-rate estimate says so instead of "lump sum".
  // 12/8 (owner #45): a daily-rate offer shows the rate, the estimated dates and
  // days, and NO total: the crew is paid for the days actually worked, so the
  // payment table gives the dates and "days worked × rate" instead of amounts.
  const dr = a.offer_daily;
  const drDays = dr ? `${dr.days} day${Number(dr.days) === 1 ? "" : "s"}` : "";
  const head = `${company}${location ? ": " + location : ""}${start ? " - " + dowOf(start) + " " + longDate(start) : " - start TBD"} - `
    + (dr ? `daily rate ${m2(dr.rate)}/day, estimated ${drDays}${hz ? ` + ${money(hz)} housing` : ""}`
      : `${money(labor)}${hz ? ` (${money(labor - hz)} labor + ${money(hz)} housing)` : ""}`)
    + `${a.doc ? ` (estimate #${a.doc})` : ""}`;
  // 12/8 (owner): after "Change offer", the new email is the revised offer
  const was = a.offer && a.offer.status === "replaced" ? a.offer : null;
  const revLine = was ? `REVISED OFFER: this offer replaces the offer you accepted${was.responded_at ? ` on ${md(was.responded_at)}` : ""}. Please review the changes and accept it again in the crew portal.` : "";
  // 12/8 (#46): an offer on a change order the customer hasn't approved yet
  const condLine = a.conditional ? `CONDITIONAL OFFER: This work depends on the customer approving change order #${a.conditional.doc || a.conditional.co_number || ""}. We'll confirm before you start.` : "";
  const intro = [
    "Please see the official offer below. The Payment Schedule below shows you when to send an invoice for payment and when it's expected to pay. This is subject to change.",
    "",
    "Offer is based on a 5 man crew, working 7am-7pm",
    dr ? `Offer is based on a daily rate of ${m2(dr.rate)}/day for an estimated ${drDays} (${md(start)} to ${md(end)}). You are paid for the days actually worked: if the job takes fewer or more days, the payments change with it.`
      : "Offer is based on a lump sum",
    hz ? `The payments include ${m2(hz)} for housing: the crew books and pays for its own housing. Each payment shows its labor and housing parts.` : "",
    "",
    "Please note we will need your daily updates submitted to the designated PM no later than 5pm each day.",
    "Work outside of the scope below needs to be approved/reported to the PM before work is performed.",
    "Delays, changes or issues related to the customer or equipment needs to be reported to the PM ASAP.",
  ];
  // plain text (pastes anywhere)
  const L = [...(condLine ? [condLine, ""] : []), ...(revLine ? [revLine, ""] : []), ...intro.filter((x, k) => k !== 4 || x), "", head, "", "Scope of work:", scope, "", "Payment Schedule:"];
  L.push(`  Project: ${company}${num ? " #" + num : ""}   Start ${md(start)}   End ${md(end)}`);
  // 12/8 (owner): each payment's ESTIMATED amount with its basis (no offer total):
  // "Est. $4,200 · 3 days × $1,400 (paid for days actually worked)"
  const drAmt = (i) => `Est. ${money(i.amount)} · ${dailyBasis(i.amount, i.housing, dr.rate)} (paid for days actually worked)`;
  if (dr) {
    L.push(`  Daily rate ${m2(dr.rate)}/day   Estimated ${drDays}${hz ? `   Housing ${m2(hz)}` : ""}   Paid for the days actually worked`);
    L.push("  #   Payment date   Amount                                Send invoice   Comments");
    insts.forEach((i, k) => L.push(`  ${String(k + 1).padEnd(3)} ${md(i.pay_date).padEnd(14)} ${drAmt(i).padEnd(37)} ${md(sendOf(i)).padEnd(14)} ${i.note || ""}`));
  } else L.push(`  Contract value ${m2(labor)}${hz ? ` (labor ${m2(labor - hz)} + housing ${m2(hz)})` : ""}   Paid to date ${m2(paid)}   Remaining ${m2(labor - paid)}`);
  if (dr) { /* rows above */ } else if (hz) {
    L.push("  #   Payment date   Labor           Housing         Total           Send invoice   Comments");
    insts.forEach((i, k) => L.push(`  ${String(k + 1).padEnd(3)} ${md(i.pay_date).padEnd(14)} ${m2(i.labor ?? i.amount).padEnd(15)} ${m2(i.housing || 0).padEnd(15)} ${m2(i.amount).padEnd(15)} ${md(sendOf(i)).padEnd(14)} ${i.note || ""}`));
    L.push(`      Total          ${m2(total - hz).padEnd(15)} ${m2(hz).padEnd(15)} ${m2(total)}`);
  } else {
    L.push("  #   Payment date   Amount          Send invoice   Comments");
    insts.forEach((i, k) => L.push(`  ${String(k + 1).padEnd(3)} ${md(i.pay_date).padEnd(14)} ${m2(i.amount).padEnd(15)} ${md(sendOf(i)).padEnd(14)} ${i.note || ""}`));
    L.push(`      Total          ${m2(total)}`);
  }
  const text = L.join("\n");
  // HTML (inline styles: Outlook keeps them)
  const B = "border:1px solid #BFBFBF;padding:4px 8px;";
  const H = `${B}background:#A9C4EB;font-weight:bold;text-align:center;`;
  const C = `${B}text-align:center;`;
  const esc = escapeHtml;
  const info = dr
    ? [[["Project Name", company], ["Daily Rate", `${m2(dr.rate)}/day`]], [["Project Number", num], ["Estimated Days", String(dr.days)]],
      [["Project Start Date", md(start)], hz ? ["Housing", m2(hz)] : ["", ""]], [["Estimated End Date", md(end)], ["Paid", "for the days worked"]]]
    : hz
    ? [[["Project Name", company], ["Labor", m2(labor - hz)]], [["Project Number", num], ["Housing", m2(hz)]],
      [["Project Start Date", md(start)], ["Contract Value", m2(labor)]], [["Estimated End Date", md(end)], ["Paid to Date", m2(paid)]],
      [["", ""], ["Remaining Value", m2(labor - paid)]]]
    : [[["Project Name", company], ["Contract Value", m2(labor)]], [["Project Number", num], ["Paid to Date", m2(paid)]],
      [["Project Start Date", md(start)], ["Remaining Value", m2(labor - paid)]], [["Estimated End Date", md(end)], ["", ""]]];
  const nc = hz && !dr ? 7 : 6;
  const hzSum = (f) => insts.reduce((t, i) => t + (Number(f(i)) || 0), 0);
  const grid = `<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-family:Calibri,Arial,sans-serif;font-size:10.5pt;">
    <tr><td colspan="${nc}" style="${H}">Estimated Contract Payment Schedule</td></tr>
    ${info.map(([[k1, v1], [k2, v2]]) => `<tr><td style="${B}">${esc(k1)}</td><td style="${C}">${esc(String(v1 || ""))}</td><td style="${B}"></td><td style="${B}"></td>${nc === 7 ? `<td style="${B}"></td>` : ""}<td style="${B}">${esc(k2)}</td><td style="${B}text-align:right;">${esc(v2)}</td></tr>`).join("")}
    <tr><td colspan="${nc}" style="${B}height:8px;"></td></tr>
    ${dr
      ? `<tr><td style="${H}">Payment Number</td><td style="${H}">Payment Date</td><td style="${H}">Payment Amount</td><td style="${H}">Send Invoice Date</td><td style="${H}">Comments</td><td style="${H}"></td></tr>
    ${insts.map((i, k) => `<tr><td style="${C}">${k + 1}</td><td style="${C}">${md(i.pay_date)}</td><td style="${C}">${esc(drAmt(i).replace(" x ", " × "))}</td><td style="${C}">${md(sendOf(i))}</td><td style="${C}">${esc(i.note || "")}</td><td style="${B}"></td></tr>`).join("")}
    <tr><td colspan="${nc}" style="${C}font-style:italic;">Each payment is for the days actually worked at ${m2(dr.rate)}/day.</td></tr>`
      : hz
      ? `<tr><td style="${H}">Payment Number</td><td style="${H}">Payment Date</td><td style="${H}">Labor</td><td style="${H}">Housing</td><td style="${H}">Payment Amount</td><td style="${H}">Send Invoice Date</td><td style="${H}">Comments</td></tr>
    ${insts.map((i, k) => `<tr><td style="${C}">${k + 1}</td><td style="${C}">${md(i.pay_date)}</td><td style="${C}">${m2(i.labor ?? i.amount)}</td><td style="${C}">${m2(i.housing || 0)}</td><td style="${C}">${m2(i.amount)}</td><td style="${C}">${md(sendOf(i))}</td><td style="${C}">${esc(i.note || "")}</td></tr>`).join("")}
    <tr><td style="${B}"></td><td style="${C}font-weight:bold;">Total</td><td style="${C}font-weight:bold;">${m2(hzSum((i) => i.labor ?? i.amount))}</td><td style="${C}font-weight:bold;">${m2(hzSum((i) => i.housing))}</td><td style="${C}font-weight:bold;">${m2(total)}</td><td style="${B}"></td><td style="${B}"></td></tr>`
      : `<tr><td style="${H}">Payment Number</td><td style="${H}">Payment Date</td><td style="${H}">Payment Amount</td><td style="${H}">Send Invoice Date</td><td style="${H}">Comments</td><td style="${H}"></td></tr>
    ${insts.map((i, k) => `<tr><td style="${C}">${k + 1}</td><td style="${C}">${md(i.pay_date)}</td><td style="${C}">${m2(i.amount)}</td><td style="${C}">${md(sendOf(i))}</td><td style="${C}">${esc(i.note || "")}</td><td style="${B}"></td></tr>`).join("")}
    <tr><td style="${B}"></td><td style="${C}font-weight:bold;">Total</td><td style="${C}font-weight:bold;">${m2(total)}</td><td style="${B}"></td><td style="${B}"></td><td style="${B}"></td></tr>`}
  </table>`;
  const P = (t) => `<p style="margin:0 0 10px 0;">${t}</p>`;
  const html = `<div style="font-family:Calibri,Arial,sans-serif;font-size:11pt;color:#111;">
    ${condLine ? P(`<b style="color:#b45309;">${esc(condLine)}</b>`) : ""}${revLine ? P(`<b style="color:#b45309;">${esc(revLine)}</b>`) : ""}${P(esc(intro[0]))}${P(`${esc(intro[2])}<br>${esc(intro[3])}${intro[4] ? `<br>${esc(intro[4])}` : ""}`)}${P(`${esc(intro[6])}<br>${esc(intro[7])}<br>${esc(intro[8])}`)}
    ${P(`<b>${esc(head)}</b>`)}
    ${P(`<b>Scope of work:</b><br>${esc(scope).replace(/\n/g, "<br>")}`)}
    ${P("<b>Payment Schedule:</b>")}<div data-grid contenteditable="false">${grid}</div></div>`;
  return { text, html, grid, labor, crewLabel };
}

// 2026-12-03 (owner): the payment grid in the email is drawn from the job's crew
// payment schedule, so the email, the Payment Schedule .xlsx saved in 7 Notes,
// the crew pay rows and Cash Flow all show the same payments.
// 2026-12-04 (owner #40): the payments and housing are changed on the
// estimate's crew card (the schedule), not in this window. The wording of the
// email stays freely editable.
// the offer email's subject, the same as the copy saved in 7 Notes
function offerSubject(a, project) {
  const revised = a.offer && a.offer.status === "replaced";   // 12/8: after "Change offer"
  return `${a.conditional ? "Conditional job offer" : revised ? "Revised job offer" : "Job offer"}: ${project?.name || ""}${a.doc ? ` #${a.doc}` : ""}`.trim();
}

// An Outlook draft (.eml, X-Unsent: 1) of the offer: HTML body with the payment table
// plus a plain-text copy. Outlook opens it as a new email ready to send.
function offerDraftEml(to, subject, html, text) {
  const b64 = (v) => btoa(unescape(encodeURIComponent(v || ""))).replace(/.{76}/g, "$&\r\n");
  const bd = "=_opi_offer_" + Math.random().toString(36).slice(2);
  return [
    "X-Unsent: 1",
    ...(to ? [`To: ${to.replace(/[\r\n]+/g, " ")}`] : []),
    `Subject: =?UTF-8?B?${btoa(unescape(encodeURIComponent(subject || "")))}?=`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${bd}"`,
    "",
    `--${bd}`, "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", b64(text),
    `--${bd}`, "Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: base64", "",
    b64(`<!doctype html><html><head><meta charset="utf-8"></head><body>${html}</body></html>`),
    `--${bd}--`, "",
  ].join("\r\n");
}

// modes (12/9, owner): the schedule panel's one "Send offer" button opens this, and
// how the offer goes out is picked here: in the app (the crew portal), emailed from
// Outlook, or already sent outside the app (recorded with its dates and proof).
// Same endpoints as before: /offers/project/{id} and /offers/project/{id}/outside.
export function openEstimateOfferModal({ entityId, a, project, crewLabel, canSend, onSent, modes = false }) {
  const cur = a;
  let changed = false, changedKind, mode = "app";
  const off = estimateOffer(cur, project, crewLabel);
  const n = (cur.crew_installments || []).length;
  const hzLeft = Math.round(((Number(cur.crew_housing) || 0) - (Number(cur.crew_housing_placed) || 0)) * 100) / 100;   // #39
  const pick = !!(modes && canSend);
  const HOW = {
    app: `The crew boss reads the offer in the crew portal and accepts it there. Edit the wording below if you like, then press <b>Send offer</b>: it records the offer and saves it with the payment schedule in the job's 7 Notes folder.`,
    email: `Edit the wording below if you like, then <b>Open in Outlook</b>: it downloads the email, and opening it starts a new email to the crew boss in Outlook with the payment table, ready to send. Send it there, then come back and press <b>Mark offer as sent</b> to record the offer and save the email and the payment schedule in the job's 7 Notes folder. The crew boss can also read it in the crew portal.`,
    outside: `Already sent it another way (a call, a text, an email from your phone)? Say when it went out and, if the crew already accepted, when and how. Attach the signed offer or the email if you have it: it goes in the job's 7 Notes folder.`,
  };
  const today = (() => { const t = new Date(); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`; })();
  const overlay = document.createElement("div");
  overlay.className = "fixed inset-0 z-[100] bg-black/40 flex items-center justify-center p-4";
  overlay.style.zIndex = "100";
  overlay.innerHTML = `<div class="bg-white rounded-2xl shadow-xl w-full max-w-3xl p-5 flex flex-col" style="max-height:94vh">
    <div class="text-base font-bold text-ink-900">${a.conditional ? "Conditional crew offer · pending change order" : a.offer && a.offer.status === "replaced" ? "Revised crew offer" : "Crew offer"} · ${a.conditional ? "" : "estimate "}#${escapeHtml(a.doc || "")} · ${escapeHtml(crewLabel)}</div>
    ${pick ? `<div class="flex flex-wrap items-center gap-2 mt-2 mb-2"><span class="text-[12px] font-bold text-black/60">How does it go out?</span>
      <style>.bl-ofm-seg{display:inline-flex;flex-wrap:wrap;gap:3px;background:#f1f5f9;border-radius:10px;padding:3px}.bl-ofm-seg button{font-size:12.5px;font-weight:700;border:0;border-radius:8px;padding:5px 11px;background:transparent;color:#334155;cursor:pointer}.bl-ofm-seg button[aria-selected="true"]{background:#111827;color:#fff}</style>
      <div class="bl-ofm-seg" role="tablist" aria-label="How the offer goes out">
        <button type="button" role="tab" data-mode="app" aria-selected="true">In the app (crew portal)</button>
        <button type="button" role="tab" data-mode="email" aria-selected="false">Email it (Outlook)</button>
        <button type="button" role="tab" data-mode="outside" aria-selected="false">Sent outside the app</button></div></div>` : ""}
    <div class="text-[12px] text-black/50 mb-2" data-howto>${pick ? HOW.app : `Edit the wording below if you like, then <b>Open in Outlook</b>: it downloads the email, and opening it starts a new email to the crew boss in Outlook with the payment table, ready to send. Send it there, then come back and press <b>${canSend ? "Mark offer as sent" : "Mark as emailed"}</b> to ${canSend ? "record the offer and save" : "save"} the email${canSend ? " and the payment schedule" : ""} in the job's 7 Notes folder. The crew boss can also read it in the crew portal.`}</div>
    <div class="bl-ofm-f" data-emailf${pick ? ' style="display:none"' : ""}><label><span>To</span><input class="input text-sm" data-f="to" placeholder="crew boss email"></label>
      <label><span>Subject</span><input class="input text-sm" data-f="subject" value="${escapeHtml(offerSubject(a, project))}"></label></div>
    ${pick ? `<div class="bl-ofm-f" data-outf style="display:none;grid-template-columns:repeat(4,minmax(0,1fr))">
      <label><span>Sent</span><input type="date" class="input text-sm" data-o="sent" value="${today}"></label>
      <label><span>Accepted (if it was)</span><input type="date" class="input text-sm" data-o="accepted"></label>
      <label><span>How</span><select class="input text-sm" data-o="via"><option value="phone">Phone call</option><option value="email">Email</option><option value="text">Text</option><option value="in_person">In person</option><option value="other">Other</option></select></label>
      <label><span>Note</span><input class="input text-sm" data-o="note" placeholder="e.g. sent from Ashley's email"></label>
      <label style="grid-column:1/-1"><span>Signed offer or email (optional)</span><input type="file" class="text-sm" data-o="file" accept=".pdf,.png,.jpg,.jpeg,.heic,.doc,.docx,.xlsx,.eml,.msg"></label></div>` : ""}
    <div data-sched-note class="rounded-lg border border-black/10 bg-slate-50 px-3 py-2 mb-2 text-[12px] text-black/65">${cur.plan_id
      ? `The customer hasn't approved this change order yet, so the offer says it depends on that approval. The payment schedule in the email is the change order's tentative plan (${n} payment${n === 1 ? "" : "s"}). To change it, close this and edit the plan under <b>Pending: not approved yet</b>, then open the offer again. The crew goes on the job when the change order is approved.`
      : cur.crew_schedule_id
      ? `The payment schedule in the email is the estimate's crew payment schedule (${n} payment${n === 1 ? "" : "s"}). To change the payments or the housing, close this and edit them on the estimate's crew card, then open the offer again.${hzLeft > 0.5 ? ` <b class="text-amber-700">${money(hzLeft)} of the ${money(cur.crew_housing)} housing isn't on the payments yet: type it in the Housing column first.</b>` : ""}`
      : `This estimate has no crew payment schedule yet. Close this, use <b>Build from dates</b> on the estimate's crew card (it needs the estimate's dates), then open the offer again.`}</div>
    <div data-preview contenteditable="true" class="rounded-xl border border-black/15 p-4 overflow-auto bg-white text-ink-900" style="flex:1 1 auto;min-height:200px">${off.html}</div>
    <div class="mt-3 flex items-center justify-end gap-2 flex-wrap"><span data-msg class="text-xs font-semibold text-emerald-700 mr-auto"></span>
      <button data-close class="rounded-lg bg-slate-100 text-slate-700 px-3 py-1.5 text-sm font-semibold hover:bg-slate-200">Close</button>
      <button data-copy class="rounded-lg border border-blue-600 text-blue-700 px-3 py-1.5 text-sm font-semibold hover:bg-blue-50"${pick ? ' style="display:none"' : ""}>Copy for email</button>
      <button data-mail class="rounded-lg border border-blue-600 bg-blue-600 text-white px-3 py-1.5 text-sm font-semibold hover:bg-blue-700" title="Downloads the email as an Outlook draft: open it and it starts in Outlook with the payment table"${pick ? ' style="display:none"' : ""}>Open in Outlook</button>
      ${canSend ? `<button data-send class="btn-primary text-sm px-4 py-1.5">${pick ? "Send offer" : "Mark offer as sent"}</button>`
        : (cur.offer && cur.offer.id && ["sent", "crew_accepted", "accepted"].includes(cur.offer.status) ? `<button data-emailed class="btn-primary text-sm px-4 py-1.5">Mark as emailed</button>` : "")}
      ${pick ? `<button data-outside class="btn-primary text-sm px-4 py-1.5" style="display:none">Record it</button>` : ""}</div></div>`;
  document.body.appendChild(overlay);
  const pv = overlay.querySelector("[data-preview]");
  const msg = overlay.querySelector("[data-msg]");
  const close = () => { overlay.remove(); if (changed && onSent) onSent(changedKind); };
  if (pick) {
    const q = (s) => overlay.querySelector(s);
    overlay.querySelectorAll("[data-mode]").forEach((t) => t.addEventListener("click", () => {
      const m = t.dataset.mode; mode = m;
      overlay.querySelectorAll("[data-mode]").forEach((x) => x.setAttribute("aria-selected", String(x === t)));
      q("[data-howto]").innerHTML = HOW[m];
      const vis = (s2, on) => { const el = q(s2); if (el) el.style.display = on ? "" : "none"; };
      vis("[data-emailf]", m === "email"); vis("[data-outf]", m === "outside");
      vis("[data-copy]", m === "email"); vis("[data-mail]", m === "email");
      vis("[data-send]", m !== "outside"); vis("[data-outside]", m === "outside");
      q("[data-send]").textContent = m === "email" ? "Mark offer as sent" : "Send offer";
      pv.style.display = m === "outside" ? "none" : "";
      msg.textContent = "";
    }));
    q("[data-outside]").addEventListener("click", async (e) => {
      const b = e.currentTarget, o = (k) => q(`[data-o="${k}"]`);
      const sent = o("sent").value, acc = o("accepted").value || null;
      if (!sent) { say("When was it sent?", true); return; }
      b.disabled = true; say("Saving…");
      try {
        let proof = null;
        const file = o("file").files && o("file").files[0];
        if (file) {
          const up = new FormData(); up.append("file", file);
          const u = await api(`/documents/project/${encodeURIComponent(entityId)}?folder=7_notes`, { method: "POST", body: up });
          proof = u && u.id ? u.id : null;
        }
        const r = await api(`/offers/project/${encodeURIComponent(entityId)}/outside`, { method: "POST", body: JSON.stringify({
          crew_id: Number(cur.crew_id), labor_amount: Number(cur.labor) || null, sent_date: sent, accepted_date: acc,
          estimate_qbo_id: cur.qbo_id, via: o("via").value, note: o("note").value.trim() || null, proof_document_id: proof }) });
        panelNote(null, r && r.assigned === false && r.assign_error ? `Recorded. The crew wasn't put on the schedule: ${r.assign_error}` : "Recorded: sent outside the app.");
        changed = true; changedKind = "assign";
        close();
      } catch (err) { b.disabled = false; say("Couldn't save: " + (err?.message || "error"), true); }
    });
  }

  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });
  overlay.querySelector("[data-close]").addEventListener("click", close);
  const fld = (k) => overlay.querySelector(`[data-f="${k}"]`);
  const copyOffer = async () => {
    const html = pv.innerHTML, text = pv.innerText;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/html": new Blob([html], { type: "text/html" }), "text/plain": new Blob([text], { type: "text/plain" }) })]);
    } catch (_) {
      const r = document.createRange(); r.selectNodeContents(pv);
      const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
      document.execCommand("copy"); sel.removeAllRanges();
    }
  };
  const say = (t, bad) => { msg.className = `text-xs font-semibold mr-auto ${bad ? "text-rose-700" : "text-emerald-700"}`; msg.textContent = t; };
  // the crew boss's email for To (from the crew's record)
  if (cur.crew_id) api(`/offers/crew-contact/${encodeURIComponent(cur.crew_id)}`).then((c) => {
    if (c && c.email && !fld("to").value) fld("to").value = c.email;
    if (c && !c.email) fld("to").placeholder = `No email on file for ${c.name || "the crew boss"}: type it`;
  }).catch(() => {});
  overlay.querySelector("[data-copy]").addEventListener("click", async () => {
    await copyOffer();
    say("Copied. Paste it into the email.");
  });
  // 12/7 (owner): open the offer in Outlook WITH the payment table. A mailto link can
  // only carry plain text, so build an Outlook draft (.eml with X-Unsent: 1, the same
  // way the copy saved in 7 Notes is built): opening the downloaded file starts a new,
  // ready-to-send email in Outlook with the formatted offer, To and Subject filled in.
  overlay.querySelector("[data-mail]").addEventListener("click", async () => {
    await copyOffer();   // also on the clipboard, for webmail or another email app
    const to = fld("to").value.trim(), subject = fld("subject").value;
    const blob = new Blob([offerDraftEml(to, subject, pv.innerHTML, pv.innerText)], { type: "message/rfc822" });
    const url = URL.createObjectURL(blob);
    const dl = document.createElement("a");
    dl.href = url; dl.download = `${(subject || "Crew offer").replace(/:\s*/g, " - ").replace(/[\\/:*?"<>|]+/g, "-").slice(0, 100)}.eml`;
    document.body.appendChild(dl); dl.click(); dl.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    say("Downloaded the email: open it (in your downloads) and it starts in Outlook with the payment table, ready to send. Using webmail instead? The offer is on your clipboard: paste it into a new email. After you send it, come back and mark it.");
  });
  overlay.querySelector("[data-emailed]")?.addEventListener("click", async (e) => {
    const b = e.currentTarget; b.disabled = true; say("Saving…");
    try {
      const r = await api(`/offers/${cur.offer.id}/emailed`, { method: "POST", body: JSON.stringify({
        to: fld("to").value.trim() || null, subject: fld("subject").value, script_html: pv.innerHTML, script_text: pv.innerText }) });
      const files = (r.docs || []).map((d) => d.filename);
      panelNote(null, files.length ? `Saved in 7 Notes: ${files.join(", ")}` : (r.docs_error ? `The copy didn't save: ${r.docs_error}` : "Saved."));
      changed = true;
      close();
    } catch (err) { b.disabled = false; say("Couldn't save: " + (err?.message || "error"), true); }
  });
  overlay.querySelector("[data-send]")?.addEventListener("click", async (e) => {
    const b = e.currentTarget; b.disabled = true; msg.textContent = "Saving…";
    try {
      const labor = ((Number(cur.labor) || 0) + (Number(cur.crew_housing) || 0)) || off.labor;   // #32: the offer's total
      const r = await api(`/offers/project/${encodeURIComponent(entityId)}`, { method: "POST", body: JSON.stringify({
        crew_id: Number(cur.crew_id), labor_amount: labor, scope: cur.offer_scope || null, estimate_qbo_id: cur.qbo_id,
        script_html: pv.innerHTML, script_text: pv.innerText, to: pick && mode !== "email" ? null : (fld("to").value.trim() || null), subject: fld("subject").value,
        plan_id: cur.plan_id || null }) });
      const files = (r.docs || []).map((d) => d.filename);
      panelNote(null, files.length ? `Offer recorded. Saved in 7 Notes: ${files.join(", ")}` : (r.docs_error ? `Offer recorded. The files didn't save: ${r.docs_error}` : "Offer recorded."));
      changed = true;
      close();
    } catch (err) { b.disabled = false; msg.textContent = ""; panelNote(null, "Couldn't record the offer: " + (err?.message || "error")); }
  });
}

// Build a compact weekly strip of upcoming unpaid cash (in green / out red).
function buildContribution(inv, crew, exp) {
  // Invoice cash in: the already-sent-but-unpaid (A/R) portion lands on the
  // invoice's DUE date; the not-yet-billed portion lands on its planned invoice
  // date. Partial milestones contribute to both.
  const inflow = [];
  inv.milestones.forEach((m) => {
    const ar = Math.max(0, (m.covered || 0) - (m.paid || 0));   // sent, awaiting payment
    const toBill = m.remaining != null ? m.remaining : (m.tier !== "realized" ? m.amount : 0);
    // expected_paid_date (0058) wins when set — the realistic cash-lands date
    const arDate = m.expected_paid_date || m.due_date;
    const billDate = m.expected_paid_date || m.invoice_date;
    if (ar > 0.5 && arDate) inflow.push({ date: arDate.slice(0, 10), amt: ar });
    if (toBill > 0.5 && billDate) inflow.push({ date: billDate.slice(0, 10), amt: toBill });
  });
  const outflow = [
    ...crew.installments.filter((i) => i.tier !== "realized" && i.pay_date).map((i) => ({ date: i.pay_date.slice(0, 10), amt: i.amount })),
    ...exp.items.filter((i) => i.tier !== "realized" && i.expense_date).map((i) => ({ date: i.expense_date.slice(0, 10), amt: i.amount })),
  ];
  if (!inflow.length && !outflow.length) {
    return `<div class="card p-4 text-[13px] text-black/50">No upcoming scheduled cash — everything on this project is settled.</div>`;
  }
  // window: 10 weeks from the earliest unpaid date (or today, whichever is earlier)
  const all = [...inflow, ...outflow].map((x) => x.date).sort();
  const start = new Date(all[0] + "T00:00:00");
  start.setDate(start.getDate() - start.getDay() + 1); // Monday of that week
  const weeks = [];
  for (let i = 0; i < 10; i++) {
    const s = new Date(start); s.setDate(s.getDate() + i * 7);
    const e = new Date(s); e.setDate(e.getDate() + 6);
    weeks.push({ s, e, in: 0, out: 0 });
  }
  const place = (arr, key) => arr.forEach((x) => {
    const dt = new Date(x.date + "T00:00:00");
    const w = weeks.find((w) => dt >= w.s && dt <= w.e);
    if (w) w[key] += x.amt;
  });
  place(inflow, "in"); place(outflow, "out");
  let beyondIn = 0, beyondOut = 0;
  const lastEnd = weeks[weeks.length - 1].e;
  inflow.forEach((x) => { if (new Date(x.date + "T00:00:00") > lastEnd) beyondIn += x.amt; });
  outflow.forEach((x) => { if (new Date(x.date + "T00:00:00") > lastEnd) beyondOut += x.amt; });
  // scale to the tallest STACK (in + out), so stacked bars never overflow upward
  const max = Math.max(1, ...weeks.map((w) => w.in + w.out));
  const H = 90;
  const cols = weeks.map((w) => {
    const hi = w.in > 0 ? Math.max(4, Math.round((w.in / max) * H)) : 0;
    const ho = w.out > 0 ? Math.max(4, Math.round((w.out / max) * H)) : 0;
    const inbar = hi ? `<div class="absolute left-[22%] right-[22%] rounded-t bg-emerald-500" style="height:${hi}px;bottom:0" title="in ${money(w.in)}"></div>` : "";
    const outbar = ho ? `<div class="absolute left-[22%] right-[22%] rounded-t bg-red-500/90" style="height:${ho}px;bottom:${hi}px" title="out ${money(w.out)}"></div>` : "";
    return `<div class="flex-1 flex flex-col items-center min-w-0">
      <div class="relative w-full border-b-2 border-black/15 overflow-hidden" style="height:${H + 4}px">${inbar}${outbar}</div>
      <div class="text-[10px] text-black/40 mt-1.5 tabular-nums">${w.s.getMonth() + 1}/${w.s.getDate()}</div>
    </div>`;
  }).join("");
  const beyondChip = (beyondIn || beyondOut) ? `
    <div class="self-center ml-2 text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5 whitespace-nowrap">
      → later:${beyondIn ? " +" + money(beyondIn) : ""}${beyondOut ? " −" + money(beyondOut) : ""}</div>` : "";

  return `
    <div class="card p-4 sm:p-5">
      <div class="text-sm font-bold text-ink-900">This project's contribution to the cash forecast</div>
      <div class="text-[12.5px] text-black/55 mb-2">Upcoming unpaid cash that rolls up into the company forecast — in green, out red, on their cash dates.</div>
      <div class="flex items-end gap-1.5">
        <div class="flex-1 flex items-stretch gap-1.5">${cols}</div>
        ${beyondChip}
      </div>
      <div class="flex gap-4 mt-3 text-[11.5px] text-black/55">
        <span class="inline-flex items-center gap-1.5"><i class="w-2.5 h-2.5 rounded-sm bg-emerald-500"></i>Cash in (invoices)</span>
        <span class="inline-flex items-center gap-1.5"><i class="w-2.5 h-2.5 rounded-sm bg-red-500/90"></i>Cash out (crew + expenses)</span>
      </div>
    </div>`;
}
