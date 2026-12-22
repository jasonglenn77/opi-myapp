import { openSetupOverlay } from "../utils/setup-overlay.js";
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { fmtMoney } from "../utils/format.js";

export async function cashflowPage(routeFn) {
  let mode = "forecast_v2"; // "forecast_v2" | "forecast" | "actuals"

  const bodyHtml = `
    <div class="card px-4 py-3 mb-4">
      <div class="flex flex-wrap items-end gap-x-3 gap-y-2">
        <div class="flex items-center gap-1.5">
          <button id="cfModeV2" class="px-3 py-1.5 rounded-xl text-sm font-bold border border-black/15">Forecast</button>
          <button id="cfModeActuals" class="px-3 py-1.5 rounded-xl text-sm font-bold border border-black/15">Actuals</button>
        </div>
        <div>
          <div class="label mb-0.5">Opening cash (bank balance)</div>
          <div class="flex items-center gap-1.5">
            <input id="cfOpening" type="number" step="1000" class="input py-1.5" style="width:140px" placeholder="Type it" title="Today's bank balance, typed by you (not read from QuickBooks or the B250)" />
            <input id="cfOpenAsOf" type="date" class="input py-1.5" style="width:140px" title="The date this balance is as of" />
            <button id="cfOpenSave" type="button" class="px-3 py-1.5 rounded-xl text-sm font-semibold border border-black/15 hover:bg-black/5 disabled:opacity-40" disabled title="Save this opening cash for everyone">Save</button>
          </div>
        </div>
        <div>
          <div class="label mb-0.5">Start week ending</div>
          <input id="cfStart" type="date" class="input py-1.5" style="width:155px" />
        </div>
        <div id="cfWeeksWrap" class="hidden">
          <div class="label mb-0.5"># weeks</div>
          <input id="cfWeeks" type="number" min="1" max="520" step="1" class="input py-1.5" style="width:78px" value="13" />
        </div>
        <div id="cfHorizon" class="hidden">
          <div class="label mb-0.5">Horizon</div>
          <div class="flex items-center gap-1">
            <button data-wk="13" class="cf-wk px-2 py-1.5 rounded-lg text-xs font-bold border border-black/15">13</button>
            <button data-wk="26" class="cf-wk px-2 py-1.5 rounded-lg text-xs font-bold border border-black/15">26</button>
            <button data-wk="52" class="cf-wk px-2 py-1.5 rounded-lg text-xs font-bold border border-black/15">52</button>
            <input id="cfHorizonWeeks" type="number" min="4" max="520" step="1" class="input py-1.5 ml-1" style="width:74px" value="26" title="Weeks to forecast (no cap)" />
            <span class="text-[11px] text-black/40">wks</span>
          </div>
        </div>
        <button id="cfGenerate" class="btn-primary py-2">Generate</button>
        <button id="cfOverhead" class="hidden px-3 py-2 rounded-xl text-sm font-semibold border border-black/15 hover:bg-black/5">Overhead</button>
        <button id="cfInfo" type="button" title="How this page works" class="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-black/15 text-black/55 hover:bg-black/5">
          <svg viewBox="0 0 24 24" class="size-5" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 11v5" stroke-linecap="round"/><circle cx="12" cy="8" r="0.6" fill="currentColor" stroke="none"/></svg>
        </button>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-x-4 mt-1.5">
        <div id="cfModeDesc" class="text-xs text-black/55"></div>
        <div id="cfBalSource" class="text-[10px] text-black/40"></div>
      </div>
    </div>

    <div id="cfInfoModal" class="fixed inset-0 hidden items-center justify-center bg-black/40 p-4" style="z-index:70;">
      <div class="card p-6 flex flex-col" style="width:100%;max-width:42rem;max-height:85vh;overflow:hidden;">
        <div class="flex items-center justify-between mb-3">
          <div class="text-lg font-extrabold">How the Cash Flow page works</div>
          <button id="cfInfoClose" class="rounded-xl border border-black/15 px-3 py-1.5 text-sm font-semibold text-ink-800 hover:bg-black/5">Close</button>
        </div>
        <div class="text-sm text-black/70 space-y-4 overflow-y-auto pr-1" style="min-height:0;">
          <div>
            <div class="font-bold text-ink-900 mb-1">The one rule</div>
            <p class="text-black/65">Each job has three kinds of money: <b>invoices</b>, <b>contract labor</b> and <b>expenses</b> (each expense type on its own). For each one, the page takes the larger of the accepted estimate and the schedule, less what QuickBooks shows. What's left is always in one place:</p>
            <table class="cfx-rules"><tbody>
              <tr><th>A week</th><td>It has a date from this week on.</td></tr>
              <tr><th>Past due</th><td>Its date passed.</td></tr>
              <tr><th>Not scheduled</th><td>It has no date, or the schedule is short of the estimate.</td></tr>
            </tbody></table>
            <p class="text-black/65 mt-1.5">It stays there until it's in QuickBooks or the job is closed out. Closing a job out drops its plans; open QuickBooks invoices and bills stay.</p>
          </div>

          <div>
            <div class="font-bold text-ink-900 mb-1">What counts in the balance</div>
            <p class="text-black/65">The balance starts at the opening cash, then each week adds cash in and takes off cash out. <b>Not scheduled</b> and <b>Past due</b> each have a switch in their column header. "In balance" counts the column before week 1; "Left out" only shows it. The switches change your view, nobody else's.</p>
            <table class="cfx-rules"><thead><tr><th>Past due</th><th>Counted?</th><th>Why</th></tr></thead><tbody>
              <tr><td>Open invoices</td><td><b>Yes</b></td><td>Billed, still to collect</td></tr>
              <tr><td>Open bills</td><td><b>Yes</b></td><td>Owed</td></tr>
              <tr><td>Crew pay not billed yet</td><td><b>Yes</b></td><td>Owed</td></tr>
              <tr><td>Planned invoices never sent</td><td>Shown only</td><td>Nobody can pay an invoice they haven't got</td></tr>
              <tr><td>Planned expenses</td><td>Shown only</td><td>Once the date passes, it's not expected</td></tr>
            </tbody></table>
            <p class="text-black/65 mt-1.5">Amounts in <span class="cfx-memo-amt">(brackets)</span> are shown, not counted. To expect one again, give it a new date in Project Setup.</p>
          </div>

          <div>
            <div class="font-bold text-ink-900 mb-1">Invoices</div>
            <ul class="list-disc ml-5 space-y-1 text-black/65">
              <li>A sent invoice sits on its expected-paid date, or its due date if there isn't one. When that date passes, it moves to Past due. A new expected date moves it to that week.</li>
              <li>If an invoice goes out for a different amount than planned, the difference goes onto the next unsent invoice. Later invoices keep their dates. With none left, the difference is Not scheduled.</li>
              <li>Held retainage is expected 30 days after the job ends.</li>
            </ul>
          </div>

          <div>
            <div class="font-bold text-ink-900 mb-1">Contract labor</div>
            <ul class="list-disc ml-5 space-y-1 text-black/65">
              <li>Each crew's own bills on that job pay its own pay lines, earliest first. A payment to the crew for another job never covers a line.</li>
              <li>A crew bill counts once it's entered in QuickBooks. Until it's paid, it shows under Open bills.</li>
              <li>Within the estimate, money paid ahead comes off the next lines. Once a job is over its estimate, lines still ahead count in full and the job shows "over est."</li>
              <li>Estimated labor with no pay line is Not scheduled.</li>
            </ul>
          </div>

          <div>
            <div class="font-bold text-ink-900 mb-1">Expenses</div>
            <ul class="list-disc ml-5 space-y-1 text-black/65">
              <li>Spending uses up the schedule earliest first, for each expense type.</li>
              <li>Card and check spend has already left the bank. A bill also shows under Open bills until it's paid.</li>
            </ul>
          </div>

          <div>
            <div class="font-bold text-ink-900 mb-1">Opening cash</div>
            <p class="text-black/65">Someone types the bank balance and the date it's as of, then <b>Save</b>. It isn't read from QuickBooks. Update it every week: money that moved since that date isn't in the forecast. A figure you type without saving only changes your view.</p>
          </div>

          <div>
            <div class="font-bold text-ink-900 mb-1">Overhead and payroll</div>
            <ul class="list-disc ml-5 space-y-1 text-black/65">
              <li><b>Overhead button</b>: changes a line for good (amount, how often, dates), or adds and removes lines. <b>auto</b> lines follow the last 12 months in QuickBooks, <b>edited</b> and <b>manual</b> ones keep what was typed.</li>
              <li><b>Typing in the grid</b>: open Recurring overhead and type in a cell to change that line for that one week. The balance changes at once; <b>Save for everyone</b> keeps it.</li>
              <li>Changed lines are marked and saved cells stay highlighted. <b>history</b> shows who changed what and when. Clear a cell to go back.</li>
            </ul>
          </div>

          <div>
            <div class="font-bold text-ink-900 mb-1">Making changes</div>
            <p class="text-black/65">Click a project, on its name or any amount. Its Assignment &amp; Schedule opens on the side, with the job's cash and what's past due or not scheduled on top. Change dates and amounts there. <b>Open in Project Setup</b> takes you to the full page.</p>
          </div>

          <div>
            <div class="font-bold text-ink-900 mb-1">Reading the page</div>
            <ul class="list-disc ml-5 space-y-1 text-black/65">
              <li><b>Dots</b>: black is in QuickBooks, green is scheduled, hollow is estimated.</li>
              <li><b>⇄</b> switches a section's view: by vendor, project, crew, expense type or category.</li>
              <li><b>After wk</b>: dated later than the last week shown.</li>
              <li><b>Actuals</b>: what already happened, by the week the cash moved.</li>
              <li>QuickBooks is read every night and whenever someone runs a sync. The timing behind planned dates is on the <a href="#/assumptions" class="text-brand-700 font-semibold hover:underline">Assumptions</a> page.</li>
            </ul>
          </div>
        </div>
      </div>
    </div>

    <div id="cfOverheadModal" class="fixed inset-0 hidden items-center justify-center bg-black/40 p-4" style="z-index:70;">
      <div class="card p-6 flex flex-col" style="width:100%;max-width:88rem;max-height:85vh;overflow:hidden;">
        <div class="flex items-center justify-between mb-1">
          <div class="text-lg font-extrabold">Recurring overhead</div>
          <button id="cfOverheadClose" class="rounded-xl border border-black/15 px-3 py-1.5 text-sm font-semibold text-ink-800 hover:bg-black/5">Close</button>
        </div>
        <div class="text-xs text-black/50 mb-3">The recurring cash going out — rent, insurance, payroll, loan payments. Each item lands in the forecast by its cadence from the reference date. Seeded from your trailing spend; edit into real items. Changes show in the forecast right away.</div>
        <div id="cfOverheadBody" class="overflow-y-auto overflow-x-auto" style="flex:1 1 auto;min-height:0;">Loading…</div>
        <div class="flex items-center justify-between gap-2 pt-3 border-t border-black/10 mt-2">
          <button id="cfOverheadAdd" class="text-sm font-semibold text-brand-700 hover:underline">+ Add item</button>
          <button id="cfOverheadDone" class="btn-primary">Done</button>
        </div>
      </div>
    </div>


    <div id="cfKpis" class="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4"></div>

    <div class="card p-0" style="overflow:clip">
      <div id="cfHead" class="hidden" style="position:sticky;top:0;z-index:6;overflow:hidden;background:#fff;border-bottom:1px solid rgba(0,0,0,.1);box-shadow:0 2px 4px -2px rgba(0,0,0,.08)"></div>
      <div id="cfScroll" class="overflow-x-auto" style="overflow-y:visible">
        <div id="cfGrid" class="p-4 text-sm text-black/50">Loading…</div>
      </div>
    </div>

  `;

  setShell({ title: "", subtitle: "", bodyHtml, showLogout: true, routeFn });

  const pageTitleBlock = document.getElementById("pageTitle")?.closest(".mb-5");
  if (pageTitleBlock && pageTitleBlock.style.display !== "none") {
    pageTitleBlock.style.display = "none";
    window.addEventListener("hashchange", () => { if (pageTitleBlock) pageTitleBlock.style.display = ""; }, { once: true });
  }

  const openingEl = document.getElementById("cfOpening");
  const startEl = document.getElementById("cfStart");
  const weeksEl = document.getElementById("cfWeeks");
  const weeksWrap = document.getElementById("cfWeeksWrap");
  const grid = document.getElementById("cfGrid");
  // The grid shows at full height (the page scrolls, not the card); it only
  // scrolls sideways for long horizons. A sideways-scrolling box can't pin its
  // own header to the page, so the week-date row is copied into #cfHead, which
  // sticks to the top of the window while the page scrolls and follows the
  // grid's sideways scroll. Its column widths are measured from the grid.
  const headEl = document.getElementById("cfHead");
  const scrollEl = document.getElementById("cfScroll");
  scrollEl.addEventListener("scroll", () => { headEl.scrollLeft = scrollEl.scrollLeft; }, { passive: true });
  function syncHead() {
    const table = grid.querySelector("table");
    const head = table && table.tHead && table.tHead.rows[0];
    if (!head) { headEl.classList.add("hidden"); headEl.innerHTML = ""; return; }
    const widths = [...head.cells].map((c) => c.getBoundingClientRect().width);
    const clone = head.cloneNode(true);
    [...clone.cells].forEach((c, i) => {
      c.style.width = c.style.minWidth = c.style.maxWidth = `${widths[i]}px`;
      c.style.position = i === 0 ? "sticky" : "static";
      c.style.top = "";
    });
    // same left offset as the grid's table (the grid has padding around it)
    const offset = table.getBoundingClientRect().left - scrollEl.getBoundingClientRect().left + scrollEl.scrollLeft;
    headEl.innerHTML = `<table class="text-sm" style="border-collapse:separate;border-spacing:0;table-layout:fixed;margin-left:${offset}px;width:${table.getBoundingClientRect().width}px"><thead></thead></table>`;
    headEl.querySelector("thead").appendChild(clone);
    head.style.visibility = "collapse";          // the pinned copy replaces it
    headEl.classList.remove("hidden");
    headEl.style.top = `${document.getElementById("topBar")?.getBoundingClientRect().height || 0}px`;  // pin below the app's top bar
    headEl.scrollLeft = scrollEl.scrollLeft;
  }
  window.addEventListener("resize", () => { const h = grid.querySelector("table")?.tHead?.rows[0]; if (h) h.style.visibility = ""; syncHead(); });
  const kpis = document.getElementById("cfKpis");
  const modeDesc = document.getElementById("cfModeDesc");
  const btnV2 = document.getElementById("cfModeV2");
  const btnActuals = document.getElementById("cfModeActuals");
  const horizonWrap = document.getElementById("cfHorizon");
  const horizonWeeks = document.getElementById("cfHorizonWeeks");

  // Which grid sections are expanded / which view (⇄) each shows — kept across
  // re-renders so a background refresh doesn't collapse what you opened.
  const expanded = new Set(), viewOf = {};

  // ---- formatting helpers ----
  const cell = (n) => {
    const v = Math.round(Number(n) || 0);
    if (v === 0) return `<span class="text-black/20">–</span>`;
    const s = Math.abs(v).toLocaleString("en-US");
    return v < 0 ? `<span class="text-red-600">(${s})</span>` : s;
  };
  const STICKY = "position:sticky;left:0;z-index:1;";
  const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const numCells = (arr, extraCls = "") =>
    arr.map(v => `<td class="px-2 py-1 text-right whitespace-nowrap ${extraCls}" style="font-variant-numeric:tabular-nums">${cell(v)}</td>`).join("");

  function dataRow(label, values, opts = {}) {
    const { bold = false, bg = "#ffffff", indent = false, toggleGroup = null } = opts;
    const chevron = toggleGroup ? `<button data-toggle="${toggleGroup}" class="mr-1 text-black/40 hover:text-black" style="font-size:11px">▸</button>` : "";
    const pad = indent ? "padding-left:1.75rem" : "padding-left:0.75rem";
    return `<tr>
        <td class="py-1 pr-3 ${bold ? "font-bold" : ""} whitespace-nowrap" style="${STICKY}background:${bg};${pad}">${chevron}${escapeHtml(label)}</td>
        ${numCells(values, bold ? "font-semibold" : "")}
      </tr>`;
  }

  const detailRows = (rows, group, bg = "#ffffff") => rows.map(r => `
      <tr class="cf-detail" data-group="${group}" style="display:none">
        <td class="py-1 pr-3 text-black/60 whitespace-nowrap" style="${STICKY}background:${bg};padding-left:2.5rem">${escapeHtml(r.label)}</td>
        ${numCells(r.weekly, "text-black/60")}
      </tr>`).join("");

  // a project name that opens its Project Setup (see openInSetup)
  const projA = (id, name, tab = "", cls = "text-blue-700 hover:underline font-semibold") =>
    `<a href="#/setup?job=${encodeURIComponent(String(id))}" data-cf-proj="${escapeHtml(String(id))}"${tab ? ` data-cf-tab="${tab}"` : ""} class="${cls}">${escapeHtml(name || id)}</a>`;

  const sectionHeader = (text2, cols) => `<tr><td colspan="${1 + cols}" class="pt-3 pb-1 font-bold text-brand-700" style="${STICKY}background:#fff;padding-left:0.75rem">${text2}</td></tr>`;

  // collapse/expand chevrons shared by both renderers
  function wireToggles() {
    grid.querySelectorAll("[data-toggle]").forEach(btn => {
      btn.addEventListener("click", () => {
        const g = btn.getAttribute("data-toggle");
        const open = btn.textContent.trim() === "▾";
        btn.textContent = open ? "▸" : "▾";
        grid.querySelectorAll(`.cf-detail[data-group="${g}"]`).forEach(r => { r.style.display = open ? "none" : "table-row"; });
      });
    });
  }

  function render(d) {
    return renderForecastV2(d);  // Forecast and Actuals both use the unified renderer
  }

  // ── Forecast+ renderer (Phase 3b: committed QBO + scheduled project layer,
  //    unbounded weekly horizon, real bank anchor, option-a backlog) ──────────
  function renderForecastV2(d) {
    const isActuals = d.mode === "actuals";
    // Not scheduled | Past due | weeks | After wk N (12/22, owner; the rules are in
    // docs/cashflow-rules.md and the info panel). A switch in each of the first two
    // headers puts the column into the balance or leaves it out. Bracketed =
    // shown, not counted (past-due plans that aren't expected any more: invoices
    // never sent, expenses whose date passed).
    const pre = (d.summary && d.summary.pre) || {};
    const pdOn = !!(pre.pastdue && pre.pastdue.counted), usOn = !!(pre.unsched && pre.unsched.counted);
    const hasPD = !isActuals;
    const hasTail = !isActuals;
    const PD_BG = "#fbf6ea", PD_SEP = "border-right:2px solid rgba(0,0,0,.18)";
    const TAIL_BG = "#f6f7fb", TAIL_SEP = "border-left:2px solid rgba(0,0,0,.18)";
    const memo = (v) => (v != null && Math.abs(v) > 0.5) ? `<span class="cfx-memo-amt">(${Math.round(v).toLocaleString("en-US")})</span>` : `<span class="text-black/20">–</span>`;
    const US_BG = "#fdf8ee";
    // a net amount left out of the balance: grey, signed, no brackets
    const memoNet = (v) => (v != null && Math.abs(v) > 0.5) ? `<span class="cfx-memo-amt" title="Not counted">${v < 0 ? "−" : "+"}${Math.abs(Math.round(v)).toLocaleString("en-US")}</span>` : `<span class="text-black/20">–</span>`;
    const preVal = (v, on) => v == null ? "" : (on ? cell(v) : memo(v));
    // a row's Not scheduled and Past due cells (pdCounts: false = never counted)
    const usCell = (v, extraCls = "") => hasPD
      ? `<td class="px-2 py-1 text-right whitespace-nowrap ${extraCls}" style="font-variant-numeric:tabular-nums;background:${US_BG}">${preVal(v, usOn)}</td>` : "";
    const pdCell = (v, extraCls = "", pdCounts = true, notCounted = 0) => hasPD
      ? `<td class="px-2 py-1 text-right whitespace-nowrap ${extraCls}" style="font-variant-numeric:tabular-nums;${PD_SEP};background:${PD_BG}">${preVal(v, pdOn && pdCounts)}${notCounted > 0.5 ? `<div class="cfx-memo-sub" title="Past due and not counted: planned invoices never sent, or planned expenses whose date passed">${memo(notCounted)}</div>` : ""}</td>` : "";
    const tailCells = (bey, uns, extraCls = "") => hasTail
      ? `<td class="px-2 py-1 text-right whitespace-nowrap ${extraCls}" style="font-variant-numeric:tabular-nums;${TAIL_SEP};background:${TAIL_BG}">${bey == null ? "" : cell(bey)}</td>` : "";
    const extra = (hasPD ? 2 : 0) + (hasTail ? 1 : 0);

    const sw = (key, on, what) => `<button type="button" class="cfx-sw ${on ? "on" : ""}" role="switch" aria-checked="${on}" data-cf-switch="${key}" title="${on ? `${what} is counted in the balance before week 1. Click to leave it out.` : `${what} is shown but not in the balance. Click to count it before week 1.`}"><i></i>${on ? "In balance" : "Left out"}</button>`;
    const pdHead = hasPD
      ? `<th class="px-2 py-2 text-right whitespace-nowrap font-semibold" style="position:sticky;top:0;z-index:4;background:${US_BG}" title="What the accepted estimates still expect that has no date yet. It stays here until it's dated in Project Setup or the job is closed out."><div>Not scheduled</div>${sw("us", usOn, "Not scheduled")}</th>`
        + `<th class="px-2 py-2 text-right whitespace-nowrap font-semibold" style="position:sticky;top:0;z-index:4;${PD_SEP};background:${PD_BG}" title="Dates that passed. Counted: open invoices, open bills and crew pay still owed. Shown only: planned invoices never sent and planned expenses that didn't happen."><div>Past due</div>${sw("pd", pdOn, "Past due")}</th>` : "";
    const tailHead = hasTail
      ? `<th class="px-2 py-2 text-right whitespace-nowrap font-semibold" style="position:sticky;top:0;z-index:4;${TAIL_SEP};background:${TAIL_BG}" title="Dated after the last week shown"><div>After wk ${d.weeks}</div><div class="text-[10px] font-normal text-black/40">later dates</div></th>` : "";
    const weekCols = d.week_ends.map((w, i) => {
      const [, m, day] = w.split("-");
      return `<th class="px-2 py-2 text-right whitespace-nowrap font-semibold" style="position:sticky;top:0;z-index:4;background:#fff"><div>${m}/${day}</div><div class="text-[10px] font-normal text-black/40">Wk ${i + 1}</div></th>`;
    }).join("");

    // numeric cells tagged with week (+ row id) so the live what-if can update them
    const numCellsR = (arr, rowId, cls = "") => arr.map((v, w) =>
      `<td class="px-2 py-1 text-right whitespace-nowrap ${cls}" data-w="${w}"${rowId ? ` data-r="${rowId}"` : ""} style="font-variant-numeric:tabular-nums">${cell(v)}</td>`).join("");
    // overhead cells: type an amount for one week. It changes the balance at once
    // (not saved until Save); a saved one stays highlighted with who and when.
    const editCellsR = (r) => r.weekly.map((v, w) => {
      const e = (r.edits || {})[w];
      const tip = e ? `${fmtMoney(e.amount)} this week, typed by ${e.by || "someone"}${e.at ? ` on ${mdY(e.at)}` : ""}. Usually ${fmtMoney(e.was)}. Clear the cell to go back.` : "Type an amount for this week";
      return `<td class="px-2 py-1 text-right whitespace-nowrap cf-recedit ${e ? "cfx-typed" : ""}" data-w="${w}" data-oid="${r.id}" data-v="${v}" data-was="${e ? e.was : v}"${e ? ` data-typed="1"` : ""} title="${escapeHtml(tip)}" contenteditable="true" spellcheck="false">${Math.round(v)}</td>`;
    }).join("");

    // balance rows (Opening / Surplus / Ending) carry their own values in the two
    // columns before week 1: bal = [not scheduled value, past due value, and whether each is left out]
    const rowV2 = (label, pdv, weekly, { bold = false, bg = "#ffffff", rowId = "", tail = [null, null], bal = null, memoPd = 0 } = {}) => {
      const b = bold ? "font-semibold" : "";
      const preCells = bal
        ? (hasPD ? `<td class="px-2 py-1 text-right whitespace-nowrap ${b}" style="font-variant-numeric:tabular-nums;background:${US_BG}">${bal[0] == null ? "" : (bal[2] ? memoNet(bal[0]) : cell(bal[0]))}</td><td class="px-2 py-1 text-right whitespace-nowrap ${b}" style="font-variant-numeric:tabular-nums;${PD_SEP};background:${PD_BG}">${bal[1] == null ? "" : (bal[3] ? memoNet(bal[1]) : cell(bal[1]))}</td>` : "")
        : usCell(tail[1], b) + pdCell(pdv, b, true, memoPd);
      return `<tr>
        <td class="py-1 pr-3 ${bold ? "font-bold" : ""} whitespace-nowrap" style="${STICKY}background:${bg};padding-left:0.75rem">${escapeHtml(label)}</td>
        ${preCells}${numCellsR(weekly, rowId, b)}${tailCells(tail[0], null, b)}</tr>`;
    };

    // confidence tiers: how firm a section's cash is (committed QBO > scheduled
    // app plans > estimated run-rate). Shades the section row + a dot.
    const TIER = {
      committed: { dot: "bg-ink-900", bg: "#eef1f4", name: "Committed" },
      scheduled: { dot: "bg-emerald-500", bg: "#f0f8f2", name: "Scheduled" },
      estimated: { dot: "border-[1.5px] border-black/40", bg: "#f7f7f8", name: "Estimated" },
    };
    const TAB = { ar: "invoice", scheduled: "invoice", crew: "crew", expenses: "expense" };
    const detailV2 = (rows, group, view, s) => rows.map(r => {
      const isRec = s.key === "recurring", tab = TAB[s.key] || "";
      const isProj = !!(r.link_id && r.is_project);
      const lbl = isProj ? projA(r.link_id, r.label, tab, "text-blue-700 hover:underline") : escapeHtml(r.label);
      const typed = Object.keys(r.edits || {}).length;
      const recBits = isRec && r.id ? `${typed || r.changed ? ` <span class="cfx-chg" title="${escapeHtml(r.changed && r.seed ? `Changed from the QuickBooks figure, ${fmtMoney(r.seed.amount)} ${r.seed.cadence}` : "Has weeks typed by hand")}">changed</span>` : ""} <button type="button" class="cfx-hist" data-cf-hist="${r.id}" title="Every change to this line">history</button>` : "";
      // a vendor's past-due bills, on hover (bills with no project have nothing to open)
      const late = !isProj && s.key === "ap" && r.pastdue > 0.5 ? ((d.overdue && d.overdue.items) || []).filter(i => i.kind === "ap" && i.label === r.label) : [];
      const lateTip = late.length ? ` title="${escapeHtml(late.map(i => `Bill ${i.doc ? `#${i.doc} ` : ""}due ${mdY(i.due)}: ${fmtMoney(i.amount)}${i.project ? ` (${i.project})` : ""}`).join("\n"))}"` : "";
      const over = r.over > 0.5 ? ` <span class="cfx-chg cfx-chg-red" title="QuickBooks plus what's still planned is ${fmtMoney(r.over)} more than the estimate">$${Math.round(r.over).toLocaleString("en-US")} over est.</span>` : "";
      const cells = isRec && r.id ? editCellsR(r) : numCells(r.weekly, "text-black/60");
      return `<tr class="cf-detail${isProj && !isActuals ? " cfx-open" : ""}" data-group="${group}"${view ? ` data-view="${view}"` : ""}${isProj && !isActuals ? ` data-cf-row="${escapeHtml(r.link_id)}" data-cf-rowname="${escapeHtml(r.label || "")}" data-cf-rowtab="${tab}"` : ""} style="display:none">
        <td class="py-1 pr-3 text-black/60 whitespace-nowrap" style="${STICKY}background:#fbfbfb;padding-left:2.25rem"${lateTip}>${lbl}${over}${recBits}</td>
        ${usCell(isRec ? null : (r.unsched || 0), "text-black/60")}${pdCell(isRec ? null : (r.pastdue || 0), "text-black/60", s.pd_counts !== false)}${cells}${tailCells(isRec ? null : (r.beyond || 0), null, "text-black/60")}</tr>`;
    }).join("");
    const secRow = (s, group) => {
      const t = TIER[s.tier] || TIER.scheduled;
      const isRec = s.key === "recurring";
      // overhead opens by line: that's where a week's amount is typed and saved
      if (isRec && !isActuals && s.alt_rows) s = { ...s, rows: s.alt_rows, alt_rows: s.rows, view_a: "By line", view_b: "By category" };
      const hasRows = s.rows && s.rows.length;
      const hasAlt = s.alt_rows && s.alt_rows.length;
      const chev = (hasRows || hasAlt) ? `<button data-toggle="${group}" class="mr-1 text-black/40 hover:text-black" style="font-size:11px">▸</button>` : "";
      const dot = `<span class="inline-block w-2 h-2 rounded-full align-middle mr-1.5 ${t.dot}"></span>`;
      const vt = hasAlt ? ` <button data-view-toggle="${group}" data-va="${escapeHtml(s.view_a || "A")}" data-vb="${escapeHtml(s.view_b || "B")}" class="ml-1 align-middle text-[10px] font-bold text-blue-600 border border-blue-200 rounded px-1.5 py-0.5 hover:bg-blue-50">${escapeHtml(s.view_a || "A")} ⇄</button>` : "";
      const label = `<td class="py-1 pr-3 whitespace-nowrap" style="${STICKY}background:${t.bg};padding-left:1.5rem">${chev}${dot}${escapeHtml(s.label)}${vt}</td>`;
      const detA = hasRows ? detailV2(s.rows, group, hasAlt ? "a" : "", s) : "";
      const detB = hasAlt ? detailV2(s.alt_rows, group, "b", s) : "";
      const totalCells = isRec ? numCellsR(s.weekly_totals, "recTotal") : numCells(s.weekly_totals);
      return `<tr>${label}${usCell(isRec ? null : (s.unsched || 0))}${pdCell(isRec ? null : (s.pastdue || 0), "", s.pd_counts !== false)}${totalCells}${tailCells(isRec ? null : (s.beyond || 0), null)}</tr>` + detA + detB;
    };
    const inSecs = d.inflow.sections.map((s, i) => secRow(s, `inv2_${i}`)).join("");
    const outSecs = d.outflow.sections.map((s, i) => secRow(s, `outv2_${i}`)).join("");
    const legend = ["committed", "scheduled", "estimated"].map(k =>
      `<span class="inline-flex items-center gap-1.5 text-[11px] text-black/55"><span class="inline-block w-2 h-2 rounded-full ${TIER[k].dot}"></span>${TIER[k].name}</span>`).join("");

    // freshness
    const c = d.cache || {};
    const stamp = c.computed_at ? new Date(c.computed_at + "Z").toLocaleString() : "never";
    const fresh = c.computing
      ? `<span class="inline-flex items-center gap-1.5 text-amber-700"><span class="cf-spin animate-spin inline-block h-3 w-3 rounded-full border-2 border-amber-500 border-t-transparent"></span>Updating scheduled cash…</span>`
      : `<span class="text-black/50">Scheduled cash as of <b class="text-black/70">${stamp}</b>${c.stale ? ` <span class="text-amber-700 font-semibold">· stale</span>` : ""}</span>`;

    const strip = isActuals
      ? `<div class="px-1 pb-3 text-[12px] text-black/50">Realized cash — actual customer payments in, bill payments &amp; card/check spend out, by the week they cleared. Click a project to open it.</div>`
      : `<div class="flex flex-wrap items-center justify-between gap-3 px-1 pb-3">
        <div class="text-[12px]">${fresh} <button data-cf-refresh class="ml-2 font-semibold text-brand-700 hover:underline">↻ Refresh schedules</button></div>
        <div class="flex items-center gap-3">${legend}</div>
      </div>`;
    grid.innerHTML = `
      ${strip}
      <div data-cf-whatif class="hidden items-center gap-2 mb-2 px-3 py-1.5 rounded-lg bg-amber-50 border border-amber-300 text-[12px] text-amber-900">
        <span data-cf-whatif-n></span>
        <button data-cf-whatif-save class="ml-auto btn-primary py-1 px-3 text-[12px]">Save for everyone</button>
        <button data-cf-whatif-reset class="font-bold text-brand-700 hover:underline">Undo</button>
      </div>
      <table class="text-sm" style="border-collapse:separate;border-spacing:0;min-width:${300 + (d.weeks + extra) * 68}px">
        <thead>
          <tr class="border-b border-black/10 text-black/60">
            <th class="py-2 pr-3 text-left whitespace-nowrap" style="position:sticky;top:0;left:0;z-index:5;background:#fff">Week ending →</th>
            ${pdHead}${weekCols}${tailHead}
          </tr>
        </thead>
        <tbody>
          ${rowV2("Opening Cash Balance", null, d.summary.opening, { bold: true, bg: "#f8fafc", rowId: "opening",
               bal: [pre.start ?? null, pre.unsched ? pre.unsched.ending : null, false, false] })}

          ${sectionHeader("CASH INFLOW", d.weeks + extra)}
          ${rowV2(d.inflow.label, d.inflow.pastdue_total, d.inflow.weekly_totals, { bold: true, bg: "#f4f7f5", memoPd: d.inflow.pastdue_memo || 0, tail: [d.inflow.beyond_total || 0, d.inflow.unsched_total || 0] })}
          ${inSecs}

          ${sectionHeader("CASH OUTFLOW", d.weeks + extra)}
          ${rowV2(d.outflow.label, d.outflow.pastdue_total, d.outflow.weekly_totals, { bold: true, bg: "#fff7f7", rowId: "outTotal", memoPd: d.outflow.pastdue_memo || 0, tail: [d.outflow.beyond_total || 0, d.outflow.unsched_total || 0] })}
          ${outSecs}

          <tr><td colspan="${1 + extra + d.weeks}" class="pt-2"></td></tr>
          ${rowV2("Total Surplus / (Deficit)", null, d.summary.surplus, { bold: true, bg: "#f8fafc", rowId: "surplus",
               tail: [(d.inflow.beyond_total || 0) - (d.outflow.beyond_total || 0), null],
               bal: [pre.unsched ? pre.unsched.net : null, pre.pastdue ? pre.pastdue.net : null, !usOn, !pdOn] })}
          ${rowV2("Ending Cash Balance", null, d.summary.ending, { bold: true, bg: "#eef2ff", rowId: "ending",
               tail: [d.summary.after_beyond ?? null, null],
               bal: [pre.unsched ? pre.unsched.ending : null, pre.pastdue ? pre.pastdue.ending : null, false, false] })}
        </tbody>
      </table>
      ${!isActuals ? `<div class="text-[11px] text-black/45 mt-2 px-1 space-y-1">
        <div>The balance starts at the bank balance, takes in Not scheduled and Past due when their switch says "In balance", then runs week by week. <span class="cfx-memo-amt">(Bracketed)</span> amounts are shown, not counted.</div>
        <div>Click a project to open its Assignment &amp; Schedule, with why it's past due or not scheduled on top. The ⓘ button above has all the rules.</div>
        <div><b>After wk ${d.weeks}</b>: dated later than the last week shown; the Ending row there is cash once those land too (overhead isn't carried past the last week).</div>
      </div>` : ""}`;
    // expand/collapse + view-toggle (by vendor/project or project/type). Detail
    // rows carry data-view; only the current view shows when a group is expanded.
    // expanding can widen the label column: re-measure the pinned header
    const resyncHead = () => { const h = grid.querySelector("table")?.tHead?.rows[0]; if (h) h.style.visibility = ""; requestAnimationFrame(syncHead); };
    const applyDetail = (g) => {
      const open = expanded.has(g), view = viewOf[g] || "a";
      grid.querySelectorAll(`.cf-detail[data-group="${g}"]`).forEach(r => {
        r.style.display = (open && (!r.dataset.view || r.dataset.view === view)) ? "table-row" : "none";
      });
    };
    grid.querySelectorAll("[data-toggle]").forEach(btn => btn.addEventListener("click", () => {
      const g = btn.getAttribute("data-toggle");
      if (expanded.has(g)) expanded.delete(g); else expanded.add(g);
      btn.textContent = expanded.has(g) ? "▾" : "▸";
      applyDetail(g);
      resyncHead();
    }));
    grid.querySelectorAll("[data-view-toggle]").forEach(btn => btn.addEventListener("click", () => {
      const g = btn.getAttribute("data-view-toggle");
      viewOf[g] = (viewOf[g] === "b") ? "a" : "b";
      btn.textContent = (viewOf[g] === "b" ? btn.dataset.vb : btn.dataset.va) + " ⇄";
      applyDetail(g);
      resyncHead();
    }));
    const rb = grid.querySelector("[data-cf-refresh]");
    if (rb) rb.addEventListener("click", refreshSchedules);
    // clicking a project → its Project Setup (assignment & schedule) in the
    // right-side overlay (ctrl/cmd-click opens Project Setup itself)
    grid.querySelectorAll("a[data-cf-proj]").forEach(a => a.addEventListener("click", (e) => { e.stopPropagation(); openInSetup(e, a); }));
    // …and so does any amount on its row
    grid.querySelectorAll("tr[data-cf-row]").forEach(tr => tr.addEventListener("click", (e) => {
      if (e.target.closest("a, button") || String(window.getSelection() || "")) return;
      openJob(tr.dataset.cfRow, tr.dataset.cfRowname, tr.dataset.cfRowtab);
    }));

    // ── overhead typed in the grid: the balance re-rolls at once; Save keeps it ──
    const wWeeks = d.weeks;
    const inflowTotal = d.inflow.weekly_totals;
    const recIdx = d.outflow.sections.findIndex(s => s.key === "recurring");
    const recGroup = recIdx >= 0 ? `outv2_${recIdx}` : null;
    const recSec = recIdx >= 0 ? d.outflow.sections[recIdx] : null;
    const baseRecurring = (recSec && recSec.weekly_totals) || new Array(wWeeks).fill(0);
    const baseOutOther = d.outflow.weekly_totals.map((v, w) => v - (baseRecurring[w] || 0));
    const opening0 = (d.summary.opening[0] != null) ? d.summary.opening[0] : 0;
    const whatifBar = grid.querySelector("[data-cf-whatif]");
    const setRow = (rowId, arr) => grid.querySelectorAll(`td[data-r="${rowId}"]`).forEach(td => {
      td.innerHTML = cell(arr[+td.getAttribute("data-w")]);
    });
    let pendingOverhead = [];
    function recomputeWhatIf() {
      const newRec = [...baseRecurring];
      const dirty = [];
      grid.querySelectorAll(`.cf-detail[data-group="${recGroup}"] td.cf-recedit`).forEach(td => {
        const raw = (td.textContent || "").trim(), base = parseFloat(td.dataset.v) || 0;
        const typed = parseFloat(raw.replace(/[^0-9.\-]/g, ""));
        // an emptied cell goes back to the line's regular amount
        const v = Number.isNaN(typed) ? parseFloat(td.dataset.was) || 0 : typed;
        const ch = Number.isNaN(typed) ? !!td.dataset.typed : Math.abs(v - Math.round(base)) > 0.5;
        td.classList.toggle("cfx-dirty", ch);
        if (!ch) return;
        newRec[+td.dataset.w] += v - base;
        dirty.push({ id: +td.dataset.oid, week_end: d.week_ends[+td.dataset.w], amount: Number.isNaN(typed) ? null : v, was: parseFloat(td.dataset.was) || 0 });
      });
      const outTotal = [], surplus = [], opening = [], ending = [];
      let bal = opening0;
      for (let w = 0; w < wWeeks; w++) {
        const ot = baseOutOther[w] + newRec[w];
        const su = inflowTotal[w] - ot;
        opening[w] = bal; ending[w] = bal + su; bal = ending[w];
        outTotal[w] = ot; surplus[w] = su;
      }
      setRow("recTotal", newRec); setRow("outTotal", outTotal);
      setRow("surplus", surplus); setRow("opening", opening); setRow("ending", ending);
      pendingOverhead = dirty;
      if (whatifBar) {
        whatifBar.classList.toggle("hidden", !dirty.length); whatifBar.classList.toggle("flex", !!dirty.length);
        whatifBar.querySelector("[data-cf-whatif-n]").innerHTML = `<b>${dirty.length} overhead change${dirty.length === 1 ? "" : "s"}, not saved.</b> The balance below already includes ${dirty.length === 1 ? "it" : "them"}.`;
      }
    }
    grid.querySelectorAll("td.cf-recedit").forEach(td => td.addEventListener("input", recomputeWhatIf));
    const wreset = grid.querySelector("[data-cf-whatif-reset]");
    if (wreset) wreset.addEventListener("click", () => { overheadBusy = false; renderForecastV2(d); });
    const wsave = grid.querySelector("[data-cf-whatif-save]");
    if (wsave) wsave.addEventListener("click", async () => {
      if (!pendingOverhead.length) return;
      wsave.disabled = true; wsave.textContent = "Saving…";
      try { await api("/cashflow/overhead/weeks", { method: "POST", body: JSON.stringify({ items: pendingOverhead }) }); overheadBusy = false; lastSig = null; await load(true); }
      catch (err) { wsave.disabled = false; wsave.textContent = "Save for everyone"; alert("Couldn't save: " + (err?.message || "error")); }
    });
    grid.querySelectorAll("td.cf-recedit").forEach(td => {
      td.addEventListener("focus", () => { overheadBusy = true; });
      td.addEventListener("blur", () => { overheadBusy = pendingOverhead.length > 0; });
      td.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); td.blur(); } });
    });
    grid.querySelectorAll("[data-cf-hist]").forEach(b => b.addEventListener("click", () => openOverheadHistory(b, d)));
    // re-open what was expanded before this render (background refreshes re-render)
    [...expanded].forEach((g) => {
      const btn = grid.querySelector(`[data-toggle="${g}"]`);
      if (!btn) { expanded.delete(g); return; }
      btn.textContent = "▾";
      if (viewOf[g] === "b") {
        const vt = grid.querySelector(`[data-view-toggle="${g}"]`);
        if (vt) vt.textContent = vt.dataset.vb + " ⇄";
      }
      applyDetail(g);
    });
    requestAnimationFrame(syncHead);
  }

  // (old Forecast/Actuals renderers removed — both views now use renderForecastV2)

  // ── Opening cash: the balance a person types (2026-11-15) ──
  // Not scheduled and Past due: a switch in each column's header puts it into the
  // balance or leaves it out (remembered on this computer; nobody else's view changes)
  const count = { pd: localStorage.getItem("cf.countPD") !== "0", us: localStorage.getItem("cf.countUS") === "1" };
  const onSwitch = (e) => {
    const b = e.target.closest("[data-cf-switch]");
    if (!b) return;
    const k = b.dataset.cfSwitch;
    count[k] = !count[k];
    localStorage.setItem(k === "pd" ? "cf.countPD" : "cf.countUS", count[k] ? "1" : "0");
    load(true);
  };
  grid.addEventListener("click", onSwitch);
  headEl.addEventListener("click", onSwitch);      // the pinned copy of the header
  let overheadBusy = false;                        // someone is typing overhead: don't redraw under them
  const mdY = (iso) => { if (!iso) return "—"; const [y, m, dd] = String(iso).slice(0, 10).split("-"); return `${+m}/${+dd}/${y.slice(2)}`; };

  // every change to one overhead line, by the line
  let histEl = null;
  const closeHist = () => { if (histEl) { histEl.remove(); histEl = null; } };
  document.addEventListener("click", (e) => { if (histEl && !histEl.contains(e.target) && !e.target.closest("[data-cf-hist]")) closeHist(); });
  async function openOverheadHistory(btn, d) {
    closeHist();
    const rec = (d.outflow.sections.find(s => s.key === "recurring") || {}).alt_rows || [];
    const line = rec.find(r => String(r.id) === btn.dataset.cfHist) || {};
    const box = histEl = document.createElement("div");
    box.className = "card cfx-histbox";
    box.innerHTML = `<div class="text-sm font-extrabold">${escapeHtml(line.label || "")}</div><div class="text-[12px] text-black/50">Loading…</div>`;
    document.body.appendChild(box);
    const r0 = btn.getBoundingClientRect();
    box.style.left = `${Math.max(8, Math.min(r0.left, window.innerWidth - 440)) + window.scrollX}px`;
    box.style.top = `${r0.bottom + 6 + window.scrollY}px`;
    let h = [];
    try { h = (await api(`/cashflow/overhead/${btn.dataset.cfHist}/history`)).history || []; } catch (_) { /* shown as none */ }
    if (histEl !== box) return;
    const weeks = Object.values(line.edits || {}).sort((a, b) => a.week_end < b.week_end ? -1 : 1);
    const what = (x) => String(x.action).startsWith("week")
      ? `Week of ${mdY(x.week_end)}: ${x.old_amount != null ? `${fmtMoney(x.old_amount)} → ` : ""}${x.new_amount != null ? fmtMoney(x.new_amount) : "back to the regular amount"}`
      : `${x.action}: ${[x.old_amount != null || x.new_amount != null ? `${x.old_amount != null ? fmtMoney(x.old_amount) : "—"} → ${x.new_amount != null ? fmtMoney(x.new_amount) : "—"}` : "", x.old_cadence !== x.new_cadence ? `${x.old_cadence || "—"} → ${x.new_cadence || "—"}` : ""].filter(Boolean).join(" · ")}`;
    box.innerHTML = `<div class="flex items-start justify-between gap-3"><div><div class="text-sm font-extrabold">${escapeHtml(line.label || "")}</div>
        <div class="text-[12px] text-black/50">Regularly ${fmtMoney(line.amount || 0)} ${escapeHtml(line.cadence || "")}. Change that with the Overhead button.</div></div>
        <button type="button" data-x class="rounded-lg border border-black/15 px-2 py-0.5 text-sm hover:bg-black/5" aria-label="Close">✕</button></div>
      ${weeks.length ? `<div class="cfx-histh">Typed for one week</div>${weeks.map(w => `<div class="cfx-histr"><span>${mdY(w.week_end)}: <b>${fmtMoney(w.amount)}</b> instead of ${fmtMoney(w.was)}</span><button type="button" data-undo="${w.week_end}" class="font-semibold text-blue-600 hover:underline">Undo</button></div>`).join("")}` : ""}
      <div class="cfx-histh">History</div>
      ${h.length ? h.slice(0, 30).map(x => `<div class="cfx-histr"><span>${escapeHtml(what(x))}</span><span class="text-black/45">${escapeHtml((x.actor || "").split("@")[0] || "—")}, ${x.created_at ? new Date(x.created_at + "Z").toLocaleDateString() : ""}</span></div>`).join("") : `<div class="text-[12px] text-black/45">No changes yet: it follows QuickBooks.</div>`}`;
    box.querySelector("[data-x]").addEventListener("click", closeHist);
    box.querySelectorAll("[data-undo]").forEach(b => b.addEventListener("click", async () => {
      b.disabled = true;
      try { await api("/cashflow/overhead/weeks", { method: "POST", body: JSON.stringify({ items: [{ id: line.id, week_end: b.dataset.undo, amount: null }] }) }); closeHist(); lastSig = null; load(true); }
      catch (err) { b.disabled = false; alert("Couldn't undo: " + (err?.message || "error")); }
    }));
  }

  function renderKpis(d) {
    const minEnding = Math.min(...d.summary.ending);
    const minIdx = d.summary.ending.indexOf(minEnding);
    const inLabel = d.mode === "actuals" ? "Total collected" : "Total inflow";
    const outLabel = d.mode === "actuals" ? "Total paid out" : "Total outflow";
    const card = (label, value, sub, danger = false) => `
      <div class="card p-4">
        <div class="text-xs text-black/50 font-semibold">${label}</div>
        <div class="text-xl font-extrabold ${danger ? "text-red-600" : ""}">${value}</div>
        <div class="text-[11px] text-black/40">${sub}</div>
      </div>`;
    kpis.innerHTML =
      card(`Ending balance (Wk ${d.weeks})`, fmtMoney(d.summary.ending[d.weeks - 1]), `as of ${d.week_ends[d.weeks - 1]}`, d.summary.ending[d.weeks - 1] < 0) +
      card("Lowest cash point", fmtMoney(minEnding), `week ${minIdx + 1} (${d.week_ends[minIdx]})`, minEnding < 0) +
      card(`${inLabel} (${d.weeks} wk)`, fmtMoney(d.inflow.grand_total), d.inflow.sublabel || "") +
      card(`${outLabel} (${d.weeks} wk)`, fmtMoney(d.outflow.grand_total), "");
  }

  function applyModeUi() {
    const active = "bg-ink-900 text-white border-ink-900";
    btnV2.className = `px-3 py-1.5 rounded-xl text-sm font-bold border ${mode === "forecast_v2" ? active : "border-black/15"}`;
    btnActuals.className = `px-3 py-1.5 rounded-xl text-sm font-bold border ${mode === "actuals" ? active : "border-black/15"}`;
    weeksWrap.classList.toggle("hidden", mode !== "actuals");
    horizonWrap.classList.toggle("hidden", mode !== "forecast_v2");
    document.getElementById("cfOverhead").classList.toggle("hidden", mode !== "forecast_v2");
    modeDesc.textContent = mode === "forecast_v2"
      ? "Cash ahead from the bank balance: open invoices and bills, every job's invoices to send, contract labor and expenses, and overhead. ⓘ has the rules."
      : "Historical realized cash for the chosen range — actual payments in, bill payments + card/check spend out. Tap ⓘ for details.";
  }

  let lastSig = null;  // signature of the last-rendered numbers (skip no-op re-renders)
  // 12/17 (owner): a project link opens that job's Project Setup (assignment &
  // schedule, the same page and editors) in a side overlay, at its invoice /
  // crew pay / expense step; ctrl/cmd-click opens Project Setup itself. A change
  // there refreshes the forecast. (It used to open the old workspace's Billing
  // & Schedule panel.)
  let refreshTimer = null;
  function openJob(id, name, tab) {
    openSetupOverlay({
      qboId: id, name, moneyTab: tab || undefined, cash: true,
      onClose: (changed) => { if (changed) { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => load(true), 600); } },
    });
  }
  function openInSetup(e, a) {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1) return false;
    const pid = a.getAttribute("data-cf-proj");
    if (!pid) return false;
    e.preventDefault();
    openJob(pid, a.textContent.trim(), a.getAttribute("data-cf-tab"));
    return true;
  }

  // One forecast request at a time: a load asked for while one is running waits
  // and runs once after it (with the latest inputs), so page start, edits and
  // the recompute poll can't stack several heavy requests on the database.
  let loading = false, queued = null;
  async function load(silent = false) {
    if (loading) { queued = { silent: queued ? queued.silent && silent : silent }; return; }
    loading = true;
    try { await loadOnce(silent); }
    finally {
      loading = false;
      if (queued) { const q = queued; queued = null; load(q.silent); }
    }
  }

  async function loadOnce(silent) {
    // `silent` = a background poll while the cache recomputes: don't blank the
    // grid, and only re-render if the numbers actually changed (no flash).
    if (!silent) grid.innerHTML = `<div class="p-4 text-sm text-black/50">Loading…</div>`;
    if (!silent) syncHead();
    const params = new URLSearchParams();
    const ob = parseFloat(openingEl.value);
    if (!Number.isNaN(ob)) params.set("opening_balance", String(ob));
    if (startEl.value) params.set("start_date", startEl.value);
    if (mode === "actuals") params.set("weeks", String(parseInt(weeksEl.value, 10) || 13));
    if (mode === "forecast_v2") params.set("weeks", String(Math.max(4, Math.min(520, parseInt(horizonWeeks.value, 10) || 26))));
    if (mode === "forecast_v2") {
      params.set("count_pastdue", count.pd ? "true" : "false");
      params.set("count_unsched", count.us ? "true" : "false");
    }
    const endpoint = mode === "actuals" ? "actuals" : "forecast-v2";
    try {
      const d = await api(`/cashflow/${endpoint}?${params.toString()}`);
      if (silent && overheadBusy) { if (mode === "forecast_v2") schedulePoll(d.cache); return; }
      const sig = JSON.stringify([d.summary, d.inflow.weekly_totals, d.outflow.weekly_totals,
                                  d.inflow.grand_total, d.outflow.grand_total, d.backlog, d.overdue, d.bank, d.outflow.sections.map((x) => [x.rows, x.alt_rows])]);
      if (silent && sig === lastSig) {            // nothing changed — no flash
        if (mode === "forecast_v2") schedulePoll(d.cache);
        return;
      }
      lastSig = sig;
      const keepY = window.scrollY;
      renderKpis(d);
      render(d);
      if (mode === "forecast_v2") schedulePoll(d.cache);
      if (silent) window.scrollTo(0, keepY);
    } catch (e) {
      kpis.innerHTML = "";
      if (!silent) grid.innerHTML = `<div class="p-4 text-sm text-red-700">Failed to load: ${escapeHtml(e.message || e)}</div>`;
    }
  }

  // While the scheduled-cash cache is still computing (background recompute),
  // reload every few seconds until it lands — self-perpetuating via load().
  let pollTimer = null;
  function schedulePoll(cache) {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    if (mode === "forecast_v2" && cache && (cache.stale || cache.computing)) {
      pollTimer = setTimeout(() => load(true), 6000);
    }
  }

  // ── Recurring overhead editor (Forecast+) ─────────────────────────────────
  const ovModal = document.getElementById("cfOverheadModal");
  const ovBody = document.getElementById("cfOverheadBody");
  let ovCadences = ["weekly", "biweekly", "monthly", "quarterly", "annual"];
  let ovDirty = false; // did anything change → reload forecast on close
  const ovCollapsed = new Set(); // category names collapsed in the editor (persists across re-renders)
  const closeOverhead = () => {
    ovModal.classList.add("hidden"); ovModal.classList.remove("flex");
    if (ovDirty) { ovDirty = false; load(); }  // recurring is live → reflect edits
  };
  document.getElementById("cfOverhead").addEventListener("click", openOverhead);
  document.getElementById("cfOverheadClose").addEventListener("click", closeOverhead);
  document.getElementById("cfOverheadDone").addEventListener("click", closeOverhead);
  ovModal.addEventListener("click", (e) => { if (e.target === ovModal) closeOverhead(); });
  document.getElementById("cfOverheadAdd").addEventListener("click", async () => {
    await api("/cashflow/overhead", { method: "POST", body: JSON.stringify({ name: "New item", amount: 0, cadence: "monthly", anchor_date: (startEl.value || new Date().toISOString().slice(0, 10)) }) });
    ovDirty = true; renderOverhead();
  });

  const OV_IN = "bg-transparent border border-black/15 rounded px-1.5 py-1 text-[12.5px] outline-none focus:border-blue-500 focus:bg-white";
  async function renderOverhead() {
    let items = [], deleted = [];
    try { const r = await api("/cashflow/overhead"); items = r.items || []; ovCadences = r.cadences || ovCadences; }
    catch (e) { ovBody.innerHTML = `<div class="py-4 text-sm text-red-700">Failed to load: ${escapeHtml(e.message || e)}</div>`; return; }
    try { const dr = await api("/cashflow/overhead-deleted"); deleted = dr.items || []; } catch (_) {}
    const cadOpts = (sel) => ovCadences.map(c => `<option value="${c}" ${c === sel ? "selected" : ""}>${c}</option>`).join("");
    const CAD_SHORT = { weekly: "wk", biweekly: "bi-wk", monthly: "mo", quarterly: "qtr", annual: "yr" };
    const money0 = (v) => "$" + Math.round(Number(v) || 0).toLocaleString();
    const seedLabel = (i) => i.seed_amount != null ? `${money0(i.seed_amount)}/${CAD_SHORT[i.seed_cadence] || i.seed_cadence}` : "—";
    const isEdited = (i) => i.seed_amount == null ? !!i.edited
      : (Math.round(i.amount || 0) !== Math.round(i.seed_amount || 0)
         || (i.cadence || "") !== (i.seed_cadence || "")
         || (i.anchor_date || "").slice(0, 10) !== (i.seed_anchor_date || "").slice(0, 10));
    const sourceCell = (i) => {
      if (i.source === "b250") {
        return `<div class="flex items-center gap-2 justify-end whitespace-nowrap">
          <span class="text-[9px] font-bold uppercase tracking-wide text-rose-700 bg-rose-50 border border-rose-200 rounded px-1 py-px" title="${escapeHtml(i.source_note || "Copied from OPI's B250 cash-flow sheet. No system of record found yet; listed on Data Review → Cash flow sources.")}">B250 · no source</span>
          <button data-ov-hist="${i.id}" class="text-[11px] font-semibold text-black/40 hover:text-black/70">history</button>
        </div>`;
      }
      if (i.from_qbo === 0) {
        return `<div class="flex items-center gap-2 justify-end whitespace-nowrap">
          <span class="text-[9px] font-bold uppercase tracking-wide text-indigo-700 bg-indigo-100 border border-indigo-200 rounded px-1 py-px" title="Entered by hand — not from QuickBooks. You maintain this line.">manual</span>
          <button data-ov-hist="${i.id}" class="text-[11px] font-semibold text-black/40 hover:text-black/70">history</button>
        </div>`;
      }
      if (isEdited(i)) {
        const canRevert = i.seed_amount != null;
        return `<div class="flex items-center gap-2 justify-end whitespace-nowrap">
          <span class="text-[9px] font-bold uppercase tracking-wide text-amber-700 bg-amber-50 border border-amber-200 rounded px-1 py-px">edited</span>
          ${canRevert ? `<button data-ov-revert="${i.id}" title="Revert to the auto-generated ${seedLabel(i)}" class="text-[11px] font-semibold text-blue-600 hover:underline">↺ ${seedLabel(i)}</button>` : ""}
          <button data-ov-hist="${i.id}" class="text-[11px] font-semibold text-black/40 hover:text-black/70">history</button>
        </div>`;
      }
      return `<div class="flex items-center gap-2 justify-end whitespace-nowrap">
        <span class="text-[10px] text-black/30" title="Auto-generated from your trailing-12-month spending — refreshes on each QuickBooks sync">auto</span>
        <button data-ov-hist="${i.id}" class="text-[11px] font-semibold text-black/35 hover:text-black/70">history</button>
      </div>`;
    };
    const PPY = { weekly: 52, biweekly: 26, monthly: 12, quarterly: 4, annual: 1 };
    const perWeek = (i) => (Number(i.amount) || 0) * (PPY[i.cadence] || 0) / 52;
    const catList = Array.from(new Set(items.map(i => i.category).filter(Boolean))).sort();
    const rowHtml = (i, cat, collapsed) => `
      <tr class="border-b border-black/5 ${i.from_qbo === 0 ? "bg-indigo-50/60" : ""}" data-ov="${i.id}" data-ovcat="${escapeHtml(cat)}"${collapsed ? " hidden" : ""}>
        <td class="py-1 pr-2 pl-3"><input data-f="name" value="${escapeHtml(i.name || "")}" title="${escapeHtml(i.name || "")}" class="${OV_IN} w-full min-w-[15rem]"></td>
        <td class="py-1 px-1"><input data-f="category" list="ovCatList" value="${escapeHtml(i.category || "")}" placeholder="—" class="${OV_IN} w-40"></td>
        <td class="py-1 px-1"><input data-f="amount" type="number" step="1" value="${Math.round(i.amount || 0)}" class="${OV_IN} w-24 text-right tabular-nums"></td>
        <td class="py-1 px-1"><select data-f="cadence" class="${OV_IN}">${cadOpts(i.cadence)}</select></td>
        <td class="py-1 px-1 text-right tabular-nums text-black/45 whitespace-nowrap" title="Weekly-equivalent — the amount spread over its cadence">${money0(perWeek(i))}</td>
        <td class="py-1 px-1"><input data-f="anchor_date" type="date" value="${(i.anchor_date || "").slice(0, 10)}" class="${OV_IN} w-32 tabular-nums"></td>
        <td class="py-1 px-1"><input data-f="end_date" type="date" value="${(i.end_date || "").slice(0, 10)}" class="${OV_IN} w-32 tabular-nums"></td>
        <td class="py-1 px-1">${sourceCell(i)}</td>
        <td class="py-1 pl-1 text-right"><button data-ov-del="${i.id}" class="text-black/30 hover:text-red-600 text-[13px]" title="Remove">✕</button></td>
      </tr>
      <tr class="ov-hist-row" data-ov-hist-row="${i.id}" data-ovcat="${escapeHtml(cat)}" data-histrow="1" hidden><td colspan="9" class="px-3 py-2 bg-black/[0.015] border-b border-black/10"></td></tr>`;
    const groups = {};
    items.forEach(i => { const c = i.category || "Other"; (groups[c] = groups[c] || []).push(i); });
    const subOf = (c) => groups[c].reduce((s, i) => s + perWeek(i), 0);
    const catOrder = Object.keys(groups).sort((a, b) => subOf(b) - subOf(a));
    let grandWk = 0;
    const rows = catOrder.map(c => {
      const sub = subOf(c); grandWk += sub;
      const collapsed = ovCollapsed.has(c);
      const head = `<tr class="bg-black/[0.03] cursor-pointer select-none hover:bg-black/5" data-ovcat-head="${escapeHtml(c)}">
        <td colspan="9" class="pt-3 pb-1 px-2">
          <div class="flex items-center justify-between gap-3">
            <span class="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wide text-black/55">
              <span data-chev class="inline-block w-3 text-black/40 text-[11px]">${collapsed ? "▸" : "▾"}</span>${escapeHtml(c)}
              <button data-ov-catadd="${escapeHtml(c)}" title="Add a line to ${escapeHtml(c)}" class="ml-1 normal-case font-semibold text-brand-700 hover:underline text-[11px]">+ add</button>
            </span>
            <span class="tabular-nums font-bold text-black/60 whitespace-nowrap">${money0(sub)}<span class="text-black/40 font-normal">/wk</span></span>
          </div>
        </td></tr>`;
      return head + groups[c].map(i => rowHtml(i, c, collapsed)).join("");
    }).join("");
    const delSection = deleted.length ? `
      <div class="mt-4 pt-3 border-t border-black/10">
        <div class="text-[10px] font-bold uppercase tracking-wide text-black/40 mb-1.5">Deleted items (${deleted.length}) — restorable</div>
        <table class="w-full text-[12.5px]"><tbody>
          ${deleted.map(d => `<tr class="border-b border-black/5" data-ovd="${d.id}">
            <td class="py-1 pr-2 text-black/50 line-through">${escapeHtml(d.name || "")}</td>
            <td class="py-1 px-1 text-right tabular-nums text-black/45 whitespace-nowrap">${money0(d.amount)}/${CAD_SHORT[d.cadence] || d.cadence}</td>
            <td class="py-1 px-1 text-[11px] text-black/40 whitespace-nowrap">deleted ${d.deleted_at ? new Date(d.deleted_at + "Z").toLocaleDateString() : ""}${d.deleted_by ? " · " + escapeHtml(d.deleted_by) : ""}</td>
            <td class="py-1 pl-1 text-right whitespace-nowrap">
              <button data-ov-hist="${d.id}" class="text-[11px] font-semibold text-black/40 hover:text-black/70 mr-2">history</button>
              <button data-ov-restore="${d.id}" class="text-[11px] font-semibold text-blue-600 hover:underline">Restore</button>
            </td>
          </tr>
          <tr class="ov-hist-row" data-ov-hist-row="${d.id}" hidden><td colspan="4" class="px-3 py-2 bg-black/[0.015] border-b border-black/10"></td></tr>`).join("")}
        </tbody></table>
      </div>` : "";
    ovBody.innerHTML = `
      <div class="flex items-baseline justify-between gap-3 mb-2 pb-2 border-b border-black/10">
        <div class="text-[11px] font-semibold uppercase tracking-wide text-black/45">Total recurring cash-out</div>
        <div class="tabular-nums whitespace-nowrap"><span class="text-base font-extrabold text-ink-900">${money0(grandWk)}</span><span class="text-black/40 text-[12px]">/wk</span><span class="mx-2 text-black/20">·</span><span class="font-bold text-black/60">${money0(grandWk * 52)}</span><span class="text-black/40 text-[12px]">/yr</span></div>
      </div>
      <table class="w-full text-[12.5px]">
        <thead><tr class="text-[10px] font-bold uppercase tracking-wide text-black/40">
          <th class="sticky top-0 z-10 bg-white py-1.5 pr-2 pl-2 text-left border-b border-black/10">Item</th>
          <th class="sticky top-0 z-10 bg-white py-1.5 px-1 text-left border-b border-black/10">Category</th>
          <th class="sticky top-0 z-10 bg-white py-1.5 px-1 text-right border-b border-black/10">Amount</th>
          <th class="sticky top-0 z-10 bg-white py-1.5 px-1 text-left border-b border-black/10">Cadence</th>
          <th class="sticky top-0 z-10 bg-white py-1.5 px-1 text-right border-b border-black/10">Per week</th>
          <th class="sticky top-0 z-10 bg-white py-1.5 px-1 text-left border-b border-black/10">Starting</th>
          <th class="sticky top-0 z-10 bg-white py-1.5 px-1 text-left border-b border-black/10">Ends (optional)</th>
          <th class="sticky top-0 z-10 bg-white py-1.5 px-1 text-right border-b border-black/10">Source</th>
          <th class="sticky top-0 z-10 bg-white py-1.5 border-b border-black/10"></th>
        </tr></thead>
        <tbody>${rows || `<tr><td colspan="9" class="py-4 text-black/40">No overhead items.</td></tr>`}</tbody>
      </table>
      <datalist id="ovCatList">${catList.map(c => `<option value="${escapeHtml(c)}"></option>`).join("")}</datalist>
      ${delSection}`;
    ovBody.querySelectorAll("[data-ov] [data-f]").forEach(el => {
      el.addEventListener("change", async () => {
        const id = el.closest("[data-ov]").getAttribute("data-ov");
        const field = el.getAttribute("data-f");
        let val = el.value;
        if (field === "amount") val = parseFloat(val) || 0;
        if ((field === "anchor_date" || field === "end_date") && !val) val = null;
        try { await api(`/cashflow/overhead/${id}`, { method: "PATCH", body: JSON.stringify({ [field]: val }) }); ovDirty = true; renderOverhead(); }
        catch (e) { alert("Failed to save: " + (e.message || e)); }
      });
    });
    ovBody.querySelectorAll("[data-ov-del]").forEach(b => b.addEventListener("click", async () => {
      await api(`/cashflow/overhead/${b.getAttribute("data-ov-del")}`, { method: "DELETE" });
      ovDirty = true; renderOverhead();
    }));
    ovBody.querySelectorAll("[data-ov-revert]").forEach(b => b.addEventListener("click", async () => {
      try { await api(`/cashflow/overhead/${b.getAttribute("data-ov-revert")}/revert`, { method: "POST" }); ovDirty = true; renderOverhead(); }
      catch (e) { alert("Failed to revert: " + (e.message || e)); }
    }));
    ovBody.querySelectorAll("[data-ov-restore]").forEach(b => b.addEventListener("click", async () => {
      try { await api(`/cashflow/overhead/${b.getAttribute("data-ov-restore")}/restore`, { method: "POST" }); ovDirty = true; renderOverhead(); }
      catch (e) { alert("Failed to restore: " + (e.message || e)); }
    }));
    ovBody.querySelectorAll("[data-ovcat-head]").forEach(h => h.addEventListener("click", (e) => {
      if (e.target.closest("[data-ov-catadd]")) return;   // the "+ add" button handles its own click
      const c = h.getAttribute("data-ovcat-head");
      const willCollapse = !ovCollapsed.has(c);
      if (willCollapse) ovCollapsed.add(c); else ovCollapsed.delete(c);
      const chev = h.querySelector("[data-chev]"); if (chev) chev.textContent = willCollapse ? "▸" : "▾";
      ovBody.querySelectorAll(`[data-ovcat="${c}"]`).forEach(r => {
        if (r.hasAttribute("data-histrow")) r.hidden = true;   // history sub-rows stay closed
        else r.hidden = willCollapse;
      });
    }));
    ovBody.querySelectorAll("[data-ov-catadd]").forEach(b => b.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        await api("/cashflow/overhead", { method: "POST", body: JSON.stringify({ name: "New item", category: b.getAttribute("data-ov-catadd"), amount: 0, cadence: "monthly", anchor_date: (startEl.value || new Date().toISOString().slice(0, 10)) }) });
        ovDirty = true; renderOverhead();
      } catch (err) { alert("Failed to add: " + (err.message || err)); }
    }));
    const fmtChange = (h) => {
      const parts = [];
      if (h.old_amount != null || h.new_amount != null) {
        const a = money0(h.old_amount), b = money0(h.new_amount);
        if (a !== b) parts.push(`${a} → ${b}`);
      }
      if (h.old_cadence !== h.new_cadence && (h.old_cadence || h.new_cadence)) parts.push(`${h.old_cadence || "—"} → ${h.new_cadence || "—"}`);
      const od = (h.old_anchor_date || "").slice(0, 10), nd = (h.new_anchor_date || "").slice(0, 10);
      if (od !== nd && (od || nd)) parts.push(`starts ${od || "—"} → ${nd || "—"}`);
      return parts.join(" · ") || "(no field change)";
    };
    ovBody.querySelectorAll("[data-ov-hist]").forEach(b => b.addEventListener("click", async () => {
      const id = b.getAttribute("data-ov-hist");
      const row = ovBody.querySelector(`[data-ov-hist-row="${id}"]`);
      if (!row) return;
      if (!row.hidden) { row.hidden = true; return; }
      const cell = row.querySelector("td");
      cell.innerHTML = `<div class="text-[11px] text-black/40">Loading history…</div>`;
      row.hidden = false;
      try {
        const { history } = await api(`/cashflow/overhead/${id}/history`);
        if (!history || !history.length) { cell.innerHTML = `<div class="text-[11px] text-black/40">No changes yet — still the auto-generated value.</div>`; return; }
        cell.innerHTML = `<div class="text-[10px] font-bold uppercase tracking-wide text-black/40 mb-1">Change history</div>` +
          history.map(h => `<div class="flex items-baseline gap-2 text-[11.5px] py-0.5 border-b border-black/[0.05] last:border-0">
            <span class="text-[9px] font-bold uppercase tracking-wide px-1 py-px rounded ${h.action === "revert" ? "bg-blue-50 text-blue-700" : h.action === "delete" ? "bg-red-50 text-red-700" : h.action === "create" ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-700"}">${escapeHtml(h.action)}</span>
            <span class="text-black/70">${escapeHtml(fmtChange(h))}</span>
            <span class="ml-auto text-black/40 whitespace-nowrap">${escapeHtml(h.actor || "—")} · ${h.created_at ? new Date(h.created_at + "Z").toLocaleString() : ""}</span>
          </div>`).join("");
      } catch (e) { cell.innerHTML = `<div class="text-[11px] text-red-700">Failed to load history: ${escapeHtml(e.message || e)}</div>`; }
    }));
  }
  function openOverhead() {
    ovBody.innerHTML = `<div class="py-4 text-sm text-black/40">Loading…</div>`;
    ovModal.classList.remove("hidden"); ovModal.classList.add("flex");
    renderOverhead();
  }

  // Force a recompute of the scheduled-cash cache; the poll picks up the result.
  async function refreshSchedules() {
    try { await api("/cashflow/forecast-v2/refresh", { method: "POST" }); } catch (e) { /* ignore */ }
    load();
  }

  function setMode(m) {
    if (mode === m) return;
    mode = m;
    expanded.clear(); Object.keys(viewOf).forEach((k) => delete viewOf[k]);
    startEl.value = ""; // reset to mode-appropriate default
    applyModeUi();
    load();
  }

  btnV2.addEventListener("click", () => setMode("forecast_v2"));
  btnActuals.addEventListener("click", () => setMode("actuals"));
  document.getElementById("cfGenerate").addEventListener("click", load);
  document.querySelectorAll(".cf-wk").forEach(b =>
    b.addEventListener("click", () => { horizonWeeks.value = b.getAttribute("data-wk"); if (mode === "forecast_v2") load(); }));
  horizonWeeks.addEventListener("change", () => { if (mode === "forecast_v2") load(); });

  // ---- Info modal ----
  const infoModal = document.getElementById("cfInfoModal");
  const openInfo = () => { infoModal.classList.remove("hidden"); infoModal.classList.add("flex"); };
  const closeInfo = () => { infoModal.classList.add("hidden"); infoModal.classList.remove("flex"); };
  document.getElementById("cfInfo").addEventListener("click", openInfo);
  document.getElementById("cfInfoClose").addEventListener("click", closeInfo);
  infoModal.addEventListener("click", (e) => { if (e.target === infoModal) closeInfo(); });

  // Opening cash = the balance someone typed and saved (not QuickBooks, not
  // the B250). An unsaved figure is a what-if for this view only.
  const balSource = document.getElementById("cfBalSource");
  const asOfEl = document.getElementById("cfOpenAsOf");
  const saveOpenEl = document.getElementById("cfOpenSave");
  let savedOpen = null;
  const todayIso = () => { const t = new Date(); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`; };
  function openStatus() {
    const v = parseFloat(openingEl.value);
    const dirty = !Number.isNaN(v) && (!savedOpen || !savedOpen.set || Math.round(v) !== Math.round(savedOpen.balance) || (asOfEl.value && asOfEl.value !== savedOpen.as_of));
    saveOpenEl.disabled = !dirty;
    if (!savedOpen || !savedOpen.set) {
      balSource.innerHTML = `<span style="color:#b91c1c;font-weight:600">No opening cash saved yet: type today's bank balance and press Save.</span>${Number.isNaN(v) ? " Until then the forecast starts from $0." : ""}`;
    } else if (dirty) {
      balSource.innerHTML = `<span style="color:#b45309;font-weight:600">Not saved: this view uses ${fmtMoney(v)}.</span> The saved opening is ${fmtMoney(savedOpen.balance)} as of ${mdY(savedOpen.as_of)}. Save to use it for everyone.`;
    } else if (savedOpen.stale) {
      balSource.innerHTML = `<span class="cfx-stale">The bank balance is ${savedOpen.days_old} days old (${fmtMoney(savedOpen.balance)} as of ${mdY(savedOpen.as_of)}). Money in and out since then isn't in it, so every week below is off. Type today's balance and press Save.</span>`;
    } else {
      balSource.textContent = `Opening cash ${fmtMoney(savedOpen.balance)} as of ${mdY(savedOpen.as_of)}, typed by ${savedOpen.by || "someone"}${savedOpen.at ? ` on ${new Date(/Z|[+-]\d\d:?\d\d$/.test(savedOpen.at) ? savedOpen.at : savedOpen.at + "Z").toLocaleDateString([], { month: "numeric", day: "numeric", year: "2-digit" })}` : ""} (saved for everyone).`;
    }
  }
  openingEl.addEventListener("input", openStatus);
  asOfEl.addEventListener("input", openStatus);
  saveOpenEl.addEventListener("click", async () => {
    const v = parseFloat(openingEl.value);
    if (Number.isNaN(v)) { alert("Type the bank balance first."); return; }
    saveOpenEl.disabled = true;
    try {
      savedOpen = await api("/cashflow/opening-cash", { method: "PUT", body: JSON.stringify({ amount: v, as_of: asOfEl.value || todayIso() }) });
      asOfEl.value = savedOpen.as_of || "";
      openStatus();
      load();
    } catch (err) { saveOpenEl.disabled = false; alert("Couldn't save: " + (err?.message || err)); }
  });
  try {
    savedOpen = await api("/cashflow/opening-cash");
    if (savedOpen.set && !openingEl.value) openingEl.value = Math.round(savedOpen.balance);
    asOfEl.value = savedOpen.set ? savedOpen.as_of : todayIso();
  } catch (e) { savedOpen = null; }
  openStatus();

  applyModeUi();
  load();
}
