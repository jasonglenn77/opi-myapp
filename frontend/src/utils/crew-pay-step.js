// 12/11 (owner + Ashley, approved mock): Project Setup's "Crew pay schedule" step,
// built on the per-crew pay lines (backend/app/crewlines, /api/crew-lines).
//
//   top       By crew company: labor + housing scheduled, and how much of it is
//             paid in QuickBooks, accepted, offered (no answer) or not offered yet
//   housing   who pays the hotel, per estimate (OPI books it, or in crew pay)
//   middle    each estimate: its pay lines (crew, date range, crew invoice date,
//             pay date, labor, housing, note), edited in place and saved when you
//             leave the field; "Fill from crew dates" and "Clear open payments";
//             one offer per crew on the estimate, built from that crew's lines
//             (Send / Resend / Mark accepted / Withdraw; lump sum or daily rate).
//             Pending change orders sit in their own block (conditional offers,
//             out of every total); $0 contract labor = "No crew pay needed".
//   bottom    the QuickBooks crew bills, per crew company (QuickBooks files them
//             against the project, never an estimate), burning down that crew's
//             lines; the by-payday view folded under it.
//
//   import { mountCrewPayStep } from "../utils/crew-pay-step.js";
//   const ctl = await mountCrewPayStep(el, qboProjectId, { closed, lodging, onChange, onSummary });
//   ctl.reload();  ctl.summary  (labor, housing, total, paid, accepted, waiting, notOffered, …)
//   12/11 step meter: planned (labor + housing on accepted estimates), paidAll (crew
//   labor + housing paid), over (red, "Paid over by $X" = overText), laborPaid, housingPaid
//   paidTotal (all the crews' bills, over included: use it, not paid + over), overTotal (= over),
//   overWhenPaid (the paid-over once the lines not paid yet are paid)
import { api } from "../api.js";
import { escapeHtml as esc } from "./html.js";
import "./estimate-pane.js";
import { openEstimateOfferModal, parseDateInput, parseNumInput } from "../pages/billing.js";

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const isoOf = (v) => (v ? String(v).slice(0, 10) : "");
const dObj = (iso) => { const [y, m, d] = isoOf(iso).split("-").map(Number); return new Date(y, (m || 1) - 1, d || 1); };
const fmtD = (iso) => { if (!iso) return "—"; const [y, m, d] = isoOf(iso).split("-"); return `${DOW[dObj(iso).getDay()]} ${m}/${d}/${y.slice(2)}`; };
const md = (iso) => { if (!iso) return ""; const [, m, d] = isoOf(iso).split("-"); return `${Number(m)}/${Number(d)}`; };
const mdy = (iso) => { if (!iso) return ""; const [y, m, d] = isoOf(iso).split("-"); return `${m}/${d}/${y.slice(2)}`; };
const money = (n) => (n == null || n === "" ? "—" : `${Number(n) < 0 ? "-" : ""}$${Math.round(Math.abs(Number(n))).toLocaleString("en-US")}`);
const num2 = (v) => (v == null || v === "" ? "" : (Math.round(Number(v) * 100) / 100).toLocaleString("en-US", { maximumFractionDigits: 2 }));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const todayIso = () => { const t = new Date(); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`; };
const enc = encodeURIComponent;

const STYLE = `
.cps{display:flex;flex-direction:column;gap:10px;color:#111827;font-size:13px}
.cps-h{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:baseline;margin:4px 0 2px}
.cps-h b{font-size:13px}
.cps-hint{font-size:11.5px;color:rgba(0,0,0,.55)}
.cps-chip{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;font-weight:700;border-radius:999px;padding:2px 9px;white-space:nowrap}
.cps-c-good{background:#d1fae5;color:#047857}.cps-c-warn{background:#fef3c7;color:#92400e}.cps-c-bad{background:#ffe4e6;color:#be123c}
.cps-c-info{background:#e0f2fe;color:#0369a1}.cps-c-quiet{background:#e2e8f0;color:#475569}
.cps-btn{border:1px solid rgba(0,0,0,.14);background:#fff;color:#111827;border-radius:8px;padding:4px 10px;font-size:12.5px;font-weight:600;cursor:pointer;white-space:nowrap}
.cps-btn:hover{background:#f1f5f9}.cps-btn:disabled{opacity:.45;cursor:not-allowed}
.cps-btn.pri{background:#4f7f61;border-color:#4f7f61;color:#fff}.cps-btn.pri:hover{background:#3f6a50}
.cps-stray{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;padding:8px 10px;margin:6px 0;font-size:12px;color:#78350f}
.cps-btn.warn{border-color:#be123c;color:#be123c}
.cps-link{background:none;border:0;padding:0;color:#2563eb;font-weight:600;cursor:pointer;font-size:inherit}
.cps-link:hover{text-decoration:underline}.cps-link:disabled{color:rgba(0,0,0,.35);cursor:not-allowed;text-decoration:none}
.cps-est{background:none;border:0;padding:0;color:#2563eb;font-weight:800;cursor:pointer;font-size:inherit;text-decoration:underline;text-underline-offset:2px}
.cps-roll{display:flex;flex-direction:column;gap:6px;padding:4px 0}
.cps-r1{display:grid;grid-template-columns:190px minmax(0,1fr) minmax(0,330px);gap:10px;align-items:center;font-size:12.5px}
@media(max-width:820px){.cps-r1{grid-template-columns:minmax(0,1fr)}}
.cps-r1 .n{font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cps-meter{display:flex;height:10px;border-radius:999px;overflow:hidden;background:#e5e7eb;gap:2px}
.cps-meter span{display:block;height:100%}
.cps-m-paid{background:#059669}.cps-m-billed{background:#f59e0b}.cps-m-acc{background:#2563eb}.cps-m-sent{background:#93c5fd}.cps-m-none{background:#e5e7eb}.cps-m-over{background:#dc2626}
.cps-key{display:flex;flex-wrap:wrap;gap:10px;font-size:11px;color:rgba(0,0,0,.55)}
.cps-key i{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:4px;vertical-align:-1px}
.cps-hz{display:flex;flex-wrap:wrap;gap:6px 16px;align-items:center;padding:8px 12px;background:#fffbeb;border-radius:10px;font-size:12px}
.cps-seg{display:inline-flex;background:#f1f5f9;border-radius:8px;padding:2px;gap:2px}
.cps-seg button{border:0;background:transparent;border-radius:6px;padding:3px 9px;font-size:11.5px;font-weight:700;color:#334155;cursor:pointer}
.cps-seg button[aria-selected="true"]{background:#111827;color:#fff}
.cps-seg button:disabled{cursor:not-allowed;opacity:.6}
.cps-blk{border:1px solid rgba(0,0,0,.10);border-radius:12px;overflow:hidden;background:#fff}
.cps-blk.quiet{background:#f8fafc}
.cps-bh{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;padding:8px 12px;cursor:pointer;background:#f8fafc}
.cps-bh:hover{background:#f1f5f9}
.cps-bh .car{color:rgba(0,0,0,.4);width:10px}
.cps-bh .m{margin-left:auto;display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.cps-bb{padding:8px 12px 12px;border-top:1px solid rgba(0,0,0,.08)}
.cps-acts{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;margin-bottom:6px}
.cps-scroll{overflow-x:auto}
.cps-t{width:100%;border-collapse:collapse;font-size:12.5px}
.cps-t th{font-size:10.5px;text-transform:uppercase;letter-spacing:.04em;color:rgba(0,0,0,.45);font-weight:700;text-align:left;padding:5px 6px;border-bottom:1px solid rgba(0,0,0,.1);white-space:nowrap}
.cps-t td{padding:3px 6px;border-bottom:1px solid rgba(0,0,0,.05);vertical-align:middle}
.cps-t .n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.cps-t tr.tot td{font-weight:800;border-bottom:0;padding-top:6px}
.cps-t tr.lock td{color:rgba(0,0,0,.62)}
.cps-in{border:1px solid transparent;border-radius:6px;background:transparent;padding:3px 6px;font-size:12.5px;color:#111827;width:100%;min-width:0;font-family:inherit}
.cps-in:hover:not(:disabled){border-color:rgba(0,0,0,.15);background:#fff}
.cps-in:focus{outline:none;border-color:#93c5fd;box-shadow:0 0 0 2px #bfdbfe;background:#fff}
.cps-in.n{text-align:right;font-variant-numeric:tabular-nums}
.cps-in:disabled{color:inherit;cursor:default}
select.cps-in{border-color:rgba(0,0,0,.12);background:#fff;width:auto;max-width:200px;padding:3px 4px}
.cps-in.d{width:7.2em}
.cps-in.money{width:6.8em}
.cps-two{display:inline-flex;align-items:center;gap:5px;flex:1 1 120px;min-width:110px}
.cps-two .l{font-size:10.5px;color:rgba(0,0,0,.5);font-weight:700;text-transform:uppercase;letter-spacing:.04em}
.cps-sub2{margin-top:-2px}
.cps-unlock{border:1px solid rgba(0,0,0,.14);background:#fff;border-radius:6px;font-size:11px;font-weight:700;padding:1px 7px;cursor:pointer;color:#475569}
.cps-unlock:hover{background:#f1f5f9}
.cps-t tr.unlocked td{background:#fff7ed}
.cps-in.dp{width:9.6em}
.cps-lab{display:flex;flex-direction:column;align-items:flex-end;gap:1px}
.cps-lab1{display:flex;flex-wrap:nowrap;align-items:center;justify-content:flex-end;gap:6px}
.cps-lb button{padding:1px 7px;font-size:10.5px}
.cps-t tr:not(:hover) .cps-lb:not(.on):not(:focus-within){opacity:.4}
.cps-dr{display:inline-flex;align-items:center;gap:3px;font-size:11.5px;color:rgba(0,0,0,.55);white-space:nowrap}
.cps-in.cps-rate{width:5.6em}.cps-in.cps-days{width:3.8em}
.cps-lab .cps-sub{text-align:right;white-space:nowrap}
.cps-form input[readonly]{background:#f8fafc;color:rgba(0,0,0,.6)}
.cps-split{display:flex;flex-direction:column;gap:6px;background:#f8fafc;border:1px dashed rgba(0,0,0,.18);border-radius:10px;padding:8px 10px;margin-bottom:8px;font-size:12.5px}
.cps-del{border:0;background:none;color:rgba(0,0,0,.35);cursor:pointer;font-size:13px;padding:2px 6px;border-radius:6px}
.cps-del:hover{background:#ffe4e6;color:#be123c}
.cps-offer{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;background:#f1f5f9;border-radius:10px;padding:7px 10px;margin-top:6px;font-size:12.5px}
.cps-offer.attn{background:#fef3c7}
.cps-offer.faint{background:#f8fafc;color:rgba(0,0,0,.55)}
.cps-offer .who{font-weight:700}
.cps-offer .r{margin-left:auto;display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.cps-form{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:flex-end;width:100%;padding-top:6px;border-top:1px dashed rgba(0,0,0,.12);margin-top:4px}
.cps-form label{display:flex;flex-direction:column;gap:2px;font-size:11px;color:rgba(0,0,0,.55);font-weight:600}
.cps-form input,.cps-form select{border:1px solid rgba(0,0,0,.18);border-radius:6px;padding:4px 6px;font-size:12.5px;background:#fff;color:#111827}
.cps-msg{font-size:12px;font-weight:600}
.cps-msg.bad{color:#be123c}.cps-msg.ok{color:#047857}
.cps-sub{font-size:11px;color:rgba(0,0,0,.5)}
details.cps-d>summary{cursor:pointer;font-size:12px;font-weight:700;color:rgba(0,0,0,.6);list-style:none;padding:4px 0}
details.cps-d>summary::-webkit-details-marker{display:none}
details.cps-d>summary::before{content:"▸ ";color:rgba(0,0,0,.4)}
details.cps-d[open]>summary::before{content:"▾ "}
`;
let cssDone = false;
function injectCss() { if (cssDone) return; cssDone = true; const s = document.createElement("style"); s.dataset.cps = "1"; s.textContent = STYLE; document.head.appendChild(s); }

const chip = (t, k = "quiet", attrs = "") => `<span class="cps-chip cps-c-${k}" ${attrs}>${t}</span>`;
// 12/11 (Ashley): a small labelled burn-down meter (labor or housing): paid of planned, red past it
function twoMeter(paid, plan, what) {
  const p = Number(paid) || 0, pl = Number(plan) || 0, tot = Math.max(p, pl) || 1;
  return `<span class="cps-two" title="${what}: $${Math.round(p).toLocaleString("en-US")} paid of $${Math.round(pl).toLocaleString("en-US")}"><span class="l">${what}</span><span class="cps-meter" style="flex:1;height:8px"><span class="cps-m-paid" style="width:${(Math.min(p, pl) / tot) * 100}%"></span><span class="cps-m-none" style="width:${(Math.max(0, pl - p) / tot) * 100}%"></span><span class="cps-m-over" style="width:${(Math.max(0, p - pl) / tot) * 100}%"></span></span></span>`;
}
const isPaid = (l) => l.state === "paid" || l.status === "paid";
const isOpen = (l) => !l.locked && l.status !== "paid" && !(Number(l.paid) > 0.5);
// a crew with payments still to make on the estimate (an offer matters for those)
const owes = (e, c) => (e.lines || []).some((l) => String(l.crew_id) === String(c.crew_id) && !isPaid(l));

// the offer state of one crew on one estimate, in words
function offerWords(c) {
  const o = c.offer || {}, st = c.offer_state;
  if (st === "sent") return chip(`Sent ${o.sent_at ? md(o.sent_at) : ""} · waiting for an answer`.replace("  ", " "), "warn");
  if (st === "crew_accepted") return chip("Crew accepted in the portal: approve it", "bad");
  if (st === "accepted") return chip(`Accepted${o.responded_at ? " " + md(o.responded_at) : ""}`, "good");
  if (st === "declined") return chip(`Declined${o.responded_at ? " " + md(o.responded_at) : ""}`, "bad");
  if (st === "withdrawn") return chip(o.replaced_at ? "Replaced" : "Withdrawn", "quiet");
  if (c.lines && c.paidUp) return chip("All paid · no offer on record", "quiet");
  return chip("Not sent", c.lines ? "warn" : "quiet");
}
// a line's status: what QuickBooks paid, else where its crew's offer stands
function lineStatus(l, c) {
  // 12/18 (Ashley): a bill entered in QuickBooks isn't paid until QuickBooks pays it
  if (Number(l.billed) > 0.5 && (l.state === "paid" || l.state === "partial")) {
    const cash = (Number(l.paid) || 0) - Number(l.billed);
    return chip(`Bill entered, not paid${cash > 0.5 ? ` · ${money(cash)} paid` : ""}`, "warn");
  }
  if (l.state === "paid" || l.status === "paid") return chip("Paid", "good");
  if (l.state === "partial") return chip(`Part paid · ${money(l.paid)}`, "warn");
  const st = c && c.offer_state;
  if (st === "accepted") return chip("Accepted", "info");
  if (st === "crew_accepted") return chip("Crew accepted", "bad");
  if (st === "sent") return chip("Offered", "info");
  return chip("Not offered", "quiet");
}

export async function mountCrewPayStep(host, entityId, opts = {}) {
  injectCss();
  const ui = { folds: {}, form: null, armed: null, msg: {}, unlocked: {}, allCrews: {}, split: {}, dailyDraft: {} };
  const ctl = { data: null, summary: null, reload, host, jump };
  let busy = false;

  async function reload(kind) {
    try {
      ctl.data = await api(`/crew-lines/project/${enc(entityId)}`);
    } catch (e) {
      host.innerHTML = `<div class="cps"><div class="cps-msg bad">Couldn't load the crew pay: ${esc(e?.message || "error")}</div></div>`;
      return ctl;
    }
    render();
    if (kind && opts.onChange) opts.onChange(kind);
    return ctl;
  }

  const closed = () => !!opts.closed;
  const ests = () => (ctl.data?.estimates || []);
  const counted = () => ests().filter((e) => e.counted && e.status === "accepted");
  const crewOf = (e, id) => (e.by_crew || []).find((c) => String(c.crew_id) === String(id));
  const estByKey = (k) => ests().find((e) => String(e.key) === String(k));
  const rangeLabel = (r) => (r.start ? `${md(r.start)} – ${md(r.end)}` : "no dates");
  const estDates = (e) => {
    const rs = (e.ranges || []).filter((r) => r.start);
    if (!rs.length) return "no dates yet";
    const s = rs.map((r) => r.start).sort()[0], en = rs.map((r) => r.end || r.start).sort().slice(-1)[0];
    return `${fmtD(s)} – ${fmtD(en)}`;
  };

  // ── model: per crew company, across the counted estimates ──
  function rollup() {
    const by = new Map();
    const get = (id, name) => { const k = String(id ?? "none"); if (!by.has(k)) by.set(k, { id, name: name || "No crew yet", sched: 0, acc: 0, sent: 0, none: 0, paid: 0, billed: 0, hz: 0, labPaid: 0, hzPaid: 0, hzExtra: 0, over: 0 }); return by.get(k); };
    for (const e of counted()) {
      if (e.not_needed) continue;
      for (const l of e.lines || []) {
        const c = crewOf(e, l.crew_id), g = get(l.crew_id, l.crew_name);
        const amt = Number(l.amount) || 0, st = c ? c.offer_state : "not_sent";
        g.sched += amt; g.hz += Number(l.housing) || 0;
        if (st === "accepted") g.acc += amt; else if (st === "sent" || st === "crew_accepted") g.sent += amt; else g.none += amt;
      }
    }
    // 12/15 (owner, #58/#59): older schedules not tied to a current estimate are
    // reference only (listed below, read-only): never in the meters or totals
    for (const a of (ctl.data?.actuals?.by_crew || [])) {
      const g = get(a.crew_id, a.crew_name);
      g.paid += Number(a.paid) || 0; g.over += Number(a.over) || 0; g.billed += Number(a.billed) || 0;
      g.labPaid += Number(a.labor_paid) || 0; g.hzPaid += Number(a.housing_counted) || 0; g.hzExtra += Number(a.housing_extra) || 0;
      // 12/15 (owner): paid, but nothing counted to pay it against: "no current schedule", not "paid over"
      g.noSched = !!a.no_schedule; g.older = Number(a.older_scheduled) || 0;
    }
    return [...by.values()].filter((g) => g.sched > 0.5 || g.paid > 0.5).sort((x, y) => y.sched - x.sched);
  }
  function computeSummary(roll) {
    const s = { labor: 0, housing: 0, otherSched: 0, total: 0, paid: 0, over: 0, accepted: 0, waiting: 0, notOffered: 0, offersWaiting: 0, crewAccepted: 0, staleOffers: 0, notAddingUp: 0, pendingLabor: Number(ctl.data?.summary?.pending_labor) || 0,
      laborPaid: 0, housingPaid: 0, paidTotal: 0, billed: 0, contractLabor: Number(ctl.data?.summary?.contract_labor) || 0, overContract: 0, overText: "" };
    for (const e of counted()) {
      if (e.not_needed) continue;
      s.labor += Number(e.totals?.labor) || 0; s.housing += Number(e.totals?.housing) || 0;
      if (!e.totals?.adds_up && (Number(e.contract_labor) || 0) > 0) s.notAddingUp += 1;
      for (const c of e.by_crew || []) {
        if (c.offer_state === "sent") s.offersWaiting += 1;
        if (c.offer_state === "crew_accepted") s.crewAccepted += 1;
        if (c.offer_stale && ["sent", "accepted", "crew_accepted"].includes(c.offer_state)) s.staleOffers += 1;
      }
    }
    s.otherSched = (ctl.data?.other_schedules || []).reduce((x, o) => x + (o.lines || []).reduce((y, l) => y + (Number(l.amount) || 0), 0), 0);
    s.total = r2(s.labor + s.housing);   // 12/15: older schedules (s.otherSched) are reference only, not counted
    s.noSchedPaid = 0; s.noSchedNames = [];
    for (const g of roll) {
      if (g.noSched) {     // 12/15: counted apart, never in paid / paid over (job-level labor paid still sees it)
        s.noSchedPaid += g.paid; s.noSchedNames.push(g.name); s.billed += g.billed;
        s.laborPaid += g.labPaid; s.housingPaid += g.hzPaid; s.paidTotal += g.paid;
        continue;
      }
      let left = Math.min(g.paid, g.sched);
      const take = (v) => { const t = Math.min(v, left); left -= t; return v - t; };
      s.paid += Math.min(g.paid, g.sched); s.over += Math.max(g.over, g.paid - g.sched, 0);
      s.accepted += take(g.acc); s.waiting += take(g.sent); s.notOffered += take(g.none); s.billed += g.billed;
      s.laborPaid += g.labPaid; s.housingPaid += g.hzPaid; s.paidTotal += g.paid;
    }
    // 12/11 (Ashley): crew labor paid beyond the accepted estimates' contract labor,
    // and everything the crews were paid beyond
    // the labor + housing on the accepted estimates: the step's meter shows it red
    s.overContract = s.contractLabor > 0.5 ? Math.max(0, s.laborPaid - s.contractLabor) : 0;
    s.planned = s.labor + s.housing;
    s.paidAll = s.laborPaid + s.housingPaid;
    const api0 = ctl.data?.summary || {};
    s.over = Math.max(s.over, s.planned > 0.5 ? s.paidAll - s.planned : 0, s.overContract, Number(api0.over) || 0, 0);
    s.overWhenPaid = Math.max(s.over, Number(api0.over_when_paid) || 0);   // once the lines not paid yet are paid
    s.overTotal = s.over;   // everything the crews were paid (paidTotal) and the paid-over total, for Setup's step head
    for (const k of Object.keys(s)) if (typeof s[k] === "number") s[k] = r2(s[k]);
    s.overText = s.over > 0.5 ? `Paid over by ${money(s.over)}` : "";
    return s;
  }

  // ── html ──
  function rollHtml(roll) {
    if (!roll.length) return "";
    const rows = roll.map((g) => {
      if (g.noSched) return `<div class="cps-r1"><span class="n" title="${esc(g.name)}">${esc(g.name)}</span>
        <div class="cps-meter" aria-label="${esc(g.name)}: no current schedule, ${money(g.paid)} paid"><span style="width:100%;background:#94a3b8" title="${esc(`${money(g.paid)} paid with no crew pay on an accepted estimate`)}"></span></div>
        <span class="cps-hint">${chip("No current schedule", "warn")} paid ${money(g.paid)}${g.older > 0.5 ? ` · older schedule ${money(g.older)}, for reference` : ""}</span></div>`;
      let left = Math.min(g.paid, g.sched);
      const take = (v) => { const t = Math.min(v, left); left -= t; return v - t; };
      const acc = take(g.acc), sent = take(g.sent), none = take(g.none);
      const paid = Math.min(g.paid, g.sched), over = Math.max(g.over, g.paid - g.sched, 0), tot = Math.max(g.sched, g.paid, paid + over) || 1;
      const billedIn = Math.min(g.billed, paid), cashIn = paid - billedIn;   // 12/18: entered, not paid yet
      const seg = (v, c, t) => (v > 0.5 ? `<span class="${c}" style="width:${(v / tot) * 100}%" title="${esc(t)}"></span>` : "");
      const labS = r2(g.sched - g.hz);
      return `<div class="cps-r1"><span class="n" title="${esc(g.name)}">${esc(g.name)}</span>
        <div class="cps-meter" aria-label="${esc(g.name)}: ${money(paid)} paid of ${money(g.sched)}">${seg(cashIn, "cps-m-paid", `${money(cashIn)} paid in QuickBooks`)}${seg(billedIn, "cps-m-billed", `${money(billedIn)} on bills entered in QuickBooks, not paid yet`)}${seg(acc, "cps-m-acc", `${money(acc)} accepted, not paid yet`)}${seg(sent, "cps-m-sent", `${money(sent)} offered, no answer yet`)}${seg(none, "cps-m-none", `${money(none)} not offered yet`)}${seg(over, "cps-m-over", `${money(over)} paid over the schedule`)}</div>
        <span class="cps-hint"><b style="color:#111827">${money(g.sched)}</b>${g.hz > 0.5 ? ` incl. ${money(g.hz)} housing` : ""} · ${money(g.paid - g.billed)} paid${g.billed > 0.5 ? ` · ${chip(`${money(g.billed)} billed, not paid yet`, "warn")}` : ""}${acc > 0.5 ? ` · ${money(acc)} accepted` : ""}${sent > 0.5 ? ` · ${money(sent)} waiting` : ""}${none > 0.5 ? ` · ${money(none)} not offered` : ""}${over > 0.5 ? ` · ${chip(`Paid over by ${money(over)}`, "bad")}` : ""}</span></div>
        ${g.hz > 0.5 || g.hzPaid > 0.5 ? `<div class="cps-r1 cps-sub2"><span class="cps-hint" style="padding-left:12px">labor / housing</span>
          <div style="display:flex;gap:6px;align-items:center">${twoMeter(Math.min(g.labPaid, labS), labS, "labor")}${twoMeter(g.hzPaid, g.hz, "housing")}</div>
          <span class="cps-hint">labor ${money(g.labPaid)} of ${money(labS)} · housing ${money(g.hzPaid)} of ${money(g.hz)}${g.hzExtra > 0.5 ? ` · ${money(g.hzExtra)} more housing billed: counted as a Lodging expense` : ""}</span></div>` : ""}`;
    }).join("");
    const S = ctl.summary || {};
    const banner = S.over > 0.5 ? `<div class="cps-hz" style="background:#ffe4e6;color:#9f1239"><b>${esc(S.overText)}</b><span>The crews have been paid ${money(S.paidAll)}${S.billed > 0.5 ? ` (${money(S.billed)} of it on bills entered in QuickBooks, not paid yet)` : ""} for ${money(S.planned)} of crew labor${S.housing > 0.5 ? " + housing" : ""} on the accepted estimates.${S.noSchedPaid > 0.5 ? ` ${money(S.noSchedPaid)} of it went to ${esc(S.noSchedNames.join(", "))}, with no current schedule.` : ""}${S.overWhenPaid > S.over + 0.5 ? ` The crew pay lines not paid yet would make it ${money(S.overWhenPaid)} over: check them before sending offers.` : ""}</span></div>` : S.noSchedPaid > 0.5 ? `<div class="cps-hz" style="background:#f1f5f9;color:#334155"><b>No current schedule</b><span>${esc(S.noSchedNames.join(", "))} ${S.noSchedNames.length === 1 ? "was" : "were"} paid ${money(S.noSchedPaid)} on this job with no crew pay on an accepted estimate. Add the payments to the estimate the work was for, or check where the bills belong.</span></div>` : "";
    return `${banner}<div><div class="cps-h"><b>By crew company</b><span class="cps-hint">labor + housing on the accepted estimates, and how much is paid, accepted, waiting on an answer or not offered yet</span></div>
      <div class="cps-roll">${rows}</div>
      <div class="cps-key"><span><i class="cps-m-paid"></i>paid in QuickBooks</span>${roll.some((g) => g.billed > 0.5) ? `<span><i class="cps-m-billed"></i>bill entered, not paid</span>` : ""}<span><i class="cps-m-acc"></i>accepted, not paid</span><span><i class="cps-m-sent"></i>offered, no answer</span><span><i class="cps-m-none" style="background:#e5e7eb"></i>not offered yet</span><span><i class="cps-m-over"></i>paid over</span>${roll.some((g) => g.noSched) ? `<span><i style="background:#94a3b8"></i>paid, no current schedule</span>` : ""}</div></div>`;
  }

  function housingHtml() {
    const xs = counted().filter((e) => !e.not_needed && ((e.lines || []).some(isOpen) || Number(e.totals?.housing) > 0));
    if (!xs.length) return "";
    const lod = opts.lodging || {};
    return `<div class="cps-hz"><b>Housing</b><span class="cps-hint">who pays the hotel:</span>
      ${xs.map((e) => {
        const hz = Number(e.totals?.housing) || 0, lb = lod[e.estimate_qbo_id];
        const tip = hz ? `${money(hz)} goes to the crew with its payments, out of the Lodging budget${lb != null ? ` (${money(lb)})` : ""}. Type it in the Housing column of each payment.` : `OPI books the hotel: the Lodging plan pays the bills${lb != null ? ` (${money(lb)} budget)` : ""}.`;
        return `<span style="display:inline-flex;gap:5px;align-items:center" title="${esc(tip)}"><b>#${esc(e.doc_number || e.key)}</b><span class="cps-seg">
          <button type="button" aria-selected="${!hz}" data-cps-hz="opi" data-k="${esc(e.key)}" ${closed() ? "disabled" : ""}>OPI books it</button>
          <button type="button" aria-selected="${!!hz}" data-cps-hz="crew" data-k="${esc(e.key)}" ${closed() ? "disabled" : ""}>${hz ? `In crew pay · ${money(hz)}` : "In crew pay"}</button></span></span>`;
      }).join("")}
      ${ui.armed && ui.armed.startsWith("hzopi:") ? `<span class="cps-msg bad">Take the housing off every open payment of #${esc((estByKey(ui.armed.slice(6)) || {}).doc_number || "")}? Click "OPI books it" again.</span>` : ""}
      ${ui.msg.hz ? `<span class="cps-msg ${ui.msg.hz.bad ? "bad" : "ok"}">${esc(ui.msg.hz.t)}</span>` : ""}</div>`;
  }

  function lineRow(e, l) {
    const c = crewOf(e, l.crew_id);
    const ro = closed() || e.status === "rejected";
    const wasLocked = !!l.locked || l.status === "paid";
    const unl = wasLocked && !!ui.unlocked[String(l.id)];
    const lk = wasLocked && !unl;
    const why = !wasLocked ? "" : unl ? "Unlocked: your changes are saved and logged." : l.locked && l.status !== "paid" ? "Matched to a QuickBooks bill: unlock it to change more than the note." : "Paid: unlock it to change its dates, amounts or crew.";
    const dis = ro || lk ? "disabled" : "";
    const id = esc(String(l.id)), k = esc(e.key);
    // 12/11 (Ashley): the crews assigned on this job first (Crew company assigned
    // step + the estimates' paid crews), the line's own crew, then "Other crew…"
    const cos = ctl.data.companies || [];
    const mine = new Set((ctl.data.assigned_crews || []).map(String));
    if (l.crew_id) mine.add(String(l.crew_id));
    const full = !!ui.allCrews[String(l.id)] || !mine.size;
    const shown = full ? cos : cos.filter((co) => mine.has(String(co.id)));
    const crewSel = `<select class="cps-in" data-cps-f="crew_id" data-k="${k}" data-l="${id}" ${dis} aria-label="Crew company">
      ${l.crew_id ? "" : `<option value="">Pick a crew…</option>`}${shown.map((co) => `<option value="${co.id}" ${String(co.id) === String(l.crew_id) ? "selected" : ""}>${esc(co.name)}</option>`).join("")}${full ? "" : `<option value="__other">Other crew…</option>`}</select>`;
    const rs = (e.ranges || []).filter((r) => r.start);
    const rangeSel = `<select class="cps-in" data-cps-f="schedule_item_id" data-k="${k}" data-l="${id}" ${dis} aria-label="Date range">
      <option value="">${rs.length ? "Whole estimate" : "No dates yet"}</option>${rs.map((r) => `<option value="${r.id}" ${String(r.id) === String(l.schedule_item_id) ? "selected" : ""}>${esc(rangeLabel(r))}</option>`).join("")}</select>`;
    const dt = (f, v) => `<input type="date" class="cps-in dp" data-cps-f="${f}" data-dp data-k="${k}" data-l="${id}" value="${isoOf(v)}" ${dis} aria-label="${f === "pay_date" ? "Pay date" : "Crew invoice date"}">`;
    const amt = (f, v) => `<input class="cps-in n money" data-cps-f="${f}" data-num data-k="${k}" data-l="${id}" value="${v ? num2(v) : ""}" placeholder="${f === "housing" ? "–" : "0"}" ${dis} aria-label="${f === "labor" ? "Labor" : "Housing"}">`;
    const canDel = !ro && !lk && !(Number(l.paid) > 0.5);
    // 12/16 (#61): a payment can be a daily rate: rate x estimated days = its labor (the app works it out)
    const draft = ui.dailyDraft[String(l.id)];
    const isDaily = l.pay_basis === "daily" || !!draft;
    const seg = `<span class="cps-seg cps-lb ${isDaily ? "on" : ""}" role="group" aria-label="How this payment is paid">${[["lump", "Lump", "A set amount"], ["daily", "Daily", "A day rate × the estimated days: the crew is paid for the days actually worked"]].map(([v, t, ti]) =>
      `<button type="button" data-cps-lb="${v}" data-k="${k}" data-l="${id}" aria-selected="${(v === "daily") === isDaily}" title="${ti}" ${dis}>${t}</button>`).join("")}</span>`;
    const dnum = (f, v, ph, cls, lbl) => `<input class="cps-in n ${cls}" data-cps-f="${f}" data-num data-k="${k}" data-l="${id}" value="${v != null && v !== "" ? num2(v) : ""}" placeholder="${ph}" ${dis} aria-label="${lbl}">`;
    const labCell = !isDaily ? `<div class="cps-lab"><div class="cps-lab1">${seg}${amt("labor", l.labor)}</div></div>`
      : `<div class="cps-lab"><div class="cps-lab1">${seg}<span class="cps-dr">$${dnum("day_rate", l.pay_basis === "daily" ? l.day_rate : draft?.rate, "rate", "cps-rate", "Day rate")}/day ×${dnum("est_days", l.pay_basis === "daily" ? l.est_days : draft?.days, "days", "cps-days", "Estimated days")}days</span></div>
        <span class="cps-sub">${l.pay_basis === "daily" ? `= ${money(l.labor)} est., paid for days worked` : "type the day rate and the estimated days"}</span></div>`;
    return `<tr class="${lk ? "lock" : unl ? "unlocked" : ""}" title="${esc(why)}" data-cps-row="${k}:${id}">
      <td>${crewSel}</td><td>${rangeSel}</td><td>${dt("send_invoice_date", l.send_invoice_date)}</td><td>${dt("pay_date", l.pay_date)}</td>
      <td class="n">${labCell}</td><td class="n">${amt("housing", l.housing)}</td>
      <td class="n" style="font-weight:800">${money(l.amount)}</td>
      <td style="min-width:130px"><input class="cps-in" data-cps-f="note" data-k="${k}" data-l="${id}" value="${esc(l.note || "")}" placeholder="—" ${ro ? "disabled" : ""} aria-label="Note"></td>
      <td style="white-space:nowrap">${lineStatus(l, c)}${wasLocked && !ro ? ` <button type="button" class="cps-unlock" data-cps-unlock="${id}" title="${esc(unl ? "Lock it again" : why)}">${unl ? "🔓 Lock" : "🔒 Unlock"}</button>` : lk ? ` <span class="cps-sub" title="${esc(why)}">🔒</span>` : ""}</td>
      <td class="n">${canDel ? `<button type="button" class="cps-del" data-cps-del="${id}" data-k="${k}" title="Remove this payment" aria-label="Remove this payment">✕</button>` : ""}</td></tr>`;
  }

  function offerBar(e, c) {
    const k = esc(e.key), cid = c.crew_id, st = c.offer_state, o = c.offer || {};
    const formOpen = ui.form && ui.form.k === e.key && String(ui.form.crew) === String(cid);
    const pend = e.status === "pending";
    const daily = o.pay_basis === "daily" && o.day_rate && ["sent", "crew_accepted", "accepted"].includes(st) ? ` · offered at a daily rate: ${money(o.day_rate)} × ${num2(o.est_days)} days (est. ${money(Number(o.day_rate) * Number(o.est_days))}), paid for days worked` : "";
    const amt = c.lines ? `${c.day_rate ? `${money(c.day_rate)}/day × ${num2(c.est_days)} est. days · ` : ""}${money(c.labor)} labor${c.housing > 0.5 ? ` + ${money(c.housing)} housing` : ""} · ${c.lines} payment${c.lines === 1 ? "" : "s"}` : "no pay lines yet";
    let btns = "";
    if (!closed() && e.status !== "rejected") {
      const send = (label, pri) => `<button type="button" class="cps-btn ${pri ? "pri" : ""}" data-cps-o="send" data-k="${k}" data-c="${cid}" ${c.lines ? "" : `disabled title="Add this crew's pay lines first: the offer is sent with them"`}>${label}</button>`;
      if (st === "sent") btns = `<button type="button" class="cps-btn" data-cps-o="accept" data-k="${k}" data-c="${cid}" data-oid="${o.id}">Mark accepted</button>${send(c.offer_stale ? "Resend (lines changed)" : "Resend", !!c.offer_stale)}<button type="button" class="cps-btn" data-cps-o="withdraw" data-k="${k}" data-c="${cid}" data-oid="${o.id}">Withdraw</button>`;
      else if (st === "crew_accepted") btns = `<button type="button" class="cps-btn pri" data-cps-o="accept" data-k="${k}" data-c="${cid}" data-oid="${o.id}">Approve</button><button type="button" class="cps-btn" data-cps-o="withdraw" data-k="${k}" data-c="${cid}" data-oid="${o.id}">Withdraw</button>`;
      else if (st === "accepted") btns = `${send(c.offer_stale ? "Send revised offer" : "Resend", !!c.offer_stale)}<button type="button" class="cps-btn" data-cps-o="withdraw" data-k="${k}" data-c="${cid}" data-oid="${o.id}">Withdraw</button>`;
      else btns = send(st === "withdrawn" || st === "declined" ? "Send again" : pend ? "Send early offer" : "Send offer", !(c.lines && !owes(e, c)));
    }
    c.paidUp = !owes(e, c);
    const attn = st === "sent" || st === "crew_accepted" || (c.offer_stale && ["sent", "accepted"].includes(st)) || (st === "not_sent" && c.lines && !c.paidUp);
    const armed = ui.armed === `wd:${e.key}:${cid}`;
    const m = ui.msg[`o:${e.key}:${cid}`];
    return `<div class="cps-offer ${!c.lines && st === "not_sent" ? "faint" : attn ? "attn" : ""}" data-cps-offer="${k}:${cid}">
      <span class="who">Offer · ${esc(c.crew_name || "crew")}</span><span>${amt}${daily}</span>${offerWords(c)}
      ${c.offer_stale && ["sent", "accepted", "crew_accepted"].includes(st) ? chip("Lines changed since it was sent", "warn") : ""}
      ${pend ? chip("Conditional: on the customer approving", "quiet") : ""}
      <span class="r">${armed ? `<span class="cps-msg bad">Withdraw this offer? Click Withdraw again.</span>` : ""}${btns}</span>
      ${m ? `<span class="cps-msg ${m.bad ? "bad" : "ok"}" style="width:100%">${esc(m.t)}</span>` : ""}
      ${formOpen ? formHtml(e, c) : ""}</div>`;
  }

  // the small inline forms under an offer: how it's paid (before writing the offer), or the crew's yes
  function formHtml(e, c) {
    const f = ui.form, k = esc(e.key), cid = c.crew_id;
    if (f.kind === "accept") {
      return `<div class="cps-form" data-cps-form="accept">
        <label>Accepted on<input type="date" data-ff="date" value="${todayIso()}"></label>
        <label>How<select data-ff="via"><option value="phone">Phone call</option><option value="text">Text</option><option value="email">Email</option><option value="in_person">In person</option><option value="other">Other</option></select></label>
        <label style="flex:1 1 180px">Note<input data-ff="note" placeholder="optional"></label>
        <button type="button" class="cps-btn pri" data-cps-o="accept-save" data-k="${k}" data-c="${cid}" data-oid="${c.offer?.id}">Save</button>
        <button type="button" class="cps-link" data-cps-o="cancel">Cancel</button></div>`;
    }
    const isDaily = f.basis === "daily";
    const d = f.draft || {};
    const rate = f.rate ?? d.day_rate ?? (e.daily && e.daily.rate) ?? "";
    const days = f.days ?? d.est_days ?? (e.daily && e.daily.days) ?? "";
    const est = isDaily && Number(rate) && Number(days) ? Number(rate) * Number(days) : null;
    const fromLines = isDaily && !!d.daily_from_lines;   // 12/16 (#61): the daily-rate pay lines name them
    const ro = fromLines ? `readonly title="From this crew's daily-rate pay lines: change them on the lines"` : "";
    return `<div class="cps-form" data-cps-form="send">
      <label>How it's paid<span class="cps-seg"><button type="button" data-cps-basis="lump" aria-selected="${!isDaily}">Lump sum · ${money(c.labor)}</button><button type="button" data-cps-basis="daily" aria-selected="${isDaily}">Daily rate</button></span></label>
      ${isDaily ? `<label>Day rate<input data-ff="rate" inputmode="decimal" value="${esc(num2(rate))}" style="width:7em" ${ro}></label>
        <label>Est. days<input data-ff="days" inputmode="decimal" value="${esc(num2(days))}" style="width:5em" ${ro}></label>
        <span class="cps-hint" style="align-self:center">${est ? `Est. ${money(est)}, paid for the days actually worked` : "paid for the days actually worked"}${fromLines ? " · from the pay lines" : ""}</span>` : ""}
      <button type="button" class="cps-btn pri" data-cps-o="write" data-k="${k}" data-c="${cid}">Write the offer…</button>
      <button type="button" class="cps-link" data-cps-o="cancel">Cancel</button>
      ${e.status === "pending" ? `<span class="cps-hint" style="width:100%">The customer hasn't approved this change order: the offer says the work depends on it, and the crew goes on the job when it's approved.</span>` : ""}</div>`;
  }

  function estBlock(e) {
    const k = e.key, ek = esc(k);
    const lines = (e.lines || []).slice().sort((x, y) => (x.pay_date || "9999").localeCompare(y.pay_date || "9999"));
    const pend = e.status === "pending", rej = e.status === "rejected";
    const waiting = (e.by_crew || []).filter((c) => c.offer_state === "sent" || c.offer_state === "crew_accepted").length;
    const notSent = (e.by_crew || []).filter((c) => c.lines && owes(e, c) && ["not_sent", "withdrawn", "declined"].includes(c.offer_state)).length;
    const t = e.totals || {}, cl = Number(e.contract_labor) || 0;
    const diff = r2((Number(t.labor) || 0) - cl);
    const sumChip = pend ? chip("Pending: not in totals", "warn") : rej ? chip("Rejected", "quiet")
      : !lines.length ? chip("No payments yet", "warn") : Math.abs(diff) <= 1 ? chip("Adds up", "good") : chip(`${diff > 0 ? "Over" : "Under"} by ${money(Math.abs(diff))}`, "warn");
    const dflt = (e.stray || []).length ? true : pend ? !!(lines.length || (e.by_crew || []).some((c) => c.offer)) : (!lines.length || !t.adds_up || waiting > 0 || notSent > 0 || counted().length <= 2);
    const open = ui.folds[k] == null ? dflt : ui.folds[k];
    const head = `<div class="cps-bh" data-cps-fold="${ek}" role="button" tabindex="0" aria-expanded="${open}">
      <span class="car" aria-hidden="true">${open ? "▾" : "▸"}</span>
      <span>Estimate ${e.estimate_qbo_id ? `<button type="button" class="cps-est" data-est-pane="${esc(e.estimate_qbo_id)}" title="See this estimate line by line">#${esc(e.doc_number || k)}</button>` : `<b>#${esc(e.doc_number || k)}</b>`}</span>
      <span class="cps-hint">${e.kind === "change_order" ? "Change order · " : ""}${pend ? "pending · " : ""}contract labor <b style="color:#111827">${money(cl)}</b>${e.daily ? ` · daily rate ${money(e.daily.rate)} × ${num2(e.daily.days)} days` : ""} · ${esc(e.package ? e.package.name + " · " : "")}${esc(estDates(e))}</span>
      <span class="m">${waiting ? chip(`${waiting} offer${waiting === 1 ? "" : "s"} waiting`, "warn") : ""}${notSent && !pend ? chip(`${notSent} not sent`, "warn") : ""}${(e.stray || []).length ? chip("Pay for a crew not on the dates", "warn") : ""}<span class="cps-hint"><b style="color:#111827">${money(t.total)}</b> · ${lines.length} payment${lines.length === 1 ? "" : "s"}</span>${sumChip}</span></div>`;
    if (!open) return `<div class="cps-blk ${pend || rej ? "quiet" : ""}" data-cps-est="${ek}">${head}</div>`;
    const ro = closed() || rej;
    const openLines = lines.filter(isOpen).length;
    const armedFill = ui.armed === `fill:${k}`, armedClr = ui.armed === `clr:${k}`;
    const acts = ro ? "" : `<div class="cps-acts">
      <button type="button" class="cps-btn" data-cps-fill="${ek}" title="One payment per crew, per date range, per payday (every other Friday), labor split by days on site. Paid payments stay.">${armedFill ? `Replace ${openLines} open payment${openLines === 1 ? "" : "s"}? Click again` : "Fill from crew dates"}</button>
      ${openLines ? `<button type="button" class="cps-link" data-cps-clear="${ek}" style="${armedClr ? "color:#be123c" : ""}">${armedClr ? `Remove ${openLines} open payment${openLines === 1 ? "" : "s"}? Click again` : "Clear open payments"}</button>` : ""}
      <button type="button" class="cps-link" data-cps-add="${ek}">+ Add payment</button>
      ${ui.msg[`e:${k}`] ? `<span class="cps-msg ${ui.msg[`e:${k}`].bad ? "bad" : "ok"}">${esc(ui.msg[`e:${k}`].t)}</span>` : `<span class="cps-hint">Type in any cell: it saves when you leave it.</span>`}</div>`;
    const tot = `<tr class="tot"><td colspan="4">Σ ${lines.length} payment${lines.length === 1 ? "" : "s"}</td><td class="n">${money(t.labor)}</td><td class="n">${Number(t.housing) ? money(t.housing) : "–"}</td><td class="n">${money(t.total)}</td>
      <td colspan="3" class="cps-hint" style="font-weight:600">${pend ? "pending: kept out of crew labor and Cash Flow until accepted" : Math.abs(diff) <= 1 ? "labor matches the contract labor" : `labor is ${money(Math.abs(diff))} ${diff > 0 ? "over" : "under"} the contract labor (${money(cl)})`}</td></tr>`;
    const table = lines.length ? `<div class="cps-scroll"><table class="cps-t"><thead><tr><th>Crew</th><th>Dates</th><th>Crew invoice</th><th>Pay date</th><th class="n">Labor</th><th class="n">Housing</th><th class="n">Pay</th><th>Note</th><th>Status</th><th></th></tr></thead>
      <tbody>${lines.map((l) => lineRow(e, l)).join("")}${tot}</tbody></table></div>`
      : `<div class="cps-hint" style="padding:6px 0">No payments yet.${ro ? "" : ` “Fill from crew dates” builds them from the crews on this estimate's dates.`}</div>`;
    // 12/11 (Ashley): labor and housing burn down separately (what the crew bills paid on these lines)
    const meters = !pend && lines.length ? `<div style="display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;margin:6px 0 2px">
      ${twoMeter(t.paid_labor, t.labor, "labor")}<span class="cps-hint">${money(t.paid_labor)} of ${money(t.labor)} labor paid</span>
      ${Number(t.housing) > 0.5 ? `${twoMeter(t.paid_housing, t.housing, "housing")}<span class="cps-hint">${money(t.paid_housing)} of ${money(t.housing)} housing paid</span>` : ""}</div>` : "";
    const crews = (e.by_crew || []).filter((c) => c.lines || c.offer);
    const stubs = (e.by_crew || []).filter((c) => !c.lines && !c.offer);
    const offers = crews.map((c) => offerBar(e, c)).join("")
      + (stubs.length ? `<div class="cps-hint" style="margin-top:6px">Also on this estimate's dates, no payments yet: ${stubs.map((c) => esc(c.crew_name)).join(", ")}. ${ro ? "" : "Give them payments (Crew column) to send them an offer."}</div>` : "");
    return `<div class="cps-blk ${pend || rej ? "quiet" : ""}" data-cps-est="${ek}">${head}<div class="cps-bb">${splitHtml(e)}${strayHtml(e)}${acts}${table}${meters}${offers || (lines.length ? "" : `<div class="cps-hint" style="margin-top:6px">No crew on this estimate's dates yet: pick one in the Crew step, or add a payment and pick its crew.</div>`)}</div></div>`;
  }

  // unpaid pay for a crew that isn't on the dates (the crew changed, the pay didn't)
  function strayHtml(e) {
    return (e.stray || []).map((s, i) => `<div class="cps-stray"><span><b>${esc(s.crew_name)}</b> still has ${money(s.amount)} unpaid here, but isn't on ${s.lines.length === 1 ? "its" : "their"} dates.</span>
      ${closed() ? "" : s.to.map((c) => `<button type="button" class="cps-btn" data-cps-stray="${i}" data-k="${esc(e.key)}" data-to="${c.id}">Move it to ${esc(c.name)}</button>`).join("")}
      <span class="cps-hint">Or put ${esc(s.crew_name)} back on the dates in the Crew step.</span></div>`).join("");
  }

  function zeroBlock(e) {
    const show = ui.folds[`z:${e.key}`];
    return `<div class="cps-blk quiet"><div class="cps-bh" style="cursor:default">
      <span>Estimate ${e.estimate_qbo_id ? `<button type="button" class="cps-est" data-est-pane="${esc(e.estimate_qbo_id)}">#${esc(e.doc_number || e.key)}</button>` : `<b>#${esc(e.doc_number || e.key)}</b>`}</span>
      <span class="cps-hint">${e.kind === "change_order" ? "Change order · " : ""}$0 contract labor: no crew assignment, crew pay or offer needed</span>
      <span class="m">${chip("No crew pay needed", "quiet")}${closed() || show ? "" : `<button type="button" class="cps-link" data-cps-zero="${esc(e.key)}">Add crew pay anyway</button>`}</span></div>
      ${show ? `<div class="cps-bb"><div class="cps-acts"><button type="button" class="cps-link" data-cps-add="${esc(e.key)}">+ Add payment</button></div></div>` : ""}</div>`;
  }

  function otherHtml() {
    const os = ctl.data?.other_schedules || [];
    if (!os.length) return "";
    const all = r2(os.reduce((x, o) => x + (o.lines || []).reduce((y, l) => y + (Number(l.amount) || 0), 0), 0));
    return `<details class="cps-d"><summary>Older schedules not tied to a current estimate (${os.length}, ${money(all)}): for reference only, not counted</summary>
      <div class="cps-hint" style="margin:4px 0 2px">These came from the job's Drive Payment Schedule sheet, or from an estimate that's no longer on this job. They're shown so nothing is lost, but they are left out of the crew meters, the totals, paid over, Pay Dates and Cash Flow: only the estimates' crew pay and the QuickBooks bills count. If some of this work is still owed, add it as a payment on the estimate it belongs to.</div>
      ${os.map((s) => {
        const ls = s.lines || [];
        const tot = r2(ls.reduce((x, l) => x + (Number(l.amount) || 0), 0));
        return `<div class="cps-blk quiet" style="margin-top:6px"><div class="cps-bh" style="cursor:default"><b>${esc(s.doc_number ? "#" + s.doc_number : s.source_file || s.key || "Schedule")}</b>
          <span class="cps-hint">${esc(s.source_file || s.source || "")}</span><span class="m"><span class="cps-hint"><b style="color:#111827">${money(tot)}</b> · ${ls.length} payment${ls.length === 1 ? "" : "s"}</span></span></div>
          ${ls.length ? `<div class="cps-bb cps-scroll"><table class="cps-t"><thead><tr><th>Crew</th><th>Pay date</th><th class="n">Labor</th><th class="n">Housing</th><th class="n">Pay</th><th>Note</th></tr></thead><tbody>
            ${ls.map((l) => `<tr><td>${esc(l.crew_name || "—")}</td><td>${fmtD(l.pay_date)}</td><td class="n">${money(l.labor)}</td><td class="n">${Number(l.housing) ? money(l.housing) : "–"}</td><td class="n">${money(l.amount)}</td><td>${esc(l.note || "")}</td></tr>`).join("")}</tbody></table></div>` : ""}</div>`;
      }).join("")}</details>`;
  }

  function billsHtml() {
    const A = ctl.data?.actuals || {};
    const by = (A.by_crew || []).filter((x) => (x.bills || []).length);   // companies with no bills yet: the roll-up on top already shows them
    const other = A.other || [];
    const bill = (y) => `<tr><td>${fmtD(y.date)}</td><td>${esc(y.vendor || "—")}</td><td>${y.doc ? `#${esc(y.doc)}` : "—"}</td><td>${y.kind === "housing" ? chip("Housing", "info") : "Labor"}</td><td class="cps-hint">${esc(y.item || "")}</td><td class="n">${money(y.amount)}</td></tr>`;
    const head = `<thead><tr><th>Date</th><th>Vendor</th><th>Bill</th><th>For</th><th>Item</th><th class="n">Amount</th></tr></thead>`;
    const blocks = by.map((x) => {
      const s = Number(x.scheduled) || 0, p = Number(x.paid) || 0, tot = Math.max(s, p) || 1;
      const ys = (x.bills || []).slice().sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
      return `<div class="cps-blk"><div class="cps-bh" style="cursor:default"><b>${esc(x.crew_name)}</b>
          <span class="cps-meter" style="width:140px" title="${esc(`${money(p)} paid of ${money(s)} scheduled`)}"><span class="cps-m-paid" style="width:${(Math.min(p, s) / tot) * 100}%"></span><span class="cps-m-none" style="width:${(Math.max(0, s - p) / tot) * 100}%"></span><span class="${x.no_schedule ? "" : "cps-m-over"}" style="width:${(Math.max(0, p - s) / tot) * 100}%${x.no_schedule ? ";background:#94a3b8" : ""}"></span></span>
          <span class="cps-hint"><b style="color:#111827">${money(p)}</b> ${x.no_schedule ? `paid · no current schedule${Number(x.older_scheduled) > 0.5 ? ` (older schedule ${money(x.older_scheduled)}, for reference)` : ""}` : `paid of ${money(s)} scheduled`}${Number(x.housing_paid) > 0.5 ? ` (incl. ${money(x.housing_paid)} housing)` : ""}${Number(x.over) > 0.5 ? ` · <b style="color:#be123c">${money(x.over)} over</b>` : Number(x.left) > 0.5 ? ` · ${money(x.left)} left` : ""}</span></div>
        ${ys.length ? `<details class="cps-d" style="padding:0 12px 6px"><summary>${ys.length} bill${ys.length === 1 ? "" : "s"}</summary><div class="cps-scroll"><table class="cps-t">${head}<tbody>${ys.map(bill).join("")}</tbody></table></div></details>` : `<div class="cps-hint" style="padding:0 12px 8px">No bills in QuickBooks yet.</div>`}</div>`;
    }).join("");
    const otherBlk = other.length ? `<div class="cps-blk quiet"><div class="cps-bh" style="cursor:default"><b>Not a crew company on this job</b><span class="cps-hint">${money(A.other_total)}: Contract Labor bills from vendors that aren't mapped to a crew. Check where these belong.</span></div>
      <div class="cps-bb cps-scroll"><table class="cps-t">${head}<tbody>${other.map(bill).join("")}</tbody></table></div></div>` : "";
    return `<div><div class="cps-h"><b>Crew bills in QuickBooks</b><span class="cps-hint">QuickBooks files crew bills against the project and the crew company, not an estimate: each company's bills count down its payments, earliest first. A crew's own Lodging lines count as housing paid.</span></div>
      <div style="display:flex;flex-direction:column;gap:8px">${blocks || `<div class="cps-hint">No crew bills in QuickBooks for this project yet.</div>`}${otherBlk}</div>
      ${paydayHtml()}</div>`;
  }

  // every counted payment by pay date and crew company: how OPI pays
  function paydayHtml() {
    const rows = [];
    for (const e of counted()) for (const l of e.lines || []) rows.push({ d: l.pay_date || "", co: l.crew_name || "No crew yet", amt: Number(l.amount) || 0, hz: Number(l.housing) || 0, paid: l.state === "paid" || l.status === "paid", doc: e.doc_number });
    if (!rows.length) return "";
    const g = new Map();
    for (const x of rows) { const k = `${x.d}|${x.co}`; if (!g.has(k)) g.set(k, { d: x.d, co: x.co, amt: 0, hz: 0, n: 0, paid: true, docs: new Set() }); const y = g.get(k); y.amt += x.amt; y.hz += x.hz; y.n += 1; y.paid = y.paid && x.paid; y.docs.add(x.doc); }
    const list = [...g.values()].sort((a, b) => (a.d || "9999").localeCompare(b.d || "9999") || a.co.localeCompare(b.co));
    const today = todayIso();
    return `<details class="cps-d" style="margin-top:8px" ${ui.folds.payday ? "open" : ""} data-cps-dfold="payday"><summary>By payday <span style="font-weight:500;color:rgba(0,0,0,.4)">(every payment by pay date and crew company)</span></summary>
      <div class="cps-scroll"><table class="cps-t"><thead><tr><th>Pay date</th><th>Crew company</th><th>Estimates</th><th class="n">Payments</th><th class="n">Housing</th><th class="n">Pay</th><th></th></tr></thead><tbody>
      ${list.map((y) => `<tr><td style="${y.d && y.d >= today ? "font-weight:700" : ""}">${y.d ? fmtD(y.d) : "no date"}</td><td>${esc(y.co)}</td><td class="cps-hint">${[...y.docs].filter(Boolean).map((d) => "#" + esc(d)).join(", ")}</td><td class="n">${y.n}</td><td class="n">${y.hz ? money(y.hz) : "–"}</td><td class="n" style="font-weight:700">${money(y.amt)}</td><td>${y.paid ? chip("Paid", "good") : ""}</td></tr>`).join("")}
      </tbody></table></div></details>`;
  }

  // an old "% split across crews" not converted yet: convert it into per-crew lines (preview first)
  function splitHtml(e) {
    const sp = e.old_split;
    if (!sp || !sp.length) return "";
    const st = ui.split[e.key] || {};
    const pcts = sp.map((a) => `${esc(a.crew_name || "crew")} ${num2(a.pct)}%`).join(" · ");
    let body = "";
    if (st.plan) {
      const P = st.plan;
      body = `<div class="cps-scroll"><table class="cps-t"><thead><tr><th>Crew</th><th>Pay date</th><th class="n">Labor</th><th class="n">Housing</th><th>What happens</th></tr></thead><tbody>
        ${(P.lines || []).map((l) => `<tr><td>${esc(l.crew)}</td><td>${l.pay_date ? fmtD(l.pay_date) : "—"}</td><td class="n">${money(l.labor)}</td><td class="n">${Number(l.housing) ? money(l.housing) : "–"}</td><td class="cps-hint">${l.action === "keep (paid)" ? "paid: stays with the crew that was paid" : l.action === "reuse" ? `this payment (was ${money(l.from_amount)})` : "new payment"}</td></tr>`).join("")}
        </tbody></table></div>
        <div class="cps-hint">Each crew ends at: ${Object.entries(P.result || {}).map(([n, v]) => `${esc(n)} ${money(v)}`).join(" · ") || "—"}${P.note ? ` · <b style="color:#92400e">${esc(P.note)}</b>` : ""}</div>
        <div style="display:flex;gap:8px;align-items:center"><button type="button" class="cps-btn pri" data-cps-split="apply" data-k="${esc(e.key)}">Convert it</button><button type="button" class="cps-link" data-cps-split="cancel" data-k="${esc(e.key)}">Cancel</button><span class="cps-hint">The % split goes away; each payment keeps its dates. You can change any amount after.</span></div>`;
    }
    return `<div class="cps-split"><div style="display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center">${chip(`Old split: ${pcts}`, "quiet")}
      <span class="cps-hint">Crew pay lines replace the % split: give each crew its own payments.</span>
      ${closed() || st.plan ? "" : `<button type="button" class="cps-btn" data-cps-split="plan" data-k="${esc(e.key)}">Convert to crew lines…</button>`}
      ${st.msg ? `<span class="cps-msg ${st.bad ? "bad" : "ok"}">${esc(st.msg)}</span>` : ""}</div>${body}</div>`;
  }
  async function splitAct(b) {
    const k = b.dataset.k, op = b.dataset.cpsSplit;
    if (op === "cancel") { delete ui.split[k]; render(); return; }
    b.disabled = true;
    try {
      if (op === "plan") { ui.split[k] = { plan: await api(`${base(k)}/split-plan`) }; ui.folds[k] = true; render(); return; }
      const r = await call(`${base(k)}/split-convert`, "POST", {});
      delete ui.split[k];
      say(`e:${k}`, `Converted: ${r.lines} payment${r.lines === 1 ? "" : "s"} now have their own crew.`);
      await reload("crew");
    } catch (err) { ui.split[k] = { ...(ui.split[k] || {}), msg: `Couldn't ${op === "plan" ? "work it out" : "convert it"}: ${err?.message || "error"}`, bad: true }; render(); }
  }

  function render() {
    const d = ctl.data;
    const roll = rollup();
    ctl.summary = computeSummary(roll);   // before rollHtml: its banner reads it
    const acc = counted();
    const pend = ests().filter((e) => e.status === "pending");
    const rej = ests().filter((e) => e.status === "rejected" && (e.lines || []).length);
    const real = acc.filter((e) => !e.not_needed), zero = acc.filter((e) => e.not_needed);
    const pendTot = r2(pend.reduce((s, e) => s + (Number(e.contract_labor) || 0), 0));
    host.innerHTML = `<div class="cps">
      ${rollHtml(roll)}
      ${housingHtml()}
      <div><div class="cps-h"><b>By estimate</b><span class="cps-hint">each estimate's crew payments and one offer per crew, built from that crew's payments</span></div>
        <div style="display:flex;flex-direction:column;gap:8px">
          ${real.length ? real.map(estBlock).join("") : `<div class="cps-hint">${acc.length ? "" : "No accepted estimates yet: crew pay starts when one is accepted."}</div>`}
          ${zero.map((e) => (ui.folds[`z:${e.key}`] && (e.lines || []).length ? estBlock(e) : zeroBlock(e))).join("")}
        </div></div>
      ${pend.length ? `<div><div class="cps-h"><b>Pending change orders</b><span class="cps-hint">${money(pendTot)} contract labor not approved yet: kept out of crew labor, days, totals and Cash Flow. Plan the crew pay and send an early (conditional) offer if the crew needs to know now.</span></div>
        <div style="display:flex;flex-direction:column;gap:8px">${pend.map(estBlock).join("")}</div></div>` : ""}
      ${rej.length ? `<details class="cps-d"><summary>Rejected estimates with payments (${rej.length}): read-only</summary><div style="display:flex;flex-direction:column;gap:8px">${rej.map(estBlock).join("")}</div></details>` : ""}
      ${otherHtml()}
      ${billsHtml()}
    </div>`;
    if (opts.onSummary) opts.onSummary(ctl.summary, d);
  }

  // ── actions ──
  const say = (key, t, bad) => { ui.msg[key] = { t, bad }; };
  async function call(path, method = "POST", body) {
    return api(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  const base = (k) => `/crew-lines/project/${enc(entityId)}/estimate/${enc(k)}`;

  async function saveField(inp) {
    const k = inp.dataset.k, lid = inp.dataset.l, f = inp.dataset.cpsF;
    const e = estByKey(k), l = e && (e.lines || []).find((x) => String(x.id) === String(lid));
    if (!l) return;
    let v = inp.value;
    if (f === "crew_id" && v === "__other") { ui.allCrews[String(lid)] = true; render(); const sel = host.querySelector(`select[data-cps-f="crew_id"][data-l="${CSS.escape(String(lid))}"]`); if (sel) sel.focus(); return; }
    try {
      if (inp.dataset.dp !== undefined) v = v || null;
      else if (inp.dataset.date !== undefined) v = parseDateInput(v);
      else if (inp.dataset.num !== undefined) v = parseNumInput(v) ?? (f === "housing" ? 0 : null);
      else if (f === "crew_id" || f === "schedule_item_id") v = v ? Number(v) : null;
      else v = String(v).trim();
    } catch (err) { say(`e:${k}`, err.message, true); render(); return; }
    let body = { [f]: v };
    if (f === "day_rate" || f === "est_days") {
      // 12/16 (#61): a daily-rate payment. Switching a lump one over waits for its day rate.
      if (l.pay_basis !== "daily") {
        const dr = ui.dailyDraft[String(lid)] = { ...(ui.dailyDraft[String(lid)] || {}), [f === "day_rate" ? "rate" : "days"]: v };
        if (!(Number(dr.rate) > 0)) { say(`e:${k}`, "Type the day rate: the payment becomes rate × days.", true); render(); return; }
        body = { pay_basis: "daily", day_rate: dr.rate };
        if (dr.days != null) body.est_days = dr.days;
      } else {
        if (String(r2(l[f])) === String(v ?? "")) return;
        if (v == null) { say(`e:${k}`, f === "day_rate" ? "The day rate needs an amount." : "Type the estimated days (0 is fine).", true); render(); return; }
      }
    } else {
      const cur = f === "labor" || f === "housing" ? r2(l[f]) : f === "note" ? (l.note || "") : (l[f] ?? null);
      if (String(cur ?? "") === String(v ?? "")) { if (inp.dataset.date !== undefined) inp.value = mdy(v); return; }
      if (f === "labor" && v == null) { say(`e:${k}`, "Labor needs an amount (0 is fine).", true); render(); return; }
    }
    busy = true;
    try {
      await call(`${base(k)}/lines/${enc(lid)}`, "PATCH", ui.unlocked[String(lid)] ? { ...body, unlock: true } : body);
      delete ui.dailyDraft[String(lid)];
      delete ui.msg[`e:${k}`];
      await reload("crew");
    } catch (err) { say(`e:${k}`, `Couldn't save: ${err?.message || "error"}`, true); render(); }
    finally { busy = false; }
  }

  async function act(t) {
    const fold = t.closest("[data-cps-fold]");
    if (fold && !t.closest("button,select,input,a")) { const k = fold.dataset.cpsFold, e = estByKey(k); const open = fold.getAttribute("aria-expanded") === "true"; ui.folds[k] = !open; if (e) render(); return; }
    const un = t.closest("[data-cps-unlock]");
    if (un) { const id = String(un.dataset.cpsUnlock); ui.unlocked[id] = !ui.unlocked[id]; render(); return; }
    const sp = t.closest("[data-cps-split]");
    if (sp) { await splitAct(sp); return; }
    const sy = t.closest("[data-cps-stray]");
    if (sy) {
      const k = sy.dataset.k, s = (estByKey(k)?.stray || [])[Number(sy.dataset.cpsStray)];
      if (!s) return;
      const to = s.to.find((c) => String(c.id) === sy.dataset.to);
      busy = true; sy.disabled = true;
      try {
        for (const id of s.lines) await call(`${base(k)}/lines/${enc(id)}`, "PATCH", { crew_id: to.id });
        say(`e:${k}`, `${money(s.amount)} moved from ${s.crew_name} to ${to.name}.`);
        await reload("crew");
      } catch (err) { say(`e:${k}`, `Couldn't move it: ${err?.message || "error"}`, true); await reload(); }
      finally { busy = false; }
      return;
    }
    const z = t.closest("[data-cps-zero]");
    if (z) { ui.folds[`z:${z.dataset.cpsZero}`] = true; ui.folds[z.dataset.cpsZero] = true; render(); return; }
    const hz = t.closest("[data-cps-hz]");
    if (hz && !hz.disabled) {
      const k = hz.dataset.k, e = estByKey(k);
      if (!e) return;
      if (hz.dataset.cpsHz === "crew") {
        ui.folds[k] = true; delete ui.msg.hz;
        const has = (e.lines || []).some((l) => !l.locked && l.status !== "paid");
        say(`e:${k}`, has ? "Type the housing on each payment: it comes out of the Lodging budget." : "No open payment to put housing on: add one first.", !has);
        render();
        const inp = host.querySelector(`[data-cps-est="${CSS.escape(k)}"] input[data-cps-f="housing"]:not(:disabled)`);
        if (inp) inp.focus();
        return;
      }
      const open = (e.lines || []).filter((l) => Number(l.housing) > 0 && !l.locked && l.status !== "paid");
      if (!open.length) return;
      if (ui.armed !== `hzopi:${k}`) { ui.armed = `hzopi:${k}`; render(); return; }
      ui.armed = null;
      try { for (const l of open) await call(`${base(k)}/lines/${enc(l.id)}`, "PATCH", { housing: 0 }); delete ui.msg.hz; await reload("crew"); }
      catch (err) { say("hz", `Couldn't change it: ${err?.message || "error"}`, true); await reload(); }
      return;
    }
    const fill = t.closest("[data-cps-fill]");
    if (fill) {
      const k = fill.dataset.cpsFill, e = estByKey(k);
      const openN = (e.lines || []).filter((l) => !l.locked && l.status !== "paid" && !(Number(l.paid) > 0.5)).length;
      if (openN && ui.armed !== `fill:${k}`) { ui.armed = `fill:${k}`; render(); return; }
      ui.armed = null; fill.disabled = true;
      try { const r = await call(`${base(k)}/fill`, "POST", {}); say(`e:${k}`, `Filled: ${r.added} payment${r.added === 1 ? "" : "s"} from the crew dates.`); ui.folds[k] = true; await reload("crew"); }
      catch (err) { say(`e:${k}`, `Couldn't fill: ${err?.message || "error"}`, true); render(); }
      return;
    }
    const clr = t.closest("[data-cps-clear]");
    if (clr) {
      const k = clr.dataset.cpsClear;
      if (ui.armed !== `clr:${k}`) { ui.armed = `clr:${k}`; render(); return; }
      ui.armed = null;
      try { const r = await call(`${base(k)}/clear`, "POST", {}); say(`e:${k}`, `Removed ${r.removed} open payment${r.removed === 1 ? "" : "s"}.`); await reload("crew"); }
      catch (err) { say(`e:${k}`, `Couldn't clear: ${err?.message || "error"}`, true); render(); }
      return;
    }
    const add = t.closest("[data-cps-add]");
    if (add) {
      const k = add.dataset.cpsAdd, e = estByKey(k);
      const last = (e.lines || []).slice(-1)[0];
      const crew = last?.crew_id || (e.by_crew || [])[0]?.crew_id || null;
      const rs = (e.ranges || []).filter((r) => r.start);
      add.disabled = true;
      try { await call(`${base(k)}/lines`, "POST", { crew_id: crew, schedule_item_id: last?.schedule_item_id ?? (rs.length === 1 ? rs[0].id : null), labor: 0 }); ui.folds[k] = true; delete ui.msg[`e:${k}`]; await reload("crew"); }
      catch (err) { say(`e:${k}`, `Couldn't add it: ${err?.message || "error"}`, true); render(); }
      return;
    }
    const del = t.closest("[data-cps-del]");
    if (del) {
      const k = del.dataset.k, lid = del.dataset.cpsDel;
      if (ui.armed !== `del:${k}:${lid}`) { ui.armed = `del:${k}:${lid}`; del.textContent = "Remove?"; del.style.color = "#be123c"; return; }
      ui.armed = null;
      try { await call(`${base(k)}/lines/${enc(lid)}`, "DELETE"); await reload("crew"); }
      catch (err) { say(`e:${k}`, `Couldn't remove it: ${err?.message || "error"}`, true); render(); }
      return;
    }
    const lb = t.closest("[data-cps-lb]");
    if (lb && !lb.disabled) {
      const k = lb.dataset.k, lid = String(lb.dataset.l), e = estByKey(k), l = e && (e.lines || []).find((x) => String(x.id) === lid);
      if (!l) return;
      const want = lb.dataset.cpsLb, isDaily = l.pay_basis === "daily";
      if (want === "daily" && !isDaily) {
        const rate = e.daily && Number(e.daily.rate);   // the estimate's own daily rate, when it's a daily-rate one
        if (!(rate > 0)) {
          ui.dailyDraft[lid] = ui.dailyDraft[lid] || {};
          say(`e:${k}`, "Type the day rate and the estimated days: the payment becomes rate × days.");
          render();
          const r = host.querySelector(`input[data-cps-f="day_rate"][data-l="${CSS.escape(lid)}"]`); if (r) r.focus();
          return;
        }
        busy = true;
        try { await call(`${base(k)}/lines/${enc(lid)}`, "PATCH", { pay_basis: "daily", day_rate: rate, ...(ui.unlocked[lid] ? { unlock: true } : {}) }); delete ui.msg[`e:${k}`]; await reload("crew"); }
        catch (err) { say(`e:${k}`, `Couldn't change it: ${err?.message || "error"}`, true); render(); }
        finally { busy = false; }
        return;
      }
      if (want === "lump") {
        if (!isDaily) { if (ui.dailyDraft[lid]) { delete ui.dailyDraft[lid]; delete ui.msg[`e:${k}`]; render(); } return; }
        busy = true;
        try { await call(`${base(k)}/lines/${enc(lid)}`, "PATCH", { pay_basis: "lump", ...(ui.unlocked[lid] ? { unlock: true } : {}) }); delete ui.msg[`e:${k}`]; await reload("crew"); }
        catch (err) { say(`e:${k}`, `Couldn't change it: ${err?.message || "error"}`, true); render(); }
        finally { busy = false; }
      }
      return;
    }
    const basis = t.closest("[data-cps-basis]");
    if (basis && ui.form) { readForm(); ui.form.basis = basis.dataset.cpsBasis; render(); return; }
    const o = t.closest("[data-cps-o]");
    if (o) await offerAct(o);
  }

  function readForm() {
    const f = host.querySelector("[data-cps-form='send']");
    if (!f || !ui.form) return;
    const v = (n) => f.querySelector(`[data-ff="${n}"]`)?.value;
    if (v("rate") != null) ui.form.rate = v("rate");
    if (v("days") != null) ui.form.days = v("days");
  }

  async function offerAct(b) {
    const op = b.dataset.cpsO, k = b.dataset.k, cid = b.dataset.c, e = k ? estByKey(k) : null, c = e ? crewOf(e, cid) : null, mk = `o:${k}:${cid}`;
    if (op === "cancel") { ui.form = null; render(); return; }
    if (op === "send") {
      b.disabled = true;
      try {
        const draft = await api(`${base(k)}/crew/${enc(cid)}/offer-draft`);
        // 12/16 (#61): daily-rate pay lines decide it (their rate and days)
        const fl = !!draft.daily_from_lines;
        ui.form = { kind: "send", k, crew: cid, draft, basis: fl ? "daily" : ((c.offer && c.offer.pay_basis) || draft.pay_basis || (e.daily ? "daily" : "lump")),
          rate: !fl && c.offer && c.offer.day_rate != null ? c.offer.day_rate : undefined, days: !fl && c.offer && c.offer.est_days != null ? c.offer.est_days : undefined };
        delete ui.msg[mk];
      } catch (err) { say(mk, `Couldn't start the offer: ${err?.message || "error"}`, true); }
      render(); return;
    }
    if (op === "write") { readForm(); openOffer(e, c); return; }
    if (op === "accept") { ui.form = { kind: "accept", k, crew: cid }; render(); return; }
    if (op === "accept-save") {
      const f = host.querySelector("[data-cps-form='accept']"), v = (n) => f.querySelector(`[data-ff="${n}"]`).value;
      b.disabled = true;
      try {
        const r = await call(`/crew-lines/offer/${enc(b.dataset.oid)}/accept`, "POST", { via: v("via"), accepted_date: v("date") || null, note: v("note").trim() || null });
        ui.form = null; say(mk, r && r.assigned === false && r.assign_error ? `Accepted. The crew wasn't put on the dates: ${r.assign_error}` : "Accepted.");
        await reload("assign");   // accepting can put the crew on the job's dates
      } catch (err) { b.disabled = false; say(mk, `Couldn't save: ${err?.message || "error"}`, true); render(); }
      return;
    }
    if (op === "withdraw") {
      if (ui.armed !== `wd:${k}:${cid}`) { ui.armed = `wd:${k}:${cid}`; render(); return; }
      ui.armed = null;
      try { await call(`/crew-lines/offer/${enc(b.dataset.oid)}/withdraw`, "POST", {}); say(mk, "Withdrawn."); await reload("crew"); }
      catch (err) { say(mk, `Couldn't withdraw: ${err?.message || "error"}`, true); render(); }
    }
  }

  // the offer letter: the same window as everywhere (in the app, Outlook, or sent
  // outside), fed this crew's lines; sending goes to the per-crew endpoint
  function openOffer(e, c) {
    const f = ui.form, d = f.draft || {};
    const daily = f.basis === "daily";
    let rate = null, days = null;
    if (daily) {
      try { rate = parseNumInput(f.rate ?? d.day_rate); days = parseNumInput(f.days ?? d.est_days); } catch (_) { /* checked below */ }
      if (!(rate > 0) || !(days > 0)) { say(`o:${e.key}:${c.crew_id}`, "A daily-rate offer needs the day rate and the estimated days.", true); render(); return; }
    }
    const lines = (d.lines || []).map((l) => ({ ...l, amount: Number(l.amount ?? (Number(l.labor) || 0) + (Number(l.housing) || 0)), status: l.status || "pending" }));
    const st = c.offer_state;
    const a = {
      qbo_id: e.estimate_qbo_id || e.key, doc: e.doc_number, crew_id: c.crew_id,
      labor: Number(d.labor) || 0, crew_housing: Number(d.housing) || 0, crew_housing_placed: Number(d.housing) || 0,
      crew_installments: lines, crew_invoice_lead_days: e.invoice_lead_days ?? 7, crew_schedule_id: e.schedule_id || (lines.length ? 1 : null),
      est_start: d.start || null, est_end: d.end || null, offer_scope: d.scope || "", offer_scope_continued: !!d.scope_continued,
      offer_daily: daily ? { rate, days } : null,
      offer: st === "accepted" || st === "crew_accepted" ? { status: "replaced", responded_at: c.offer?.responded_at } : null,
      conditional: d.conditional ? { doc: e.doc_number } : null, plan_id: d.conditional ? (d.plan_id || e.plan_id) : null,
    };
    const body0 = { pay_basis: daily ? "daily" : "lump", day_rate: daily ? rate : null, est_days: daily ? days : null, scope: d.scope || null };
    const mk = `o:${e.key}:${c.crew_id}`;
    openEstimateOfferModal({
      entityId, a, project: { name: d.project || "" }, crewLabel: c.crew_name || "the crew", canSend: true, modes: true,
      send: async (p) => {
        const r = await call(`${base(e.key)}/crew/${enc(c.crew_id)}/offer`, "POST", { ...body0, ...p });
        const files = (r.docs || []).map((x) => x.filename);
        say(mk, files.length ? `Offer sent. Saved in 7 Notes: ${files.join(", ")}` : r.docs_error ? `Offer sent. The files didn't save: ${r.docs_error}` : "Offer sent.");
        return r;
      },
      outside: async (p) => {
        const r = await call(`${base(e.key)}/crew/${enc(c.crew_id)}/offer`, "POST", { ...body0, scope: p.scope || body0.scope, script_text: p.note ? `Sent outside the app (${p.via}): ${p.note}` : null });
        if (p.accepted) await call(`/crew-lines/offer/${enc(r.id)}/accept`, "POST", { via: p.via, accepted_date: p.accepted, note: p.note || null, proof_document_id: p.proof || null });
        say(mk, p.accepted ? "Recorded: sent outside the app and accepted." : "Recorded: sent outside the app.");
        return r;
      },
      onSent: (kind) => { ui.form = null; reload(kind === "assign" ? "assign" : "crew"); },
    });
  }

  // open one estimate's block (or the pending change orders) and bring it into view
  function jump(id) {
    const e = id === "pending" ? ests().find((x) => x.status === "pending") : ests().find((x) => String(x.estimate_qbo_id) === String(id) || String(x.key) === String(id));
    if (!e) return false;
    ui.folds[e.key] = true;
    if (e.not_needed) ui.folds[`z:${e.key}`] = true;
    render();
    const el = host.querySelector(`[data-cps-est="${CSS.escape(String(e.key))}"]`);
    if (el) {
      el.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      el.animate?.([{ boxShadow: "0 0 0 3px #fde68a" }, { boxShadow: "0 0 0 0 transparent" }], { duration: 1600 });
    }
    return !!el;
  }

  host.addEventListener("click", (ev) => {
    if (busy) return;
    const t = ev.target;
    if (t.closest("[data-est-pane]")) return;   // the estimate pane opens itself
    if (ui.armed && !t.closest("[data-cps-fill],[data-cps-clear],[data-cps-del],[data-cps-hz],[data-cps-o='withdraw']")) { ui.armed = null; render(); if (!t.closest("button")) return; }
    act(t).catch((err) => { console.error(err); });
  });
  host.addEventListener("keydown", (ev) => {
    const fold = ev.target.closest && ev.target.closest("[data-cps-fold]");
    if (fold && ev.target === fold && (ev.key === "Enter" || ev.key === " ")) { ev.preventDefault(); act(ev.target); }
    if (ev.key === "Enter" && ev.target.matches && ev.target.matches("input.cps-in")) ev.target.blur();
  });
  host.addEventListener("change", (ev) => {
    const inp = ev.target.closest && ev.target.closest("[data-cps-f]");
    if (inp) saveField(inp);
  });
  host.addEventListener("toggle", (ev) => {
    const d = ev.target.closest && ev.target.closest("[data-cps-dfold]");
    if (d) ui.folds[d.dataset.cpsDfold] = d.open;
  }, true);

  host.innerHTML = `<div class="cps"><div class="cps-hint">Loading crew pay…</div></div>`;
  await reload();
  return ctl;
}
