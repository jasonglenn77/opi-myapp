// Invoice & Pay Dates: everything due, in and out, across all projects
// (backend/app/paydates/routes.py says where each kind of row comes from).
//
//   What's due   a row per kind of money (invoices to send, invoices not paid,
//                retainage; bills, crew pay, planned expenses, overhead) and a
//                column for when (overdue, next 14 days, after that, no date).
//                Click an amount to list only what's behind it. 12/29: took the
//                place of the tiles, which had no bills, expenses or totals.
//   Weeks        money in against money out per week; click a week to show only it.
//   By job       one row per job; click a job to open its lines (read only).
//   By week      the same lines by week, overdue / late / undated first.
//   Bills        12/29 (owner; came from the retired Issues page and grew): every
//                open QuickBooks bill, job or not, by due date, vendor or job.
//                #/pay-dates?v=bills opens it. Bills are paid in QuickBooks.
//
// 12/7 (owner): read only. No date pickers or one-line edits here: a job's
// "Assignment & schedule" (utils/setup-overlay.js, the Project Setup editors)
// is where dates change, so the whole schedule is in view when a line moves.
// Closing it after a change reloads the page. Crew pay and planned expenses come
// from the Crews page's and Cash Flow's saved copies: when one is being rebuilt
// ("refreshing") the page asks again by itself.
// Overdue rows stay listed whatever the date range. "Today" is the office's day
// (America/Chicago, GET /pay-dates/paydays, which also gives the crew paydays).
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import { money0 } from "../utils/ui.js";
import { openSetupOverlay } from "../utils/setup-overlay.js";

const SHOW = [["money", "Invoices, bills & crew pay"], ["invoice", "Invoices"], ["bill", "Bills"], ["crew", "Crew pay"], ["expense", "Planned expenses"], ["overhead", "Overhead & payroll"], ["all", "Everything"]];
const RANGES = [["14", "Next 2 weeks"], ["30", "Next 30 days"], ["90", "Next 90 days"], ["180", "Next 6 months"]];
const VIEWS = [["jobs", "By job"], ["week", "By week"], ["bills", "Bills"]];
const STATE = {
  overdue: ["Overdue", "bad"], late: ["Late", "bad"], no_date: ["No date", "warn"], waiting: ["Waiting on payment", "info"],
  upcoming: ["Upcoming", "quiet"], retainage: ["Retainage", "quiet"], passed: ["Date passed, not spent", "warn"],
};
const TYPE = { invoice: ["Invoice", "info"], bill: ["Bill", "bill"], crew: ["Crew pay", "warn"], expense: ["Expense", "quiet"], overhead: ["Overhead", "quiet"] };
const KEY = "opi_paydates";
const LATE = ["overdue", "late", "no_date"];

const pd = (s) => { const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return new Date(y, m - 1, d); };
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addD = (s, n) => { const d = pd(s); d.setDate(d.getDate() + n); return iso(d); };
const monday = (s) => { const d = pd(s); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return iso(d); };
const md = (s) => (s ? pd(s).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "No date");
const mdy = (s) => (s ? pd(s).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "No date");
const wmd = (s) => pd(s).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
const k$ = (v) => { const a = Math.abs(v || 0); return a >= 1e6 ? "$" + (a / 1e6).toFixed(2) + "M" : a >= 1e4 ? "$" + Math.round(a / 1e3) + "K" : a >= 1e3 ? "$" + (a / 1e3).toFixed(1) + "K" : "$" + Math.round(a); };
const sum = (l) => l.reduce((t, i) => t + (i.amount || 0), 0);
const pill = (t, tone, tip = "") => `<span class="ipd-pill t-${tone}"${tip ? ` title="${esc(tip)}"` : ""}>${esc(t)}</span>`;
const count = (l) => new Set(l.map((i) => (i.type === "bill" ? `b${String(i.id).split("-")[0]}` : i))).size;   // a bill split over jobs is one bill
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const isLate = (i) => LATE.includes(i.state);
const isSend = (i) => i.type === "invoice" && i.what === "Send invoice";
const isCollect = (i) => i.type === "invoice" && !isSend(i);

// "What's due": one row per kind of money.
const ROWS = [
  ["send", "in", "Invoices to send", isSend],
  ["collect", "in", "Invoices sent, not paid", (i) => isCollect(i) && i.state !== "retainage"],
  ["ret", "in", "Retainage held", (i) => i.state === "retainage"],
  ["bill", "out", "Bills", (i) => i.type === "bill"],
  ["crew", "out", "Crew pay", (i) => i.type === "crew"],
  ["expense", "out", "Planned expenses", (i) => i.type === "expense"],
  ["overhead", "out", "Overhead & payroll", (i) => i.type === "overhead"],
];
const COLS = [["over", "Overdue"], ["d14", "Next 14 days"], ["rest", "After that"], ["none", "No date"]];
const BGROUP = [["due", "Due date"], ["vendor", "Vendor"], ["job", "Job"]];

export async function payDatesPage(routeFn) {
  let saved = {};
  try { saved = JSON.parse(sessionStorage.getItem(KEY) || "{}"); } catch (_) { saved = {}; }
  const hp = new URLSearchParams(location.hash.split("?")[1] || "");
  const st = {
    v: VIEWS.some(([k]) => k === hp.get("v")) ? hp.get("v") : VIEWS.some(([k]) => k === saved.v) ? saved.v : "jobs",
    show: SHOW.some(([k]) => k === saved.show) ? saved.show : "money", bg: BGROUP.some(([k]) => k === saved.bg) ? saved.bg : "due",
    range: saved.range || "30", past: !!saved.past,
    pm: "", crew: "", q: "", tile: "", week: "", open: new Set(), tries: 0,
  };
  const remember = () => { try { sessionStorage.setItem(KEY, JSON.stringify({ v: st.v, show: st.show, range: st.range, past: st.past, bg: st.bg })); } catch (_) { /* private mode */ } };

  setShell({
    title: "Invoice & Pay Dates",
    subtitle: "Everything due, in and out: invoices, bills, crew pay, expenses and overhead, overdue first. To change a date, open the job's Assignment & schedule. Bills are paid in QuickBooks.",
    bodyHtml: `<div id="ipd" class="ipd"><div class="card p-6 text-sm text-black/45">Loading everything due…</div></div>`,
    routeFn,
  });
  const root = document.getElementById("ipd");
  const ac = new AbortController();
  const on = (t, ev, fn) => t.addEventListener(ev, fn, { signal: ac.signal });
  on(window, "hashchange", () => { if (location.hash.split("?")[0] !== "#/pay-dates") ac.abort(); });

  let D = null, PAY = null, TODAY = null;

  async function load() {
    const days = await api("/pay-dates/paydays").catch(() => null);
    PAY = days?.next || [];
    TODAY = days?.today || iso(new Date());
    const start = TODAY, end = addD(TODAY, Number(st.range));
    D = await api(`/pay-dates?start=${start}&end=${end}`);
    if (!days) TODAY = D.today;
  }

  // ---------- filters ----------
  const nextPay = () => PAY.find((d) => d >= TODAY) || null;
  const who = (i, q) => (!st.pm || (i.pm || "").split(", ").includes(st.pm))
    && (!st.crew || i.crew === st.crew)
    && (!q || `${i.job} ${i.label || ""} ${i.what} ${i.crew || ""} ${i.ref || ""} ${i.doc || ""}`.toLowerCase().includes(q));
  const typeOk = (i) => (st.show === "all" ? true : st.show === "money" ? ["invoice", "bill", "crew"].includes(i.type) : i.type === st.show);
  // planned expenses whose week went by unspent are a long list: only when asked for
  const pastOk = (i) => i.state !== "passed" || st.past || st.show === "expense";
  const colOf = (i) => (i.state === "overdue" || i.state === "late" || i.state === "passed" ? "over" : !i.date || i.state === "no_date" ? "none" : i.date <= addD(TODAY, 14) ? "d14" : "rest");
  const has = { overdue: (i) => isSend(i) && i.state === "overdue", late: (i) => i.state === "late", crewlate: (i) => i.type === "crew" && i.state === "overdue", billlate: (i) => i.type === "bill" && i.state === "overdue", nodate: (i) => i.state === "no_date" };
  // st.tile = "<row, in or out>:<column or *>"
  const tileOk = (i) => {
    const [r, c] = st.tile.split(":");
    const row = ROWS.find(([, , , f]) => f(i));
    return !!row && (row[0] === r || (row[1] === r && i.state !== "passed")) && (c === "*" || colOf(i) === c);
  };
  const tileName = () => { const [r, c] = st.tile.split(":"); return `${r === "in" ? "Money in" : r === "out" ? "Money out" : ROWS.find(([k]) => k === r)[2]}${c === "*" ? "" : `: ${COLS.find(([k]) => k === c)[1].toLowerCase()}`}`; };
  const lateOf = (i) => i.date == null || ((isLate(i) || i.state === "passed") && i.date < TODAY) || i.date < monday(TODAY);   // (a payment not due yet whose expected date passed is late too)
  const inWeek = (i) => !st.week || (st.week === "late" ? lateOf(i) : i.date && !lateOf(i) && i.date >= st.week && i.date <= addD(st.week, 6));
  // base = what the type / past / PM / crew / search filters leave; shown = base narrowed by a tile or a week
  function sets() {
    const q = st.q.trim().toLowerCase();
    const scoped = D.items.filter((i) => who(i, q));
    const base = scoped.filter((i) => typeOk(i) && pastOk(i));
    const shown = (st.tile ? scoped.filter(tileOk) : base).filter(inWeek);
    return { scoped, base, shown };
  }

  // ---------- frame ----------
  function frame() {
    const items = D.items;
    const pms = [...new Set(items.flatMap((i) => (i.pm || "").split(", ").filter(Boolean)))].sort();
    const crews = [...new Set(items.map((i) => i.crew).filter(Boolean))].sort();
    if (st.pm && !pms.includes(st.pm)) st.pm = "";
    if (st.crew && !crews.includes(st.crew)) st.crew = "";
    const show = SHOW.filter(([k]) => k !== "overhead" || items.some((i) => i.type === "overhead"));
    const bills = st.v === "bills";
    root.innerHTML = `
      <div class="card ipd-due" id="ipdDue"></div>
      <div class="card ipd-strip" id="ipdStrip"${bills ? " hidden" : ""}>
        <div class="ipd-sh"><h2>Week by week</h2><span class="ipd-sub" id="ipdSub"></span>
          <span class="ipd-sctl">
            <select id="ipdRange" class="input ipd-sel" aria-label="Date range">${RANGES.map(([k, l]) => `<option value="${k}"${k === st.range ? " selected" : ""}>${l}</option>`).join("")}</select>
            <label class="ipd-chk" title="Planned expenses whose week went by with nothing spent. Not in the totals, as on Cash Flow."><input type="checkbox" id="ipdPast"${st.past ? " checked" : ""}> Show unspent past expenses</label>
          </span></div>
        <div class="ipd-weeks" id="ipdWeeks"></div>
        <div class="ipd-leg" id="ipdLeg"></div>
      </div>
      <div class="ipd-tb" id="ipdTb">
        <div class="tabs" role="tablist" aria-label="View">${VIEWS.map(([k, l]) => `<button type="button" role="tab" class="tab" data-v="${k}" aria-selected="${st.v === k}">${l}<span class="tab-n" data-vn="${k}"></span></button>`).join("")}</div>
        <input id="ipdQ" class="input ipd-q" type="search" placeholder="${bills ? "Search vendor, bill #, job" : "Search job, crew, vendor, number"}" value="${esc(st.q)}" aria-label="Search">
        <select id="ipdPm" class="input ipd-sel" aria-label="PM"><option value="">All PMs</option>${pms.map((p) => `<option${p === st.pm ? " selected" : ""}>${esc(p)}</option>`).join("")}</select>
        ${bills ? `<div class="tabs" role="tablist" aria-label="Group by">${BGROUP.map(([k, l]) => `<button type="button" role="tab" class="tab" data-bg="${k}" aria-selected="${st.bg === k}">${l}</button>`).join("")}</div>
          <button type="button" class="pd-btn" id="ipdCsv">Download CSV</button>` : `<select id="ipdCrew" class="input ipd-sel" aria-label="Crew"><option value="">All crews</option>${crews.map((c) => `<option${c === st.crew ? " selected" : ""}>${esc(c)}</option>`).join("")}</select>
        <select id="ipdShow" class="input ipd-sel" aria-label="Show">${show.map(([k, l]) => `<option value="${k}"${k === st.show ? " selected" : ""}>${l}</option>`).join("")}</select>`}
      </div>
      <div class="ipd-active" id="ipdActive"></div>
      ${notes()}
      <div id="ipdBody"></div>`;
  }

  // What's left out, in words (so nothing looks lost)
  function notes() {
    const n = [];
    const c = D.closed_out_hidden, k = D.crew_closed, u = D.unscheduled || {};
    if (c?.n) n.push(`${plural(c.n, "planned invoice")} on closed-out jobs (${money0(c.amount)}) left out, as on Cash Flow.`);
    if (k?.n) n.push(`${plural(k.n, "crew payment")} on older jobs whose books are closed (${money0(k.amount)}) left out, as on Crews.`);
    const gap = [["invoice", "to invoice"], ["crew", "contract labor"], ["expense", "expenses"]].filter(([t]) => u[t] > 0.5).map(([t, l]) => `${money0(u[t])} of ${l}`);
    if (gap.length) n.push(`In the estimates with no schedule line yet: ${gap.join(", ")}. Cash Flow shows the jobs under Not scheduled.`);
    return n.length && st.v !== "bills" ? `<div class="ipd-notes">${n.map((x) => `<div>${esc(x)}</div>`).join("")}</div>` : "";
  }

  // ---------- what's due ----------
  const colLabel = (c, end) => (c === "rest" ? `${md(addD(TODAY, 15))} to ${md(end)}` : COLS.find(([k]) => k === c)[1]);
  function payrun(S) {
    const np = nextPay(); if (!np) return "";
    const v = sum(S.scoped.filter((i) => i.type === "crew" && i.state === "upcoming" && i.date <= np));
    return `<small>next pay run ${wmd(np)}: ${money0(v)}</small>`;
  }
  function due(S) {
    const end = addD(TODAY, Number(st.range));
    const cols = COLS.filter(([k]) => k !== "rest" || Number(st.range) > 14);
    const btn = (key, l, o = {}) => {
      if (!l.length) return `<span class="no">–</span>`;
      const v = sum(l);
      return `<button type="button" class="${o.cls || ""}" data-tile="${key}" aria-pressed="${st.tile === key}" title="${esc(`${o.tip || ""}Click to list ${count(l) === 1 ? "it" : `all ${count(l)}`}.`)}"><b><i class="f">${money0(v)}</i><i class="s">${k$(v)}</i></b><small>${count(l)}</small></button>`;
    };
    const row = (key, label, cls, l, tone) => `<div class="ipd-dr ${cls}"><button type="button" class="lb" data-tile="${key}:*" aria-pressed="${st.tile === `${key}:*`}">${label}</button>
        ${cols.map(([c]) => `<span class="n">${btn(`${key}:${c}`, l.filter((i) => colOf(i) === c), tone(c))}</span>`).join("")}
        <span class="n t">${money0(sum(l.filter((i) => i.state !== "passed")))}</span></div>`;
    const line = ([k, , label, f]) => {
      const l = S.scoped.filter(f);
      if (!l.length && (k === "ret" || k === "overhead")) return "";
      return row(k, `${label}${k === "crew" ? payrun(S) : ""}`, "", l, (c) => (k === "expense" && c === "over"
        ? { cls: "memo", tip: "The week passed and nothing was spent. Not in the totals. " } : c === "over" ? { cls: "bad" } : c === "none" ? { cls: "warn" } : {}));
    };
    const total = (dir, label) => row(dir, label, `tot ${dir}`, S.scoped.filter((i) => i.state !== "passed" && (i.type === "invoice") === (dir === "in")), () => ({}));
    const cc = D.credits?.customer || [], vc = D.credits?.vendor || [], add = (l) => l.reduce((t, c) => t + c.left, 0);
    root.querySelector("#ipdDue").innerHTML = `
      <div class="ipd-sh"><h2>What's due</h2><span class="ipd-sub">Everything overdue, and what's dated through <b>${md(end)}</b>. Click an amount to list it.</span>
        ${D.refreshing ? `<span class="ipd-sub ipd-fresh" role="status">Updating crew pay and expenses…</span>` : ""}</div>
      <div class="ipd-dt" style="--cols:${cols.length}">
        <div class="ipd-dr h"><span></span>${cols.map(([c]) => `<span class="n">${esc(colLabel(c, end))}</span>`).join("")}<span class="n t">Total</span></div>
        ${ROWS.filter((r) => r[1] === "in").map(line).join("")}${total("in", "Money in")}
        ${ROWS.filter((r) => r[1] === "out").map(line).join("")}${total("out", "Money out")}
      </div>
      <div class="ipd-dn">${S.scoped.some((i) => i.state === "passed") ? `Planned expenses under Overdue: the week passed with nothing spent, so they're not in the totals (as on Cash Flow). ` : ""}${cc.length ? `Customer credits not applied yet: <b>${money0(add(cc))}</b> (${cc.length}). ` : ""}${vc.length ? `Vendor credits not used yet: <b>${money0(add(vc))}</b> (${vc.length}), listed under Bills. ` : ""}${cc.length || vc.length ? "Credits aren't taken off the amounts above." : ""}</div>`;
  }

  // ---------- weeks strip ----------
  function strip(S) {
    const base = S.base, out = (i) => i.type !== "invoice";
    const first = monday(TODAY), last = monday(addD(TODAY, Number(st.range)));
    const weeks = [];
    for (let w = first; w <= last; w = addD(w, 7)) weeks.push(w);
    const late = base.filter(lateOf);
    const col = (w) => { const l = base.filter((i) => i.date && !lateOf(i) && i.date >= w && i.date <= addD(w, 6)); return { w, inv: sum(l.filter((i) => !out(i))), out: sum(l.filter(out)), n: l.length, pay: PAY.find((d) => d >= w && d <= addD(w, 6)) }; };
    const C = weeks.map(col), mx = Math.max(1, ...C.map((c) => Math.max(c.inv, c.out)));
    const h = (v) => (v ? Math.max(3, Math.round((v / mx) * 100)) : 0);
    const outLbl = { money: "Bills & crew pay", crew: "Crew pay", bill: "Bills", expense: "Planned expenses", overhead: "Overhead & payroll" }[st.show] || "Money out";
    const thisW = monday(TODAY);
    root.querySelector("#ipdSub").innerHTML = esc(SHOW.find(([k]) => k === st.show)[1]);
    root.querySelector("#ipdLeg").innerHTML = `<span><i class="b-in"></i>Invoices</span><span><i class="b-out"></i>${outLbl}</span><span><i class="b-pay"></i>Payday</span><span class="hint">Click a week to show only it</span>`;
    root.querySelector("#ipdWeeks").innerHTML = `
        <button type="button" class="ipd-wk ipd-wl" data-wk="late" aria-pressed="${st.week === "late"}" data-tip="${esc(`Overdue, late or no date|In ${money0(sum(late.filter((i) => !out(i))))}|Out ${money0(sum(late.filter(out)))}|${plural(late.length, "line")}`)}">
          <span class="lt">Overdue, late or no date</span><b class="c-bad">${k$(sum(late))}</b><span class="n">${plural(late.length, "line")}</span></button>
        ${C.map((c) => `<button type="button" class="ipd-wk${c.w === thisW ? " now" : ""}" data-wk="${c.w}" aria-pressed="${st.week === c.w}" data-tip="${esc(`Week of ${mdy(c.w)}${c.pay ? ` · payday ${md(c.pay)}` : ""}|Invoices ${money0(c.inv)}|${outLbl} ${money0(c.out)}|${plural(c.n, "line")}`)}">
          <span class="bars"><i class="b-in" style="height:${h(c.inv)}%"></i><i class="b-out" style="height:${h(c.out)}%"></i></span>
          <span class="wd">${c.w === thisW ? "This week" : md(c.w)}${c.pay ? `<i class="pay" title="Payday ${md(c.pay)}"></i>` : ""}</span>
          <span class="am"><span class="c-in">${c.inv ? k$(c.inv) : "–"}</span><span>${c.out ? k$(c.out) : "–"}</span></span></button>`).join("")}`;
  }

  function activeBar(S) {
    const bits = [];
    if (st.tile) bits.push(`<button type="button" class="ipd-af" data-clr="tile">${esc(tileName())} <span aria-hidden="true">×</span></button>`);
    if (st.week) bits.push(`<button type="button" class="ipd-af" data-clr="week">${st.week === "late" ? "Overdue, late or no date" : `Week of ${md(st.week)}`} <span aria-hidden="true">×</span></button>`);
    const el = root.querySelector("#ipdActive");
    if (st.v === "bills") { el.innerHTML = bits.length ? `<span>Showing only</span>${bits.join("")}<button type="button" class="ipd-lnk" data-clr="all">Clear</button>` : ""; return; }
    const n = S.shown.length, jobs = new Set(S.shown.map((i) => i.entity_id)).size;
    const inn = sum(S.shown.filter((i) => i.type === "invoice")), out = sum(S.shown.filter((i) => i.type !== "invoice"));
    el.innerHTML = `${bits.length ? `<span>Showing only</span>${bits.join("")}<button type="button" class="ipd-lnk" data-clr="all">Clear</button><span class="sep"></span>` : ""}
      <span class="tot">${plural(jobs, "job")} · ${plural(n, "line")}${inn ? ` · in <b class="c-in">${money0(inn)}</b>` : ""}${out ? ` · out <b>${money0(out)}</b>` : ""}</span>`;
  }

  // ---------- one line (shared by both views) ----------
  function lineHtml(i, { showJob = false, hl = false } = {}) {
    // 12/11: a crew payment that includes housing says so (labor + housing = what's sent)
    const hz = i.type === "crew" && i.housing > 0.5 ? `labor ${money0(i.labor ?? (i.amount - i.housing))} + housing ${money0(i.housing)}` : null;
    const meta = [showJob ? i.pm : null, i.crew, i.ref ? `Est. ${i.ref}` : null, hz, i.due && i.type === "invoice" ? `due ${md(i.due)}` : null, i.days_late > 0 ? `${plural(i.days_late, "day")} late` : null, i.full > i.amount + 0.5 ? `part of ${money0(i.full)}` : null].filter(Boolean).map((x) => esc(x));
    if (i.url) meta.unshift(`<a href="${esc(i.url)}" target="_blank" rel="noopener" title="Open in QuickBooks">${i.type === "bill" ? "Bill" : "Invoice"}${i.doc ? ` #${esc(i.doc)}` : ""} ↗︎</a>`);
    return `<div class="ipd-ln${hl ? " hl" : ""}${lateOf(i) ? " lt" : ""}" data-type="${i.type}" data-id="${esc(i.id)}">
      <div class="d"><span class="dt">${i.date ? mdy(i.date) : "No date"}</span></div>
      <div class="m">
        <div class="t">${pill(...TYPE[i.type])}${pill(...(STATE[i.state] || STATE.upcoming))}<b>${esc(i.what)}</b><span class="lb">${esc(i.label || "")}</span></div>
        ${showJob ? (i.pid ? `<button type="button" class="jb" data-so="${esc(i.entity_id)}" title="Open its Assignment &amp; schedule">${esc(i.job)}</button>` : `<div class="mt">${esc(i.job)}</div>`) : ""}
        ${meta.length ? `<div class="mt">${meta.join(" · ")}</div>` : ""}
      </div>
      <div class="a ${i.type === "invoice" ? "c-in" : ""}">${i.type === "invoice" ? "+" : "−"}${money0(i.amount)}</div>
    </div>`;
  }

  // ---------- By job ----------
  function cell(list, kind) {
    if (!list.length) return `<span class="no">—</span>`;
    const l = list.slice().sort((a, b) => (a.date || "9999").localeCompare(b.date || "9999"));   // earliest first; overdue dates come first anyway, no date last
    const f = l[0], bad = l.some((i) => isLate(i) && i.state !== "no_date"), undated = l.some((i) => i.state === "no_date");
    const tone = bad ? "c-bad" : undated && !f.date ? "c-warn" : "";
    const more = l.length > 1 ? `+${l.length - 1} more · ${k$(sum(l))}` : "";
    if (kind === "collect" || kind === "bill") {
      const lateN = l.filter((i) => i.state === "late" || i.state === "overdue").length;
      return `<b class="${tone}">${money0(sum(l))}</b><small>${lateN ? `<span class="c-bad">${lateN} late</span> · ` : ""}${f.date ? `${l.length > 1 ? "first " : ""}${f.state === "retainage" ? "retainage " : "due "}${md(f.date)}` : "no date"}</small>`;
    }
    const why = f.state === "overdue" ? (kind === "send" ? "past send date" : "past due") : f.state === "passed" ? "date passed" : f.state === "no_date" ? "no date" : "";
    return `<b class="${tone}">${f.date ? md(f.date) : "No date"} · ${k$(f.amount)}</b><small>${why ? `<span class="${tone}">${why}</span>${more ? " · " : ""}` : ""}${more}</small>`;
  }
  function jobsHtml(S) {
    const match = new Set(S.shown.map((i) => `${i.type}:${i.id}`));
    const jobs = new Map();
    for (const i of S.shown) {
      const g = jobs.get(i.entity_id) || { e: i.entity_id, job: i.job, pm: i.pm, list: [] };
      g.list.push(i); jobs.set(i.entity_id, g);
    }
    if (!jobs.size) return `<div class="card ipd-empty">${st.tile || st.week || st.q || st.pm || st.crew ? "Nothing matches. Clear the search or the filter." : "Nothing in this range."}</div>`;
    const exp = S.shown.some((i) => i.type === "expense" || i.type === "overhead");
    const G = [...jobs.values()].map((g) => {
      g.late = g.list.filter((i) => i.date && lateOf(i));   // jobs with nothing but undated lines sort by date, last
      g.first = g.list.filter((i) => i.date).map((i) => i.date).sort()[0] || "9999";
      g.crews = [...new Set(g.list.map((i) => i.crew).filter(Boolean))];
      return g;
    }).sort((a, b) => (b.late.length > 0) - (a.late.length > 0) || (st.tile || st.week ? 0 : sum(b.late) - sum(a.late)) || a.first.localeCompare(b.first) || a.job.localeCompare(b.job));
    const auto = G.length <= 3;
    const allBase = new Map();
    for (const i of S.base) (allBase.get(i.entity_id) || allBase.set(i.entity_id, []).get(i.entity_id)).push(i);
    let h = `<div class="card ipd-jobs${exp ? " exp" : ""}"><div class="ipd-jh"><span>Job</span><span>Invoices to send</span><span>Payments due</span><span>Bills</span><span>Crew pay</span>${exp ? "<span>Expenses, overhead</span>" : ""}<span class="r">In · Out</span></div>`;
    for (const g of G) {
      const open = auto || st.open.has(g.e);
      const inv = g.list.filter(isSend), col = g.list.filter(isCollect), crew = g.list.filter((i) => i.type === "crew"), bl = g.list.filter((i) => i.type === "bill"), ex = g.list.filter((i) => i.type === "expense" || i.type === "overhead");
      const inn = sum(g.list.filter((i) => i.type === "invoice")), out = sum(g.list.filter((i) => i.type !== "invoice"));
      const flags = [];
      const n = (f) => g.list.filter(f).length;
      if (n(has.overdue)) flags.push(pill(`${n(has.overdue)} to send overdue`, "bad"));
      if (n(has.late)) flags.push(pill(`${n(has.late)} payment${n(has.late) === 1 ? "" : "s"} late`, "bad"));
      if (n(has.billlate)) flags.push(pill(`${plural(n(has.billlate), "bill")} past due`, "bad"));
      if (n(has.crewlate)) flags.push(pill(`${n(has.crewlate)} crew past due`, "bad"));
      if (n(has.nodate)) flags.push(pill(`${n(has.nodate)} no date`, "warn"));
      h += `<div class="ipd-job${open ? " open" : ""}" data-e="${esc(g.e)}">
        <button type="button" class="ipd-jr" data-toggle="${esc(g.e)}" aria-expanded="${open}">
          <span class="nm"><span class="tw" aria-hidden="true">${open ? "▾" : "▸"}</span><span class="nmi"><b>${esc(g.job)}</b><small>${esc(g.e === "none" ? "Bills and overhead that aren't for a job" : [g.pm || "No PM", g.crews.join(", ")].filter(Boolean).join(" · "))}</small>${flags.length ? `<span class="fl">${flags.join("")}</span>` : ""}</span></span>
          <span class="cl" data-l="Invoices to send">${cell(inv, "send")}</span>
          <span class="cl" data-l="Payments due">${cell(col, "collect")}</span>
          <span class="cl" data-l="Bills">${cell(bl, "bill")}</span>
          <span class="cl" data-l="Crew pay">${cell(crew, "crew")}</span>
          ${exp ? `<span class="cl" data-l="Expenses, overhead">${ex.length ? `<b>${k$(sum(ex))}</b><small>${plural(ex.length, "line")}${ex.some((i) => i.date) ? ` · from ${md(ex.map((i) => i.date).filter(Boolean).sort()[0])}` : " · no date"}</small>` : `<span class="no">—</span>`}</span>` : ""}
          <span class="cl r" data-l="In · Out"><b class="c-in">${inn ? `+${k$(inn)}` : "–"}</b><small>${out ? `−${k$(out)}` : "–"}</small></span>
        </button>
        ${open ? detailHtml(g, allBase.get(g.e) || [], match) : ""}
      </div>`;
    }
    return h + `</div>`;
  }
  function detailHtml(g, baseLines, match) {
    // every line of the job (what Show / past leave), plus any tile line Show would hide
    const seen = new Set(baseLines.map((i) => `${i.type}:${i.id}`));
    const all = baseLines.concat(g.list.filter((i) => !seen.has(`${i.type}:${i.id}`)));
    const filt = !!(st.tile || st.week);
    all.sort((a, b) => (lateOf(b) - lateOf(a)) || (a.date || "9999").localeCompare(b.date || "9999") || a.type.localeCompare(b.type));
    return `<div class="ipd-x">
      <div class="ipd-xa">${g.list.some((i) => i.pid) ? `<button type="button" class="pd-btn" data-so="${esc(g.e)}" title="The job's work dates, PM, crew and schedules: the same editors as Project Setup">Assignment &amp; schedule</button>` : ""}
        <span class="ipd-xs">${plural(all.length, "line")}${filt ? ` · ${plural(g.list.length, "match")} highlighted` : ""}${g.list.some((i) => i.pid) ? " · read only: change dates in Assignment &amp; schedule, with the whole schedule in view" : ""}</span></div>
      <div class="ipd-lines">${all.map((i) => lineHtml(i, { hl: filt && match.has(`${i.type}:${i.id}`) })).join("")}</div>
    </div>`;
  }

  // ---------- By week ----------
  function weekHtml(S) {
    const rows = S.shown;
    if (!rows.length) return `<div class="card ipd-empty">${st.tile || st.week || st.q || st.pm || st.crew ? "Nothing matches. Clear the search or the filter." : "Nothing in this range."}</div>`;
    const late = rows.filter(lateOf).sort((a, b) => (a.date || "9999").localeCompare(b.date || "9999"));
    const groups = [];
    if (late.length) groups.push(["Overdue, late or no date", late, true]);
    const byWeek = {};
    for (const i of rows) if (!lateOf(i)) (byWeek[monday(i.date)] ||= []).push(i);
    for (const w of Object.keys(byWeek).sort()) groups.push([`Week of ${mdy(w)}${w === monday(TODAY) ? " (this week)" : ""}`, byWeek[w].sort((a, b) => a.date.localeCompare(b.date) || a.job.localeCompare(b.job)), false]);
    return groups.map(([title, list, bad]) => {
      const inn = sum(list.filter((i) => i.type === "invoice")), out = sum(list.filter((i) => i.type !== "invoice"));
      return `<section class="card ipd-sec${bad ? " bad" : ""}"><div class="ipd-sech"><b>${esc(title)}</b>
        <span>${inn ? `In <b class="c-in">${money0(inn)}</b>` : ""}${inn && out ? " · " : ""}${out ? `Out <b>${money0(out)}</b>` : ""} · ${plural(list.length, "item")}</span></div>
        <div class="ipd-lines">${list.slice(0, 400).map((i) => lineHtml(i, { showJob: true })).join("")}</div>
        ${list.length > 400 ? `<div class="ipd-more">${list.length - 400} more: narrow the filters.</div>` : ""}</section>`;
    }).join("");
  }

  // ---------- Bills: one row per open QuickBooks bill ----------
  function billRows() {
    const q = st.q.trim().toLowerCase();
    const c = st.tile.startsWith("bill:") ? st.tile.split(":")[1] : "*";
    return D.bills.filter((b) => (!st.pm || (b.pm || "").split(", ").includes(st.pm))
      && (c === "*" || colOf({ ...b, date: b.due || b.date }) === c)
      && (!q || `${b.vendor} ${b.doc || ""} ${b.category || ""} ${b.crew_name || ""} ${b.jobs.map((j) => j.name || "overhead").join(" ")}`.toLowerCase().includes(q)));
  }
  const left = (l) => l.reduce((t, b) => t + b.left, 0);
  const DUE = [["Past due", (d) => d < TODAY], ["Due in the next 7 days", (d) => d <= addD(TODAY, 7)], ["Due in 8 to 30 days", (d) => d <= addD(TODAY, 30)], ["Later", () => true], ["No date", () => true]];
  function billsHtml() {
    const rows = billRows(), q = st.q.trim().toLowerCase();
    const vc = (D.credits?.vendor || []).filter((c) => !q || `${c.who} ${c.doc || ""}`.toLowerCase().includes(q));
    if (!rows.length) return `<div class="card ipd-empty">${st.tile || st.q || st.pm ? "No open bill matches. Clear the search or the filter." : "No open bills in QuickBooks."}</div>`;
    const G = new Map();
    const add = (k, b, amt) => { const g = G.get(k) || { k, rows: [], amt: 0 }; g.rows.push({ b, amt }); g.amt += amt; G.set(k, g); };
    for (const b of rows) {
      const d = b.due || b.date;
      if (st.bg === "due") add(d ? DUE.find(([, f]) => f(d))[0] : "No date", b, b.left);
      else if (st.bg === "vendor") add(b.vendor, b, b.left);
      else for (const j of b.jobs) add(j.name || "Overhead (no job)", b, j.amount);
    }
    const order = DUE.map(([k]) => k);
    const list = [...G.values()].sort(st.bg === "due" ? (a, b) => order.indexOf(a.k) - order.indexOf(b.k) : (a, b) => b.amt - a.amt);
    const lateL = rows.filter((b) => b.state === "overdue");
    const job = (j) => (j.pid && j.project ? `<button type="button" class="jb" data-so="${esc(j.id)}" title="Open its Assignment &amp; schedule">${esc(j.name)}</button>` : `<span>${esc(j.name || "Overhead (no job)")}</span>`);
    const jobsCell = (b) => (st.bg === "job" ? (b.jobs.length > 1 ? `<small>one of ${b.jobs.length} jobs on this bill</small>` : "")
      : b.jobs.slice(0, 3).map((j) => `<div>${job(j)}${b.jobs.length > 1 ? ` <small>${money0(j.amount)}</small>` : ""}</div>`).join("") + (b.jobs.length > 3 ? `<small>and ${b.jobs.length - 3} more</small>` : ""));
    const tr = ({ b, amt }) => `<tr>
        <td><b>${esc(b.vendor)}</b><small>${b.crew ? pill("Crew bill", "warn", "The crew payment this bill covers isn't listed again under Crew pay.") : esc(b.category || "")}${b.crew && b.crew_name && b.crew_name !== b.vendor ? ` ${esc(b.crew_name)}` : ""}</small></td>
        <td><a href="${esc(b.url)}" target="_blank" rel="noopener" title="Open in QuickBooks">${b.doc ? esc(b.doc) : "No number"} ↗︎</a><small>${b.date ? mdy(b.date) : ""}</small></td>
        <td class="jobs">${jobsCell(b)}</td>
        <td>${b.due ? `<span class="dw">Due </span>${mdy(b.due)}` : "No due date"}${b.days_late > 0 ? `<small class="c-bad">${plural(b.days_late, "day")} overdue</small>` : ""}</td>
        <td>${b.cash === "past_due" ? "Past due" : b.cash ? `Week ending ${md(b.cash)}` : `<span class="c-warn">Not on it (no date)</span>`}</td>
        <td class="r"><b>${money0(amt)}</b>${b.total > b.left + 0.5 ? `<small>of ${money0(b.total)}</small>` : amt < b.left - 0.5 ? `<small>of a ${money0(b.left)} bill</small>` : ""}</td></tr>`;
    return `<div class="ipd-btot"><b>${money0(left(rows))}</b> left on ${plural(rows.length, "open bill")}${lateL.length ? ` · <b class="bad">${money0(left(lateL))}</b> past due (${lateL.length})` : ""}. Bills are paid in QuickBooks: click a number to open it. A paid bill leaves this list after the next sync.</div>
      ${list.map((g) => `<section class="card ipd-sec ipd-bills${g.k === "Past due" ? " bad" : ""}"><div class="ipd-sech"><b>${esc(g.k)}</b><span><b>${money0(g.amt)}</b> · ${plural(g.rows.length, "bill")}</span></div>
        <div class="ipd-bw"><table><thead><tr><th>Vendor</th><th>Bill</th><th>${st.bg === "job" ? "" : "Job"}</th><th>Due</th><th>In Cash Flow</th><th class="r">Left to pay</th></tr></thead><tbody>${g.rows.map(tr).join("")}</tbody></table></div></section>`).join("")}
      ${vc.length && !st.tile && !st.pm ? `<section class="card ipd-sec ipd-bills"><div class="ipd-sech"><b>Vendor credits not used yet</b><span><b>${money0(vc.reduce((t, c) => t + c.left, 0))}</b> · apply them in QuickBooks when you pay the vendor</span></div>
        <div class="ipd-vc">${vc.map((c) => `<a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.who || "Vendor")} <small>${esc(c.doc || "")} · ${mdy(c.date)}</small> <b>${money0(c.left)}</b></a>`).join("")}</div></section>` : ""}`;
  }
  function billsCsv() {
    const cell = (v) => { let s = String(v ?? ""); if (/^[=+@\t]/.test(s) || /^-\D/.test(s)) s = `'${s}`; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const out = [["Vendor", "Bill #", "Bill date", "Due", "Days overdue", "Jobs", "For", "Bill total", "Left to pay", "In Cash Flow"]]
      .concat(billRows().map((b) => [b.vendor, b.doc, b.date, b.due, b.days_late || "", b.jobs.map((j) => j.name || "Overhead (no job)").join("; "), b.crew ? "Crew labor" : b.category, b.total, b.left, b.cash === "past_due" ? "Past due" : b.cash ? `Week ending ${b.cash}` : ""]));
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["\ufeff" + out.map((r) => r.map(cell).join(",")).join("\r\n")], { type: "text/csv" }));
    a.download = `open-bills-${TODAY}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  // ---------- render ----------
  function renderBody() {
    remember();
    const S = sets();
    due(S);
    if (st.v !== "bills") strip(S);
    activeBar(S);
    const vn = (k, t) => { const el = root.querySelector(`[data-vn="${k}"]`); if (el) el.textContent = t; };
    vn("jobs", ` ${new Set(S.shown.map((i) => i.entity_id)).size}`); vn("week", ` ${S.shown.length}`); vn("bills", ` ${billRows().length}`);
    const body = root.querySelector("#ipdBody");
    body.innerHTML = st.v === "bills" ? billsHtml() : st.v === "week" ? weekHtml(S) : jobsHtml(S);
  }
  function render() { frame(); renderBody(); }

  // ---------- events (delegated once) ----------
  on(root, "click", (ev) => {
    const t = ev.target;
    const v = t.closest("[data-v]");
    if (v) { if (st.v !== v.dataset.v) { st.v = v.dataset.v; if (st.v === "bills" && !st.tile.startsWith("bill:")) st.tile = ""; render(); } return; }
    const tl = t.closest("[data-tile]");
    if (tl) {   // a bill amount opens the bills; anything else needs a list that has it
      st.tile = st.tile === tl.dataset.tile ? "" : tl.dataset.tile;
      const nv = !st.tile ? st.v : st.tile.startsWith("bill:") ? "bills" : st.v === "bills" ? "jobs" : st.v;
      if (nv !== st.v) { st.v = nv; render(); } else renderBody();
      return;
    }
    const bg = t.closest("[data-bg]");
    if (bg) { st.bg = bg.dataset.bg; render(); return; }
    if (t.closest("#ipdCsv")) { billsCsv(); return; }
    const wk = t.closest("[data-wk]");
    if (wk) { st.week = st.week === wk.dataset.wk ? "" : wk.dataset.wk; renderBody(); return; }
    const clr = t.closest("[data-clr]");
    if (clr) { const k = clr.dataset.clr; if (k === "all" || k === "tile") st.tile = ""; if (k === "all" || k === "week") st.week = ""; renderBody(); return; }
    const so = t.closest("[data-so]");
    if (so) {
      const e = so.dataset.so, it = D.items.find((i) => i.entity_id === e);
      openSetupOverlay({ qboId: e, name: it?.job || so.textContent.trim(), onClose: (changed) => { if (changed) reload(); } });
      return;
    }
    const tg = t.closest("[data-toggle]");
    if (tg) { const e = tg.dataset.toggle; st.open.has(e) ? st.open.delete(e) : st.open.add(e); renderBody(); }
  });
  on(root, "change", (ev) => {
    const t = ev.target;
    if (t.id === "ipdPm") { st.pm = t.value; renderBody(); return; }
    if (t.id === "ipdCrew") { st.crew = t.value; renderBody(); return; }
    if (t.id === "ipdShow") { st.show = t.value; renderBody(); return; }
    if (t.id === "ipdPast") { st.past = t.checked; renderBody(); return; }
    if (t.id === "ipdRange") { st.range = t.value; if (st.week && st.week !== "late" && st.week > addD(TODAY, Number(st.range))) st.week = ""; reload(); return; }
  });
  on(root, "input", (ev) => { if (ev.target.id === "ipdQ") { st.q = ev.target.value; renderBody(); } });

  // chart tooltips (data-tip="Title|line|line")
  let tip = document.getElementById("ipdTip");
  if (!tip) { tip = document.createElement("div"); tip.id = "ipdTip"; tip.className = "ipd-tip"; document.body.appendChild(tip); }
  ac.signal.addEventListener("abort", () => tip.remove());
  on(root, "mousemove", (e) => {
    const t = e.target.closest("[data-tip]");
    if (!t) { tip.style.display = "none"; return; }
    const p = t.dataset.tip.split("|");
    tip.innerHTML = `<b>${esc(p[0])}</b>` + p.slice(1).map((x) => "<br>" + esc(x)).join("");
    tip.style.display = "block";
    const w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = Math.min(innerWidth - w - 8, e.clientX + 14) + "px";
    tip.style.top = (e.clientY + h + 20 > innerHeight ? e.clientY - h - 10 : e.clientY + 14) + "px";
  });
  on(root, "mouseleave", () => { tip.style.display = "none"; });

  async function reload() {
    const body = root.querySelector("#ipdBody");
    if (body) body.innerHTML = `<div class="card ipd-empty">Loading…</div>`;
    st.tries = 0;
    try { await load(); render(); again(); }
    catch (e) { root.innerHTML = `<div class="card p-6 text-sm text-rose-700">Couldn't load the schedules: ${esc(e?.message || String(e))}</div>`; }
  }

  // Crew pay or expenses are being rebuilt in the background: ask again until they're in.
  function again() {
    if (!D.refreshing || st.tries >= 8) return;
    st.tries += 1;
    setTimeout(async () => {
      if (ac.signal.aborted) return;
      try { await load(); } catch (_) { return; }
      if (ac.signal.aborted) return;
      const f = document.activeElement?.id === "ipdQ" ? document.activeElement.selectionStart : null;
      render();
      if (f != null) { const q = root.querySelector("#ipdQ"); q.focus(); try { q.setSelectionRange(f, f); } catch (_) { /* search box */ } }
      again();
    }, 7000);
  }

  await reload();
}
