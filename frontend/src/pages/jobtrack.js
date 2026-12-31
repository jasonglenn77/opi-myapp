// Financials > Margins & job cost (#/financials?tab=margins), 2026-12-08: job cost
// & margin tracking from the owner-approved mock-up. Replaces the PM × month
// margin grid and the "Job cost vs estimate" table (still at ?tab=margins&v=old).
//
//   Finished      estimated vs actual margin (both against the contract) by PM,
//                 by estimator ("Quoted by"), by category; savings; where
//                 quotes could move. Preliminary until Closeout signs off.
//                 12/30: any dates (jobs that ended between two days) and by type
//                 of work (backend jobcost/worktype.py, shared with the recap).
//   Closed out    the same, final margins only.
//   Underway now  every job in progress: spent so far per category vs the
//                 estimate, heads-up / over / not recorded yet / crew pay.
//   Discounts     every discount: who, when, project, customer; totals.
//   Alerts        what's flagged now, and margins waiting for a sign-off.
//
// Every card, name and row opens its details in a side panel on this screen
// (utils/jt-view.js), with buttons to the job in Project Setup / the Projects
// Dashboard. ?job=<id> opens that job's panel on load (bell links).
// Backend: app/jobtrack (model: jobcost/service.py track()).
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import { chip, C, day, money0 } from "../utils/ui.js";
import { finTabsHtml } from "../utils/fin-tabs.js";
import { finNotesHtml, wireFinNotes } from "../utils/fin-notes.js";
import { openPanel, openJob, pct1, pts, signed$, PHASE, STATUS, FLAGTONE } from "../utils/jt-view.js";

const VIEWS = [["finished", "Finished"], ["closed", "Closed out"], ["underway", "Underway now"], ["discounts", "Discounts"], ["alerts", "Alerts"]];
const DATED = ["finished", "closed", "discounts"];
const isoOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
// whole calendar periods, as [key, label, first, last]
function periods() {
  const n = new Date(), y = n.getFullYear(), m = n.getMonth(), q = Math.floor(m / 3) * 3;
  const p = (k, l, a, b) => [k, l, isoOf(a), isoOf(b)];
  return [p("tm", "This month", new Date(y, m, 1), new Date(y, m + 1, 0)), p("lm", "Last month", new Date(y, m - 1, 1), new Date(y, m, 0)),
    p("tq", "This quarter", new Date(y, q, 1), new Date(y, q + 3, 0)), p("lq", "Last quarter", new Date(y, q - 3, 1), new Date(y, q, 0)),
    p("ty", `This year (${y})`, new Date(y, 0, 1), new Date(y, 11, 31)), p("ly", `Last year (${y - 1})`, new Date(y - 1, 0, 1), new Date(y - 1, 11, 31))];
}
const gapCls = (g) => (g == null ? "" : g < 0 ? "text-rose-700" : "text-emerald-700");
const divBar = (g, scale = 8) => {
  if (g == null) return "";
  const w = Math.min(50, Math.abs(g) / scale * 50).toFixed(1);
  return `<div class="jt-div" style="min-width:90px"><i style="width:${w}%;${g >= 0 ? "left:50%;background:#10b981" : "right:50%;background:#e11d48"}"></i></div>`;
};
const tile = (key, label, value, cap, cls = "") => `<button type="button" class="card su-kpi px-4 py-3 text-left hover:shadow-md transition-shadow" data-tile="${key}">
  <div class="text-[11px] font-bold uppercase tracking-wide text-black/55">${label}</div>
  <div class="text-2xl font-extrabold tabular-nums ${cls || "text-ink-900"}">${value}</div><div class="text-xs text-black/50">${cap}</div></button>`;

export async function jobTrackPage(routeFn) {
  const q = new URLSearchParams((location.hash.split("?")[1] || ""));
  const st = { view: VIEWS.some(([k]) => k === q.get("view")) ? q.get("view") : "finished", months: 12, start: "", end: "", recent: false, data: {}, alertOn: null, alertKind: "" };
  setShell({ title: "Financials", subtitle: "Estimated vs actual margin, job cost against the estimate while jobs run, discounts and cost alerts. Click any card, name or row for its details.", routeFn,
    bodyHtml: `${finTabsHtml("margins")}<div id="jtRoot"><div class="card p-6 text-sm text-black/45">Loading…</div></div>` });
  const root = document.getElementById("jtRoot");
  if (q.get("job")) openJob(q.get("job"));
  api("/jobtrack/alerts/me").then((r) => { st.alertOn = r.on; const el = root.querySelector("#jtAlertSw"); if (el) el.checked = r.on; }).catch(() => {});

  async function load() {
    const dated = DATED.includes(st.view), own = dated && (st.start || st.end);
    const q = new URLSearchParams(own ? { months: 0 } : { months: st.months });
    if (own && st.start) q.set("start", st.start);
    if (own && st.end) q.set("end", st.end);
    if (dated && st.recent && st.view !== "discounts") q.set("recent", "1");
    const key = `${st.view === "alerts" ? "underway" : st.view}:${dated ? q : ""}`, turn = st.turn = (st.turn || 0) + 1;
    if (!st.data[key]) {
      root.querySelector("[data-body]")?.style.setProperty("opacity", ".5");
      st.data[key] = st.view === "discounts" ? await api(`/jobtrack/discounts?${q}`)
        : await api(`/jobtrack/board?view=${st.view === "alerts" ? "underway" : st.view}&${q}`);
    }
    if (turn !== st.turn) return;            // dates changed again while this loaded
    render(st.data[key]);
  }

  const go = () => load().catch((e) => { root.querySelector("[data-body]").innerHTML = `<div class="card p-6 text-sm text-rose-700">Couldn't load: ${esc(e?.message || String(e))}</div>`; });

  function bar() {
    return `<div class="flex flex-wrap items-center gap-3 mb-3">
      <div class="tabs" role="tablist">${VIEWS.map(([k, l]) => `<button type="button" role="tab" class="tab" data-view="${k}" aria-selected="${st.view === k}">${l}</button>`).join("")}</div>
      ${DATED.includes(st.view) ? datesHtml() : ""}
      <label class="inline-flex items-center gap-2 text-sm text-white/80 cursor-pointer ml-auto" title="Every job's cost alerts in your bell (and email, where set up), plus a daily summary. Switch off any time.">
        <input type="checkbox" id="jtAlertSw"${st.alertOn ? " checked" : ""}> Send me every job's cost alerts + a daily summary</label>
    </div>`;
  }

  // 12/30 (owner): a quick range, or any two dates; every card below follows it.
  function datesHtml() {
    const own = st.start || st.end, P = periods(), hit = P.find((p) => p[2] === st.start && p[3] === st.end);
    const opt = (v, l, on) => `<option value="${v}"${on ? " selected" : ""}>${l}</option>`;
    return `<span class="inline-flex flex-wrap items-center gap-2">
      <select id="jtMonths" class="input text-sm !w-auto" aria-label="Date range">${[[6, "Last 6 months"], [12, "Last 12 months"], [24, "Last 24 months"], [0, "All time"]].map(([m, l]) => opt(`m${m}`, l, !own && m === st.months)).join("")}
        ${P.map((p) => opt(p[0], p[1], hit === p)).join("")}${opt("own", "Pick dates…", (own && !hit) || st.picking)}</select>
      ${own || st.picking ? `<label class="text-sm text-white/80 inline-flex items-center gap-2">${st.view === "discounts" ? "Dated" : "Ended"} <input type="date" id="jtFrom" class="input text-sm !w-auto" value="${st.start}" aria-label="From"></label>
      <label class="text-sm text-white/80 inline-flex items-center gap-2">to <input type="date" id="jtTo" class="input text-sm !w-auto" value="${st.end}" aria-label="To"></label>` : ""}
      ${st.view === "discounts" ? "" : `<label class="inline-flex items-center gap-2 text-sm text-white/80 cursor-pointer" title="Jobs that ended in the last 45 days are listed but left out of the totals, because their last bills may not be in QuickBooks yet."><input type="checkbox" id="jtRecent"${st.recent ? " checked" : ""}> Count jobs still waiting on bills</label>`}</span>`;
  }

  function render(d) {
    const body = st.view === "discounts" ? discountsHtml(d) : st.view === "underway" ? underwayHtml(d) : st.view === "alerts" ? alertsHtml(d) : finishedHtml(d);
    root.innerHTML = `${bar()}<div data-body>${body}</div>${st.view === "discounts" ? "" : finNotesHtml()}`;
    wireFinNotes(root, () => (DATED.includes(st.view) ? { start: d.from || (st.months ? undefined : ""), end: d.to || "", recent: st.recent } : {}));
    root.querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => { st.view = b.dataset.view; go(); }));
    root.querySelector("#jtMonths")?.addEventListener("change", (e) => {
      const v = e.target.value, p = periods().find((x) => x[0] === v);
      st.picking = v === "own";
      if (st.picking) { render(d); root.querySelector("#jtFrom")?.focus(); return; }     // same jobs until a date is typed
      if (p) { st.start = p[2]; st.end = p[3]; } else { st.start = st.end = ""; st.months = +v.slice(1); }
      go();
    });
    ["#jtFrom", "#jtTo"].forEach((s) => root.querySelector(s)?.addEventListener("change", () => {
      const a = root.querySelector("#jtFrom"), b = root.querySelector("#jtTo");
      if ((a.value && a.value < "2000") || (b.value && b.value < "2000")) return;        // still typing the year
      const bad = a.value && b.value && a.value > b.value;
      b.setCustomValidity(bad ? "The last date is before the first one" : "");
      if (bad) { b.reportValidity(); return; }
      st.start = a.value; st.end = b.value; go();
    }));
    root.querySelector("#jtRecent")?.addEventListener("change", (e) => { st.recent = e.target.checked; go(); });
    root.querySelector("#jtAlertSw").addEventListener("change", async (e) => {
      const on = e.target.checked;
      try { await api("/jobtrack/alerts/me", { method: "POST", body: JSON.stringify({ on }) }); st.alertOn = on; }
      catch (er) { e.target.checked = !on; alert(`Couldn't save: ${er?.message || er}`); }
    });
    root.querySelector("[data-body]").addEventListener("click", (e) => click(e, d));
  }

  // ── clicks: everything opens in the side panel ───────────────────────────
  function click(e, d) {
    const k = e.target.closest("[data-kind]");
    if (k && st.view === "alerts") { st.alertKind = st.alertKind === k.dataset.kind ? "" : k.dataset.kind; render(d); return; }
    const j = e.target.closest("[data-job]");
    if (j) { openJob(j.dataset.job, j.dataset.name); return; }
    const g = e.target.closest("[data-group]");
    if (g) { openGroup(d, g.dataset.group, g.dataset.name); return; }
    const c = e.target.closest("[data-catrow]");
    if (c) { openCategory(d, c.dataset.catrow); return; }
    const t = e.target.closest("[data-tile]");
    if (t) openTile(d, t.dataset.tile);
    const dc = e.target.closest("[data-dgroup]");
    if (dc) openDiscountGroup(d, dc.dataset.dgroup, dc.dataset.name);
  }

  const live = () => st.view === "underway" || st.view === "alerts";
  function jobsTable(list, opts = {}) {
    if (!list.length) return `<div class="jt-note">No jobs.</div>`;
    if (opts.live) {
      return `<table class="jt-t"><thead><tr><th>Job</th><th>PM</th><th class="r">Job days</th><th class="r">Contract</th><th class="r">Est. margin</th><th class="r">Cost so far</th><th>Used</th><th>Flags</th></tr></thead><tbody>
        ${list.map((r) => { const u = r.planned_cost ? r.so_far / r.planned_cost : null; return `<tr class="jt-click" data-job="${esc(r.id)}" data-name="${esc(r.name)}"><td><b>${esc(r.name)}</b></td><td>${esc(r.pm)}</td>
          <td class="r">${Math.round(r.elapsed * 100)}%</td><td class="r">${money0(r.contract)}</td><td class="r">${pct1(r.est_margin)}</td><td class="r">${money0(r.so_far)}</td>
          <td><div class="jt-bar" style="min-width:90px"><i style="width:${Math.min(100, (u || 0) * 100).toFixed(1)}%;background:${u > 1 ? "#e11d48" : "#475569"}"></i><span class="pace" style="left:${(r.elapsed * 100).toFixed(1)}%"></span></div></td>
          <td>${r.flags.map((f) => chip(f.text, FLAGTONE[f.kind])).join(" ")}</td></tr>`; }).join("")}</tbody></table>`;
    }
    return `<table class="jt-t"><thead><tr><th>Job</th><th>PM</th><th>Quoted by</th><th>Ended</th><th class="r">Contract</th><th class="r">Est.</th><th class="r">Actual</th><th class="r">vs estimate</th><th></th><th>Biggest overrun</th></tr></thead><tbody>
      ${list.map((r) => `<tr class="jt-click" data-job="${esc(r.id)}" data-name="${esc(r.name)}"><td><b>${esc(r.name)}</b><div class="text-[11px] text-black/50">${esc(r.work)}</div>${r.phase === "final" ? chip("Final", C.good) : r.late_bills ? chip("Bills may still come in", C.warn) : ""}${r.needs_reason && r.phase === "preliminary" && !r.late_bills ? ` ${chip("Reason needed at Closeout", C.quiet)}` : ""}</td>
        <td>${esc(r.pm)}</td><td>${esc(r.estimator)}</td><td>${day(r.end)}</td><td class="r">${money0(r.contract)}</td><td class="r">${pct1(r.est_margin)}</td><td class="r">${pct1(r.actual_margin)}</td>
        <td class="r font-bold ${gapCls(r.gap)}">${pts(r.gap)}</td><td>${divBar(r.gap, 20)}</td><td class="text-black/60">${r.driver ? `${esc(r.driver.category)} ${signed$(r.driver.amount)}` : ""}</td></tr>`).join("")}</tbody></table>`;
  }

  function groupTable(rows, key, label, isLive) {
    if (!rows.length) return `<div class="jt-note">No jobs in this view.</div>`;
    return `<table class="jt-t"><thead><tr><th>${label}</th><th class="r">Jobs</th><th class="r">Est.</th>${isLive ? `<th class="r">Spent</th>` : `<th class="r">Actual</th><th class="r">vs estimate</th><th></th><th class="r">Over</th>`}<th>Biggest overrun</th></tr></thead><tbody>
      ${rows.map((r) => `<tr class="jt-click" data-group="${key}" data-name="${esc(r.name)}"><td><b>${esc(r.name)}</b><div class="text-[11px] text-black/50">${money0(r.contract)} contract</div></td><td class="r">${r.n}</td><td class="r">${pct1(r.est_margin)}</td>
        ${isLive ? `<td class="r">${r.planned_cost ? `${Math.round(r.cost / r.planned_cost * 100)}%` : "—"}</td>` : `<td class="r">${pct1(r.actual_margin)}</td><td class="r font-bold ${gapCls(r.gap)}">${pts(r.gap)}</td><td>${divBar(r.gap)}</td><td class="r">${r.over}</td>`}
        <td class="text-black/60">${r.driver ? `${esc(r.driver.category)} ${signed$(r.driver.amount)}` : ""}</td></tr>`).join("")}</tbody></table>`;
  }

  // By type of work (12/30): the money per type, each row opens its jobs.
  function workCard(d, isLive) {
    const profit = (r) => r.contract - r.cost;
    return `<section class="card p-4 mb-4"><div class="jt-h">By type of work <span class="jt-hs">· from the labor lines on each job's accepted estimates. Click a type for its jobs.</span></div>
      <div class="overflow-auto"><table class="jt-t"><thead><tr><th>Type of work</th><th class="r">Jobs</th><th class="r">Contract</th><th class="r">Est. cost</th><th class="r">${isLive ? "Cost so far" : "Actual cost"}</th>${isLive ? `<th class="r">Est. margin</th><th class="r">Spent</th>` : `<th class="r">Profit</th><th class="r">Est. margin</th><th class="r">Actual</th><th class="r">vs estimate</th><th></th><th class="r">Over</th>`}</tr></thead><tbody>
      ${(d.works || []).map((r) => `<tr class="jt-click" data-group="work" data-name="${esc(r.name)}"><td><b>${esc(r.name)}</b></td><td class="r">${r.n}</td><td class="r">${money0(r.contract)}</td><td class="r">${money0(r.planned_cost)}</td><td class="r">${money0(r.cost)}</td>
        ${isLive ? `<td class="r">${pct1(r.est_margin)}</td><td class="r">${r.planned_cost ? `${Math.round(r.cost / r.planned_cost * 100)}%` : "—"}</td>` : `<td class="r">${money0(profit(r))}</td><td class="r">${pct1(r.est_margin)}</td><td class="r">${pct1(r.actual_margin)}</td><td class="r font-bold ${gapCls(r.gap)}">${pts(r.gap)}</td><td>${divBar(r.gap)}</td><td class="r">${r.over}</td>`}</tr>`).join("") || `<tr><td colspan="11" class="text-black/55">No jobs in this view.</td></tr>`}
      </tbody></table></div>
      <div class="jt-note">A job counts once, at its whole contract. Rack jobs that also have wire guidance are their own type, because QuickBooks costs are tagged to the job and can't be split between the two.</div></section>`;
  }

  // ── Finished / Closed out ────────────────────────────────────────────────
  function finishedHtml(d) {
    const T = d.totals, list = [...d.jobs].sort((a, b) => (a.gap ?? 99) - (b.gap ?? 99));
    const kpis = `<div class="su-kpis mb-4">
      ${tile("jobs", st.view === "closed" ? "Closed-out jobs" : "Finished jobs", T.n, `${money0(T.contract)} in contracts${d.jobs.length > T.n ? ` · ${d.jobs.length - T.n} more not counted yet` : ""}`)}
      ${tile("est", "Estimated margin", pct1(T.est_margin), "What the quotes planned")}
      ${tile("act", "Actual margin", pct1(T.actual_margin), `${pts(T.gap)} · ${money0(Math.abs(T.profit_diff || 0))} ${(T.profit_diff || 0) < 0 ? "less" : "more"} profit than quoted`, T.gap < 0 ? "text-rose-700" : "")}
      ${tile("over", "Jobs over their estimate", `${T.over} <span class="text-sm font-bold text-black/45">of ${T.n}</span>`, "Each one opens its job's breakdown")}</div>`;
    const note = `<p class="text-xs text-white/55 mb-3" style="max-width:62rem">Both margins are measured against the contract (accepted estimates incl. change orders, after discounts). ${st.view === "closed" ? "Final: Closeout signed these off." : `Preliminary until Closeout signs off; ${d.closed_n} of ${d.jobs.length} signed off so far.`} ${d.recent ? `Totals include jobs that ended in the last ${d.rules.late_bills_days} days, so actual margins may drop as their last bills come in. Jobs with no estimate or no costs are left out; they're listed below.` : `Totals leave out jobs that ended in the last ${d.rules.late_bills_days} days (bills still coming in) and jobs with no estimate or no costs; they're listed below, marked.`}</p>`;
    if (!d.jobs.length) return `${kpis}${note}<div class="card p-6 text-sm text-black/55">${st.view === "closed" ? "No jobs closed out in this window yet. Closeout's Margin step signs a job's final margin off." : "No finished jobs in this window."}</div>`;
    const cats = d.categories.map((c) => `<tr class="jt-click" data-catrow="${esc(c.category)}"><td><b>${esc(c.category)}</b></td><td class="r">${money0(c.estimated)}</td><td class="r">${money0(c.actual)}</td>
      <td class="r font-bold ${c.difference > 0 ? "text-rose-700" : "text-emerald-700"}">${signed$(c.difference)}</td><td class="r">${c.ratio == null ? "—" : `${c.ratio >= 1 ? "+" : "−"}${Math.abs(Math.round((c.ratio - 1) * 100))}%`}</td>
      <td class="r">${c.over_jobs}</td><td>${c.tagged == null ? "—" : `<span class="${c.tagged < 0.8 ? "text-amber-700 font-bold" : ""}">${Math.round(c.tagged * 100)}%</span>`}</td></tr>`).join("");
    const save = d.savings.filter((s) => ["Lodging", "Propane"].includes(s.category) || s.amount > 50000).slice(0, 5);
    return `${kpis}${note}
      <div class="grid gap-4 xl:grid-cols-2 mb-4">
        <section class="card p-4"><div class="jt-h">By PM <span class="jt-hs">· how well each PM's jobs held the quoted margin</span></div>${groupTable(d.pms, "pm", "PM")}</section>
        <section class="card p-4"><div class="jt-h">By estimator <span class="jt-hs">· how close each estimator's quotes came to real cost (pipeline "Quoted by")</span></div>${groupTable(d.estimators, "estimator", "Quoted by")}
          ${d.no_estimator ? `<div class="jt-note">${d.no_estimator} job${d.no_estimator === 1 ? " has" : "s have"} no estimator recorded in the pipeline.</div>` : ""}</section>
      </div>
      ${workCard(d)}
      <section class="card p-4 mb-4"><div class="jt-h">By category <span class="jt-hs">· where quotes run high or low. "Tagged" = share of that spend that gets a job in QuickBooks; low means an under-run may just be bills nobody tagged.</span></div>
        <table class="jt-t"><thead><tr><th>Category</th><th class="r">Estimated</th><th class="r">Actual</th><th class="r">Difference</th><th class="r">vs estimate</th><th class="r">Jobs 10%+ over</th><th>Tagged</th></tr></thead><tbody>${cats}</tbody></table>
        <div class="jt-note">Discounts are no longer in "Other": since 12/8 they lower the contract (Discounts tab).</div></section>
      <div class="grid gap-4 xl:grid-cols-3 mb-4">
        <section class="card p-4 xl:col-span-2"><div class="jt-h">Where quotes could move</div>
          <ul class="mt-2 grid gap-1.5 text-sm">${d.quotes_move.map((m) => `<li class="jt-click flex gap-2" data-catrow="${esc(m.category)}" style="cursor:pointer">${chip(m.tone === "over" ? "Over" : m.tone === "check" ? "Check" : "Under", m.tone === "over" ? C.bad : m.tone === "check" ? C.warn : C.good)}<span>${esc(m.text)}</span></li>`).join("") || "<li class='text-black/55'>Nothing stands out.</li>"}</ul></section>
        <section class="card p-4"><div class="jt-h">Savings to talk about</div><div class="jt-hs">Categories that came in under the estimate</div>
          <ul class="mt-2 grid gap-1.5 text-sm">${save.map((s) => `<li class="jt-click" data-catrow="${esc(s.category)}" style="cursor:pointer"><b>${esc(s.category)}</b>: ${money0(s.amount)} under on ${s.jobs} of ${s.of} jobs${s.tagged != null && s.tagged < 0.8 ? ` <span class="text-amber-700">(only ${Math.round(s.tagged * 100)}% tagged)</span>` : ""}</li>`).join("") || "<li class='text-black/55'>None.</li>"}</ul></section>
      </div>
      <section class="card p-4 mb-4"><div class="jt-h">Jobs <span class="jt-hs">· ${d.jobs.length}, furthest under the estimate first</span></div><div class="overflow-auto" style="max-height:640px">${jobsTable(list)}</div></section>
      <section class="card p-4"><div class="jt-h">Later: win rate next to margin</div><div class="jt-note">From the pipeline's won and lost quotes: win rate by estimator and by quoted margin, so you can see where a lower price wins more work and where a higher one wouldn't lose it.</div></section>`;
  }

  // ── Underway ─────────────────────────────────────────────────────────────
  function underwayHtml(d) {
    const T = d.totals, F = d.flag_counts || {};
    const list = [...d.jobs].sort((a, b) => b.flags.filter((f) => f.kind === "over").length - a.flags.filter((f) => f.kind === "over").length || b.contract - a.contract);
    const cats = d.categories.map((c) => `<tr class="jt-click" data-catrow="${esc(c.category)}"><td><b>${esc(c.category)}</b></td><td class="r">${money0(c.estimated)}</td><td class="r">${money0(c.so_far)}</td><td class="r">${c.estimated ? `${Math.round(c.so_far / c.estimated * 100)}%` : "—"}</td><td class="r">${c.over_jobs || ""}</td><td class="r">${c.headsup_jobs || ""}</td></tr>`).join("");
    return `<div class="su-kpis mb-4">
      ${tile("jobs", "Underway now", d.jobs.length, `${money0(T.contract)} in contracts`)}
      ${tile("est", "Estimated margin", pct1(T.est_margin), "No actual margin until a job ends")}
      ${tile("spent", "Cost so far", money0(T.cost), `of ${money0(T.planned_cost)} estimated, incl. receipts not yet billed`)}
      ${tile("flags", "Flagged", `${F.over || 0} over · ${F.headsup || 0} heads-up`, `${F.crewpay || 0} crew pay over the estimate · ${F.low || 0} not recorded yet?`, F.over ? "text-rose-700" : "")}</div>
      <p class="text-xs text-white/55 mb-3" style="max-width:62rem">Spent so far = QuickBooks cost + receipts the PM or crew logged that aren't in QuickBooks yet. Heads-up at ${Math.round(d.rules.headsup_pct * 100)}% of a category before the job ends, over past 100%. "Not recorded yet?" = well behind the job's pace: usually bills not in yet, not savings. The grey line is how far through its days the job is.</p>
      <section class="card p-4 mb-4"><div class="jt-h">Jobs underway</div><div class="overflow-auto">${jobsTable(list, { live: true })}</div></section>
      ${workCard(d, true)}
      <div class="grid gap-4 xl:grid-cols-2">
        <section class="card p-4"><div class="jt-h">By PM</div>${groupTable(d.pms, "pm", "PM", true)}</section>
        <section class="card p-4"><div class="jt-h">By category</div><table class="jt-t"><thead><tr><th>Category</th><th class="r">Estimated</th><th class="r">So far</th><th class="r">Used</th><th class="r">Jobs over</th><th class="r">Heads-up</th></tr></thead><tbody>${cats}</tbody></table></section>
      </div>`;
  }

  // ── Alerts ───────────────────────────────────────────────────────────────
  function alertsHtml(d) {
    const kinds = [["over", "Over"], ["headsup", "Heads-up"], ["crewpay", "Crew pay"], ["low", "Not recorded yet?"]];
    const n = (k) => d.alerts.filter((a) => a.kind === k).length;
    const jobs = [...d.jobs, ...(d.upcoming || [])].filter((r) => r.flags.some((f) => !st.alertKind || f.kind === st.alertKind) && r.flags.length);
    return `<p class="text-xs text-white/55 mb-3" style="max-width:62rem">PMs get their jobs' alerts in the bell (and email where it's set up); execs who switch on the box above get every job's, plus a daily summary. "Not recorded yet?" shows here only. Click a count to filter.</p>
      <div class="flex flex-wrap gap-2 mb-3">${kinds.map(([k, l]) => `<button type="button" class="pd-btn" data-kind="${k}" aria-pressed="${st.alertKind === k}" style="${st.alertKind === k ? "background:#111827;color:#fff" : ""}">${l} <b>${n(k)}</b></button>`).join("")}
        <button type="button" class="pd-btn" data-kind="signoff" aria-pressed="${st.alertKind === "signoff"}" style="${st.alertKind === "signoff" ? "background:#111827;color:#fff" : ""}">Margin to sign off <b>${d.to_sign.length}</b></button></div>
      ${st.alertKind === "signoff" ? `<section class="card p-4"><div class="jt-h">Final margins waiting for a Closeout sign-off <span class="jt-hs">· late-bills window over, newest first</span></div>
        <table class="jt-t"><thead><tr><th>Job</th><th>PM</th><th>Ended</th><th class="r">Est.</th><th class="r">Actual</th><th class="r">vs estimate</th><th></th></tr></thead><tbody>
        ${d.to_sign.slice(0, 300).map((r) => `<tr class="jt-click" data-job="${esc(r.id)}" data-name="${esc(r.name)}"><td><b>${esc(r.name)}</b></td><td>${esc(r.pm)}</td><td>${day(r.end)}</td><td class="r">${pct1(r.est_margin)}</td><td class="r">${pct1(r.actual_margin)}</td><td class="r font-bold ${gapCls(r.gap)}">${pts(r.gap)}</td><td>${r.needs_reason ? chip("Reason needed", C.quiet) : ""}</td></tr>`).join("")}</tbody></table></section>`
      : `<section class="card p-4"><div class="jt-h">Cost flags <span class="jt-hs">· underway jobs</span></div>
        <table class="jt-t"><thead><tr><th>Job</th><th>PM</th><th>Where it is</th><th>Cost flags</th></tr></thead><tbody>
        ${jobs.map((r) => `<tr class="jt-click" data-job="${esc(r.id)}" data-name="${esc(r.name)}"><td><b>${esc(r.name)}</b></td><td>${esc(r.pm)}</td><td>${PHASE[r.phase][0]}${r.phase === "underway" ? ` · ${Math.round(r.elapsed * 100)}% of days` : ` · starts ${day(r.start)}`}</td>
          <td>${r.flags.filter((f) => !st.alertKind || f.kind === st.alertKind).map((f) => chip(f.text, FLAGTONE[f.kind])).join(" ")}</td></tr>`).join("") || `<tr><td colspan="4" class="text-black/55">Nothing flagged.</td></tr>`}</tbody></table></section>`}`;
  }

  // ── Discounts ────────────────────────────────────────────────────────────
  function discountsHtml(d) {
    const gt = (rows, key, label) => `<table class="jt-t"><thead><tr><th>${label}</th><th class="r">Discounts</th><th class="r">Projects</th><th class="r">Given</th>${rows.some((r) => r.offered) ? `<th class="r">On pending quotes</th>` : ""}</tr></thead><tbody>
      ${rows.map((r) => `<tr class="jt-click" data-dgroup="${key}" data-name="${esc(r.name)}"><td><b>${esc(r.name)}</b></td><td class="r">${r.n}</td><td class="r">${r.projects}</td><td class="r font-bold">${money0(r.amount)}</td>${rows.some((x) => x.offered) ? `<td class="r text-black/55">${r.offered ? money0(r.offered) : ""}</td>` : ""}</tr>`).join("")}</tbody></table>`;
    return `<div class="su-kpis mb-4">
      ${tile("dtotal", "Discounts given", money0(d.total), `${d.count} on accepted estimates`)}
      ${tile("dcust", "Customers", d.by_customer.filter((c) => c.amount > 0).length, "Click a customer for its discounts")}
      ${tile("dpend", "On pending quotes", money0(d.offered), "Offered, not accepted yet")}</div>
      <p class="text-xs text-white/55 mb-3" style="max-width:62rem">Discount lines ("Partnership Appreciation") on project estimates, latest version of each. They lower the contract: the estimate's total is already net of them, so they're no longer counted as a negative "Other" cost (before 12/8 that made planned cost about $769K too low and planned margins about 3 points too high). Who = the pipeline's "Quoted by" for that quote.</p>
      <div class="grid gap-4 xl:grid-cols-2 mb-4">
        <section class="card p-4"><div class="jt-h">By customer</div><div class="overflow-auto" style="max-height:420px">${gt(d.by_customer, "customer", "Customer")}</div></section>
        <section class="card p-4"><div class="jt-h">By who quoted it</div>${gt(d.by_who, "who", "Quoted by")}</section>
      </div>
      <section class="card p-4"><div class="jt-h">Every discount <span class="jt-hs">· newest first</span></div><div class="overflow-auto" style="max-height:640px">${discLines(d.lines)}</div></section>`;
  }
  const discLines = (lines) => `<table class="jt-t"><thead><tr><th>Date</th><th>Project</th><th>Customer</th><th>Quoted by</th><th>Estimate</th><th>Status</th><th class="r">Quote before</th><th class="r">Discount</th><th class="r">%</th></tr></thead><tbody>
    ${lines.map((x) => `<tr class="jt-click" data-job="${esc(x.entity_id)}" data-name="${esc(x.project)}"><td>${day(x.date)}</td><td><b>${esc(x.project)}</b></td><td>${esc(x.customer)}</td><td>${esc(x.who)}</td><td>#${esc(x.doc || "")}</td>
      <td>${x.given ? esc(x.status) : chip("Pending", C.warn)}</td><td class="r">${money0(x.total + x.amount)}</td><td class="r font-bold">${money0(x.amount)}</td><td class="r">${x.pct == null ? "" : `${x.pct}%`}</td></tr>`).join("") || `<tr><td colspan="9" class="text-black/55">No discounts in this window.</td></tr>`}</tbody></table>`;

  // ── panels ───────────────────────────────────────────────────────────────
  function jobListPanel(title, sub, list, extra = "") {
    openPanel({ title, sub, html: `${extra}<div class="jt-card">${jobsTable(list, { live: live() })}</div>`,
      onMount: (el) => el.querySelectorAll("[data-job]").forEach((tr) => tr.addEventListener("click", () => openJob(tr.dataset.job, tr.dataset.name))) });
  }
  function openGroup(d, key, name) {
    const g = ({ pm: d.pms, estimator: d.estimators, work: d.works }[key] || []).find((x) => x.name === name) || {};
    const list = d.jobs.filter((r) => r[key] === name);
    const cats = {};
    list.forEach((r) => Object.entries(r.cats).forEach(([c, [e, a]]) => { const x = cats[c] ||= { e: 0, a: 0 }; if (e > 0) { x.e += e; x.a += a; } }));
    const kp = live() ? `<div class="jt-k">${[["Jobs", g.n], ["Contracts", money0(g.contract)], ["Estimated margin", pct1(g.est_margin)], ["Spent so far", `${money0(g.cost)}`]].map(([l, v]) => `<div><div class="l">${l}</div><div class="v">${v}</div></div>`).join("")}</div>`
      : `<div class="jt-k">${[["Jobs counted", g.n], ["Contracts", money0(g.contract)], ["Estimated margin", pct1(g.est_margin)], ["Actual margin", pct1(g.actual_margin)], ["Against the estimate", pts(g.gap), gapCls(g.gap)]].map(([l, v, c]) => `<div><div class="l">${l}</div><div class="v ${c || ""}">${v}</div></div>`).join("")}</div>`;
    const ct = `<div class="jt-card"><div class="jt-h">By category</div><table class="jt-t"><thead><tr><th>Category</th><th class="r">Estimated</th><th class="r">${live() ? "So far" : "Actual"}</th><th class="r">Difference</th></tr></thead><tbody>
      ${Object.entries(cats).filter(([, x]) => x.e > 0).map(([c, x]) => `<tr><td>${esc(c)}</td><td class="r">${money0(x.e)}</td><td class="r">${money0(x.a)}</td><td class="r ${x.a > x.e ? "text-rose-700" : "text-emerald-700"}">${signed$(x.a - x.e)}</td></tr>`).join("")}</tbody></table></div>`;
    jobListPanel(name, `${{ pm: "PM", work: "Type of work" }[key] || "Quoted by"} · ${list.length} job${list.length === 1 ? "" : "s"} in this view`, list.sort((a, b) => (a.gap ?? 0) - (b.gap ?? 0)), kp + ct);
  }
  function openCategory(d, cat) {
    const list = d.jobs.filter((r) => r.cats[cat] && (r.cats[cat][0] > 0 || r.cats[cat][1] > 0))
      .map((r) => ({ ...r, _e: r.cats[cat][0], _a: r.cats[cat][1], _s: r.cats[cat][2] })).sort((a, b) => (b._a - b._e) - (a._a - a._e));
    const e = list.reduce((s, r) => s + (r._e > 0 ? r._e : 0), 0), a = list.reduce((s, r) => s + (r._e > 0 ? r._a : 0), 0);
    openPanel({ title: cat, sub: `${list.length} jobs · ${live() ? "spent so far" : "actual"} ${money0(a)} of ${money0(e)} estimated (jobs with an estimate)`,
      html: `<div class="jt-card"><table class="jt-t"><thead><tr><th>Job</th><th>PM</th><th class="r">Estimated</th><th class="r">${live() ? "So far" : "Actual"}</th><th class="r">Difference</th><th>Status</th></tr></thead><tbody>
        ${list.map((r) => `<tr class="jt-click" data-job="${esc(r.id)}" data-name="${esc(r.name)}"><td><b>${esc(r.name)}</b></td><td>${esc(r.pm)}</td><td class="r">${money0(r._e)}</td><td class="r">${money0(r._a)}</td>
          <td class="r font-bold ${r._a > r._e ? "text-rose-700" : "text-emerald-700"}">${signed$(r._a - r._e)}</td><td>${STATUS[r._s] ? chip(STATUS[r._s][0], STATUS[r._s][1]) : ""}</td></tr>`).join("")}</tbody></table></div>`,
      onMount: (el) => el.querySelectorAll("[data-job]").forEach((tr) => tr.addEventListener("click", () => openJob(tr.dataset.job, tr.dataset.name))) });
  }
  function openTile(d, key) {
    if (key.startsWith("d")) {
      if (key === "dpend") return discPanel("Discounts on pending quotes", d.lines.filter((x) => !x.given));
      return discPanel("Every discount given", d.lines.filter((x) => x.given));
    }
    const list = live() ? d.jobs : d.jobs;
    if (key === "over") return jobListPanel("Jobs over their estimate", "Cost above the estimated cost, counted jobs", d.jobs.filter((r) => r.cost > r.planned_cost && r.contract > 0 && r.planned_cost > 0 && r.counted).sort((a, b) => (a.gap ?? 0) - (b.gap ?? 0)));
    if (key === "flags") return jobListPanel("Flagged jobs", "Underway jobs with a cost flag", d.jobs.filter((r) => r.flags.length));
    return jobListPanel(live() ? "Jobs underway" : "Jobs in this view", `${list.length} jobs`, [...list].sort((a, b) => (a.gap ?? 0) - (b.gap ?? 0)));
  }
  function discPanel(title, lines) {
    openPanel({ title, sub: `${lines.length} discount${lines.length === 1 ? "" : "s"} · ${money0(lines.reduce((a, x) => a + x.amount, 0))}`, html: `<div class="jt-card">${discLines(lines)}</div>`,
      onMount: (el) => el.querySelectorAll("[data-job]").forEach((tr) => tr.addEventListener("click", () => openJob(tr.dataset.job, tr.dataset.name))) });
  }
  function openDiscountGroup(d, key, name) { discPanel(name, d.lines.filter((x) => x[key] === name)); }

  load().catch((e) => { root.innerHTML = `<div class="card p-6 text-sm text-rose-700">Couldn't load: ${esc(e?.message || String(e))}</div>`; });
}
