import { api, hasCapability } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml } from "../utils/html.js";
import { exportFinancialRows } from "../utils/financial-export.js";
import { finTabsHtml } from "../utils/fin-tabs.js";

// Financials > Projects ledger (#/financials?tab=ledger). Stage = the job's
// derived status (projects/lifecycle.py, on /projects/basic as r.life):
// under way = set up through on hold, finished = closing or closed (Closeout's
// definition), closed out = Closeout signed off.
const STAGES = [["all", "All jobs", null], ["active", "Under way", ["setup", "ready", "in_progress", "on_hold"]],
                ["finished", "Finished", ["closing", "closed"]], ["closed", "Closed out", ["closed"]]];
const inStage = (r, k) => { const st = STAGES.find(([x]) => x === k); return !st || !st[2] || st[2].includes(r.life?.status); };

export async function projectsPage(routeFn) {
  // Data loads progressively AFTER the shell is rendered:
  //   /projects/basic      — fast: names, statuses, PMs, crews, dates, files
  //   /projects/financials — slower: per-project money aggregates, merged in
  let rows = [];

  // Date filters are { from:"", to:"" }; text/dropdown filters are strings;
  // numeric range filters are { min:"", max:"" }.
  const state = {
    q:                "",
    stage:            (() => { try { return localStorage.getItem("opi_ledger_stage") || "all"; } catch (_) { return "all"; } })(),
    sortKey:          "project_name",
    sortDir:          "asc",
    openFilter:       null,
    loadingBasic:     true,
    financialsLoaded: false,
    filters: {
      project_name:         "",
      all_statuses:         [],
      all_project_managers: [],
      all_work_crews:       [],
      all_start_dates:      { from: "", to: "" },
      all_end_dates:        { from: "", to: "" },
      estimate_cost_amt:    { min: "", max: "" },
      estimate_line_amt:    { min: "", max: "" },
      invoice_line_amt:     { min: "", max: "" },
      invoice_balance_amt:  { min: "", max: "" },
      expense_line_amt:     { min: "", max: "" },
      cost_diff_amt:        { min: "", max: "" },
      cost_diff_pct:        { min: "", max: "" },
      actual_profit:        { min: "", max: "" },
      actual_profit_pct:    { min: "", max: "" },
      projected_profit:     { min: "", max: "" },
      projected_profit_pct: { min: "", max: "" },
    },
  };

  const NUMERIC_COLS = [
    "estimate_cost_amt","estimate_line_amt","invoice_line_amt","invoice_balance_amt",
    "expense_line_amt","cost_diff_amt","cost_diff_pct",
    "actual_profit","actual_profit_pct","projected_profit","projected_profit_pct",
  ];
  const DATE_COLS        = ["all_start_dates","all_end_dates"];
  const PCT_COLS         = ["actual_profit_pct","projected_profit_pct","cost_diff_pct"];
  const MULTISELECT_COLS = ["all_statuses","all_project_managers","all_work_crews"];

  // ── formatting ─────────────────────────────────────────────────────────────

  function normalize(v) { return (v ?? "").toString().trim().toLowerCase(); }

  function $$(v) {
    const n = Math.round(Number(v) || 0);
    return "$" + Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 0 });
  }

  function fmtAmt(v) {
    if (v == null || v === "") return '<span class="text-black/30">—</span>';
    const n = Number(v);
    if (Number.isNaN(n) || n === 0) return '<span class="text-black/30">$0</span>';
    return $$(n);
  }

  function fmtSigned(v) {
    if (v == null || v === "") return '<span class="text-black/30">—</span>';
    const n = Number(v);
    if (Number.isNaN(n)) return '<span class="text-black/30">—</span>';
    return `${n < 0 ? "-" : "+"}${$$(Math.abs(n))}`;
  }

  function fmtPctSigned(v) {
    if (v == null || v === "") return '<span class="text-black/30">—</span>';
    const n = Number(v);
    if (Number.isNaN(n)) return '<span class="text-black/30">—</span>';
    return `${n >= 0 ? "+" : ""}${(n * 100).toFixed(1)}%`;
  }

  function colorClass(v) {
    const n = Number(v);
    if (v == null || v === "" || Number.isNaN(n)) return "text-black/50";
    if (n > 0) return "text-emerald-700";
    if (n < 0) return "text-red-600";
    return "text-black/60";
  }

  // Status = the job's derived status (projects/lifecycle.py), the same one
  // Setup, Closeout, the PM Portal and Ashley's Tracker show (2026-12-01).
  const LIFE = { setup: "Setup", ready: "Ready", in_progress: "In progress", on_hold: "On hold",
                 closing: "Finished", closed: "Closed out", canceled: "Canceled" };
  function statusLabel(s) {
    if (LIFE[s]) return LIFE[s];
    return s === "not_started"     ? "Not Started"    :
           s === "in_progress"     ? "In Progress"    :
           s === "on_hold"         ? "On Hold"        :
           s === "completed"       ? "Completed"      :
           s === "canceled"        ? "Canceled"       :
           s === "needs_attention" ? "Needs Attn"     : s;
  }

  function statusBadges(statusStr, why = "") {
    if (!statusStr) return '<span class="text-black/30">—</span>';
    return statusStr.split(",").map(s => s.trim()).filter(Boolean).map(s => {
      const cls =
        s === "setup" || s === "on_hold" ? "bg-kpi-attention-bg border-kpi-attention-bd text-kpi-attention-text" :
        s === "closing" || s === "closed" ? "bg-kpi-completed-bg border-kpi-completed-bd text-kpi-completed-text" :
        s === "in_progress"     ? "bg-kpi-inProgress-bg border-kpi-inProgress-bd text-kpi-inProgress-text" :
        s === "completed"       ? "bg-kpi-completed-bg  border-kpi-completed-bd  text-kpi-completed-text"  :
        s === "canceled"        ? "bg-red-50 border-red-200 text-red-700"                                  :
        s === "needs_attention" ? "bg-kpi-attention-bg  border-kpi-attention-bd  text-kpi-attention-text"  :
                                  "bg-kpi-notStarted-bg border-kpi-notStarted-bd text-kpi-notStarted-text";
      return `<span class="inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold whitespace-nowrap ${cls}"${why ? ` title="${escapeHtml(why)}"` : ""}>${escapeHtml(statusLabel(s))}</span>`;
    }).join(" ");
  }

  // ── stacked dates: split "2025-02-10, 2025-03-15" into vertical lines ─────
  function stackDates(commaSeparated) {
    if (!commaSeparated) return "—";
    const parts = commaSeparated.split(",").map(d => d.trim()).filter(Boolean);
    if (!parts.length) return "—";
    return parts.map(d => `<div>${escapeHtml(d)}</div>`).join("");
  }

  // ── loading placeholders — shown until financial data arrives ─────────────
  const skelInline = `<span class="text-black/20">…</span>`;
  const finAmt       = v => state.financialsLoaded ? fmtAmt(v)       : skelInline;
  const finSigned    = v => state.financialsLoaded ? fmtSigned(v)    : skelInline;
  const finPctSigned = v => state.financialsLoaded ? fmtPctSigned(v) : skelInline;

  function skeletonKpiStrip() {
    const card = "rounded-2xl border border-black/10 bg-white px-4 py-3 flex flex-col gap-1 text-ink-900";
    const lbl  = "text-[10px] font-bold text-black/40 uppercase tracking-wide";
    const bar  = `<span class="inline-block h-6 w-24 rounded bg-black/10 animate-pulse"></span>`;
    const sub  = `<span class="text-[10px] text-black/30">Loading…</span>`;
    return ["Estimate","Invoice","Expense","Profit"].map(label => `
      <div class="${card}">
        <div class="${lbl}">${label}</div>
        <div>${bar}</div>
        <div>${sub}</div>
      </div>
    `).join("");
  }

  // ── KPI strip ─────────────────────────────────────────────────────────────
  // All colours are explicit — never rely on inheritance from body (text-white).

  function renderKpiStrip(list) {
    if (!state.financialsLoaded) {
      document.getElementById("kpiStrip").innerHTML = skeletonKpiStrip();
      return;
    }
    const ec  = list.reduce((s, r) => s + Number(r.estimate_cost_amt    || 0), 0);
    const el  = list.reduce((s, r) => s + Number(r.estimate_line_amt    || 0), 0);
    const inv = list.reduce((s, r) => s + Number(r.invoice_line_amt     || 0), 0);
    const exp = list.reduce((s, r) => s + Number(r.expense_line_amt     || 0), 0);
    const bal = list.reduce((s, r) => s + Number(r.invoice_balance_amt  || 0), 0);
    const openInv = list.reduce((s, r) => s + Number(r.open_invoice_count  || 0), 0);
    const ap  = inv - exp;
    const apP = inv !== 0 ? ap / inv : null;
    // Planned profit = contract − planned cost, the same as the "Projected Profit"
    // column and every other page (jobcost/service.py job_money, 2026-11-30).
    const pp  = el - ec;
    const ppP = el !== 0 ? pp / el : null;
    const invVsEst   = inv - el;
    const estVsExp   = ec - exp;   // Est.Cost − Expense (budget vs actual spend)

    function pct(p) {
      if (p == null) return "";
      const col = p > 0 ? "text-emerald-700" : p < 0 ? "text-red-600" : "text-black/50";
      return `<span class="${col} text-sm font-semibold ml-1">${p >= 0 ? "+" : ""}${(p * 100).toFixed(1)}%</span>`;
    }
    function sa(n) {
      const col = n > 0 ? "text-emerald-700" : n < 0 ? "text-red-600" : "text-black/50";
      return `<span class="${col} text-sm font-bold">${n >= 0 ? "+" : "-"}${$$(Math.abs(n))}</span>`;
    }

    // Below sm: cards are a horizontal 2-column split (main on left, secondary on right) for compactness.
    // At sm+ and lg+: revert to the stacked, padded layout the desktop expects.
    const card    = "rounded-2xl border border-black/10 bg-white px-3 py-2.5 sm:px-4 sm:py-3 flex flex-row sm:flex-col items-stretch gap-3 sm:gap-1 text-ink-900";
    const lbl     = "text-[10px] font-bold text-black/40 uppercase tracking-wide";
    const main    = "text-base sm:text-lg font-extrabold leading-tight text-ink-900";
    const sub     = "text-[10px] text-black/40";
    const subHide = "text-[10px] text-black/40 hidden sm:block";
    // Left column on mobile / full row on desktop
    const left    = "flex-1 min-w-0";
    // Right column on mobile / hr-separated section on desktop
    const right   = "sm:mt-1.5 sm:pt-1.5 sm:border-t sm:border-black/5 text-right sm:text-left shrink-0 sm:shrink min-w-0";

    document.getElementById("kpiStrip").innerHTML = `
      <div class="${card} cursor-pointer hover:border-black/20 hover:shadow-sm transition-shadow" data-kpi-card="estimate">
        <div class="${left}">
          <div class="${lbl}">Estimate</div>
          <div class="${main}">${$$(el)}</div>
          <div class="${subHide}">Contract amount</div>
        </div>
        <div class="${right}">
          <div class="${sub}">Cost basis</div>
          <div class="text-sm font-bold text-black/70">${$$(ec)}</div>
        </div>
      </div>

      <div class="${card} cursor-pointer hover:border-black/20 hover:shadow-sm transition-shadow" data-kpi-card="invoice">
        <div class="${left}">
          <div class="${lbl}">Invoice</div>
          <div class="${main}">${$$(inv)}</div>
          <div class="${subHide}">Billed to date</div>
        </div>
        <div class="${right}">
          <div class="flex sm:items-baseline sm:justify-between gap-3 flex-col sm:flex-row items-end sm:items-baseline">
            <div class="text-right sm:text-left">
              <div class="${sub}">vs Est.</div>
              ${sa(invVsEst)}
            </div>
            <div class="text-right">
              <div class="${sub}">AR Balance</div>
              <div class="text-sm font-bold ${bal > 0 ? "text-amber-600" : "text-black/50"}">${$$(bal)}</div>
              ${openInv > 0 ? `<div class="${sub} mt-0.5 hidden sm:block">${openInv} open invoice${openInv === 1 ? "" : "s"}</div>` : ""}
            </div>
          </div>
        </div>
      </div>

      <div class="${card} cursor-pointer hover:border-black/20 hover:shadow-sm transition-shadow" data-kpi-card="expense">
        <div class="${left}">
          <div class="${lbl}">Expense</div>
          <div class="${main}">${$$(exp)}</div>
          <div class="${subHide}">Costs posted</div>
        </div>
        <div class="${right}">
          <div class="${sub}">Est. Cost − Expense</div>
          ${sa(estVsExp)}
        </div>
      </div>

      <div class="${card} cursor-pointer hover:border-black/20 hover:shadow-sm transition-shadow" data-kpi-card="profit">
        <div class="${left}">
          <div class="${lbl}">Profit</div>
          <div class="flex items-baseline gap-1">
            <div class="text-base sm:text-lg font-extrabold leading-tight ${ap > 0 ? "text-emerald-700" : ap < 0 ? "text-red-600" : "text-ink-900"}">${$$(ap)}</div>
            ${pct(apP)}
          </div>
          <div class="${subHide}">Actual (Invoiced − Cost)</div>
        </div>
        <div class="${right}">
          <div class="${sub}">Planned (Contract − Est. Cost)</div>
          <div class="flex items-baseline gap-1 justify-end sm:justify-start">
            <div class="text-sm font-bold ${pp > 0 ? "text-emerald-700" : pp < 0 ? "text-red-600" : "text-black/70"}">${$$(pp)}</div>
            ${pct(ppP)}
          </div>
        </div>
      </div>`;
  }

  // ── filter helpers ─────────────────────────────────────────────────────────

  function sortArrow(key) {
    return state.sortKey === key ? (state.sortDir === "asc" ? " ▲" : " ▼") : "";
  }

  function filterIcon(active = false) {
    return `
      <svg class="shrink-0 size-3.5 ${active ? "text-black" : ""}"
        xmlns="http://www.w3.org/2000/svg" width="24" height="24"
        viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
        stroke-linecap="round" stroke-linejoin="round">
        <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon>
      </svg>`;
  }

  function isFilterActive(key) {
    const f = state.filters[key];
    if (f == null) return false;
    if (Array.isArray(f)) return f.length > 0;
    if (typeof f === "object") {
      if ("from" in f) return !!(f.from || f.to);
      return !!(f.min || f.max);
    }
    return !!f;
  }

  function getOptions(field) {
    const set = new Set();
    rows.forEach(r =>
      (r[field] || "").split(",").map(x => x.trim()).filter(Boolean).forEach(x => set.add(x))
    );
    return [...set].sort((a, b) => a.localeCompare(b));
  }

  // ── filter portal — position:fixed so it escapes overflow clipping ─────────

  function openFilterMenu(key, anchorEl) {
    document.getElementById("filterMenuPortal")?.remove();
    if (!key || !anchorEl) return;

    const rect   = anchorEl.getBoundingClientRect();
    const menuW  = 230;
    const winW   = window.innerWidth;
    let   left   = rect.left;
    if (left + menuW > winW - 8) left = Math.max(8, winW - menuW - 8);
    const top = rect.bottom + 4;

    const footer = `
      <div class="mt-2.5 flex justify-end gap-1.5">
        <button type="button"
          class="inline-flex items-center rounded-lg border border-black/10 bg-white px-2.5 py-1 text-xs font-semibold hover:bg-black/5"
          data-portal-clear="${key}">Clear</button>
        <button type="button" class="btn-primary text-xs px-2.5 py-1" data-portal-close="1">Done</button>
      </div>`;

    let content = "";

    if (key === "project_name") {
      content = `
        <div class="text-[10px] font-bold text-black/40 mb-1.5">Filter Project</div>
        <input type="text" class="input text-xs py-1" data-portal-input="${key}"
          value="${escapeHtml(state.filters[key] || "")}" placeholder="Type to filter…" />
        ${footer}`;

    } else if (MULTISELECT_COLS.includes(key)) {
      const titleMap = { all_statuses: "Filter Status", all_project_managers: "Filter PM", all_work_crews: "Filter Crew" };
      const rawOpts = key === "all_statuses"
        ? Object.entries(LIFE).map(([value, label]) => ({ value, label }))
        : getOptions(key).map(x => ({ value: x, label: x }));
      const selected = state.filters[key] || [];
      const optRows = rawOpts.map(({ value, label }) => {
        const checked = selected.includes(value);
        return `
          <label class="flex items-center gap-2.5 px-2 py-1.5 rounded-lg hover:bg-black/[0.04] cursor-pointer select-none">
            <span class="flex h-4 w-4 shrink-0 items-center justify-center rounded border ${checked ? "bg-black border-black" : "bg-white border-black/30"}">
              ${checked ? `<svg class="h-2.5 w-2.5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="3.5"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>` : ""}
            </span>
            <input type="checkbox" class="sr-only"
              data-portal-multicheck="${key}"
              data-portal-multicheck-value="${escapeHtml(value)}"
              ${checked ? "checked" : ""}
            />
            <span class="text-xs">${escapeHtml(label)}</span>
          </label>`;
      }).join("");
      content = `
        <div class="text-[10px] font-bold text-black/40 mb-1.5">${escapeHtml(titleMap[key])}</div>
        <div class="flex flex-col gap-0 max-h-[220px] overflow-auto">
          ${optRows}
        </div>
        ${footer}`;

    } else if (DATE_COLS.includes(key)) {
      // FIX #3: date range with two native date pickers
      const lbl = key === "all_start_dates" ? "Start Date" : "End Date";
      const f   = state.filters[key] || { from: "", to: "" };
      content = `
        <div class="text-[10px] font-bold text-black/40 mb-1.5">Filter ${lbl}</div>
        <div class="flex flex-col gap-2">
          <div>
            <div class="text-[10px] text-black/40 mb-0.5">From</div>
            <input type="date" class="input text-xs py-1"
              data-portal-date="${key}" data-portal-bound="from"
              value="${escapeHtml(f.from || "")}" />
          </div>
          <div>
            <div class="text-[10px] text-black/40 mb-0.5">To</div>
            <input type="date" class="input text-xs py-1"
              data-portal-date="${key}" data-portal-bound="to"
              value="${escapeHtml(f.to || "")}" />
          </div>
        </div>
        ${footer}`;

    } else if (NUMERIC_COLS.includes(key)) {
      const isPct = PCT_COLS.includes(key);
      const f     = state.filters[key] || { min: "", max: "" };
      const hint  = isPct ? "e.g. 0.25" : "e.g. 50000";
      const step  = isPct ? "0.01" : "1";
      content = `
        <div class="text-[10px] font-bold text-black/40 mb-1.5">Filter range${isPct ? " (0.25 = 25%)" : ""}</div>
        <div class="flex flex-col gap-2">
          <div>
            <div class="text-[10px] text-black/40 mb-0.5">Min</div>
            <input type="number" step="${step}" class="input text-xs py-1"
              data-portal-range="${key}" data-portal-bound="min"
              value="${escapeHtml(f.min || "")}" placeholder="${hint}" />
          </div>
          <div>
            <div class="text-[10px] text-black/40 mb-0.5">Max</div>
            <input type="number" step="${step}" class="input text-xs py-1"
              data-portal-range="${key}" data-portal-bound="max"
              value="${escapeHtml(f.max || "")}" placeholder="${hint}" />
          </div>
        </div>
        ${footer}`;

    } else {
      return;
    }

    const portal = document.createElement("div");
    portal.id        = "filterMenuPortal";
    portal.className = "fixed z-[200] rounded-xl border border-black/10 bg-white p-3 shadow-xl text-ink-900";
    portal.style.cssText = `top:${top}px; left:${left}px; width:${menuW}px;`;
    portal.innerHTML = content;
    document.body.appendChild(portal);

    const first = portal.querySelector("input, select");
    if (first) first.focus();
  }

  // ── th() ──────────────────────────────────────────────────────────────────
  // FIX #2: removed flex-row-reverse. Label is always first, funnel always
  // second regardless of alignment. text-right on the <th> handles alignment.

  function th(key, label, alignRight = false) {
    const active = isFilterActive(key);
    return `
      <th class="py-1.5 px-2 ${alignRight ? "text-right" : "text-left"} align-middle overflow-visible" style="min-width:fit-content;">
        <div class="relative inline-flex items-center gap-1.5">
          <button type="button"
            class="text-left font-bold rounded-lg hover:bg-black/5 leading-none whitespace-nowrap text-xs"
            data-sort="${key}">
            ${escapeHtml(label)}${sortArrow(key)}
          </button>
          <button type="button"
            class="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border
                   ${active ? "border-black/15 bg-black/5" : "border-transparent"}
                   hover:border-black/10 hover:bg-black/5"
            data-open-filter="${key}"
            aria-label="Filter ${escapeHtml(label)}">
            ${filterIcon(active)}
          </button>
        </div>
      </th>`;
  }

  // Sticky first-column header — same as th() but pinned left with a solid
  // white background so scrolling rows don't bleed through behind it.
  function thSticky(key, label) {
    const active = isFilterActive(key);
    return `
      <th class="py-1.5 px-2 text-left align-middle overflow-visible bg-white"
          style="position:sticky; left:0; z-index:30; min-width:fit-content; box-shadow:2px 0 4px -2px rgba(0,0,0,0.08);">
        <div class="relative inline-flex items-center gap-1.5">
          <button type="button"
            class="text-left font-bold rounded-lg hover:bg-black/5 leading-none whitespace-nowrap text-xs"
            data-sort="${key}">
            ${escapeHtml(label)}${sortArrow(key)}
          </button>
          <button type="button"
            class="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border
                   ${active ? "border-black/15 bg-black/5" : "border-transparent"}
                   hover:border-black/10 hover:bg-black/5"
            data-open-filter="${key}"
            aria-label="Filter ${escapeHtml(label)}">
            ${filterIcon(active)}
          </button>
        </div>
      </th>`;
  }

  // ── page HTML ──────────────────────────────────────────────────────────────

  const bodyHtml = `
    ${finTabsHtml("ledger")}
    <div id="projectsPageRoot" class="flex flex-col gap-3">

      <!-- KPI strip — explicit text-ink-900 so it never inherits text-white -->
      <div id="kpiStrip" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-ink-900"></div>

      <!-- Table card -->
      <div id="projectsCard" class="card flex flex-col overflow-hidden" style="min-height:380px;">

        <div class="shrink-0 px-5 pt-4 pb-3 border-b border-black/10">
          <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-1.5">
            <div>
              <div class="text-xs text-black/50">Sort columns · filter with the funnel · search by name.</div>
            </div>
            <div class="flex items-center gap-2">
              <div class="text-xs font-semibold text-black/50 whitespace-nowrap">Search</div>
              <input id="searchInput" class="input text-xs py-1 w-full sm:w-56" placeholder="Project name" />
              <button id="clearFiltersBtn" type="button"
                class="inline-flex items-center rounded-xl border border-black/10 bg-gray-200 px-3 py-1.5 text-xs font-semibold hover:bg-black/5 whitespace-nowrap">
                Clear Filters
              </button>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-3">
            <div id="stageTabs"></div>
            <div id="rowCount" class="text-xs font-semibold text-black/50">Showing 0 projects</div>
          </div>
        </div>

        <!-- Single scroll container — both axes; thead sticky to top of THIS div -->
        <div id="projectsTableScroll" class="flex-1 overflow-auto">
          <table id="projectsTable" class="text-xs border-collapse w-full" style="min-width:1380px;">
            <thead id="projectsThead" class="text-left text-black/60 border-b border-black/10 sticky top-0 z-20 bg-white"></thead>
            <tbody id="projectsBody"></tbody>
          </table>
        </div>

      </div>
    </div>

    <!-- Financials by-item modal -->
    <div id="finModal" class="fixed inset-0 z-50 hidden">
      <div class="absolute inset-0 bg-black/50 backdrop-blur-[2px]" data-close-fin-modal="1"></div>
        <div class="absolute inset-x-4 top-8 bottom-8 mx-auto max-w-7xl flex flex-col">
          <div class="h-full rounded-3xl border border-black/10 bg-white shadow-2xl overflow-hidden flex flex-col text-ink-900"> 

          <!-- Modal header -->
          <div class="shrink-0 flex items-center justify-between px-6 py-4 border-b border-black/10">
            <div>
              <div id="finModalTitle" class="text-base font-extrabold"></div>
              <div id="finModalSubtitle" class="text-xs text-black/50 mt-0.5"></div>
            </div>
            <button type="button" id="finModalClose"
              class="inline-flex items-center rounded-xl border border-black/10 px-3 py-2 text-sm text-black/60 font-semibold hover:bg-black/5">
              Close
            </button>
          </div>

          <!-- Modal body — finModalBody is the horizontal-scroll container so the
               1065px-wide pivot table can pan on mobile while vertical scrolling
               for rows still happens inside the inner #fin-body div. -->
          <div class="flex-1 min-h-0 flex flex-col overflow-hidden px-6 pb-6 pt-4">
            <div id="finModalBody" class="flex-1 min-h-0 overflow-x-auto overflow-y-hidden text-sm text-black/50">
              Loading…
            </div>
          </div>

</div>
      </div>
    </div>

    <!-- AR Balance drill-down modal — sibling of finModal, not nested inside it -->
    <div id="arModal" class="fixed inset-0 z-[60] hidden">
      <div class="absolute inset-0" id="arModalBackdrop"></div>
      <div id="arModalPanel"
        class="absolute bg-white rounded-2xl shadow-2xl border border-black/10 flex flex-col text-ink-900"
        style="width:900px; max-width:calc(100vw - 32px);">

        <!-- AR modal header -->
        <div class="shrink-0 flex items-center justify-between px-5 py-3 border-b border-black/10">
          <div>
            <div class="text-sm font-extrabold">Open AR Invoices</div>
            <div id="arModalSubtitle" class="text-xs text-black/40 mt-0.5"></div>
          </div>
          <button type="button" id="arModalClose"
            class="inline-flex items-center rounded-xl border border-black/10 px-3 py-1.5 text-xs text-black/60 font-semibold hover:bg-black/5">
            Close
          </button>
        </div>

        <!-- AR modal body — is itself the scroll container so sticky thead works correctly.
             overflow-auto (not overflow-y-auto) so wide tables can pan horizontally on mobile. -->
        <div id="arModalBody" class="flex-1 min-h-0 overflow-auto text-xs text-black/40 flex items-center justify-center h-24">
          Loading…
        </div>      </div>
    </div>

    <!-- Estimates-by-Status drill-down modal -->
    <div id="estModal" class="fixed inset-0 z-[60] hidden">
      <div class="absolute inset-0" id="estModalBackdrop"></div>
      <div id="estModalPanel"
        class="absolute bg-white rounded-2xl shadow-2xl border border-black/10 flex flex-col text-ink-900"
        style="width:880px; max-width:calc(100vw - 32px);">

        <div class="shrink-0 flex items-center justify-between px-5 py-3 border-b border-black/10">
          <div>
            <div class="text-sm font-extrabold">Estimates by Status</div>
            <div id="estModalSubtitle" class="text-xs text-black/40 mt-0.5"></div>
          </div>
          <button type="button" id="estModalClose"
            class="inline-flex items-center rounded-xl border border-black/10 px-3 py-1.5 text-xs text-black/60 font-semibold hover:bg-black/5">
            Close
          </button>
        </div>

        <div id="estModalBody" class="flex-1 min-h-0 overflow-auto text-xs text-black/40 flex items-center justify-center h-24">
          Loading…
        </div>
      </div>
    </div>

    <!-- File modal -->
    <div id="fileModal" class="fixed inset-0 z-50 hidden">
      <div class="absolute inset-0 bg-black/50 backdrop-blur-[2px]" data-close-file-modal="1"></div>
      <div class="absolute inset-x-4 top-6 bottom-6 mx-auto max-w-6xl">
        <div class="h-full rounded-3xl border border-black/10 bg-white shadow-2xl overflow-hidden flex flex-col">
          <div class="flex items-center justify-between px-5 py-4 border-b border-black/10">
            <div>
              <div id="fileModalTitle" class="text-lg font-extrabold">Project Files</div>
              <div id="fileModalSubtitle" class="text-sm text-black/60"></div>
            </div>
            <button type="button" id="fileModalClose"
              class="inline-flex items-center rounded-xl border border-black/10 px-3 py-2 text-sm text-black/60 font-semibold hover:bg-black/5">
              Close
            </button>
          </div>
          <div class="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[320px_minmax(0,1fr)]">
            <div class="border-r border-black/10 overflow-y-auto bg-black/[0.02]">
              <div id="fileList" class="p-3 space-y-2"></div>
            </div>
            <div class="min-w-0 flex flex-col">
              <div class="flex-1 min-h-0 bg-black/[0.03] flex items-center justify-center p-4">
                <div id="filePreview" class="w-full h-full flex items-center justify-center"></div>
              </div>
              <div class="border-t border-black/10 p-4">
                <div class="grid grid-cols-2 gap-3 text-sm">
                  <div><div class="text-black/50 text-xs">Filename</div><div id="metaFilename" class="font-semibold break-all"></div></div>
                  <div><div class="text-black/50 text-xs">Uploaded</div><div id="metaCreatedAt" class="font-semibold"></div></div>
                  <div><div class="text-black/50 text-xs">Type</div><div id="metaContentType" class="font-semibold"></div></div>
                  <div><div class="text-black/50 text-xs">Size</div><div id="metaSize" class="font-semibold"></div></div>
                </div>
                <div class="mt-4">
                  <a id="openFileLink" href="#" target="_blank" rel="noopener noreferrer"
                    class="inline-flex items-center rounded-xl bg-black text-white px-4 py-2 text-sm font-semibold hover:opacity-90">
                    Open full file
                  </a>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;

  setShell({
    title:      "Financials",
    subtitle:   "Every project's contract, invoiced, open balance, estimated cost, actual cost and profit.",
    bodyHtml,
    showLogout: true,
    routeFn,
  });

  if (hasCapability("page.cashflow")) {
    const clear = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Clear Filters");
    const btn = document.createElement("button");
    btn.className = clear?.className || "btn-ghost text-xs";
    btn.textContent = "Export to Excel";
    btn.style.marginLeft = "8px";
    btn.title = "Download the projects in the table below, as filtered";
    btn.addEventListener("click", async () => {
      const ids = sorted(filtered()).map((r) => r.project_qbo_id).filter(Boolean);
      if (!ids.length) { alert("No projects in this view to export."); return; }
      const active = Object.entries(state.filters || {}).filter(([, v]) => v && (!Array.isArray(v) || v.length));
      const desc = [state.q ? `search "${state.q}"` : "", ...active.map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : v}`)].filter(Boolean).join("; ");
      btn.disabled = true; btn.textContent = `Building ${ids.length} projects…`;
      try { await exportFinancialRows(ids, desc || "no filters"); }
      catch (e) { alert(`The export failed: ${e?.message || e}. Try fewer projects or try again.`); }
      finally { btn.disabled = false; btn.textContent = "Export to Excel"; }
    });
    clear?.insertAdjacentElement("afterend", btn);
  }

  // ── Viewport layout ───────────────────────────────────────────────────────
  // Desktop (lg+) gets a locked-viewport layout: the body never scrolls, the
  // table card fills the remaining height, and the table itself scrolls
  // internally so the KPI strip stays pinned above it.
  //
  // Below lg, the four KPI cards alone consume most of a phone's viewport,
  // so we let the page scroll naturally — the user scrolls past the cards to
  // reach the table. We also re-apply the desktop layout on resize / rotation.
  const isDesktopVP = () => window.matchMedia("(min-width: 1024px)").matches;

  // Hide the empty page-title block on both layouts (saves ~56px of chrome).
  const pageTitleBlock = document.getElementById("pageTitle")?.closest(".mb-5");

  function fitCardHeight() {
    const card = document.getElementById("projectsCard");
    if (!card) return;

    if (!isDesktopVP()) {
      // Mobile/tablet: clear any locked-viewport leftovers so the card grows
      // with the table contents and the page scrolls naturally.
      document.body.style.overflowY = "";
      card.style.height = "";
      return;
    }

    document.body.style.overflowY = "hidden";
    const rect      = card.getBoundingClientRect();
    const available = window.innerHeight - rect.top - 12;
    card.style.height = Math.max(300, available) + "px";
  }
  fitCardHeight();

  function onNavigateAway() {
    document.body.style.overflowY = "";
    if (pageTitleBlock) pageTitleBlock.style.display = "";
    window.removeEventListener("resize", fitCardHeight);
    window.removeEventListener("hashchange", onNavigateAway);
  }
  window.addEventListener("hashchange", onNavigateAway);
  window.addEventListener("resize", fitCardHeight);

  // ── render ─────────────────────────────────────────────────────────────────

  function renderThead() {
    document.getElementById("projectsThead").innerHTML = `
      <tr>
        ${thSticky("project_name",       "Project")}
        ${th("all_statuses",         "Status")}
        ${th("all_project_managers", "PM")}
        ${th("all_work_crews",       "Crew")}
        ${th("all_start_dates",      "Start")}
        ${th("all_end_dates",        "End")}
        ${th("estimate_line_amt",    "Est.Amt",     true)}
        ${th("invoice_line_amt",     "Invoice",     true)}
        ${th("invoice_balance_amt",  "AR Bal.",      true)}
        ${th("estimate_cost_amt",    "Est.Cost",    true)}
        ${th("expense_line_amt",     "Expense",     true)}
        ${th("cost_diff_amt",        "Diff",        true)}
        ${th("cost_diff_pct",        "Diff%",       true)}
        ${th("projected_profit",     "Proj.Profit", true)}
        ${th("projected_profit_pct", "Proj.%",      true)}
        ${th("actual_profit",        "Act.Profit",  true)}
        ${th("actual_profit_pct",    "Act.%",       true)}
      </tr>`;
  }

  function renderBody(list) {
    document.getElementById("rowCount").textContent = state.loadingBasic
      ? "Loading projects…"
      : `Showing ${list.length} project${list.length === 1 ? "" : "s"}`;

    document.getElementById("projectsBody").innerHTML =
      list.map(r => `
        <tr class="border-b border-black/5 hover:bg-black/[0.03] transition-colors cursor-pointer"
            data-project-row="${escapeHtml(String(r.qbo_customer_id || ""))}">

          <td class="py-1.5 px-2 font-semibold text-xs bg-white"
              style="position:sticky; left:0; z-index:10; max-width:150px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; box-shadow:2px 0 4px -2px rgba(0,0,0,0.08);"
              title="${escapeHtml(r.project_name || "")}">
            ${escapeHtml(r.project_name || "")}
          </td>

          <td class="py-1.5 px-2 text-xs">
            ${statusBadges(r.all_statuses, r.life?.why || "")}
          </td>

          <td class="py-1.5 px-2 text-xs whitespace-nowrap"
              style="max-width:130px;overflow:hidden;text-overflow:ellipsis;"
              title="${escapeHtml(r.all_project_managers || "")}">
            ${escapeHtml(r.all_project_managers || "—")}
          </td>

          <td class="py-1.5 px-2 text-xs whitespace-nowrap"
              style="max-width:110px;overflow:hidden;text-overflow:ellipsis;"
              title="${escapeHtml(r.all_work_crews || "")}">
            ${escapeHtml(r.all_work_crews || "—")}
          </td>

          <td class="py-1.5 px-2 text-xs align-top whitespace-nowrap">${stackDates(r.all_start_dates)}</td>
          <td class="py-1.5 px-2 text-xs align-top whitespace-nowrap">${stackDates(r.all_end_dates)}</td>

          <td class="py-1.5 px-2 text-xs text-right whitespace-nowrap tabular-nums text-black/60">${finAmt(r.estimate_line_amt)}</td>
          <td class="py-1.5 px-2 text-xs text-right whitespace-nowrap tabular-nums font-semibold">${finAmt(r.invoice_line_amt)}</td>
          <td class="py-1.5 px-2 text-xs text-right whitespace-nowrap tabular-nums ${Number(r.invoice_balance_amt||0) > 0 ? "text-amber-600 font-semibold" : "text-black/40"}">${finAmt(r.invoice_balance_amt)}</td>
          <td class="py-1.5 px-2 text-xs text-right whitespace-nowrap tabular-nums">${finAmt(r.estimate_cost_amt)}</td>
          <td class="py-1.5 px-2 text-xs text-right whitespace-nowrap tabular-nums">${finAmt(r.expense_line_amt)}</td>

          <td class="py-1.5 px-2 text-xs text-right whitespace-nowrap tabular-nums font-semibold ${colorClass(r.cost_diff_amt)}">${finSigned(r.cost_diff_amt)}</td>
          <td class="py-1.5 px-2 text-xs text-right whitespace-nowrap tabular-nums ${colorClass(r.cost_diff_pct)}">${finPctSigned(r.cost_diff_pct)}</td>

          <td class="py-1.5 px-2 text-xs text-right whitespace-nowrap tabular-nums font-semibold ${colorClass(r.projected_profit)}">${finSigned(r.projected_profit)}</td>
          <td class="py-1.5 px-2 text-xs text-right whitespace-nowrap tabular-nums ${colorClass(r.projected_profit_pct)}">${finPctSigned(r.projected_profit_pct)}</td>
          <td class="py-1.5 px-2 text-xs text-right whitespace-nowrap tabular-nums font-semibold ${colorClass(r.actual_profit)}">${finSigned(r.actual_profit)}</td>
          <td class="py-1.5 px-2 text-xs text-right whitespace-nowrap tabular-nums ${colorClass(r.actual_profit_pct)}">${finPctSigned(r.actual_profit_pct)}</td>

        </tr>
      `).join("") ||
      `<tr><td class="py-8 text-center text-black/40 text-xs" colspan="17">${state.loadingBasic ? "Loading projects…" : "No projects match these filters."}</td></tr>`;
  }

  // ── filtering + sorting ────────────────────────────────────────────────────

  // Helper: check if a date string (YYYY-MM-DD or partial) falls within [from, to]
  // Each row's date field may contain multiple comma-separated dates (one per schedule item).
  // We check if ANY of the row's dates falls within the range.
  function dateInRange(dateStr, from, to) {
    if (!from && !to) return true;
    const dates = (dateStr || "").split(",").map(s => s.trim()).filter(Boolean);
    if (!dates.length) return false;
    return dates.some(d => {
      if (from && d < from) return false;
      if (to   && d > to)   return false;
      return true;
    });
  }

  function filtered() {
    const q = normalize(state.q);
    return rows.filter(r => {
      if (!inStage(r, state.stage)) return false;
      if (state.filters.project_name &&
          !normalize(r.project_name).includes(normalize(state.filters.project_name))) return false;

      if (state.filters.all_statuses.length > 0) {
        const rowStatuses = (r.all_statuses || "").split(",").map(s => s.trim()).filter(Boolean);
        if (!state.filters.all_statuses.some(v => rowStatuses.includes(v))) return false;
      }

      if (state.filters.all_project_managers.length > 0) {
        const all = normalize(r.all_project_managers || "");
        if (!state.filters.all_project_managers.some(v => all.includes(normalize(v)))) return false;
      }

      if (state.filters.all_work_crews.length > 0) {
        const all = normalize(r.all_work_crews || "");
        if (!state.filters.all_work_crews.some(v => all.includes(normalize(v)))) return false;
      }

      // Date range filters
      const sf = state.filters.all_start_dates;
      if ((sf.from || sf.to) && !dateInRange(r.all_start_dates, sf.from, sf.to)) return false;

      const ef = state.filters.all_end_dates;
      if ((ef.from || ef.to) && !dateInRange(r.all_end_dates, ef.from, ef.to)) return false;

      // Numeric range filters
      for (const col of NUMERIC_COLS) {
        const f = state.filters[col];
        if (!f) continue;
        const val = Number(r[col] ?? 0);
        if (f.min !== "" && !Number.isNaN(Number(f.min)) && val < Number(f.min)) return false;
        if (f.max !== "" && !Number.isNaN(Number(f.max)) && val > Number(f.max)) return false;
      }

      if (!q) return true;
      return normalize(r.project_name).includes(q);
    });
  }

  function sorted(list) {
    if (!state.sortKey) return [...list];
    const dir = state.sortDir === "asc" ? 1 : -1;
    return [...list].sort((a, b) => {
      const va = a[state.sortKey], vb = b[state.sortKey];
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      const na = Number(va), nb = Number(vb);
      if (!Number.isNaN(na) && !Number.isNaN(nb)) return (na - nb) * dir;
      return String(va).localeCompare(String(vb)) * dir;
    });
  }

  function renderStages() {
    const el = document.getElementById("stageTabs");
    if (!el) return;
    el.innerHTML = `<div class="tabs" role="tablist">${STAGES.map(([k, l]) =>
      `<button type="button" role="tab" class="tab !text-xs !py-1 !px-2.5" data-stage="${k}" aria-selected="${state.stage === k}">${l}${state.loadingBasic ? "" : ` <span class="tab-n">${rows.filter((r) => inStage(r, k)).length}</span>`}</button>`).join("")}</div>`;
  }
  document.getElementById("stageTabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-stage]");
    if (!b) return;
    state.stage = b.dataset.stage;
    try { localStorage.setItem("opi_ledger_stage", state.stage); } catch (_) {}
    renderAll(true);
  });

  function renderAll(skipThead = false) {
    renderStages();
    const list = sorted(filtered());
    renderKpiStrip(list);
    if (!skipThead) renderThead();
    renderBody(list);
  }

  // ── events: thead clicks ───────────────────────────────────────────────────

  document.getElementById("projectsThead").addEventListener("click", e => {
    const filterBtn = e.target.closest("[data-open-filter]");
    if (filterBtn) {
      e.stopPropagation();
      const key = filterBtn.getAttribute("data-open-filter");
      if (state.openFilter === key) {
        state.openFilter = null;
        document.getElementById("filterMenuPortal")?.remove();
      } else {
        state.openFilter = key;
        openFilterMenu(key, filterBtn);
      }
      return;
    }

    const sortBtn = e.target.closest("[data-sort]");
    if (sortBtn) {
      const key = sortBtn.getAttribute("data-sort");
      if (state.sortKey === key) {
        if (state.sortDir === "asc") state.sortDir = "desc";
        else { state.sortKey = null; state.sortDir = "asc"; }   // 3rd click resets
      } else { state.sortKey = key; state.sortDir = "asc"; }
      document.getElementById("filterMenuPortal")?.remove();
      state.openFilter = null;
      renderAll();
    }
  });

  // ── events: portal interactions ────────────────────────────────────────────

  document.addEventListener("click", e => {
    const portal = document.getElementById("filterMenuPortal");
    if (!portal) return;

    if (e.target.closest("[data-portal-close]")) {
      state.openFilter = null;
      portal.remove();
      renderAll();
      return;
    }

    const clearBtn = e.target.closest("[data-portal-clear]");
    if (clearBtn) {
      const key = clearBtn.getAttribute("data-portal-clear");
      if (DATE_COLS.includes(key))              state.filters[key] = { from: "", to: "" };
      else if (NUMERIC_COLS.includes(key))      state.filters[key] = { min: "", max: "" };
      else if (MULTISELECT_COLS.includes(key))  state.filters[key] = [];
      else if (key in state.filters)            state.filters[key] = "";
      state.openFilter = null;
      portal.remove();
      renderAll();
      return;
    }

    const inPortal = portal.contains(e.target);
    const inThead  = e.target.closest("#projectsThead");
    if (!inPortal && !inThead) {
      state.openFilter = null;
      portal.remove();
      renderAll();
    }
  });

  // Multi-select checkboxes + dropdown selects
  document.addEventListener("change", e => {
    const multiCheck = e.target.closest("[data-portal-multicheck]");
    if (multiCheck) {
      const key   = multiCheck.getAttribute("data-portal-multicheck");
      const value = multiCheck.getAttribute("data-portal-multicheck-value");
      const current = state.filters[key] || [];
      state.filters[key] = multiCheck.checked
        ? [...current, value]
        : current.filter(v => v !== value);

      // Update the visual indicator in-place so the portal stays open
      const indicator = multiCheck.previousElementSibling;
      const isChecked = state.filters[key].includes(value);
      indicator.className = `flex h-4 w-4 shrink-0 items-center justify-center rounded border ${isChecked ? "bg-black border-black" : "bg-white border-black/30"}`;
      indicator.innerHTML = isChecked
        ? `<svg class="h-2.5 w-2.5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="3.5"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>`
        : "";

      const list = sorted(filtered());
      renderKpiStrip(list);
      renderBody(list);
      renderThead();
      return;
    }

    const sel = e.target.closest("[data-portal-select]");
    if (sel) {
      const key = sel.getAttribute("data-portal-select");
      if (key in state.filters) state.filters[key] = sel.value;
      const list = sorted(filtered());
      renderKpiStrip(list);
      renderBody(list);
      renderThead();
    }
  });

  // Text + number inputs
  document.addEventListener("input", e => {
    const inp = e.target.closest("[data-portal-input]");
    if (inp) {
      const key = inp.getAttribute("data-portal-input");
      if (key in state.filters) state.filters[key] = inp.value;
      const list = sorted(filtered());
      renderKpiStrip(list); renderBody(list); renderThead();
      return;
    }

    // Numeric range
    const rangeInp = e.target.closest("[data-portal-range]");
    if (rangeInp) {
      const key   = rangeInp.getAttribute("data-portal-range");
      const bound = rangeInp.getAttribute("data-portal-bound");
      if (NUMERIC_COLS.includes(key)) {
        if (typeof state.filters[key] !== "object") state.filters[key] = { min: "", max: "" };
        state.filters[key][bound] = rangeInp.value;
        const list = sorted(filtered());
        renderKpiStrip(list); renderBody(list); renderThead();
      }
      return;
    }

    // Date range — FIX #3: handle the two date picker inputs
    const dateInp = e.target.closest("[data-portal-date]");
    if (dateInp) {
      const key   = dateInp.getAttribute("data-portal-date");
      const bound = dateInp.getAttribute("data-portal-bound"); // "from" | "to"
      if (DATE_COLS.includes(key)) {
        if (typeof state.filters[key] !== "object") state.filters[key] = { from: "", to: "" };
        state.filters[key][bound] = dateInp.value;
        const list = sorted(filtered());
        renderKpiStrip(list); renderBody(list); renderThead();
      }
    }
  });

  // ── events: search + clear ─────────────────────────────────────────────────

  document.getElementById("searchInput").addEventListener("input", e => {
    state.q = e.target.value;
    const list = sorted(filtered());
    renderKpiStrip(list); renderBody(list); renderThead();
  });

  document.getElementById("clearFiltersBtn").addEventListener("click", () => {
    state.q = "";
    state.openFilter = null;
    document.getElementById("filterMenuPortal")?.remove();
    Object.keys(state.filters).forEach(k => {
      if (DATE_COLS.includes(k))              state.filters[k] = { from: "", to: "" };
      else if (NUMERIC_COLS.includes(k))      state.filters[k] = { min: "", max: "" };
      else if (MULTISELECT_COLS.includes(k))  state.filters[k] = [];
      else                                    state.filters[k] = "";
    });
    document.getElementById("searchInput").value = "";
    state.stage = "all";
    try { localStorage.setItem("opi_ledger_stage", "all"); } catch (_) {}
    renderAll();
  });

  document.addEventListener("keydown", e => {
    if (e.key === "Escape") {
      const portal = document.getElementById("filterMenuPortal");
      if (portal) { state.openFilter = null; portal.remove(); renderAll(); }
    }
  });

  // ── events: file upload / view ─────────────────────────────────────────────

  document.getElementById("projectsBody").addEventListener("click", async e => {
    const uploadBtn = e.target.closest("[data-upload-project]");
    if (uploadBtn) {
      const id = uploadBtn.getAttribute("data-upload-project");
      if (!id) { alert("Missing qbo_customer_id."); return; }
      const input = document.createElement("input");
      input.type   = "file";
      input.accept = "image/jpeg,image/png,image/webp,application/pdf";
      input.onchange = async () => {
        const file = input.files?.[0];
        if (!file) return;
        const fd = new FormData();
        fd.append("file", file);
        try {
          await api(`/projects/${id}/files`, { method: "POST", body: fd });
          const row = rows.find(x => String(x.qbo_customer_id) === String(id));
          if (row) row.file_count = Number(row.file_count || 0) + 1;
          renderAll(true);
        } catch (err) { alert(`Upload failed: ${err.message}`); }
      };
      input.click();
      return;
    }

    const viewBtn = e.target.closest("[data-view-files]");
    if (viewBtn) {
      const id   = viewBtn.getAttribute("data-view-files");
      const name = viewBtn.getAttribute("data-project-name") || "Project Files";
      if (!id) { alert("Missing qbo_customer_id."); return; }
      try {
        const res   = await api(`/projects/${id}/files`);
        const files = res.files || [];
        if (!files.length) { alert("No files uploaded for this project yet."); return; }
        openFileModal(name, files, 0);
      } catch (err) { alert(`Could not load files: ${err.message}`); }
      return;
    }

    const rowEl = e.target.closest("[data-project-row]");
    if (rowEl) {
      if (!state.financialsLoaded) return;  // wait until money columns are ready
      const id  = rowEl.getAttribute("data-project-row");
      const row = rows.find(r => String(r.qbo_customer_id) === String(id));
      if (row) openFinancialsModal("estimate", [row], row.project_name || "Project");
    }
  });

  // ── file modal ─────────────────────────────────────────────────────────────

  const modalState = { projectName: "", files: [], activeIndex: 0 };

  function fmtDateTime(v) {
    if (!v) return "";
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
  }

  function fmtBytes(bytes) {
    const n = Number(bytes || 0);
    if (!n) return "0 B";
    const units = ["B","KB","MB","GB"];
    let value = n, i = 0;
    while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
    return `${value.toFixed(value >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
  }

  function isImg(f) { return (f.content_type || "").startsWith("image/"); }
  function ea(v)    { return escapeHtml(String(v ?? "")); }

  function openFileModal(name, files, startIndex = 0) {
    modalState.projectName = name || "Project Files";
    modalState.files       = files;
    modalState.activeIndex = startIndex;
    document.getElementById("fileModalTitle").textContent    = modalState.projectName;
    document.getElementById("fileModalSubtitle").textContent = `${files.length} file${files.length === 1 ? "" : "s"}`;
    document.getElementById("fileModal").classList.remove("hidden");
    renderFileModal();
  }

  function closeFileModal() {
    document.getElementById("fileModal").classList.add("hidden");
    document.getElementById("filePreview").innerHTML = "";
    document.getElementById("fileList").innerHTML    = "";
  }

  function renderFileModal() {
    const files  = modalState.files;
    const active = files[modalState.activeIndex];
    if (!active) { closeFileModal(); return; }

    document.getElementById("fileList").innerHTML = files.map((f, idx) => {
      const sel   = idx === modalState.activeIndex;
      const thumb = isImg(f)
        ? `<img src="${ea(f.url)}" class="h-12 w-12 rounded-xl object-cover border border-black/10 bg-white" />`
        : `<div class="h-12 w-12 rounded-xl border border-black/10 bg-white flex items-center justify-center text-xs font-bold text-black/50">FILE</div>`;
      return `
        <button type="button" data-file-index="${idx}"
          class="w-full text-left rounded-2xl border px-3 py-3 transition hover:bg-white
                 ${sel ? "bg-white border-black/15 shadow-sm" : "border-transparent"}">
          <div class="flex items-center gap-3">
            ${thumb}
            <div class="min-w-0">
              <div class="font-semibold truncate text-sm">${escapeHtml(f.original_filename || "Untitled")}</div>
              <div class="text-xs text-black/50">${escapeHtml(fmtDateTime(f.created_at))}</div>
            </div>
          </div>
        </button>`;
    }).join("");

    const prev = document.getElementById("filePreview");
    if (isImg(active)) {
      prev.innerHTML = `<img src="${ea(active.url)}" class="max-w-full max-h-full object-contain rounded-2xl shadow-sm" />`;
    } else if (active.content_type === "application/pdf") {
      prev.innerHTML = `<iframe src="${ea(active.url)}" class="w-full h-full rounded-2xl bg-white" title="${ea(active.original_filename || "PDF")}"></iframe>`;
    } else {
      prev.innerHTML = `<div class="text-center text-black/60"><div class="font-bold">Preview unavailable</div><div class="mt-1 text-sm">Open in new tab.</div></div>`;
    }

    document.getElementById("metaFilename").textContent    = active.original_filename || "";
    document.getElementById("metaCreatedAt").textContent   = fmtDateTime(active.created_at);
    document.getElementById("metaContentType").textContent = active.content_type || "";
    document.getElementById("metaSize").textContent        = fmtBytes(active.size_bytes);
    document.getElementById("openFileLink").href           = active.url;
  }

  document.getElementById("fileModalClose").addEventListener("click", closeFileModal);
  document.getElementById("fileModal").addEventListener("click", e => {
    if (e.target.closest("[data-close-file-modal='1']")) { closeFileModal(); return; }
    const fb = e.target.closest("[data-file-index]");
    if (fb) {
      modalState.activeIndex = Number(fb.getAttribute("data-file-index"));
      renderFileModal();
    }
  });

  document.addEventListener("keydown", e => {
    if (document.getElementById("fileModal").classList.contains("hidden")) return;
    if (e.key === "Escape") { closeFileModal(); return; }
    if (e.key === "ArrowDown" || e.key === "ArrowRight") {
      modalState.activeIndex = Math.min(modalState.activeIndex + 1, modalState.files.length - 1);
      renderFileModal();
    }
    if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
      modalState.activeIndex = Math.max(modalState.activeIndex - 1, 0);
      renderFileModal();
    }
  });

  // ── Financials by-item modal ───────────────────────────────────────────────

  function closeFinModal() {
    document.getElementById("finModal").classList.add("hidden");
  }

async function openFinancialsModal(cardKey, filteredList, label = null) {
    const FIXED_ROWS = [
      { key: "estimate_line", label: "Estimate"            },
      { key: "invoice_line",  label: "Invoice"             },
      { key: "estimate_cost", label: "Estimate Cost Basis" },
      { key: "expense_line",  label: "Expense"             },
    ];

    const isSingleProject = label !== null;
    const isFiltered = !isSingleProject && filteredList.length !== rows.length;
    const scopeLabel = isSingleProject
      ? label
      : isFiltered
        ? `${filteredList.length} of ${rows.length} projects (filtered)`
        : `All ${rows.length} projects`;
    // AR summary — computed from the already-loaded filteredList rows
    const arBalance    = filteredList.reduce((s, r) => s + Number(r.invoice_balance_amt    || 0), 0);
    const arInvoiced   = filteredList.reduce((s, r) => s + Number(r.open_invoice_total_amt || 0), 0);
    const arOpenCount  = filteredList.reduce((s, r) => s + Number(r.open_invoice_count     || 0), 0);

    // ── Build active-filter chip summary ───────────────────────────────────────
    const FILTER_LABELS = {
      project_name:         "Project",
      all_statuses:         "Status",
      all_project_managers: "Manager",
      all_work_crews:       "Crew",
      all_start_dates:      "Start Date",
      all_end_dates:        "End Date",
      estimate_cost_amt:    "Est. Cost",
      estimate_line_amt:    "Est. Amount",
      invoice_line_amt:     "Invoice",
      invoice_balance_amt:  "AR Balance",
      expense_line_amt:     "Expense",
      cost_diff_amt:        "Diff",
      cost_diff_pct:        "Diff %",
      actual_profit:        "Actual Profit",
      actual_profit_pct:    "Actual Profit %",
      projected_profit:     "Proj. Profit",
      projected_profit_pct: "Proj. Profit %",
    };

    function activeFilterChips() {
      if (!isFiltered || isSingleProject) return "";
      const chips = [];

      // Text search
      if (state.q && state.q.trim()) {
        chips.push(`<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;background:#f1f5f9;border:1px solid rgba(0,0,0,0.1);border-radius:999px;font-size:11px;color:rgba(0,0,0,0.6);white-space:nowrap;">
          <span style="font-weight:600;color:rgba(0,0,0,0.45);">Search</span>
          <span>${escapeHtml(state.q.trim())}</span>
        </span>`);
      }

      // Column filters
      for (const [key, val] of Object.entries(state.filters)) {
        const label = FILTER_LABELS[key] || key;
        if (typeof val === "string" && val.trim()) {
          // Status needs human-readable label
          const display = key === "all_statuses"
            ? val.split(",").map(s => s.trim() === "not_started" ? "Not Started" : s.trim() === "in_progress" ? "In Progress" : s.trim() === "completed" ? "Completed" : s.trim() === "canceled" ? "Canceled" : s.trim()).join(", ")
            : escapeHtml(val.trim());
          chips.push(`<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;background:#f1f5f9;border:1px solid rgba(0,0,0,0.1);border-radius:999px;font-size:11px;color:rgba(0,0,0,0.6);white-space:nowrap;">
            <span style="font-weight:600;color:rgba(0,0,0,0.45);">${escapeHtml(label)}</span>
            <span>${display}</span>
          </span>`);
        } else if (val && typeof val === "object") {
          if ("from" in val || "to" in val) {
            const parts = [];
            if (val.from) parts.push(`from ${escapeHtml(val.from)}`);
            if (val.to)   parts.push(`to ${escapeHtml(val.to)}`);
            if (parts.length) chips.push(`<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;background:#f1f5f9;border:1px solid rgba(0,0,0,0.1);border-radius:999px;font-size:11px;color:rgba(0,0,0,0.6);white-space:nowrap;">
              <span style="font-weight:600;color:rgba(0,0,0,0.45);">${escapeHtml(label)}</span>
              <span>${parts.join(" ")}</span>
            </span>`);
          } else if ("min" in val || "max" in val) {
            const parts = [];
            if (val.min !== "" && val.min != null) parts.push(`≥ ${escapeHtml(String(val.min))}`);
            if (val.max !== "" && val.max != null) parts.push(`≤ ${escapeHtml(String(val.max))}`);
            if (parts.length) chips.push(`<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;background:#f1f5f9;border:1px solid rgba(0,0,0,0.1);border-radius:999px;font-size:11px;color:rgba(0,0,0,0.6);white-space:nowrap;">
              <span style="font-weight:600;color:rgba(0,0,0,0.45);">${escapeHtml(label)}</span>
              <span>${parts.join(" ")}</span>
            </span>`);
          }
        }
      }

      if (!chips.length) return "";
      return `<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:6px;">
        <span style="font-size:11px;font-weight:600;color:rgba(0,0,0,0.35);white-space:nowrap;">Filters:</span>
        ${chips.join("")}
      </div>`;
    }

    document.getElementById("finModalTitle").textContent    = "Financial Breakdown by Item Type";
    document.getElementById("finModalSubtitle").textContent = scopeLabel;

    // Clear any previous injected elements
    document.getElementById("finModalFilterChips")?.remove();
    document.getElementById("finModalPills")?.remove();
    // Old element IDs in case a previous deploy left them in the DOM:
    document.getElementById("finModalArSummary")?.remove();
    document.getElementById("finModalEstSummary")?.remove();

    const subtitleEl = document.getElementById("finModalSubtitle");

    // Filter chips — injected directly after the subtitle (not shown for single-project view)
    if (isFiltered && !isSingleProject) {
      const chipsDiv = document.createElement("div");
      chipsDiv.id = "finModalFilterChips";
      chipsDiv.innerHTML = activeFilterChips();
      subtitleEl.insertAdjacentElement("afterend", chipsDiv);
    }

    // Pills row — Estimates by Status first, AR Balance second. Both ALWAYS shown.
    // AR pill uses an amber/warning palette when balance > 0, neutral grey when 0.
    {
      const arHasBalance = arBalance > 0;
      const arBg     = arHasBalance ? "#fffbeb" : "#f8fafc";
      const arBorder = arHasBalance ? "#fcd34d" : "#e2e8f0";
      const arLabel  = arHasBalance ? "#92400e" : "#64748b";
      const arValue  = arHasBalance ? "#b45309" : "#475569";
      const arMuted  = arHasBalance ? "#a16207" : "#64748b";
      const arInvText = `${arOpenCount} open invoice${arOpenCount === 1 ? "" : "s"}`;

      const pillsDiv = document.createElement("div");
      pillsDiv.id = "finModalPills";
      pillsDiv.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;margin-top:5px;align-items:center;";
      pillsDiv.innerHTML = `
        <button id="finModalEstBtn" type="button"
          style="display:inline-flex;align-items:center;gap:10px;padding:3px 10px;background:#eff6ff;border:1px solid #93c5fd;border-radius:999px;cursor:pointer;transition:opacity 0.15s;"
          onmouseover="this.style.opacity='0.75'" onmouseout="this.style.opacity='1'">
          <span style="font-size:11px;font-weight:600;color:#1e3a8a;">Estimates by Status</span>
          <span style="font-size:11px;color:#1e40af;border-left:1px solid #93c5fd;padding-left:10px;">All TxnStatus values</span>
          <span style="font-size:10px;color:#1e40af;opacity:0.6;">↗</span>
        </button>
        <button id="finModalArBtn" type="button"
          style="display:inline-flex;align-items:center;gap:10px;padding:3px 10px;background:${arBg};border:1px solid ${arBorder};border-radius:999px;cursor:pointer;transition:opacity 0.15s;"
          onmouseover="this.style.opacity='0.75'" onmouseout="this.style.opacity='1'">
          <span style="font-size:11px;font-weight:600;color:${arLabel};">AR Balance</span>
          <span style="font-size:11px;color:${arMuted};">Invoiced</span>
          <span style="font-size:12px;font-weight:700;color:${arValue};">${$$(arInvoiced)}</span>
          <span style="font-size:11px;color:${arMuted};border-left:1px solid ${arBorder};padding-left:10px;">Outstanding</span>
          <span style="font-size:12px;font-weight:700;color:${arValue};">${$$(arBalance)}</span>
          <span style="font-size:11px;color:${arMuted};border-left:1px solid ${arBorder};padding-left:10px;">${arInvText}</span>
          <span style="font-size:10px;color:${arMuted};opacity:0.6;">↗</span>
        </button>
      `;
      const anchorEl = document.getElementById("finModalFilterChips") || subtitleEl;
      anchorEl.insertAdjacentElement("afterend", pillsDiv);

      document.getElementById("finModalEstBtn").addEventListener("click", e => {
        const qboIds = filteredList.map(r => r.project_qbo_id).filter(Boolean);
        openEstimatesModal(e.currentTarget, qboIds);
      });
      document.getElementById("finModalArBtn").addEventListener("click", e => {
        const qboIds = filteredList.map(r => r.project_qbo_id).filter(Boolean);
        openArModal(e.currentTarget, qboIds);
      });
    }

    document.getElementById("finModalBody").innerHTML =
      `<div style="display:flex;align-items:center;justify-content:center;height:8rem;color:rgba(0,0,0,0.4);font-size:14px;">Loading…</div>`;
    document.getElementById("finModal").classList.remove("hidden");

    const qboIds = filteredList.map(r => r.project_qbo_id).filter(Boolean);

    let data;
    try {
      data = await api("/projects/financials/by-item", {
        method: "POST",
        body:   JSON.stringify({ project_qbo_ids: qboIds }),
      });
    } catch (err) {
      document.getElementById("finModalBody").innerHTML =
        `<div style="padding:24px;">
          <div style="color:#dc2626;font-weight:700;font-size:13px;margin-bottom:6px;">Failed to load data</div>
          <div style="color:#ef4444;font-size:11px;font-family:monospace;word-break:break-all;">${escapeHtml(String(err.message))}</div>
        </div>`;
      return;
    }

    const ITEM_ORDER = [
      "Contract Labor", "Materials", "Mgmt Travel",
      "Lodging", "Buffer", "Rentals", "Propane",
    ];
    const allItems   = data.items || [];
    const showItems  = ITEM_ORDER.filter(i => allItems.includes(i));
    const extraItems = allItems.filter(i => !ITEM_ORDER.includes(i));
    const items      = [...showItems, ...extraItems];

    if (!items.length) {
      document.getElementById("finModalBody").innerHTML =
        `<div style="display:flex;align-items:center;justify-content:center;height:8rem;color:rgba(0,0,0,0.4);font-size:14px;">No item data found.</div>`;
      return;
    }

    // ── Build pivot table ──────────────────────────────────────────────────────
    // Three separate <table> elements — one each for header, body, footer —
    // all using table-layout:fixed with identical explicit column widths.
    // This is the only approach that reliably aligns columns while allowing
    // the body to scroll independently.

    const BB = "2px solid rgba(0,0,0,0.13)";
    const bT = `border-top:${BB};`;
    const bB = `border-bottom:${BB};`;
    const bL = `border-left:${BB};`;
    const bR = `border-right:${BB};`;

    const shTL = `${bT}${bL} border-radius:8px 0 0 0;`;
    const shTM = bT;
    const shTR = `${bT}${bR} border-radius:0 8px 0 0;`;
    const chL  = bL;   const chR  = bR;
    const dL   = bL;   const dR   = bR;
    const bcL  = `${bB}${bL} border-radius:0 0 0 8px;`;
    const bcM  = bB;
    const bcR  = `${bB}${bR} border-radius:0 0 8px 0;`;
    const ttL  = `${bT}${bB}${bL} border-radius:8px 0 0 8px;`;
    const ttM  = `${bT}${bB}`;
    const ttR  = `${bT}${bB}${bR} border-radius:0 8px 8px 0;`;

    // Column widths in px — fixed layout, stamped identically on every row
    // across all three tables so columns are guaranteed to align.
    // Total = 160 + 90+90+130 + 10 + 110+90+130 + 10 + 115+130 = 1065px
    // At max-w-7xl (1280px) with 48px horizontal padding → ~1232px available → fits fine.
    const PX = {
      label: 160,
      est:    90, inv:   90, dA:  130,
      gap:    10,
      ec:    110, exp:   90, dB:  130,
      gap2:   10,
      aP:    115, pP:   130,
    };
    const keys = ["label","est","inv","dA","gap","ec","exp","dB","gap2","aP","pP"];
    const cw = k => `width:${PX[k]}px; min-width:${PX[k]}px; max-width:${PX[k]}px;`;

    // Shared table style — fixed layout so columns are sized from widths, not content
    const tbl = (id="") =>
      `<table ${id ? `id="${id}"` : ""} style="width:100%; table-layout:fixed; border-collapse:separate; border-spacing:0;" cellpadding="0" cellspacing="0">`;

    const tdBase = `padding:6px 8px; font-size:12px; font-variant-numeric:tabular-nums; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;`;
    const tdBold = `padding:7px 8px; font-size:12px; font-variant-numeric:tabular-nums; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; font-weight:700;`;

    // ── Cell renderers ─────────────────────────────────────────────────────────
    function vCell(v, bg, xs="", k="est") {
      const txt = v!==0 ? $$(v) : '<span style="color:rgba(0,0,0,0.25)">—</span>';
      return `<td style="${cw(k)} ${tdBase} text-align:right; color:rgba(0,0,0,0.70); background:${bg}; ${xs}">${txt}</td>`;
    }
    function dfCell(diff, base, bg, xs="", invert=false, k="dA") {
      if (diff===0) return `<td style="${cw(k)} ${tdBase} text-align:right; color:rgba(0,0,0,0.25); background:${bg}; ${xs}">—</td>`;
      const good=invert?diff<0:diff>0, color=good?"#047857":"#dc2626", sign=good?"+":"−";
      const pct=base!==0?` <span style="font-size:10px;font-weight:400">(${((diff/Math.abs(base))*100).toFixed(1)}%)</span>`:"";
      return `<td style="${cw(k)} ${tdBase} text-align:right; font-weight:600; color:${color}; background:${bg}; ${xs}">${sign}${$$(Math.abs(diff))}${pct}</td>`;
    }
    function prCell(profit, inv, bg, xs="", k="aP") {
      if (profit===0) return `<td style="${cw(k)} ${tdBase} text-align:right; color:rgba(0,0,0,0.25); background:${bg}; ${xs}">—</td>`;
      const color=profit>0?"#047857":"#dc2626", sign=profit>0?"+":"−";
      const pct=inv!==0?` <span style="font-size:10px;font-weight:400">(${((profit/Math.abs(inv))*100).toFixed(1)}%)</span>`:"";
      return `<td style="${cw(k)} ${tdBase} text-align:right; font-weight:600; color:${color}; background:${bg}; ${xs}">${sign}${$$(Math.abs(profit))}${pct}</td>`;
    }
    function tvCell(v, bg, xs="", k="est") {
      const txt = v!==0 ? $$(v) : '<span style="color:rgba(0,0,0,0.25)">—</span>';
      return `<td style="${cw(k)} ${tdBold} text-align:right; color:#1a1a2e; background:${bg}; ${xs}">${txt}</td>`;
    }
    function tdfCell(diff, base, bg, xs="", invert=false, k="dA") {
      if (diff===0) return `<td style="${cw(k)} ${tdBold} text-align:right; color:rgba(0,0,0,0.25); background:${bg}; ${xs}">—</td>`;
      const good=invert?diff<0:diff>0, color=good?"#047857":"#dc2626", sign=good?"+":"−";
      const pct=base!==0?` <span style="font-size:10px;font-weight:400">(${((diff/Math.abs(base))*100).toFixed(1)}%)</span>`:"";
      return `<td style="${cw(k)} ${tdBold} text-align:right; color:${color}; background:${bg}; ${xs}">${sign}${$$(Math.abs(diff))}${pct}</td>`;
    }
    function tprCell(profit, inv, bg, xs="", k="aP") {
      if (profit===0) return `<td style="${cw(k)} ${tdBold} text-align:right; color:rgba(0,0,0,0.25); background:${bg}; ${xs}">—</td>`;
      const color=profit>0?"#047857":"#dc2626", sign=profit>0?"+":"−";
      const pct=inv!==0?` <span style="font-size:10px;font-weight:400">(${((profit/Math.abs(inv))*100).toFixed(1)}%)</span>`:"";
      return `<td style="${cw(k)} ${tdBold} text-align:right; color:${color}; background:${bg}; ${xs}">${sign}${$$(Math.abs(profit))}${pct}</td>`;
    }

    // ── Header table ───────────────────────────────────────────────────────────
    const headerTableHTML = `
      ${tbl("fin-hdr-tbl")}
        <thead>
          <tr>
            <th style="${cw("label")} background:#fff; padding:0;"></th>
            <th style="${cw("est")}   padding:5px 4px 4px; text-align:right;  font-size:10px; font-weight:700; color:rgba(0,0,0,0.45); letter-spacing:.06em; text-transform:uppercase; background:#f8fafc; ${shTL}"></th>
            <th style="${cw("inv")}   padding:5px 8px 4px; text-align:center; font-size:10px; font-weight:700; color:rgba(0,0,0,0.45); letter-spacing:.06em; text-transform:uppercase; background:#f8fafc; ${shTM}">Contract</th>
            <th style="${cw("dA")}    padding:5px 4px 4px; text-align:left;   font-size:10px; font-weight:700; color:rgba(0,0,0,0.45); letter-spacing:.06em; text-transform:uppercase; background:#f8fafc; ${shTR}"></th>
            <th style="${cw("gap")}   background:#fff; padding:0;"></th>
            <th style="${cw("ec")}    padding:5px 4px 4px; text-align:right;  font-size:10px; font-weight:700; color:rgba(0,0,0,0.45); letter-spacing:.06em; text-transform:uppercase; background:#fff7ed; ${shTL}"></th>
            <th style="${cw("exp")}   padding:5px 8px 4px; text-align:center; font-size:10px; font-weight:700; color:rgba(0,0,0,0.45); letter-spacing:.06em; text-transform:uppercase; background:#fff7ed; ${shTM}">Cost</th>
            <th style="${cw("dB")}    padding:5px 4px 4px; text-align:left;   font-size:10px; font-weight:700; color:rgba(0,0,0,0.45); letter-spacing:.06em; text-transform:uppercase; background:#fff7ed; ${shTR}"></th>
            <th style="${cw("gap2")}  background:#fff; padding:0;"></th>
            <th style="${cw("aP")}    padding:5px 8px 4px; text-align:center; font-size:10px; font-weight:700; color:rgba(0,0,0,0.45); letter-spacing:.06em; text-transform:uppercase; background:#f0fdf4; ${shTL}">Profit</th>
            <th style="${cw("pP")}    padding:5px 4px 4px; text-align:left;   font-size:10px; font-weight:700; color:rgba(0,0,0,0.45); letter-spacing:.06em; text-transform:uppercase; background:#f0fdf4; ${shTR}"></th>
          </tr>
          <tr>
            <th style="${cw("label")} padding:6px 8px; text-align:left; font-size:11px; font-weight:700; color:rgba(0,0,0,0.45); border-bottom:1px solid rgba(0,0,0,0.08); background:#fff;">Item</th>
            <th style="${cw("est")}   padding:6px 8px; text-align:right; font-size:11px; font-weight:700; color:rgba(0,0,0,0.55); border-bottom:1px solid rgba(0,0,0,0.08); background:#f8fafc; ${chL}">Estimate</th>
            <th style="${cw("inv")}   padding:6px 8px; text-align:right; font-size:11px; font-weight:700; color:rgba(0,0,0,0.55); border-bottom:1px solid rgba(0,0,0,0.08); background:#f8fafc;">Invoice</th>
            <th style="${cw("dA")}    padding:6px 8px; text-align:right; font-size:11px; font-weight:700; color:rgba(0,0,0,0.55); border-bottom:1px solid rgba(0,0,0,0.08); background:#f8fafc; ${chR}">Difference</th>
            <th style="${cw("gap")}   border-bottom:1px solid rgba(0,0,0,0.08); background:#fff;"></th>
            <th style="${cw("ec")}    padding:6px 8px; text-align:right; font-size:11px; font-weight:700; color:rgba(0,0,0,0.55); border-bottom:1px solid rgba(0,0,0,0.08); background:#fff7ed; ${chL}">Est. Cost Basis</th>
            <th style="${cw("exp")}   padding:6px 8px; text-align:right; font-size:11px; font-weight:700; color:rgba(0,0,0,0.55); border-bottom:1px solid rgba(0,0,0,0.08); background:#fff7ed;">Expense</th>
            <th style="${cw("dB")}    padding:6px 8px; text-align:right; font-size:11px; font-weight:700; color:rgba(0,0,0,0.55); border-bottom:1px solid rgba(0,0,0,0.08); background:#fff7ed; ${chR}">Difference</th>
            <th style="${cw("gap2")}  border-bottom:1px solid rgba(0,0,0,0.08); background:#fff;"></th>
            <th style="${cw("aP")}    padding:6px 8px; text-align:right; font-size:11px; font-weight:700; color:rgba(0,0,0,0.55); border-bottom:1px solid rgba(0,0,0,0.08); background:#f0fdf4; ${chL}">Projected Profit</th>
            <th style="${cw("pP")}    padding:6px 8px; text-align:right; font-size:11px; font-weight:700; color:rgba(0,0,0,0.55); border-bottom:1px solid rgba(0,0,0,0.08); background:#f0fdf4; ${chR}">Actual Profit</th>
          </tr>
        </thead>
      </table>`;

    // ── Body rows ──────────────────────────────────────────────────────────────
    let totEst=0, totInv=0, totEc=0, totExp=0;

    const bodyRowsHTML = items.map((item, i) => {
      const est = Number((data["estimate_line"]  || {})[item] || 0);
      const inv = Number((data["invoice_line"]   || {})[item] || 0);
      const ec  = Number((data["estimate_cost"]  || {})[item] || 0);
      const exp = Number((data["expense_line"]   || {})[item] || 0);
      totEst+=est; totInv+=inv; totEc+=ec; totExp+=exp;

      const diffA=inv-est, diffB=exp-ec, aP=inv-exp, pP=est-ec;
      const bgA = i%2 ? "#f1f5f9" : "#f8fafc";
      const bgB = i%2 ? "#feecdb" : "#fff7ed";
      const bgC = i%2 ? "#dcfce7" : "#f0fdf4";

      const chev = exp !== 0
        ? `<button type="button" data-fin-expand="${escapeHtml(item)}" title="Show expense detail" style="border:none;background:none;cursor:pointer;color:rgba(0,0,0,0.35);padding:0 5px 0 0;font-size:11px;line-height:1;">▸</button>`
        : `<span style="display:inline-block;width:14px;"></span>`;
      return `
        <tr data-fin-row="${escapeHtml(item)}" style="border-bottom:1px solid rgba(0,0,0,0.05);">
          <td style="${cw("label")} padding:6px 8px; font-size:12px; font-weight:600; color:#1a1a2e; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; background:#fff;">${chev}${escapeHtml(item)}</td>
          ${vCell(est,bgA,dL,"est")}    ${vCell(inv,bgA,"","inv")}    ${dfCell(diffA,est,bgA,dR,false,"dA")}
          <td style="${cw("gap")} background:#fff;"></td>
          ${vCell(ec,bgB,dL,"ec")}      ${vCell(exp,bgB,"","exp")}    ${dfCell(diffB,ec,bgB,dR,true,"dB")}
          <td style="${cw("gap2")} background:#fff;"></td>
          ${prCell(pP,est,bgC,dL,"aP")}  ${prCell(aP,inv,bgC,dR,"pP")}
        </tr>`;
    }).join("");

    const closerRow = `
      <tr>
        <td style="${cw("label")} background:#fff; padding-bottom:3px;"></td>
        <td style="${cw("est")}  background:#f8fafc; padding-bottom:3px; ${bcL}"></td>
        <td style="${cw("inv")}  background:#f8fafc; padding-bottom:3px; ${bcM}"></td>
        <td style="${cw("dA")}   background:#f8fafc; padding-bottom:3px; ${bcR}"></td>
        <td style="${cw("gap")}  background:#fff;"></td>
        <td style="${cw("ec")}   background:#fff7ed; padding-bottom:3px; ${bcL}"></td>
        <td style="${cw("exp")}  background:#fff7ed; padding-bottom:3px; ${bcM}"></td>
        <td style="${cw("dB")}   background:#fff7ed; padding-bottom:3px; ${bcR}"></td>
        <td style="${cw("gap2")} background:#fff;"></td>
        <td style="${cw("aP")}   background:#f0fdf4; padding-bottom:3px; ${bcL}"></td>
        <td style="${cw("pP")}   background:#f0fdf4; padding-bottom:3px; ${bcR}"></td>
      </tr>`;

    const bodyTableHTML = `
      ${tbl("fin-body-tbl")}
        <tbody>
          ${bodyRowsHTML}
          ${closerRow}
        </tbody>
      </table>`;

    // ── Footer totals table ────────────────────────────────────────────────────
    const tDA=totInv-totEst, tDB=totExp-totEc, tAP=totInv-totExp, tPP=totInv-totEc;

    const footerTableHTML = `
      ${tbl("fin-ftr-tbl")}
        <tbody>
          <tr>
            <td style="${cw("label")} padding:7px 8px; font-size:12px; font-weight:700; color:#1a1a2e; background:#fff;">Total</td>
            ${tvCell(totEst,"#e2e8f0",ttL,"est")}   ${tvCell(totInv,"#e2e8f0",ttM,"inv")}   ${tdfCell(tDA,totEst,"#e2e8f0",ttR,false,"dA")}
            <td style="${cw("gap")} background:#fff;"></td>
            ${tvCell(totEc,"#fed7aa",ttL,"ec")}     ${tvCell(totExp,"#fed7aa",ttM,"exp")}    ${tdfCell(tDB,totEc,"#fed7aa",ttR,true,"dB")}
            <td style="${cw("gap2")} background:#fff;"></td>
            ${tprCell(tPP,totInv,"#bbf7d0",ttL,"aP")}   ${tprCell(tAP,totInv,"#bbf7d0",ttR,"pP")}
          </tr>
        </tbody>
      </table>`;

    // ── Assemble ───────────────────────────────────────────────────────────────
    // Outer div uses max-height:100% (not height:100%) so it is only as tall as
    // its content when rows are few — totals snap directly under the body table.
    // When rows overflow the modal height, the body div scrolls and totals still
    // sit directly below the last visible row.
    // Sum of fixed column widths defined in PX above (160+90+90+130+10+110+90+130+10+115+130).
    // Stamping this as min-width on the layout root forces finModalBody to overflow
    // horizontally on narrow viewports, enabling the swipe-to-pan behavior.
    const layoutMinWidth = Object.values(PX).reduce((s, n) => s + n, 0);

    document.getElementById("finModalBody").innerHTML = `
      <div style="display:flex; flex-direction:column; max-height:100%; min-width:${layoutMinWidth}px; overflow:hidden;">

        <!-- Fixed header -->
        <div id="fin-hdr" style="flex-shrink:0; overflow:hidden;">
          ${headerTableHTML}
        </div>

        <!-- Scrollable body — flex:1 with min-height:0 allows it to shrink when
             content fits, and scroll when content overflows max-height -->
        <div id="fin-body" style="flex:1 1 auto; overflow-y:auto; overflow-x:hidden; min-height:0;">
          ${bodyTableHTML}
        </div>

        <!-- Totals — always directly under body, 8px visual gap -->
        <div id="fin-ftr" style="flex-shrink:0; overflow:hidden; margin-top:8px;">
          ${footerTableHTML}
        </div>

      </div>`;

    // ── Drill-down: chevron expands the raw expense lines behind an item ────────
    const finMoney = (n) => (n < 0 ? "-" : "") + "$" + Math.abs(Math.round(n)).toLocaleString("en-US");
    function renderFinLines(lines) {
      if (!lines || !lines.length) return `<div style="padding:8px 12px 8px 28px;color:rgba(0,0,0,0.4);font-size:11px;">No detail lines.</div>`;
      const body = lines.map(l => `<tr style="border-top:1px solid rgba(0,0,0,0.06);">
        <td style="padding:4px 8px;">${escapeHtml(l.vendor || "—")}</td>
        <td style="padding:4px 8px;color:rgba(0,0,0,0.5);white-space:nowrap;">${escapeHtml(l.entity_type || "")}${l.doc_number ? " #" + escapeHtml(l.doc_number) : ""}</td>
        <td style="padding:4px 8px;color:rgba(0,0,0,0.5);white-space:nowrap;font-variant-numeric:tabular-nums;">${escapeHtml((l.txn_date || "").slice(0, 10))}</td>
        <td style="padding:4px 8px;color:rgba(0,0,0,0.6);max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(l.description || "")}">${escapeHtml(l.description || "")}</td>
        <td style="padding:4px 8px;text-align:right;font-variant-numeric:tabular-nums;font-weight:600;">${finMoney(l.amount)}</td>
      </tr>`).join("");
      return `<div style="padding:6px 8px 10px 28px;background:#fafafa;">
        <table style="width:100%;border-collapse:collapse;font-size:11px;">
          <thead><tr style="color:rgba(0,0,0,0.4);text-align:left;">
            <th style="padding:2px 8px;font-weight:700;">Vendor</th><th style="padding:2px 8px;font-weight:700;">Source</th>
            <th style="padding:2px 8px;font-weight:700;">Date</th><th style="padding:2px 8px;font-weight:700;">Description</th>
            <th style="padding:2px 8px;font-weight:700;text-align:right;">Amount</th>
          </tr></thead><tbody>${body}</tbody>
        </table></div>`;
    }
    document.querySelectorAll("#fin-body-tbl [data-fin-expand]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const item = btn.getAttribute("data-fin-expand");
        const sel = (s) => `#fin-body-tbl tr[${s}="${CSS.escape(item)}"]`;
        const existing = document.querySelector(sel("data-fin-detail"));
        if (existing) { existing.remove(); btn.textContent = "▸"; return; }
        btn.textContent = "▾";
        const row = document.querySelector(sel("data-fin-row"));
        const tr = document.createElement("tr");
        tr.setAttribute("data-fin-detail", item);
        tr.innerHTML = `<td colspan="11" style="padding:0;"><div style="padding:8px 12px 8px 28px;color:rgba(0,0,0,0.4);font-size:11px;">Loading…</div></td>`;
        row.after(tr);
        try {
          const det = await api("/projects/financials/by-item/lines", { method: "POST", body: JSON.stringify({ project_qbo_ids: qboIds, item_name: item, kind: "expense" }) });
          tr.querySelector("td").innerHTML = renderFinLines(det.lines);
        } catch (e) { tr.querySelector("td").innerHTML = `<td colspan="11"><div style="padding:8px 12px 8px 28px;color:#dc2626;font-size:11px;">Failed to load detail.</div></td>`; }
      });
    });

    // Compensate header + footer for scrollbar width so columns stay aligned
    requestAnimationFrame(() => {
      const body = document.getElementById("fin-body");
      const hdr  = document.getElementById("fin-hdr");
      const ftr  = document.getElementById("fin-ftr");
      if (!body || !hdr || !ftr) return;
      function syncPad() {
        const sb = body.offsetWidth - body.clientWidth;
        hdr.style.paddingRight = sb > 0 ? sb + "px" : "0";
        ftr.style.paddingRight = sb > 0 ? sb + "px" : "0";
      }
      syncPad();
      new ResizeObserver(syncPad).observe(body);
    });
  }
  // ── KPI card click handler ─────────────────────────────────────────────────
  document.getElementById("kpiStrip").addEventListener("click", e => {
    const card = e.target.closest("[data-kpi-card]");
    if (!card) return;
    if (!state.financialsLoaded) return;   // ignore clicks on skeleton cards
    const cardKey = card.getAttribute("data-kpi-card");
    // Pass the currently-filtered list so the modal scopes to what's visible
    const currentList = sorted(filtered());
    openFinancialsModal(cardKey, currentList);
  });

  // ── Financials modal close handlers ───────────────────────────────────────
  document.getElementById("finModalClose").addEventListener("click", closeFinModal);
  document.getElementById("finModal").addEventListener("click", e => {
    if (e.target.closest("[data-close-fin-modal='1']")) closeFinModal();
  });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && !document.getElementById("finModal").classList.contains("hidden")) {
      closeFinModal();
    }
  });

  // ── AR Balance modal ────────────────────────────────────────────────────────

  let _arResizeObserver = null; // stored here so closeArModal can disconnect it

  function closeArModal() {
    document.getElementById("arModal").classList.add("hidden");
    if (_arResizeObserver) { _arResizeObserver.disconnect(); _arResizeObserver = null; }
  }

async function openArModal(triggerEl, qboIds = []) {
    const modal = document.getElementById("arModal");
    const panel = document.getElementById("arModalPanel");
    const body  = document.getElementById("arModalBody");
    const sub   = document.getElementById("arModalSubtitle");

    // Sort state — default by due_date ascending
    let arSortKey = "due_date";
    let arSortDir = "asc";

    // Disconnect any previous resize observer before setting up a new one
    if (_arResizeObserver) { _arResizeObserver.disconnect(); _arResizeObserver = null; }

    // Compute and apply panel position + maxHeight.
    // No fixed height — panel sizes to content, capped by maxHeight.
    function positionPanel() {
      if (!triggerEl) return;
      const rect      = triggerEl.getBoundingClientRect();
      const panelTop  = rect.bottom + 8;
      const finInner  = document.querySelector("#finModal .rounded-3xl");
      const finRect   = finInner ? finInner.getBoundingClientRect() : null;
      const finBottom = finRect ? finRect.bottom - 40 : window.innerHeight - 56;
      const maxH      = Math.max(120, finBottom - panelTop);

      // Constrain the AR panel to sit INSIDE the Financials modal — both width
      // and horizontal position. The 12px insets keep a small visual gap from
      // the parent modal's edges. If the trigger is far to the right, the panel
      // shifts left so its right edge stays within the modal.
      const insetX     = 12;
      const leftBound  = finRect ? finRect.left  + insetX : 8;
      const rightBound = finRect ? finRect.right - insetX : window.innerWidth - 16;
      const available  = rightBound - leftBound;
      const desiredWidth = Math.min(900, available);
      const maxLeft      = rightBound - desiredWidth;
      const clampedLeft  = Math.max(leftBound, Math.min(rect.left, maxLeft));

      panel.style.top       = `${panelTop}px`;
      panel.style.left      = `${clampedLeft}px`;
      panel.style.width     = `${desiredWidth}px`;
      panel.style.maxWidth  = `${available}px`;
      panel.style.height    = "";           // no fixed height — sizes to content
      panel.style.maxHeight = `${maxH}px`;
      panel.style.transform = "";
    }

    positionPanel();

    // Watch finModal for size changes and reposition the AR panel accordingly
    const finInner = document.querySelector("#finModal .rounded-3xl");
    if (finInner) {
      _arResizeObserver = new ResizeObserver(() => positionPanel());
      _arResizeObserver.observe(finInner);
    }

    body.className = "flex-1 min-h-0 overflow-auto text-xs text-black/40 flex items-center justify-center h-24";
    body.innerHTML = `<div class="flex items-center justify-center h-24 text-black/40 text-xs">Loading…</div>`;
    modal.classList.remove("hidden");

    let data;
    try {
      // POST with qboIds so the endpoint only returns invoices for filtered projects
      data = await api("/projects/ar-balance", {
        method: "POST",
        body:   JSON.stringify({ project_qbo_ids: qboIds }),
      });
    } catch (err) {
      body.innerHTML = `<div class="p-4 text-red-500 text-xs">${escapeHtml(String(err.message))}</div>`;
      return;
    }

    const invoices = data.invoices || [];
    const today    = new Date();
    today.setHours(0, 0, 0, 0);

    const totalBal = invoices.reduce((s, r) => s + Number(r.balance_amt || 0), 0);
    const totalInv = invoices.reduce((s, r) => s + Number(r.total_amt   || 0), 0);
    sub.textContent = `${invoices.length} open invoice${invoices.length === 1 ? "" : "s"} · ${$$(totalInv)} invoiced · ${$$(totalBal)} outstanding`;

    if (!invoices.length) {
      body.innerHTML = `<div class="flex items-center justify-center h-24 text-black/40 text-xs">No open invoices.</div>`;
      return;
    }

    function daysOverdue(dueDateStr) {
      if (!dueDateStr) return null;
      const due = new Date(dueDateStr);
      due.setHours(0, 0, 0, 0);
      return Math.floor((today - due) / 86400000);
    }

    function fmtDate(d) {
      if (!d) return "—";
      const [y, m, day] = d.split("-");
      return new Date(+y, +m - 1, +day).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    }

    // Enrich each invoice with computed days value for sorting
    const enriched = invoices.map(r => ({
      ...r,
      _days: daysOverdue(r.due_date),
    }));

    function renderArTable() {
      // Reset body to plain scroll container before rendering table.
      // overflow-auto so wide tables can pan horizontally on mobile.
      body.className = "flex-1 min-h-0 overflow-auto";

      // Sort
      const sorted = [...enriched].sort((a, b) => {
        let av, bv;
        if (arSortKey === "project_name") {
          av = (a.project_name || "").toLowerCase();
          bv = (b.project_name || "").toLowerCase();
        } else if (arSortKey === "txn_date") {
          av = a.txn_date || "";
          bv = b.txn_date || "";
        } else if (arSortKey === "due_date") {
          av = a.due_date || "";
          bv = b.due_date || "";
        } else if (arSortKey === "total_amt") {
          av = Number(a.total_amt || 0);
          bv = Number(b.total_amt || 0);
        } else if (arSortKey === "balance_amt") {
          av = Number(a.balance_amt || 0);
          bv = Number(b.balance_amt || 0);
        } else if (arSortKey === "sales_term_name") {
          av = (a.sales_term_name || "").toLowerCase();
          bv = (b.sales_term_name || "").toLowerCase();
        } else if (arSortKey === "_days") {
          av = a._days ?? -Infinity;
          bv = b._days ?? -Infinity;
        }
        if (av < bv) return arSortDir === "asc" ? -1 : 1;
        if (av > bv) return arSortDir === "asc" ? 1 : -1;
        return 0;
      });

      const rows = sorted.map((r, i) => {
        const days     = r._days;
        const overdue  = days !== null && days > 0;
        const dueToday = days === 0;
        const rowBg    = i % 2 ? "background:#fafafa;" : "";

        let overdueCell;
        if (days === null) {
          overdueCell = `<td class="py-2 px-3 text-right text-black/30 whitespace-nowrap">—</td>`;
        } else if (overdue) {
          overdueCell = `<td class="py-2 px-3 text-right font-semibold whitespace-nowrap" style="color:#dc2626;">${days}d overdue</td>`;
        } else if (dueToday) {
          overdueCell = `<td class="py-2 px-3 text-right font-semibold whitespace-nowrap" style="color:#d97706;">Due today</td>`;
        } else {
          overdueCell = `<td class="py-2 px-3 text-right whitespace-nowrap" style="color:#059669;">Due in ${Math.abs(days)}d</td>`;
        }

        return `
          <tr style="border-bottom:1px solid rgba(0,0,0,0.05); ${rowBg}">
            <td class="py-2 px-3 font-semibold text-ink-900 whitespace-nowrap"
                style="max-width:220px;overflow:hidden;text-overflow:ellipsis;"
                title="${escapeHtml(r.project_name || "")}">${escapeHtml(r.project_name || "—")}</td>
            <td class="py-2 px-3 text-right text-black/50 whitespace-nowrap">${fmtDate(r.txn_date)}</td>
            <td class="py-2 px-3 text-right text-black/50 whitespace-nowrap">${fmtDate(r.due_date)}</td>
            <td class="py-2 px-3 text-right tabular-nums whitespace-nowrap text-ink-900">${$$(Number(r.total_amt || 0))}</td>
            <td class="py-2 px-3 text-right tabular-nums font-semibold whitespace-nowrap" style="color:#b45309;">${$$(Number(r.balance_amt || 0))}</td>
            <td class="py-2 px-3 text-right text-black/40 whitespace-nowrap">${escapeHtml(r.sales_term_name || "—")}</td>
            ${overdueCell}
          </tr>`;
      }).join("");

      const HEADER_LABELS = {
        project_name:     "Project",
        txn_date:         "Invoice Sent",
        due_date:         "Due Date",
        total_amt:        "Invoice Amt",
        balance_amt:      "Balance Due",
        sales_term_name:  "Sales Term",
        _days:            "Days Overdue",
      };
      function thStyle(key, align = "right") {
        const active = arSortKey === key;
        const arrow  = active ? (arSortDir === "asc" ? " ▲" : " ▼") : "";
        return `<th class="py-2 px-3 text-${align} text-[10px] font-bold uppercase tracking-wide whitespace-nowrap cursor-pointer select-none ${active ? "text-black/70" : "text-black/40"} hover:text-black/60"
                    data-ar-sort="${key}">${HEADER_LABELS[key] || key}${arrow}</th>`;
      }

      body.innerHTML = `
        <table style="width:100%; border-collapse:collapse; font-size:12px;">
          <thead style="position:sticky; top:0; z-index:1; background:#f8fafc;">
            <tr style="border-bottom:2px solid rgba(0,0,0,0.08);">
              ${thStyle("project_name",    "left")}
              ${thStyle("txn_date",        "right")}
              ${thStyle("due_date",        "right")}
              ${thStyle("total_amt",       "right")}
              ${thStyle("balance_amt",     "right")}
              ${thStyle("sales_term_name", "right")}
              ${thStyle("_days",           "right")}
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>`;

      // Attach sort click handlers after innerHTML is set
      body.querySelectorAll("[data-ar-sort]").forEach(th => {
        th.addEventListener("click", () => {
          const key = th.getAttribute("data-ar-sort");
          if (arSortKey === key) {
            arSortDir = arSortDir === "asc" ? "desc" : "asc";
          } else {
            arSortKey = key;
            arSortDir = "asc";
          }
          renderArTable();
        });
      });
    }

    renderArTable();
  }

  document.getElementById("arModalClose").addEventListener("click", closeArModal);
  document.getElementById("arModalBackdrop").addEventListener("click", closeArModal);
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && !document.getElementById("arModal").classList.contains("hidden")) {
      closeArModal();
    }
  });

  // ── Estimates by Status modal ──────────────────────────────────────────────

  let _estResizeObserver = null;

  function closeEstModal() {
    document.getElementById("estModal").classList.add("hidden");
    if (_estResizeObserver) { _estResizeObserver.disconnect(); _estResizeObserver = null; }
  }

  async function openEstimatesModal(triggerEl, qboIds = []) {
    const modal = document.getElementById("estModal");
    const panel = document.getElementById("estModalPanel");
    const body  = document.getElementById("estModalBody");
    const sub   = document.getElementById("estModalSubtitle");

    // Sort state
    let estSortKey = "project_name";
    let estSortDir = "asc";

    if (_estResizeObserver) { _estResizeObserver.disconnect(); _estResizeObserver = null; }

    function positionPanel() {
      if (!triggerEl) return;
      const rect      = triggerEl.getBoundingClientRect();
      const panelTop  = rect.bottom + 8;
      const finInner  = document.querySelector("#finModal .rounded-3xl");
      const finBottom = finInner ? finInner.getBoundingClientRect().bottom - 40 : window.innerHeight - 56;
      const maxH      = Math.max(160, finBottom - panelTop);

      panel.style.top       = `${panelTop}px`;
      panel.style.left      = `${rect.left}px`;
      panel.style.width     = "880px";
      panel.style.height    = "";
      panel.style.maxHeight = `${maxH}px`;
      panel.style.transform = "";
    }
    positionPanel();

    const finInner = document.querySelector("#finModal .rounded-3xl");
    if (finInner) {
      _estResizeObserver = new ResizeObserver(() => positionPanel());
      _estResizeObserver.observe(finInner);
    }

    body.className = "flex-1 min-h-0 overflow-auto text-xs text-black/40 flex items-center justify-center h-24";
    body.innerHTML = `<div class="flex items-center justify-center h-24 text-black/40 text-xs">Loading…</div>`;
    modal.classList.remove("hidden");

    let data;
    try {
      data = await api("/projects/estimates-by-status", {
        method: "POST",
        body:   JSON.stringify({ project_qbo_ids: qboIds }),
      });
    } catch (err) {
      body.innerHTML = `<div class="p-4 text-red-500 text-xs">${escapeHtml(String(err.message))}</div>`;
      return;
    }

    const rows = data.estimates || [];
    if (!rows.length) {
      sub.textContent = `0 projects with estimates`;
      body.innerHTML = `<div class="flex items-center justify-center h-24 text-black/40 text-xs">No estimates found.</div>`;
      return;
    }

    // Subtitle: project count + total
    const grandTotal = rows.reduce((s, r) => s + Number(r.total_amt || 0), 0);
    sub.textContent = `${rows.length} project${rows.length === 1 ? "" : "s"} · ${$$(grandTotal)} total · Pending and Rejected are excluded from Financials`;

    // Status columns in lifecycle order. Pending and Rejected get an
    // excluded-from-financials visual hint (light grey background).
    const STATUS_COLS = [
      { key: "pending_amt",   label: "Pending",   excluded: true  },
      { key: "accepted_amt",  label: "Accepted",  excluded: false },
      { key: "converted_amt", label: "Converted", excluded: false },
      { key: "closed_amt",    label: "Closed",    excluded: false },
      { key: "rejected_amt",  label: "Rejected",  excluded: true  },
    ];

    function renderEstTable() {
      body.className = "flex-1 min-h-0 overflow-auto";

      const sortedRows = [...rows].sort((a, b) => {
        let av, bv;
        if (estSortKey === "project_name") {
          av = (a.project_name || "").toLowerCase();
          bv = (b.project_name || "").toLowerCase();
        } else {
          av = Number(a[estSortKey] || 0);
          bv = Number(b[estSortKey] || 0);
        }
        if (av < bv) return estSortDir === "asc" ? -1 : 1;
        if (av > bv) return estSortDir === "asc" ? 1 : -1;
        return 0;
      });

      // Column footers: sum each status across visible rows
      const totals = STATUS_COLS.reduce((acc, c) => {
        acc[c.key] = sortedRows.reduce((s, r) => s + Number(r[c.key] || 0), 0);
        return acc;
      }, {});
      const totalsTotal = sortedRows.reduce((s, r) => s + Number(r.total_amt || 0), 0);

      function fmtCell(n, excluded) {
        const v = Number(n || 0);
        if (v === 0) return `<td class="py-2 px-3 text-right text-black/25 whitespace-nowrap tabular-nums" style="${excluded ? "background:rgba(0,0,0,0.02);" : ""}">—</td>`;
        return `<td class="py-2 px-3 text-right tabular-nums whitespace-nowrap ${excluded ? "text-black/50" : "text-ink-900 font-semibold"}" style="${excluded ? "background:rgba(0,0,0,0.02);" : ""}">${$$(v)}</td>`;
      }

      const bodyRows = sortedRows.map((r, i) => {
        const rowBg = i % 2 ? "background:#fafafa;" : "";
        return `
          <tr style="border-bottom:1px solid rgba(0,0,0,0.05); ${rowBg}">
            <td class="py-2 px-3 font-semibold text-ink-900 whitespace-nowrap"
                style="max-width:240px;overflow:hidden;text-overflow:ellipsis;"
                title="${escapeHtml(r.project_name || "")}">${escapeHtml(r.project_name || "—")}</td>
            ${STATUS_COLS.map(c => fmtCell(r[c.key], c.excluded)).join("")}
            <td class="py-2 px-3 text-right tabular-nums font-extrabold text-ink-900 whitespace-nowrap">${$$(Number(r.total_amt || 0))}</td>
          </tr>`;
      }).join("");

      const totalsRow = `
        <tr style="border-top:2px solid rgba(0,0,0,0.13); background:#f1f5f9;">
          <td class="py-2 px-3 font-extrabold text-ink-900 whitespace-nowrap">Totals</td>
          ${STATUS_COLS.map(c => `<td class="py-2 px-3 text-right tabular-nums font-extrabold whitespace-nowrap ${c.excluded ? "text-black/50" : "text-ink-900"}" style="${c.excluded ? "background:rgba(0,0,0,0.04);" : ""}">${$$(totals[c.key])}</td>`).join("")}
          <td class="py-2 px-3 text-right tabular-nums font-extrabold text-ink-900 whitespace-nowrap">${$$(totalsTotal)}</td>
        </tr>`;

      function thStyle(key, label, align = "right", excluded = false) {
        const active = estSortKey === key;
        const arrow  = active ? (estSortDir === "asc" ? " ▲" : " ▼") : "";
        return `<th class="py-2 px-3 text-${align} text-[10px] font-bold uppercase tracking-wide whitespace-nowrap cursor-pointer select-none ${active ? "text-black/70" : "text-black/40"} hover:text-black/60"
                    data-est-sort="${key}"
                    style="${excluded ? "background:rgba(0,0,0,0.03);" : ""}">${escapeHtml(label)}${arrow}</th>`;
      }

      body.innerHTML = `
        <table style="width:100%; border-collapse:collapse; font-size:12px;">
          <thead style="position:sticky; top:0; z-index:1; background:#f8fafc;">
            <tr style="border-bottom:2px solid rgba(0,0,0,0.08);">
              ${thStyle("project_name", "Project", "left")}
              ${STATUS_COLS.map(c => thStyle(c.key, c.label, "right", c.excluded)).join("")}
              ${thStyle("total_amt", "Total", "right")}
            </tr>
          </thead>
          <tbody>${bodyRows}</tbody>
          <tfoot>${totalsRow}</tfoot>
        </table>
        <div class="px-3 py-2 text-[11px] text-black/45 italic">
          Shaded columns (Pending, Rejected) are <strong>not</strong> included in the Financials totals on the page.
        </div>`;

      body.querySelectorAll("[data-est-sort]").forEach(th => {
        th.addEventListener("click", () => {
          const key = th.getAttribute("data-est-sort");
          if (estSortKey === key) {
            estSortDir = estSortDir === "asc" ? "desc" : "asc";
          } else {
            estSortKey = key;
            estSortDir = key === "project_name" ? "asc" : "desc";
          }
          renderEstTable();
        });
      });
    }

    renderEstTable();
  }

  document.getElementById("estModalClose").addEventListener("click", closeEstModal);
  document.getElementById("estModalBackdrop").addEventListener("click", closeEstModal);
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && !document.getElementById("estModal").classList.contains("hidden")) {
      closeEstModal();
    }
  });

  // ── initial render ─────────────────────────────────────────────────────────
  // Shell + skeletons render immediately so navigation feels instant.
  renderAll();
  // Double rAF ensures KPI strip + card header are laid out before measuring.
  requestAnimationFrame(() => requestAnimationFrame(fitCardHeight));

  // ── Progressive data load — both endpoints fire in parallel ───────────────
  const basicPromise      = api("/projects/basic");
  const financialsPromise = api("/projects/financials");

  // As soon as basic data arrives, show the real rows with skeleton financials
  basicPromise.then(data => {
    rows = data.projects || [];
    // One status per job, derived (see LIFE); the per-line statuses stay on line_statuses.
    rows.forEach((r) => { r.line_statuses = r.all_statuses; r.all_statuses = r.life?.status || ""; });
    state.loadingBasic = false;
    renderAll();
    requestAnimationFrame(() => requestAnimationFrame(fitCardHeight));
  }).catch(err => {
    console.error("Failed to load /projects/basic:", err);
    state.loadingBasic = false;
    renderAll();
  });

  // Merge financials once BOTH promises have settled (order-independent)
  Promise.all([basicPromise.catch(() => null), financialsPromise]).then(([_, finData]) => {
    const map = {};
    (finData?.financials || []).forEach(f => { map[String(f.qbo_customer_id)] = f; });
    rows.forEach(r => {
      const f = map[String(r.qbo_customer_id)];
      if (f) Object.assign(r, f);
    });
    state.financialsLoaded = true;
    renderAll();
  }).catch(err => {
    console.error("Failed to load /projects/financials:", err);
    state.financialsLoaded = true;   // stop showing skeletons even on error
    renderAll();
  });
}