// The shared "Assignment & schedule" panel (owner review 12/8; mock-up v2 +
// the 11 decisions in the comparison doc). One panel, the same everywhere it
// shows (the Setup overlay from Pay Dates / Contractor Payments, and Project
// Setup's Dates, Crew and Schedules cards):
//
//   head   project, PM, dates, "Edit history", tiles: Contract, Collected,
//          Crew left to pay, Est. profit (the Projects Dashboard's number)
//   needs  "Needs a look" chips (the old banners and warnings); each jumps to its row
//   who    Who and when: estimates grouped by package. PM and Crew per row,
//          Set for all; a Dates / Crew click opens the existing assignment
//          editor for that package right under the row (dates, ranges, days
//          off, details, Job Schedule, history; boss, leads, slots, split).
//          Offer actions per estimate. Pending change orders as their own group.
//   money  12/9 second pass (owner): tabs Invoices | Crew pay | Expenses, each with
//          its own QuickBooks actuals: invoices per estimate with the QuickBooks
//          invoice on the scheduled row; crew pay set up per estimate, then rolled
//          up by pay Friday and crew company with the QuickBooks crew bills (filed
//          against the project, never an estimate) on their nearest payday; one
//          section per expense type with planned rows, actuals, receipts and a
//          spent bar. The three-bar money summary sits at the foot (12/9). List only
//          (Grid retired 12/9); invoice rows are edited in place.
//
// UI only: every save goes through the endpoints the old screens use
// (packages, payments, invoices, expenses, offers), so nothing is calculated
// differently. Dates read "Fri 12/18/26"; inputs take mm/dd/yy.
//
//   import { mountSchedulePanel } from "../utils/schedule-panel.js";
//   mountSchedulePanel(el, qboId, { parts: ["who"], tab: "crew", onChange, oldView });
//
// headSlot (12/8 Setup rebuild): an element outside the panel to draw the head
// in (the tiles sit in the page's own header card; no second project name).
// container._spJump(go) jumps the panel from outside: "who", "dates:first",
// "dates:<package id>", "est:<qbo id>", "tab:inv" / "tab:crew" / "tab:exp".
import { api } from "../api.js";
import { escapeHtml as esc } from "./html.js";
import "./estimate-pane.js";
import { mountAssignmentPanel } from "../pages/assignment-panel.js";
import { openEstimateOfferModal, openCrewSplitEditor, parseDateInput, parseNumInput, dailyBasis } from "../pages/billing.js";
import { mountPendingPlans } from "./pending-plans.js";
import { entryLabel, toDraftEntry } from "./crew-editor.js";

const ALL_PARTS = ["head", "needs", "who", "money"];
// 12/9 (owner): the money schedule opens as a list; Grid is a click away and the
// choice is remembered on this computer.

// ── formats ─────────────────────────────────────────────────────────────────
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const isoOf = (v) => (v ? String(v).slice(0, 10) : "");
const dObj = (iso) => { const [y, m, d] = isoOf(iso).split("-").map(Number); return new Date(y, (m || 1) - 1, d || 1); };
export const fmtD = (iso) => { if (!iso) return "—"; const [y, m, d] = isoOf(iso).split("-"); return `${DOW[dObj(iso).getDay()]} ${m}/${d}/${y.slice(2)}`; };
const mdy = (iso) => { if (!iso) return ""; const [y, m, d] = isoOf(iso).split("-"); return `${m}/${d}/${y.slice(2)}`; };
const money = (n) => (n == null || n === "" ? "—" : `${Number(n) < 0 ? "-" : ""}$${Math.round(Math.abs(Number(n))).toLocaleString("en-US")}`);
const qbUrl = (id) => `https://qbo.intuit.com/app/invoice?txnId=${encodeURIComponent(id)}`;
const DOTC = { realized: "#047857", committed: "#111827", retainage: "#7c3aed", partial: "#d97706" };
const money2 = (n) => `${Number(n) < 0 ? "-" : ""}$${Math.abs(Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const num2 = (v) => (v == null || v === "" ? "" : (Math.round(Number(v) * 100) / 100).toLocaleString("en-US", { maximumFractionDigits: 2 }));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pmName = (pm) => (pm ? (`${pm.first_name || ""} ${pm.last_name || ""}`.trim() || pm.email || `PM ${pm.id}`) : "");
const todayIso = () => { const t = new Date(); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`; };

// ── styles (scoped .sp-*; injected once, no Tailwind build needed) ───────────
const CSS = `
.sp{display:flex;flex-direction:column;gap:12px;color:#111827;font-size:13px}
.sp .card{background:#fff;border-radius:14px;border:1px solid rgba(0,0,0,.08);overflow:hidden}
.sp-head{display:flex;flex-wrap:wrap;gap:10px 18px;align-items:flex-end;padding:12px 14px}
.sp-title{flex:1 1 300px;min-width:0}
.sp-name{font-size:17px;font-weight:800;line-height:1.2}
.sp-sub{font-size:12px;color:rgba(0,0,0,.58);margin-top:3px;display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center}
.sp-tiles{display:flex;flex-wrap:wrap;gap:8px}
.sp-tile{background:#f4f6f8;border:1px solid rgba(0,0,0,.08);border-radius:12px;padding:7px 12px;min-width:118px}
.sp-tile .l{font-size:10px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:rgba(0,0,0,.5)}
.sp-tile .v{font-size:18px;font-weight:800;font-variant-numeric:tabular-nums}
.sp-tile .c{font-size:11px;color:rgba(0,0,0,.5)}
.sp-link{background:none;border:0;padding:0;color:#2563eb;font-weight:700;cursor:pointer;font-size:inherit;text-decoration:none}
.sp-link:hover{text-decoration:underline}
.sp-needs{display:flex;flex-wrap:wrap;gap:7px;align-items:center;padding:10px 14px}
.sp-needs-t{font-weight:800;font-size:13px;margin-right:2px}
.sp-chip{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;font-weight:700;border-radius:999px;padding:3px 9px;white-space:nowrap;border:1px solid transparent}
button.sp-chip{cursor:pointer}
button.sp-chip:hover{filter:brightness(.96);text-decoration:underline}
.sp-good{color:#065f46;background:#d1fae5;border-color:#a7f3d0}
.sp-warn{color:#92400e;background:#fef3c7;border-color:#fde68a}
.sp-bad{color:#9f1239;background:#ffe4e6;border-color:#fecdd3}
.sp-info{color:#075985;background:#e0f2fe;border-color:#bae6fd}
.sp-quiet{color:#334155;background:#f1f5f9;border-color:#e2e8f0}
.sp-sec-h{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;padding:12px 14px 8px}
.sp-sec-h h3{margin:0;font-size:15px;font-weight:800}
.sp-hint{font-size:11.5px;color:rgba(0,0,0,.55)}
.sp-tbl{width:100%;border-collapse:collapse}
.sp-tbl th{font-size:10px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:rgba(0,0,0,.52);text-align:left;padding:7px 10px;border-bottom:2px solid rgba(0,0,0,.22);white-space:nowrap;background:#fff}
.sp-tbl td{padding:8px 10px;border-bottom:1px solid rgba(0,0,0,.16);vertical-align:top;font-size:12.5px}
.sp-tbl tr.sp-grp td{background:#eef2f6;font-size:11.5px;font-weight:700;color:#334155;padding:6px 10px;border-top:2px solid rgba(0,0,0,.28);border-bottom:1px solid rgba(0,0,0,.2)}
.sp-tbl tr.sp-tot td{font-weight:800;background:#f8fafc;border-top:2px solid rgba(0,0,0,.35);border-bottom:0}
.sp-tbl tr.sp-pend td{background:#f8fafc;color:rgba(0,0,0,.62)}
.sp-tbl tr.sp-flag td{background:#fff5f6}
.sp-tbl tr.sp-hit td{animation:spHit 1.6s ease-out}
.sp-slot{gap:0}
.sp-slot .sp-head{padding:10px 0 0;border-top:1px solid rgba(0,0,0,.1);margin-top:10px}
.sp-slot .sp-title{flex:1 1 220px}
.sp-slot .sp-sub{margin-top:0}
.sp-slot [data-sp-histbox]{border:1px solid rgba(0,0,0,.12) !important;border-radius:10px;margin-top:8px}
.sp .card.sp-hitc{animation:spHitC 1.4s ease-out}
@keyframes spHitC{0%{box-shadow:0 0 0 3px #fbbf24}100%{box-shadow:0 0 0 0 transparent}}
@keyframes spHit{0%{background:#fde68a}100%{background:transparent}}
.sp-tbl .n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.sp-tbl .s{font-size:11px;color:rgba(0,0,0,.55);font-weight:500;margin-top:1px}
.sp-cell{cursor:pointer;border-radius:6px}
.sp-cell:hover{background:#eff6ff;box-shadow:inset 0 0 0 1px #93c5fd}
.sp-cell:focus-visible{outline:2px solid #2563eb;outline-offset:-2px}
.sp-paid{color:#047857;font-weight:700}
.sp-plan{color:#1d4ed8;font-weight:700}
.sp-hand{color:#b45309;font-weight:700}
.sp-est{font-weight:800;color:#2563eb;background:none;border:0;padding:0;cursor:pointer;font-size:inherit}
.sp-est:hover{text-decoration:underline}
.sp-click{cursor:pointer;border-bottom:1px dotted rgba(0,0,0,.35)}
.sp-click:hover{color:#1d4ed8;border-bottom-color:#1d4ed8}
.sp-x td{background:#fbfcfd;padding:0;border-bottom:2px solid rgba(0,0,0,.25)}
.sp-x-in{padding:6px 10px 10px;border-left:3px solid #4f7f61}
.sp-x-h{display:flex;align-items:center;gap:8px;padding:4px 2px 2px;font-size:12px;font-weight:800}
.sp-bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px 14px;border-top:1px solid rgba(0,0,0,.1);background:#f8fafc}
.sp-onsite{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;max-width:420px}
.sp-bar select.input{width:auto;min-width:170px;max-width:260px;flex:0 1 auto}
.sp-btn{font-size:12px;font-weight:700;color:#111827;background:#fff;border:1px solid rgba(0,0,0,.22);border-radius:8px;padding:5px 10px;cursor:pointer;white-space:nowrap}
.sp-btn:hover{background:#f1f5f9}
.sp-btn:disabled{opacity:.5;cursor:default}
.sp-go{color:#fff;background:#4f7f61;border-color:#4f7f61}
.sp-go:hover{background:#41694f}
.sp-seg{display:inline-flex;gap:3px;background:#f1f5f9;border-radius:10px;padding:3px}
.sp-seg button{font-size:12.5px;font-weight:700;border:0;border-radius:8px;padding:5px 11px;background:transparent;color:#334155;cursor:pointer}
.sp-seg button[aria-selected="true"]{background:#111827;color:#fff}
.sp-legend{margin-left:auto;display:flex;gap:10px;font-size:11.5px;color:rgba(0,0,0,.6)}
.sp-scroll{overflow-x:auto}
.sp-win{overflow-y:auto;border-top:1px solid rgba(0,0,0,.12)}
.sp-win thead th{position:sticky;top:0;z-index:1}
.sp-fold{border-top:1px solid rgba(0,0,0,.12)}
.sp-fold > button{width:100%;text-align:left;background:#fff;border:0;padding:11px 14px;font-size:13px;font-weight:800;color:#111827;cursor:pointer}
.sp-fold > button:hover{background:#f8fafc}
.sp-fold-body{padding:0 14px 12px}
.sp-housing{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center;padding:9px 14px;border-top:1px solid rgba(0,0,0,.12);background:#fffbeb;font-size:12px}
.sp-note{margin:0 14px;padding:7px 10px;border-radius:8px;background:#fff7ed;color:#9a3412;font-size:12px;font-weight:600}
.sp-hist td{font-size:12px}
.sp-pop{position:fixed;z-index:120;background:#fff;color:#111827;border:1px solid rgba(0,0,0,.18);border-radius:12px;box-shadow:0 14px 36px rgba(0,0,0,.25);width:min(430px,94vw);font-size:12.5px}
.sp-pop-h{display:flex;align-items:center;gap:8px;padding:9px 12px;border-bottom:1px solid rgba(0,0,0,.1);cursor:move;user-select:none;background:#f8fafc;border-radius:12px 12px 0 0}
.sp-pop-h b{flex:1;font-size:13px}
.sp-pop-x{background:none;border:0;font-size:18px;line-height:1;cursor:pointer;color:rgba(0,0,0,.5)}
.sp-pop-b{padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.sp-pop-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 10px}
.sp-pop label{display:flex;flex-direction:column;gap:3px;font-size:11px;font-weight:700;color:rgba(0,0,0,.6)}
.sp-pop label.w{grid-column:1/-1}
.sp-pop input,.sp-pop select{font-size:13px;border:1px solid rgba(0,0,0,.22);border-radius:8px;padding:5px 8px;color:#111827;background:#fff;font-weight:500}
.sp-pop .dw{display:flex;gap:4px;align-items:center}
.sp-pop .dw input{flex:1;min-width:0}
.sp-pop .dow{font-size:11px;color:rgba(0,0,0,.5);min-width:2.2em}
.sp-pop .cal{border:1px solid rgba(0,0,0,.2);background:#fff;border-radius:6px;padding:3px 6px;cursor:pointer;font-size:12px}
.sp-pop-f{display:flex;gap:8px;align-items:center;padding:9px 12px;border-top:1px solid rgba(0,0,0,.1)}
.sp-pop-err{color:#be123c;font-size:12px;font-weight:600}
.sp-menu{display:flex;flex-direction:column;padding:6px}
.sp-menu button{text-align:left;background:none;border:0;border-radius:6px;padding:7px 9px;font-size:12.5px;font-weight:600;color:#111827;cursor:pointer}
.sp-menu button:hover{background:#f1f5f9}
.sp-menu button.bad{color:#be123c}
.sp-bars{display:grid;grid-template-columns:140px 1fr 150px;gap:6px 10px;align-items:center;font-size:12px}
.sp-ret{color:#6d28d9;background:#f5f3ff;border-color:#ddd6fe}
.sp-todo{color:#047857;background:#fff;border-color:#6ee7b7}
.sp-es{border-top:1px solid rgba(0,0,0,.16)}
.sp-es-h{display:flex;flex-wrap:wrap;align-items:center;gap:5px 12px;padding:9px 14px;cursor:pointer;background:#f8fafc;user-select:none}
.sp-es-h:hover{background:#eef2f6}
.sp-es-h:focus-visible{outline:2px solid #2563eb;outline-offset:-2px}
.sp-es.open > .sp-es-h{background:#eef2f6;border-bottom:1px solid rgba(0,0,0,.12)}
.sp-es-h .car{font-size:11px;color:rgba(0,0,0,.5);width:10px}
.sp-es-h .t{font-weight:800;font-size:14px}
.sp-es-h .m{margin-left:auto;display:flex;flex-wrap:wrap;gap:5px 10px;align-items:center}
.sp-es-b{padding:2px 0 12px}
.sp-blk{margin:10px 14px 0;border:1px solid rgba(0,0,0,.14);border-radius:10px;overflow:hidden;background:#fff}
.sp-blk-h{display:flex;flex-wrap:wrap;align-items:center;gap:5px 10px;padding:7px 10px;background:#fbfcfd;border-bottom:1px solid rgba(0,0,0,.12);font-size:12px}
.sp-blk-h > b{font-size:12.5px;font-weight:800}
.sp-blk .sp-tbl td{padding:6px 10px}
.sp-blk .sp-win{border-top:0}
.sp-act{display:flex;flex-wrap:wrap;gap:5px 14px;align-items:center;padding:7px 10px;border-top:1px solid rgba(0,0,0,.1);font-size:12px;background:#fbfcfd}
.sp-act1{display:inline-flex;gap:6px;align-items:center}
.sp-hzrow{display:flex;flex-wrap:wrap;gap:6px 16px;align-items:center;padding:8px 14px;border-top:1px solid rgba(0,0,0,.12);background:#fffbeb;font-size:12px}
.sp-hz1{display:inline-flex;align-items:center;gap:5px}
.sp-seg.sm{padding:2px;border-radius:8px}
.sp-seg.sm button{font-size:11px;padding:2px 8px;border-radius:6px}
.sp-rl{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:baseline}
.sp-rl1{display:inline-flex;flex-wrap:wrap;gap:2px 5px;align-items:baseline;max-width:100%}
.sp-rl1 .s{max-width:340px}
.sp-blk .sp-tbl td:first-child{white-space:nowrap}
.sp-tbl tr.sp-day td{background:#eef2f6;font-size:12px;font-weight:700;color:#1f2937;border-top:2px solid rgba(0,0,0,.28)}
.sp-tbl tr.sp-day.next td{background:#ecfdf5}
.sp-bar-track{display:flex;height:12px;gap:2px;border-radius:4px;overflow:hidden;background:#e2e8f0}
.sp-sum{display:flex;flex-direction:column;gap:7px;padding:2px 14px 12px}
.sp-sum1{display:grid;grid-template-columns:150px minmax(0,1fr) 230px;gap:10px;align-items:center;font-size:12px}
.sp-sum1 .sl{font-weight:700;color:#111827;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sp-sum1 .sr{text-align:right;font-variant-numeric:tabular-nums;color:rgba(0,0,0,.6)}
.sp-sum1 .sr b{color:#111827}
.sp-sum1 .sr .s{font-size:10.5px;color:rgba(0,0,0,.5)}
.sp-meter{display:flex;height:18px;border-radius:6px;overflow:hidden;background:#f1f5f9;border:1px solid rgba(0,0,0,.08)}
.sp-meter span{display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:700;white-space:nowrap;overflow:hidden}
.sp-m-g{background:#059669;color:#fff}
.sp-m-b{background:#3b82f6;color:#fff}
.sp-m-lb{background:#bfdbfe;color:#1e3a8a}
.sp-m-r{background:#dc2626;color:#fff}
.sp-sum-k{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:11px;color:rgba(0,0,0,.55)}
.sp-sum-k i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:5px;vertical-align:-1px}
.sp-mini{display:inline-flex;width:90px;height:8px;border-radius:4px;overflow:hidden;background:#f1f5f9;vertical-align:middle}
.sp-mini span{height:100%}
.sp-sub-h{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px;padding:12px 14px 6px;border-top:1px solid rgba(0,0,0,.12)}
.sp-sub-h b{font-size:13px;font-weight:800}
.sp-acts{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center;padding:7px 14px 2px;font-size:11.5px;color:rgba(0,0,0,.6)}
.sp-tbl td.sp-qb{background:#f8fafc;border-left:1px dashed rgba(0,0,0,.15);white-space:nowrap}
.sp-tbl th:last-child{white-space:nowrap}
/* 12/9 (third pass): the invoice rows, edited in place */
.sp-ie{font:inherit;font-size:12.5px;color:#111827;background:transparent;border:1px solid transparent;border-radius:6px;padding:3px 6px;outline:none;width:100%;min-width:0}
.sp-ie:hover:not(:disabled){border-color:rgba(0,0,0,.22)}
.sp-ie:focus{border-color:#2563eb;background:#fff;box-shadow:0 0 0 2px #dbeafe}
.sp-ie:disabled{color:rgba(0,0,0,.6)}
.sp-ie.n{text-align:right;font-variant-numeric:tabular-nums;font-weight:700;width:7.4em}
.sp-ie.pct{text-align:right;width:3.6em;font-variant-numeric:tabular-nums;color:rgba(0,0,0,.6)}
.sp-dt{display:inline-flex;align-items:center;position:relative}
.sp-dt .sp-ie{width:6.6em;font-variant-numeric:tabular-nums;padding-right:22px}
.sp-dt button{position:absolute;right:4px;background:none;border:0;cursor:pointer;color:rgba(0,0,0,.38);padding:0;font-size:11px;line-height:1}
.sp-dt button:hover{color:#2563eb}
.sp-dt input[type=date]{position:absolute;left:0;bottom:0;opacity:0;width:0;height:0;pointer-events:none}
.sp-db{display:inline-flex;gap:4px;align-items:center;font-size:10px;font-weight:700;border-radius:5px;padding:1px 6px;margin:2px 0 0 6px;border:1px solid;white-space:nowrap}
.sp-db.auto{color:#075985;background:#f0f9ff;border-color:#bae6fd}
.sp-db.man{color:#92400e;background:#fffbeb;border-color:#fde68a}
.sp-db.qb{color:#334155;background:#f8fafc;border-color:#e2e8f0}
.sp-db button{background:none;border:0;padding:0;color:#2563eb;font-weight:800;cursor:pointer;font-size:10px}
.sp-tbl.sp-ms td{vertical-align:middle;padding:5px 8px;border-bottom:1px solid rgba(0,0,0,.09)}
.sp-tbl.sp-ms th{padding:6px 8px;border-bottom:1px solid rgba(0,0,0,.18)}
.sp-ms .dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:4px;flex:none}
.sp-ms .amt{display:inline-flex;align-items:center;gap:2px;white-space:nowrap}
.sp-delb{background:none;border:0;color:rgba(0,0,0,.3);cursor:pointer;font-size:13px;padding:0 2px}
.sp-delb:hover{color:#be123c}
.sp-delb.armed{color:#be123c;font-size:11px;font-weight:700}
.sp-msum{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;padding:7px 14px;font-size:11.5px;color:rgba(0,0,0,.58);font-variant-numeric:tabular-nums}
.sp-msum.bad{background:#fff1f2;color:#9f1239;border-top:1px solid #fecdd3;border-bottom:1px solid #fecdd3}
.sp-madd{padding:6px 14px 8px}
.sp-madd .sp-link{font-size:12px}
.sp-acts-d{border-top:1px solid rgba(0,0,0,.1);background:#fbfcfd}
.sp-acts-d > summary{cursor:pointer;list-style:none;padding:8px 14px;font-size:10.5px;font-weight:800;letter-spacing:.05em;text-transform:uppercase;color:rgba(0,0,0,.5);user-select:none}
.sp-acts-d > summary::-webkit-details-marker{display:none}
.sp-acts-d > summary:hover{color:#111827}
.sp-acts-d .car{display:inline-block;transition:transform .15s;margin-right:5px}
.sp-acts-d[open] > summary .car{transform:rotate(90deg)}
.sp-acts-d .sp-tbl{background:#fff}
.sp-terms{display:inline-flex;align-items:center;gap:4px;font-size:10.5px;font-weight:800;letter-spacing:.04em;text-transform:uppercase;color:#047857;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:999px;padding:2px 10px;cursor:pointer}
.sp-terms:hover{background:#d1fae5}
.sp-qbl{color:#2563eb;font-weight:700;text-decoration:none}
.sp-qbl:hover{text-decoration:underline}
.sp-footer{border-top:2px solid rgba(0,0,0,.14);background:#fbfcfd;padding-top:10px}
.sp-footer .sp-sum-h{padding:0 14px 6px;font-size:10.5px;font-weight:800;letter-spacing:.05em;text-transform:uppercase;color:rgba(0,0,0,.5)}
.sp-tl{display:inline-block;width:150px;height:8px;background:#e2e8f0;border-radius:4px;position:relative;vertical-align:middle;margin:0 6px 0 8px;overflow:hidden}
.sp-tl i{position:absolute;top:0;bottom:0;background:#4f7f61;border-radius:3px}
.sp-days{font-weight:600;color:#334155}
@media (max-width:700px){.sp-sum1{grid-template-columns:minmax(0,1fr);gap:3px}.sp-sum1 .sr{text-align:left}}
`;
(function inject() {
  if (typeof document === "undefined" || document.getElementById("sp-css")) return;
  const s = document.createElement("style");
  s.id = "sp-css"; s.textContent = CSS;
  document.head.appendChild(s);
})();

const tone = (x) => (x.paid ? "sp-paid" : x.hand ? "sp-hand" : "sp-plan");
// One customer invoice's status as a coloured pill (the old billing card's colours):
// paid green, sent sky, partly sent amber, past due rose, retainage violet, to bill
// outlined green. Worked out from the same status the panel already gets.
function invPill(m) {
  const t = m.tier, lbl = String(m.status_label || "");
  if (t === "retainage" || m.status === "retainage") return chip(`Retainage held${Number(m.retainage_held) ? ` · ${money(m.retainage_held)}` : ""}`, "ret");
  if (t === "realized" || m.status === "paid") return chip("Paid", "good");
  const today = todayIso(), due = isoOf(m.due_date);
  const sent = t === "committed" || t === "partial" || m.status === "sent" || m.status === "partial";
  if (sent && due && due < today) return chip(`Past due · ${Math.round((dObj(today) - dObj(due)) / 864e5)}d`, "bad");
  if (m.status === "partial" || t === "partial" || lbl.startsWith("Partial")) return chip(lbl.startsWith("Partial") ? lbl : "Partly sent", "warn");
  if (sent) return chip("Sent · A/R", "info");
  const inv = isoOf(m.invoice_date);
  if (inv && inv < today) return chip("To bill · date passed", "warn");
  return chip(lbl || "To bill", "todo");
}
const INV_RANK = { bad: 5, warn: 4, info: 3, todo: 2, ret: 1, good: 0 };
const chip = (t, tone = "quiet", attrs = "") => `<span class="sp-chip sp-${tone}" ${attrs}>${esc(t)}</span>`;

// ── the floating editor (popover at the cell; drag by its header) ────────────
let _pop = null;
function closePop() { if (_pop) { _pop.cleanup(); _pop = null; } }

function openPop(anchor, { title, body, foot, onMount, width }) {
  closePop();
  const el = document.createElement("div");
  el.className = "sp-pop";
  if (width) el.style.width = width;
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-label", title);
  el.innerHTML = `<div class="sp-pop-h" data-drag><b>${esc(title)}</b><button type="button" class="sp-pop-x" data-pop-x aria-label="Close">×</button></div>
    <div class="sp-pop-b">${body}</div>${foot ? `<div class="sp-pop-f">${foot}</div>` : ""}`;
  document.body.appendChild(el);
  // place it next to the cell, inside the window
  const r = anchor.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight;
  let x = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
  let y = r.bottom + 6;
  if (y + h > window.innerHeight - 8) y = Math.max(8, r.top - h - 6);
  el.style.left = `${x}px`; el.style.top = `${y}px`;
  // drag
  const head = el.querySelector("[data-drag]");
  head.addEventListener("mousedown", (e) => {
    if (e.target.closest("[data-pop-x]")) return;
    const sx = e.clientX, sy = e.clientY, ox = el.offsetLeft, oy = el.offsetTop;
    const mv = (ev) => { el.style.left = `${Math.min(Math.max(0, ox + ev.clientX - sx), window.innerWidth - 60)}px`; el.style.top = `${Math.min(Math.max(0, oy + ev.clientY - sy), window.innerHeight - 40)}px`; };
    const up = () => { document.removeEventListener("mousemove", mv); document.removeEventListener("mouseup", up); };
    document.addEventListener("mousemove", mv); document.addEventListener("mouseup", up);
    e.preventDefault();
  });
  const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); closePop(); } };
  const onDown = (e) => { if (!el.contains(e.target) && !anchor.contains(e.target)) closePop(); };
  document.addEventListener("keydown", onKey, true);
  setTimeout(() => document.addEventListener("mousedown", onDown, true), 0);
  el.querySelector("[data-pop-x]").addEventListener("click", closePop);
  _pop = { el, cleanup: () => { document.removeEventListener("keydown", onKey, true); document.removeEventListener("mousedown", onDown, true); el.remove(); } };
  // calendar buttons + live weekday next to each date input
  el.querySelectorAll("[data-dw]").forEach((w) => {
    const txt = w.querySelector("input[type=text]"), hid = w.querySelector("input[type=date]"), dow = w.querySelector(".dow");
    const upd = () => { try { const iso = parseDateInput(txt.value); dow.textContent = iso ? DOW[dObj(iso).getDay()] : ""; } catch (_) { dow.textContent = "?"; } };
    txt.addEventListener("input", upd); upd();
    w.querySelector(".cal").addEventListener("click", () => {
      try { hid.value = parseDateInput(txt.value) || ""; } catch (_) { hid.value = ""; }
      hid.onchange = () => { if (hid.value) { txt.value = mdy(hid.value); upd(); } };
      try { hid.showPicker(); } catch (_) { hid.click(); }
    });
  });
  if (onMount) onMount(el);
  el.querySelector("input:not([type=hidden]):not([type=date]),select,button.sp-go")?.focus();
  return el;
}
const dateField = (name, label, iso, cls = "") => `<label class="${cls}">${esc(label)}<span class="dw" data-dw><input type="text" name="${name}" value="${mdy(iso)}" placeholder="mm/dd/yy" autocomplete="off"><span class="dow"></span><button type="button" class="cal" title="Pick a date">📅</button><input type="date" tabindex="-1" style="position:absolute;opacity:0;width:0;height:0;pointer-events:none"></span></label>`;
const textField = (name, label, val, cls = "", ph = "") => `<label class="${cls}">${esc(label)}<input type="text" name="${name}" value="${esc(val ?? "")}" placeholder="${esc(ph)}" autocomplete="off"></label>`;
const moneyField = (name, label, val, cls = "") => `<label class="${cls}">${esc(label)}<input type="text" inputmode="decimal" name="${name}" value="${num2(val)}" style="text-align:right" autocomplete="off"></label>`;
const VIA_OPTS = `<option value="phone">Phone call</option><option value="email">Email</option><option value="text">Text</option><option value="in_person">In person</option><option value="other">Other</option>`;
function popErr(el, msg) { let e = el.querySelector(".sp-pop-err"); if (!e) { e = document.createElement("span"); e.className = "sp-pop-err"; el.querySelector(".sp-pop-f")?.prepend(e); } e.textContent = msg; }
function busy(btn, on) { if (btn) { btn.disabled = on; } }

// ── state per mounted container ──────────────────────────────────────────────
function uiOf(container, opts) {
  if (!container._sp) container._sp = { tab: opts.tab || "inv", view: {}, all: {}, folds: {}, x: null, xEl: null, hist: false, roll: false };
  return container._sp;
}

export async function mountSchedulePanel(container, qboId, opts = {}) {
  const parts = new Set(opts.parts || ALL_PARTS);
  const ui = uiOf(container, opts);
  // one kind only (an old-view Schedules card mounts just the money with a tab)
  ui.only = opts.tab && !parts.has("who") ? opts.tab : null;
  if (!container.querySelector(".sp")) container.innerHTML = `<div class="sp"><div class="card" style="padding:14px" class="sp-hint">Loading the assignment and schedule…</div></div>`;
  const q = encodeURIComponent(qboId);
  let D;
  try {
    const [b, pk, f] = await Promise.all([
      api(`/billing/project/${q}`),
      api(`/packages/${q}`).catch(() => null),
      api(`/schedule-panel/${q}/facts`).catch(() => ({})),
    ]);
    const iid = opts.internalId || f.internal_id || null;
    const bundle = iid ? await api(`/assignment/bundle?qbo_customer_id=${encodeURIComponent(iid)}`).catch(() => null) : null;
    D = { b, pk, f, bundle, iid };
  } catch (e) {
    container.innerHTML = `<div class="sp"><div class="card" style="padding:14px;color:#be123c">Couldn't load the assignment and schedule: ${esc(e?.message || e)}</div></div>`;
    return;
  }
  container._spData = D;
  render(container, qboId, D, parts, ui, opts);
}

function render(container, qboId, D, parts, ui, opts) {
  const { b, pk, f, bundle } = D;
  const p = b.project || {}, est = b.estimates || { accepted: [] }, kpis = b.kpis || {};
  const accepted = est.accepted || [];
  const pms = (bundle && bundle.project_managers) || [];
  const companies = (bundle && bundle.companies) || [];
  const crewName = (id) => { const c = (b.crews || []).find((x) => String(x.id) === String(id)); return c ? c.label : ""; };
  const pkEst = (qid) => (pk?.estimates || []).find((e) => String(e.qbo_id) === String(qid));
  const accOf = (qid) => accepted.find((a) => String(a.qbo_id) === String(qid));
  const canSendOf = (a) => !!(a && a.qbo_id && a.crew_id && (a.crew_installments || []).length && (!a.offer || a.offer.status === "declined" || a.offer.status === "replaced"));
  const openOffer = (a, send) => openEstimateOfferModal({ entityId: qboId, a, project: p, crewLabel: crewName(a.crew_id) || "the crew",
    canSend: !!send, modes: !!send, onSent: (kind) => reload(kind === "assign" ? "assign" : "money") });
  const closed = !!p.books_closed;

  // keep an open expander (a mounted assignment editor) across re-renders
  const keepX = ui.xEl;
  if (keepX) keepX.remove();

  const html = [];
  const oldLink = !parts.has("head") && opts.oldView ? `<button type="button" class="sp-link" style="font-size:11.5px;color:rgba(0,0,0,.5);order:9;margin-left:auto" data-sp-old>Use the old view</button>` : "";
  // ── head ──
  let headHtml = "";
  if (parts.has("head")) {
    const pmIds = [...new Set((pk?.estimates || []).filter((e) => e.accepted && e.pm_id).map((e) => String(e.pm_id)))];
    const pmTxt = pmIds.map((id) => pmName(pms.find((x) => String(x.id) === id))).filter(Boolean).join(", ");
    const prof = f.est_profit;
    const slotted = !!opts.headSlot;
    // 12/9 (owner): labor days. Quoted = the estimators' labor days (crew-days) on
    // each accepted estimate's Pipeline row; planned = weekdays inside the
    // packages' date ranges, less days off (packages/service.spans_and_days).
    const accE = (pk?.estimates || []).filter((x) => x.accepted);
    const qd = r2(accE.reduce((s, x) => s + (Number(x.labor_days) || 0), 0));
    const qMiss = accE.filter((x) => !Number(x.labor_days)).map((x) => `#${x.doc_number}`);
    const anyPlan = (pk?.packages || []).some((x) => x.planned_days != null);
    const plDays = (pk?.packages || []).reduce((s, x) => s + (Number(x.planned_days) || 0), 0);
    const daysTip = `Quoted: the estimators' labor days (crew-days) from each accepted estimate's Pipeline row (the Quoting Metrics workbook or the app's quoting).${qMiss.length ? ` Not quoted: ${qMiss.join(", ")}.` : ""} Planned: weekdays (Mon-Fri) inside the packages' date ranges, less days off; overage days not counted.`;
    headHtml = `<div class="${slotted ? "sp-headin" : "card"}"><div class="sp-head">
      <div class="sp-title">${slotted ? "" : `<div class="sp-name">${esc(p.name || "Project")}</div>`}
        <div class="sp-sub"><span>${esc(p.customer_name || "")}</span>${pmTxt ? `<span>PM ${esc(pmTxt)}</span>` : ""}<span>${p.start_date ? `${fmtD(p.start_date)} – ${fmtD(p.end_date)}` : "No dates yet"}</span>
          <button type="button" class="sp-link" data-sp-hist>${ui.hist ? "Hide edit history" : "Edit history"}</button>
          ${opts.oldView && !slotted ? `<button type="button" class="sp-link" style="color:rgba(0,0,0,.5)" data-sp-old>Use the old view</button>` : ""}</div></div>
      <div class="sp-tiles">
        <div class="sp-tile"><div class="l">Contract</div><div class="v">${money(est.contract_total)}</div></div>
        <div class="sp-tile"><div class="l">Collected</div><div class="v">${money(est.collected)}</div>${est.open_ar ? `<div class="c">${money(est.open_ar)} open A/R</div>` : ""}</div>
        <div class="sp-tile"><div class="l">Crew left to pay</div><div class="v">${money(kpis.crew_left)}</div></div>
        <div class="sp-tile" title="Same as the Projects Dashboard: accepted estimates minus their estimated cost (QuickBooks)"><div class="l">Est. profit</div><div class="v" style="${prof != null && prof < 0 ? "color:#be123c" : ""}">${prof == null ? "—" : money(prof)}</div><div class="c">${f.est_margin_pct != null ? `${f.est_margin_pct}% margin` : "no estimate cost yet"}</div></div>
        <div class="sp-tile" title="${esc(daysTip)}"><div class="l">Labor days</div><div class="v">${qd ? num2(qd) : "—"}<span style="font-size:11px;font-weight:600;color:rgba(0,0,0,.5)"> ${qd ? "quoted" : "not quoted"}</span></div>
          <div class="c">${anyPlan ? `${plDays} planned work days` : "dates not set"}</div>${qd && qMiss.length ? `<div class="c">${qMiss.length} estimate${qMiss.length === 1 ? "" : "s"} not quoted</div>` : ""}</div>
      </div></div>
      ${ui.hist ? `<div data-sp-histbox style="border-top:1px solid rgba(0,0,0,.1);max-height:320px;overflow:auto"><div class="sp-hint" style="padding:10px 14px">Loading…</div></div>` : ""}</div>`;
    if (!slotted) html.push(headHtml);
  }

  // ── needs a look ──
  const needs = [];
  if (parts.has("needs")) {
    if (!p.has_dates) needs.push({ t: "No dates yet: set the dates", tone: "warn", go: "who" });
    for (const a of accepted.filter((x) => !x.confirmed)) needs.push({ t: `Estimate #${a.doc} accepted after setup: check it`, tone: "warn", go: `est:${a.qbo_id}` });
    for (const e of (pk?.estimates || []).filter((x) => x.accepted && !x.placed)) needs.push({ t: `New estimate #${e.doc_number}: check its package`, tone: "warn", go: `dates:${e.package_id}` });
    for (const a of accepted) {
      const o = a.offer;
      if (o && o.status === "crew_accepted") needs.push({ t: `#${a.doc}: crew accepted in the portal, approve it`, tone: "bad", go: `est:${a.qbo_id}` });
      else if (a.crew_id && (a.crew_installments || []).length && (!o || o.status === "declined" || o.status === "replaced") && !closed) needs.push({ t: `Crew offer not sent: #${a.doc}`, tone: "warn", go: `est:${a.qbo_id}` });
      const hz = Number(a.crew_housing) || 0, left = r2(hz - (Number(a.crew_housing_placed) || 0));
      if (hz && Math.abs(left) > 0.5 && !closed) needs.push({ t: left > 0 ? `#${a.doc}: ${money(left)} housing to place` : `#${a.doc}: housing over by ${money(-left)}`, tone: "warn", go: `crew:${a.qbo_id}` });
      const tot = r2((a.crew_installments || []).reduce((s, i) => s + (Number(i.amount) || 0), 0));
      const tgt = (Number(a.labor) || 0) + (Number(a.crew_housing_placed) || 0);
      const kept = a.crew_sum_ok_total != null && Math.abs(Number(a.crew_sum_ok_total) - tot) < 0.5;
      if (!closed && !a.crew_covered_by && (a.crew_installments || []).length && Math.abs(tot - tgt) > 1 && !kept) needs.push({ t: `#${a.doc}: crew pay ${tot > tgt ? "over" : "short"} by ${money(Math.abs(tot - tgt))}`, tone: "bad", go: `crew:${a.qbo_id}` });
      if (!closed && a.labor > 0 && !(a.crew_installments || []).length && !a.crew_covered_by) needs.push({ t: `#${a.doc}: crew pay not scheduled`, tone: "warn", go: `crew:${a.qbo_id}` });
      if (!closed && a.crew_schedule_id && a.crew_dates_confirmed === false) needs.push({ t: `#${a.doc}: check the pay dates`, tone: "quiet", go: `crew:${a.qbo_id}` });
      if (a.schedule_sum_state && a.schedule_sum_state !== "ok" && Math.abs(Number(a.schedule_off) || 0) > 1) needs.push({ t: `#${a.doc}: invoices ${Number(a.schedule_off) > 0 ? "over" : "short"} by ${money(Math.abs(a.schedule_off))}`, tone: "bad", go: `inv:${a.qbo_id}` });
    }
    for (const c of (est.pending_cos || [])) needs.push({ t: `Pending change order #${c.doc_number || c.co_number} · ${money(c.amount)} · not approved yet`, tone: "info", go: "pending" });
    for (const x of (pk?.job_schedule || [])) {
      if (!x.schedule_item_id) needs.push({ t: `Job Schedule has a visit the app doesn't (${mdy(x.visit?.[0])})`, tone: "quiet", go: "dates:first" });
      else if (Object.keys(x.changes || {}).some((k) => k !== "status")) {
        const pkg = (pk.packages || []).find((pp) => (pp.line_ids || []).includes(x.schedule_item_id));
        needs.push({ t: `Job Schedule differs (${mdy(x.visit?.[0])} – ${mdy(x.visit?.[1])}): use it or keep the app's`, tone: "quiet", go: `dates:${pkg ? pkg.id : "first"}` });
      }
    }
    if (p.drift && p.drift.length) needs.push({ t: `Schedule is out of date: ${p.drift.join("; ")}`, tone: "info", go: "refresh", btn: "↻ Refresh now" });
    if (p.appears_complete) needs.push({ t: "Looks complete: every invoice is billed and paid", tone: "good", go: "closeout", btn: "Open Project Closeout" });
    html.push(`<div class="card"><div class="sp-needs"><span class="sp-needs-t">Needs a look</span>${needs.length
      ? needs.map((n, i) => `<button type="button" class="sp-chip sp-${n.tone}" data-sp-go="${esc(n.go)}" data-i="${i}">${esc(n.t)}${n.btn ? ` · <u>${esc(n.btn)}</u>` : ""}</button>`).join("")
      : `<span class="sp-chip sp-good">Nothing right now</span>`}
      <span class="sp-hint" style="margin-left:auto">Each chip jumps to its row.</span></div></div>`);
  }

  // ── who and when ──
  if (parts.has("who")) html.push(whoHtml());
  // ── money ──
  if (parts.has("money")) html.push(moneyHtml());

  // the pending change-order plans keep their list across re-renders that only
  // fold or switch a view (they reload only after a save: D.gen moves on)
  const oldPcp = container.querySelector("[data-sp-pcp]");
  const keepPcp = oldPcp && oldPcp.dataset.gen === String(D.gen || 0) && oldPcp.childElementCount ? oldPcp : null;
  if (keepPcp) keepPcp.remove();
  container.innerHTML = `<div class="sp">${html.join("")}</div>`;
  const root = container.firstElementChild;
  let headRoot = null;
  if (opts.headSlot && headHtml) {
    opts.headSlot.innerHTML = `<div class="sp sp-slot">${headHtml}</div>`;
    headRoot = opts.headSlot.firstElementChild;
  }

  // re-attach the open expander
  if (keepX && ui.x) {
    const slot = root.querySelector(`[data-sp-xslot="${ui.x}"]`);
    if (slot) { slot.appendChild(keepX); const tr0 = slot.closest("tr"); if (tr0) tr0.hidden = false; } else { ui.x = null; ui.xEl = null; }
  }
  if (ui.hist) loadHistory((headRoot || root).querySelector("[data-sp-histbox]"));
  const pcp = root.querySelector("[data-sp-pcp]");
  if (pcp && keepPcp) pcp.replaceWith(keepPcp);
  else if (pcp) { pcp.dataset.gen = String(D.gen || 0); mountPendingPlans(pcp, qboId, { mode: "crew", openOffer: openEstimateOfferModal }); }
  // the payday roll-up opens at the next payday (paid ones stay above, a scroll away)
  if (!ui.all.roll) {
    const win = root.querySelector("[data-sp-rollwin]"), nx = win && win.querySelector("tr.sp-day.next");
    if (nx) win.scrollTop = Math.max(0, nx.offsetTop - (win.querySelector("thead")?.offsetHeight || 0));
  }

  // ── who: html ──
  function whoHtml() {
    if (!pk || !(pk.packages || []).length) {
      return `<div class="card"><div class="sp-sec-h"><h3>Who and when</h3></div><div style="padding:0 14px 12px" class="sp-hint">${D.iid ? "This job has no packages yet: the dates editor below sets them." : "Opens once the project is in QuickBooks."}</div>
        ${D.iid ? `<div style="padding:0 6px 8px" data-sp-legacy></div>` : ""}</div>`;
    }
    const rows = [];
    for (const pkg of pk.packages) {
      const mine = (pk.estimates || []).filter((e) => e.package_id === pkg.id && e.accepted);
      const notCounted = (pk.estimates || []).filter((e) => e.package_id === pkg.id && !e.accepted && e.status !== "Pending");
      rows.push(`<tr class="sp-grp"><td colspan="7"><span>${esc(pkg.name)}</span> · ${pkg.start ? `${fmtD(pkg.start)} – ${fmtD(pkg.end)}` : "No dates yet"}${pkgTimeline(pkg)}${pkgDays(pkg)} · ${mine.length} estimate${mine.length === 1 ? "" : "s"} · ${money(pkg.accepted_total)}
        <button type="button" class="sp-link" style="margin-left:8px;font-size:11.5px" data-sp-x="dates:${pkg.id}">${ui.x === `dates:${pkg.id}` ? "Close dates" : "Dates, ranges & details"}</button>
        <button type="button" class="sp-link" style="margin-left:8px;font-size:11.5px" data-sp-x="crew:${pkg.id}">${ui.x === `crew:${pkg.id}` ? "Close crew" : "Crew on site"}</button>
        ${notCounted.length ? `<span class="s" style="font-weight:500;margin-left:8px">Not counted: ${notCounted.map((e) => `#${esc(e.doc_number)} (${esc((e.status || "").toLowerCase() || "not accepted")})`).join(", ")}</span>` : ""}</td></tr>`);
      rows.push(xRow(`dates:${pkg.id}`), xRow(`crew:${pkg.id}`));
      for (const e of mine) rows.push(estRow(e, pkg));
    }
    const pend = (pk.estimates || []).filter((e) => !e.accepted && e.status === "Pending");
    const pmOpts = `<option value="">Pick a PM…</option>${pms.map((x) => `<option value="${x.id}">${esc(pmName(x))}</option>`).join("")}`;
    const coOpts = `<option value="">Pick a crew company…</option>${companies.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join("")}`;
    return `<div class="card" data-sp-who>
      <div class="sp-sec-h"><h3>Who and when</h3>${oldLink}<span class="sp-hint">Grouped by package (estimates that share dates). Click an estimate # to see its lines. Click a PM to change it; click Dates or Crew to open the full editor under the row.</span></div>
      <div class="sp-scroll"><table class="sp-tbl"><thead><tr><th>Estimate</th><th>Dates</th><th>PM</th><th>Crew</th><th class="n">Crew labor</th><th>Crew offer</th><th></th></tr></thead>
        <tbody>${rows.join("")}
        ${pend.length || (est.pending_cos || []).length ? `<tr class="sp-grp" data-sp-row="pending"><td colspan="7">Pending, not approved yet · not in the forecast</td></tr>
          ${pend.map((e) => `<tr class="sp-pend"><td><button type="button" class="sp-est" data-est-pane="${esc(e.qbo_id)}">#${esc(e.doc_number)}</button> <span>${e.change_order ? "Change order" : "Estimate"}</span><div class="s">${esc(e.status)} · ${money(e.total)}</div></td>
            <td colspan="6" class="sp-hint">Plan it (tentative dates and crew pay) and send a conditional offer below.</td></tr>`).join("")}
          <tr><td colspan="7" style="padding:0 8px 8px;border-bottom:0"><div data-sp-pcp></div></td></tr>` : ""}
        </tbody></table></div>
      ${closed ? "" : `<div class="sp-bar">
        <span class="sp-hint" style="font-weight:700;color:#111827">Every estimate:</span>
        <select class="input text-xs py-1" data-sp-pmall>${pmOpts}</select><button type="button" class="sp-btn" data-sp-pmall-go>Set PM for all</button>
        <select class="input text-xs py-1" data-sp-crewall>${coOpts}</select><button type="button" class="sp-btn" data-sp-crewall-go>Set crew for all</button>
        <span class="sp-hint">Estimates whose package has no dates are skipped for the crew.</span>
      </div>`}
    </div>`;
  }
  // 12/9 (owner): the package's date ranges as a small bar, gaps left empty, and
  // what the gaps are (a weekend between two ranges, or a real break)
  function pkgTimeline(pkg) {
    const sp = pkg.spans || [];
    if (!pkg.start || !sp.length) return "";
    const t0 = dObj(sp[0].start).getTime(), t1 = dObj(sp[sp.length - 1].end).getTime() + 864e5, w = Math.max(1, t1 - t0);
    const seg = sp.map((x) => { const a0 = dObj(x.start).getTime(), z = dObj(x.end).getTime() + 864e5; return `<i style="left:${((a0 - t0) / w) * 100}%;width:${Math.max(1.5, ((z - a0) / w) * 100)}%"></i>`; }).join("");
    const gaps = [];
    for (let i = 1; i < sp.length; i++) {
      const g0 = addDays(sp[i - 1].end, 1), g1 = addDays(sp[i].start, -1);
      let wk = true; for (let d = g0; d <= g1; d = addDays(d, 1)) { const dw = dObj(d).getDay(); if (dw !== 0 && dw !== 6) { wk = false; break; } }
      gaps.push(`${wk ? "weekend" : "break"} ${mdy(g0).slice(0, 5)}${g1 !== g0 ? `–${mdy(g1).slice(0, 5)}` : ""}`);
    }
    const tip = `${sp.length} date range${sp.length === 1 ? "" : "s"}: ${sp.map((x) => `${mdy(x.start)} – ${mdy(x.end)}`).join(", ")}`;
    return `<span class="sp-tl" title="${esc(tip)}">${seg}</span>${gaps.length ? `<span style="font-weight:500">${esc(gaps.slice(0, 2).join(", ") + (gaps.length > 2 ? ` +${gaps.length - 2} more` : ""))}</span>` : ""}`;
  }
  function pkgDays(pkg) {
    const q = pkg.quoted_days, pl = pkg.planned_days, miss = pkg.quoted_missing || [];
    const tip = `Planned: weekdays (Mon-Fri) inside this package's date ranges, less its days off (overage not counted). Quoted: the estimators' labor days (crew-days) on the Pipeline row of each accepted estimate in this package.${miss.length ? ` Not quoted: ${miss.map((d) => `#${d}`).join(", ")}.` : ""}`;
    return ` · <span class="sp-days" title="${esc(tip)}">${pl != null ? `${pl} planned work days` : "dates not set"} · ${q != null ? `${num2(q)} quoted crew-days` : "not quoted"}${q != null && miss.length ? ` (+${miss.length} not quoted)` : ""}</span>`;
  }
  function xRow(key) {
    return `<tr class="sp-x" ${ui.x === key ? "" : "hidden"}><td colspan="7"><div data-sp-xslot="${esc(key)}"></div></td></tr>`;
  }
  function estRow(e, pkg) {
    const a = accOf(e.qbo_id) || {};
    const pm = pms.find((x) => String(x.id) === String(e.pm_id));
    const o = a.offer || e.offer;
    const lab = Number(a.labor ?? e.contract_labor) || 0;
    const dr = a.offer_daily;
    const labHtml = dr ? `Est. ${money(lab)}<div class="s">${esc(`${dr.days} day${Number(dr.days) === 1 ? "" : "s"} × ${money(dr.rate)}`)}, paid for days worked</div>` : `${money(lab)}${Number(a.crew_housing) ? `<div class="s">+ ${money(a.crew_housing)} housing</div>` : ""}`;
    const split = e.crew_split;
    const crewTxt = split ? `Split: ${split.map((s) => `${s.name} ${Math.round(s.pct)}%`).join(" · ")}` : (e.crew_name || "");
    const onsite = onsiteOf(pkg.id);
    const flag = !a.confirmed && a.qbo_id ? " sp-flag" : "";
    return `<tr class="${flag}" data-sp-row="est:${esc(e.qbo_id)}">
      <td><button type="button" class="sp-est" data-est-pane="${esc(e.qbo_id)}" title="See this estimate line by line">#${esc(e.doc_number)}</button> ${e.change_order ? chip("Change order", "quiet") : chip("Original", "info")}
        <div class="s">${money(e.total)}${e.accepted_date ? ` · accepted ${fmtD(e.accepted_date)}` : ""}${a.pass_through ? " · pass-through" : ""}</div></td>
      <td><span class="sp-click" data-sp-x="dates:${pkg.id}" tabindex="0" role="button" title="Dates, ranges, days off and job details">${pkg.start ? `${fmtD(pkg.start)} – ${fmtD(pkg.end)}` : "No dates yet"}</span>${e.placed === false ? `<div class="s" style="color:#92400e">new: check its package</div>` : ""}</td>
      <td><span class="sp-click" data-sp-pm="${esc(e.qbo_id)}" tabindex="0" role="button">${pm ? esc(pmName(pm)) : `<span style="color:rgba(0,0,0,.4)">— assign</span>`}</span></td>
      <td><span class="sp-click" data-sp-x="crew:${pkg.id}" tabindex="0" role="button" title="Crew company paid, boss, leads, slots, split">${crewTxt ? esc(crewTxt) : `<span style="color:rgba(0,0,0,.4)">— assign</span>`}</span>
        ${onsite ? `<div class="s sp-onsite" title="${esc(onsite)}">${esc(onsite)}</div>` : e.crew_id ? `<div class="s" style="color:#92400e">lead not picked yet</div>` : ""}</td>
      <td class="n">${labHtml}</td>
      <td>${offerChip(o, a)}</td>
      <td class="n">${closed ? "" : offerBtn(e.qbo_id, a, o)}</td>
    </tr>`;
  }
  // 12/9 (owner): one "Send offer" button; how it goes out (the crew portal, email,
  // or already sent outside the app) is picked in the offer window. After it's sent
  // the button opens the follow-up actions (accepted, withdraw, change, approve).
  function offerBtn(qid, a, o) {
    const st = o && o.status;
    if (st === "crew_accepted") return `<button type="button" class="sp-btn sp-go" data-sp-offer="${esc(qid)}">Approve…</button>`;
    if (canSendOf(a)) return `<button type="button" class="sp-btn" data-sp-send="${esc(qid)}" title="Opens the offer: send it in the app, email it, or record that it went out another way">${st === "replaced" ? "Send revised offer" : "Send offer"}</button>`;
    if (!o) return `<button type="button" class="sp-btn" style="color:rgba(0,0,0,.45)" data-sp-offer="${esc(qid)}" title="${!a.crew_id ? "Pick the crew company first" : "Build the crew pay first"}">Send offer</button>`;
    return `<button type="button" class="sp-btn" data-sp-offer="${esc(qid)}">Offer ▾</button>`;
  }
  function onsiteOf(pkgId) {
    if (!bundle) return "";
    const lines = (bundle.schedule_items || []).filter((it) => it.package_id === pkgId && it.status !== "canceled");
    const names = [];
    for (const it of lines) for (const w of (it.active_work_crews || [])) {
      let nm = "";
      try { const d = toDraftEntry(bundle, w); nm = entryLabel(bundle, d) + (d.slot_code ? ` (${d.slot_code})` : ""); } catch (_) { nm = w.crew_name || ""; }
      if (nm && !names.includes(nm)) names.push(nm);
    }
    return names.length ? `On site${names.length > 2 ? ` (${names.length})` : ""}: ${names.join(", ")}` : "";
  }
  function offerChip(o, a) {
    if (!a || !a.qbo_id) return chip("—", "quiet");
    if (o) {
      const m = { sent: ["Sent, no answer", "info"], accepted: ["Accepted", "good"], crew_accepted: ["Crew accepted: approve", "bad"], declined: ["Declined", "bad"], withdrawn: ["Withdrawn", "quiet"], replaced: ["Changing the offer", "warn"] }[o.status];
      if (m) return chip(m[0], m[1]) + (o.sent_at || o.responded_at ? `<div class="s">${fmtD(o.responded_at || o.sent_at)}</div>` : "");
    }
    if (!a.crew_id) return chip("No crew yet", "quiet");
    if (!(a.crew_installments || []).length) return chip("Build crew pay first", "quiet");
    return chip("Not sent", "warn");
  }

  // ── money: html ──
  // 12/9 (owner, second pass): tabs again (Invoices | Crew pay | Expenses), as in
  // the first version, and each tab carries its OWN QuickBooks actuals (no lumped
  // "Actuals in QuickBooks" list):
  //   Invoices  one section per estimate: the invoice schedule (click to change)
  //             and, on the same row, the QuickBooks invoice that billed it
  //             (number, date, amount, balance, status pill). QuickBooks invoices
  //             that aren't on the schedule are listed under it.
  //   Crew pay  set up per estimate (offer, payments, housing, split), then every
  //             payment rolled up by pay Friday and crew company: that's how OPI
  //             pays. QuickBooks files crew bills against the PROJECT, never an
  //             estimate (12/9 check: 30 of 1,151 project-tagged Contract Labor
  //             lines name an estimate; 254 bills cover several projects), so the
  //             actuals sit against the roll-up: each bill goes to its crew
  //             company's nearest payday, with a paid-vs-scheduled bar per company.
  //   Expenses  one section per expense type: the planned rows, what QuickBooks
  //             has (and receipts not in QuickBooks yet), a spent-vs-planned bar.
  // Money summary on top: one bar each for customer invoices, crew payments and
  // project expenses (paid green, billed blue, left light blue), totals at the end.
  function secOpen(k, dflt) { const v = ui.folds[k]; return v == null ? dflt : !!v; }
  function curTab() { return ui.only || (["inv", "crew", "exp"].includes(ui.tab) ? ui.tab : "inv"); }
  function moneyHtml() {
    const only = ui.only, tab = curTab();
    const tabs = [["inv", "Invoices"], ["crew", "Crew pay"], ["exp", "Expenses"]];
    const nSec = tab === "inv" ? accepted.length : tab === "crew" ? crewRowsN() : ((b.expenses && b.expenses.by_category) || []).length;
    const head = `<div class="sp-sec-h"><h3>Money schedule</h3>${oldLink}
        ${only ? "" : `<div class="sp-seg" role="tablist">${tabs.map(([k, l]) => `<button type="button" role="tab" aria-selected="${k === tab}" data-sp-tab="${k}">${l}</button>`).join("")}</div>`}
        ${nSec > 1 ? `<span class="sp-hint"><button type="button" class="sp-link" data-sp-secall="1">Open all</button> · <button type="button" class="sp-link" data-sp-secall="0">Close all</button></span>` : ""}
        ${tab === "inv" ? `<span class="sp-hint">Type in any field to change it: it saves when you leave the field.</span>`
          : `<span class="sp-hint">Click any amount to change it.</span>
        <span class="sp-legend"><span><b style="color:#047857">■</b> paid</span><span><b style="color:#1d4ed8">■</b> planned</span><span><b style="color:#b45309">■</b> changed by hand</span></span>`}
      </div>`;
    if (!accepted.length && !((b.expenses && b.expenses.by_category) || []).length) {
      return `<div class="card" data-sp-money>${head}<div class="sp-hint" style="padding:4px 14px 12px">No accepted estimates yet: the schedules start when one is accepted.</div></div>`;
    }
    const body = tab === "inv" ? invTab() : tab === "crew" ? crewTab() : expTab();
    // 12/9 (owner): scheduling first; the burn-down meters sit at the foot
    return `<div class="card" data-sp-money>${head}<div data-sp-tabbody="${tab}">${body}</div>${only ? "" : `<div class="sp-footer"><div class="sp-sum-h">Money so far</div>${summaryHtml()}</div>`}</div>`;
  }
  function crewRowsN() { return accepted.filter((x) => (Number(x.labor) || 0) > 0 || (x.crew_installments || []).length).length; }

  // ── money summary: three bars ──
  function sumBar(label, segs, right) {
    const tot = segs.reduce((s, x) => s + Math.max(0, x.v), 0);
    const parts = tot > 0.5 ? segs.filter((x) => x.v > 0.5).map((x) => { const pct = (x.v / tot) * 100; return `<span class="sp-m-${x.c}" style="width:${pct}%" title="${esc(x.t)}">${pct > 16 ? esc(x.t) : ""}</span>`; }).join("") : "";
    return `<div class="sp-sum1"><span class="sl">${esc(label)}</span><div class="sp-meter">${parts}</div><span class="sr">${right}</span></div>`;
  }
  function summaryHtml() {
    const con = Number(est.contract_total) || 0, inv = Math.min(Number(est.invoiced_qbo) || 0, Math.max(con, Number(est.invoiced_qbo) || 0)), col = Number(est.collected) || 0;
    const crewEst = accepted.reduce((s, a) => s + (Number(a.labor) || 0), 0) || Number(b.crew && b.crew.contract_labor) || 0;
    const crewPaid = Number(b.crew && b.crew.paid_qbo) || 0;
    const ex = b.expenses || {}, exEst = Number(ex.estimate_total) || 0;
    const rec = r2((f.receipts || []).reduce((s, r) => s + (Number(r.amount) || 0), 0));
    const exSp = r2((Number(ex.spent_qbo) || 0) + rec);
    return `<div class="sp-sum">
      ${sumBar("Customer invoices", [
        { v: col, c: "g", t: `${money(col)} paid` },
        { v: Math.max(0, inv - col), c: "b", t: `${money(inv - col)} billed, not paid` },
        { v: Math.max(0, con - inv), c: "lb", t: `${money(con - inv)} to bill` },
      ], `<b>${money(col)}</b> paid of ${money(con)}`)}
      ${sumBar("Crew payments", [
        { v: Math.min(crewPaid, crewEst), c: "g", t: `${money(Math.min(crewPaid, crewEst))} paid` },
        { v: Math.max(0, crewEst - crewPaid), c: "lb", t: `${money(crewEst - crewPaid)} left` },
        { v: Math.max(0, crewPaid - crewEst), c: "r", t: `${money(crewPaid - crewEst)} over` },
      ], `<b>${money(crewPaid)}</b> paid of ${money(crewEst)}`)}
      ${sumBar("Project expenses", [
        { v: Math.min(exSp, exEst), c: "g", t: `${money(Math.min(exSp, exEst))} spent` },
        { v: Math.max(0, exEst - exSp), c: "lb", t: `${money(exEst - exSp)} left` },
        { v: Math.max(0, exSp - exEst), c: "r", t: `${money(exSp - exEst)} over` },
      ], `<b>${money(exSp)}</b> spent of ${money(exEst)}${rec ? `<div class="s">incl. ${money(rec)} receipts not in QuickBooks yet</div>` : ""}`)}
      <div class="sp-sum-k"><span><i class="sp-m-g"></i>paid / spent</span><span><i class="sp-m-b"></i>billed, not paid yet</span><span><i class="sp-m-lb"></i>scheduled / left</span><span><i class="sp-m-r"></i>over the estimate</span></div>
    </div>`;
  }
  // a small paid/left/over meter (sections' headers)
  function miniMeter(done, plan, title) {
    const tot = Math.max(done, plan) || 1, d = Math.min(done, plan);
    return `<span class="sp-mini" title="${esc(title || "")}"><span class="sp-m-g" style="width:${(d / tot) * 100}%"></span><span class="sp-m-lb" style="width:${(Math.max(0, plan - done) / tot) * 100}%"></span><span class="sp-m-r" style="width:${(Math.max(0, done - plan) / tot) * 100}%"></span></span>`;
  }
  function secHead(key, open, inner, title) {
    return `<div class="sp-es-h" data-sp-fold="${esc(key)}" data-sp-row="${esc(key)}" role="button" tabindex="0" aria-expanded="${open}" title="${esc(title || (open ? "Fold this away" : "Open it"))}"><span class="car" aria-hidden="true">${open ? "▾" : "▸"}</span>${inner}</div>`;
  }

  // ── Invoices tab ──
  function actPill(x) {
    const bal = Number(x.balance) || 0, amt = Number(x.amount) || 0, ret = Number(x.retainage) || 0, today = todayIso();
    if (bal <= 0.5) return chip("Paid", "good");
    if (x.status === "Retainage" || (ret > 0.5 && bal <= ret + 0.5)) return chip(`Retainage held · ${money(ret || bal)}`, "ret");
    const due = isoOf(x.due_date);
    if (due && due < today) return chip(`Past due · ${Math.round((dObj(today) - dObj(due)) / 864e5)}d`, "bad");
    if (bal < amt - 0.5) return chip(`Part paid · ${money(bal)} open`, "warn");
    return chip("Sent · A/R", "info");
  }
  function termsLabel(a) {
    const ps = (a.milestones || []).map((m) => Math.round((Number(m.pct) || 0) * 10) / 10).filter((x) => x > 0);
    return `${ps.length ? ps.join(" / ") : "No split"} · net-${a.net_days ?? (b.terms && b.terms.net_days) ?? 30}`;
  }
  // k: "ms" = an invoice milestone, "qbo" = a QuickBooks invoice's expected-paid date
  function ieDate(k, id, field, iso) {
    const dis = closed ? "disabled" : "";
    return `<span class="sp-dt"><input class="sp-ie" data-ie="${field}" data-k="${k}" data-id="${esc(id)}" data-date type="text" inputmode="numeric" placeholder="mm/dd/yy" value="${mdy(iso)}" ${dis}><button type="button" data-ie-pick tabindex="-1" title="Pick a date" aria-label="Pick a date" ${dis}>📅</button><input type="date" tabindex="-1" aria-hidden="true"></span>`;
  }
  // where the row's dates come from (the auto-date design): the package dates and
  // OPI's billing history, a person (manual), or the QuickBooks invoice it billed
  function basisChip(m) {
    if (m.qbo_invoice_id || m.date_basis === "invoice") return m.qbo_invoice_doc ? `<span class="sp-db qb" title="This row is QuickBooks invoice #${esc(m.qbo_invoice_doc)}: its dates and amount follow the invoice">from invoice #${esc(m.qbo_invoice_doc)}</span>` : "";
    if (m.date_basis === "manual") return `<span class="sp-db man" title="A person set these dates, so the app won't move them when the package dates change">manual dates${closed ? "" : `<button type="button" data-sp-autodates="${m.id}" title="Hand the dates back to the app: the package dates and how long customers take to pay">↺ auto</button>`}</span>`;
    return `<span class="sp-db auto" title="Set by the app from this estimate's package dates (deposit at the PO, mobilization at the start, final at the end) and how long customers have taken to pay. They move with the dates until the invoice is sent or someone types a date.">auto</span>`;
  }
  function msExpected(m, a) {
    if (!m.qbo_invoice_id) return ieDate("ms", m.id, "expected_paid_date", m.expected_paid_date);
    const x = (a.invoice_actuals || []).find((y) => String(y.qbo_id) === String(m.qbo_invoice_id));
    if (!x || Number(x.balance) <= 0.01 || x.status === "Retainage") return `<span class="sp-hint" style="padding:0 7px">${x && Number(x.balance) <= 0.01 ? "paid" : "—"}</span>`;
    return ieDate("qbo", x.qbo_id, "expected_paid_date", x.expected_paid_date || x.due_date);
  }
  function msRow(m, a) {
    const dis = closed ? "disabled" : "";
    const pct = m.pct != null && m.pct !== "" ? Math.round(Number(m.pct) * 10) / 10 : "";
    const hand = (m.edited || m.amount_edited) && m.date_basis !== "manual";
    return `<tr data-sp-ms data-estval="${Number(a.value) || 0}" data-sp-row="ms:${m.id}">
      <td style="min-width:250px"><span style="display:flex;align-items:center"><span class="dot" style="background:${DOTC[m.tier] || "#10b981"}"></span><input class="sp-ie" style="font-weight:700" data-ie="label" data-k="ms" data-id="${m.id}" value="${esc(m.label || "")}" ${dis}></span></td>
      <td class="n"><span class="amt"><input class="sp-ie n" data-ie="amount" data-k="ms" data-id="${m.id}" data-num inputmode="decimal" value="${m.amount != null ? num2(m.amount) : ""}" ${dis}><input class="sp-ie pct" data-ie="pct" data-k="ms" data-id="${m.id}" data-num inputmode="decimal" value="${pct}" title="Percent of the estimate" ${dis}><span class="sp-hint">%</span></span></td>
      <td style="white-space:nowrap">${ieDate("ms", m.id, "invoice_date", m.invoice_date)}${basisChip(m)}</td>
      <td>${ieDate("ms", m.id, "due_date", m.due_date)}</td>
      <td>${msExpected(m, a)}</td>
      <td style="white-space:nowrap">${invPill(m)}${hand ? ` ${chip("✎ edited", "warn", 'title="Changed by hand: kept when the schedule refreshes"')}` : ""}</td>
      <td class="n">${closed ? "" : `<button type="button" class="sp-delb" data-sp-delms="${m.id}" title="Remove this milestone">✕</button>`}</td>
    </tr>`;
  }
  function invTab() {
    const M = invModel();
    if (!M.rows.length) return `<div class="sp-hint" style="padding:4px 14px 12px">No accepted estimates yet.</div>`;
    const inv = accepted.reduce((s, a) => s + (a.invoice_actuals || []).reduce((x, y) => x + (Number(y.amount) || 0), 0), 0);
    return M.rows.map(invSection).join("")
      + `<table class="sp-tbl"><tbody><tr class="sp-tot"><td>${M.rows.length} estimate${M.rows.length === 1 ? "" : "s"} · invoices scheduled</td><td class="n">${money(M.rows.reduce((s, r) => s + r.total, 0))}</td><td class="n" style="width:40%">billed in QuickBooks ${money(inv)} · collected ${money(est.collected)}</td></tr></tbody></table>`;
  }
  function worstOf(ms) {
    let worst = "", wr = -1;
    for (const m of ms) { const h = invPill(m), tn = (h.match(/sp-chip sp-(\w+)/) || [])[1]; if ((INV_RANK[tn] ?? -1) > wr) { wr = INV_RANK[tn] ?? -1; worst = h; } }
    return worst;
  }
  // 12/9 (owner, third pass): the old Setup's invoice card in the new look. Header:
  // estimate #, terms pill, the QuickBooks invoices (click to open), paid / to bill,
  // status, adds up, contract. Body: the milestone rows edited in place, the Σ line,
  // "+ Add invoice milestone", then the QuickBooks invoices folded underneath.
  function invSection(r) {
    const a = r.a, q = String(a.qbo_id), e = pkEst(q), key = `inv:${q}`;
    const ms = a.milestones || [], acts = a.invoice_actuals || [];
    const worst = worstOf(ms), wr = INV_RANK[(worst.match(/sp-chip sp-(\w+)/) || [])[1]] ?? -1;
    const open = secOpen(key, accepted.length <= 3 || !ms.length || !!r.bad || wr >= 4);
    const allPaid = ms.length && ms.every((m) => m.tier === "realized" || m.status === "paid");
    const links = acts.map((x) => `<a class="sp-qbl" href="${qbUrl(x.qbo_id)}" target="_blank" rel="noopener" title="Open invoice #${esc(x.doc_number || "")} in QuickBooks: ${money(x.amount)}, ${fmtD(x.txn_date)}">#${esc(x.doc_number || "—")}</a>`).join(", ");
    const head = secHead(key, open, `<span class="t">Estimate <button type="button" class="sp-est" data-est-pane="${esc(q)}" title="See this estimate line by line">#${esc(a.doc)}</button></span>
      ${e && e.change_order ? chip("Change order", "quiet") : ""}
      <span class="sp-hint">${a.accepted_date ? `Accepted ${fmtD(a.accepted_date)}` : "Accepted (no date in QuickBooks)"}</span>
      ${a.confirmed === false ? chip("Needs review", "warn", 'title="Accepted after the job was set up: check its invoice schedule"') : chip("Confirmed", "good")}
      ${a.schedule_id ? `<button type="button" class="sp-terms" data-sp-terms="${esc(q)}" title="Invoice terms for this estimate: pick a preset or type your own split and net days">${esc(termsLabel(a))} ▾</button>` : ""}
      <span class="m">
        ${links ? `<span class="sp-hint">Invoice${acts.length === 1 ? "" : "s"} ${links}</span>` : ""}
        ${Number(a.paid) > 0.5 ? `<span style="color:#047857;font-weight:700">${money(a.paid)} paid</span>` : ""}
        ${Number(a.sent_ar) > 0.5 ? `<span style="font-weight:700">${money(a.sent_ar)} sent · A/R</span>` : ""}
        ${Number(a.retainage_held) > 0.5 ? `<span style="color:#6d28d9;font-weight:700">${money(a.retainage_held)} retainage held</span>` : ""}
        ${Number(a.to_bill) > 0.5 ? `<span style="color:#059669;font-weight:700">${money(a.to_bill)} to bill</span>` : ""}
        ${allPaid ? chip("All paid", "good") : wr >= 3 ? worst : ""}${r.check || ""}
        <b style="font-size:14px;border-left:1px solid rgba(0,0,0,.15);padding-left:10px">${money(a.value)}</b>${a.pass_through ? ` <span class="sp-hint">pass-through</span>` : ""}
      </span>`, open ? "Fold this estimate's invoices away" : "Open this estimate's invoice schedule");
    if (!open) return `<div class="sp-es">${head}</div>`;
    const tot = r2(ms.reduce((s, m) => s + (Number(m.amount) || 0), 0)), val = Number(a.value) || 0;
    const off = r2(tot - val), pct = val ? Math.round((tot / val) * 1000) / 10 : 0;
    let sum = "";
    if (ms.length && Math.abs(off) <= 0.5) sum = `<div class="sp-msum" title="Rows nobody set by hand adjust so the schedule always totals the estimate">Σ ${money2(tot)} of ${money2(val)} (${pct}%) ${chip("Adds up to the estimate", "good")}</div>`;
    else if (ms.length && a.schedule_sum_state === "overbilled") sum = `<div class="sp-msum bad"><b>Invoiced ${money2(Math.abs(off))} over the estimate.</b> QuickBooks invoices total more than estimate #${esc(a.doc)} (Σ ${money2(tot)} of ${money2(val)}). Raise the estimate or add a change-order estimate in QuickBooks.</div>`;
    else if (ms.length) sum = `<div class="sp-msum bad"><b>Σ ${money2(tot)} of ${money2(val)} (${pct}%): ${money2(Math.abs(off))} ${off < 0 ? "short of" : "over"} the estimate.</b> Rows with an amount typed by hand don't adjust on their own.${a.schedule_id && !closed ? ` <button type="button" class="sp-btn" data-sp-autobal="${a.schedule_id}" title="Clear the hand-typed amounts on rows not invoiced yet so they add up to the estimate again (dates and names are kept)">Balance automatically</button>` : ""}</div>`;
    const actTot = r2(acts.reduce((s, x) => s + (Number(x.amount) || 0), 0));
    const actuals = acts.length ? `<details class="sp-acts-d" data-sp-qbfold="${esc(q)}"${ui.folds[`qb:${q}`] ? " open" : ""}><summary><span class="car">▸</span>Actual invoices in QuickBooks <span style="color:rgba(0,0,0,.35)">(${acts.length})</span></summary>
      <div class="sp-scroll" style="padding:0 10px 10px"><table class="sp-tbl"><thead><tr><th>Invoice #</th><th>Sent</th><th>Due</th><th title="When the cash is expected. The same date as the invoice's row above; Cash Flow uses it (blank = the due date). Saved in the app only.">Expected paid</th><th class="n">Amount</th><th class="n">Open</th><th>Status</th></tr></thead><tbody>
      ${acts.map((x) => `<tr><td><a class="sp-qbl" href="${qbUrl(x.qbo_id)}" target="_blank" rel="noopener" title="Open in QuickBooks">#${esc(x.doc_number || "—")} ↗</a></td><td>${fmtD(x.txn_date)}</td><td>${fmtD(x.due_date)}</td>
        <td>${Number(x.balance) > 0.01 && x.status !== "Retainage" ? ieDate("qbo", x.qbo_id, "expected_paid_date", x.expected_paid_date || x.due_date) + (!x.expected_paid_date ? `<div class="s">the due date</div>` : "") : `<span class="sp-hint">—</span>`}</td>
        <td class="n">${money(x.amount)}</td><td class="n">${Number(x.balance) > 0.5 ? money(x.balance) : "–"}</td><td>${actPill(x)}</td></tr>`).join("")}
      <tr class="sp-tot"><td colspan="4">Total invoiced <span class="sp-hint" style="font-weight:500">vs ${money(val)} on the estimate</span></td><td class="n">${money(actTot)}</td><td colspan="2"></td></tr></tbody></table></div></details>`
      : `<div class="sp-hint" style="padding:8px 14px;border-top:1px solid rgba(0,0,0,.08)">No invoices in QuickBooks for this estimate yet.</div>`;
    return `<div class="sp-es open">${head}<div class="sp-es-b" style="padding-bottom:0">
      ${ms.length ? `<div class="sp-scroll"><table class="sp-tbl sp-ms"><thead><tr><th>Milestone</th><th class="n">Amount · %</th><th>Invoice date</th><th>Due date</th><th>Expected paid</th><th>Status</th><th></th></tr></thead><tbody>${ms.map((m) => msRow(m, a)).join("")}</tbody></table></div>`
        : `<div class="sp-hint" style="padding:8px 14px">No invoice schedule yet.</div>`}
      ${sum}
      ${a.schedule_id && !closed ? `<div class="sp-madd"><button type="button" class="sp-link" data-sp-add="milestone" data-sid="${a.schedule_id}">+ Add invoice milestone</button></div>` : ""}
      ${actuals}
    </div></div>`;
  }

  // ── Crew pay tab ──
  function companyOf(crewId) {
    const c = (b.crews || []).find((x) => String(x.id) === String(crewId));
    if (!c) return "No crew yet";
    if (c.is_company) return c.name;
    const co = (b.crews || []).find((x) => String(x.id) === String(c.company_id));
    return co ? co.name : (c.parent_name || c.name);
  }
  function normV(x) { return String(x || "").toLowerCase().replace(/[^a-z0-9]/g, ""); }
  function vendorCompany(v, names) {
    const nv = normV(v);
    if (!nv) return null;
    for (const n of names) { const nn = normV(n); if (nn && (nv.includes(nn) || nn.includes(nv))) return n; }
    const fw = String(v).toLowerCase().split(/\s+/)[0];
    for (const n of names) if (fw.length > 2 && String(n).toLowerCase().split(/\s+/)[0] === fw) return n;
    return null;
  }
  // every crew payment by pay Friday × crew company, and each QuickBooks crew bill
  // filed under its company's nearest payday (bill date vs the pay Friday or the
  // crew-invoice date, within 3 weeks)
  function crewActuals(M) {
    const pays = [];
    for (const r of M.rows) for (const c of r.cells) pays.push({ c, a: c.a, co: companyOf(c.a.crew_id) });
    const names = [...new Set(pays.map((x) => x.co).concat(accepted.filter((a) => a.crew_id).map((a) => companyOf(a.crew_id))))];
    const days = {};
    for (const x of pays) { const k = `${x.c.date || ""}|${x.co}`; (days[k] || (days[k] = { date: x.c.date || "", co: x.co, pays: [], bills: [] })).pays.push(x); }
    for (const g of Object.values(days)) g.lead = Math.max(...g.pays.map((x) => Number(x.a.crew_invoice_lead_days ?? 7)));
    const bills = ((b.crew && b.crew.actuals) || []).map((x) => ({ ...x, co: vendorCompany(x.vendor, names) }));
    const loose = [];
    for (const bl of bills) {
      let best = null, bd = 1e9;
      if (bl.co && bl.date) {
        for (const g of Object.values(days)) {
          if (g.co !== bl.co || !g.date) continue;
          const dd = Math.min(Math.abs(dObj(bl.date) - dObj(g.date)), Math.abs(dObj(bl.date) - dObj(addDays(g.date, -g.lead)))) / 864e5;
          if (dd < bd) { bd = dd; best = g; }
        }
      }
      if (best && bd <= 21) best.bills.push(bl); else loose.push({ ...bl, why: !bl.co ? "vendor isn't a crew company on this job" : "no payday within 3 weeks" });
    }
    return { days: Object.values(days), bills, loose };
  }
  function crewTab() {
    const M = crewModel();
    const setup = M.rows.length ? M.rows.map(crewSection).join("") : `<div class="sp-hint" style="padding:4px 14px 12px">No estimate has contract labor to pay.</div>`;
    return `${housingRow()}
      <div class="sp-sub-h"><b>Set up by estimate</b><span class="sp-hint">each estimate's offer, payments, housing and crew split</span></div>
      ${setup}
      <div class="sp-sub-h"><b>By payday</b><span class="sp-hint">every payment by pay Friday and crew company (how OPI pays), and what QuickBooks paid. QuickBooks files crew bills against the project, not an estimate.</span></div>
      ${rollHtml(M)}`;
  }
  function offerInline(o, a) { return offerChip(o, a).replace(/<div class="s">([^<]*)<\/div>/, ` <span class="sp-hint">$1</span>`); }
  function crewSection(r) {
    const a = r.a, q = String(a.qbo_id), key = `crew:${q}`, o = a.offer;
    const open = secOpen(key, crewRowsN() <= 3 || !!r.state || !!(o && o.status === "crew_accepted"));
    const dr = a.offer_daily;
    const head = secHead(key, open, `<span class="t"><button type="button" class="sp-est" data-est-pane="${esc(q)}" title="See this estimate line by line">#${esc(a.doc)}</button></span>
      <span class="sp-hint"><b style="color:#111827">${esc(crewName(a.crew_id) || "No crew yet")}</b>${dr ? ` · ${money(dr.rate)}/day, est. ${dr.days} days` : ""}</span>
      <span class="m">${offerInline(o, a)}${closed ? "" : offerBtn(q, a, o)}<span class="sp-hint"><b style="color:#111827">${money(r.total)}</b> · ${r.cells.length} payment${r.cells.length === 1 ? "" : "s"}</span>${r.check || ""}</span>`,
      open ? "Fold this estimate's crew pay away" : "Open this estimate's crew payments");
    if (!open) return `<div class="sp-es">${head}</div>`;
    return `<div class="sp-es open">${head}<div class="sp-es-b">
      <div class="sp-acts">${r.sub}${r.add ? ` · ${r.add}` : ""}</div>
      ${estList("crew", [r], key)}
    </div></div>`;
  }
  function rollHtml(M) {
    const A = crewActuals(M);
    if (!A.days.length && !A.bills.length) return `<div class="sp-hint" style="padding:4px 14px 12px">No crew payments scheduled yet.</div>`;
    const dates = [...new Set(A.days.map((g) => g.date))].sort((x, y) => (x || "9999").localeCompare(y || "9999"));
    const today = todayIso(), next = dates.find((d) => d && d >= today);
    const showAll = !!ui.all.roll;
    const out = [];
    for (const d of dates) {
      const gs = A.days.filter((g) => g.date === d).sort((x, y) => x.co.localeCompare(y.co));
      const st = r2(gs.reduce((s, g) => s + g.pays.reduce((x, p) => x + p.c.amount, 0), 0));
      const pd = r2(gs.reduce((s, g) => s + g.bills.reduce((x, y) => x + (Number(y.amount) || 0), 0), 0));
      const lead = Math.max(...gs.map((g) => g.lead || 7));
      out.push(`<tr class="sp-day${d === next ? " next" : ""}"><td colspan="3">${d ? fmtD(d) : "No pay date yet"}${d === next ? ` <span class="sp-hint" style="color:#047857">next payday</span>` : ""}
        <span class="sp-hint" style="font-weight:600"> · ${gs.reduce((s, g) => s + g.pays.length, 0)} payment${gs.reduce((s, g) => s + g.pays.length, 0) === 1 ? "" : "s"}${d ? ` · crew invoices by ${fmtD(addDays(d, -lead))}` : ""}</span></td>
        <td class="n">${money(st)}</td><td class="n">${pd ? money(pd) : ""}</td><td></td></tr>`);
      for (const g of gs) {
        const s1 = r2(g.pays.reduce((x, p) => x + p.c.amount, 0)), p1 = r2(g.bills.reduce((x, y) => x + (Number(y.amount) || 0), 0));
        const hz = r2(g.pays.reduce((x, p) => x + (p.c.housing || 0), 0));
        const stt = p1 > 0.5 && p1 >= s1 - 0.5 ? chip(p1 > s1 + 0.5 ? `paid · ${money(p1 - s1)} more` : "paid", p1 > s1 + 0.5 ? "warn" : "good")
          : p1 > 0.5 ? chip(`${money(s1 - p1)} not paid yet`, "warn")
          : g.pays.every((p) => p.c.paid) ? chip("paid", "good")
          : d && d < today ? chip("no bill in QuickBooks", "bad") : chip("planned", "info");
        out.push(`<tr data-sp-row="pay:${esc(d)}:${esc(g.co)}"><td style="font-weight:700">${esc(g.co)}</td>
          <td><div class="sp-rl">${g.pays.map((x) => `<span class="sp-rl1"><button type="button" class="sp-est" data-est-pane="${esc(x.a.qbo_id)}">#${esc(x.a.doc)}</button>${cellHtml({ ...x.c, sub: "" })}</span>`).join("")}</div></td>
          <td class="n">${hz ? `<span class="s">incl. ${money(hz)} housing</span>` : ""}</td>
          <td class="n" style="font-weight:800">${money(s1)}</td>
          <td class="n">${g.bills.length ? g.bills.map((y) => `<div title="${esc(`${y.vendor || ""}${y.doc ? ` · bill #${y.doc}` : ""}`)}">${money(y.amount)} <span class="s">${fmtD(y.date)}</span></div>`).join("") : `<span class="sp-hint">–</span>`}</td>
          <td>${stt}</td></tr>`);
      }
    }
    const tot = r2(A.days.reduce((s, g) => s + g.pays.reduce((x, p) => x + p.c.amount, 0), 0));
    const paidAll = r2(A.bills.reduce((s, y) => s + (Number(y.amount) || 0), 0));
    // paid vs scheduled per crew company (every bill from that company's vendor)
    const cos = [...new Set(A.days.map((g) => g.co).concat(A.bills.filter((y) => y.co).map((y) => y.co)))].sort();
    const burn = cos.map((co) => {
      const s = r2(A.days.filter((g) => g.co === co).reduce((x, g) => x + g.pays.reduce((y, p) => y + p.c.amount, 0), 0));
      const p = r2(A.bills.filter((y) => y.co === co).reduce((x, y) => x + (Number(y.amount) || 0), 0));
      return `<div class="sp-sum1"><span class="sl">${esc(co)}</span><div class="sp-meter">${s || p ? `<span class="sp-m-g" style="width:${(Math.min(p, s) / Math.max(p, s, 1)) * 100}%">${Math.min(p, s) / Math.max(p, s, 1) > 0.18 ? `${money(Math.min(p, s))} paid` : ""}</span><span class="sp-m-lb" style="width:${(Math.max(0, s - p) / Math.max(p, s, 1)) * 100}%">${Math.max(0, s - p) / Math.max(p, s, 1) > 0.18 ? `${money(s - p)} left` : ""}</span><span class="sp-m-r" style="width:${(Math.max(0, p - s) / Math.max(p, s, 1)) * 100}%"></span>` : ""}</div><span class="sr"><b>${money(p)}</b> paid of ${money(s)} scheduled${p > s + 0.5 ? ` <span style="color:#be123c;font-weight:700">${money(p - s)} over</span>` : ""}</span></div>`;
    }).join("");
    const loose = A.loose.length ? `<div class="sp-sub-h" style="padding-top:4px"><b>Crew bills not matched to a payday</b><span class="sp-hint">${A.loose.length} bill${A.loose.length === 1 ? "" : "s"} · ${money(A.loose.reduce((s, y) => s + (Number(y.amount) || 0), 0))}: counted in "paid" above, check where they belong</span></div>
      <div class="sp-scroll"><table class="sp-tbl"><thead><tr><th>Date</th><th>Vendor</th><th>Bill</th><th class="n">Amount</th><th>Why</th></tr></thead><tbody>${A.loose.map((y) => `<tr><td>${fmtD(y.date)}</td><td>${esc(y.vendor || "—")}</td><td>${y.doc ? `#${esc(y.doc)}` : "—"}</td><td class="n">${money(y.amount)}</td><td class="sp-hint">${esc(y.why)}</td></tr>`).join("")}</tbody></table></div>` : "";
    return `${A.days.length ? `<div class="sp-win" data-sp-rollwin style="max-height:${showAll ? "none" : "460px"}"><table class="sp-tbl"><thead><tr><th>Pay Friday · crew company</th><th>Estimates (click an amount to change it)</th><th class="n"></th><th class="n">Scheduled</th><th class="n">Paid in QuickBooks</th><th>Status</th></tr></thead>
        <tbody>${out.join("")}</tbody></table></div>
      <table class="sp-tbl"><tbody><tr class="sp-tot"><td>Crew pay · ${dates.length} payday${dates.length === 1 ? "" : "s"}</td><td class="n">${money(tot)} scheduled</td><td class="n" style="width:34%">${money(paidAll)} paid in QuickBooks</td></tr></tbody></table>
      ${dates.length > 5 ? `<div class="sp-bar" style="border-top:0;padding-top:6px"><button type="button" class="sp-btn" data-sp-all="roll">${showAll ? "Shrink the window" : `Show all ${dates.length} paydays`}</button></div>` : ""}` : ""}
      ${burn ? `<div class="sp-sum" style="border-top:1px solid rgba(0,0,0,.1);padding-top:10px"><div class="sp-hint" style="font-weight:700;color:#334155">Paid vs scheduled, by crew company</div>${burn}</div>` : ""}
      ${loose}`;
  }

  // ── Expenses tab ──
  function expTab() {
    const M = expModel();
    const cats = (b.expenses && b.expenses.by_category) || [];
    const recs = f.receipts || [];
    const extra = [...new Set(recs.map((x) => x.type))].filter((t) => !cats.some((c) => c.category === t));
    const all = cats.concat(extra.map((t) => ({ category: t, estimated: 0, actual: 0, weekly: [], actuals: [], by_estimate: [] })));
    if (!all.length) return `<div class="sp-hint" style="padding:4px 14px 12px">No expense lines on the estimates to plan from.</div>`;
    return all.map((c) => expSection(c, M.rows.filter((r) => r.key.startsWith(`exp:${c.category}:`)), recs, all.length)).join("");
  }
  function expActs(c, recs) {
    const q = (c.actuals || []).map((x) => ({ date: x.date, who: x.vendor, item: x.source_item && x.source_item !== c.category ? x.source_item : "", doc: x.doc, amount: Number(x.amount) || 0, src: x.type || "QuickBooks" }));
    const r = recs.filter((x) => x.type === c.category).map((x) => ({ date: x.date, who: x.vendor, item: "", doc: "", amount: x.amount, src: "Receipt", rec: true }));
    return q.concat(r).sort((x, y) => String(x.date || "").localeCompare(String(y.date || "")));
  }
  function expActTable(acts, allKey) {
    if (!acts.length) return `<div class="sp-hint" style="padding:6px 14px">Nothing in QuickBooks for this type yet.</div>`;
    const many = acts.length > 8, showAll = !!ui.all[allKey];
    return `<div class="sp-win" style="max-height:${showAll || !many ? "none" : "260px"}"><table class="sp-tbl"><thead><tr><th>Date</th><th>Vendor</th><th>Item</th><th>From</th><th class="n">Amount</th></tr></thead><tbody>
      ${acts.map((x) => `<tr${x.rec ? ' class="sp-pend"' : ""}><td>${fmtD(x.date)}</td><td>${esc(x.who || "—")}</td><td>${esc(x.item || "")}</td><td>${x.rec ? chip("Receipt, not in QuickBooks yet", "warn") : `<span class="sp-hint">${esc(x.src)}${x.doc ? ` #${esc(x.doc)}` : ""}</span>`}</td><td class="n">${money(x.amount)}</td></tr>`).join("")}
      </tbody></table></div>${many ? `<div class="sp-bar" style="border-top:0;padding:6px 10px"><button type="button" class="sp-btn" data-sp-all="${esc(allKey)}">${showAll ? "Shrink the window" : `Show all ${acts.length}`}</button></div>` : ""}`;
  }
  function expSection(c, rows, recs, nCats) {
    const key = `exp:${c.category}`;
    const planned = r2(rows.reduce((s, r) => s + r.total, 0));
    const acts = expActs(c, recs);
    const recSum = r2(acts.filter((x) => x.rec).reduce((s, x) => s + x.amount, 0));
    const spent = r2((Number(c.actual) || 0) + recSum);
    const target = planned || Number(c.estimated) || 0;
    const bad = rows.some((r) => r.check && r.check.includes("sp-bad"));
    const open = secOpen(key, nCats <= 3 || bad || rows.some((r) => r.cells.some((x) => !x.paid)));
    const head = secHead(key, open, `<span class="t">${esc(c.category)}</span>
      <span class="sp-hint">est. ${money(c.estimated)}${c.timing_note ? ` · ${esc(c.timing_note)}` : ""}</span>
      <span class="m">${miniMeter(spent, target, `${money(spent)} spent of ${money(target)} planned`)}<span class="sp-hint"><b style="color:#111827">${money(spent)}</b> spent of ${money(target)} planned${spent > target + 0.5 && target ? ` · <span style="color:#be123c;font-weight:700">${money(spent - target)} over</span>` : ""}</span>${rows.map((r) => r.check || "").join("")}</span>`,
      open ? "Fold this expense type away" : "Open its planned rows and what QuickBooks has");
    if (!open) return `<div class="sp-es">${head}</div>`;
    const cells = [];
    for (const r of rows) for (const x of r.cells) cells.push({ r, c: x });
    cells.sort((x, y) => (x.c.date || "9999").localeCompare(y.c.date || "9999"));
    const multi = rows.length > 1 || rows.some((r) => r.eq);
    const st = (x) => (x.paid ? chip("paid", "good") : x.hand ? chip("changed by hand", "warn") : chip("planned", "info"));
    const many = cells.length > 8, allKey = `${key}:plan`, showAll = !!ui.all[allKey];
    const plan = cells.length ? `<div class="sp-win" style="max-height:${showAll || !many ? "none" : "260px"}"><table class="sp-tbl"><thead><tr><th>Date</th>${multi ? "<th>For</th>" : ""}<th class="n">Amount</th><th>Expected paid</th><th>Basis</th><th>Status</th></tr></thead><tbody>
        ${cells.map(({ r, c: x }) => `<tr><td>${fmtD(x.date)}</td>${multi ? `<td>${r.eq ? `<button type="button" class="sp-est" data-est-pane="${esc(r.eq)}">#${esc((r.label.match(/#([^<]+)<\/button>/) || [])[1] || "")}</button>` : "Whole job"}</td>` : ""}<td class="n">${cellHtml({ ...x, sub: "" })}</td><td>${fmtD(x.w.expected_paid_date)}</td><td>${esc(x.sub || "")}</td><td>${st(x)}</td></tr>`).join("")}
        <tr class="sp-tot"><td${multi ? ' colspan="2"' : ""}>${cells.length} row${cells.length === 1 ? "" : "s"} planned</td><td class="n">${money(planned)}</td><td colspan="3"></td></tr>
      </tbody></table></div>${many ? `<div class="sp-bar" style="border-top:0;padding:6px 10px"><button type="button" class="sp-btn" data-sp-all="${esc(allKey)}">${showAll ? "Shrink the window" : `Show all ${cells.length}`}</button></div>` : ""}`
      : `<div class="sp-hint" style="padding:6px 14px">No rows planned.</div>`;
    const adds = rows.map((r) => (r.add ? `<span>${multi ? `${r.eq ? `#${esc((r.label.match(/#([^<]+)<\/button>/) || [])[1] || "")}` : "Whole job"}: ` : ""}${r.add}</span>` : "")).filter(Boolean).join(" · ");
    return `<div class="sp-es open">${head}<div class="sp-es-b">
      ${adds ? `<div class="sp-acts">${adds}</div>` : ""}
      <div class="sp-blk"><div class="sp-blk-h"><b>Planned</b><span class="sp-hint">${planned ? `${money(planned)} in ${cells.length} row${cells.length === 1 ? "" : "s"}` : "nothing planned"}</span></div>${plan}</div>
      <div class="sp-blk"><div class="sp-blk-h"><b>Actual</b><span class="sp-hint">${money(c.actual)} in QuickBooks${recSum ? ` + ${money(recSum)} receipts not in QuickBooks yet` : ""}</span></div>${expActTable(acts, `expa:${c.category}`)}</div>
    </div></div>`;
  }

  // Invoices: rows = estimates, cells = milestones on their invoice date
  function invModel() {
    const rows = [], dates = new Set();
    for (const a of accepted) {
      const cells = (a.milestones || []).map((m) => {
        const d = isoOf(m.invoice_date); if (d) dates.add(d);
        const paid = m.status === "paid" || m.tier === "realized";
        return { id: m.id, kind: "milestone", date: d, amount: Number(m.amount) || 0, paid, hand: !!(m.edited || m.amount_edited),
          sub: paid ? "" : m.due_date ? `due ${fmtD(m.due_date)}` : "", pill: invPill(m),
          label: m.label, m, a };
      });
      const tot = r2(cells.reduce((s, c) => s + c.amount, 0));
      const off = r2(tot - (Number(a.value) || 0));
      rows.push({ key: `inv:${a.qbo_id}`, a, cells, total: tot, bad: Math.abs(off) > 1,
        label: `<button type="button" class="sp-est" data-est-pane="${esc(a.qbo_id)}">#${esc(a.doc)}</button>`,
        sub: "",
        check: Math.abs(off) <= 1 ? chip("Adds up", "good") : chip(`${off > 0 ? "Over" : "Short"} ${money(Math.abs(off))}`, "bad"),
        add: "" });
    }
    return { dates: [...dates].sort(), rows, unit: "Estimate", totalLabel: "Invoices total" };
  }
  // Crew pay: rows = estimate · crew, cells = payments on their pay Friday
  function crewModel() {
    const rows = [], dates = new Set();
    for (const a of accepted.filter((x) => (Number(x.labor) || 0) > 0 || (x.crew_installments || []).length)) {
      const cells = (a.crew_installments || []).map((i) => {
        const d = isoOf(i.pay_date); if (d) dates.add(d);
        const hz = Number(i.housing) || 0;
        return { id: i.id, kind: "installment", date: d, amount: Number(i.amount) || 0, housing: hz, paid: i.status === "paid", hand: !!(i.amount_edited || i.edited),
          sub: [i.note, hz ? `incl. ${money(hz)} housing` : "", a.offer_daily ? dailyBasis(i.amount, hz, a.offer_daily.rate) : ""].filter(Boolean).join(" · "), i, a };
      });
      const tot = r2(cells.reduce((s, c) => s + c.amount, 0));
      const tgt = (Number(a.labor) || 0) + (Number(a.crew_housing_placed) || 0);
      const off = r2(tot - tgt);
      const kept = a.crew_sum_ok_total != null && Math.abs(Number(a.crew_sum_ok_total) - tot) < 0.5;
      let check, state = "";
      if (a.crew_covered_by && tot < 0.5) check = chip(`Covered by #${a.crew_covered_by.doc || "?"}`, "info");
      else if (!cells.length) check = state = chip("Not scheduled", "warn");
      else if (Math.abs(off) <= 1) check = chip(Number(a.crew_housing_placed) ? "Matches labor + housing" : "Matches labor", "good");
      else if (kept) check = chip(`${off > 0 ? "Over" : "Short"} ${money(Math.abs(off))}, kept`, "quiet") + (closed ? "" : ` <button type="button" class="sp-link" style="font-size:11px" data-sp-post="/payments/schedule/${a.crew_schedule_id}/rebalance">Re-balance</button>`);
      else check = (state = chip(`${off > 0 ? "Over" : "Short"} ${money(Math.abs(off))}`, "bad")) + (closed ? "" : ` <button type="button" class="sp-link" style="font-size:11px" data-sp-post="/payments/schedule/${a.crew_schedule_id}/rebalance">Re-balance</button> <button type="button" class="sp-link" style="font-size:11px" data-sp-post="/payments/schedule/${a.crew_schedule_id}/keep-total">Keep it</button>`);
      if (!closed && a.crew_schedule_id && a.crew_dates_confirmed === false && cells.length) check += ` <button type="button" class="sp-link" style="font-size:11px" data-sp-post="/payments/schedule/${a.crew_schedule_id}/confirm-dates" title="The first payment is the second payday after the PO, then every other Friday">Dates are right</button>`;
      const lead = Number(a.crew_invoice_lead_days ?? 7);
      const dr = a.offer_daily;
      rows.push({ key: `crew:${a.qbo_id}`, a, cells, total: tot, check, state,
        label: `<button type="button" class="sp-est" data-est-pane="${esc(a.qbo_id)}">#${esc(a.doc)}</button> ${esc(crewName(a.crew_id) || "no crew yet")}`,
        sub: `${dr ? `daily rate ${money(dr.rate)}/day, est. ${dr.days} days · ` : ""}crew invoice ${lead} days before`,
        add: closed ? "" : [
          a.crew_schedule_id ? `<button type="button" class="sp-link" style="font-size:11.5px" data-sp-add="installment" data-sid="${a.crew_schedule_id}">+ payment</button>` : "",
          !cells.length && !a.crew_covered_by ? `<button type="button" class="sp-link" style="font-size:11.5px" data-sp-post="/billing/project/${encodeURIComponent(qboId)}/estimate/${encodeURIComponent(a.qbo_id)}/crew-schedule/build" ${a.est_start ? "" : "disabled title=\"Set this estimate's package dates first\""}>Build from dates</button>` : "",
          cells.some((c) => !c.paid) && a.crew_schedule_id ? `<button type="button" class="sp-link" style="font-size:11.5px;color:rgba(0,0,0,.5)" data-sp-clear="${a.crew_schedule_id}" data-n="${cells.filter((c) => !c.paid).length}">Clear open payments</button>` : "",
          a.crew_id ? `<button type="button" class="sp-link" style="font-size:11.5px" data-sp-split="${esc(a.qbo_id)}">Split across crews…</button>` : "",
        ].filter(Boolean).join(" · ") });
    }
    return { dates: [...dates].sort(), rows, unit: "Estimate · crew", totalLabel: "Crew pay total", housingCol: true };
  }
  // 12/9 (owner): who pays for housing, one compact row with a toggle per estimate
  // (it repeated under every estimate). "Crew pay" again opens the amount.
  function housingRow() {
    const xs = accepted.filter((a) => a.crew_schedule_id && ((Number(a.crew_housing) || 0) > 0 || (Number(a.lodging_budget) || 0) >= 0.5));
    if (!xs.length) return "";
    // many estimates, all on OPI: one line, the toggles a click away
    if (xs.length > 3 && xs.every((a) => !(Number(a.crew_housing) || 0)) && !ui.hzOpen) {
      return `<div class="sp-hzrow" data-sp-row="hz"><b>Housing</b><span class="sp-hint">OPI books the hotel for all ${xs.length} estimates (the Lodging plan pays the bills).</span>
        ${closed ? "" : `<button type="button" class="sp-link" data-sp-hzopen>Change per estimate…</button>`}</div>`;
    }
    return `<div class="sp-hzrow" data-sp-row="hz"><b>Housing</b><span class="sp-hint">who pays the hotel:</span>
      ${xs.map((a) => {
        const hz = Number(a.crew_housing) || 0, lb = Number(a.lodging_budget) || 0, placed = Number(a.crew_housing_placed) || 0, left = r2(hz - placed);
        const state = !hz || Math.abs(left) <= 0.5 ? "" : left > 0 ? chip(`${money(left)} to place`, "warn") : chip(`over ${money(-left)}`, "bad");
        const tip = hz ? `${money(hz)} of the ${money(lb)} lodging budget goes to the crew with its payments; ${money(placed)} placed so far. Click "In crew pay" to change the amount.` : `Lodging budget ${money(lb)}: the Lodging plan pays the hotel bills.`;
        return `<span class="sp-hz1" data-sp-row="hz:${esc(a.qbo_id)}" title="${esc(tip)}"><b>#${esc(a.doc)}</b><span class="sp-seg sm"><button type="button" aria-selected="${!hz}" data-sp-hz="${a.crew_schedule_id}" data-v="opi" ${closed ? "disabled" : ""}>OPI books it</button><button type="button" aria-selected="${!!hz}" data-sp-hz="${a.crew_schedule_id}" data-v="crew" data-lb="${lb}" data-hz="${hz}" ${closed ? "disabled" : ""}>${hz ? `In crew pay · ${money(hz)}` : "In crew pay"}</button></span>${state}</span>`;
      }).join("")}
    </div>`;
  }
  // Expenses: rows = expense type (per estimate when planned per estimate), cells = month-end rows
  function expModel() {
    const rows = [], dates = new Set();
    for (const c of ((b.expenses && b.expenses.by_category) || [])) {
      const groups = (c.by_estimate && c.by_estimate.length) ? c.by_estimate : [{ estimate_qbo_id: null, doc: null }];
      for (const g of groups) {
        const ws = (c.weekly || []).filter((w) => String(w.estimate_qbo_id ?? "") === String(g.estimate_qbo_id ?? ""));
        if (!ws.length && groups.length > 1) continue;
        const cells = ws.map((w) => {
          const d = isoOf(w.week_of); if (d) dates.add(d);
          return { id: w.id, kind: "expinst", date: d, amount: Number(w.amount) || 0, paid: (Number(w.paid) || 0) >= (Number(w.amount) || 0) - 0.5 && Number(w.paid) > 0, hand: !!(w.edited || w.amount_edited),
            sub: w.basis === "auto_month_end" ? "month-end" : w.basis === "hotel_engine" ? "Hotel Engine" : w.basis === "manual" ? "added by hand" : "", w, c };
        });
        const tot = r2(cells.reduce((s, x) => s + x.amount, 0));
        const tgt = r2(g.target != null ? g.target : c.estimated);
        const off = r2(tot - tgt), kept = g.kept_total != null && Math.abs(Number(g.kept_total) - tot) < 0.5;
        const qs = g.estimate_qbo_id ? `?estimate_qbo_id=${encodeURIComponent(g.estimate_qbo_id)}` : "";
        const base = `/expenses/project/${encodeURIComponent(qboId)}/category/${encodeURIComponent(c.category)}`;
        rows.push({ key: `exp:${c.category}:${g.estimate_qbo_id || ""}`, eq: g.estimate_qbo_id || null, cells, total: tot,
          label: `<b>${esc(c.category)}</b>${g.doc ? ` · <button type="button" class="sp-est" data-est-pane="${esc(g.estimate_qbo_id)}">#${esc(g.doc)}</button>` : ""}`,
          sub: `est. ${money(c.estimated)} · spent ${money(c.actual)}${c.timing_note ? ` · ${esc(c.timing_note)}` : ""}`,
          check: Math.abs(off) <= 1 || !tgt ? chip("Adds up", "good") : kept ? chip(`${off > 0 ? "Over" : "Short"} ${money(Math.abs(off))}, kept`, "quiet")
            : chip(`${off > 0 ? "Over" : "Short"} ${money(Math.abs(off))}`, "bad") + (closed ? "" : ` <button type="button" class="sp-link" style="font-size:11px" data-sp-post="${base}/rebalance${qs}">Re-balance</button> <button type="button" class="sp-link" style="font-size:11px" data-sp-post="${base}/keep${qs}">Keep it</button>`),
          add: closed ? "" : `<button type="button" class="sp-link" style="font-size:11.5px" data-sp-post="${base}/installment${qs}">+ row</button>` });
      }
    }
    return { dates: [...dates].sort(), rows, unit: "Expense type", totalLabel: "Expenses total" };
  }
  function cellHtml(c) {
    return `<div class="sp-cell ${tone(c)}" tabindex="0" role="button" data-sp-cell="${c.kind}:${c.id}" style="padding:2px 4px">${money(c.amount)}${c.sub ? `<div class="s">${esc(c.sub)}</div>` : ""}</div>`;
  }
  function estList(tab, rows, allKey) {
    const all = [];
    for (const r of rows) for (const c of r.cells) all.push({ r, c });
    all.sort((x, y) => (x.c.date || "9999").localeCompare(y.c.date || "9999"));
    if (!all.length) return `<div class="sp-hint" style="padding:8px 10px">Nothing scheduled yet.</div>`;
    const showAll = !!ui.all[allKey];
    const head = tab === "crew"
      ? `<th>Pay Friday</th><th class="n">Labor</th><th class="n">Housing</th><th class="n">Pay</th><th>Crew invoice by</th><th>Note</th><th>Status</th>`
      : tab === "inv" ? `<th>Invoice date</th><th>Milestone</th><th class="n">Amount</th><th>Due</th><th>Expected paid</th><th>Status</th>`
      : `<th>Date</th><th>Expense type</th><th class="n">Amount</th><th>Expected paid</th><th>Basis</th><th>Status</th>`;
    const st = (c) => (c.paid ? chip("paid", "good") : c.hand ? chip("changed by hand", "warn") : chip("planned", "info"));
    const line = ({ r, c }) => {
      if (tab === "crew") {
        const i = c.i, lead = Number(c.a.crew_invoice_lead_days ?? 7);
        const send = i.send_invoice_date || (i.pay_date ? addDays(i.pay_date, -lead) : null);
        return `<tr><td>${fmtD(c.date)}</td><td class="n">${money(c.amount - c.housing)}${c.a.offer_daily ? `<div class="s">${esc(dailyBasis(c.amount, c.housing, c.a.offer_daily.rate))}</div>` : ""}</td><td class="n">${c.housing ? money(c.housing) : "–"}</td>
          <td class="n">${cellHtml({ ...c, sub: "" })}</td><td>${fmtD(send)}</td><td>${esc(i.note || "")}</td><td>${st(c)}</td></tr>`;
      }
      if (tab === "inv") {
        const m2 = c.m;
        return `<tr><td>${fmtD(c.date)}</td><td>${esc(m2.label || "")}${m2.pct != null ? ` <span class="s">${Math.round(Number(m2.pct) * 10) / 10}%</span>` : ""}</td>
          <td class="n">${cellHtml({ ...c, sub: "" })}</td><td>${fmtD(m2.due_date)}</td><td>${fmtD(m2.expected_paid_date)}</td><td title="${esc(m2.qbo_invoice_doc ? `QuickBooks invoice #${m2.qbo_invoice_doc}` : m2.status_label || "")}">${c.pill || ""}</td></tr>`;
      }
      const w = c.w;
      return `<tr><td>${fmtD(c.date)}</td><td>${r.label}</td><td class="n">${cellHtml({ ...c, sub: "" })}</td><td>${fmtD(w.expected_paid_date)}</td><td>${esc(c.sub || "")}</td><td>${st(c)}</td></tr>`;
    };
    const tot = all.reduce((s, x) => s + x.c.amount, 0);
    const hzTot = all.reduce((s, x) => s + (x.c.housing || 0), 0);
    const n = all.length, many = n > 8;
    const totRow = tab === "crew"
      ? `<tr class="sp-tot"><td>${n} payment${n === 1 ? "" : "s"}</td><td class="n">${money(tot - hzTot)}</td><td class="n">${money(hzTot)}</td><td class="n">${money(tot)}</td><td colspan="3"></td></tr>`
      : tab === "inv" ? `<tr class="sp-tot"><td colspan="2">${n} invoice${n === 1 ? "" : "s"}</td><td class="n">${money(tot)}</td><td colspan="3"></td></tr>`
      : `<tr class="sp-tot"><td colspan="2">${n} row${n === 1 ? "" : "s"}</td><td class="n">${money(tot)}</td><td colspan="3"></td></tr>`;
    return `<div class="sp-win" style="max-height:${showAll || !many ? "none" : "300px"}"><table class="sp-tbl"><thead><tr>${head}</tr></thead><tbody>${all.map(line).join("")}${many ? "" : totRow}</tbody></table></div>
      ${many ? `<table class="sp-tbl"><tbody>${totRow}</tbody></table>
        <div class="sp-bar" style="border-top:0;padding:6px 10px"><button type="button" class="sp-btn" data-sp-all="${esc(allKey)}">${showAll ? "Shrink the window" : `Show all ${n}`}</button></div>` : ""}`;
  }
  // ── history ──
  async function loadHistory(box) {
    if (!box) return;
    let h;
    try { h = await api(`/schedule-panel/${encodeURIComponent(qboId)}/history`); }
    catch (e) { box.innerHTML = `<div class="sp-hint" style="padding:10px 14px">Couldn't load the history: ${esc(e?.message || e)}</div>`; return; }
    const rows = h.rows || [];
    const what = (r) => {
      const d = r.detail || {};
      const ch = d.changes && typeof d.changes === "object" ? Object.entries(d.changes).map(([k, v]) => Array.isArray(v) ? `${k}: ${v[0] ?? "—"} → ${v[1] ?? "—"}` : `${k}: ${JSON.stringify(v)}`).join("; ") : "";
      const rest = Object.entries(d).filter(([k]) => k !== "changes").map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join("; ");
      return esc([ch, rest].filter(Boolean).join(" · ").slice(0, 400));
    };
    box.innerHTML = rows.length ? `<table class="sp-tbl sp-hist"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Details</th></tr></thead><tbody>${rows.map((r) => `<tr><td style="white-space:nowrap">${fmtD(r.at)} ${esc(String(r.at || "").slice(11, 16))}</td><td>${esc(r.who || "system")}</td><td>${esc(String(r.action || "").replace(/[._]/g, " "))}</td><td>${what(r)}</td></tr>`).join("")}</tbody></table>`
      : `<div class="sp-hint" style="padding:10px 14px">No changes recorded yet.</div>`;
  }

  // ── after a save ──
  async function reload(kind = "money", fromEditor = false) {
    closePop();
    try {
      const pkUrl = `/packages/${encodeURIComponent(qboId)}`, bnUrl = D.iid ? `/assignment/bundle?qbo_customer_id=${encodeURIComponent(D.iid)}` : null;
      // after an editor save the editor has just reloaded the bundle and packages: reuse that load
      const fr = fromEditor && ui.freshP && Date.now() - ui.freshP.t < 6000 ? ui.freshP.pr.catch(() => null) : null;
      ui.freshP = null;
      const [nb, npk, nbundle] = await Promise.all([
        api(`/billing/project/${encodeURIComponent(qboId)}`),
        (fr ? fr.then((x) => (x && x.pk ? x.pk : api(pkUrl))) : api(pkUrl)).catch(() => D.pk),
        kind === "assign" && bnUrl ? (fr ? fr.then((x) => (x && x.bundle ? x.bundle : api(bnUrl))) : api(bnUrl)).catch(() => D.bundle) : D.bundle,
      ]);
      D.b = nb; D.pk = npk; D.bundle = nbundle; D.gen = (D.gen || 0) + 1;
      const h = container.offsetHeight; if (h) container.style.minHeight = `${h}px`;
      render(container, qboId, D, parts, ui, opts);
      requestAnimationFrame(() => { container.style.minHeight = ""; });
    } catch (_) {}
    window.dispatchEvent(new CustomEvent("opi:billing-changed", { detail: { entityId: qboId } }));
    if (opts.onChange) opts.onChange(kind);
  }
  function note(msg) {
    let n = root.querySelector(".sp-note");
    if (!n) { n = document.createElement("div"); n.className = "sp-note"; root.prepend(n); }
    n.textContent = msg; clearTimeout(n._t); n._t = setTimeout(() => n.remove(), 8000);
  }
  async function call(url, method = "POST", body = {}) {
    try { await api(url, { method, body: method === "DELETE" ? undefined : JSON.stringify(body) }); return true; }
    catch (e) { note(`Couldn't save: ${e?.message || e}`); return false; }
  }

  // ── expanders (the existing editors, mounted under their row) ──
  function toggleX(key) {
    if (ui.x === key) { ui.x = null; ui.xEl = null; render(container, qboId, D, parts, ui, opts); return; }
    ui.x = key; ui.xEl = null;
    render(container, qboId, D, parts, ui, opts);
    const r2o = container.firstElementChild;
    const slot = r2o.querySelector(`[data-sp-xslot="${key}"]`);
    if (!slot) return;
    const tr = slot.closest("tr"); if (tr) tr.hidden = false;
    const holder = document.createElement("div");
    holder.className = "sp-x-in su-embed";
    slot.appendChild(holder);
    ui.xEl = holder;
    const [kind, id] = key.split(":");
    const onAssign = () => { clearTimeout(ui._at); ui._at = setTimeout(() => reload("assign", true), 700); };
    // 12/9 (speed): the editor starts from the bundle and packages the panel has and
    // hands back each reload it does after a save, so the panel's own refresh reuses it.
    const share = { preload: { bundle: D.bundle, pk: D.pk }, onLoad: (pr) => { ui.freshP = { t: Date.now(), pr }; } };
    if (kind === "dates") {
      if (!D.iid) { holder.textContent = "Opens once the project is in QuickBooks."; return; }
      const pid = id === "first" ? (D.pk?.packages?.[0]?.id ?? null) : id;
      mountAssignmentPanel(holder, D.iid, onAssign, { ...share, show: ["dates", "details", "notes"], packageId: pid, noHoldCancel: true,
        intro: "This package's date ranges: start, quoted end, overage, days off, job details, the Job Schedule and each range's history. Changes save as you go." });
    } else if (kind === "crew") {
      if (!D.iid) { holder.textContent = "Opens once the project is in QuickBooks."; return; }
      mountAssignmentPanel(holder, D.iid, onAssign, { ...share, show: ["crew"], packageId: id, noHoldCancel: true,
        intro: "Per estimate: the crew company that gets paid (its pay and offer follow it), or a split. Per date range: who is on site (crew boss, leads, slots)." });
    }
    holder.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  // ── the cell editors ──
  function findCell(kind, id) {
    for (const a of accepted) {
      if (kind === "milestone") { const m = (a.milestones || []).find((x) => String(x.id) === String(id)); if (m) return { a, m }; }
      if (kind === "installment") { const i = (a.crew_installments || []).find((x) => String(x.id) === String(id)); if (i) return { a, i }; }
    }
    if (kind === "expinst") for (const c of ((b.expenses && b.expenses.by_category) || [])) { const w = (c.weekly || []).find((x) => String(x.id) === String(id)); if (w) return { c, w }; }
    return null;
  }
  function openCell(anchor, kind, id) {
    const x = findCell(kind, id);
    if (!x) return;
    const del = closed ? "" : `<button type="button" class="sp-btn" data-pop-del style="margin-left:auto;color:#be123c">Delete</button>`;
    if (kind === "installment") {
      const { a, i } = x, hz = Number(i.housing) || 0, lead = Number(a.crew_invoice_lead_days ?? 7);
      const send = i.send_invoice_date || (i.pay_date ? addDays(i.pay_date, -lead) : null);
      const paidTxt = i.status === "paid" ? `${chip("Paid in QuickBooks", "good")} <span class="sp-hint">matched to the crew's QuickBooks bill (see Actuals)</span>` : chip("Not paid yet", "quiet");
      const el = openPop(anchor, {
        title: `Crew payment · #${a.doc} · ${fmtD(i.pay_date)}`,
        body: `<div class="sp-pop-grid">${dateField("pay_date", "Pay date (Friday)", i.pay_date)}${dateField("send", "Crew invoice by", send)}
          ${moneyField("labor", "Labor", r2((Number(i.amount) || 0) - hz))}${moneyField("housing", "Housing (paid with the crew)", hz || "")}
          ${textField("note", "Note", i.note || "", "w", "e.g. PMT 1, Final")}</div>
          <div>${paidTxt} ${i.amount_edited ? chip("typed: kept when the schedule re-balances", "warn") : ""}</div>
          ${a.offer_daily ? `<div class="sp-hint">Daily rate ${money(a.offer_daily.rate)}/day: ${esc(dailyBasis(i.amount, hz, a.offer_daily.rate))}</div>` : ""}`,
        foot: closed ? `<span class="sp-hint">Books closed: read only.</span>` : `<button type="button" class="sp-btn sp-go" data-pop-save>Save</button>${del}`,
      });
      el.querySelector("[data-pop-save]")?.addEventListener("click", async (ev) => {
        const g = (n) => el.querySelector(`[name="${n}"]`).value;
        let pd, sd, lab, hzN;
        try { pd = parseDateInput(g("pay_date")); sd = parseDateInput(g("send")); lab = parseNumInput(g("labor")) ?? 0; hzN = parseNumInput(g("housing")) ?? 0; }
        catch (e) { popErr(el, e.message); return; }
        const body = {};
        if (pd && pd !== isoOf(i.pay_date)) body.pay_date = pd;
        if (sd && sd !== isoOf(send)) body.send_invoice_date = sd;
        const amt = r2(lab + hzN);
        if (Math.abs(amt - (Number(i.amount) || 0)) > 0.004) body.amount = amt;
        if (Math.abs(hzN - hz) > 0.004) body.housing = hzN || null;
        if (g("note") !== (i.note || "")) body.note = g("note");
        if (!Object.keys(body).length) { closePop(); return; }
        busy(ev.currentTarget, true);
        try { await api(`/payments/installment/${i.id}`, { method: "PATCH", body: JSON.stringify(body) }); reload(); }
        catch (e) { busy(ev.currentTarget, false); popErr(el, `Couldn't save: ${e?.message || e}`); }
      });
      el.querySelector("[data-pop-del]")?.addEventListener("click", async () => { if (await call(`/payments/installment/${i.id}`, "DELETE")) reload(); });
      return;
    }
    if (kind === "milestone") {
      const { a, m } = x;
      const el = openPop(anchor, {
        title: `Invoice · #${a.doc} · ${m.label || ""}`,
        body: `<div class="sp-pop-grid">${textField("label", "Milestone", m.label || "", "w")}
          <label>%<input type="text" name="pct" value="${m.pct ?? ""}" inputmode="decimal" style="text-align:right"></label>${moneyField("amount", "Amount", m.amount)}
          ${dateField("invoice_date", "Invoice date", m.invoice_date)}${dateField("due_date", "Due", m.due_date)}
          ${dateField("expected_paid_date", "Expected paid", m.expected_paid_date, "w")}</div>
          <div>${chip(m.status_label || m.status || "", m.status === "paid" ? "good" : "info")} ${m.qbo_invoice_doc ? `<span class="sp-hint">QuickBooks invoice #${esc(m.qbo_invoice_doc)}</span>` : ""} ${m.edited ? chip("manual dates", "warn") : chip("auto dates", "quiet")}</div>`,
        foot: closed ? `<span class="sp-hint">Books closed: read only.</span>` : `<button type="button" class="sp-btn sp-go" data-pop-save>Save</button>${m.edited ? `<button type="button" class="sp-btn" data-pop-auto title="Hand the dates back to the app">↺ auto dates</button>` : ""}${del}`,
        onMount: (pel) => {
          const pct = pel.querySelector('[name="pct"]'), amt = pel.querySelector('[name="amount"]'), ev = Number(a.value) || 0;
          pct.addEventListener("input", () => { try { const v = parseNumInput(pct.value); if (v != null && ev) amt.value = num2(ev * v / 100); } catch (_) {} });
          amt.addEventListener("input", () => { try { const v = parseNumInput(amt.value); if (v != null && ev) pct.value = Math.round((v / ev) * 1000) / 10; } catch (_) {} });
        },
      });
      el.querySelector("[data-pop-save]")?.addEventListener("click", async (ev) => {
        const g = (n) => el.querySelector(`[name="${n}"]`).value;
        const body = { via: "schedule_panel" };
        try {
          if (g("label") !== (m.label || "")) body.label = g("label");
          for (const k of ["invoice_date", "due_date", "expected_paid_date"]) { const v = parseDateInput(g(k)); if ((v || "") !== isoOf(m[k])) body[k] = v || ""; }
          const amt = parseNumInput(g("amount")), pct = parseNumInput(g("pct"));
          if (amt != null && Math.abs(amt - (Number(m.amount) || 0)) > 0.004) { body.amount = r2(amt); if (pct != null) body.pct = pct; }
          else if (pct != null && Math.abs(pct - (Number(m.pct) || 0)) > 0.04) { body.pct = pct; if (amt != null) body.amount = r2(amt); }
        } catch (e) { popErr(el, e.message); return; }
        if (Object.keys(body).length === 1) { closePop(); return; }
        busy(ev.currentTarget, true);
        try { await api(`/invoices/milestone/${m.id}`, { method: "PATCH", body: JSON.stringify(body) }); reload(); }
        catch (e) { busy(ev.currentTarget, false); popErr(el, `Couldn't save: ${e?.message || e}`); }
      });
      el.querySelector("[data-pop-auto]")?.addEventListener("click", async () => { if (await call(`/invoices/milestone/${m.id}`, "PATCH", { auto_dates: true, via: "schedule_panel" })) reload(); });
      el.querySelector("[data-pop-del]")?.addEventListener("click", async () => { if (await call(`/invoices/milestone/${m.id}`, "DELETE")) reload(); });
      return;
    }
    if (kind === "expinst") {
      const { c, w } = x;
      const el = openPop(anchor, {
        title: `${c.category} · ${fmtD(w.week_of)}`,
        body: `<div class="sp-pop-grid">${dateField("week_of", "Date", w.week_of)}${dateField("expected_paid_date", "Expected paid", w.expected_paid_date)}${moneyField("amount", "Amount", w.amount, "w")}</div>
          <div>${w.app ? `<span class="sp-hint">The app's plan: ${money(w.app.amount)} on ${fmtD(w.app.week_of)}</span>` : `<span class="sp-hint">Added by hand</span>`} ${w.amount_edited ? chip("typed", "warn") : ""}</div>`,
        foot: closed ? `<span class="sp-hint">Books closed: read only.</span>` : `<button type="button" class="sp-btn sp-go" data-pop-save>Save</button>${w.app && (w.edited || w.amount_edited) ? `<button type="button" class="sp-btn" data-pop-revert>↺ back to the app's plan</button>` : ""}${del}`,
      });
      el.querySelector("[data-pop-save]")?.addEventListener("click", async (ev) => {
        const g = (n) => el.querySelector(`[name="${n}"]`).value;
        const body = {};
        try {
          const wk = parseDateInput(g("week_of")), ep = parseDateInput(g("expected_paid_date")), amt = parseNumInput(g("amount"));
          if (wk && wk !== isoOf(w.week_of)) body.week_of = wk;
          if ((ep || "") !== isoOf(w.expected_paid_date)) body.expected_paid_date = ep || "";
          if (amt != null && Math.abs(amt - (Number(w.amount) || 0)) > 0.004) body.amount = r2(amt);
        } catch (e) { popErr(el, e.message); return; }
        if (!Object.keys(body).length) { closePop(); return; }
        busy(ev.currentTarget, true);
        try { await api(`/expenses/expense-installment/${w.id}`, { method: "PATCH", body: JSON.stringify(body) }); reload(); }
        catch (e) { busy(ev.currentTarget, false); popErr(el, `Couldn't save: ${e?.message || e}`); }
      });
      el.querySelector("[data-pop-revert]")?.addEventListener("click", async () => { if (await call(`/expenses/expense-installment/${w.id}/revert`)) reload(); });
      el.querySelector("[data-pop-del]")?.addEventListener("click", async () => { if (await call(`/expenses/expense-installment/${w.id}`, "DELETE")) reload(); });
    }
  }

  // ── offers: every action the old crew card had ──
  function openOfferMenu(anchor, qid) {
    const a = accOf(qid);
    if (!a) { note("This estimate isn't accepted yet: plan it and send a conditional offer under Pending."); return; }
    const o = a.offer, st = o && o.status;
    const items = [];
    const canSend = canSendOf(a);
    if (!a.crew_id) items.push(["", "Pick the crew company first (click Crew in this row)", "info"]);
    else if (!(a.crew_installments || []).length) items.push(["", "Build the crew pay first (Money schedule, this estimate's Crew pay): it goes out with the offer", "info"]);
    if (canSend) items.push(["send", st === "replaced" ? "Send revised offer…" : "Send offer…"]);
    if (st === "crew_accepted") items.push(["approve", "Approve (put the crew on the job)"], ["noapprove", "Not approved…", "bad"]);
    if (st === "sent") items.push(["accept", "Record accepted…"]);
    if (!canSend && o && a.crew_id && (a.crew_installments || []).length) items.push(["mail", "Open the offer (view or email it again)"]);
    if (st === "accepted" || st === "crew_accepted") items.push(["change", "Change offer… (set it aside, fix, send a revised one)"]);
    if (st === "sent") items.push(["withdraw", "Withdraw", "bad"]);
    const status = o ? `${esc(o.response_note || "")}${o.revises ? ` <span class="sp-hint">Revised offer</span>` : ""}` : "";
    const el = openPop(anchor, {
      title: `Crew offer · #${a.doc} · ${crewName(a.crew_id) || "no crew"}`, width: "min(360px,94vw)",
      body: `${status ? `<div class="sp-hint">${status}</div>` : ""}<div class="sp-menu">${items.map(([k, l, t]) => k ? `<button type="button" data-act="${k}" class="${t || ""}">${esc(l)}</button>` : `<div class="sp-hint" style="padding:6px 9px">${esc(l)}</div>`).join("")}</div>`,
    });
    el.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-act]"); if (!btn) return;
      const k = btn.dataset.act;
      if (k === "send" || k === "mail") { closePop(); openOffer(a, k === "send"); return; }
      if (k === "withdraw") { if (await call(`/offers/${o.id}/withdraw`)) reload(); return; }
      if (k === "approve") { try { const r = await api(`/offers/${o.id}/approve`, { method: "POST", body: "{}" }); if (r && r.assigned === false && r.assign_error) note(`Approved. The crew wasn't put on the schedule: ${r.assign_error}`); reload("assign"); } catch (er) { note(`Couldn't approve: ${er?.message || er}`); } return; }
      if (k === "change") { if (await call(`/offers/${o.id}/change`)) reload(); return; }
      if (k === "noapprove") return offerForm(anchor, a, "noapprove");
      if (k === "accept") return offerForm(anchor, a, "accept");
      if (k === "outside") return offerForm(anchor, a, "outside");
    });
  }
  function offerForm(anchor, a, kind) {
    const o = a.offer, today = todayIso();
    const title = { accept: "Crew accepted outside the portal", outside: "Offer sent outside the app", noapprove: "Not approved" }[kind];
    const body = kind === "noapprove"
      ? `${textField("note", "Why (the crew sees it in the portal)", "", "w")}`
      : kind === "accept"
        ? `<div class="sp-pop-grid"><label>How<select name="via">${VIA_OPTS}</select></label>${dateField("when", "When", today)}${textField("note", "Note", "", "w", "e.g. accepted on a call with Ashley")}<label class="w">Email or receipt<input type="file" name="file" accept=".pdf,.png,.jpg,.jpeg,.heic,.eml,.msg,.doc,.docx,.txt"></label></div>`
        : `<div class="sp-pop-grid">${dateField("sent", "Sent", today)}${dateField("accepted", "Accepted (if it was)", "")}<label>How<select name="via">${VIA_OPTS}</select></label>${textField("note", "Note", "")}<label class="w">Signed offer or email<input type="file" name="file" accept=".pdf,.png,.jpg,.jpeg,.heic,.doc,.docx,.xlsx,.eml,.msg"></label></div>`;
    const el = openPop(anchor, { title: `${title} · #${a.doc}`, body, foot: `<button type="button" class="sp-btn sp-go" data-pop-save>${kind === "noapprove" ? "Not approved" : "Record it"}</button>` });
    el.querySelector("[data-pop-save]").addEventListener("click", async (ev) => {
      const g = (n) => el.querySelector(`[name="${n}"]`);
      busy(ev.currentTarget, true);
      try {
        if (kind === "noapprove") {
          if (!g("note").value.trim()) { busy(ev.currentTarget, false); popErr(el, "Say why"); return; }
          await api(`/offers/${o.id}/not-approved`, { method: "POST", body: JSON.stringify({ note: g("note").value.trim() }) });
          reload(); return;
        }
        let proof = null;
        const file = g("file")?.files?.[0];
        if (file) { const up = new FormData(); up.append("file", file); const u = await api(`/documents/project/${encodeURIComponent(qboId)}?folder=7_notes`, { method: "POST", body: up }); proof = u && u.id ? u.id : null; }
        if (kind === "accept") {
          const when = parseDateInput(g("when").value);
          await api(`/offers/${o.id}/respond`, { method: "POST", body: JSON.stringify({ status: "accepted", via: g("via").value, accepted_date: when, note: g("note").value.trim() || null, proof_document_id: proof }) });
        } else {
          const sent = parseDateInput(g("sent").value), acc = parseDateInput(g("accepted").value);
          if (!sent) { busy(ev.currentTarget, false); popErr(el, "When was it sent?"); return; }
          await api(`/offers/project/${encodeURIComponent(qboId)}/outside`, { method: "POST", body: JSON.stringify({ crew_id: Number(a.crew_id), labor_amount: Number(a.labor) || null, sent_date: sent, accepted_date: acc, estimate_qbo_id: a.qbo_id, via: g("via").value, note: g("note").value.trim() || null, proof_document_id: proof }) });
        }
        reload("assign");
      } catch (e) { busy(ev.currentTarget, false); popErr(el, e?.message || String(e)); }
    });
  }

  // ── PM in place ──
  function openPm(anchor, qid) {
    const e = pkEst(qid);
    const el = openPop(anchor, {
      title: `PM for #${e?.doc_number || ""}`, width: "min(320px,94vw)",
      body: `<label>Project manager<select name="pm"><option value="">— No PM</option>${pms.map((x) => `<option value="${x.id}" ${String(e?.pm_id) === String(x.id) ? "selected" : ""}>${esc(pmName(x))}</option>`).join("")}</select></label>`,
      foot: `<button type="button" class="sp-btn sp-go" data-pop-save>Save</button>`,
    });
    el.querySelector("[data-pop-save]").addEventListener("click", async () => {
      const v = el.querySelector('[name="pm"]').value;
      if (await call(`/packages/${encodeURIComponent(qboId)}/pm`, "POST", { pm_id: v ? Number(v) : null, estimates: [qid] })) reload("assign");
    });
  }

  // ── invoice terms, per estimate (12/9 owner: the old "Invoice terms" pill) ──
  function openTerms(anchor, qid) {
    const a = accOf(qid);
    if (!a) return;
    const PRESETS = [[[35, 35, 30], 30], [[50, 50], 30], [[20, 20, 60], 10], [[100], 30]];
    const cur = (a.milestones || []).map((m) => Math.round((Number(m.pct) || 0) * 10) / 10).filter((x) => x > 0);
    const net = a.net_days ?? (b.terms && b.terms.net_days) ?? 30;
    const kept = (a.milestones || []).filter((m) => ["sent", "paid", "partial", "retainage"].includes(m.status) || ["realized", "committed", "retainage"].includes(m.tier) || m.qbo_invoice_id).length;
    const el = openPop(anchor, {
      title: `Invoice terms · #${a.doc}`, width: "min(440px,94vw)",
      body: `<div class="sp-hint">The split of this estimate's value and the days the customer has to pay. Applying rebuilds this estimate's invoice rows from its package dates${kept ? `; the ${kept} already invoiced or paid stay as they are` : ""}. Rows changed by hand are rebuilt too. Other estimates keep their terms.</div>
        <div style="display:flex;flex-wrap:wrap;gap:6px">${PRESETS.map(([pp, n], i) => `<button type="button" class="sp-btn" data-tp="${i}">${pp.join(" / ")} · net-${n}</button>`).join("")}</div>
        <div class="sp-pop-grid"><label class="w">Your own split (percents that add up to 100)<input type="text" name="pct" value="${esc(cur.join(", "))}" placeholder="35, 35, 30" autocomplete="off"></label>
          <label>Net days<input type="text" inputmode="numeric" name="net" value="${esc(String(net))}" autocomplete="off"></label></div>`,
      foot: closed ? `<span class="sp-hint">Books closed: read only.</span>` : `<button type="button" class="sp-btn sp-go" data-pop-save>Apply to #${esc(a.doc)}</button>`,
    });
    el.querySelectorAll("[data-tp]").forEach((bt) => bt.addEventListener("click", () => {
      const [pp, n] = PRESETS[Number(bt.dataset.tp)];
      el.querySelector('[name="pct"]').value = pp.join(", "); el.querySelector('[name="net"]').value = n;
    }));
    el.querySelector("[data-pop-save]")?.addEventListener("click", async (ev) => {
      const pcts = el.querySelector('[name="pct"]').value.split(/[,/\s]+/).filter(Boolean).map(Number);
      const n = Number(el.querySelector('[name="net"]').value);
      if (!pcts.length || pcts.length > 6 || pcts.some((x) => !(x > 0)) || Math.abs(pcts.reduce((s, x) => s + x, 0) - 100) > 0.1) { popErr(el, "Type 1 to 6 percents that add up to 100, e.g. 35, 35, 30"); return; }
      if (!Number.isInteger(n) || n < 0 || n > 365) { popErr(el, "Net days: a whole number from 0 to 365"); return; }
      busy(ev.currentTarget, true);
      try { await api(`/billing/project/${encodeURIComponent(qboId)}/terms`, { method: "PUT", body: JSON.stringify({ percents: pcts, net_days: n, estimate_qbo_id: String(a.qbo_id) }) }); reload(); }
      catch (er) { busy(ev.currentTarget, false); popErr(el, `Couldn't apply: ${er?.message || er}`); }
    });
  }

  // ── housing choice ──
  function openHousing(anchor, sid, lb, hz) {
    const el = openPop(anchor, {
      title: "Who pays for housing?",
      body: `<label><span><input type="radio" name="who" value="opi" ${hz ? "" : "checked"}> OPI books it (the Lodging plan pays the hotel bills)</span></label>
        <label><span><input type="radio" name="who" value="crew" ${hz ? "checked" : ""}> Included in the crew's payments</span></label>
        ${moneyField("amt", `Amount (of the ${money(lb)} lodging budget)`, hz || lb)}
        <div class="sp-hint">Included: the Lodging plan drops by this amount and each payment shows its housing; the next payment nobody typed takes the rest. The offer itemizes Labor / Housing / Total.</div>`,
      foot: `<button type="button" class="sp-btn sp-go" data-pop-save>Save</button>`,
    });
    el.querySelector("[data-pop-save]").addEventListener("click", async () => {
      const crew = el.querySelector('input[value="crew"]').checked;
      let amount = null;
      if (crew) { try { amount = parseNumInput(el.querySelector('[name="amt"]').value); } catch (e) { popErr(el, e.message); return; } if (!(amount > 0)) { popErr(el, "Type the housing amount"); return; } }
      if (await call(`/payments/schedule/${sid}/housing`, "PUT", { amount })) reload();
    });
  }

  // ── events ──
  const onClick = async (e) => {
    const t = e.target;
    // ── the invoice rows (edited in place) ──
    const pick = t.closest("[data-ie-pick]");
    if (pick) {
      e.preventDefault();
      const txt = pick.previousElementSibling, hid = pick.nextElementSibling;
      try { hid.value = parseDateInput(txt.value) || ""; } catch (_) { hid.value = ""; }
      hid.onchange = () => { if (!hid.value) return; txt.value = mdy(hid.value); txt.dispatchEvent(new Event("change", { bubbles: true })); };
      try { hid.showPicker(); } catch (_) { hid.click(); }
      return;
    }
    const tp = t.closest("[data-sp-terms]");
    if (tp) { e.preventDefault(); e.stopPropagation(); openTerms(tp, tp.dataset.spTerms); return; }
    const abl = t.closest("[data-sp-autobal]");
    if (abl) { abl.disabled = true; if (await call(`/invoices/schedule/${abl.dataset.spAutobal}/auto-balance`)) reload(); else abl.disabled = false; return; }
    const adt = t.closest("[data-sp-autodates]");
    if (adt) { adt.disabled = true; if (await call(`/invoices/milestone/${adt.dataset.spAutodates}`, "PATCH", { auto_dates: true, via: "schedule_panel" })) reload(); else adt.disabled = false; return; }
    const dms = t.closest("[data-sp-delms]");
    if (dms) {
      if (dms.dataset.armed !== "1") { dms.dataset.armed = "1"; dms.classList.add("armed"); dms.textContent = "Remove? click again"; setTimeout(() => { if (dms.isConnected) { dms.dataset.armed = ""; dms.classList.remove("armed"); dms.textContent = "✕"; } }, 4000); return; }
      if (await call(`/invoices/milestone/${dms.dataset.spDelms}`, "DELETE")) reload(); return;
    }
    const x = t.closest("[data-sp-x]");
    if (x) { toggleX(x.dataset.spX); return; }
    const cell = t.closest("[data-sp-cell]");
    if (cell) { const [k, id] = cell.dataset.spCell.split(":"); openCell(cell, k, id); return; }
    const tb = t.closest("[data-sp-tab]");
    if (tb) { ui.tab = tb.dataset.spTab; render(container, qboId, D, parts, ui, opts); return; }
    if (t.closest("[data-sp-hzopen]")) { ui.hzOpen = true; render(container, qboId, D, parts, ui, opts); return; }
    const sa = t.closest("[data-sp-secall]");
    if (sa) {
      const on = sa.dataset.spSecall === "1";
      root.querySelectorAll("[data-sp-tabbody] .sp-es-h[data-sp-fold]").forEach((h) => { ui.folds[h.dataset.spFold] = on; });
      render(container, qboId, D, parts, ui, opts); return;
    }
    const al = t.closest("[data-sp-all]");
    if (al) { ui.all[al.dataset.spAll] = !ui.all[al.dataset.spAll]; render(container, qboId, D, parts, ui, opts); return; }
    const fo = t.closest("[data-sp-fold]");
    const ctl = t.closest("button,a,input,select,label,[data-sp-cell],[data-sp-x]");
    if (fo && (!ctl || ctl === fo)) {
      const k = fo.dataset.spFold;
      ui.folds[k] = fo.getAttribute("aria-expanded") !== "true";
      render(container, qboId, D, parts, ui, opts); return;
    }
    if (t.closest("[data-sp-hist]")) { ui.hist = !ui.hist; render(container, qboId, D, parts, ui, opts); return; }
    if (t.closest("[data-sp-old]")) { closePop(); opts.oldView(); return; }
    const pm = t.closest("[data-sp-pm]");
    if (pm) { openPm(pm, pm.dataset.spPm); return; }
    const of = t.closest("[data-sp-offer]");
    if (of) { openOfferMenu(of, of.dataset.spOffer); return; }
    const sn = t.closest("[data-sp-send]");
    if (sn) { const a = accOf(sn.dataset.spSend); if (a) { closePop(); openOffer(a, true); } return; }
    const hzb = t.closest("[data-sp-hz]");
    if (hzb) {
      if (hzb.dataset.v === "opi") { if (Number(hzb.parentElement.querySelector('[data-v="crew"]')?.dataset.hz) && await call(`/payments/schedule/${hzb.dataset.spHz}/housing`, "PUT", { amount: null })) reload(); return; }
      openHousing(hzb, hzb.dataset.spHz, Number(hzb.dataset.lb) || 0, Number(hzb.dataset.hz) || 0); return;
    }
    const ad = t.closest("[data-sp-add]");
    if (ad) {
      const url = ad.dataset.spAdd === "milestone" ? `/invoices/schedule/${ad.dataset.sid}/milestone` : `/payments/schedule/${ad.dataset.sid}/installment`;
      ad.disabled = true; if (await call(url)) reload(); else ad.disabled = false; return;
    }
    const ps = t.closest("[data-sp-post]");
    if (ps && !ps.disabled) { ps.disabled = true; if (await call(ps.dataset.spPost)) reload(); else ps.disabled = false; return; }
    const cl = t.closest("[data-sp-clear]");
    if (cl) {
      if (cl.dataset.armed !== "1") { cl.dataset.armed = "1"; cl.textContent = `Remove ${cl.dataset.n} open payment${cl.dataset.n === "1" ? "" : "s"}? Click again`; cl.style.color = "#be123c"; return; }
      if (await call(`/payments/schedule/${cl.dataset.spClear}/clear`)) reload(); return;
    }
    const sp = t.closest("[data-sp-split]");
    if (sp) {
      const pe = pkEst(sp.dataset.spSplit);
      const crews = companies.map((c) => ({ id: c.id, name: c.name, label: c.name, is_company: true }));
      openCrewSplitEditor(qboId, sp.dataset.spSplit, crews, pe?.crew_split || (pe?.crew_company_id ? [{ company_crew_id: pe.crew_company_id, pct: 100 }] : null), () => reload("assign"));
      return;
    }
    const ml = t.closest("[data-sp-mail]");
    if (ml) { const a = accOf(ml.dataset.spMail); if (a) openOffer(a, canSendOf(a)); return; }
    if (t.closest("[data-sp-pmall-go]")) {
      const v = root.querySelector("[data-sp-pmall]").value; if (!v) { note("Pick a PM first."); return; }
      if (await call(`/packages/${encodeURIComponent(qboId)}/pm`, "POST", { pm_id: Number(v), estimates: null })) reload("assign"); return;
    }
    if (t.closest("[data-sp-crewall-go]")) {
      const v = root.querySelector("[data-sp-crewall]").value; if (!v) { note("Pick a crew company first."); return; }
      try { const r = await api(`/packages/${encodeURIComponent(qboId)}/crew`, { method: "POST", body: JSON.stringify({ crew_id: Number(v) }) }); if (r && r.skipped && r.skipped.length) note(`Skipped (no dates yet): ${r.skipped.map((s) => `#${s}`).join(", ")}`); reload("assign"); }
      catch (er) { note(`Couldn't save: ${er?.message || er}`); }
      return;
    }
    const go = t.closest("[data-sp-go]");
    if (go) { jump(go.dataset.spGo, go); }
  };
  root.addEventListener("click", onClick);
  if (headRoot) headRoot.addEventListener("click", onClick);
  // invoice rows: % and $ follow each other as you type; a field saves when you leave it
  root.addEventListener("input", (e) => {
    const el = e.target.closest('[data-k="ms"][data-ie="pct"],[data-k="ms"][data-ie="amount"]');
    if (!el) return;
    const row = el.closest("[data-sp-ms]"), ev = Number(row?.dataset.estval) || 0;
    const other = row && row.querySelector(`[data-k="ms"][data-ie="${el.dataset.ie === "pct" ? "amount" : "pct"}"]`);
    let v; try { v = parseNumInput(el.value); } catch (_) { return; }
    if (!other || v == null || !ev) return;
    other.value = el.dataset.ie === "pct" ? num2(Math.round(ev * v) / 100) : Math.round((v / ev) * 1000) / 10;
  });
  root.addEventListener("change", async (e) => {
    const el = e.target.closest("[data-ie]");
    if (!el) return;
    const k = el.dataset.k, id = el.dataset.id, field = el.dataset.ie;
    let val = el.value;
    try {
      if (el.hasAttribute("data-date")) { val = parseDateInput(val); el.value = mdy(val); }
      else if (el.hasAttribute("data-num")) val = parseNumInput(val);
    } catch (er) { note(er.message); return; }
    let url, body;
    if (k === "qbo") { url = `/invoices/qbo-invoice/${encodeURIComponent(id)}/expected`; body = { [field]: val }; }
    else {
      url = `/invoices/milestone/${id}`; body = { [field]: val, via: "schedule_panel" };
      const ev = Number(el.closest("[data-sp-ms]")?.dataset.estval) || 0;
      if ((field === "pct" || field === "amount") && val != null && ev > 0) {
        body = field === "pct" ? { pct: Math.round(val * 10) / 10, amount: Math.round(ev * val) / 100, via: "schedule_panel" }
          : { amount: r2(val), pct: Math.round((val / ev) * 1000) / 10, via: "schedule_panel" };
      }
    }
    el.disabled = true;
    if (await call(url, "PATCH", body)) reload(); else el.disabled = false;
  });
  // the QuickBooks invoices list stays open (or shut) across re-draws
  root.addEventListener("toggle", (e) => { const d = e.target; if (d && d.dataset && d.dataset.spQbfold) ui.folds[`qb:${d.dataset.spQbfold}`] = d.open; }, true);
  container._spJump = (go) => jump(go);
  container._spReload = (kind) => reload(kind);   // a save made outside the panel (Setup's Job details drawer)
  root.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.matches(".sp-ie")) { e.preventDefault(); e.target.blur(); return; }
    if ((e.key === "Enter" || e.key === " ") && e.target.matches("[data-sp-cell],[data-sp-x].sp-click,[data-sp-pm],.sp-es-h[data-sp-fold]")) { e.preventDefault(); e.target.click(); }
  });

  async function jump(go, btn) {
    if (go === "refresh") { btn.disabled = true; try { await api(`/billing/project/${encodeURIComponent(qboId)}/regenerate`, { method: "POST" }); reload(); } catch (er) { btn.disabled = false; note(`Couldn't refresh: ${er?.message || er}`); } return; }
    if (go === "closeout") { location.hash = "#/closeout"; return; }
    const [k, id] = go.split(/:(.*)/s);
    if (k === "tab") {
      if (parts.has("money") && !ui.only && ui.tab !== id) { ui.tab = id; render(container, qboId, D, parts, ui, opts); }
      const m = container.querySelector("[data-sp-money]");
      if (m) { m.scrollIntoView({ block: "start", behavior: "smooth" }); m.classList.remove("sp-hitc"); void m.offsetWidth; m.classList.add("sp-hitc"); }
      return;
    }
    if (k === "dates") { const key = `dates:${id === "first" ? (D.pk?.packages?.[0]?.id ?? "first") : id}`; if (ui.x !== key) toggleX(key); flash(`[data-sp-xslot="${key}"]`); return; }
    if (k === "inv" || k === "crew" || k === "exp") {
      // open that tab and the estimate's (or expense type's) section so its row is there
      if (parts.has("money") && (curTab() !== k || !ui.folds[`${k}:${id}`])) { if (!ui.only) ui.tab = k; ui.folds[`${k}:${id}`] = true; render(container, qboId, D, parts, ui, opts); }
      flash(`[data-sp-row="${k}:${id}"]`);
      return;
    }
    if (k === "est") { flash(`[data-sp-row="est:${id}"]`); return; }
    if (k === "pending") { flash(`[data-sp-row="pending"]`); return; }
    if (k === "who") { const w = container.querySelector("[data-sp-who]"); if (w) { w.scrollIntoView({ block: "start", behavior: "smooth" }); w.classList.remove("sp-hitc"); void w.offsetWidth; w.classList.add("sp-hitc"); } }
  }
  function flash(sel) {
    const r = container.querySelector(sel) || document.querySelector(sel);   // Setup: the row can be on another card
    if (!r) return;
    const row = r.closest("tr") || r;
    row.scrollIntoView({ block: "center", behavior: "smooth" });
    row.classList.remove("sp-hit"); void row.offsetWidth; row.classList.add("sp-hit");
  }

  // a job without packages: the assignment editor itself
  const legacy = root.querySelector("[data-sp-legacy]");
  if (legacy && D.iid) mountAssignmentPanel(legacy, D.iid, () => reload("assign"), { noHoldCancel: true });
}

function addDays(iso, n) { const d = dObj(iso); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
