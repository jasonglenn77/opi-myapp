// Invoice & Pay Dates (redesigned 12/5, lean like Contractor Payments): every
// invoice to send, payment to collect, crew payment and planned expense across
// all projects (backend/app/paydates/routes.py).
//
//   Tiles        what needs doing: invoices to send in the next 14 days, invoices
//                overdue to send, payments late, crew pay on the next pay run,
//                crew pay past due, lines with no date. Click one to show only those.
//   Weeks        money in (invoices) against money out (crew pay, and planned
//                expenses when shown) per week; click a week to show only it.
//   By job       one row per job (next invoice, payments due, next crew pay, in
//                and out); click a job to open its lines and edit them in place.
//   By week      the same lines by week, overdue / late / undated first.
//   QuickBooks bills  bills, card charges, checks and credits booked to each job
//                (GET /money/bills), by week or by job.
//
// Dates and reasons are saved exactly as before: each schedule's own endpoint
// (PATCH /invoices/milestone, /payments/installment, /expenses/expense-installment
// with { invoice_date | pay_date | week_of }) and POST /pay-dates/{type}/{id}/reason,
// so the project's Billing tab, the forecast and the change alerts all agree.
// Overdue rows stay listed whatever the date range. "Today" is the office's day
// (America/Chicago, GET /pay-dates/paydays, which also gives the crew paydays).
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import { money0, projectLink } from "../utils/ui.js";
import { toast } from "../utils/help.js";
import { openProjectDrawer } from "../utils/project-drawer.js";

const SHOW = [["money", "Invoices & crew pay"], ["invoice", "Invoices"], ["crew", "Crew pay"], ["expense", "Planned expenses"], ["all", "Everything"]];
const RANGES = [["14", "Next 2 weeks"], ["30", "Next 30 days"], ["90", "Next 90 days"], ["180", "Next 6 months"]];
const BILL_WEEKS = [["4", "Last 4 weeks"], ["8", "Last 8 weeks"], ["13", "Last 13 weeks"], ["26", "Last 6 months"]];
const VIEWS = [["jobs", "By job"], ["week", "By week"], ["bills", "QuickBooks bills"]];
const STATE = {
  overdue: ["Overdue", "bad"], late: ["Late", "bad"], no_date: ["No date", "warn"], waiting: ["Waiting on payment", "info"],
  upcoming: ["Upcoming", "quiet"], retainage: ["Retainage", "quiet"], past: ["Past week", "quiet"],
};
const TYPE = { invoice: ["Invoice", "info"], crew: ["Crew pay", "warn"], expense: ["Expense", "quiet"] };
const BILL_TYPE = { Bill: "info", Card: "quiet", Check: "quiet", "Card refund": "good", "Vendor credit": "good" };
const ENDPOINT = {
  invoice: (id) => `/invoices/milestone/${id}`, crew: (id) => `/payments/installment/${id}`, expense: (id) => `/expenses/expense-installment/${id}`,
};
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
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const isLate = (i) => LATE.includes(i.state);
const isSend = (i) => i.type === "invoice" && i.what === "Send invoice";
const isCollect = (i) => i.type === "invoice" && !isSend(i);

export async function payDatesPage(routeFn) {
  let saved = {};
  try { saved = JSON.parse(sessionStorage.getItem(KEY) || "{}"); } catch (_) { saved = {}; }
  // (older saved shape: tab = money|invoice|crew|expense|bills, group = week|job)
  const st = {
    v: saved.v || (saved.tab === "bills" ? "bills" : saved.group === "week" ? "week" : "jobs"),
    show: saved.show || (["money", "invoice", "crew", "expense"].includes(saved.tab) ? saved.tab : "money"),
    range: saved.range || "30", past: !!saved.past, billWeeks: saved.billWeeks || "8", billGroup: saved.billGroup || "week",
    pm: "", crew: "", q: "", tile: "", week: "", open: new Set(), bills: null,
  };
  const remember = () => { try { sessionStorage.setItem(KEY, JSON.stringify({ v: st.v, show: st.show, range: st.range, past: st.past, billWeeks: st.billWeeks, billGroup: st.billGroup })); } catch (_) { /* private mode */ } };

  setShell({
    title: "Invoice & Pay Dates",
    subtitle: "Every invoice to send, payment to collect, crew payment and planned expense, across all projects. Change a date here and the project's schedule changes with it.",
    bodyHtml: `<div id="ipd" class="ipd"><div class="card p-6 text-sm text-black/45">Loading every schedule…</div></div>`,
    routeFn,
  });
  const root = document.getElementById("ipd");
  const ac = new AbortController();
  const on = (t, ev, fn) => t.addEventListener(ev, fn, { signal: ac.signal });
  on(window, "hashchange", () => { if (location.hash !== "#/pay-dates") ac.abort(); });

  let D = null, PAY = null, TODAY = null;

  async function load() {
    const days = await api("/pay-dates/paydays").catch(() => null);
    PAY = days?.next || [];
    TODAY = days?.today || iso(new Date());
    const start = addD(TODAY, -14), end = addD(TODAY, Number(st.range));
    D = await api(`/pay-dates?start=${start}&end=${end}`);
    if (!days) TODAY = D.today;
  }
  async function loadBills() {
    st.bills = null;
    if (st.v === "bills") renderBody();
    try { st.bills = await api(`/money/bills?weeks=${st.billWeeks}`); }
    catch (e) { st.bills = { error: e?.message || String(e), rows: [], projects: {} }; }
    if (st.v === "bills") renderBody();
  }

  // ---------- filters ----------
  const nextPay = () => PAY.find((d) => d >= TODAY) || null;
  const who = (i, q) => (!st.pm || (i.pm || "").split(", ").includes(st.pm))
    && (!st.crew || i.crew === st.crew)
    && (!q || `${i.job} ${i.label} ${i.what} ${i.crew || ""} ${i.ref || ""} ${i.reason || ""}`.toLowerCase().includes(q));
  const typeOk = (i) => (st.show === "all" ? true : st.show === "money" ? i.type !== "expense" : i.type === st.show);
  const pastOk = (i) => st.past || !i.date || i.date >= TODAY || isLate(i) || i.state === "waiting" || i.state === "retainage";
  const TILES = {
    send14: (i) => isSend(i) && i.state === "upcoming" && i.date >= TODAY && i.date <= addD(TODAY, 14),
    overdue: (i) => isSend(i) && i.state === "overdue",
    late: (i) => isCollect(i) && i.state === "late",
    crewrun: (i) => { const np = nextPay(); return i.type === "crew" && i.state === "upcoming" && i.date >= TODAY && (np ? i.date <= np : i.date <= addD(TODAY, 14)); },
    crewlate: (i) => i.type === "crew" && i.state === "overdue",
    nodate: (i) => i.type !== "expense" && i.state === "no_date",
  };
  const lateOf = (i) => i.date == null || (isLate(i) && i.date < TODAY);
  const inWeek = (i) => !st.week || (st.week === "late" ? lateOf(i) : i.date && !lateOf(i) && i.date >= st.week && i.date <= addD(st.week, 6));
  // base = what the type / past / PM / crew / search filters leave; shown = base narrowed by a tile or a week
  function sets() {
    const q = st.q.trim().toLowerCase();
    const scoped = D.items.filter((i) => who(i, q));
    const base = scoped.filter((i) => typeOk(i) && pastOk(i));
    const shown = (st.tile ? scoped.filter(TILES[st.tile]) : base).filter(inWeek);
    return { scoped, base, shown };
  }

  // ---------- frame ----------
  function frame() {
    const items = D.items;
    const pms = [...new Set(items.flatMap((i) => (i.pm || "").split(", ").filter(Boolean)))].sort();
    const crews = [...new Set(items.map((i) => i.crew).filter(Boolean))].sort();
    if (st.pm && !pms.includes(st.pm)) st.pm = "";
    if (st.crew && !crews.includes(st.crew)) st.crew = "";
    const bills = st.v === "bills";
    root.innerHTML = `
      <div class="ipd-tiles" id="ipdTiles" role="group" aria-label="Show only"></div>
      <div class="card ipd-strip" id="ipdStrip"${bills ? " hidden" : ""}>
        <div class="ipd-sh"><h2>Week by week</h2><span class="ipd-sub" id="ipdSub"></span>
          <span class="ipd-sctl">
            <select id="ipdRange" class="input ipd-sel" aria-label="Date range">${RANGES.map(([k, l]) => `<option value="${k}"${k === st.range ? " selected" : ""}>${l}</option>`).join("")}</select>
            <label class="ipd-chk" title="Also show lines dated in the last two weeks that are done or not late (mostly planned expenses)"><input type="checkbox" id="ipdPast"${st.past ? " checked" : ""}> Show past weeks</label>
          </span></div>
        <div class="ipd-weeks" id="ipdWeeks"></div>
        <div class="ipd-leg" id="ipdLeg"></div>
      </div>
      <div class="ipd-tb" id="ipdTb">
        <div class="tabs" role="tablist" aria-label="View">${VIEWS.map(([k, l]) => `<button type="button" role="tab" class="tab" data-v="${k}" aria-selected="${st.v === k}">${l}<span class="tab-n" data-vn="${k}"></span></button>`).join("")}</div>
        <input id="ipdQ" class="input ipd-q" type="search" placeholder="${bills ? "Search job, vendor, bill #" : "Search job, crew, estimate #"}" value="${esc(st.q)}" aria-label="Search">
        <select id="ipdPm" class="input ipd-sel" aria-label="PM"><option value="">All PMs</option>${pms.map((p) => `<option${p === st.pm ? " selected" : ""}>${esc(p)}</option>`).join("")}</select>
        ${bills ? `
          <select id="ipdBillWeeks" class="input ipd-sel" aria-label="Weeks">${BILL_WEEKS.map(([k, l]) => `<option value="${k}"${k === st.billWeeks ? " selected" : ""}>${l}</option>`).join("")}</select>
          <div class="tabs" role="tablist" aria-label="Group by">${[["week", "By week"], ["job", "By job"]].map(([k, l]) => `<button type="button" role="tab" class="tab" data-bg="${k}" aria-selected="${st.billGroup === k}">${l}</button>`).join("")}</div>`
        : `
          <select id="ipdCrew" class="input ipd-sel" aria-label="Crew"><option value="">All crews</option>${crews.map((c) => `<option${c === st.crew ? " selected" : ""}>${esc(c)}</option>`).join("")}</select>
          <select id="ipdShow" class="input ipd-sel" aria-label="Show">${SHOW.map(([k, l]) => `<option value="${k}"${k === st.show ? " selected" : ""}>${l}</option>`).join("")}</select>`}
      </div>
      <div class="ipd-active" id="ipdActive"></div>
      <div id="ipdBody"></div>`;
  }

  // ---------- tiles ----------
  function tiles(S) {
    const np = nextPay();
    const list = (k) => S.scoped.filter(TILES[k]);
    const T = [
      ["send14", "To send, next 14 days", "send", (l) => `${plural(l.length, "invoice")} to send by ${md(addD(TODAY, 14))}`],
      ["overdue", "Invoices overdue to send", "bad", (l) => `${plural(l.length, "invoice")} past their planned date`],
      ["late", "Payments late", "bad", (l) => `${plural(l.length, "sent invoice")} past due`],
      ["crewrun", np ? `Crew pay, ${wmd(np)}` : "Crew pay, next 2 weeks", "crew", (l) => {
        const after = PAY.find((d) => d > (np || TODAY));
        const then = after ? sum(S.scoped.filter((i) => i.type === "crew" && i.state === "upcoming" && i.date > np && i.date <= after)) : 0;
        return `${plural(l.length, "payment")} due by the next pay run${then ? ` · then ${k$(then)} ${md(after)}` : ""}`;
      }],
      ["crewlate", "Crew pay past due", "bad", (l) => `${plural(l.length, "payment")} not covered by a QuickBooks bill`],
      ["nodate", "No date", "warn", (l) => `${l.length} ${l.length === 1 ? "invoice or crew payment" : "invoices or crew payments"} with no date`],
    ];
    root.querySelector("#ipdTiles").innerHTML = T.map(([k, label, tone, cap]) => {
      const l = list(k), v = sum(l);
      return `<button type="button" class="card ipd-tile h-${tone}" data-tile="${k}" aria-pressed="${st.tile === k}" title="Show only these">
        <span class="k">${esc(label)}</span><span class="v${l.length && ["bad", "warn"].includes(tone) ? ` c-${tone}` : ""}">${money0(v)}</span><span class="c">${esc(cap(l))}</span></button>`;
    }).join("");
  }

  // ---------- weeks strip ----------
  function strip(S) {
    const base = S.base, out = (i) => i.type !== "invoice";
    const soon = addD(TODAY, 14), win = (i) => i.date && i.date >= TODAY && i.date <= soon;
    const in14 = sum(S.scoped.filter((i) => i.type === "invoice" && win(i))), out14 = sum(S.scoped.filter((i) => i.type !== "invoice" && win(i)));
    const first = monday(st.past ? addD(TODAY, -14) : TODAY), last = monday(addD(TODAY, Number(st.range)));
    const weeks = [];
    for (let w = first; w <= last; w = addD(w, 7)) weeks.push(w);
    const late = base.filter(lateOf);
    const col = (w) => { const l = base.filter((i) => i.date && !lateOf(i) && i.date >= w && i.date <= addD(w, 6)); return { w, inv: sum(l.filter((i) => !out(i))), out: sum(l.filter(out)), n: l.length, pay: PAY.find((d) => d >= w && d <= addD(w, 6)) }; };
    const C = weeks.map(col), mx = Math.max(1, ...C.map((c) => Math.max(c.inv, c.out)));
    const h = (v) => (v ? Math.max(3, Math.round((v / mx) * 100)) : 0);
    const outLbl = st.show === "all" || st.show === "expense" ? "Crew pay & expenses" : "Crew pay";
    const thisW = monday(TODAY);
    root.querySelector("#ipdSub").innerHTML = `Coming in, 2 weeks <b class="c-in">${money0(in14)}</b> · Going out, 2 weeks <b>${money0(out14)}</b>`;
    root.querySelector("#ipdLeg").innerHTML = `<span><i class="b-in"></i>Invoices</span><span><i class="b-out"></i>${outLbl}</span><span><i class="b-pay"></i>Payday</span><span class="hint">Click a week to show only it</span>`;
    root.querySelector("#ipdWeeks").innerHTML = `
        <button type="button" class="ipd-wk ipd-wl" data-wk="late" aria-pressed="${st.week === "late"}" data-tip="${esc(`Overdue, late or no date|In ${money0(sum(late.filter((i) => !out(i))))}|Out ${money0(sum(late.filter(out)))}|${plural(late.length, "line")}`)}">
          <span class="lt">Overdue, late or no date</span><b class="c-bad">${k$(sum(late))}</b><span class="n">${plural(late.length, "line")}</span></button>
        ${C.map((c) => `<button type="button" class="ipd-wk${c.w === thisW ? " now" : ""}${c.w < thisW ? " past" : ""}" data-wk="${c.w}" aria-pressed="${st.week === c.w}" data-tip="${esc(`Week of ${mdy(c.w)}${c.pay ? ` · payday ${md(c.pay)}` : ""}|Invoices ${money0(c.inv)}|${outLbl} ${money0(c.out)}|${plural(c.n, "line")}`)}">
          <span class="bars"><i class="b-in" style="height:${h(c.inv)}%"></i><i class="b-out" style="height:${h(c.out)}%"></i></span>
          <span class="wd">${c.w === thisW ? "This week" : md(c.w)}${c.pay ? `<i class="pay" title="Payday ${md(c.pay)}"></i>` : ""}</span>
          <span class="am"><span class="c-in">${c.inv ? k$(c.inv) : "–"}</span><span>${c.out ? k$(c.out) : "–"}</span></span></button>`).join("")}`;
  }

  function activeBar(S) {
    const bits = [];
    const tl = { send14: "To send, next 14 days", overdue: "Invoices overdue to send", late: "Payments late", crewrun: "Crew pay, next run", crewlate: "Crew pay past due", nodate: "No date" };
    if (st.tile) bits.push(`<button type="button" class="ipd-af" data-clr="tile">${esc(tl[st.tile])} <span aria-hidden="true">×</span></button>`);
    if (st.week) bits.push(`<button type="button" class="ipd-af" data-clr="week">${st.week === "late" ? "Overdue, late or no date" : `Week of ${md(st.week)}`} <span aria-hidden="true">×</span></button>`);
    const el = root.querySelector("#ipdActive");
    if (st.v === "bills") { el.innerHTML = ""; return; }
    const n = S.shown.length, jobs = new Set(S.shown.map((i) => i.entity_id)).size;
    const inn = sum(S.shown.filter((i) => i.type === "invoice")), out = sum(S.shown.filter((i) => i.type !== "invoice"));
    el.innerHTML = `${bits.length ? `<span>Showing only</span>${bits.join("")}<button type="button" class="ipd-lnk" data-clr="all">Clear</button><span class="sep"></span>` : ""}
      <span class="tot">${plural(jobs, "job")} · ${plural(n, "line")}${inn ? ` · in <b class="c-in">${money0(inn)}</b>` : ""}${out ? ` · out <b>${money0(out)}</b>` : ""}</span>
      ${st.tile ? `<span class="hint">A tile shows its lines whatever “Show” says.</span>` : ""}`;
  }

  // ---------- one line (shared by both views) ----------
  function lineHtml(i, { showJob = false, hl = false } = {}) {
    const meta = [showJob ? i.pm : null, i.crew, i.ref ? `Est. ${i.ref}` : null, i.due && i.type === "invoice" ? `due ${md(i.due)}` : null].filter(Boolean).join(" · ");
    return `<div class="ipd-ln${hl ? " hl" : ""}${lateOf(i) ? " lt" : ""}" data-type="${i.type}" data-id="${i.id}">
      <div class="d">${i.editable
        ? `<input type="date" class="ipd-date" value="${i.date || ""}" data-field="${i.field}" aria-label="${esc(`${i.what} date`)}">`
        : `<span class="dt" title="${esc(i.type === "invoice" ? "In QuickBooks: the expected payment date (edit it on the project's Billing tab)" : "")}">${i.date ? mdy(i.date) : "—"}</span>`}</div>
      <div class="m">
        <div class="t">${pill(...TYPE[i.type])}${pill(...(STATE[i.state] || STATE.upcoming))}<b>${esc(i.what)}</b><span class="lb">${esc(i.label || "")}</span></div>
        ${showJob ? `<a class="jb" href="${projectLink(i.entity_id, "billing")}">${esc(i.job)}</a>` : ""}
        ${meta ? `<div class="mt">${esc(meta)}</div>` : ""}
      </div>
      <div class="a ${i.type === "invoice" ? "c-in" : ""}">${i.type === "invoice" ? "+" : "−"}${money0(i.amount)}</div>
      <input type="text" class="ipd-reason" maxlength="500" value="${esc(i.reason || "")}" placeholder="Reason…" aria-label="Reason" title="${esc(i.reason_by ? `Reason by ${i.reason_by}` : "Why this line is where it is. Saves when you leave the box.")}">
    </div>`;
  }

  // ---------- By job ----------
  function cell(list, kind) {
    if (!list.length) return `<span class="no">—</span>`;
    const l = list.slice().sort((a, b) => (a.date || "9999").localeCompare(b.date || "9999"));   // earliest first; overdue dates come first anyway, no date last
    const f = l[0], bad = l.some((i) => isLate(i) && i.state !== "no_date"), undated = l.some((i) => i.state === "no_date");
    const tone = bad ? "c-bad" : undated && !f.date ? "c-warn" : "";
    const more = l.length > 1 ? `+${l.length - 1} more · ${k$(sum(l))}` : "";
    if (kind === "collect") {
      const lateN = l.filter((i) => i.state === "late").length;
      return `<b class="${tone}">${money0(sum(l))}</b><small>${lateN ? `<span class="c-bad">${lateN} late</span> · ` : ""}${f.date ? `${l.length > 1 ? "first " : ""}${f.state === "retainage" ? "retainage " : "due "}${md(f.date)}` : "no date"}</small>`;
    }
    const why = f.state === "overdue" ? (kind === "send" ? "past send date" : "past due") : f.state === "no_date" ? "no date" : "";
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
    const exp = S.shown.some((i) => i.type === "expense");
    const G = [...jobs.values()].map((g) => {
      g.late = g.list.filter(lateOf);
      g.first = g.list.filter((i) => i.date).map((i) => i.date).sort()[0] || "9999";
      g.crews = [...new Set(g.list.map((i) => i.crew).filter(Boolean))];
      return g;
    }).sort((a, b) => (b.late.length > 0) - (a.late.length > 0) || (st.tile || st.week ? 0 : sum(b.late) - sum(a.late)) || a.first.localeCompare(b.first) || a.job.localeCompare(b.job));
    const auto = G.length <= 3;
    const allBase = new Map();
    for (const i of S.base) (allBase.get(i.entity_id) || allBase.set(i.entity_id, []).get(i.entity_id)).push(i);
    let h = `<div class="card ipd-jobs${exp ? " exp" : ""}"><div class="ipd-jh"><span>Job</span><span>Invoices to send</span><span>Payments due</span><span>Crew pay</span>${exp ? "<span>Planned expenses</span>" : ""}<span class="r">In · Out</span></div>`;
    for (const g of G) {
      const open = auto || st.open.has(g.e);
      const inv = g.list.filter(isSend), col = g.list.filter(isCollect), crew = g.list.filter((i) => i.type === "crew"), ex = g.list.filter((i) => i.type === "expense");
      const inn = sum(g.list.filter((i) => i.type === "invoice")), out = sum(g.list.filter((i) => i.type !== "invoice"));
      const flags = [];
      const n = (f) => g.list.filter(f).length;
      if (n(TILES.overdue)) flags.push(pill(`${n(TILES.overdue)} to send overdue`, "bad"));
      if (n(TILES.late)) flags.push(pill(`${n(TILES.late)} payment${n(TILES.late) === 1 ? "" : "s"} late`, "bad"));
      if (n(TILES.crewlate)) flags.push(pill(`${n(TILES.crewlate)} crew past due`, "bad"));
      if (n((i) => i.state === "no_date")) flags.push(pill(`${n((i) => i.state === "no_date")} no date`, "warn"));
      const reasons = g.list.filter((i) => i.reason).length;
      h += `<div class="ipd-job${open ? " open" : ""}" data-e="${esc(g.e)}">
        <button type="button" class="ipd-jr" data-toggle="${esc(g.e)}" aria-expanded="${open}">
          <span class="nm"><span class="tw" aria-hidden="true">${open ? "▾" : "▸"}</span><span class="nmi"><b>${esc(g.job)}</b><small>${esc([g.pm || "No PM", g.crews.join(", ")].filter(Boolean).join(" · "))}${reasons ? ` · ${plural(reasons, "reason")}` : ""}</small>${flags.length ? `<span class="fl">${flags.join("")}</span>` : ""}</span></span>
          <span class="cl" data-l="Invoices to send">${cell(inv, "send")}</span>
          <span class="cl" data-l="Payments due">${cell(col, "collect")}</span>
          <span class="cl" data-l="Crew pay">${cell(crew, "crew")}</span>
          ${exp ? `<span class="cl" data-l="Planned expenses">${ex.length ? `<b>${k$(sum(ex))}</b><small>${plural(ex.length, "line")} · from ${md(ex.map((i) => i.date).sort()[0])}</small>` : `<span class="no">—</span>`}</span>` : ""}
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
      <div class="ipd-xa"><button type="button" class="pd-btn" data-billing="${esc(g.e)}" title="Add or remove invoices and payments, build a schedule">Billing &amp; schedule</button>
        <a class="pd-btn" href="${projectLink(g.e, "billing")}">Project page</a>
        <span class="ipd-xs">${plural(all.length, "line")}${filt ? ` · ${plural(g.list.length, "match")} highlighted` : ""} · change a date or a reason and it saves when you leave the box</span></div>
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

  // ---------- QuickBooks bills ----------
  function billsHtml() {
    const b = st.bills;
    if (!b) return `<div class="card ipd-empty">Loading QuickBooks bills…</div>`;
    if (b.error) return `<div class="card ipd-empty c-bad">Couldn't load the bills: ${esc(b.error)}</div>`;
    const proj = (id) => b.projects[id] || { name: `Project ${id}` };
    const q = st.q.trim().toLowerCase();
    const rows = b.rows.filter((r) => (!st.pm || (proj(r.entity_id).pm || "") === st.pm)
      && (!q || `${proj(r.entity_id).name} ${r.vendor} ${r.doc || ""} ${r.category || ""} ${r.item || ""}`.toLowerCase().includes(q)));
    if (!rows.length) return `<div class="card ipd-empty">No QuickBooks bills in this range.</div>`;
    const byJob = st.billGroup === "job";
    const groups = new Map();
    for (const r of rows) { const key = byJob ? r.entity_id : monday(r.date); (groups.get(key) || groups.set(key, []).get(key)).push(r); }
    const keys = [...groups.keys()].sort(byJob ? (a, c) => sum(groups.get(c)) - sum(groups.get(a)) : (a, c) => c.localeCompare(a));
    const open = rows.reduce((a, r) => a + (r.open || 0), 0);
    return `<div class="ipd-btot">${money0(sum(rows))} booked to jobs since ${mdy(b.since)}${open > 0.5 ? ` · ${money0(open)} of bills still open` : ""} · ${plural(rows.length, "line")}</div>` + keys.map((key) => {
      const list = groups.get(key).sort((x, y) => y.date.localeCompare(x.date) || y.amount - x.amount);
      const crew = sum(list.filter((r) => r.kind === "crew")), exp = sum(list.filter((r) => r.kind === "expense"));
      const title = byJob ? `<a href="${projectLink(key, "financials")}">${esc(proj(key).name)}</a> <small>${esc(proj(key).pm || "No PM")}</small>` : `Week of ${esc(mdy(key))}`;
      return `<section class="card ipd-sec"><div class="ipd-sech"><b>${title}</b><span><b>${money0(sum(list))}</b> · crew ${money0(crew)} · expenses ${money0(exp)}</span></div>
        <div class="ipd-bl${byJob ? " nj" : ""}">${list.slice(0, 400).map((r) => `<div class="ipd-br">
          <span class="d">${mdy(r.date)}</span>
          ${byJob ? "" : `<a class="jb" href="${projectLink(r.entity_id, "financials")}">${esc(proj(r.entity_id).name)}</a>`}
          <span class="w">${r.kind === "crew" ? "Crew" : esc(r.category || "Expense")} · ${esc(r.vendor)}${r.doc ? ` <small>#${esc(r.doc)}</small>` : ""}</span>
          <span class="p">${pill(r.type, BILL_TYPE[r.type] || "quiet")}${r.open > 0.5 ? pill(`${money0(r.open)} open`, "warn", r.due ? `Due ${mdy(r.due)}` : "") : ""}</span>
          <span class="a">${money0(r.amount)}</span></div>`).join("")}</div>
        ${list.length > 400 ? `<div class="ipd-more">${list.length - 400} more: narrow the filters.</div>` : ""}</section>`;
    }).join("");
  }

  // ---------- render ----------
  function renderBody() {
    remember();
    const S = sets();
    tiles(S);
    if (st.v !== "bills") strip(S);
    activeBar(S);
    const vn = (k, t) => { const el = root.querySelector(`[data-vn="${k}"]`); if (el) el.textContent = t; };
    vn("jobs", ` ${new Set(S.shown.map((i) => i.entity_id)).size}`); vn("week", ` ${S.shown.length}`); vn("bills", st.bills?.rows ? ` ${st.bills.rows.length}` : "");
    const body = root.querySelector("#ipdBody");
    body.innerHTML = st.v === "bills" ? billsHtml() : st.v === "week" ? weekHtml(S) : jobsHtml(S);
  }
  function render() { frame(); renderBody(); }

  // ---------- saving (the same calls the page always made) ----------
  const itemOf = (row) => D.items.find((i) => i.type === row.dataset.type && String(i.id) === row.dataset.id);
  async function saveDate(inp) {
    const row = inp.closest(".ipd-ln"), { type, id } = row.dataset, item = itemOf(row);
    if (!item) return;
    const old = item.date;
    if ((inp.value || null) === (old || null)) return;
    inp.disabled = true;
    try {
      await api(ENDPOINT[type](id), { method: "PATCH", body: JSON.stringify({ [inp.dataset.field]: inp.value || "" }) });
      item.date = inp.value || null;
      if (item.date && item.date >= D.today && ["overdue", "no_date"].includes(item.state)) item.state = "upcoming";
      toast(`Moved to ${item.date ? mdy(item.date) : "no date"}. The project's schedule is updated${type === "expense" ? "" : " and its PM will be told"}.`);
      renderBody();
    } catch (e) {
      inp.value = old || "";
      inp.disabled = false;
      toast(`Couldn't change the date: ${(e?.message || "").slice(0, 120)}`);
    }
  }
  async function saveReason(inp) {
    const row = inp.closest(".ipd-ln"), { type, id } = row.dataset, item = itemOf(row);
    if ((inp.value || "") === (item?.reason || "")) return;
    try {
      const r = await api(`/pay-dates/${type}/${id}/reason`, { method: "POST", body: JSON.stringify({ note: inp.value }) });
      if (item) item.reason = r.note || "";
      toast(r.note ? "Reason saved." : "Reason cleared.");
    } catch (e) { toast(`Couldn't save the reason: ${(e?.message || "").slice(0, 120)}`); }
  }

  // ---------- events (delegated once) ----------
  on(root, "click", (ev) => {
    const t = ev.target;
    const v = t.closest("[data-v]");
    if (v) { if (st.v !== v.dataset.v) { st.v = v.dataset.v; render(); if (st.v === "bills" && !st.bills) loadBills(); } return; }
    const tl = t.closest("[data-tile]");
    if (tl) { st.tile = st.tile === tl.dataset.tile ? "" : tl.dataset.tile; if (st.v === "bills") { st.v = "jobs"; render(); } else renderBody(); return; }
    const wk = t.closest("[data-wk]");
    if (wk) { st.week = st.week === wk.dataset.wk ? "" : wk.dataset.wk; renderBody(); return; }
    const clr = t.closest("[data-clr]");
    if (clr) { const k = clr.dataset.clr; if (k === "all" || k === "tile") st.tile = ""; if (k === "all" || k === "week") st.week = ""; renderBody(); return; }
    const bg = t.closest("[data-bg]");
    if (bg) { st.billGroup = bg.dataset.bg; render(); return; }
    const bl = t.closest("[data-billing]");
    if (bl) {
      const e = bl.dataset.billing, name = D.items.find((i) => i.entity_id === e)?.job;
      openProjectDrawer({ entityId: e, name, onChange: () => { dirty = true; }, backLabel: "Invoice & Pay Dates", backHash: "#/pay-dates" });
      watchDrawer();
      return;
    }
    const tg = t.closest("[data-toggle]");
    if (tg) { const e = tg.dataset.toggle; st.open.has(e) ? st.open.delete(e) : st.open.add(e); renderBody(); }
  });
  // Changes made in the Billing & schedule drawer: reload once it closes.
  let dirty = false;
  function watchDrawer() {
    const iv = setInterval(() => {
      if (document.querySelector(".pd-backdrop")) return;
      clearInterval(iv);
      if (dirty) { dirty = false; reload(); }
    }, 400);
    ac.signal.addEventListener("abort", () => clearInterval(iv));
  }
  on(root, "change", (ev) => {
    const t = ev.target;
    if (t.matches(".ipd-date")) return saveDate(t);
    if (t.matches(".ipd-reason")) return saveReason(t);
    if (t.id === "ipdPm") { st.pm = t.value; renderBody(); return; }
    if (t.id === "ipdCrew") { st.crew = t.value; renderBody(); return; }
    if (t.id === "ipdShow") { st.show = t.value; renderBody(); return; }
    if (t.id === "ipdPast") { st.past = t.checked; renderBody(); return; }
    if (t.id === "ipdRange") { st.range = t.value; if (st.week && st.week !== "late" && st.week > addD(TODAY, Number(st.range))) st.week = ""; reload(); return; }
    if (t.id === "ipdBillWeeks") { st.billWeeks = t.value; remember(); loadBills(); }
  });
  on(root, "input", (ev) => { if (ev.target.id === "ipdQ") { st.q = ev.target.value; renderBody(); } });
  on(root, "keydown", (ev) => { if (ev.key === "Enter" && ev.target.matches(".ipd-reason")) { ev.preventDefault(); ev.target.blur(); } });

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
    try { await load(); render(); }
    catch (e) { root.innerHTML = `<div class="card p-6 text-sm text-rose-700">Couldn't load the schedules: ${esc(e?.message || String(e))}</div>`; }
  }

  await reload();
  if (st.v === "bills") loadBills();
}
