// Financials > Projects ledger (#/financials?tab=ledger), rebuilt 12/8/26.
// Every QuickBooks project's money in one table: contract, invoiced, open A/R,
// estimated cost, actual cost, profit and margin. Same numbers as before (the
// project_financial_summary table refreshed at each QuickBooks sync; checked 12/8
// against the job-cost dataset Margins and Project Money use: identical for every
// job both have). Filter by status, PM, open A/R; search; sort any column; click a
// row for its cost by item and links to where the work lives (Projects Dashboard,
// Project Setup, Contractor Payments, the project record). Export sends the rows
// shown to the Financials Excel export.
// The old ledger page (pages/projects.js) stays reachable from the footer link
// until this one is signed off.
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import { chip, C, day, money0, kpis, projectLink } from "../utils/ui.js";
import { finNotesHtml, wireFinNotes } from "../utils/fin-notes.js";
import "../utils/jt-view.js";
import { finTabsHtml } from "../utils/fin-tabs.js";
import { exportFinancialRows } from "../utils/financial-export.js";

const nice = (s) => { const t = String(s || "—").replace(/_/g, " "); return t.charAt(0).toUpperCase() + t.slice(1); };
const pct = (p, base) => (base > 0 ? (p / base) * 100 : null);
const TONE = { good: C.good, warn: C.warn, bad: C.bad, info: C.info };
const COLS = [
  ["name", "Project", "l"], ["status", "Status", "l"], ["pm", "PM", "l"], ["dates", "Dates", "l"],
  ["contract", "Contract", "r"], ["invoiced", "Invoiced", "r"], ["ar", "Open A/R", "r"],
  ["est_cost", "Est. cost", "r"], ["cost", "Actual cost", "r"], ["profit", "Profit", "r"], ["margin", "Margin", "r"],
];

export async function finLedgerPage(routeFn) {
  const st = { rows: [], status: "all", pm: "", q: "", arOnly: false, sort: "dates", dir: -1, open: null, items: {}, limit: 100 };
  setShell({
    title: "Financials",
    subtitle: "Every project's contract, invoiced, open balance, estimated cost, actual cost and profit, from QuickBooks.",
    routeFn,
    bodyHtml: `${finTabsHtml("ledger")}<div id="flRoot"><div class="card p-6 text-sm text-black/45">Loading projects…</div></div>`,
  });
  const root = document.getElementById("flRoot");

  async function load() {
    const [b, f] = await Promise.all([api("/projects/basic"), api("/projects/financials")]);
    const fin = new Map((f.financials || []).map((x) => [String(x.project_qbo_id), x]));
    st.rows = (b.projects || []).map((p) => {
      const x = fin.get(String(p.project_qbo_id)) || {};
      const invoiced = +x.invoice_line_amt || 0, cost = +x.expense_line_amt || 0;
      const life = p.life || {};
      return {
        id: String(p.project_qbo_id), name: p.project_name || "", status: nice(life.label || p.project_status), tone: life.tone || "quiet",
        why: life.why || "", pm: p.primary_project_manager || "", crew: p.primary_work_crew || "",
        start: p.start_date, end: p.true_end_date || p.end_date,
        contract: +x.estimate_line_amt || 0, invoiced, ar: +x.invoice_balance_amt || 0, open_n: +x.open_invoice_count || 0,
        est_cost: +x.estimate_cost_amt || 0, cost, profit: invoiced - cost,
        margin: invoiced > 0 && cost > 0 ? pct(invoiced - cost, invoiced) : null,
      };
    });
    render();
  }

  function filtered() {
    const q = st.q.trim().toLowerCase();
    return st.rows.filter((r) => (st.status === "all" || r.status === st.status) && (!st.pm || r.pm === st.pm)
      && (!st.arOnly || r.ar > 0.005) && (!q || r.name.toLowerCase().includes(q) || r.pm.toLowerCase().includes(q) || r.crew.toLowerCase().includes(q)));
  }
  function sorted(list) {
    const k = st.sort, d = st.dir;
    const val = (r) => (k === "dates" ? (r.start || "") : r[k]);
    return [...list].sort((a, b) => {
      const x = val(a), y = val(b);
      if (x == null && y == null) return 0;
      if (x == null) return 1;
      if (y == null) return -1;
      return (typeof x === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true })) * d;
    });
  }

  function render() {
    const list = sorted(filtered());
    const t = list.reduce((a, r) => ({ c: a.c + r.contract, i: a.i + r.invoiced, ar: a.ar + r.ar, ec: a.ec + r.est_cost, ac: a.ac + r.cost }), { c: 0, i: 0, ar: 0, ec: 0, ac: 0 });
    const counts = {};
    st.rows.forEach((r) => { counts[r.status] = (counts[r.status] || 0) + 1; });
    const statuses = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
    const pms = [...new Set(st.rows.map((r) => r.pm).filter(Boolean))].sort();
    const margin = pct(t.i - t.ac, t.i), planned = pct(t.c - t.ec, t.c);
    const shown = list.slice(0, st.limit);
    root.innerHTML = `
      ${kpis([
        { label: "Contract", value: money0(t.c), caption: `${list.length} projects · accepted estimates` },
        { label: "Invoiced", value: money0(t.i), caption: `${money0(t.c - t.i)} left to bill` },
        { label: "Open A/R", value: money0(t.ar), caption: `${list.reduce((a, r) => a + r.open_n, 0)} open invoices` },
        { label: "Cost so far", value: money0(t.ac), caption: `Estimated ${money0(t.ec)}` },
        { label: "Profit so far", value: money0(t.i - t.ac), caption: `${margin == null ? "—" : `${margin.toFixed(1)}%`} of invoiced · planned ${planned == null ? "—" : `${planned.toFixed(1)}%`}`, bad: t.i - t.ac < 0 },
      ])}
      <div class="flex flex-wrap items-center gap-2 mt-4 mb-3">
        <div class="tabs" role="tablist" aria-label="Status" id="flStatus">${[["all", `All ${st.rows.length}`], ...statuses.map((s) => [s, `${s} ${counts[s]}`])].map(([k, l]) =>
          `<button type="button" role="tab" class="tab" data-st="${esc(k)}" aria-selected="${st.status === k}">${esc(l)}</button>`).join("")}</div>
      </div>
      <div class="flex flex-wrap items-center gap-2 mb-3">
        <input id="flQ" class="input !w-64" placeholder="Search project, PM or crew" value="${esc(st.q)}" aria-label="Search">
        <select id="flPm" class="input !w-auto" aria-label="PM"><option value="">All PMs</option>${pms.map((p) => `<option${p === st.pm ? " selected" : ""}>${esc(p)}</option>`).join("")}</select>
        <label class="inline-flex items-center gap-2 text-sm text-white/80"><input type="checkbox" id="flAr"${st.arOnly ? " checked" : ""}> Open A/R only</label>
        <span class="flex-1"></span>
        <button type="button" class="pd-btn" id="flExport">Export ${list.length} to Excel</button>
      </div>
      <section class="card overflow-hidden">
        <div class="overflow-x-auto"><table class="fl-t">
          <thead><tr>${COLS.map(([k, l, a]) => `<th class="${a === "r" ? "r" : ""}"><button type="button" class="fl-sort" data-sort="${k}" aria-sort="${st.sort === k ? (st.dir > 0 ? "ascending" : "descending") : "none"}">${l}${st.sort === k ? (st.dir > 0 ? " ▲" : " ▼") : ""}</button></th>`).join("")}</tr></thead>
          <tbody>${shown.map(rowHtml).join("") || `<tr><td colspan="${COLS.length}" class="text-center text-black/50 py-8">No projects match.</td></tr>`}</tbody>
          ${list.length ? `<tfoot><tr><td colspan="4">Total · ${list.length} projects</td><td class="r">${money0(t.c)}</td><td class="r">${money0(t.i)}</td><td class="r">${money0(t.ar)}</td><td class="r">${money0(t.ec)}</td><td class="r">${money0(t.ac)}</td><td class="r">${money0(t.i - t.ac)}</td><td class="r">${margin == null ? "—" : `${margin.toFixed(1)}%`}</td></tr></tfoot>` : ""}
        </table></div>
        ${list.length > st.limit ? `<div class="px-4 py-3 border-t border-black/10 text-sm text-black/55">Showing ${st.limit} of ${list.length}. <button type="button" class="pd-btn ml-2" id="flMore">Show all</button></div>` : ""}
      </section>
      <p class="text-xs text-white/50 mt-3" style="max-width:60rem">Contract = accepted estimates in QuickBooks. Invoiced and cost = QuickBooks invoices, and the bills, checks and card charges tagged to the project, refreshed at each QuickBooks sync. Profit so far = invoiced minus cost, so a job still being billed shows low until it's done; finished jobs' margins are on the Margins &amp; job cost tab. Status comes from Project Setup and Closeout.
        <a class="text-white/70 underline" href="#/financials?tab=ledger&amp;v=old">Open the old ledger</a></p>${finNotesHtml()}`;
    bind();
  }

  function rowHtml(r) {
    const open = st.open === r.id;
    const dates = r.start ? `${day(r.start)}${r.end && r.end !== r.start ? ` – ${day(r.end)}` : ""}` : "—";
    return `<tr class="fl-row${open ? " open" : ""}" data-row="${esc(r.id)}" tabindex="0" aria-expanded="${open}">
        <td class="fl-name"><span class="text-black/35 mr-1">${open ? "▾" : "▸"}</span><a href="#/pm/project/${encodeURIComponent(r.id)}" class="font-semibold text-ink-900 hover:underline" title="Open in the Projects Dashboard">${esc(r.name)}</a>${r.crew ? `<div class="text-[11px] text-black/45 truncate" style="max-width:300px">${esc(r.crew)}</div>` : ""}</td>
        <td>${chip(r.status, TONE[r.tone] || C.quiet, r.why)}</td>
        <td class="whitespace-nowrap">${esc(r.pm || "—")}</td>
        <td class="whitespace-nowrap tabular-nums text-black/60">${dates}</td>
        <td class="r">${money0(r.contract)}</td><td class="r">${money0(r.invoiced)}</td>
        <td class="r ${r.ar > 0.005 ? "font-semibold text-ink-900" : "text-black/35"}">${r.ar > 0.005 ? money0(r.ar) : "—"}</td>
        <td class="r text-black/60">${money0(r.est_cost)}</td><td class="r">${money0(r.cost)}</td>
        <td class="r ${r.profit < 0 ? "text-rose-700 font-semibold" : ""}">${money0(r.profit)}</td>
        <td class="r font-bold ${r.margin == null ? "text-black/35" : r.margin < 10 ? "text-rose-700" : r.margin < 20 ? "text-amber-700" : "text-emerald-700"}">${r.margin == null ? "—" : `${r.margin.toFixed(1)}%`}</td>
      </tr>${open ? `<tr class="fl-detail"><td colspan="${COLS.length}">${detailHtml(r)}</td></tr>` : ""}`;
  }

  function detailHtml(r) {
    const d = st.items[r.id];
    const links = `<div class="flex flex-wrap gap-2 mb-3">
        <a class="pd-btn" href="#/pm/project/${encodeURIComponent(r.id)}">Projects Dashboard</a>
        <a class="pd-btn" href="#/setup?job=${encodeURIComponent(r.id)}">Project Setup</a>
        <a class="pd-btn" href="#/crew-payments?job=${encodeURIComponent(r.id)}">Contractor Payments</a>
        <a class="pd-btn" href="#/pay-dates">Invoice &amp; Pay Dates</a>
        <a class="pd-btn" href="${projectLink(r.id, "financials")}">Project record</a></div>`;
    if (!d) return `${links}<div class="text-sm text-black/45">Loading cost by item…</div>`;
    if (d.error) return `${links}<div class="text-sm text-rose-700">${esc(d.error)}</div>`;
    const items = d.items.filter((it) => [d.estimate_line, d.estimate_cost, d.invoice_line, d.expense_line].some((m) => Math.abs(+m[it] || 0) > 0.005));
    if (!items.length) return `${links}<div class="text-sm text-black/50">Nothing estimated, invoiced or spent by item yet.</div>`;
    const sum = (m) => items.reduce((a, it) => a + (+m[it] || 0), 0);
    return `${links}<div class="overflow-x-auto"><table class="fl-items"><thead><tr><th>Item</th><th class="r">Estimate</th><th class="r">Est. cost</th><th class="r">Invoiced</th><th class="r">Actual cost</th><th class="r">Cost vs est.</th></tr></thead>
      <tbody>${items.map((it) => {
        const ec = +d.estimate_cost[it] || 0, ac = +d.expense_line[it] || 0, diff = ac - ec;
        return `<tr><td>${esc(it)}</td><td class="r">${money0(d.estimate_line[it])}</td><td class="r">${money0(ec)}</td><td class="r">${money0(d.invoice_line[it])}</td><td class="r">${money0(ac)}</td>
          <td class="r ${diff > 0.5 ? "text-rose-700 font-semibold" : "text-black/50"}">${Math.abs(diff) < 0.5 ? "—" : `${diff > 0 ? "+" : ""}${money0(diff)}`}</td></tr>`;
      }).join("")}</tbody>
      <tfoot><tr><td>Total</td><td class="r">${money0(sum(d.estimate_line))}</td><td class="r">${money0(sum(d.estimate_cost))}</td><td class="r">${money0(sum(d.invoice_line))}</td><td class="r">${money0(sum(d.expense_line))}</td><td class="r">${money0(sum(d.expense_line) - sum(d.estimate_cost))}</td></tr></tfoot></table></div>`;
  }

  async function openRow(id) {
    st.open = st.open === id ? null : id;
    render();
    if (st.open && !st.items[id]) {
      try { st.items[id] = await api("/projects/financials/by-item", { method: "POST", body: JSON.stringify({ project_qbo_ids: [id] }) }); }
      catch (e) { st.items[id] = { error: `Couldn't load: ${e.message || e}` }; }
      if (st.open === id) render();
    }
  }

  function bind() {
    wireFinNotes(root);
    root.querySelectorAll("[data-st]").forEach((b) => b.addEventListener("click", () => { st.status = b.dataset.st; st.open = null; render(); }));
    root.querySelectorAll("[data-sort]").forEach((b) => b.addEventListener("click", () => {
      const k = b.dataset.sort;
      if (st.sort === k) st.dir = -st.dir; else { st.sort = k; st.dir = ["name", "status", "pm", "dates"].includes(k) ? 1 : -1; }
      render();
    }));
    const q = root.querySelector("#flQ");
    let t = null;
    q.addEventListener("input", () => { clearTimeout(t); t = setTimeout(() => { st.q = q.value; render(); const n = root.querySelector("#flQ"); n.focus(); n.setSelectionRange(n.value.length, n.value.length); }, 200); });
    root.querySelector("#flPm").addEventListener("change", (e) => { st.pm = e.target.value; render(); });
    root.querySelector("#flAr").addEventListener("change", (e) => { st.arOnly = e.target.checked; render(); });
    root.querySelector("#flMore")?.addEventListener("click", () => { st.limit = 100000; render(); });
    root.querySelector("#flExport").addEventListener("click", async (e) => {
      const ids = sorted(filtered()).map((r) => r.id);
      if (!ids.length) return;
      e.target.disabled = true;
      try { await exportFinancialRows(ids, [st.status !== "all" ? st.status : null, st.pm || null, st.arOnly ? "open A/R" : null, st.q ? `"${st.q}"` : null].filter(Boolean).join(", ") || "all projects"); }
      catch (err) { alert(`The export failed: ${err?.message || err}`); }
      e.target.disabled = false;
    });
    root.querySelectorAll("tr[data-row]").forEach((tr) => {
      tr.addEventListener("click", (e) => { if (e.target.closest("a, button")) return; openRow(tr.dataset.row); });
      tr.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.target.closest("a, button")) openRow(tr.dataset.row); });
    });
  }

  try { await load(); } catch (e) { root.innerHTML = `<div class="card p-6 text-sm text-rose-700">Couldn't load: ${esc(e.message || String(e))}</div>`; }
}
