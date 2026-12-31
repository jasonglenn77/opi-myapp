// Financials > Bookings & revenue (#/financials?tab=bookings), 2026-12-08.
// Chris's month-start report, which Julie and Ashley used to type into the B250
// workbook's "Monthly/Yearly Totals" tab and email out:
//   - this year vs last year by month: Bookings and Revenue, with totals;
//   - the email's lines (how far from last year's bookings / revenue);
//   - notes on a month's number (e.g. a payment the old workbook left out), anyone
//     can add one; the estimates QuickBooks has no accepted date for, listed;
//   - past dues: one line per customer with a collections note anyone can edit,
//     click a customer for its invoices (held retainage marked);
//   - how the numbers are calculated, in plain words.
// "Copy for email" puts the old email's layout on the clipboard as HTML for Outlook.
// Click any month's number to see the estimates or payments behind it.
// Backend: app/bookings (definitions in its docstring).
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import { chip, C, day, money0, money2, kpis } from "../utils/ui.js";
import { finTabsHtml } from "../utils/fin-tabs.js";
import { openEstimatePane } from "../utils/estimate-pane.js";
import { finNotesHtml, wireFinNotes } from "../utils/fin-notes.js";
import "../utils/jt-view.js";
import { mountYearLines } from "../utils/year-lines.js";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const usd = (n) => money2(n);
const k = (n) => `$${Math.round((n || 0) / 1000).toLocaleString()}K`;
const ymOf = (y, m) => `${y}-${String(m).padStart(2, "0")}`;
// A project opens in the Projects Dashboard's working mode (its steps, money, crew).
const jobHref = (id) => `#/pm/project/${encodeURIComponent(id)}`;

export async function bookingsPage(routeFn) {
  const st = { year: new Date().getFullYear(), withPartial: false, s: null, pd: null, drill: null, nd: null,
               openCust: new Set(), allInv: false, howOpen: false };
  setShell({
    title: "Financials",
    subtitle: "Bookings (estimates accepted in QuickBooks, by accepted date) and revenue (customer payments received, by payment date), this year against last, plus past dues.",
    routeFn,
    bodyHtml: `${finTabsHtml("bookings")}<div id="bkRoot" class="bkr"><div class="card p-6 text-sm text-black/45">Loading bookings and revenue…</div></div>`,
  });
  const root = document.getElementById("bkRoot");

  async function load() {
    root.querySelector("#bkYears")?.setAttribute("disabled", "");
    const [s, pd, tr] = await Promise.all([api(`/bookings/summary?year=${st.year}`), st.pd ? Promise.resolve(st.pd) : api("/bookings/past-due"), st.tr || api("/bookings/trend").catch(() => null)]);
    st.s = s; st.tr = tr; st.pd = pd; st.nd = null;
    render();
  }

  // Month rows shown: through the last full month; the current month only when asked.
  const shown = (rows) => rows.filter((r) => !r.future && (!r.partial || st.withPartial));
  const tot = (rows, key) => rows.reduce((a, r) => a + (r[key] || 0), 0);
  const notesFor = (ym) => (st.s?.notes || []).filter((n) => n.ym === ym);

  function yearTable(year, rows, which) {
    const body = rows.map((r) => {
      if (r.future) return `<tr><td>${MONTHS[r.month - 1]}</td><td></td><td></td></tr>`;
      const hidden = r.partial && !st.withPartial;
      if (hidden) return `<tr class="text-black/35"><td>${MONTHS[r.month - 1]} <span class="text-[11px]">(in progress)</span></td><td></td><td></td></tr>`;
      const ns = notesFor(ymOf(year, r.month));
      const nk = ns.length ? (ns[0].kind || "revenue") : null;
      const mark = ns.length ? ` <button type="button" class="bkr-nmark" data-drill="${year}-${r.month}-${nk}" title="${esc(ns.map((n) => n.note).join("\n\n"))}">${ns.length === 1 ? "note" : `${ns.length} notes`}</button>` : "";
      const cell = (kind, v, n) => `<td class="num"><button type="button" class="bkr-link" data-drill="${year}-${r.month}-${kind}" title="${n} ${kind === "bookings" ? "estimates" : "payments"}: show them">${usd(v)}</button>${ns.some((x) => (x.kind || "revenue") === kind) ? '<sup class="bkr-star" aria-hidden="true">*</sup>' : ""}</td>`;
      return `<tr${r.partial ? ' class="bkr-partial"' : ""}><td>${MONTHS[r.month - 1]}${r.partial ? ' <span class="text-[11px] text-black/50">to date</span>' : ""}${mark}</td>${cell("bookings", r.bookings, r.bookings_n)}${cell("revenue", r.revenue, r.revenue_n)}</tr>`;
    }).join("");
    const vis = shown(rows);
    return `<div class="card overflow-hidden">
      <div class="bkr-yhead ${which}">${year}</div>
      <table class="bkr-t"><thead><tr><th>Month</th><th class="num">Bookings</th><th class="num">Revenue</th></tr></thead>
      <tbody>${body}</tbody>
      <tfoot><tr><td>TOTALS</td><td class="num">${usd(tot(vis, "bookings"))}</td><td class="num">${usd(tot(vis, "revenue"))}</td></tr></tfoot></table></div>`;
  }

  function gaps() {
    const s = st.s, y = s.ytd, curVis = shown(s.current);
    const ytdB = tot(curVis, "bookings"), ytdR = tot(curVis, "revenue");
    const gapB = y.prev_full_year.bookings - ytdB, gapR = y.prev_full_year.revenue - ytdR;
    const left = 12 - (st.withPartial ? new Date().getMonth() : s.through_month);
    const sentence = `We are ${gapB > 0 ? `${k(gapB)} away from ${s.prev_year}'s bookings (${k(y.prev_full_year.bookings)})` : `${k(-gapB)} past ${s.prev_year}'s bookings`}, and ${gapR > 0 ? `${k(gapR)} from ${s.prev_year}'s revenue (${k(y.prev_full_year.revenue)})` : `${k(-gapR)} past ${s.prev_year}'s revenue`}${left > 0 ? `, with ${left} month${left === 1 ? "" : "s"} to go` : ""}.`;
    return { ytdB, ytdR, gapB, gapR, sentence };
  }

  function render() {
    const s = st.s, pd = st.pd, y = s.ytd;
    const through = s.through_month ? MONTHS[s.through_month - 1] : null;
    const g = gaps();
    const yearOpts = s.years_available.map((v) => `<option value="${v}"${v === s.year ? " selected" : ""}>${v} vs ${v - 1}</option>`).join("");
    const isCur = s.year === new Date().getFullYear();
    const nd = s.no_accepted_date;
    root.innerHTML = `
      <div class="flex flex-wrap items-center gap-3 mb-4">
        <label class="text-sm text-white/70">Year <select id="bkYears" class="input ml-1 !w-auto">${yearOpts}</select></label>
        ${isCur ? `<label class="text-sm text-white/70 inline-flex items-center gap-2"><input type="checkbox" id="bkPartial"${st.withPartial ? " checked" : ""}> Include ${MONTHS[new Date().getMonth()]} so far</label>` : ""}
        <span class="flex-1"></span>
        <a class="pd-btn" href="#bkHow" id="bkHowLink">How these numbers are calculated</a>
        <button type="button" class="pd-btn" id="bkCopy">Copy for email</button>
      </div>
      ${kpis([
        { label: `Bookings ${s.year}${isCur && through ? ` thru ${through.slice(0, 3)}` : ""}`, value: money0(g.ytdB), caption: isCur ? `${s.prev_year} same months: ${money0(y.prev_same_period.bookings)}` : "" },
        { label: `Revenue ${s.year}${isCur && through ? ` thru ${through.slice(0, 3)}` : ""}`, value: money0(g.ytdR), caption: isCur ? `${s.prev_year} same months: ${money0(y.prev_same_period.revenue)}` : "" },
        { label: `To match ${s.prev_year} bookings`, value: g.gapB > 0 ? money0(g.gapB) : "Passed", caption: `${s.prev_year} total ${money0(y.prev_full_year.bookings)}` },
        { label: `To match ${s.prev_year} revenue`, value: g.gapR > 0 ? money0(g.gapR) : "Passed", caption: `${s.prev_year} total ${money0(y.prev_full_year.revenue)}` },
        { label: "Customers past due", value: money0(pd.total), bad: pd.total > 0, caption: pd.retainage ? `${pd.rows.length} invoices · incl. ${money0(pd.retainage)} retainage held` : `${pd.rows.length} invoices` },
      ])}
      ${isCur ? `<p class="text-sm text-white/75 mt-3">${esc(g.sentence)}</p>` : ""}
      <div id="bkTrend"></div>
      <div class="grid md:grid-cols-2 gap-4 mt-4">${yearTable(s.year, s.current, "cur")}${yearTable(s.prev_year, s.previous, "prev")}</div>
      ${nd.n ? `<button type="button" class="card bkr-nd mt-3" id="bkNoDate">
          <span class="bkr-nd-n">${nd.n}</span>
          <span class="flex-1 text-left"><b class="text-ink-900">accepted estimates (${money0(nd.amount)}) have no accepted date in QuickBooks</b>
            <span class="block text-xs text-black/55">So they aren't in any month above. Click to list them with their estimate dates; click an estimate # to see its lines.</span></span>
          <span class="pd-btn">${st.nd ? "Hide" : "Show them"}</span></button>` : ""}
      <div id="bkND"></div>
      <div id="bkDrill"></div>
      ${howHtml()}
      ${finNotesHtml()}
      ${pastDueHtml(pd)}`;
    bind();
    wireFinNotes(root, () => ({ start: `${s.year}-01-01`, end: isCur ? "" : `${s.year}-12-31` }));
    if (st.tr) mountYearLines(root.querySelector("#bkTrend"), st.tr, st.lines ||= {}, (y, m, kind) => showDrill(`${y}-${m}-${kind}`));
    if (st.nd) drawNoDate();
    if (st.drill) showDrill(st.drill, false);
  }

  // ---- how the numbers are calculated (owner 12/8) ----------------------------
  function howHtml() {
    return `<details class="card mt-4 bkr-how" id="bkHow"${st.howOpen ? " open" : ""}>
      <summary class="px-4 py-3 font-extrabold text-ink-900 cursor-pointer">How these numbers are calculated</summary>
      <div class="px-4 pb-4 text-sm text-black/70 grid gap-3" style="max-width:62rem">
        <p><b class="text-ink-900">Bookings</b> are estimates the customer accepted in QuickBooks, counted in the month QuickBooks recorded them as accepted (when the PO comes in and the office marks the estimate accepted). Change orders are estimates too, so they're included. Estimates still pending or marked rejected aren't counted, and an estimate rejected later drops out of its month.</p>
        <p><b class="text-ink-900">Revenue</b> is customer payments received in QuickBooks, counted by the payment's date, at the full payment amount.</p>
        <p><b class="text-ink-900">Past dues</b> are open QuickBooks invoices past their due date, today. Retainage held is included and marked "Retainage held": that's the held-back part of an invoice that's otherwise paid, waiting on the customer's release (the old email listed it the same way). Days past due count from the due date; over 60 shows as 60+. Rep is the customer's contact on the job.</p>
        <p><b class="text-ink-900">Why a month can differ from the old emailed workbook.</b> The workbook was typed in at the start of each month. A payment or estimate entered in QuickBooks after that (or dated back into an earlier month) shows here but wasn't in the email, and a payment can land on either side of a month end. When a difference is known, it's written as a note on the month (the <span class="bkr-nmark" style="cursor:default">note</span> tag). Click any month's number to see every estimate or payment behind it.</p>
      </div></details>`;
  }

  // ---- accepted estimates with no accepted date ---------------------------------
  async function toggleNoDate() {
    if (st.nd) { st.nd = null; render(); return; }
    st.nd = "loading"; render();
    try { st.nd = await api(`/bookings/no-date?year=${st.year}`); } catch (e) { st.nd = { rows: [], error: e.message || String(e) }; }
    render();
    root.querySelector("#bkND")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  function drawNoDate() {
    const box = root.querySelector("#bkND");
    if (!box) return;
    if (st.nd === "loading") { box.innerHTML = `<div class="card p-4 mt-3 text-sm text-black/50">Loading…</div>`; return; }
    const d = st.nd;
    box.innerHTML = `<div class="card mt-3 overflow-hidden">
      <div class="px-4 pt-3 pb-2 flex flex-wrap items-baseline gap-3"><h3 class="font-extrabold text-ink-900">Accepted, no accepted date: ${d.n || 0} estimates · ${usd(d.amount || 0)}</h3>
        <span class="text-xs text-black/55">Estimates dated ${st.year - 1}–${st.year}. Setting the accepted date in QuickBooks puts them in their month here.</span>
        <span class="flex-1"></span><button type="button" class="pd-btn" data-ndclose>Close</button></div>
      ${d.error ? `<div class="px-4 pb-4 text-sm text-rose-700">${esc(d.error)}</div>` : `<div class="overflow-x-auto bkr-scroll"><table class="bkr-t"><thead><tr><th>Estimate</th><th>Estimate date</th><th>Status</th><th>Customer / project</th><th class="num">Amount</th></tr></thead>
      <tbody>${d.rows.map((r) => `<tr><td><button type="button" class="bkr-link font-semibold" data-est="${esc(r.estimate_id)}" title="See the estimate's lines">#${esc(r.doc || r.estimate_id)}</button></td>
        <td>${day(r.estimate_date)}</td><td>${esc(r.status || "")}</td>
        <td>${r.is_project && r.customer_id ? `<a class="bkr-a" href="${jobHref(r.customer_id)}">${esc(r.customer || "")}</a>` : esc(r.customer || "")}</td>
        <td class="num">${usd(r.amount)}</td></tr>`).join("")}</tbody></table></div>`}</div>`;
  }

  // ---- past dues ----------------------------------------------------------------
  function invRow(r, sub) {
    return `<tr${sub ? ' class="bkr-sub"' : ""}>
      <td class="min-w-[150px]">${r.project_id ? `<a class="bkr-a" href="${jobHref(r.project_id)}" title="Open in the Projects Dashboard">${esc(r.job)}</a>` : esc(r.job)}<div class="text-[11px] text-black/45 whitespace-nowrap">${r.job_number ? `#${esc(r.job_number)} · ` : ""}inv ${esc(r.invoice || "")}</div></td>
      ${sub ? "" : `<td>${esc(r.customer)}</td>`}<td>${esc(r.rep || "")}</td><td class="whitespace-nowrap">${esc(r.terms || "")}</td><td class="whitespace-nowrap">${esc(r.location || "")}</td>
      <td>${r.retainage ? chip("Retainage held", C.info, "Paid except the held-back portion: waiting on the customer's release") : chip(r.status, r.status === "Partially paid" ? C.warn : C.quiet)}</td>
      <td class="num">${day(r.invoice_date)}</td><td class="num">${day(r.due_date)}</td>
      <td class="num">${usd(r.invoice_amount)}</td><td class="num font-semibold">${usd(r.past_due)}</td>
      <td class="num ${r.days > 60 ? "text-rose-700 font-semibold" : ""}">${r.days_label}</td></tr>`;
  }
  function pastDueHtml(pd) {
    const custs = [...pd.customers].sort((a, b) => b.amount - a.amount);
    const head = (sub) => `<tr><th>Job</th>${sub ? "" : "<th>Customer</th>"}<th>Rep</th><th>Terms</th><th>Location</th><th>Status</th><th class="num">Invoice date</th><th class="num">Due date</th><th class="num">Invoice amount</th><th class="num">Past due</th><th class="num">Days past due</th></tr>`;
    const lines = custs.map((c) => {
      const open = st.openCust.has(c.customer_id);
      const inv = pd.rows.filter((r) => r.customer_id === c.customer_id);
      return `<tr class="bkr-cust${open ? " open" : ""}" data-cust="${esc(c.customer_id)}">
        <td class="whitespace-nowrap"><button type="button" class="bkr-ctog" data-ctog="${esc(c.customer_id)}" aria-expanded="${open}"><span class="text-black/40">${open ? "▾" : "▸"}</span> <b>${esc(c.customer)}</b></button></td>
        <td class="num font-semibold">${k(c.amount)}${c.retainage ? `<div class="text-[11px] font-normal text-black/50">${k(c.retainage)} retainage</div>` : ""}</td>
        <td class="num">${c.n}</td><td class="num ${c.oldest > 60 ? "text-rose-700 font-semibold" : ""}">${c.oldest > 60 ? "60+" : c.oldest} days</td>
        <td class="w-full"><input class="input bkr-note" data-note="${esc(c.customer_id)}" value="${esc(c.note)}" placeholder="Collections note (e.g. resubmitted 10/24 w/ PO #)" maxlength="2000" aria-label="Collections note for ${esc(c.customer)}">
          <div class="text-[11px] text-black/45 bkr-noteby">${c.note && c.note_by ? `${esc(c.note_by)} · ${day(c.note_at)}` : ""}</div></td></tr>
        ${open ? `<tr class="bkr-subwrap"><td colspan="5"><div class="overflow-x-auto"><table class="bkr-t bkr-inner"><thead>${head(true)}</thead><tbody>${inv.map((r) => invRow(r, true)).join("")}</tbody></table></div></td></tr>` : ""}`;
    }).join("");
    return `<div class="card mt-6 overflow-hidden" id="bkPastDue">
      <div class="px-4 pt-4 pb-2 flex flex-wrap items-baseline gap-3">
        <h2 class="text-base font-extrabold text-ink-900">Past dues ${money0(pd.total)}</h2>
        <span class="text-xs text-black/55">Open QuickBooks invoices past their due date, as of ${day(pd.today)}${pd.retainage ? ` · ${money0(pd.retainage)} of it is retainage held` : ""}. Click a customer for its invoices. Notes save when you leave the box; anyone can edit them and they go into "Copy for email".</span>
        <span class="flex-1"></span>
        <a class="pd-btn" href="#/pay-dates" title="Invoices to send and payments expected, by job">Invoice &amp; Pay Dates →</a>
        <button type="button" class="pd-btn" id="bkAllInv">${st.allInv ? "Hide the invoice list" : `Every invoice (${pd.rows.length})`}</button>
      </div>
      <div class="overflow-x-auto"><table class="bkr-t bkr-pd"><thead><tr><th>Customer</th><th class="num">Past due</th><th class="num">Invoices</th><th class="num">Oldest</th><th>Collections note</th></tr></thead><tbody>${lines || `<tr><td colspan="5" class="text-black/50">Nothing past due.</td></tr>`}</tbody></table></div>
      ${st.allInv ? `<div class="overflow-x-auto border-t border-black/10"><table class="bkr-t"><thead>${head(false)}</thead><tbody>${pd.rows.map((r) => invRow(r, false)).join("")}</tbody></table></div>` : ""}
    </div>`;
  }

  // ---- one month's estimates or payments, with its notes --------------------------
  async function showDrill(key, scroll = true) {
    st.drill = key;
    const [yy, mm, kind] = key.split("-");
    const box = root.querySelector("#bkDrill");
    box.innerHTML = `<div class="card p-4 mt-4 text-sm text-black/50">Loading…</div>`;
    const d = await api(`/bookings/month?year=${yy}&month=${mm}&kind=${kind}`);
    const isB = kind === "bookings";
    const ym = ymOf(yy, mm);
    const refs = new Set((d.notes || []).filter((n) => n.ref_qbo_id).map((n) => String(n.ref_qbo_id)));
    const noteHtml = (n) => `<div class="bkr-mnote" data-mn="${n.id}">
        <div class="text-sm text-ink-900 whitespace-pre-wrap" data-mntext>${esc(n.note)}</div>
        <div class="text-[11px] text-black/45 mt-1">${esc(n.by || "")}${n.at ? ` · ${day(n.at)}` : ""}${n.kind ? ` · ${esc(n.kind)}` : ""}
          ${n.ref_qbo_id ? ` · <button type="button" class="bkr-link text-[11px]" data-mnshow="${esc(n.ref_qbo_id)}">Show the ${esc(n.ref_type || "item")}</button>` : ""}
          · <button type="button" class="bkr-link text-[11px]" data-mnedit="${n.id}">Edit</button> · <button type="button" class="bkr-link text-[11px] !text-rose-700" data-mndel="${n.id}">Delete</button></div></div>`;
    box.innerHTML = `<div class="card mt-4 overflow-hidden">
      <div class="px-4 pt-3 pb-2 flex flex-wrap items-baseline gap-3"><h3 class="font-extrabold text-ink-900">${MONTHS[mm - 1]} ${yy} ${isB ? "bookings" : "revenue"}: ${usd(d.total)}</h3>
        <span class="text-xs text-black/55">${d.rows.length} ${isB ? "estimates accepted this month" : "customer payments received this month"}</span>
        <span class="flex-1"></span><button type="button" class="pd-btn" id="bkDrillClose">Close</button></div>
      <div class="px-4 pb-3 grid gap-2">
        ${(d.notes || []).map(noteHtml).join("")}
        <div class="flex gap-2 items-start"><textarea class="input text-sm" id="bkNewNote" rows="1" placeholder="Add a note to ${MONTHS[mm - 1]} ${yy} (e.g. why it differs from the emailed numbers)" style="min-height:34px"></textarea>
          <button type="button" class="pd-btn whitespace-nowrap" id="bkAddNote">Add note</button></div>
      </div>
      <div class="overflow-x-auto bkr-scroll border-t border-black/10"><table class="bkr-t"><thead><tr><th>${isB ? "Accepted" : "Paid"}</th>${isB ? "<th>Estimate</th><th>Estimate date</th><th>Status</th>" : "<th>Ref #</th>"}<th>Customer / project</th><th class="num">Amount</th></tr></thead>
      <tbody>${d.rows.map((r) => `<tr data-row="${esc(r.id)}"${refs.has(String(r.id)) ? ' class="bkr-noted"' : ""}><td class="num">${day(r.date)}</td>${isB ? `<td><button type="button" class="bkr-link font-semibold" data-est="${esc(r.id)}" title="See the estimate's lines">#${esc(r.doc || "")}</button></td><td class="num">${day(r.estimate_date)}</td><td>${esc(r.status || "")}</td>` : `<td>${esc(r.doc || "")}</td>`}
        <td>${r.is_project && r.customer_id ? `<a class="bkr-a" href="${jobHref(r.customer_id)}">${esc(r.customer || "")}</a>` : esc(r.customer || "")}${refs.has(String(r.id)) ? ` ${chip("noted", C.warn)}` : ""}</td><td class="num">${usd(r.amount)}</td></tr>`).join("")}</tbody></table></div></div>`;
    const reload = async () => { st.s.notes = (await api(`/bookings/summary?year=${st.year}`)).notes; render(); };
    box.querySelector("#bkDrillClose").addEventListener("click", () => { st.drill = null; box.innerHTML = ""; });
    box.querySelector("#bkAddNote").addEventListener("click", async (e) => {
      const t = box.querySelector("#bkNewNote").value.trim();
      if (!t) return;
      e.target.disabled = true;
      try { await api("/bookings/month-note", { method: "POST", body: JSON.stringify({ ym, kind, note: t }) }); await reload(); }
      catch (err) { e.target.disabled = false; alert(`Didn't save: ${err.message || err}`); }
    });
    box.querySelectorAll("[data-mnshow]").forEach((b) => b.addEventListener("click", () => {
      const tr = box.querySelector(`tr[data-row="${CSS.escape(b.dataset.mnshow)}"]`);
      if (tr) { tr.scrollIntoView({ behavior: "smooth", block: "center" }); tr.classList.add("bkr-flash"); setTimeout(() => tr.classList.remove("bkr-flash"), 1600); }
    }));
    box.querySelectorAll("[data-mnedit]").forEach((b) => b.addEventListener("click", () => {
      const wrap = box.querySelector(`[data-mn="${b.dataset.mnedit}"]`), cur = (d.notes || []).find((n) => String(n.id) === b.dataset.mnedit);
      wrap.innerHTML = `<textarea class="input text-sm" rows="3">${esc(cur.note)}</textarea><div class="flex gap-2 mt-1"><button type="button" class="pd-btn" data-sv>Save</button><button type="button" class="pd-btn" data-cx>Cancel</button></div>`;
      wrap.querySelector("[data-cx]").addEventListener("click", () => showDrill(key, false));
      wrap.querySelector("[data-sv]").addEventListener("click", async () => {
        try { await api(`/bookings/month-note/${cur.id}`, { method: "PUT", body: JSON.stringify({ note: wrap.querySelector("textarea").value }) }); await reload(); }
        catch (err) { alert(`Didn't save: ${err.message || err}`); }
      });
    }));
    box.querySelectorAll("[data-mndel]").forEach((b) => b.addEventListener("click", async () => {
      if (!confirm("Delete this note?")) return;
      try { await api(`/bookings/month-note/${b.dataset.mndel}`, { method: "DELETE" }); await reload(); }
      catch (err) { alert(`Didn't delete: ${err.message || err}`); }
    }));
    box.querySelectorAll("[data-est]").forEach((b) => b.addEventListener("click", () => openEstimatePane(b.dataset.est)));
    if (scroll) box.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function bind() {
    root.querySelector("#bkYears").addEventListener("change", (e) => { st.year = +e.target.value; st.drill = null; load(); });
    root.querySelector("#bkPartial")?.addEventListener("change", (e) => { st.withPartial = e.target.checked; render(); });
    root.querySelectorAll("[data-drill]").forEach((b) => b.addEventListener("click", () => showDrill(b.dataset.drill)));
    root.querySelector("#bkCopy").addEventListener("click", copyForEmail);
    root.querySelector("#bkNoDate")?.addEventListener("click", toggleNoDate);
    root.querySelector("#bkND")?.addEventListener("click", (e) => {
      if (e.target.closest("[data-ndclose]")) { st.nd = null; render(); return; }
      const b = e.target.closest("[data-est]"); if (b) openEstimatePane(b.dataset.est);
    });
    root.querySelector("#bkHowLink").addEventListener("click", (e) => {
      e.preventDefault(); st.howOpen = true;
      const h = root.querySelector("#bkHow"); h.open = true; h.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    root.querySelector("#bkHow").addEventListener("toggle", (e) => { st.howOpen = e.target.open; });
    root.querySelector("#bkAllInv").addEventListener("click", () => { st.allInv = !st.allInv; render(); });
    root.querySelectorAll("[data-ctog]").forEach((b) => b.addEventListener("click", () => {
      const id = b.dataset.ctog;
      if (st.openCust.has(id)) st.openCust.delete(id); else st.openCust.add(id);
      render();
    }));
    root.querySelectorAll("[data-note]").forEach((inp) => {
      inp.dataset.orig = inp.value;
      const save = async () => {
        if (inp.value === inp.dataset.orig) return;
        const by = inp.parentElement.querySelector(".bkr-noteby");
        by.textContent = "Saving…";
        try {
          const r = await api(`/bookings/collection-note/${encodeURIComponent(inp.dataset.note)}`, { method: "PUT", body: JSON.stringify({ note: inp.value }) });
          inp.dataset.orig = r.note;
          const c = st.pd.customers.find((x) => x.customer_id === inp.dataset.note);
          if (c) { c.note = r.note; c.note_by = r.by; c.note_at = r.at; }
          by.textContent = `Saved · ${r.by}`;
        } catch (e) { by.textContent = `Didn't save: ${e.message || e}`; }
      };
      inp.addEventListener("blur", save);
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); inp.blur(); } });
    });
  }

  // The old month-start email: an intro, two year tables side by side, the past-due
  // lines (one per customer, with its note), then the invoice table. Inline styles
  // only, so Outlook keeps the look.
  function emailHtml() {
    const s = st.s, pd = st.pd, g = gaps();
    const B = "border:1px solid #000;padding:2px 6px;font:12px Calibri,Arial,sans-serif";
    const R = `${B};text-align:right`;
    const yt = (year, rows, color) => {
      const vis = shown(rows);
      const trs = rows.map((r) => {
        const show = !r.future && (!r.partial || st.withPartial);
        return `<tr><td style="${B}">${MONTHS[r.month - 1]}${r.partial && show ? " (to date)" : ""}</td><td style="${R}">${show ? usd(r.bookings) : ""}</td><td style="${R}">${show ? usd(r.revenue) : ""}</td></tr>`;
      }).join("");
      return `<table style="border-collapse:collapse"><tr><td colspan="3" style="${B};text-align:center;font-weight:bold;background:${color}">${year}</td></tr>
        <tr><th style="${B}">Month</th><th style="${B}">Bookings</th><th style="${B}">Revenue</th></tr>${trs}
        <tr><td style="${B};font-weight:bold">TOTALS</td><td style="${R};font-weight:bold">${usd(tot(vis, "bookings"))}</td><td style="${R};font-weight:bold">${usd(tot(vis, "revenue"))}</td></tr></table>`;
    };
    const custs = [...pd.customers].sort((a, b) => a.customer.localeCompare(b.customer));
    const top = [...pd.customers].sort((a, b) => b.amount - a.amount)[0];
    const share = top && pd.total ? top.amount / pd.total : 0;
    const pdLine = `Past dues are at ${k(pd.total)}${share >= 0.3 ? ` with ${esc(top.customer)} holding ${share >= 0.45 ? "almost half" : `about ${Math.round(share * 100)}%`} of that` : ""}${pd.retainage ? ` (${k(pd.retainage)} of it is retainage held)` : ""}.`;
    const plines = custs.map((c) => `<tr><td style="${B}">${esc(c.customer)} - ${k(c.amount)}${c.note ? ` - ${esc(c.note)}` : ""}</td></tr>`).join("");
    const H = ["Job", "Customer", "Rep", "Terms", "Location", "Status", "Invoice Date", "Due Date", "Invoice Amount", "Past Due Amount", "Days Past Due"];
    const dt = (v) => v ? new Date(`${v}T00:00:00`).toLocaleDateString("en-US") : "";
    const prow = pd.rows.map((r) => `<tr>${[esc(r.job), esc(r.customer), esc(r.rep || ""), esc(r.terms || ""), esc(r.location || ""), r.retainage ? "Retainage" : esc(r.status), dt(r.invoice_date), dt(r.due_date)].map((v) => `<td style="${B};text-align:center">${v}</td>`).join("")}<td style="${R}">${usd(r.invoice_amount)}</td><td style="${R}">${usd(r.past_due)}</td><td style="${B};text-align:center">${r.days_label}</td></tr>`).join("");
    const isCur = s.year === new Date().getFullYear();
    return `<div style="font:13px Calibri,Arial,sans-serif">
      ${isCur ? `<p style="margin:0 0 10px">${esc(g.sentence)}</p>` : ""}
      <p style="margin:0 0 14px">${pdLine}</p>
      <table style="border-collapse:collapse"><tr><td style="vertical-align:top">${yt(s.year, s.current, "#00ff00")}</td><td style="width:40px"></td><td style="vertical-align:top">${yt(s.prev_year, s.previous, "#00ffff")}</td></tr></table>
      <p style="font-weight:bold;margin:16px 0 4px">Past Dues ${usd(pd.total).replace(/\.\d\d$/, "")}</p>
      <table style="border-collapse:collapse;min-width:600px">${plines}</table><br>
      <table style="border-collapse:collapse"><tr>${H.map((h) => `<th style="${B}">${h}</th>`).join("")}</tr>${prow}</table></div>`;
  }

  async function copyForEmail() {
    const btn = root.querySelector("#bkCopy");
    const html = emailHtml();
    const tmp = document.createElement("div");
    tmp.innerHTML = html;
    const plain = tmp.innerText;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/html": new Blob([html], { type: "text/html" }), "text/plain": new Blob([plain], { type: "text/plain" }) })]);
    } catch (_) {
      // Older browsers: select a rendered copy and use the legacy copy command.
      tmp.style.cssText = "position:fixed;left:-9999px;top:0;background:#fff;color:#000";
      document.body.appendChild(tmp);
      const r = document.createRange(); r.selectNodeContents(tmp);
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
      document.execCommand("copy"); sel.removeAllRanges(); tmp.remove();
    }
    btn.textContent = "Copied: paste into Outlook";
    setTimeout(() => { btn.textContent = "Copy for email"; }, 2500);
  }

  try { await load(); } catch (e) { root.innerHTML = `<div class="card p-6 text-sm text-rose-700">Couldn't load: ${esc(e.message || String(e))}</div>`; }
}
