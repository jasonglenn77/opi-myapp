// Per-project assignment editor — the full PM + crew + schedule editing from the
// standalone Assignment page, scoped to one project so it lives inside the
// project detail workspace (Projects hub Phase 2). Loads /assignment/bundle and
// saves each schedule item via /assignment/save. CR5 A2: this tab is the
// CANONICAL assignment editor going forward (the standalone page eventually
// retires) — the crew picker is the shared CR3 company-first editor
// (utils/crew-editor.js, same module as assignment.js) and saves ship the v2
// crew_assignments payload. CR5 A4: two-deck line layout (no horizontal
// scrollbar; the status select shows its full label).
// Fields: Status · Start · End · PM (multi + primary) · Crew (company → lead →
// slot, multi + primary) · Wire · Travel · Overage · Equipment · Notes;
// multiple schedule items per project (add / delete). Changes save
// automatically, exactly as before.
import { api } from "../api.js";
import { toast } from "../utils/help.js";
import "../utils/estimate-pane.js";
import { escapeHtml } from "../utils/html.js";
import {
  historyBadgeHtml, historyPanelHtml, loadHistory, invalidateHistory, cachedHistory,
  historyCountOf, historyBadgeLabel,
} from "../utils/assignment-history.js";
import {
  entryLabel, toDraftEntry, crewFieldsFor, crewEditorBodyHtml,
  handleCrewEditorClick, handleCrewEditorChange, handleCrewEditorInput,
} from "../utils/crew-editor.js";
import { mountConsistencyChip } from "../utils/crew-consistency.js";
// 0062: shared "Days off" (non-working days) control.
import { nonWorkingButtonLabel, openNonWorkingEditor, isNonWorkingYmd } from "../utils/nonworking.js";
// 0078: project holds (Put on hold / Edit hold / Resume now).
import { openHoldDialog, resumeHold, holdTitle } from "../utils/hold.js";

// CR4: schedule-item ids whose history sub-lines are expanded — module-level
// so the open state survives the panel's frequent remounts after saves.
const _openHist = new Set();
// 2026-11-15: projects whose undated lines the user chose to show (they're
// hidden when the project has dated lines: usually the placeholder line made
// with the project, which the Job Schedule import keeps as a spare).
const _showUndated = new Set();
const _justAdded = new Set();   // lines added in this session: never hidden
// 2026-11-19 (owner): no pop-up prompts while editing. Messages show inline at
// the top of the panel and survive the remount that follows a save.
const _pendingNote = new WeakMap();

// 12/11 compact mode (Project Setup rebuild, the approved mock): one small table
// per package instead of the tall per-range cards. Styles injected once (prod
// serves output.css as committed, so new classes live here, not in Tailwind).
const APC_CSS = `
.apc-job{font-size:12.5px;color:rgba(0,0,0,.62);margin:2px 0 4px}
.apc-job b{color:#111827}
.apc-pk{border:1px solid rgba(0,0,0,.1);border-radius:12px;padding:9px 12px 10px;margin-top:10px;background:#fff}
.apc-pkh{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center;margin-bottom:4px;font-size:12.5px;color:rgba(0,0,0,.6)}
.apc-pkh .ap-pk-name,.apc-t .ap-pk-name{font-weight:800;color:#111827;font-size:13.5px}
.apc-t{width:100%;border-collapse:collapse;font-size:12.5px;color:#111827}
.apc-t th{text-align:left;font-size:10.5px;font-weight:800;letter-spacing:.04em;text-transform:uppercase;color:rgba(0,0,0,.48);padding:5px 6px;border-bottom:1px solid rgba(0,0,0,.14);white-space:nowrap}
.apc-t td{padding:4px 6px;border-bottom:1px solid rgba(0,0,0,.06);vertical-align:middle}
.apc-t .n{text-align:right;font-variant-numeric:tabular-nums}
.apc-t input.input,.apc-t select.input,.apc-foot input.input{width:auto;max-width:100%;padding:3px 6px;font-size:12.5px;min-height:0;height:auto}
.apc-t input.apc-date{width:9.2rem;height:30px}
.apc-t select.input{height:30px}
.apc-t input.apc-in{width:100%;min-width:140px}
.apc-foot input.apc-num{width:4.2rem}
.apc-t tr.apc-grp td{background:#f8fafc;border-bottom:1px solid rgba(0,0,0,.1);padding-top:7px}
.apc-t tr.apc-hintrow td,.apc-t tr.apc-hist td{border-bottom:0;padding-top:0}
.apc-foot{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;margin-top:6px;font-size:12px}
.apc-crew{display:inline-flex;align-items:center;gap:2px;border:1px solid rgba(0,0,0,.14);border-radius:999px;padding:1px 2px 1px 9px;font-size:12px;margin:2px 4px 2px 0;background:#fff;white-space:nowrap}
.apc-crew.p{border-color:#86b29a;background:#f3f8f5}
.apc-crew button{border:0;background:none;cursor:pointer;color:rgba(0,0,0,.4);font-size:14px;line-height:1;padding:0 5px}
.apc-crew button:hover{color:#be123c}
.apc-hint{display:grid;gap:3px;margin:2px 0 6px}
.apc-hint details{background:#f1f5f9;border-radius:8px;padding:4px 8px;font-size:11.5px;color:rgba(0,0,0,.62)}
.apc-hint summary{cursor:pointer;list-style:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.apc-hint summary::-webkit-details-marker{display:none}
.apc-hint summary b{color:#111827}
.apc-hint details[open] summary{white-space:normal}
.apc-hint .apc-full{margin-top:3px;display:grid;gap:2px}
`;
function injectApc() {
  if (document.getElementById("apc-css")) return;
  const el = document.createElement("style"); el.id = "apc-css"; el.textContent = APC_CSS; document.head.appendChild(el);
}

const STATUS_OPTIONS = [
  { value: "needs_attention", label: "Needs attention" },
  { value: "pending",         label: "Pending" },
  { value: "not_started",     label: "Not started" },
  { value: "in_progress",     label: "In progress" },
  { value: "on_hold",         label: "On hold" },
  { value: "completed",       label: "Completed" },
  { value: "canceled",        label: "Canceled" },
];
const TRAVEL_OPTIONS = [[0, "None"], [2, "2 days"], [3, "3 days"], [4, "4 days"]];
const EQUIP_OPTIONS = ["", "Equip", "No Equip", "Electric"];

const pmName = (pm) => (`${pm.first_name || ""} ${pm.last_name || ""}`.trim() || pm.email || `PM ${pm.id}`);

const STATUS_LABEL = { needs_attention: "No dates yet", pending: "No dates yet", not_started: "Not started", in_progress: "In progress",
  on_hold: "On hold", completed: "Finished", canceled: "Canceled" };
const isUndated = (it) => !it.start_date && !it.end_date;
// An undated line hasn't started anything: say so instead of "Not started".
const statusLabelOf = (it) => (isUndated(it) && it.status !== "canceled" && it.status !== "on_hold"
  ? "No dates yet" : (STATUS_LABEL[it.status] || "Not started"));
const fmtHd = (v) => { if (!v) return "—"; const [y, m, d] = String(v).slice(0, 10).split("-"); return `${Number(m)}/${Number(d)}/${y.slice(2)}`; };
const lastDay = (it) => {
  if (!it.end_date) return null;
  const t = new Date(`${String(it.end_date).slice(0, 10)}T00:00:00`);
  t.setDate(t.getDate() + (Number(it.overage_days) || 0));
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
};

// opts.show: which parts to show (Project Setup's cards each show one job):
//   "dates"   start, end (quoted), overage, days off, hold bar, add / delete a set of dates, history
//   "pm"      the PM picker per line
//   "crew"    the crew picker + days off per line
//   "details" wire guidance, travel days, equipment
// Default: everything (the project workspace's Assignment tab). The status is
// worked out from the dates (projects/lifecycle.py) and is shown, not picked.
const ALL_PARTS = ["dates", "pm", "crew", "details", "notes"];

export async function mountAssignmentPanel(container, qboCustomerId, onChange, opts = {}) {
  const show = new Set(opts.show || ALL_PARTS);
  const has = (k) => show.has(k);
  // Keep what's on screen while reloading (an empty "Loading…" box made the
  // page jump after every save).
  if (!container.querySelector(".ap-root")) container.innerHTML = `<div class="p-4 text-sm text-black/40">Loading assignment…</div>`;
  // 2026-11-18: assignments per estimate, in work packages (app/packages). The
  // lines below are each package's date ranges; PM and crew are picked per
  // estimate; overage is the project's. Falls back to the plain line list.
  // 12/9 (speed): opts.preload = { bundle, pk } the caller already has (the schedule
  // panel), used for the first draw only; opts.onLoad(promise) hands each later load
  // to the caller, so its refresh after a save reuses it instead of fetching again.
  const pre = opts.preload;
  opts.preload = null;
  const loadP = pre && pre.bundle ? Promise.resolve(pre) : (async () => {
    const b = await api(`/assignment/bundle?qbo_customer_id=${encodeURIComponent(qboCustomerId)}`);
    let p = null;
    try { p = b.qbo && b.qbo.qbo_id ? await api(`/packages/${encodeURIComponent(b.qbo.qbo_id)}`) : null; } catch (_) { p = null; }
    return { bundle: b, pk: p };
  })();
  if (!(pre && pre.bundle) && opts.onLoad) opts.onLoad(loadP);
  let bundle, pk = null;
  try {
    ({ bundle, pk } = await loadP);
  } catch (e) {
    container.innerHTML = `<div class="p-4 text-sm text-red-600">Failed to load assignment: ${escapeHtml(e?.message || String(e))}</div>`;
    return;
  }
  const pkMode = !!(pk && (pk.packages || []).length);
  const pms = bundle.project_managers || [];
  const items = (bundle.schedule_items || []).map((it) => ({ ...it }));   // local, mutable
  // Shared crew-editor context (companies + flat crews incl. parents).
  const ctx = bundle;

  const remount = () => mountAssignmentPanel(container, qboCustomerId, onChange, opts);
  const opt = (v, label, sel) => `<option value="${escapeHtml(String(v))}" ${String(sel) === String(v) ? "selected" : ""}>${escapeHtml(label)}</option>`;
  // 'On hold' is driven by the hold bar (it shifts dates) — the select only
  // offers it while the project is on hold or the line already shows it.
  const hold = bundle.hold || null;
  const statusOptions = (sel) => STATUS_OPTIONS
    .filter((s) => s.value !== "on_hold" || hold || sel === "on_hold")
    .map((s) => opt(s.value, s.label, sel)).join("");
  const travelOptions = (sel) => TRAVEL_OPTIONS.map(([v, l]) => opt(v, l, sel || 0)).join("");
  const equipOptions = (sel) => EQUIP_OPTIONS.map((v) => opt(v, v || "None", sel || "")).join("");

  // PM summary shown in the cell (primary name + "+N", or "— assign").
  const pmSummary = (active) => {
    active = active || [];
    if (!active.length) return `<span class="text-black/35">— assign</span>`;
    const nameOf = (id) => { const x = pms.find((a) => String(a.id) === String(id)); return x ? pmName(x) : `#${id}`; };
    const primary = active.find((a) => a.is_primary) || active[0];
    const extra = active.length - 1;
    return `<span class="font-semibold">${escapeHtml(nameOf(primary.project_manager_id))}</span>${extra > 0 ? `<span class="text-black/40 text-[11px]"> +${extra}</span>` : ""}`;
  };

  // Crew summary: every entry as "MTY · Gustavo Ramirez (JR1)", primary first.
  const crewSummary = (active) => {
    const entries = (active || []).map((x) => toDraftEntry(ctx, x));
    if (!entries.length) return `<span class="text-black/35">— assign</span>`;
    entries.sort((a, b) => Number(b.is_primary) - Number(a.is_primary));
    return entries.map((e, i) => {
      const slot = e.slot_code ? ` <span class="text-black/40">(${escapeHtml(e.slot_code)})</span>` : "";
      return `<span class="${i === 0 ? "font-semibold" : ""}">${escapeHtml(entryLabel(ctx, e))}${slot}</span>`;
    }).join(`<span class="text-black/30">, </span>`);
  };

  // Slot codes occupied by the OTHER schedule items (the edited item's entries
  // are being replaced by the draft).
  const takenSlotCodes = (sid) => {
    const taken = new Set();
    for (const it of items) {
      if (String(it.id) === String(sid)) continue;
      for (const e of (it.active_work_crews || [])) {
        if (e.slot_code) taken.add(String(e.slot_code).toUpperCase());
      }
    }
    return taken;
  };

  const field = (label, inner, cls = "") => `
    <div class="ap-f ${cls}"><span class="ap-l">${label}</span>${inner}</div>`;

  // 2026-12-02: defined before the lines render (lineHtml → jsNote uses them);
  // further down they threw "Cannot access JS_LABEL before initialization" on any
  // job whose Job Schedule differs, and the Dates editor stuck on "Loading…".
  // 2026-11-18: the Job Schedule sheet is reference-only: what it says differs
  // from the app is shown here, with "Use these" to take the sheet's values.
  const JS_LABEL = { start_date: "Start", end_date: "End", overage_days: "Overage days", travel_days: "Travel days",
    wire_guidance: "Wire", equipment_type: "Equipment", crews: "Crews", pms: "PMs", non_working: "Days off", status: "Status" };
  const jsVal = (k, v) => {
    if (v == null || v === "") return "—";
    if (k === "start_date" || k === "end_date") return fmtHd(v);
    if (k === "pms") return (v || []).map((id) => { const x = pms.find((m) => String(m.id) === String(id)); return x ? pmName(x) : `#${id}`; }).join(", ") || "—";
    if (k === "crews") return (v || []).join(", ") || "—";
    if (k === "wire_guidance") return Number(v) ? "Yes" : "No";
    if (k === "non_working") return v && typeof v === "object" ? `${(v.dates || []).length} day(s)${v.weekends_off ? ", weekends off" : ""}` : String(v);
    return String(v);
  };
  let visibleHasMain = true;
  const lineHtml = (it, i) => {
    const cachedH = cachedHistory(it.id);
    const histCount = cachedH ? historyCountOf(cachedH) : it.history_count;
    return `
    <div class="ap-line" data-sid="${it.id}">
      <div class="ap-deck">
        <span class="ap-idx">#${i + 1}${it.is_extra_row && visibleHasMain ? `<span class="text-[10px] text-black/30"> (extra)</span>` : ""}</span>
        ${field("Status", `<span class="ap-status-ro" title="Worked out from the dates: not started, in progress, finished. Put on hold with the hold bar.">${escapeHtml(statusLabelOf(it))}</span>`)}
        ${has("dates") ? field("Start", `<input data-f="start_date" type="date" value="${escapeHtml(it.start_date ? String(it.start_date).slice(0, 10) : "")}" class="input text-xs py-1.5"/>`) : field("Dates", `<span class="ap-ro">${fmtHd(it.start_date)} to ${fmtHd(lastDay(it))}</span>`)}
        ${has("dates") ? field("Quoted end", `<input data-f="end_date" type="date" value="${escapeHtml(it.end_date ? String(it.end_date).slice(0, 10) : "")}" class="input text-xs py-1.5" title="The end the price was built on (the green cell on the Job Schedule)"/>`) : ""}
        ${has("dates") && !pkMode ? field("Overage days", `<input data-f="overage_days" type="number" min="0" step="1" value="${it.overage_days || 0}" class="input text-xs py-1.5 w-16" title="Calendar days worked past the quoted end (orange on the Job Schedule)"/>`) : ""}
        ${has("dates") && !pkMode ? field("Last day", `<span class="ap-ro" title="Quoted end + overage days">${fmtHd(lastDay(it))}</span>`) : ""}
        ${has("pm") && !pkMode ? field("Project manager", `<button data-assign="pm" class="text-left text-xs rounded px-1.5 py-1.5 border border-black/10 hover:bg-black/5 min-w-[9rem]">${pmSummary(it.active_project_managers)}</button>`, "ap-grow") : ""}
        ${has("crew") ? field(pkMode ? "On site: crew boss · lead · slot (one or more)" : "Crew (company · lead · slot)", `<button data-crew-edit="${it.id}" class="text-left text-xs rounded px-1.5 py-1.5 border border-black/10 hover:bg-black/5 whitespace-normal" style="min-width:11rem;">${crewSummary(it.active_work_crews)}</button>`, "ap-grow2") : ""}
      </div>
      <div class="ap-deck">
        ${has("details") ? field("Wire", `<label class="inline-flex items-center" style="height:30px;"><input data-f="wire_guidance" type="checkbox" class="h-4 w-4 cursor-pointer" ${it.wire_guidance ? "checked" : ""}/></label>`) : ""}
        ${has("details") ? field("Travel", `<select data-f="travel_days" class="input text-xs py-1.5 w-20">${travelOptions(it.travel_days)}</select>`) : ""}
        ${has("dates") || has("crew") || has("details") ? field("Days off", `<button type="button" data-nwd-edit="${it.id}" class="nwd-btn" title="Non-working days (weekends off / specific dates)">${nonWorkingButtonLabel(it.non_working)}</button>`) : ""}
        ${has("details") ? field("Equipment", `<select data-f="equipment_type" class="input text-xs py-1.5 w-28">${equipOptions(it.equipment_type)}</select>`) : ""}
        ${has("notes") ? field("Notes", `<input data-f="notes" type="text" value="${escapeHtml(it.notes || "")}" placeholder="—" title="${escapeHtml(it.notes || "")}" class="input text-xs py-1.5 w-full"/>`, "ap-notes") : ""}
        <div class="ap-f ap-actions">
          <span class="ap-l">&nbsp;</span>
          <div class="flex items-center gap-2" style="height:30px;">
            <span data-savestate class="text-[11px] text-black/30"></span>
            ${has("dates") ? historyBadgeHtml(it.id, histCount, _openHist.has(String(it.id))) : ""}
            ${has("dates") ? `<button data-del class="text-black/30 hover:text-red-600 text-sm" title="Delete this set of dates">✕</button>` : ""}
          </div>
        </div>
      </div>
      ${pkMode && has("dates") ? jsNote((pk.job_schedule || []).find((x) => String(x.schedule_item_id) === String(it.id))) : ""}
      ${_openHist.has(String(it.id)) ? `<div data-hist-row="${it.id}" class="pt-1">${historyPanelHtml(it.id)}</div>` : ""}
    </div>`;
  };

  // Undated lines are hidden while the project has dated ones (shown on request).
  const pkey = String(qboCustomerId);
  const anyDated = items.some((it) => !isUndated(it));
  const hiddenLines = anyDated ? items.filter((it) => isUndated(it) && it.status !== "canceled" && !_justAdded.has(String(it.id))) : [];
  const showHidden = _showUndated.has(pkey);
  const visible = showHidden ? items : items.filter((it) => !hiddenLines.includes(it));
  visibleHasMain = visible.some((it) => !it.is_extra_row);   // "(extra)" only means something next to the main line
  const hiddenNote = !hiddenLines.length ? "" : `<div class="text-[11px] text-black/45 pt-1">${showHidden
    ? `Showing ${hiddenLines.length} line${hiddenLines.length === 1 ? "" : "s"} with no dates · <button type="button" class="underline decoration-dotted hover:text-ink-900" data-undated="hide">hide</button>`
    : `${hiddenLines.length} line${hiddenLines.length === 1 ? "" : "s"} with no dates hidden · <button type="button" class="underline decoration-dotted hover:text-ink-900" data-undated="show">show</button>`}</div>`;
  const bodyLines = visible.length
    ? visible.map(lineHtml).join("")
    : `<div class="py-4 text-center text-sm text-black/40">No schedule items yet — add one below.</div>`;

  const allCanceled = items.length > 0 && items.every((x) => x.status === "canceled");
  // 12/8: the shared schedule panel leaves Hold and Cancel out (owner deciding on them)
  const cancelBtn = !has("dates") || opts.noHoldCancel ? "" : allCanceled
    ? `<div class="hold-bar-wrap hold-on"><span class="hold-pill">Canceled</span><span class="hold-bar-txt">This project is canceled.</span><button type="button" class="hold-btn hold-btn-go" data-restore>Restore</button></div>`
    : `<div class="flex justify-end -mt-1 mb-2"><button type="button" class="text-[11px] text-black/45 hover:text-red-600 underline decoration-dotted" data-cancelproj>Cancel this project…</button></div>`;
  const holdBar = !has("dates") || allCanceled || (opts.noHoldCancel && !hold) ? "" : hold
    ? `<div class="hold-bar-wrap hold-on" data-hold-bar title="${escapeHtml(holdTitle(hold))}">
        <span class="hold-pill${hold.overdue ? " hold-pill-late" : ""}">On hold until ${fmtHd(hold.expected_resume)}</span>
        <span class="hold-bar-txt">Since <b>${fmtHd(hold.hold_start)}</b>${hold.shift_days ? ` · remaining work moved <b>${hold.shift_days} days</b>` : ""}${hold.reason ? ` · ${escapeHtml(hold.reason)}` : ""}${hold.note ? ` <span class="text-black/45">— ${escapeHtml(hold.note)}</span>` : ""}${hold.overdue ? ` · <b style="color:#b91c1c">resume date has passed</b>` : ""}${hold.created_by_name ? ` <span class="text-black/40">(${escapeHtml(hold.created_by_name)})</span>` : ""}</span>
        <button type="button" class="hold-btn" data-hold-edit>Edit hold</button>
        <button type="button" class="hold-btn hold-btn-go" data-hold-resume>Resume now</button>
      </div>`
    : `<div class="hold-bar-wrap" data-hold-bar>
        <span class="hold-bar-txt text-black/50">Job paused? Put it on hold with an expected resume date — the remaining schedule, invoices, crew payments and expenses move with it so the cash forecast stays right.</span>
        <button type="button" class="hold-btn" data-hold-put>Put on hold</button>
      </div>`;

  // ── package mode helpers ───────────────────────────────────────────────────
  const OFFER = { sent: ["Offer sent", "ap-chip-info"], accepted: ["Offer accepted", "ap-chip-good"], declined: ["Declined", "ap-chip-bad"],
    withdrawn: ["Withdrawn", "ap-chip-quiet"], draft: ["Offer draft", "ap-chip-quiet"] };
  const money0 = (n) => `$${Math.round(Number(n) || 0).toLocaleString()}`;
  const chipH = (t, cls, title = "") => `<span class="ap-chip ${cls}"${title ? ` title="${escapeHtml(title)}"` : ""}>${escapeHtml(t)}</span>`;
  const estById = (q) => (pk?.estimates || []).find((e) => e.qbo_id === String(q));
  function jsNote(x) {
    if (!x) return "";
    const parts = Object.entries(x.changes || {}).filter(([k]) => k !== "status")
      .map(([k, [a, b]]) => `${JS_LABEL[k] || k}: <b>${escapeHtml(jsVal(k, b))}</b> <span class="text-black/40">(app: ${escapeHtml(jsVal(k, a))})</span>`);
    if (!parts.length) return "";
    return `<div class="ap-js"><span class="ap-js-t">Job Schedule says</span> ${parts.join(" · ")}
      <button type="button" class="pd-btn" data-js-use="${x.id}" title="Take the Job Schedule's values for this date range">Use these</button>
      <button type="button" class="pd-btn" data-js-keep="${x.id}" title="The app is right: stop showing this until the sheet changes again">Keep the app's</button></div>`;
  }
  function jsNewVisits() {
    const xs = (pk.job_schedule || []).filter((x) => !x.schedule_item_id);
    return xs.map((x) => `<div class="ap-js"><span class="ap-js-t">Job Schedule has a visit the app doesn't</span> ${fmtHd(x.visit[0])} to ${fmtHd(x.visit[1])} (job ${escapeHtml(x.job || "")})
      <button type="button" class="pd-btn" data-js-use="${x.id}" title="Add it as a date range (in the first package; move its estimates after)">Add it</button></div>`).join("");
  }

  function projectStrip() {
    const t = pk.timeline || {};
    const brk = (t.breaks || []).map((b) => `${fmtHd(b.from)}–${fmtHd(b.to)}`).join(", ");
    if (!has("dates")) {
      if (has("pm")) return `<div class="ap-proj"><div class="ap-proj-pm" style="margin-left:0"><span class="ap-l">PM for every estimate</span>
        <span class="flex gap-1"><select data-pk-pmall class="input text-xs py-1.5"><option value="">Pick a PM…</option>${pms.map((x) => `<option value="${x.id}">${escapeHtml(pmName(x))}</option>`).join("")}</select>
        <button type="button" class="pd-btn" data-pk-pmall-go>Set for all</button></span></div></div>`;
      // 2026-11-19 (owner): one crew company for every estimate, like the PM.
      if (has("crew")) {
        const dated = pk.packages.find((p) => p.has_dates);
        return `<div class="ap-proj"><div class="ap-proj-pm" style="margin-left:0"><span class="ap-l">Crew company for every estimate</span>
          <span class="flex gap-1"><select data-pk-crewall class="input text-xs py-1.5" ${dated ? "" : "disabled"}>${dated ? crewOptions(dated, "") : `<option value="">Set dates first</option>`}</select>
          <button type="button" class="pd-btn" data-pk-crewall-go ${dated ? "" : "disabled"}>Set for all</button></span>
          <em class="text-[11px] text-black/45">Estimates whose package has no dates yet are skipped.</em></div></div>`;
      }
      return "";
    }
    return `<div class="ap-proj">
      <div><span class="ap-l">Project</span><b>${t.start ? `${fmtHd(t.start)} to ${fmtHd(t.end)}` : "No dates yet"}</b>
        <em>${t.start ? `scheduled end, from ${pk.packages.length} package${pk.packages.length === 1 ? "" : "s"}` : "set each package's dates below"}</em></div>
      ${has("dates") ? `<div><span class="ap-l">Overage days</span><input data-pk-overage type="number" min="0" step="1" value="${t.overage_days || 0}" class="input text-xs py-1.5 w-20" ${t.start ? "" : "disabled"}
          title="Only for running past the scheduled end without a change order. A change order with its own dates extends the timeline instead."/>
        <em>past the scheduled end, no change order</em></div>` : ""}
      ${t.start ? `<div><span class="ap-l">Expected finish</span><b>${fmtHd(t.finish)}</b><em>${t.overage_days ? `${fmtHd(t.end)} + ${t.overage_days} day${t.overage_days === 1 ? "" : "s"}` : "same as the scheduled end"}</em></div>` : ""}
      ${brk ? `<div><span class="ap-l">Breaks</span><b>${escapeHtml(brk)}</b><em>no work between date ranges</em></div>` : ""}
      ${has("pm") ? `<div class="ap-proj-pm"><span class="ap-l">PM for every estimate</span>
        <span class="flex gap-1"><select data-pk-pmall class="input text-xs py-1.5"><option value="">Pick a PM…</option>${pms.map((x) => `<option value="${x.id}">${escapeHtml(pmName(x))}</option>`).join("")}</select>
        <button type="button" class="pd-btn" data-pk-pmall-go>Set for all</button></span></div>` : ""}
    </div>
    ${t.overage_elsewhere ? `<div class="ap-warn">Earlier date ranges also carry ${t.overage_elsewhere} overage day${t.overage_elsewhere === 1 ? "" : "s"} (from before packages). If those days were a change order's, give the change order its own dates instead.</div>` : ""}`;
  }
  function crewOptions(p, sel) {
    const a = avail[p.id];
    const free = {};
    for (const c of (a?.companies || [])) free[String(c.id)] = c;
    const list = (bundle.companies || []).slice().sort((x, y) => (Number(free[String(y.id)]?.min_free_weekdays) || 0) - (Number(free[String(x.id)]?.min_free_weekdays) || 0) || String(x.name).localeCompare(String(y.name)));
    return `<option value="">${p.has_dates ? "Pick a crew…" : "Set dates first"}</option>` + list.map((c) => {
      const f = free[String(c.id)];
      const tag = f ? ` · ${f.min_free_weekdays} free` : "";
      return `<option value="${c.id}" ${String(sel) === String(c.id) ? "selected" : ""}>${escapeHtml(c.name)}${tag}</option>`;
    }).join("");
  }
  // 2026-12-03 (#24): an undated package can't pick a crew, but a crew already
  // on it can be taken off ("don't know who yet"): No crew yet + the current one.
  function noDatesCrewOptions(e) {
    if (!e.crew_id) return `<option value="">Set dates first</option>`;
    const cur = e.crew_company_id || e.crew_id;
    const name = ((bundle.companies || []).find((c) => String(c.id) === String(cur)) || {}).name || e.crew_name || "Current crew";
    return `<option value="">No crew yet</option><option value="${cur}" selected>${escapeHtml(name)}</option>`;
  }
  function estRow(e, p) {
    const off = !e.accepted;
    // 2026-11-24 (owner): the paid crew vs who is on site on this package's dates
    const onsite = new Set(items.filter((it) => it.package_id === p.id && it.status !== "canceled")
      .flatMap((it) => it.active_work_crews || []).map((w) => String(w.company_id)).filter((x) => x && x !== "null"));
    const coName = (id) => ((bundle.companies || []).find((c) => String(c.id) === String(id)) || {}).name || "another crew";
    const notOnSite = has("crew") && e.accepted && e.crew_company_id && onsite.size && !onsite.has(String(e.crew_company_id));
    const oc = e.offer ? OFFER[e.offer.status] || [e.offer.status, "ap-chip-quiet"] : null;
    const moveSel = `<select class="input text-xs py-1.5" data-pk-move="${e.qbo_id}" title="Estimates in one package share dates. Pick another package, or give it its own.">
        ${pk.packages.map((x) => `<option value="${x.id}" ${x.id === e.package_id ? "selected" : ""}>${escapeHtml(x.name)}</option>`).join("")}
        <option value="new">New package (own dates)</option></select>`;
    return `<tr class="${off ? "ap-est-off" : ""}">
      <td><button type="button" class="ap-est-link" data-est-pane="${escapeHtml(String(e.qbo_id))}" title="See this estimate line by line"><b>#${escapeHtml(e.doc_number || "")}</b></button> ${chipH(e.change_order ? "Change order" : "Original", e.change_order ? "ap-chip-quiet" : "ap-chip-info")}
        ${off ? chipH(e.status || "Not accepted", "ap-chip-quiet") : ""}${!e.placed && e.accepted ? chipH("New: check its package", "ap-chip-warn", "Arrived after the project was set up: keep it here or move it") : ""}
        <div class="text-[11px] text-black/50 tabular-nums">${money0(e.total)}${has("crew") && e.contract_labor ? ` · <b class="text-black/70">${money0(e.contract_labor)} labor</b>` : ""}${e.accepted_date ? ` · accepted ${fmtHd(e.accepted_date)}` : ""}</div></td>
      ${has("pm") ? `<td><select class="input text-xs py-1.5" data-pk-pm="${e.qbo_id}"><option value="">— PM</option>${pms.map((x) => `<option value="${x.id}" ${String(e.pm_id) === String(x.id) ? "selected" : ""}>${escapeHtml(pmName(x))}</option>`).join("")}</select></td>` : ""}
      ${has("crew") ? `<td><select class="input text-xs py-1.5" data-pk-crew="${e.qbo_id}" ${e.accepted && (p.has_dates || e.crew_id) ? "" : "disabled"} title="${p.has_dates ? "Crews sorted by how many are free on these dates (weekdays)" : "A crew is picked for dates: set this package's dates first. Until then you can only take the crew off."}">${p.has_dates ? crewOptions(p, e.crew_company_id || e.crew_id) : noDatesCrewOptions(e)}</select>
        ${e.crew_split ? `<div class="mt-0.5">${chipH("Old split: " + e.crew_split.map((a) => `${a.name} ${Math.round(a.pct * 100) / 100}%`).join(" · "), "ap-chip-quiet", "Set before crew pay lines (12/11). Read-only: Crew pay now names a crew on each pay line, so the percentage is not used for new lines. Use Fill from crew dates in the Crew pay step.")}</div>` : ""}
        ${oc ? `<div class="mt-0.5">${chipH(oc[0], oc[1], e.offer.sent_at ? `Sent ${e.offer.sent_at}` : "")}</div>` : e.crew_id ? `<div class="mt-0.5">${chipH("Offer not sent", "ap-chip-warn", "Send it from the crew roll-up under Schedules, once the pay schedule is confirmed")}</div>` : ""}
        ${notOnSite ? `<div class="mt-0.5">${chipH("Not on site in this package", "ap-chip-warn", `On site on this package's dates: ${[...onsite].map(coName).join(", ")}. If they did this estimate's work, pick them here; if this crew helped, add them on a date range below.`)}</div>` : ""}</td>` : ""}
      ${has("dates") ? `<td>${moveSel}${!e.placed && e.accepted ? ` <button type="button" class="su-linkbtn" data-pk-keep="${e.qbo_id}" data-pkid="${e.package_id}">Keep here</button>` : ""}</td>` : ""}
    </tr>`;
  }
  function packagesHtml() {
    const lineIdx = new Map(items.map((it, i) => [String(it.id), i]));
    // 12/8 schedule panel: opts.packageId shows one package (its Dates expander)
    return pk.packages.filter((p) => opts.packageId == null || String(p.id) === String(opts.packageId)).map((p) => {
      const all = (pk.estimates || []).filter((e) => e.package_id === p.id);
      const live = (e) => e.accepted || e.status === "Pending";
      const mine = all.filter(live), dropped = all.filter((e) => !live(e));
      let lines = items.filter((it) => it.package_id === p.id);
      const dated = lines.some((it) => !isUndated(it));
      const hidden = dated ? lines.filter((it) => isUndated(it) && it.status !== "canceled" && !_justAdded.has(String(it.id))) : [];
      if (!_showUndated.has(pkey)) lines = lines.filter((it) => !hidden.includes(it));
      const head = `${p.start ? `${fmtHd(p.start)} to ${fmtHd(p.end)}` : "No dates yet"}${p.breaks.length ? ` · ${p.breaks.length} break${p.breaks.length === 1 ? "" : "s"}` : ""} · ${mine.filter((e) => e.accepted).length} accepted · ${money0(p.accepted_total)}`;
      return `<section class="ap-pk" data-pk="${p.id}">
        <div class="ap-pk-head"><button type="button" class="ap-pk-name" data-pk-rename="${p.id}" title="Rename this package">${escapeHtml(p.name)}</button><span class="ap-pk-sum">${head}</span></div>
        ${opts.noEstTable ? "" : mine.length && (has("pm") || has("crew") || has("dates")) ? `<div class="overflow-x-auto"><table class="ap-pk-est"><thead><tr><th>Estimate</th>${has("pm") ? "<th>PM</th>" : ""}${has("crew") ? `<th title="The crew company paid for this estimate: its crew payment schedule and offer follow it">Crew company (paid)</th>` : ""}${has("dates") ? "<th>Package</th>" : ""}</tr></thead>
          <tbody>${mine.map((e) => estRow(e, p)).join("")}</tbody></table></div>` : mine.length ? "" : `<div class="text-xs text-black/45 py-1">No estimates in this package.</div>`}
        ${dropped.length && !opts.noEstTable ? `<div class="text-[11px] text-black/45 pb-1">Not counted: ${dropped.map((e) => `#${escapeHtml(e.doc_number || "")} (${escapeHtml((e.status || "").toLowerCase() || "not accepted")})`).join(", ")}</div>` : ""}
        ${has("dates") || has("details") || has("crew") ? `<div class="ap-pk-lines">${lines.map((it) => lineHtml(it, lineIdx.get(String(it.id)))).join("") || `<div class="text-xs text-black/45 py-2">No date range yet.</div>`}
          ${hidden.length && !_showUndated.has(pkey) ? `<div class="text-[11px] text-black/45 pt-1">${hidden.length} line${hidden.length === 1 ? "" : "s"} with no dates hidden · <button type="button" class="underline decoration-dotted" data-undated="show">show</button></div>` : ""}</div>` : ""}
        ${has("dates") ? `<button type="button" class="text-xs font-semibold text-emerald-700 hover:underline mt-1" data-pk-addline="${p.id}">+ Add a date range to ${escapeHtml(p.name)} (a break in the work)</button>` : ""}
      </section>`;
    }).join("");
  }

  // ── 12/11 compact mode (opts.compact; Project Setup's Assignment steps) ────
  // dates:   one block per package: estimates, scheduled vs quoted, History, and a
  //          table of its date ranges (start, end, days off, days, status, remove)
  // crew:    one table: package · estimates · dates · crews on site · days off
  // details: one table of date ranges per package, the PO / estimate hints under each
  const ymd = (v) => (v ? String(v).slice(0, 10) : "");
  const nwOf = (it) => { let v = it.non_working; if (typeof v === "string") { try { v = JSON.parse(v); } catch (_) { v = null; } } return v; };
  const addD = (iso, n) => { const [y, m, d] = iso.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
  const fmtN = (v) => String(Math.round(Number(v) * 10) / 10);
  function rangeDays(it) {
    const s = ymd(it.start_date), e = ymd(it.end_date);
    if (!s || !e || e < s) return null;
    const nw = nwOf(it);
    let n = 0, g = 0;
    for (let d = s; d <= e && g++ < 3000; d = addD(d, 1)) if (!isNonWorkingYmd(nw, d)) n++;
    return n;
  }
  const ST_CHIP = { completed: "ap-chip-good", in_progress: "ap-chip-info", on_hold: "ap-chip-warn" };
  const statusChip = (it) => chipH(statusLabelOf(it), !isUndated(it) && ST_CHIP[it.status] ? ST_CHIP[it.status] : "ap-chip-quiet");
  const pkEsts = (p) => (pk.estimates || []).filter((e) => e.package_id === p.id && (e.accepted || e.status === "Pending"));
  const estLinks = (list) => list.map((e) => `<button type="button" class="ap-est-link" data-est-pane="${escapeHtml(String(e.qbo_id))}" title="See this estimate line by line"><b>#${escapeHtml(e.doc_number || "")}</b></button>${e.accepted ? "" : ` <span class="text-black/45">(pending)</span>`}`).join(", ");
  const rangeTxt = (it) => (isUndated(it) ? `<span class="text-black/45">No dates yet</span>` : `${fmtHd(it.start_date)} – ${fmtHd(it.end_date)}`);
  function pkLines(p) {
    const all = items.filter((it) => it.package_id === p.id);
    const dated = all.some((it) => !isUndated(it));
    const hidden = dated ? all.filter((it) => isUndated(it) && it.status !== "canceled" && !_justAdded.has(String(it.id))) : [];
    return { all, hidden, lines: _showUndated.has(pkey) ? all : all.filter((it) => !hidden.includes(it)) };
  }
  // one "show" link for the whole panel (the handler binds the first [data-undated])
  const hiddenNoteC = (n) => (!n ? "" : `<div class="text-[11px] text-black/45 pt-1">${_showUndated.has(pkey)
    ? `Showing ${n} line${n === 1 ? "" : "s"} with no dates · <button type="button" class="underline decoration-dotted" data-undated="hide">hide</button>`
    : `${n} line${n === 1 ? "" : "s"} with no dates hidden · <button type="button" class="underline decoration-dotted" data-undated="show">show</button>`}</div>`);
  const histTr = (sid, cols) => `<tr class="apc-hist" data-histtr="${sid}"><td colspan="${cols}"><div data-hist-row="${sid}">${historyPanelHtml(sid)}</div></td></tr>`;
  function compactJobLine() {
    const t = pk.timeline || {};
    if (!t.start) return `<div class="apc-job">No dates yet: give each package a date range below.</div>`;
    const brk = (t.breaks || []).map((b) => `${fmtHd(b.from)}–${fmtHd(b.to)}`);
    return `<div class="apc-job"><b>Whole job</b> ${fmtHd(t.start)} – ${fmtHd(t.end)}${t.overage_days ? ` · expected finish <b>${fmtHd(t.finish)}</b> (+${t.overage_days} overage day${t.overage_days === 1 ? "" : "s"})` : ""}${brk.length ? ` · no work ${brk.join(", ")}` : ""}</div>
      ${t.overage_elsewhere ? `<div class="ap-warn">Earlier date ranges also carry ${t.overage_elsewhere} overage day${t.overage_elsewhere === 1 ? "" : "s"} (from before packages). If those days were a change order's, give the change order its own dates instead.</div>` : ""}`;
  }
  function compactDatesHtml() {
    const tl = pk.timeline || {};
    const lastPk = tl.last_line_id != null ? (items.find((x) => String(x.id) === String(tl.last_line_id)) || {}).package_id : null;
    let hiddenN = 0;
    const blocks = pk.packages.map((p) => {
      const { all, hidden, lines } = pkLines(p);
      hiddenN += _showUndated.has(pkey) ? 0 : hidden.length;
      const ests = pkEsts(p);
      const ov = p.id === lastPk ? (Number(tl.overage_days) || 0) : 0;
      const pl = p.planned_days, q = p.quoted_days, tot = (Number(pl) || 0) + ov;
      const ok = q == null || Math.abs(tot - Number(q)) < 0.51;
      const sched = pl == null ? chipH("No dates yet", "ap-chip-quiet")
        : chipH(`${pl} scheduled${ov ? ` + ${ov} overage = ${tot}` : ""}${q != null && !ok ? ` vs ${fmtN(q)} quoted` : ""}`, q == null ? "ap-chip-quiet" : ok ? "ap-chip-good" : "ap-chip-warn",
          "Scheduled: every day inside the date ranges, weekends included, less days off. Quoted: the accepted estimates' labor days.");
      const hc = all.reduce((s, it) => { const c = cachedHistory(it.id); return s + (Number(c ? historyCountOf(c) : it.history_count) || 0); }, 0);
      const anyOpen = lines.some((it) => _openHist.has(String(it.id)));
      const rows = lines.map((it) => {
        const nd = rangeDays(it);
        const js = jsNote((pk.job_schedule || []).find((x) => String(x.schedule_item_id) === String(it.id)));
        return `<tr data-sid="${it.id}">
          <td><input data-f="start_date" type="date" value="${escapeHtml(ymd(it.start_date))}" class="input apc-date" aria-label="Start"/></td>
          <td><input data-f="end_date" type="date" value="${escapeHtml(ymd(it.end_date))}" class="input apc-date" aria-label="End" title="The end the price was built on (the green cell on the Job Schedule)"/></td>
          <td><button type="button" data-nwd-edit="${it.id}" class="nwd-btn" title="Days off: weekends count unless you mark them off">${nonWorkingButtonLabel(nwOf(it))}</button></td>
          <td class="n">${nd == null ? "—" : nd}</td>
          <td>${statusChip(it)}</td>
          <td class="text-right whitespace-nowrap"><span data-savestate class="text-[11px] text-black/30"></span> <button type="button" data-del class="text-black/30 hover:text-red-600 text-sm px-1" title="Remove this date range" aria-label="Remove this date range">✕</button></td>
        </tr>${js ? `<tr class="apc-hist"><td colspan="6">${js}</td></tr>` : ""}${_openHist.has(String(it.id)) ? histTr(it.id, 6) : ""}`;
      }).join("");
      return `<section class="apc-pk" data-pk="${p.id}">
        <div class="apc-pkh"><button type="button" class="ap-pk-name" data-pk-rename="${p.id}" title="Rename this package">${escapeHtml(p.name)}</button>
          <span>${ests.length ? estLinks(ests) : "no estimates"}${q != null ? ` · ${fmtN(q)} quoted` : ""}</span>${sched}
          <span style="margin-left:auto"><button type="button" class="su-linkbtn" data-pk-hist="${p.id}" aria-expanded="${anyOpen}" title="Every change to these date ranges: who and when">History (${hc})</button></span></div>
        <div class="overflow-x-auto"><table class="apc-t"><thead><tr><th>Start</th><th>End</th><th>Days off</th><th class="n">Days</th><th>Status</th><th></th></tr></thead>
          <tbody>${rows || `<tr><td colspan="6" class="text-black/45">No date range yet: add one below.</td></tr>`}</tbody></table></div>
        <div class="apc-foot"><button type="button" class="su-linkbtn" data-pk-addline="${p.id}">+ Add a date range${lines.length ? " (a break in the work)" : ""}</button>
          ${p.id === lastPk ? `<span style="margin-left:auto" class="text-black/55" title="Only for running past the scheduled end without a change order. A change order with its own dates gets its own package.">Overage days</span><input data-pk-overage type="number" min="0" step="1" value="${ov}" class="input apc-num" aria-label="Overage days"/>` : ""}</div>
        <div data-pk-dchg="${p.id}" data-sids="${all.map((x) => x.id).join(",")}"></div>
      </section>`;
    }).join("");
    return `${compactJobLine()}${blocks}${hiddenNoteC(hiddenN)}`;
  }
  function crewChips(it) {
    const list = it.active_work_crews || [];
    const chips = list.map((x, i) => {
      const e = toDraftEntry(ctx, x);
      return `<span class="apc-crew${Number(e.is_primary) ? " p" : ""}">${escapeHtml(entryLabel(ctx, e))}${e.slot_code ? ` · ${escapeHtml(e.slot_code)}` : ""}<button type="button" data-crew-rm="${i}" aria-label="Take this crew off these dates" title="Take this crew off these dates">×</button></span>`;
    }).join("");
    return `${chips}<button type="button" class="su-linkbtn" data-crew-edit="${it.id}">${list.length ? "+ crew" : "+ add a crew"}</button>`;
  }
  function compactCrewHtml() {
    let hiddenN = 0;
    const rows = pk.packages.map((p) => {
      const { hidden, lines } = pkLines(p);
      hiddenN += _showUndated.has(pkey) ? 0 : hidden.length;
      const ests = pkEsts(p);
      const noCrew = ests.filter((e) => e.accepted && e.contract_labor != null && Number(e.contract_labor) <= 0.5);
      const crewEsts = ests.filter((e) => !noCrew.includes(e));
      const estCell = `${crewEsts.length ? estLinks(crewEsts) : `<span class="text-black/45">no estimates</span>`}${noCrew.length ? `<div class="text-[11px] text-black/45">${noCrew.map((e) => `#${escapeHtml(e.doc_number || "")}`).join(", ")} needs no crew ($0 labor)</div>` : ""}`;
      const n = Math.max(1, lines.length);
      const head = `<td rowspan="${n}" class="whitespace-nowrap"><button type="button" class="ap-pk-name" data-pk-rename="${p.id}" title="Rename this package">${escapeHtml(p.name)}</button></td><td rowspan="${n}" style="min-width:170px;max-width:280px">${estCell}</td>`;
      if (!lines.length) return `<tr>${head}<td colspan="3" class="text-black/45">No date range yet: set this package's dates first.</td></tr>`;
      return lines.map((it, i) => `<tr data-sid="${it.id}">${i === 0 ? head : ""}
        <td class="whitespace-nowrap">${rangeTxt(it)}</td>
        <td>${crewChips(it)}</td>
        <td class="whitespace-nowrap"><button type="button" data-nwd-edit="${it.id}" class="nwd-btn" title="Days off for these dates (seldom used)">${nonWorkingButtonLabel(nwOf(it))}</button> <span data-savestate class="text-[11px] text-black/30"></span></td></tr>`).join("");
    }).join("");
    return `<div class="overflow-x-auto"><table class="apc-t"><thead><tr><th>Package</th><th>Estimates</th><th>Dates</th><th>Crews on site (company · lead · slot)</th><th>Days off</th></tr></thead><tbody>${rows}</tbody></table></div>${hiddenNoteC(hiddenN)}`;
  }
  function compactDetailsHtml() {
    let hiddenN = 0;
    const groups = pk.packages.map((p, pi) => {
      const { hidden, lines } = pkLines(p);
      hiddenN += _showUndated.has(pkey) ? 0 : hidden.length;
      const ests = pkEsts(p);
      const head = `<tr class="apc-grp"><td colspan="6"><button type="button" class="ap-pk-name" data-pk-rename="${p.id}" title="Rename this package">${escapeHtml(p.name)}</button>
        <span class="text-black/55"> ${ests.length ? estLinks(ests) : "no estimates"}${p.start ? ` · ${fmtHd(p.start)} – ${fmtHd(p.end)}` : " · no dates yet"}</span></td></tr>`;
      const rows = lines.map((it) => `<tr data-sid="${it.id}">
        <td class="whitespace-nowrap">${rangeTxt(it)}</td>
        <td><label class="inline-flex items-center gap-1 cursor-pointer"><input data-f="wire_guidance" type="checkbox" class="h-4 w-4" ${it.wire_guidance ? "checked" : ""}/><span class="text-black/55">${it.wire_guidance ? "Yes" : "No"}</span></label></td>
        <td><select data-f="travel_days" class="input" aria-label="Travel days">${travelOptions(it.travel_days)}</select></td>
        <td><select data-f="equipment_type" class="input" aria-label="Equipment">${equipOptions(it.equipment_type)}</select></td>
        <td>${has("notes") ? `<input data-f="notes" type="text" value="${escapeHtml(it.notes || "")}" placeholder="—" title="${escapeHtml(it.notes || "")}" class="input apc-in" aria-label="Notes"/>` : ""}</td>
        <td class="text-right"><span data-savestate class="text-[11px] text-black/30"></span></td></tr>`).join("") || `<tr><td colspan="6" class="text-black/45">No date range yet.</td></tr>`;
      const docs = ests.map((e) => e.doc_number).filter(Boolean).join(",");
      return `${head}${rows}<tr class="apc-hintrow"><td colspan="6"><div data-pk-hints="${p.id}" data-docs="${escapeHtml(docs)}" data-first="${pi === 0 ? 1 : 0}"></div></td></tr>`;
    }).join("");
    return `<div class="overflow-x-auto"><table class="apc-t"><thead><tr><th>Dates</th><th>Wire guidance</th><th>Travel</th><th>Equipment</th><th>Notes</th><th></th></tr></thead><tbody>${groups}</tbody></table></div>${hiddenNoteC(hiddenN)}`;
  }
  const compactHtml = () => (has("dates") ? compactDatesHtml() : has("crew") ? compactCrewHtml() : compactDetailsHtml());
  const compact = !!(opts.compact && pkMode);
  if (compact) injectApc();

  let avail = {};
  if (pkMode && has("crew")) {
    await Promise.all(pk.packages.filter((p) => p.has_dates).map(async (p) => {
      try { avail[p.id] = await api(`/offers/crew-availability?start=${p.start}&end=${p.end}${bundle.qbo?.qbo_id ? `&exclude_entity=${encodeURIComponent(bundle.qbo.qbo_id)}` : ""}`); } catch (_) { /* picker shows names only */ }
    }));
  }
  const keepH = container.offsetHeight;
  if (keepH) container.style.minHeight = `${keepH}px`;
  container.innerHTML = `
    <div class="${compact ? "" : "p-4 sm:p-5 "}text-ink-900 ap-root">
      <div data-apnote class="ap-note" hidden></div>
      ${holdBar}
      ${cancelBtn}
      ${compact && !opts.intro && !has("crew") ? "" : `<div class="flex items-start gap-3 flex-wrap ${compact ? "mb-1" : "mb-3"}">
        <div class="text-xs text-black/50 flex-1" style="min-width:220px;">${escapeHtml(opts.intro || (compact ? "" : pkMode
          ? "Each package is one or more estimates that share dates. Pick the PM and crew per estimate; set each package's dates and details. Changes save automatically."
          : "Assign the PM(s), crew(s), dates, and schedule detail for each set of dates. A project can have more than one (extra crews / phases). Changes save automatically."))}</div>
        ${has("crew") ? `<span data-ccx-slot></span>` : ""}
      </div>`}
      ${pkMode && !compact && !opts.noStrip && (has("dates") || has("pm") || has("crew")) ? projectStrip() : ""}
      ${pkMode && has("dates") ? jsNewVisits() : ""}
      <div data-rows>${compact ? compactHtml() : pkMode ? packagesHtml() : bodyLines}</div>
      ${pkMode ? "" : hiddenNote}
      ${has("dates") && !pkMode ? `<div class="pt-3">
        <button data-add class="text-xs font-semibold text-emerald-700 hover:underline">+ Add another set of dates</button>
      </div>` : ""}
    </div>`;

  requestAnimationFrame(() => { container.style.minHeight = ""; });
  function showNote(msg) {
    const n = container.querySelector("[data-apnote]");
    _pendingNote.set(container, { msg, at: Date.now() });
    if (!n) return;
    n.textContent = msg; n.hidden = false;
    clearTimeout(n._t); n._t = setTimeout(() => { n.hidden = true; _pendingNote.delete(container); }, 8000);
  }
  { const pn = _pendingNote.get(container); if (pn && Date.now() - pn.at < 8000) showNote(pn.msg); }
  const rowsHost = container.querySelector("[data-rows]");
  const itemById = (sid) => items.find((x) => String(x.id) === String(sid));

  // CR5 B3: crew-consistency chip in the header area. The panel remounts after
  // every save, so the chip re-fetches and tracks crew changes automatically.
  // 2026-11-15: crew only (Project Setup shows it on the Crew card, not PM).
  if (has("crew")) mountConsistencyChip(container, bundle.qbo && bundle.qbo.qbo_id);
  container.querySelector("[data-undated]")?.addEventListener("click", (e) => {
    if (e.currentTarget.dataset.undated === "show") _showUndated.add(pkey); else _showUndated.delete(pkey);
    remount();
  });

  // CR4: refresh one line's history panel + badge from the cache.
  function refreshHistRow(sid) {
    sid = String(sid);
    const panel = rowsHost?.querySelector(`[data-hist-row="${sid}"]`);
    if (panel) panel.innerHTML = historyPanelHtml(sid);
    const badge = container.querySelector(`[data-hist-toggle="${sid}"] span`);
    const rowsH = cachedHistory(sid);
    if (badge && rowsH) badge.textContent = historyBadgeLabel(historyCountOf(rowsH));
  }
  // Panels left open across a remount: fetch any that aren't cached yet.
  for (const sid of _openHist) {
    if (!cachedHistory(sid) && items.some((x) => String(x.id) === sid)) {
      loadHistory(sid).then(() => refreshHistRow(sid)).catch(() => {});
    }
  }

  function payloadFor(line, it) {
    const g = (f) => line.querySelector(`[data-f="${f}"]`);
    const v = (f, cur) => { const el = g(f); return el ? (el.type === "checkbox" ? (el.checked ? 1 : 0) : el.value) : cur; };
    const iso = (x) => (x ? String(x).slice(0, 10) : null);
    const pmIds = (it.active_project_managers || []).map((a) => Number(a.project_manager_id));
    return {
      schedule_item_id: it.id || null,
      qbo_customer_id: Number(qboCustomerId),
      status: it.status || "not_started",
      start_date: v("start_date", iso(it.start_date)) || null,
      end_date: v("end_date", iso(it.end_date)) || null,
      wire_guidance: Number(v("wire_guidance", it.wire_guidance ? 1 : 0)) ? 1 : 0,
      travel_days: Number(v("travel_days", it.travel_days)) || 0,
      overage_days: Number(v("overage_days", it.overage_days)) || 0,
      equipment_type: v("equipment_type", it.equipment_type) || null,
      notes: v("notes", it.notes) || null,
      // 0062: non-working days ride the normal payload (null = none).
      non_working: it.non_working || null,
      project_manager_ids: pmIds,
      primary_project_manager_id: (it.active_project_managers || []).find((a) => a.is_primary)?.project_manager_id || (pmIds[0] || null),
      // CR5 A2: v2 crew_assignments + the legacy dual-write fields, from the
      // same shared builder as the Assignment page.
      ...crewFieldsFor(ctx, it.active_work_crews || []),
    };
  }

  async function saveRow(line, sid) {
    const it = itemById(sid);
    if (!it) return;
    const state = line.querySelector("[data-savestate]");
    if (state) { state.textContent = "Saving…"; state.className = "text-[11px] text-black/40"; }
    try {
      await api("/assignment/save", { method: "POST", body: JSON.stringify(payloadFor(line, it)) });
      if (state) { state.textContent = "Saved ✓"; state.className = "text-[11px] text-emerald-600"; setTimeout(() => { if (state.textContent === "Saved ✓") state.textContent = ""; }, 1500); }
      // CR4: the save may have recorded a history row — refresh badge/panel.
      invalidateHistory(sid);
      loadHistory(String(sid)).then(() => refreshHistRow(sid)).catch(() => {});
      if (onChange) onChange();
      // compact dates: the day count, the package's scheduled vs quoted chip and
      // the status follow a date just saved (redraw from fresh data)
      if (compact && has("dates")) remount();
    } catch (e) {
      if (state) { state.textContent = "Failed"; state.className = "text-[11px] text-red-600"; }
      showNote("Save failed: " + (e?.message || e));
    }
  }

  // ── popups (PM multi-select + shared crew editor) ──────────────────────────
  let openPopup = null;
  const closePopup = () => { if (openPopup) { openPopup.remove(); openPopup = null; document.removeEventListener("mousedown", onDocDown, true); } };
  function onDocDown(e) { if (openPopup && !openPopup.contains(e.target) && !e.target.closest("[data-assign],[data-crew-edit]")) closePopup(); }

  function placePopup(pop, anchor) {
    document.body.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - pop.offsetWidth - 16)) + "px";
    pop.style.top = Math.min(r.bottom + 4, Math.max(8, window.innerHeight - pop.offsetHeight - 16)) + "px";
    openPopup = pop;
    setTimeout(() => document.addEventListener("mousedown", onDocDown, true), 0);
  }

  // PM multi-select (unchanged behavior: checkbox list + primary radio).
  function openPmEditor(line, sid, anchor) {
    closePopup();
    const it = itemById(sid); if (!it) return;
    const active = it.active_project_managers || [];
    const checkedSet = new Set(active.map((a) => String(a.project_manager_id)));
    const primaryId = active.find((a) => a.is_primary)?.project_manager_id || (active[0] ? active[0].project_manager_id : null);
    const rowsHtml = pms.map((x) => `
      <label class="flex items-center justify-between gap-2 py-1">
        <span class="flex items-center gap-2 min-w-0">
          <input type="checkbox" class="h-4 w-4" data-chk data-id="${x.id}" ${checkedSet.has(String(x.id)) ? "checked" : ""}/>
          <span class="truncate">${escapeHtml(pmName(x))}</span>
        </span>
        <span class="flex items-center gap-1 text-[11px] text-black/50 shrink-0"><span>Primary</span>
          <input type="radio" name="prim" class="h-4 w-4" data-prim data-id="${x.id}" ${String(primaryId || "") === String(x.id) ? "checked" : ""}/></span>
      </label>`).join("") || `<div class="text-sm text-black/50">None found.</div>`;
    const pop = document.createElement("div");
    pop.className = "fixed z-[200] w-[340px] max-w-[92vw] rounded-xl border border-black/10 bg-white text-ink-900 p-3 shadow-xl text-sm";
    pop.innerHTML = `
      <div class="text-xs font-bold text-black/50 mb-2">Project Managers</div>
      <div class="max-h-[240px] overflow-auto pr-1">${rowsHtml}</div>
      <div class="mt-3 flex justify-end gap-2">
        <button type="button" data-cancel class="rounded-lg border border-black/10 px-3 py-1.5 text-xs font-semibold hover:bg-black/5">Cancel</button>
        <button type="button" data-apply class="btn-primary text-xs px-3 py-1.5">Apply</button>
      </div>`;
    placePopup(pop, anchor);
    // Mirror the standalone page: picking a "primary" auto-includes that row;
    // unchecking a row that's primary clears the primary (no orphan primary).
    pop.addEventListener("change", (e) => {
      const rad = e.target.closest("[data-prim]");
      if (rad && rad.checked) {
        const cb = pop.querySelector(`[data-chk][data-id="${rad.getAttribute("data-id")}"]`);
        if (cb && !cb.checked) cb.checked = true;
        return;
      }
      const chk = e.target.closest("[data-chk]");
      if (chk && !chk.checked) {
        const r = pop.querySelector(`[data-prim][data-id="${chk.getAttribute("data-id")}"]`);
        if (r && r.checked) r.checked = false;
      }
    });
    pop.querySelector("[data-cancel]").addEventListener("click", closePopup);
    pop.querySelector("[data-apply]").addEventListener("click", async () => {
      const ids = [...pop.querySelectorAll("[data-chk]:checked")].map((c) => Number(c.getAttribute("data-id")));
      let prim = pop.querySelector("[data-prim]:checked")?.getAttribute("data-id");
      prim = prim ? Number(prim) : (ids[0] || null);
      if (prim && !ids.includes(prim)) ids.push(prim);
      it.active_project_managers = ids.map((id) => ({ project_manager_id: id, is_primary: id === prim ? 1 : 0 }));
      closePopup();
      await saveRow(line, sid);
      remount();
    });
  }

  // CR5 A2: the shared CR3 company→lead→slot crew editor (utils/crew-editor.js)
  // replaces the legacy crew multi-select (whose "+ Add crew" was broken).
  function openCrewEditor(line, sid, anchor) {
    closePopup();
    const it = itemById(sid); if (!it) return;
    const draft = (it.active_work_crews || []).map((x) => toDraftEntry(ctx, x));
    const pop = document.createElement("div");
    pop.className = "fixed z-[200] rounded-xl border border-black/10 bg-white text-ink-900 p-3 shadow-xl text-sm";
    pop.style.width = "380px";
    pop.style.maxWidth = "min(92vw,440px)";
    const radioName = `apcrew-primary-${sid}`;
    const renderBody = () => {
      pop.innerHTML = `
        ${crewEditorBodyHtml(ctx, draft, radioName,
          { start: it.start_date, end: it.end_date, overage: it.overage_days })}
        <div class="mt-3 flex justify-end gap-2">
          <button type="button" data-cancel class="rounded-lg border border-black/10 px-3 py-1.5 text-xs font-semibold hover:bg-black/5">Cancel</button>
          <button type="button" data-apply class="btn-primary text-xs px-3 py-1.5">Apply</button>
        </div>`;
    };
    renderBody();
    placePopup(pop, anchor);
    pop.addEventListener("click", async (e) => {
      if (e.target.closest("[data-cancel]")) { closePopup(); return; }
      if (e.target.closest("[data-apply]")) {
        it.active_work_crews = draft
          .map((x) => toDraftEntry(ctx, x))
          .filter((e2) => e2.company_id != null)
          .map((e2) => ({
            work_crew_id: e2.work_crew_id, company_id: e2.company_id,
            lead_crew_id: e2.lead_crew_id, slot_code: (e2.slot_code || "").trim().toUpperCase() || null,
            is_primary: e2.is_primary ? 1 : 0,
          }));
        closePopup();
        await saveRow(line, sid);
        remount();
        return;
      }
      if (handleCrewEditorClick(e, draft)) renderBody();
    });
    pop.addEventListener("change", (e) => {
      const r = handleCrewEditorChange(e, ctx, draft, takenSlotCodes(sid));
      if (r.rerender) renderBody();
    });
    pop.addEventListener("input", (e) => handleCrewEditorInput(e, draft));
  }

  rowsHost?.addEventListener("change", (e) => {
    if (!e.target.closest("[data-f]")) return;
    // 2026-12-03 (#16b): Chrome fires change while the year is still being typed
    // (0002, 0020, 0202…): wait for a full date from 2000 on (cleared = save).
    const line = e.target.closest("[data-sid]");
    if ([...(line?.querySelectorAll('input[type="date"]') || [])].some((d) => d.value && !(Number(d.value.slice(0, 4)) >= 2000))) return;
    const sid = line?.getAttribute("data-sid");
    if (sid && sid !== "null") saveRow(line, Number(sid));
  });
  rowsHost?.addEventListener("click", async (e) => {
    // 12/11 compact: a package's "History (n)" opens every range's history under it
    const ph = e.target.closest("[data-pk-hist]");
    if (ph) {
      const sec = ph.closest("[data-pk]");
      const sids = [...sec.querySelectorAll("tr[data-sid]")].map((r) => r.getAttribute("data-sid"));
      const isOpen = sids.some((s) => _openHist.has(s));
      for (const s of sids) {
        if (isOpen) { _openHist.delete(s); sec.querySelector(`[data-histtr="${s}"]`)?.remove(); continue; }
        _openHist.add(s);
        sec.querySelector(`tr[data-sid="${s}"]`)?.insertAdjacentHTML("afterend", histTr(s, 6));
        if (!cachedHistory(s)) loadHistory(s).then(() => refreshHistRow(s)).catch(() => {});
      }
      ph.setAttribute("aria-expanded", String(!isOpen));
      return;
    }
    // 12/11 compact crew: × on a crew chip takes that crew off these dates
    const rm = e.target.closest("[data-crew-rm]");
    if (rm) {
      const line = rm.closest("[data-sid]");
      const it = line ? itemById(line.getAttribute("data-sid")) : null;
      if (!it) return;
      const arr = (it.active_work_crews || []).slice();
      arr.splice(Number(rm.getAttribute("data-crew-rm")), 1);
      if (arr.length && !arr.some((x) => Number(x.is_primary))) arr[0] = { ...arr[0], is_primary: 1 };
      it.active_work_crews = arr;
      await saveRow(line, Number(it.id));
      remount();
      return;
    }
    // CR4: history badge — toggle the sub-lines block under this line.
    const histBtn = e.target.closest("[data-hist-toggle]");
    if (histBtn) {
      const sid = String(histBtn.getAttribute("data-hist-toggle"));
      const line = histBtn.closest("[data-sid]");
      const existing = rowsHost.querySelector(`[data-hist-row="${sid}"]`);
      if (existing) {
        existing.remove();
        _openHist.delete(sid);
        histBtn.classList.remove("ah-open");
        histBtn.setAttribute("aria-expanded", "false");
        return;
      }
      _openHist.add(sid);
      histBtn.classList.add("ah-open");
      histBtn.setAttribute("aria-expanded", "true");
      const panel = document.createElement("div");
      panel.setAttribute("data-hist-row", sid);
      panel.className = "pt-1";
      panel.innerHTML = historyPanelHtml(sid);
      line.appendChild(panel);
      if (!cachedHistory(sid)) {
        try { await loadHistory(sid); } catch { /* panel keeps the loading note */ }
        refreshHistRow(sid);
      }
      return;
    }

    const assign = e.target.closest("[data-assign]");
    if (assign) {
      const line = assign.closest("[data-sid]");
      const sid = line?.getAttribute("data-sid");
      if (sid && sid !== "null") openPmEditor(line, Number(sid), assign);
      return;
    }
    const crewBtn = e.target.closest("[data-crew-edit]");
    if (crewBtn) {
      const line = crewBtn.closest("[data-sid]");
      const sid = line?.getAttribute("data-sid");
      if (sid && sid !== "null") openCrewEditor(line, Number(sid), crewBtn);
      return;
    }
    // 0062: "Days off" popover — weekends-off + specific dates; saves through
    // the normal payload. NO auto-overage (text hint only; link focuses the
    // line's overage input).
    const nwdBtn = e.target.closest("[data-nwd-edit]");
    if (nwdBtn) {
      const line = nwdBtn.closest("[data-sid]");
      const sid = line?.getAttribute("data-sid");
      const it = sid && sid !== "null" ? itemById(sid) : null;
      if (!it) return;
      closePopup();
      openNonWorkingEditor(nwdBtn, {
        value: it.non_working,
        startDate: it.start_date ? String(it.start_date).slice(0, 10) : "",
        endDate: it.end_date ? String(it.end_date).slice(0, 10) : "",
        overageDays: Number(line.querySelector('[data-f="overage_days"]')?.value) || 0,
        onApply: async (v) => {
          it.non_working = v;
          await saveRow(line, Number(sid));
          remount();
        },
        onFocusOverage: () => line.querySelector('[data-f="overage_days"]')?.focus(),
      });
      return;
    }
    // 12/15 (7769): any date range can be deleted, the job's first one too; it
    // asks first, in place, and says what changes (a past or finished range is history)
    const keep = e.target.closest("[data-del-no]");
    if (keep) { keep.closest("[data-del-ask]")?.remove(); return; }
    const go = e.target.closest("[data-del-go]");
    if (go) {
      const sid = go.getAttribute("data-del-go");
      go.disabled = true;
      try {
        const r = await api(`/assignment/schedule-item/${sid}`, { method: "DELETE" });
        showNote(r && r.cleared ? "Dates cleared: it was the project's only date range." : "Date range deleted.");
        if (onChange) onChange(); remount();
      } catch (err) { go.disabled = false; showNote("Delete failed: " + (err?.message || err)); }
      return;
    }
    const del = e.target.closest("[data-del]");
    if (del) {
      const line = del.closest("[data-sid]");
      const sid = line?.getAttribute("data-sid");
      if (!sid || sid === "null") return;
      container.querySelectorAll("[data-del-ask]").forEach((x) => x.remove());
      const it = items.find((x) => String(x.id) === String(sid)) || {};
      const today = new Date().toISOString().slice(0, 10);
      const st = it.start_date ? String(it.start_date).slice(0, 10) : "";
      const past = st && st <= today;
      const only = items.length <= 1;
      const ov = Number(it.overage_days) || 0;
      const what = st ? `${fmtHd(st)} to ${fmtHd(it.end_date)}` : "this date range (no dates yet)";
      const hist = it.status === "completed" ? "It's marked finished, so you're changing the job's history. "
        : past ? "It has already started, so you're changing the job's history. " : "";
      const msg = only
        ? `${hist}It's the project's only date range, so its dates are cleared (the line stays for its package and PM).`
        : `${hist}Deleting it takes it off the package's dates and day count, the crews on those days, crew availability, the PM's work days and the Cash Flow timing.${ov ? ` Its ${ov} overage day${ov === 1 ? "" : "s"} go with it.` : ""} Crew pay lines tied to it stay on their estimate. The line's history and the audit log keep what it was.`;
      const box = `<div class="ap-js" data-del-ask style="background:#fffbeb;border-color:#fcd34d"><span class="ap-js-t" style="color:#92400e">${only ? "Clear" : "Delete"} ${escapeHtml(what)}?</span> <span>${escapeHtml(msg)}</span>
        <button type="button" class="pd-btn" data-del-go="${escapeHtml(String(sid))}">${only ? "Clear the dates" : "Delete it"}</button>
        <button type="button" class="pd-btn" data-del-no>Keep it</button></div>`;
      if (line.tagName === "TR") line.insertAdjacentHTML("afterend", `<tr data-del-ask class="apc-hist"><td colspan="${line.children.length}">${box.replace(" data-del-ask", "")}</td></tr>`);
      else line.insertAdjacentHTML("beforeend", box);
    }
  });

  // 2026-11-18: package actions
  // 2026-12-03 (#15): these listeners sit on the container, which outlives each
  // mount; drop the previous mount's first or every remount doubles them (one
  // "+ Add a date range" click posted 1, 2, 4… times).
  container._apAbort?.abort();
  const apAc = new AbortController();
  container._apAbort = apAc;
  if (pkMode) {
    const eid = encodeURIComponent(bundle.qbo.qbo_id);
    const post = async (path, body, method = "POST") => {
      try { const r = await api(`/packages/${eid}${path}`, { method, body: JSON.stringify(body || {}) }); if (r && r.crew_note) toast(r.crew_note, null, 12000); if (onChange) onChange(); remount(); }
      catch (err) { showNote(`Couldn't save: ${err?.message || err}`); remount(); }
    };
    container.addEventListener("change", (e) => {
      const t = e.target;
      if (t.matches("[data-pk-pm]")) post("/pm", { pm_id: t.value ? Number(t.value) : null, estimates: [t.dataset.pkPm] });
      else if (t.matches("[data-pk-crew]")) post(`/estimate/${encodeURIComponent(t.dataset.pkCrew)}/crew`, { crew_id: t.value ? Number(t.value) : null });
      else if (t.matches("[data-pk-move]")) post(`/estimate/${encodeURIComponent(t.dataset.pkMove)}/package`, { package_id: t.value === "new" ? "new" : Number(t.value) });
      else if (t.matches("[data-pk-overage]")) post("/overage", { days: Number(t.value) || 0 });
    }, { signal: apAc.signal });
    container.addEventListener("click", async (e) => {
      const js = e.target.closest("[data-js-use]");
      if (js) { post(`/job-schedule/${js.dataset.jsUse}/apply`, {}); return; }
      const jk = e.target.closest("[data-js-keep]");
      if (jk) { post(`/job-schedule/${jk.dataset.jsKeep}/keep`, {}); return; }
      const b = e.target.closest("[data-pk-addline],[data-pk-rename],[data-pk-keep],[data-pk-pmall-go],[data-pk-crewall-go]");
      if (!b) return;
      if (b.dataset.pkAddline) {
        try {
          const r = await api(`/packages/${eid}/package/${b.dataset.pkAddline}/line`, { method: "POST", body: "{}" });
          if (r && r.added_line) _justAdded.add(String(r.added_line));
          if (onChange) onChange();
          remount();
        } catch (err) { showNote(`Couldn't add: ${err?.message || err}`); }
      } else if (b.dataset.pkRename) {
        // Rename in place: the name turns into a box; Enter or leaving it saves.
        const cur = pk.packages.find((x) => String(x.id) === b.dataset.pkRename);
        const inp = document.createElement("input");
        inp.className = "input text-xs py-1"; inp.style.width = "12rem";
        inp.value = cur?.custom_name ? cur.name : ""; inp.placeholder = cur?.name || "Package name";
        b.replaceWith(inp); inp.focus();
        let done = false;
        const save = () => { if (done) return; done = true; const v = inp.value.trim(); if (v !== (cur?.custom_name ? cur.name : "")) post(`/package/${b.dataset.pkRename}`, { name: v }, "PATCH"); else remount(); };
        inp.addEventListener("keydown", (ev) => { if (ev.key === "Enter") save(); if (ev.key === "Escape") { done = true; remount(); } });
        inp.addEventListener("blur", save);
      } else if (b.dataset.pkKeep) {
        post(`/estimate/${encodeURIComponent(b.dataset.pkKeep)}/package`, { package_id: Number(b.dataset.pkid) });
      } else if (b.matches("[data-pk-crewall-go]")) {
        const v = container.querySelector("[data-pk-crewall]")?.value;
        if (!v) return;
        try {
          const r = await api(`/packages/${eid}/crew`, { method: "POST", body: JSON.stringify({ crew_id: Number(v) }) });
          if (r && r.skipped && r.skipped.length) showNote(`Skipped (no dates yet): ${r.skipped.map((x) => `#${x}`).join(", ")}`);
          if (r && r.crew_note) toast(r.crew_note, null, 12000);
          if (onChange) onChange();
          remount();
        } catch (err) { showNote(`Couldn't save: ${err?.message || err}`); }
      } else if (b.matches("[data-pk-pmall-go]")) {
        const v = container.querySelector("[data-pk-pmall]")?.value;
        if (!v) { showNote("Pick a PM first."); return; }
        post("/pm", { pm_id: Number(v), estimates: null });
      }
    }, { signal: apAc.signal });
  }

  // 0078: hold actions — after any change the panel remounts (dates moved).
  const afterHold = () => { if (onChange) onChange({ hold: true }); remount(); };
  const pname = (bundle.qbo && bundle.qbo.display_name) || "";
  container.querySelector("[data-hold-put]")?.addEventListener("click", () =>
    openHoldDialog({ qboCustomerId, projectName: pname, hold: null, onDone: afterHold }));
  container.querySelector("[data-hold-edit]")?.addEventListener("click", () =>
    openHoldDialog({ qboCustomerId, projectName: pname, hold, onDone: afterHold }));
  container.querySelector("[data-hold-resume]")?.addEventListener("click", () =>
    resumeHold({ qboCustomerId, hold, onDone: afterHold }));

  // 2026-11-12: Cancel / Restore (with a reason) are the manual statuses; the
  // rest follow the dates.
  const qboId = bundle.qbo && bundle.qbo.qbo_id;
  container.querySelector("[data-cancelproj]")?.addEventListener("click", async () => {
    const reason = prompt(`Cancel ${pname || "this project"}? Every set of dates is canceled and it leaves the schedules and the cash forecast.\n\nWhy is it canceled?`);
    if (reason === null) return;
    if (!reason.trim()) { alert("Say why it's canceled (kept in the history)."); return; }
    try { await api(`/projects/${encodeURIComponent(qboId)}/status`, { method: "POST", body: JSON.stringify({ status: "canceled", reason }) }); if (onChange) onChange(); remount(); }
    catch (e) { alert("Couldn't cancel: " + (e?.message || e)); }
  });
  container.querySelector("[data-restore]")?.addEventListener("click", async () => {
    if (!confirm("Restore this project? Its status follows its dates again.")) return;
    try { await api(`/projects/${encodeURIComponent(qboId)}/status`, { method: "POST", body: JSON.stringify({ status: "not_started", reason: "Restored" }) }); if (onChange) onChange(); remount(); }
    catch (e) { alert("Couldn't restore: " + (e?.message || e)); }
  });

  container.querySelector("[data-add]")?.addEventListener("click", async () => {
    try {
      const r = await api("/assignment/save", { method: "POST", body: JSON.stringify({ qbo_customer_id: Number(qboCustomerId), status: "not_started", project_manager_ids: [], work_crew_ids: [] }) });
      if (r && r.schedule_item_id) _justAdded.add(String(r.schedule_item_id));   // keep the new (undated) line in view
      if (onChange) onChange();
      remount();
    } catch (e) { showNote("Could not add schedule item: " + (e?.message || e)); }
  });
  // 12/11: the host fills what it owns into this mount (Setup: each package's
  // "why did it move?" forms and the PO / estimate hints)
  if (opts.afterMount) { try { opts.afterMount(container); } catch (_) { /* host's own job */ } }
}
