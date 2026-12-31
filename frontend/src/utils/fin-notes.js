// "How these numbers compare" (12/30, owner): the same note on every Financials
// tab, saying what each number counts and why two tabs can differ, plus a
// line-by-line walk from the contracts on Margins & job cost to Bookings for any
// dates (GET /api/jobtrack/compare, worked out from the rows both tabs read).
//   finNotesHtml()                         the card
//   wireFinNotes(root, () => ({start, end, recent}))   dates to compare
import { api } from "../api.js";
import { escapeHtml as esc } from "./html.js";
import { day, money0 } from "./ui.js";

const ROWS = [
  ["Bookings", "Estimates and change orders customers accepted, including jobs still running or not started", "The day it was accepted", "Bookings & revenue"],
  ["Revenue (Bookings & revenue)", "Payments received from customers", "The payment date", "Bookings & revenue"],
  ["Contract", "Accepted estimates and change orders, after discounts, of finished jobs", "The day the job ended", "Margins & job cost; 2026 recap, \"Which jobs pay best\" (jobs finished since Jan 2025)"],
  ["Est. / actual margin", "Contract less estimated cost, and contract less the QuickBooks costs on the job. Jobs that ended in the last 45 days wait for late bills", "The day the job ended", "Margins & job cost"],
  ["Revenue and margin (Today)", "What finished jobs were invoiced, less their costs. No 45-day wait", "The day the job ended, last 12 months", "Today"],
  ["Invoiced, cost, profit (ledger)", "Everything invoiced and spent on each job so far, running jobs included", "No dates: the job's life to date", "Projects ledger"],
  ["Revenue invoiced (recap)", "Invoices sent, paid or not", "The invoice date", "2026 recap"],
];

export const finNotesHtml = () => `<details class="card mt-4" id="finNotes">
  <summary class="px-4 py-3 font-extrabold text-ink-900 cursor-pointer">How these numbers compare across the tabs</summary>
  <div class="px-4 pb-4 text-sm text-black/70">
    <p style="max-width:62rem">The tabs read the same QuickBooks records but answer different questions, so their totals aren't meant to match. The two things to check are what's counted and which date decides.</p>
    <div class="overflow-auto"><table class="jt-t"><thead><tr><th>Number</th><th>What it counts</th><th>Which date decides</th><th>Where</th></tr></thead><tbody>
      ${ROWS.map((r) => `<tr>${r.map((c, i) => `<td>${i ? esc(c) : `<b>${esc(c)}</b>`}</td>`).join("")}</tr>`).join("")}</tbody></table></div>
    <div class="mt-3" data-cmp></div>
  </div></details>`;

export function wireFinNotes(root, dates) {
  const box = root.querySelector("#finNotes"), out = box?.querySelector("[data-cmp]");
  if (!box) return;
  const y = new Date().getFullYear();
  async function load() {
    const d = { start: `${y}-01-01`, end: "", ...(dates?.() || {}) };
    out.innerHTML = `<div class="jt-note">Working out the comparison…</div>`;
    const q = new URLSearchParams();
    if (d.start) q.set("start", d.start);
    if (d.end) q.set("end", d.end);
    if (d.recent) q.set("recent", "1");
    try {
      const r = await api(`/jobtrack/compare?${q}`);
      out.innerHTML = `<div class="jt-h">From contracts to bookings${d.start ? `, ${day(r.from)} to ${day(r.to)}` : `, everything to ${day(r.to)}`}</div>
        <table class="jt-t" style="max-width:62rem"><tbody>${r.steps.map((s) => `<tr><td>${s.kind === "step" ? esc(s.text) : `<b>${esc(s.text)}</b>`}</td><td class="r text-black/55">${s.n == null ? "" : `${s.n.toLocaleString("en-US")} ${esc(s.n === 1 ? s.what.replace(/s$/, "") : s.what)}`}</td>
          <td class="r">${s.kind === "step" ? `${s.amount < 0 ? "−" : "+"}${money0(Math.abs(s.amount))}` : `<b>${money0(s.amount)}</b>`}</td></tr>`).join("")}</tbody></table>
        <div class="jt-note">Same dates: ${money0(r.invoiced)} invoiced (${r.invoiced_n.toLocaleString("en-US")} invoices) and ${money0(r.collected)} received from customers (${r.collected_n.toLocaleString("en-US")} payments).</div>`;
    } catch (e) { out.innerHTML = `<div class="jt-note">Couldn't load the comparison: ${esc(e?.message || String(e))}</div>`; }
  }
  box.addEventListener("toggle", () => { if (box.open) load(); });
}
