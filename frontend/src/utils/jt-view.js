// Job cost & margin tracking: the side panel and the per-job views shared by
// Financials > Margins & job cost (pages/jobtrack.js) and the Projects
// Dashboard's working mode (Job cost card). Data: /api/jobtrack/* (backend
// app/jobtrack, model in jobcost/service.py track()).
//
//   openPanel({ title, sub, html, onMount })   white right-side panel, Esc closes,
//                                              push() stacks a level with "← Back"
//   jobHtml(d) / wireJob(el, d)                one job (GET /jobtrack/job/{id})
//   costCardHtml(d)                            compact burndown for the dashboard
import { api } from "../api.js";
import { escapeHtml as esc } from "./html.js";
import { chip, C, day, money0 } from "./ui.js";

const CSS = `
.jt-back{position:fixed;inset:0;z-index:60;background:rgba(15,23,33,.35);display:flex;justify-content:flex-end}
.jt-panel{background:#f4f6f8;color:#111827;width:min(980px,96vw);height:100%;display:flex;flex-direction:column;box-shadow:-12px 0 32px rgba(0,0,0,.28)}
.jt-head{display:flex;align-items:flex-start;gap:10px;padding:12px 16px;background:#fff;border-bottom:1px solid #e5e8ec}
.jt-title{flex:1;min-width:0}.jt-name{font-size:16px;font-weight:800;color:#111827;line-height:1.25}
.jt-sub{font-size:12px;color:rgba(0,0,0,.55);margin-top:2px}
.jt-x{font-size:22px;line-height:1;color:#6b7684;background:none;border:0;cursor:pointer;padding:2px 8px;border-radius:6px}
.jt-x:hover{background:#eef2f6;color:#111827}
.jt-body{flex:1;min-height:0;overflow:auto;padding:14px 16px 40px;display:grid;gap:12px;align-content:start}
.jt-acts{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.jt-k{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px}
.jt-k>div{background:#fff;border-radius:14px;padding:10px 12px;box-shadow:0 1px 2px rgba(0,0,0,.06)}
.jt-k .l{font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:rgba(0,0,0,.5)}
.jt-k .v{font-size:22px;font-weight:800;font-variant-numeric:tabular-nums;color:#111827}
.jt-k .c{font-size:11.5px;color:rgba(0,0,0,.55)}
.jt-k .bad{color:#be123c}.jt-k .good{color:#047857}
.jt-card{background:#fff;border-radius:14px;box-shadow:0 1px 2px rgba(0,0,0,.06);padding:12px 14px}
.jt-h{font-weight:800;color:#111827;font-size:14px}.jt-hs{font-size:12px;color:rgba(0,0,0,.55);font-weight:400}
.jt-t{width:100%;border-collapse:collapse;font-size:12.5px;margin-top:8px}
.jt-t th{font-size:10.5px;text-transform:uppercase;letter-spacing:.04em;color:rgba(0,0,0,.5);font-weight:700;text-align:left;padding:5px 6px;border-bottom:1px solid rgba(0,0,0,.1);white-space:nowrap}
.jt-t td{padding:6px;border-bottom:1px solid rgba(0,0,0,.05);vertical-align:middle;color:#111827}
.jt-t .r{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.jt-t tr.jt-click{cursor:pointer}.jt-t tr.jt-click:hover td{background:#f8fafc}
.jt-t tr.jt-open td{background:#f1f5f9}
.jt-bar{position:relative;height:10px;background:#eef2f6;border-radius:6px;min-width:120px;overflow:hidden}
.jt-bar i{position:absolute;top:0;bottom:0;left:0}
.jt-bar .pace{position:absolute;top:-2px;bottom:-2px;width:2px;background:#64748b}
.jt-bar .h90{position:absolute;top:0;bottom:0;width:1px;background:#f59e0b;left:90%}
.jt-div{position:relative;height:10px;background:#f1f5f9;border-radius:6px;min-width:120px}
.jt-div i{position:absolute;top:0;bottom:0;border-radius:4px}
.jt-div:after{content:"";position:absolute;left:50%;top:-2px;bottom:-2px;width:1px;background:#94a3b8}
.jt-note{font-size:12px;color:rgba(0,0,0,.6);margin-top:6px}
.jt-lines{background:#f8fafc;border-radius:10px;padding:8px 10px}
.jt-leg{display:flex;flex-wrap:wrap;gap:12px;font-size:11px;color:rgba(0,0,0,.55);margin-top:6px}
.jt-leg span{display:inline-flex;align-items:center;gap:5px}.jt-leg b{display:inline-block;width:10px;height:10px;border-radius:3px}
.jt-btnrow{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
@media (max-width:640px){#jtRoot section.card,#jtRoot .grid>*{min-width:0;overflow-x:auto}#jtRoot #jtMonths{max-width:100%}.jt-panel{width:100vw}.jt-body{padding:10px 8px 40px}}
`;
(function inject() {
  if (document.getElementById("jt-css")) return;
  const s = document.createElement("style");
  s.id = "jt-css";
  s.textContent = CSS;
  document.head.appendChild(s);
})();

export const pct1 = (v) => (v == null ? "—" : `${Number(v).toFixed(1)}%`);
export const pts = (v) => (v == null ? "—" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(1)} pts`);
export const signed$ = (v) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${money0(Math.abs(v || 0))}`;
const usedPct = (u) => (u == null ? "—" : `${Math.round(u * 100)}%`);
export const PHASE = {
  underway: ["Underway", C.info], upcoming: ["Not started", C.quiet], preliminary: ["Preliminary margin", C.warn],
  final: ["Final · closed out", C.good], canceled: ["Canceled", C.quiet],
};
export const STATUS = {
  ok: ["On pace", C.good], headsup: ["Heads-up", C.warn], over: ["Over", C.bad], low: ["Not recorded yet?", C.info],
  unbudgeted: ["Not in the estimate", C.quiet], none: ["Nothing recorded", C.warn], under: ["Under", C.good],
};
export const FLAGTONE = { over: C.bad, headsup: C.warn, low: C.info, crewpay: C.bad, signoff: C.quiet };

// ── panel ───────────────────────────────────────────────────────────────────
let cur = null;
export function openPanel(level) {
  if (!cur) {
    const wrap = document.createElement("div");
    wrap.className = "jt-back";
    wrap.innerHTML = `<div class="jt-panel" role="dialog" aria-modal="true"><div class="jt-head"><div class="jt-title"></div>
      <button type="button" class="jt-x" aria-label="Close" data-jtx>×</button></div><div class="jt-body"></div></div>`;
    document.body.appendChild(wrap);
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); closePanel(); } };
    document.addEventListener("keydown", onKey, true);
    wrap.addEventListener("click", (e) => {
      if (e.target === wrap || e.target.closest("[data-jtx]")) closePanel();
      else if (e.target.closest("[data-jtback]")) { cur.stack.pop(); draw(); }
    });
    window.addEventListener("hashchange", closePanel, { once: true });
    cur = { wrap, stack: [], onKey };
  }
  cur.stack.push(level);
  draw();
}
export const push = openPanel;
export function closePanel() {
  if (!cur) return;
  document.removeEventListener("keydown", cur.onKey, true);
  cur.wrap.remove();
  cur = null;
}
function draw() {
  if (!cur) return;
  const L = cur.stack[cur.stack.length - 1];
  if (!L) { closePanel(); return; }
  const back = cur.stack.length > 1 ? `<button type="button" class="pd-btn" data-jtback style="margin-bottom:6px">← ${esc(cur.stack[cur.stack.length - 2].title || "Back")}</button>` : "";
  cur.wrap.querySelector(".jt-title").innerHTML = `${back}<div class="jt-name">${esc(L.title || "")}</div>${L.sub ? `<div class="jt-sub">${L.sub}</div>` : ""}${L.acts ? `<div class="jt-acts">${L.acts}</div>` : ""}`;
  const body = cur.wrap.querySelector(".jt-body");
  body.innerHTML = L.html || `<div class="jt-card jt-note">Loading…</div>`;
  body.scrollTop = 0;
  if (L.load) {
    L.load().then((x) => { Object.assign(L, x, { load: null }); if (cur && cur.stack[cur.stack.length - 1] === L) draw(); })
      .catch((e) => { L.html = `<div class="jt-card text-sm text-rose-700">Couldn't load: ${esc(e?.message || String(e))}</div>`; L.load = null; draw(); });
    return;
  }
  L.onMount && L.onMount(body);
}

export const jobActs = (id) => `<a class="pd-btn" href="#/setup?job=${encodeURIComponent(id)}">Open in Project Setup</a>
  <a class="pd-btn" href="#/pm/project/${encodeURIComponent(id)}">Open in Projects Dashboard</a>`;

// Opens one job in the panel (a new level when the panel is already open).
export function openJob(id, name) {
  openPanel({
    title: name || "Job", sub: "", acts: jobActs(id),
    load: async () => {
      const d = await api(`/jobtrack/job/${encodeURIComponent(id)}`);
      return { title: d.name, sub: jobSub(d), html: jobHtml(d), onMount: (el) => wireJob(el, d) };
    },
  });
}

export function jobSub(d) {
  const ph = PHASE[d.phase] || ["", C.quiet];
  return [chip(ph[0], ph[1]), esc(`PM ${d.pm}`), esc(`Quoted by ${d.estimator}`), d.customer ? esc(d.customer) : null,
    esc(`${day(d.start)} – ${day(d.end)}`),
    d.phase === "underway" ? `<b>${Math.round(d.elapsed * 100)}% of job days done</b>` : null].filter(Boolean).join(" · ");
}

// ── one job ─────────────────────────────────────────────────────────────────
const kp = (l, v, c, cls = "") => `<div><div class="l">${l}</div><div class="v ${cls}">${v}</div><div class="c">${c || ""}</div></div>`;

function kpisHtml(d) {
  const t = d.track, live = d.phase === "underway" || d.phase === "upcoming";
  const out = [kp("Contract", money0(d.contract), d.discount > 0 ? `Accepted estimates incl. change orders, after ${money0(d.discount)} discount` : "Accepted estimates incl. change orders"),
    kp("Estimated margin", pct1(d.est_margin), d.est_margin != null ? `${money0(d.est_profit)} profit · estimated cost ${money0(d.planned_cost)}` : "No estimate cost lines")];
  if (live) {
    out.push(kp("Cost so far", money0(d.so_far), `${d.planned_cost ? `${Math.round(d.so_far / d.planned_cost * 100)}% of the estimate · ` : ""}QuickBooks ${money0(d.cost)}${t.receipts ? ` + receipts ${money0(t.receipts)} not yet billed` : ""}`));
    out.push(kp("Actual margin", "After the job ends", `Preliminary from ${day(d.end)}, final at Closeout`));
  } else {
    out.push(kp(`Actual margin · ${d.phase === "final" ? "final" : "preliminary"}`, pct1(d.actual_margin),
      d.actual_margin != null ? `${money0(d.actual_profit)} profit on ${money0(d.cost)} actual cost` : "No costs recorded", d.actual_margin != null && d.actual_margin < 10 ? "bad" : ""));
    out.push(kp("Against the estimate", pts(d.gap), d.gap != null ? `${money0(Math.abs(d.actual_profit - d.est_profit))} ${d.gap < 0 ? "less" : "more"} profit than estimated` : "", d.gap != null ? (d.gap < 0 ? "bad" : "good") : ""));
  }
  return `<div class="jt-k">${out.join("")}</div>`;
}

function liveTable(d) {
  const t = d.track, el = d.elapsed;
  const rows = t.categories.map((c) => {
    const s = STATUS[c.status] || STATUS.ok;
    const pos = c.estimate > 0;
    const qbP = pos ? Math.min(100, c.qbo / c.estimate * 100) : 0, rcP = pos ? Math.min(100 - qbP, c.receipts / c.estimate * 100) : 0;
    const col = c.status === "over" ? "#e11d48" : c.status === "headsup" ? "#f59e0b" : "#475569";
    const note = c.category === "Crew labor" && t.crew ? `Crew pay scheduled ${money0(t.crew.scheduled)} of ${money0(t.crew.estimate)} estimated${t.crew.over ? ": over at setup" : ""}`
      : c.pending ? `${money0(c.pending)} more on pending change orders` : "";
    return `<tr class="jt-click" data-cat="${esc(c.category)}"><td><b>${esc(c.category)}</b>${note ? `<div class="text-[11px] text-black/50">${esc(note)}</div>` : ""}</td>
      <td class="r">${money0(c.estimate)}</td><td class="r">${money0(c.qbo)}</td><td class="r">${c.receipts ? money0(c.receipts) : "—"}</td><td class="r font-bold">${money0(c.so_far)}</td>
      <td><div class="flex items-center gap-2"><div class="jt-bar" style="flex:1"><i style="width:${qbP.toFixed(1)}%;background:${col}"></i><i style="left:${qbP.toFixed(1)}%;width:${rcP.toFixed(1)}%;background:#38bdf8"></i>${d.phase === "underway" ? `<span class="pace" style="left:${(el * 100).toFixed(1)}%"></span>` : ""}<span class="h90"></span></div><span class="tabular-nums text-[12px] w-10 text-right">${usedPct(c.used)}</span></div></td>
      <td>${chip(c.status === "headsup" ? `Heads-up: ${usedPct(c.used)}` : s[0], s[1])}</td></tr>`;
  }).join("");
  const tot = t.categories.reduce((a, c) => ({ e: a.e + c.estimate, q: a.q + c.qbo, r: a.r + c.receipts }), { e: 0, q: 0, r: 0 });
  return `<table class="jt-t"><thead><tr><th>Category</th><th class="r">Estimate</th><th class="r">QuickBooks</th><th class="r">Receipts, not yet billed</th><th class="r">Cost so far</th><th>Used${d.phase === "underway" ? ` (grey line = ${Math.round(el * 100)}% of job done)` : ""}</th><th>Status</th></tr></thead>
    <tbody>${rows}<tr><td><b>All categories</b></td><td class="r font-bold">${money0(tot.e)}</td><td class="r">${money0(tot.q)}</td><td class="r">${tot.r ? money0(tot.r) : "—"}</td><td class="r font-bold">${money0(tot.q + tot.r)}</td><td colspan="2" class="text-[12px] text-black/55">${tot.e ? `${Math.round((tot.q + tot.r) / tot.e * 100)}% used` : ""}${d.phase === "underway" ? ` at ${Math.round(el * 100)}% of the job` : ""}</td></tr></tbody></table>
    <div class="jt-leg"><span><b style="background:#475569"></b>In QuickBooks</span><span><b style="background:#38bdf8"></b>Receipts logged by the PM or crew, waiting on QuickBooks</span><span><b style="background:#64748b;width:2px"></b>How far through the job</span><span><b style="background:#f59e0b;width:2px"></b>90% of the estimate</span></div>`;
}

function doneTable(d) {
  const t = d.track;
  const max = Math.max(1, ...t.categories.map((c) => Math.abs(c.difference)));
  const rows = t.categories.map((c) => {
    const over = c.difference > 0, w = (Math.abs(c.difference) / max * 50).toFixed(1);
    const note = c.status === "none" ? "No cost recorded: check the bills are tagged to this job before signing off"
      : c.status === "unbudgeted" ? "Not in the estimate" : c.category === "Crew labor" && t.crew && t.crew.over ? `Crew pay was scheduled ${money0(t.crew.gap)} over the estimate at setup` : "";
    return `<tr class="jt-click" data-cat="${esc(c.category)}"><td><b>${esc(c.category)}</b>${note ? `<div class="text-[11px] ${c.status === "none" ? "text-amber-700" : "text-black/50"}">${esc(note)}</div>` : ""}</td>
      <td class="r">${money0(c.estimate)}</td><td class="r">${money0(c.qbo)}</td><td class="r font-bold ${over ? "text-rose-700" : "text-emerald-700"}">${signed$(c.difference)}</td>
      <td><div class="jt-div"><i style="width:${w}%;${over ? "right:50%;background:#e11d48" : "left:50%;background:#10b981"}"></i></div></td>
      <td class="r ${over ? "text-rose-700" : "text-emerald-700"}">${pts(c.margin_pts)}</td></tr>`;
  }).join("");
  const e = t.categories.reduce((a, c) => a + c.estimate, 0), a = t.categories.reduce((x, c) => x + c.qbo, 0);
  return `<table class="jt-t"><thead><tr><th>Category</th><th class="r">Estimated</th><th class="r">Actual</th><th class="r">Difference</th><th>Less profit ← · → more profit</th><th class="r">Margin effect</th></tr></thead>
    <tbody>${rows}<tr><td><b>All categories</b></td><td class="r font-bold">${money0(e)}</td><td class="r font-bold">${money0(a)}</td><td class="r font-bold">${signed$(a - e)}</td><td></td><td class="r font-bold">${pts(d.gap)}</td></tr></tbody></table>
    <div class="jt-note">Margin effect = difference ÷ contract. Actual margin is measured against the contract, not what's been invoiced. Click a category to see its estimate lines, bills and card charges.</div>`;
}

function movedHtml(d) {
  if (d.gap == null) return "";
  const cats = d.track.categories;
  const big = cats.filter((c) => c.difference > 0 && c.estimate > 0).sort((a, b) => b.difference - a.difference)[0];
  const none = cats.filter((c) => c.status === "none");
  const save = cats.filter((c) => c.difference < 0 && c.estimate > 0 && c.status !== "none").sort((a, b) => a.difference - b.difference).slice(0, 2);
  const parts = [`Came in <b>${Math.abs(d.gap).toFixed(1)} points ${d.gap < 0 ? "under" : "over"}</b> the estimated margin.`];
  if (big) parts.push(`<b>${esc(big.category)} ran ${money0(big.difference)} over</b> (${pts(big.margin_pts)}).`);
  if (save.length) parts.push(`Savings: ${save.map((c) => `${esc(c.category)} ${money0(-c.difference)} under`).join(", ")}.`);
  if (none.length) parts.push(`${none.map((c) => esc(c.category)).join(", ")} show${none.length === 1 ? "s" : ""} $0 against ${money0(none.reduce((a, c) => a + c.estimate, 0))} estimated: check the bills are tagged to this job before signing off, or the real margin is lower.`);
  if (d.late_bills) parts.push(`Bills can still come in until ${day(d.bills_until)}.`);
  return `<div class="jt-card"><div class="jt-h">What moved the margin</div><div class="text-sm mt-1">${parts.join(" ")}</div></div>`;
}

export function jobHtml(d) {
  const t = d.track, live = d.phase === "underway" || d.phase === "upcoming";
  const flags = (d.flags || []).map((f) => chip(f.text, FLAGTONE[f.kind] || C.quiet)).join(" ");
  const crew = t.crew ? `<div class="jt-card"><div class="jt-h">Crew labor <span class="jt-hs">· the estimate, the payment schedule, what's paid</span></div>
    <div class="jt-k" style="margin-top:8px">${kp("Estimate (contract labor lines)", money0(t.crew.estimate), "incl. pending change orders")}
    ${kp("Crew pay scheduled", money0(t.crew.scheduled), t.crew.over ? `${signed$(t.crew.gap)} over the estimate before any bill` : t.crew.lodging_in_schedule ? `${money0(t.crew.lodging_in_schedule)} housing left out` : "Within the estimate", t.crew.over ? "bad" : "")}
    ${kp("Crew actually paid", money0((t.categories.find((c) => c.category === "Crew labor") || {}).qbo || 0), "QuickBooks")}</div>
    <div class="jt-btnrow mt-2"><a class="pd-btn" href="#/crew-payments?job=${encodeURIComponent(d.id)}">Open Contractor Payments for this job</a></div></div>` : "";
  const rc = d.receipts || [];
  const receipts = `<div class="jt-card"><div class="jt-h">Receipts <span class="jt-hs">· logged by the PM or crew</span></div>
    ${rc.length ? `<table class="jt-t"><thead><tr><th>Date</th><th>Vendor</th><th>Category</th><th>By</th><th class="r">Amount</th><th></th></tr></thead><tbody>
      ${rc.map((r) => `<tr><td>${day(r.date)}</td><td>${esc(r.vendor || "")}</td><td>${esc(r.category)}</td><td class="text-black/55">${esc(r.by || "")}</td><td class="r">${money0(r.amount)}</td><td>${r.in_qbo ? chip("In QuickBooks", C.good) : chip("Counted, not billed yet", C.info)}</td></tr>`).join("")}</tbody></table>`
      : `<div class="jt-note">No receipts logged on this job yet. PMs and crews upload them from the PM pages and the crew portal.</div>`}
    <div class="jt-note">A receipt counts in the burndown right away and drops out by itself when the matching QuickBooks line posts, so nothing is counted twice.</div></div>`;
  const disc = (d.discount_lines || []).length ? `<div class="jt-card"><div class="jt-h">Discounts on this job <span class="jt-hs">· they lower the contract, not a cost</span></div>
    <table class="jt-t"><thead><tr><th>Estimate</th><th>Date</th><th>Status</th><th class="r">Discount</th></tr></thead><tbody>
    ${d.discount_lines.map((x) => `<tr><td>#${esc(x.doc || "")}</td><td>${day(x.date)}</td><td>${esc(x.status || "")}</td><td class="r">${money0(x.amount)}</td></tr>`).join("")}</tbody></table></div>` : "";
  const reason = d.reason ? `<div class="jt-card"><div class="jt-h">Closeout reason</div><div class="text-sm mt-1"><b>${esc(d.reason.label)}</b>${d.reason.note ? `: ${esc(d.reason.note)}` : ""}</div>
    <div class="jt-note">${esc(d.reason.by || "")} · ${day(d.reason.at)} · final ${pct1(d.reason.final_margin)} vs ${pct1(d.reason.est_margin)} estimated</div></div>`
    : d.phase === "preliminary" && d.needs_reason && !d.late_bills ? `<div class="jt-card"><div class="jt-h">Closeout sign-off</div><div class="text-sm mt-1">This job is ${pts(d.gap)} off the estimate: Closeout will ask for the main reason when the margin is signed off.</div>
    <div class="jt-btnrow mt-2"><a class="pd-btn" href="#/closeout?job=${encodeURIComponent(d.id)}">Open in Closeout</a></div></div>` : "";
  return `${kpisHtml(d)}
    ${flags ? `<div class="jt-btnrow">${flags}</div>` : ""}
    ${live ? "" : movedHtml(d)}
    <div class="jt-card"><div class="jt-h">${live ? "Cost by category against the estimate" : "Estimated vs actual, by category"}</div><div data-cats>${live ? liveTable(d) : doneTable(d)}</div></div>
    ${crew}${receipts}${disc}${reason}`;
}

export function wireJob(el, d) {
  el.querySelectorAll("[data-cat]").forEach((tr) => tr.addEventListener("click", async () => {
    const nx = tr.nextElementSibling;
    if (nx && nx.dataset.lines) { nx.remove(); tr.classList.remove("jt-open"); return; }
    tr.classList.add("jt-open");
    const row = document.createElement("tr");
    row.dataset.lines = "1";
    row.innerHTML = `<td colspan="7"><div class="jt-lines text-[12px] text-black/55">Loading ${esc(tr.dataset.cat)}…</div></td>`;
    tr.after(row);
    try {
      const x = await api(`/jobcost/job/${encodeURIComponent(d.id)}/${encodeURIComponent(tr.dataset.cat)}`);
      const est = x.estimate_lines || [], act = x.actual_lines || [];
      row.querySelector(".jt-lines").innerHTML = `<div class="grid gap-2 md:grid-cols-2">
        <div><div class="font-bold text-black/70">On the estimate</div>${est.length ? est.map((l) => `<div class="flex gap-2"><span class="flex-1 truncate">#${esc(l.doc || "")} ${esc(l.item || "")}${l.description ? ` · ${esc(l.description.slice(0, 60))}` : ""}</span><span class="tabular-nums">${money0(l.amount)}</span></div>`).join("") : "<div>None</div>"}</div>
        <div><div class="font-bold text-black/70">In QuickBooks</div>${act.length ? act.slice(-40).map((l) => `<div class="flex gap-2"><span class="flex-1 truncate">${day(l.date)} ${esc(l.type)} · ${esc(l.vendor)}${l.description ? ` · ${esc(l.description.slice(0, 50))}` : ""}</span><span class="tabular-nums">${money0(l.amount)}</span></div>`).join("") : "<div>No bills or card charges yet</div>"}
        ${act.length > 40 ? `<div>…and ${act.length - 40} earlier</div>` : ""}</div></div>`;
    } catch (e) { row.querySelector(".jt-lines").textContent = `Couldn't load: ${e?.message || e}`; }
  }));
}

// ── compact card (Projects Dashboard working mode) ────────────────────────────
export function costCardHtml(d) {
  if (!d) return "";
  const t = d.track, live = d.phase === "underway" || d.phase === "upcoming";
  const lines = t.categories.filter((c) => c.estimate > 0 || c.so_far > 0).map((c) => {
    const s = STATUS[c.status] || STATUS.ok;
    const p = c.estimate > 0 ? Math.min(100, (live ? c.so_far : c.qbo) / c.estimate * 100) : 0;
    const col = c.status === "over" ? "var(--pdb-badc,#e11d48)" : c.status === "headsup" ? "var(--pdb-warnc,#f59e0b)" : "var(--pdb-brand,#4f7f61)";
    return `<div class="pdb-bl"><span>${esc(c.category)} ${c.status !== "ok" ? chip(s[0], s[1]) : ""}</span><span class="tabular-nums">${money0(live ? c.so_far : c.qbo)} / ${money0(c.estimate)}</span>
      <div class="pdb-pb" style="position:relative"><i style="width:${p.toFixed(1)}%;background:${col}"></i>${d.phase === "underway" ? `<span style="position:absolute;top:-2px;bottom:-2px;width:2px;background:#64748b;left:${(d.elapsed * 100).toFixed(1)}%"></span>` : ""}</div></div>`;
  }).join("");
  const head = live ? `Estimated margin <b>${pct1(d.est_margin)}</b> · cost so far ${money0(d.so_far)} of ${money0(d.planned_cost)}`
    : `Margin <b>${pct1(d.actual_margin)}</b> (${d.phase === "final" ? "final" : "preliminary"}) vs ${pct1(d.est_margin)} estimated · ${pts(d.gap)}`;
  const flags = (d.flags || []).map((f) => `<div class="pdb-sub" style="color:${f.kind === "over" || f.kind === "crewpay" ? "#be123c" : f.kind === "headsup" ? "#92400e" : "#075985"};margin-top:3px">⚑ ${esc(f.text)}</div>`).join("");
  return `<div class="pdb-hd"><h2>Job cost</h2><span class="pdb-sub">estimate vs spent${t.receipts ? " incl. receipts" : ""}</span></div>
    <div class="pdb-sub" style="color:#111827">${head}</div>${flags}
    <div style="margin-top:6px">${lines || `<p class="pdb-sub">No estimate cost lines yet.</p>`}</div>
    <div class="pdb-links" style="margin-top:6px"><a class="pd-btn" href="#/financials?tab=margins&job=${encodeURIComponent(d.id)}">Details</a></div>`;
}
