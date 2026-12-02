// Invoice & Pay Dates: every invoice, crew payment and planned expense across all
// projects, by week (backend/app/paydates/routes.py). Overdue rows stay listed
// whatever the date range. Dates are edited right here with each schedule's own
// endpoint, so the project's Billing tab, the forecast and the change alerts agree.
// "QuickBooks bills" (2026-12-01, from Project Money): bills, card charges, checks
// and credits booked to each job (GET /money/bills). Every tab can be grouped by
// week or by job.
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import { chip, C, day, money0, projectLink } from "../utils/ui.js";
import { toast } from "../utils/help.js";

const TABS = [["money", "Invoices & crew pay"], ["invoice", "Invoices"], ["crew", "Crew pay"], ["expense", "Planned expenses"], ["bills", "QuickBooks bills"]];
const BILL_WEEKS = [["4", "Last 4 weeks"], ["8", "Last 8 weeks"], ["13", "Last 13 weeks"], ["26", "Last 6 months"]];
const BILL_TYPE = { Bill: C.info, Card: C.quiet, Check: C.quiet, "Card refund": C.good, "Vendor credit": C.good };
const RANGES = [["14", "Next 2 weeks"], ["30", "Next 30 days"], ["90", "Next 90 days"], ["180", "Next 6 months"]];
const STATE = {
  overdue: ["Overdue", C.bad], late: ["Late", C.bad], no_date: ["No date", C.warn], waiting: ["Waiting on payment", C.info],
  upcoming: ["Upcoming", C.quiet], retainage: ["Retainage", C.quiet], past: ["Past week", C.quiet],
};
const TYPE = { invoice: ["Invoice", C.info], crew: ["Crew pay", C.warn], expense: ["Expense", C.quiet] };
const ENDPOINT = {
  invoice: (id) => `/invoices/milestone/${id}`, crew: (id) => `/payments/installment/${id}`, expense: (id) => `/expenses/expense-installment/${id}`,
};

const iso = (d) => d.toISOString().slice(0, 10);
const monday = (s) => { const d = new Date(`${s}T00:00:00`); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return iso(d); };

export async function payDatesPage(routeFn) {
  let saved = {};
  try { saved = JSON.parse(sessionStorage.getItem("opi_paydates") || "{}"); } catch (_) {}
  const st = { data: null, tab: saved.tab || "money", range: saved.range || "30", pm: "", crew: "", q: "", only: saved.only || "",
               group: saved.group || "week", bills: null, billWeeks: saved.billWeeks || "8" };
  const remember = () => { try { sessionStorage.setItem("opi_paydates", JSON.stringify({ tab: st.tab, range: st.range, only: st.only, group: st.group, billWeeks: st.billWeeks })); } catch (_) {} };
  async function loadBills() {
    st.bills = null;
    try { st.bills = await api(`/money/bills?weeks=${st.billWeeks}`); }
    catch (e) { st.bills = { error: e?.message || String(e), rows: [], projects: {} }; }
    if (st.tab === "bills") render();
  }

  setShell({
    title: "Invoice & Pay Dates",
    subtitle: "Every invoice to send, payment to collect, crew payment and planned expense, across all projects. Change a date here and the project's schedule changes with it.",
    bodyHtml: `<div id="pdRoot"><div class="card p-6 text-sm text-black/45">Loading every schedule…</div></div>`,
    routeFn,
  });
  const root = document.getElementById("pdRoot");

  async function load() {
    const end = new Date(); end.setDate(end.getDate() + Number(st.range));
    const start = new Date(); start.setDate(start.getDate() - 14);
    try {
      st.data = await api(`/pay-dates?start=${iso(start)}&end=${iso(end)}`);
      render();
    } catch (e) {
      root.innerHTML = `<div class="card p-6 text-sm text-rose-700">Couldn't load the schedules: ${esc(e?.message || String(e))}</div>`;
    }
  }

  const isLate = (i) => ["overdue", "late", "no_date"].includes(i.state);
  function filtered() {
    const q = st.q.trim().toLowerCase();
    return st.data.items.filter((i) => (st.tab === "money" ? i.type !== "expense" : i.type === st.tab)
      && (!st.only || (st.only === "late" ? isLate(i) : !isLate(i)))
      && (!st.pm || (i.pm || "").split(", ").includes(st.pm))
      && (!st.crew || i.crew === st.crew)
      && (!q || `${i.job} ${i.label} ${i.crew || ""} ${i.ref || ""}`.toLowerCase().includes(q)));
  }

  function kpis() {
    const s = st.data.summary;
    const tile = (label, value, caption, bad, act) => `<button type="button" class="card p-4 text-left su-kpi" data-kpi="${act}">
      <div class="text-[10px] uppercase tracking-wide font-bold text-black/45">${label}</div>
      <div class="text-2xl font-extrabold tabular-nums ${bad ? "text-rose-700" : ""}">${value}</div>
      <div class="text-xs text-black/50">${caption}</div></button>`;
    return `<div class="su-kpis">
      ${tile("Invoices overdue to send", money0(s.overdue_send), `${s.overdue_send_n} invoices past their planned date`, s.overdue_send_n > 0, "invoice:late")}
      ${tile("Payments late", money0(s.late_paid), `${s.late_paid_n} sent invoices past due`, s.late_paid_n > 0, "invoice:late")}
      ${tile("Crew pay past due", money0(s.crew_overdue), `${s.crew_overdue_n} payments not covered by a QuickBooks bill`, s.crew_overdue_n > 0, "crew:late")}
      ${tile("Coming in, 2 weeks", money0(s.in_14), "Invoices to send or collect", false, "invoice:")}
      ${tile("Going out, 2 weeks", money0(s.out_14), "Crew pay and planned expenses", false, "crew:")}
    </div>`;
  }

  function render() {
    remember();
    const items = st.data.items;
    const pms = [...new Set(items.flatMap((i) => (i.pm || "").split(", ").filter(Boolean)))].sort();
    const crews = [...new Set(items.map((i) => i.crew).filter(Boolean))].sort();
    const counts = Object.fromEntries(TABS.map(([k]) => [k, k === "bills" ? (st.bills ? st.bills.rows.length : null) : items.filter((i) => (k === "money" ? i.type !== "expense" : i.type === k)).length]));
    const bills = st.tab === "bills";
    root.innerHTML = `
      ${kpis()}
      <div class="su-bar-row">
        <div class="tabs" role="tablist">${TABS.map(([k, l]) => `<button type="button" role="tab" class="tab" data-tab="${k}" aria-selected="${st.tab === k}">${l}${counts[k] != null ? ` <span class="tab-n">${counts[k]}</span>` : ""}</button>`).join("")}</div>
      </div>
      <div class="flex flex-wrap items-center gap-2 mb-3" id="pdFilters">
        <div class="tabs" role="tablist" aria-label="Group by">${[["week", "By week"], ["job", "By job"]].map(([k, l]) => `<button type="button" role="tab" class="tab" data-group="${k}" aria-selected="${st.group === k}">${l}</button>`).join("")}</div>
        ${bills ? `<select id="pdBillWeeks" class="input text-sm !w-auto">${BILL_WEEKS.map(([k, l]) => `<option value="${k}"${k === st.billWeeks ? " selected" : ""}>${l}</option>`).join("")}</select>`
        : `<select id="pdRange" class="input text-sm !w-auto">${RANGES.map(([k, l]) => `<option value="${k}"${k === st.range ? " selected" : ""}>${l}</option>`).join("")}</select>`}
        ${bills ? "" : `<select id="pdOnly" class="input text-sm !w-auto"><option value="">Overdue and upcoming</option><option value="late"${st.only === "late" ? " selected" : ""}>Only overdue / late / undated</option><option value="ok"${st.only === "ok" ? " selected" : ""}>Only on time</option></select>`}
        <select id="pdPm" class="input text-sm !w-auto"><option value="">All PMs</option>${pms.map((p) => `<option${p === st.pm ? " selected" : ""}>${esc(p)}</option>`).join("")}</select>
        ${!bills && (st.tab === "crew" || st.tab === "money") ? `<select id="pdCrew" class="input text-sm !w-auto"><option value="">All crews</option>${crews.map((c) => `<option${c === st.crew ? " selected" : ""}>${esc(c)}</option>`).join("")}</select>` : ""}
        <input id="pdQ" class="input text-sm !w-auto flex-1 min-w-[160px] max-w-[280px]" placeholder="${bills ? "Search job, vendor, bill #" : "Search job, crew, estimate #"}" value="${esc(st.q)}">
      </div>
      <div id="pdList">${bills ? billsHtml() : listHtml()}</div>`;
    bind();
  }

  function listHtml() {
    const rows = filtered();
    if (!rows.length) return `<div class="card px-4 py-10 text-center text-sm text-black/50">Nothing in this range.</div>`;
    const today = st.data.today;
    if (st.group === "job") return byJobHtml(rows, today);
    const late = rows.filter((i) => i.date == null || (isLate(i) && i.date < today));
    late.sort((a, b) => (a.date || "9999").localeCompare(b.date || "9999"));
    const rest = rows.filter((i) => !late.includes(i));
    const groups = [];
    if (late.length) groups.push(["Overdue, late or no date", late]);
    const byWeek = {};
    for (const i of rest) (byWeek[monday(i.date)] ||= []).push(i);
    for (const w of Object.keys(byWeek).sort()) groups.push([`Week of ${day(w)}`, byWeek[w]]);
    return groups.map(([title, list]) => sectionHtml(title, list)).join("");
  }

  // One card per job: its overdue items first, then the rest by date.
  function byJobHtml(rows, today) {
    const jobs = new Map();
    for (const i of rows) { const g = jobs.get(i.entity_id) || { job: i.job, list: [] }; g.list.push(i); jobs.set(i.entity_id, g); }
    const lateOf = (i) => i.date == null || (isLate(i) && i.date < today);
    const out = [...jobs.values()].map((g) => {
      g.list.sort((a, b) => (lateOf(b) - lateOf(a)) || (a.date || "9999").localeCompare(b.date || "9999"));
      g.late = g.list.filter(lateOf).length; g.total = g.list.reduce((a, i) => a + i.amount, 0);
      return g;
    }).sort((a, b) => (b.late > 0) - (a.late > 0) || b.total - a.total);
    return out.map((g) => sectionHtml(`${g.job}${g.late ? ` · ${g.late} overdue` : ""}`, g.list)).join("");
  }

  function sectionHtml(title, list) {
    {
      const inSum = list.filter((i) => i.type === "invoice").reduce((a, i) => a + i.amount, 0);
      const outSum = list.filter((i) => i.type !== "invoice").reduce((a, i) => a + i.amount, 0);
      return `<section class="card mb-3 overflow-hidden">
        <div class="pd-head"><span class="font-extrabold text-ink-900">${esc(title)}</span>
          <span class="text-xs text-black/55 tabular-nums">${inSum ? `In ${money0(inSum)}` : ""}${inSum && outSum ? " · " : ""}${outSum ? `Out ${money0(outSum)}` : ""} · ${list.length} item${list.length === 1 ? "" : "s"}</span></div>
        ${list.slice(0, 400).map((i) => `
          <div class="pd-row" data-type="${i.type}" data-id="${i.id}">
            <div class="pd-date">${i.editable
              ? `<input type="date" class="pd-in" value="${i.date || ""}" data-field="${i.field}" aria-label="Date">`
              : `<span class="text-sm font-semibold tabular-nums text-ink-900">${i.date ? day(i.date) : "—"}</span>`}</div>
            <div class="min-w-0">
              <div class="flex flex-wrap items-center gap-1.5">${chip(...TYPE[i.type])}${chip(...(STATE[i.state] || STATE.upcoming))}<span class="text-sm font-semibold text-ink-900">${esc(i.what)}</span><span class="text-xs text-black/55">${esc(i.label || "")}</span></div>
              <a class="text-xs font-semibold text-black/70 hover:underline truncate block" href="${projectLink(i.entity_id, "billing")}">${esc(i.job)}</a>
              <div class="text-[11px] text-black/45">${esc([i.pm, i.crew, i.ref ? `Est. ${i.ref}` : null, i.due && i.type === "invoice" ? `due ${day(i.due)}` : null].filter(Boolean).join(" · "))}</div>
              <input type="text" class="pd-reason" maxlength="500" value="${esc(i.reason || "")}" placeholder="Reason…" aria-label="Reason" title="${esc(i.reason_by ? `Reason by ${i.reason_by}` : "Why this line is where it is. Saves when you leave the box.")}">
            </div>
            <div class="pd-amt tabular-nums ${i.type === "invoice" ? "text-emerald-700" : "text-ink-900"}">${i.type === "invoice" ? "+" : "−"}${money0(i.amount)}</div>
          </div>`).join("")}
        ${list.length > 400 ? `<div class="p-3 text-xs text-black/50">${list.length - 400} more: narrow the filters.</div>` : ""}
      </section>`;
    }
  }

  // QuickBooks bills tab: what QuickBooks shows booked to each job (bills, card
  // charges, checks; refunds and vendor credits as negatives), by week or by job.
  function billsHtml() {
    const b = st.bills;
    if (!b) return `<div class="card p-6 text-sm text-black/45">Loading QuickBooks bills…</div>`;
    if (b.error) return `<div class="card p-6 text-sm text-rose-700">Couldn't load the bills: ${esc(b.error)}</div>`;
    const proj = (id) => b.projects[id] || { name: `Project ${id}` };
    const q = st.q.trim().toLowerCase();
    const rows = b.rows.filter((r) => (!st.pm || (proj(r.entity_id).pm || "") === st.pm)
      && (!q || `${proj(r.entity_id).name} ${r.vendor} ${r.doc || ""} ${r.category || ""} ${r.item || ""}`.toLowerCase().includes(q)));
    if (!rows.length) return `<div class="card px-4 py-10 text-center text-sm text-black/50">No QuickBooks bills in this range.</div>`;
    const sum = (l) => l.reduce((a, r) => a + r.amount, 0);
    const groups = new Map();
    for (const r of rows) {
      const key = st.group === "job" ? r.entity_id : monday(r.date);
      (groups.get(key) || groups.set(key, []).get(key)).push(r);
    }
    const keys = [...groups.keys()].sort(st.group === "job" ? (a, b2) => sum(groups.get(b2)) - sum(groups.get(a)) : (a, b2) => b2.localeCompare(a));
    const total = sum(rows), open = rows.reduce((a, r) => a + (r.open || 0), 0);
    return `<div class="text-sm text-white/70 mb-2 tabular-nums">${money0(total)} booked to jobs since ${day(b.since)}${open > 0.5 ? ` · ${money0(open)} of bills still open` : ""} · ${rows.length} lines</div>` + keys.map((key) => {
      const list = groups.get(key).sort((x, y) => y.date.localeCompare(x.date) || y.amount - x.amount);
      const crew = sum(list.filter((r) => r.kind === "crew")), exp = sum(list.filter((r) => r.kind === "expense"));
      const title = st.group === "job" ? esc(proj(key).name) : `Week of ${day(key)}`;
      return `<section class="card mb-3 overflow-hidden">
        <div class="pd-head"><span class="font-extrabold text-ink-900">${st.group === "job" ? `<a class="hover:underline" href="${projectLink(key, "financials")}">${title}</a> <span class="text-xs font-normal text-black/50">${esc(proj(key).pm || "No PM")}</span>` : title}</span>
          <span class="text-xs text-black/55 tabular-nums">${money0(sum(list))} · crew ${money0(crew)} · expenses ${money0(exp)}</span></div>
        <div class="overflow-x-auto"><table class="w-full text-sm"><tbody>${list.slice(0, 400).map((r) => `<tr class="border-t border-black/[0.05]">
          <td class="py-1.5 px-4 tabular-nums text-black/60 whitespace-nowrap">${day(r.date)}</td>
          ${st.group === "job" ? "" : `<td class="py-1.5 pr-3"><a class="font-semibold text-ink-900 hover:underline" href="${projectLink(r.entity_id, "financials")}">${esc(proj(r.entity_id).name)}</a></td>`}
          <td class="py-1.5 pr-3 text-black/75">${r.kind === "crew" ? "Crew" : esc(r.category || "Expense")} · ${esc(r.vendor)}${r.doc ? ` <span class="text-[11px] text-black/40">#${esc(r.doc)}</span>` : ""}</td>
          <td class="py-1.5 pr-3 whitespace-nowrap">${chip(r.type, BILL_TYPE[r.type] || C.quiet)}${r.open > 0.5 ? ` ${chip(`${money0(r.open)} open`, C.warn, r.due ? `Due ${day(r.due)}` : "")}` : ""}</td>
          <td class="py-1.5 px-4 text-right tabular-nums font-semibold">${money0(r.amount)}</td></tr>`).join("")}</tbody></table></div>
      </section>`;
    }).join("");
  }

  function bind() {
    root.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => { st.tab = b.dataset.tab; render(); if (st.tab === "bills" && !st.bills) loadBills(); }));
    root.querySelectorAll("[data-group]").forEach((b) => b.addEventListener("click", () => { st.group = b.dataset.group; render(); }));
    root.querySelector("#pdBillWeeks")?.addEventListener("change", (e) => { st.billWeeks = e.target.value; remember(); loadBills(); render(); });
    root.querySelectorAll("[data-kpi]").forEach((b) => b.addEventListener("click", () => {
      const [t, o] = b.dataset.kpi.split(":"); st.tab = t; st.only = o; render();
    }));
    root.querySelector("#pdRange")?.addEventListener("change", (e) => { st.range = e.target.value; root.querySelector("#pdList").innerHTML = `<div class="card p-6 text-sm text-black/45">Loading…</div>`; load(); });
    root.querySelector("#pdOnly")?.addEventListener("change", (e) => { st.only = e.target.value; render(); });
    root.querySelector("#pdPm").addEventListener("change", (e) => { st.pm = e.target.value; render(); });
    root.querySelector("#pdCrew")?.addEventListener("change", (e) => { st.crew = e.target.value; render(); });
    const q = root.querySelector("#pdQ");
    q.addEventListener("input", () => { st.q = q.value; root.querySelector("#pdList").innerHTML = st.tab === "bills" ? billsHtml() : listHtml(); bindRows(); });
    bindRows();
  }
  function bindRows() {
    root.querySelectorAll(".pd-reason").forEach((inp) => inp.addEventListener("change", async () => {
      const row = inp.closest(".pd-row");
      const { type, id } = row.dataset;
      const item = st.data.items.find((i) => i.type === type && String(i.id) === id);
      try {
        const r = await api(`/pay-dates/${type}/${id}/reason`, { method: "POST", body: JSON.stringify({ note: inp.value }) });
        if (item) item.reason = r.note || "";
        toast(r.note ? "Reason saved." : "Reason cleared.");
      } catch (e) { toast(`Couldn't save the reason: ${(e?.message || "").slice(0, 120)}`); }
    }));
    root.querySelectorAll(".pd-in").forEach((inp) => inp.addEventListener("change", async () => {
      const row = inp.closest(".pd-row");
      const { type, id } = row.dataset;
      const item = st.data.items.find((i) => i.type === type && String(i.id) === id);
      const old = item.date;
      try {
        await api(ENDPOINT[type](id), { method: "PATCH", body: JSON.stringify({ [inp.dataset.field]: inp.value || "" }) });
        item.date = inp.value || null;
        if (item.date && item.date >= st.data.today && ["overdue", "no_date"].includes(item.state)) item.state = "upcoming";
        toast(`Moved to ${item.date ? day(item.date) : "no date"}. The project's schedule is updated${type === "expense" ? "" : " and its PM will be told"}.`);
        root.querySelector("#pdList").innerHTML = listHtml(); bindRows();
      } catch (e) {
        inp.value = old || "";
        toast(`Couldn't change the date: ${(e?.message || "").slice(0, 120)}`);
      }
    }));
  }

  load();
  if (st.tab === "bills") loadBills();
}
