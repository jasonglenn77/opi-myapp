// Invoices (2026-12-14, owner): everything about invoices in one place, so it's
// all called out and tracked. Modeled on the Crews page (crew-pay.js).
//
//   Count boxes   open A/R → overdue, invoice schedules not reviewed in Setup,
//                 planned invoices behind schedule, coming up in 14 / 30 days,
//                 planned with no date, jobs ended but not fully invoiced.
//                 Click one to show only those; click again to clear.
//   Money         open A/R by age (current, 1-30 … 90+ days past due), overdue,
//                 behind schedule, next 30 days planned, not invoiced on ended jobs
//   Tabs          Needs attention (one row per job, a chip per issue), Open A/R,
//                 Planned invoices (by week), By customer. CSV of the tab shown.
//
// Read only: a row opens the job's invoice schedule step in Project Setup in an
// overlay (utils/setup-overlay.js), so every edit is made in one place; the page
// reloads when it closes with changes. An open invoice also links to QuickBooks.
// Data: GET /api/billing/hub (backend/app/billing/hub.py: the rules for every
// count are there and in the "How each is counted" note on the page).
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import { chip, C } from "../utils/ui.js";
import { openSetupOverlay } from "../utils/setup-overlay.js";

const LS = "opi_invoices";
const VIEWS = [["att", "Needs attention"], ["ar", "Open A/R"], ["plan", "Planned invoices"], ["cust", "By customer"]];
const AGE = [["current", "Current"], ["1_30", "1-30"], ["31_60", "31-60"], ["61_90", "61-90"], ["90_plus", "90+"], ["retainage", "Retainage"]];
const AGE_WORD = { current: "Not due yet", "1_30": "1-30 days past due", "31_60": "31-60 days past due", "61_90": "61-90 days past due", "90_plus": "90+ days past due", retainage: "Retainage held" };
// each filter: which tab it shows and what it's called in the "showing" pill
const FILTERS = {
  overdue: ["ar", "Overdue invoices"], not_reviewed: ["att", "Invoice schedule not reviewed"], behind: ["plan", "Behind schedule"],
  up14: ["plan", "Planned in the next 14 days"], up30: ["plan", "Planned in the next 30 days"], no_date: ["plan", "Planned with no date"],
  ended: ["att", "Ended, not fully invoiced"], att_overdue: ["att", "Jobs with overdue A/R"], att_behind: ["att", "Jobs behind schedule"],
};
AGE.forEach(([k, l]) => { FILTERS[`age_${k}`] = ["ar", k === "retainage" ? "Retainage held" : k === "current" ? "Not due yet" : `${l} days past due`]; });

const pd = (s) => { const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return new Date(y, m - 1, d); };
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addD = (s, n) => { const d = pd(s); d.setDate(d.getDate() + n); return iso(d); };
const monday = (s) => { const d = pd(s); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return iso(d); };
const d8 = (s) => { if (!s) return ""; const d = pd(s); return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}/${String(d.getFullYear()).slice(2)}`; };
const money = (v) => (v < 0 ? "-$" : "$") + Math.round(Math.abs(v || 0)).toLocaleString("en-US");
const plural = (n, w, ws) => `${n} ${n === 1 ? w : ws || w + "s"}`;
const sum = (l, f) => l.reduce((t, x) => t + (f(x) || 0), 0);
const days = (n) => plural(n, "day");
const qbUrl = (id) => `https://qbo.intuit.com/app/invoice?txnId=${encodeURIComponent(id)}`;

export async function invoicesHubPage(routeFn) {
  setShell({
    title: "Invoices",
    subtitle: "Every invoice across all jobs: open A/R and what's overdue, invoice schedules to review, planned invoices behind or coming up, and ended jobs not fully invoiced. Changes are made in Project Setup.",
    bodyHtml: `<div id="ivh" class="ivh"><div class="card p-6 text-sm text-black/45">Loading invoices…</div></div>`,
    routeFn,
  });
  const root = document.getElementById("ivh");
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(LS) || "{}"); } catch { saved = {}; }
  const hp = new URLSearchParams(location.hash.split("?")[1] || "");
  const v0 = hp.get("v") || saved.v;
  const st = { v: VIEWS.some(([k]) => k === v0) ? v0 : "att", f: FILTERS[hp.get("f")] ? hp.get("f") : "", q: "", pm: "", cust: "", open: new Set() };
  const keep = () => { try { localStorage.setItem(LS, JSON.stringify({ v: st.v })); } catch { /* private mode */ } };

  let D = null, J = {}, T = "", AR = [], PL = [], JOBS = [];
  async function load(fresh = false) {
    D = await api(`/billing/hub${fresh ? "?fresh=1" : ""}`);
    J = D.jobs; T = D.today;
    AR = D.ar.map((a) => ({ ...a, j: J[a.e] || { name: a.name, customer: a.name } }));
    PL = D.planned.map((p) => ({ ...p, j: J[p.e] }));
    index();
  }
  // per job: everything the Needs attention tab and By customer add up
  function index() {
    const by = {};
    const g = (e) => (by[e] ||= { e, j: J[e], ar: [], pl: [] });
    AR.forEach((a) => { if (a.e) g(a.e).ar.push(a); });
    PL.forEach((p) => g(p.e).pl.push(p));
    Object.keys(J).forEach((e) => g(e));
    JOBS = Object.values(by).map((x) => {
      const od = x.ar.filter((a) => a.days_late > 0 && !a.retainage);
      const bh = x.pl.filter((p) => p.state === "behind"), nd = x.pl.filter((p) => p.state === "no_date");
      const nx = x.pl.filter((p) => p.state === "upcoming").sort((a, b) => a.date.localeCompare(b.date))[0] || null;
      return { ...x, od, bh, nd, nx, arAmt: sum(x.ar, (a) => a.balance), odAmt: sum(od, (a) => a.balance), bhAmt: sum(bh, (p) => p.amount),
        ndAmt: sum(nd, (p) => p.amount), next30: sum(x.pl.filter((p) => p.state === "upcoming" && p.date <= addD(T, 30)), (p) => p.amount),
        oldest: od.reduce((m, a) => Math.max(m, a.days_late), 0) };
    });
  }
  try { await load(); } catch (e) {
    root.innerHTML = `<div class="card p-6 text-sm text-red-700">Couldn't load invoices: ${esc(e?.message || String(e))}</div>`;
    return;
  }

  // ---------- filters ----------
  const pmOk = (j) => !st.pm || String(j?.pm || "").split(", ").includes(st.pm);
  const custOk = (j) => !st.cust || (j?.customer || "") === st.cust;
  const qOk = (j, extra = "") => !st.q || `${j?.name || ""} ${j?.customer || ""} ${j?.pm || ""} ${extra}`.toLowerCase().includes(st.q);
  const base = (j, extra) => pmOk(j) && custOk(j) && qOk(j, extra);
  const issues = (x) => {
    const j = x.j || {};
    return { overdue: x.od.length > 0, behind: x.bh.length > 0, ended: !!j.ended_unbilled, not_reviewed: !!j.not_reviewed, no_date: x.nd.length > 0 };
  };
  const needs = (x) => Object.values(issues(x)).some(Boolean);
  const arMatch = (a) => {
    if (!base(a.j, `${a.doc || ""} ${a.label || ""}`)) return false;
    if (st.f === "overdue") return a.days_late > 0 && !a.retainage;
    if (st.f.startsWith("age_")) return a.bucket === st.f.slice(4);
    return true;
  };
  const plMatch = (p) => {
    if (!base(p.j, `${p.label || ""} ${p.est || ""}`)) return false;
    if (st.f === "behind") return p.state === "behind";
    if (st.f === "no_date") return p.state === "no_date";
    if (st.f === "up14" || st.f === "up30") return p.state === "upcoming" && p.date <= addD(T, st.f === "up14" ? 14 : 30);
    return true;
  };
  const jobMatch = (x) => {
    if (!x.j || !base(x.j)) return false;
    const i = issues(x);
    if (st.f === "not_reviewed") return i.not_reviewed;
    if (st.f === "ended") return i.ended;
    if (st.f === "att_overdue") return i.overdue;
    if (st.f === "att_behind") return i.behind;
    return needs(x);
  };

  // ---------- frame ----------
  root.innerHTML = `
    <div class="ivh-row" id="ivCounts" role="group" aria-label="Invoices to look at"></div>
    <div class="ivh-rule" id="ivRule"></div>
    <div class="ivh-row" id="ivMoney"></div>
    <div class="ivh-tb">
      <input class="input ivh-q" id="ivQ" type="search" placeholder="Search job, customer, PM or invoice #" aria-label="Search">
      <select class="input ivh-sel" id="ivPm" aria-label="Project manager"></select>
      <select class="input ivh-sel" id="ivCust" aria-label="Customer"></select>
      <span id="ivFilt"></span>
      <span class="ivh-right"><button class="pd-btn" type="button" id="ivCsv" title="Download the list shown below as a spreadsheet (CSV)">Download CSV</button></span>
    </div>
    <div class="ivh-tb">
      <div class="tabs" role="tablist" aria-label="View">${VIEWS.map(([k, l]) => `<button class="tab" role="tab" type="button" data-v="${k}">${l}<span class="tab-n" data-n="${k}"></span></button>`).join("")}</div>
      <span class="ivh-asof" id="ivAsof"></span>
    </div>
    <div class="card ivh-main" id="ivMain"></div>`;
  const $ = (s) => root.querySelector(s);
  const main = $("#ivMain");
  const ac = new AbortController();
  const on = (t, ev, fn) => t.addEventListener(ev, fn, { signal: ac.signal });
  on(window, "hashchange", () => { if (!location.hash.startsWith("#/invoices")) ac.abort(); });
  const fit = () => { const top = main.getBoundingClientRect().top + scrollY; main.style.maxHeight = Math.max(420, innerHeight - top - (innerWidth < 1024 ? 90 : 18)) + "px"; };
  on(window, "resize", fit);

  function fillSelects() {
    const pms = [...new Set(Object.values(J).flatMap((j) => String(j.pm || "").split(", ")).filter(Boolean))].sort();
    $("#ivPm").innerHTML = `<option value="">All PMs</option>` + pms.map((c) => `<option${c === st.pm ? " selected" : ""}>${esc(c)}</option>`).join("");
    const cs = [...new Set(Object.values(J).map((j) => j.customer).filter(Boolean))].sort();
    $("#ivCust").innerHTML = `<option value="">All customers</option>` + cs.map((c) => `<option${c === st.cust ? " selected" : ""}>${esc(c)}</option>`).join("");
  }

  // ---------- count boxes + money ----------
  function counts() {
    const ar = AR.filter((a) => base(a.j, a.doc || "")), pl = PL.filter((p) => base(p.j)), js = JOBS.filter((x) => x.j && base(x.j));
    const od = ar.filter((a) => a.days_late > 0 && !a.retainage);
    const bh = pl.filter((p) => p.state === "behind"), nd = pl.filter((p) => p.state === "no_date");
    const up = (n) => pl.filter((p) => p.state === "upcoming" && p.date <= addD(T, n));
    const nr = js.filter((x) => x.j.not_reviewed), nrLocked = nr.filter((x) => x.j.sched?.state === "locked").length;
    const nrRe = nr.filter((x) => x.j.sched?.state === "review").length;
    const en = js.filter((x) => x.j.ended_unbilled);
    const box = (f, label, n, small, cap, bad = false, tip = "") => `<button class="ivh-t${bad && n ? " bad" : ""}" type="button" data-f="${f}" aria-pressed="${st.f === f}" title="${esc(tip)}">
        <span class="l">${label}</span><b>${n}${small ? `<small>${small}</small>` : ""}</b><span class="c">${cap}</span></button>`;
    const odOld = od.filter((a) => a.days_late > 30).length;
    $("#ivCounts").innerHTML = [
      `<button class="ivh-t" type="button" data-f="" data-v="ar" aria-pressed="${st.v === "ar" && !st.f}" title="Show every open invoice">
        <span class="l">Open A/R</span><b>${ar.length}<small>${money(sum(ar, (a) => a.balance))}</small></b><span class="c">sent invoices with a balance</span></button>`,
      box("overdue", "Overdue", od.length, money(sum(od, (a) => a.balance)), od.length ? `<em>${odOld}</em> more than 30 days late` : "none past due", true, "Show the open invoices past their due date, oldest first"),
      box("not_reviewed", "Schedule not reviewed", nr.length, "jobs", nr.length ? `${nrRe ? `<em>${nrRe} reopened</em> · ` : ""}${nrLocked} need dates first` : "all reviewed", false, "Show the jobs whose invoice schedule isn't marked reviewed in Project Setup"),
      box("behind", "Behind schedule", bh.length, money(sum(bh, (p) => p.amount)), bh.length ? `planned date passed, not sent` : "nothing late to send", true, "Show the planned invoices whose date has passed with no QuickBooks invoice yet"),
      box("up14", "Next 14 days", up(14).length, money(sum(up(14), (p) => p.amount)), "planned to send", false, "Show the invoices planned in the next 14 days"),
      box("up30", "Next 30 days", up(30).length, money(sum(up(30), (p) => p.amount)), "planned to send", false, "Show the invoices planned in the next 30 days"),
      box("no_date", "No planned date", nd.length, money(sum(nd, (p) => p.amount)), "the job needs dates", false, "Show the planned invoices with no date yet"),
      box("ended", "Ended, not fully invoiced", en.length, "jobs", en.length ? `<em>${money(sum(en, (x) => x.j.left))}</em> not invoiced` : "all invoiced", true, "Show the jobs past their last day with part of the contract not invoiced"),
    ].join("");
    $("#ivRule").innerHTML = `<span>${esc(D.rules.books)}</span><details><summary>How each is counted</summary><ul>${["ar", "overdue", "planned", "behind", "reviewed", "ended"].map((k) => `<li>${esc(D.rules[k])}</li>`).join("")}${D.off_books.n ? `<li>${plural(D.off_books.n, "planned invoice")} (${money(D.off_books.amount)}) on older jobs whose books are closed aren't counted; Invoice &amp; Pay Dates still lists them.</li>` : ""}<li>Dates are the office's day (Central time). QuickBooks refreshes through the day; your edits in Setup show when you close it.</li></ul></details>`;
    // money row: A/R by age, then the totals
    const ageAmt = (k) => sum(ar.filter((a) => a.bucket === k), (a) => a.balance);
    const arTot = sum(ar, (a) => a.balance) || 1;
    $("#ivMoney").innerHTML = `
      <div class="ivh-t static" style="flex:2 1 420px"><span class="l">Open A/R by age</span><b>${money(sum(ar, (a) => a.balance))}</b>
        <div class="ivh-bar" aria-hidden="true">${AGE.map(([k]) => `<i class="a-${k}" style="width:${(ageAmt(k) / arTot) * 100}%"></i>`).join("")}</div>
        <div class="ivh-age">${AGE.map(([k, l]) => `<button type="button" class="ag a-${k}" data-f="age_${k}" aria-pressed="${st.f === `age_${k}`}" title="${esc(AGE_WORD[k])}: show these invoices"><span>${l}</span><b>${money(ageAmt(k))}</b></button>`).join("")}</div></div>
      <div class="ivh-t static"><span class="l">Overdue</span><b class="${od.length ? "red" : ""}">${money(sum(od, (a) => a.balance))}</b><span class="c">${plural(od.length, "invoice")} past due</span></div>
      <div class="ivh-t static"><span class="l">Behind schedule</span><b class="${bh.length ? "red" : ""}">${money(sum(bh, (p) => p.amount))}</b><span class="c">planned, not sent yet</span></div>
      <div class="ivh-t static"><span class="l">Next 30 days</span><b>${money(sum(up(30), (p) => p.amount))}</b><span class="c">planned to send</span></div>
      <div class="ivh-t static"><span class="l">Not invoiced, ended jobs</span><b class="${en.length ? "red" : ""}">${money(sum(en, (x) => x.j.left))}</b><span class="c">contract less invoiced</span></div>`;
    const fl = [st.f ? FILTERS[st.f]?.[1] : ""].filter(Boolean);
    $("#ivFilt").innerHTML = fl.length ? `<button class="ivh-filt" type="button" id="ivClear" title="Show everything on this tab again">${esc(fl.join(" · "))} ✕</button>` : "";
    const n = { att: JOBS.filter(jobMatch).length, ar: AR.filter(arMatch).length, plan: PL.filter(plMatch).length, cust: custRows().length };
    root.querySelectorAll("[data-n]").forEach((el) => { el.textContent = ` ${n[el.dataset.n]}`; });
    root.querySelectorAll(".tabs .tab").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.v === st.v)));
    $("#ivAsof").textContent = `As of ${d8(T)}`;
  }

  // ---------- pieces ----------
  const jobCell = (j, e) => `<span class="nm">${esc(j?.name || e || "")}</span><small>${esc(j?.customer || "")}</small>`;
  const openBtn = (e, label = "Invoice schedule") => (e && J[e]?.is_project
    ? `<button class="pd-btn" type="button" data-open="${esc(e)}" title="Open this job's invoice schedule in Project Setup: dates, amounts, and mark it reviewed">${label}</button>` : "");
  const statusChip = (j) => (j?.status ? chip(j.status, C[j.tone] || C.quiet) : "");
  function reviewWhy(j) {
    const s = j.sched || {};
    if (s.state === "review") return `A change reopened it: ${s.reopened || "re-check the schedule"}`;
    if (s.state === "locked") return "No dates yet: the invoice schedule is built once the job's dates are set";
    return "Invoice schedule not marked reviewed in Project Setup";
  }
  function chipsFor(x) {
    const i = issues(x), j = x.j, out = [];
    if (i.overdue) out.push([chip(`Overdue A/R · ${money(x.odAmt)}`, C.bad), `${plural(x.od.length, "invoice")} past due, oldest ${days(x.oldest)} late`]);
    if (i.behind) {
      const w = x.bh.length <= 2 ? `: ${x.bh.map((p) => `${p.label} planned ${d8(p.date)}`).join("; ")}` : `, the oldest planned ${d8(x.bh[0].date)} (${days(x.bh[0].days)} ago)`;
      out.push([chip(`Behind schedule · ${money(x.bhAmt)}`, C.bad), `${plural(x.bh.length, "planned invoice")} not sent${w}`]);
    }
    if (i.ended) out.push([chip(`Ended, ${money(j.left)} not invoiced`, C.bad), `Last day ${d8(j.last_day)}; contract ${money(j.contract)}, invoiced ${money(j.invoiced)}`]);
    if (i.not_reviewed) out.push([chip(j.sched.state === "review" ? "Schedule reopened" : j.sched.state === "locked" ? "No dates yet" : "Schedule not reviewed", C.warn), reviewWhy(j)]);
    if (i.no_date) out.push([chip(`No planned date · ${money(x.ndAmt)}`, C.warn), `${plural(x.nd.length, "planned invoice")} with no date`]);
    return out;
  }
  const rank = (x) => { const i = issues(x); return (i.overdue ? 8 : 0) + (i.behind ? 4 : 0) + (i.ended ? 4 : 0) + (i.not_reviewed ? 1 : 0) + (i.no_date ? 1 : 0); };
  const money0c = (v) => (v ? money(v) : '<span class="faint">—</span>');
  const emptyRow = (cols, what) => `<tr><td colspan="${cols}" class="l"><div class="ivh-empty">${what} Clear the search or the filter to see more.</div></td></tr>`;

  // ---------- Needs attention ----------
  function attRows() { return JOBS.filter(jobMatch).sort((a, b) => rank(b) - rank(a) || (b.odAmt + b.bhAmt + (b.j.ended_unbilled ? b.j.left : 0)) - (a.odAmt + a.bhAmt + (a.j.ended_unbilled ? a.j.left : 0))); }
  function renderAtt() {
    const rows = attRows();
    let h = `<table class="ivt"><thead><tr><th class="l">Job</th><th class="l">PM</th><th class="l">Status</th><th class="l">What needs attention, and why</th><th>Open A/R</th><th>Overdue</th><th>Behind</th><th>Not invoiced</th><th>Next planned</th><th></th></tr></thead><tbody>`;
    if (!rows.length) h += emptyRow(10, "Nothing needs attention here.");
    rows.forEach((x) => {
      const j = x.j, cs = chipsFor(x);
      h += `<tr class="r" data-row="${esc(x.e)}"><td class="l jb">${jobCell(j, x.e)}</td><td class="l">${esc(j.pm || "")}</td><td class="l">${statusChip(j)}</td>
        <td class="l why">${cs.map(([c, w]) => `<div>${c} <span>${esc(w)}</span></div>`).join("")}</td>
        <td>${money0c(x.arAmt)}</td><td class="${x.odAmt ? "neg" : ""}">${money0c(x.odAmt)}</td><td class="${x.bhAmt ? "neg" : ""}">${money0c(x.bhAmt)}</td>
        <td>${j.ended_unbilled ? `<span class="neg">${money(j.left)}</span>` : '<span class="faint">—</span>'}</td>
        <td>${x.nx ? `${d8(x.nx.date)}<small>${money(x.nx.amount)}</small>` : '<span class="faint">—</span>'}</td><td class="acts">${openBtn(x.e)}</td></tr>`;
    });
    const tot = (f) => money(sum(rows, f));
    h += `</tbody><tfoot><tr><td class="l" colspan="4">${plural(rows.length, "job")}</td><td>${tot((x) => x.arAmt)}</td><td>${tot((x) => x.odAmt)}</td><td>${tot((x) => x.bhAmt)}</td><td>${tot((x) => (x.j.ended_unbilled ? x.j.left : 0))}</td><td></td><td></td></tr></tfoot></table>`;
    return h;
  }

  // ---------- Open A/R ----------
  function arWhy(a) {
    if (a.retainage) return `Retainage held: paid except ${money(a.balance)} of ${money(a.total)}${a.release ? `, expected back ${d8(a.release)}` : ""}`;
    if (a.days_late > 0) return `Sent ${d8(a.sent)}, due ${d8(a.due)}: ${days(a.days_late)} past due`;
    if (!a.due) return `Sent ${d8(a.sent)}, no due date in QuickBooks`;
    const n = Math.round((pd(a.due) - pd(T)) / 864e5);
    return `Sent ${d8(a.sent)}, due ${n === 0 ? "today" : `in ${days(n)}`}`;
  }
  const arRows = () => AR.filter(arMatch).sort((a, b) => b.days_late - a.days_late || (a.due || "").localeCompare(b.due || ""));
  function renderAr() {
    const rows = arRows();
    let h = `<table class="ivt"><thead><tr><th class="l">Invoice</th><th class="l">Job</th><th class="l">PM</th><th class="l">Sent</th><th class="l">Due</th><th class="l">Age</th><th>Invoice total</th><th>Balance</th><th class="l">Expected paid</th><th class="l">Why</th><th></th></tr></thead><tbody>`;
    if (!rows.length) h += emptyRow(11, "No open invoices match.");
    rows.forEach((a) => {
      const tone = a.retainage ? C.quiet : a.days_late > 60 ? C.bad : a.days_late > 0 ? C.warn : C.good;
      h += `<tr class="r" data-row="${esc(a.e || "")}"><td class="l"><a class="lk" href="${qbUrl(a.qbo_id)}" target="_blank" rel="noopener" title="Open this invoice in QuickBooks">#${esc(a.doc || a.qbo_id)} ↗</a><small>${[a.label && a.label !== `Invoice #${a.doc}` ? esc(a.label) : "", a.est ? `est. #${esc(a.est)}` : ""].filter(Boolean).join(" · ")}</small></td>
        <td class="l jb">${jobCell(a.j, a.e)}</td><td class="l">${esc(a.j?.pm || "")}</td><td class="l">${d8(a.sent)}</td><td class="l">${d8(a.due) || '<span class="faint">none</span>'}</td>
        <td class="l">${chip(a.retainage ? "Retainage" : a.days_late > 0 ? `${a.days_late} days late` : "Not due yet", tone, AGE_WORD[a.bucket])}</td>
        <td>${money(a.total)}</td><td class="${a.days_late > 0 && !a.retainage ? "neg" : ""}"><b>${money(a.balance)}</b></td>
        <td class="l">${a.expected ? `${d8(a.expected)}<small>${a.expected_src === "override" ? "set by the office" : "from the schedule"}</small>` : '<span class="faint">due date</span>'}</td>
        <td class="l why"><span>${esc(arWhy(a))}</span></td><td class="acts">${openBtn(a.e)}</td></tr>`;
    });
    h += `</tbody><tfoot><tr><td class="l" colspan="6">${plural(rows.length, "invoice")}</td><td>${money(sum(rows, (a) => a.total))}</td><td>${money(sum(rows, (a) => a.balance))}</td><td colspan="3"></td></tr></tfoot></table>`;
    return h;
  }

  // ---------- Planned invoices (by week) ----------
  function plWhy(p) {
    if (p.state === "no_date") return "No planned date: set the job's dates in Project Setup";
    if (p.state === "behind") return `Planned ${d8(p.date)}, ${days(p.days)} ago: no QuickBooks invoice matched yet`;
    const n = -p.days;
    return `Planned ${n === 0 ? "for today" : `in ${days(n)}`}`;
  }
  const plRows = () => PL.filter(plMatch);
  function renderPlan() {
    const rows = plRows();
    const groups = new Map();
    const put = (k, label, p) => { if (!groups.has(k)) groups.set(k, { label, rows: [] }); groups.get(k).rows.push(p); };
    rows.filter((p) => p.state === "behind").forEach((p) => put("0", "Behind schedule: planned date passed, not sent", p));
    rows.filter((p) => p.state === "no_date").forEach((p) => put("1", "No planned date", p));
    rows.filter((p) => p.state === "upcoming").sort((a, b) => a.date.localeCompare(b.date)).forEach((p) => {
      const m = monday(p.date);
      put(`2${m}`, `Week of ${d8(m)}${m === monday(T) ? " (this week)" : ""}`, p);
    });
    let h = `<table class="ivt"><thead><tr><th class="l">Planned date</th><th class="l">Job</th><th class="l">PM</th><th class="l">Invoice</th><th class="l">Due</th><th>Amount</th><th class="l">Why</th><th></th></tr></thead><tbody>`;
    if (!rows.length) h += emptyRow(8, "No planned invoices match.");
    [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0])).forEach(([k, g]) => {
      h += `<tr class="grp${k === "0" ? " bad" : ""}"><td class="l" colspan="5">${esc(g.label)} <small>${plural(g.rows.length, "invoice")}</small></td><td><b>${money(sum(g.rows, (p) => p.amount))}</b></td><td colspan="2"></td></tr>`;
      g.rows.forEach((p) => {
        h += `<tr class="r" data-row="${esc(p.e)}"><td class="l">${p.date ? d8(p.date) : '<span class="faint">no date</span>'}</td><td class="l jb">${jobCell(p.j, p.e)}</td><td class="l">${esc(p.j?.pm || "")}</td>
          <td class="l">${esc(p.label || "")}<small>${p.est ? `est. #${esc(p.est)}` : ""}</small></td><td class="l">${d8(p.due)}</td>
          <td class="${p.state === "behind" ? "neg" : ""}">${money(p.amount)}</td><td class="l why"><span>${esc(plWhy(p))}</span>${p.reason ? `<span class="note">Note: ${esc(p.reason)}</span>` : ""}</td><td class="acts">${openBtn(p.e)}</td></tr>`;
      });
    });
    h += `</tbody><tfoot><tr><td class="l" colspan="5">${plural(rows.length, "planned invoice")}</td><td>${money(sum(rows, (p) => p.amount))}</td><td colspan="2"></td></tr></tfoot></table>`;
    return h;
  }

  // ---------- By customer ----------
  function custRows() {
    const by = {};
    JOBS.forEach((x) => {
      if (!x.j || !pmOk(x.j) || !custOk(x.j) || !qOk(x.j)) return;
      if (!x.ar.length && !x.pl.length && !needs(x)) return;
      const c = x.j.customer || "No customer";
      (by[c] ||= { c, jobs: [] }).jobs.push(x);
    });
    return Object.values(by).map((g) => ({ ...g, ar: sum(g.jobs, (x) => x.arAmt), od: sum(g.jobs, (x) => x.odAmt),
      old: sum(g.jobs, (x) => sum(x.od.filter((a) => a.days_late > 60), (a) => a.balance)), bh: sum(g.jobs, (x) => x.bhAmt),
      n30: sum(g.jobs, (x) => x.next30), left: sum(g.jobs, (x) => (x.j.ended_unbilled ? x.j.left : 0)), nr: g.jobs.filter((x) => x.j.not_reviewed).length }))
      .sort((a, b) => b.od - a.od || b.ar - a.ar);
  }
  function renderCust() {
    const rows = custRows();
    let h = `<table class="ivt"><thead><tr><th class="l">Customer</th><th>Jobs</th><th>Open A/R</th><th>Overdue</th><th>60+ days late</th><th>Behind schedule</th><th>Next 30 days</th><th>Not invoiced, ended</th><th>Schedules not reviewed</th></tr></thead><tbody>`;
    if (!rows.length) h += emptyRow(9, "No customers match.");
    rows.forEach((g) => {
      const open = st.open.has(g.c);
      h += `<tr class="r cu" data-cust="${esc(g.c)}" aria-expanded="${open}"><td class="l"><span class="tw">${open ? "▾" : "▸"}</span><span class="nm">${esc(g.c)}</span></td><td>${g.jobs.length}</td><td>${money0c(g.ar)}</td>
        <td class="${g.od ? "neg" : ""}">${money0c(g.od)}</td><td class="${g.old ? "neg" : ""}">${money0c(g.old)}</td><td class="${g.bh ? "neg" : ""}">${money0c(g.bh)}</td><td>${money0c(g.n30)}</td>
        <td class="${g.left ? "neg" : ""}">${money0c(g.left)}</td><td>${g.nr || '<span class="faint">—</span>'}</td></tr>`;
      if (!open) return;
      g.jobs.sort((a, b) => b.odAmt - a.odAmt || b.arAmt - a.arAmt).forEach((x) => {
        h += `<tr class="r sub" data-row="${esc(x.e)}"><td class="l"><span class="nm">${esc(x.j.name)}</span><small>${esc(x.j.pm || "")}${x.j.status ? ` · ${esc(x.j.status)}` : ""}</small></td><td class="l" colspan="1">${chipsFor(x).map(([c]) => c).join(" ")}</td>
          <td>${money0c(x.arAmt)}</td><td>${money0c(x.odAmt)}</td><td>${money0c(sum(x.od.filter((a) => a.days_late > 60), (a) => a.balance))}</td><td>${money0c(x.bhAmt)}</td><td>${money0c(x.next30)}</td>
          <td>${x.j.ended_unbilled ? money(x.j.left) : '<span class="faint">—</span>'}</td><td class="acts">${openBtn(x.e)}</td></tr>`;
      });
    });
    h += `</tbody><tfoot><tr><td class="l">${plural(rows.length, "customer")}</td><td>${sum(rows, (g) => g.jobs.length)}</td><td>${money(sum(rows, (g) => g.ar))}</td><td>${money(sum(rows, (g) => g.od))}</td><td>${money(sum(rows, (g) => g.old))}</td><td>${money(sum(rows, (g) => g.bh))}</td><td>${money(sum(rows, (g) => g.n30))}</td><td>${money(sum(rows, (g) => g.left))}</td><td>${sum(rows, (g) => g.nr)}</td></tr></tfoot></table>`;
    return h;
  }

  function render() {
    counts();
    main.innerHTML = st.v === "ar" ? renderAr() : st.v === "plan" ? renderPlan() : st.v === "cust" ? renderCust() : renderAtt();
    fit();
  }

  // ---------- CSV ----------
  function csv() {
    let cols, rows;
    const J0 = (x) => x.j || {};
    if (st.v === "ar") {
      rows = arRows();
      cols = [["Invoice #", (a) => a.doc], ["Schedule row", (a) => a.label], ["Job", (a) => a.j?.name], ["Customer", (a) => a.j?.customer], ["PM", (a) => a.j?.pm],
        ["Sent", (a) => d8(a.sent)], ["Due", (a) => d8(a.due)], ["Days past due", (a) => a.days_late], ["Age", (a) => AGE_WORD[a.bucket]],
        ["Invoice total", (a) => a.total], ["Balance", (a) => a.balance], ["Expected paid", (a) => d8(a.expected)], ["Why", arWhy]];
    } else if (st.v === "plan") {
      rows = plRows();
      cols = [["Planned date", (p) => d8(p.date)], ["Job", (p) => p.j?.name], ["Customer", (p) => p.j?.customer], ["PM", (p) => p.j?.pm], ["Invoice", (p) => p.label],
        ["Estimate #", (p) => p.est], ["Due", (p) => d8(p.due)], ["Amount", (p) => p.amount], ["State", (p) => ({ behind: "Behind schedule", no_date: "No date", upcoming: "Upcoming" }[p.state])], ["Why", plWhy]];
    } else if (st.v === "cust") {
      rows = custRows();
      cols = [["Customer", (g) => g.c], ["Jobs", (g) => g.jobs.length], ["Open A/R", (g) => Math.round(g.ar)], ["Overdue", (g) => Math.round(g.od)], ["60+ days late", (g) => Math.round(g.old)],
        ["Behind schedule", (g) => Math.round(g.bh)], ["Next 30 days", (g) => Math.round(g.n30)], ["Not invoiced, ended", (g) => Math.round(g.left)], ["Schedules not reviewed", (g) => g.nr]];
    } else {
      rows = attRows();
      cols = [["Job", (x) => J0(x).name], ["Customer", (x) => J0(x).customer], ["PM", (x) => J0(x).pm], ["Status", (x) => J0(x).status],
        ["Issues", (x) => chipsFor(x).map(([c, w]) => `${c.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&")}: ${w}`).join(" | ")],
        ["Open A/R", (x) => Math.round(x.arAmt)], ["Overdue", (x) => Math.round(x.odAmt)], ["Behind schedule", (x) => Math.round(x.bhAmt)],
        ["Not invoiced (ended)", (x) => (J0(x).ended_unbilled ? Math.round(J0(x).left) : "")], ["Last day", (x) => d8(J0(x).last_day)],
        ["Invoice schedule", (x) => (J0(x).sched ? (J0(x).not_reviewed ? reviewWhy(J0(x)) : "Reviewed") : "")],
        ["Next planned", (x) => (x.nx ? `${d8(x.nx.date)} ${money(x.nx.amount)}` : "")]];
    }
    const q = (v) => { const t = v == null ? "" : String(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
    const text = [cols.map((c) => c[0]).join(","), ...rows.map((r) => cols.map((c) => q(c[1](r))).join(","))].join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
    a.download = `invoices-${VIEWS.find(([k]) => k === st.v)[1].toLowerCase().replace(/[^a-z]+/g, "-")}-${T}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  // ---------- events ----------
  function openJob(e) {
    const j = J[e];
    if (!j?.is_project) return;
    openSetupOverlay({ qboId: e, name: j.name, moneyTab: "invoice", onClose: async (changed) => {
      if (!changed || !root.isConnected) return;
      try { await load(true); fillSelects(); render(); } catch { /* keep what's shown */ }
    } });
  }
  on(root, "click", (ev) => {
    const t = ev.target;
    if (t.closest("a")) return;                               // QuickBooks links open on their own
    const f = t.closest("[data-f]");
    if (f) {
      const k = f.dataset.f;
      if (!k) { st.f = ""; st.v = f.dataset.v || st.v; }
      else if (st.f === k) st.f = "";
      else { st.f = k; st.v = FILTERS[k][0]; }
      keep(); render(); return;
    }
    if (t.closest("#ivClear")) { st.f = ""; render(); return; }
    const tab = t.closest(".tabs .tab");
    if (tab) { st.v = tab.dataset.v; if (st.f && FILTERS[st.f][0] !== st.v) st.f = ""; keep(); render(); return; }
    const ob = t.closest("[data-open]");
    if (ob) { openJob(ob.dataset.open); return; }
    const cu = t.closest("[data-cust]");
    if (cu) { const c = cu.dataset.cust; if (st.open.has(c)) st.open.delete(c); else st.open.add(c); render(); return; }
    const row = t.closest("tr[data-row]");
    if (row && row.dataset.row) openJob(row.dataset.row);
  });
  on($("#ivCsv"), "click", (ev) => { ev.stopPropagation(); csv(); });
  let qt = null;
  on($("#ivQ"), "input", (ev) => { clearTimeout(qt); qt = setTimeout(() => { st.q = ev.target.value.trim().toLowerCase(); render(); }, 150); });
  on($("#ivPm"), "change", (ev) => { st.pm = ev.target.value; render(); });
  on($("#ivCust"), "change", (ev) => { st.cust = ev.target.value; render(); });

  fillSelects();
  render();
}
