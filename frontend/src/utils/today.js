// "Today" strip for the Overview page: the owner's one glance across every queue.
// Each tile loads on its own (the slow ones don't hold up the fast ones) and links
// to the page that owns it. A tile the person can't open is left out.
import { api, hasCapability } from "../api.js";
import { money0 } from "./ui.js";
// Tiles open the page that owns them: Cash Flow, Project Setup, Invoice & Pay Dates,
// Project Closeout. 12/8 perf: each tile reads /api/today/<tile>, a few
// numbers the server keeps (at most 5 minutes old) instead of the page's full list.

const TILES = [
  // 12/8 review: the same 13-week forecast the Cash Flow page shows (it used to read
  // the Cash Plan, a different model with its own opening balance).
  { key: "cash", cap: "page.cashflow", href: "#/cashflow", label: "Lowest cash, next 13 weeks", load: async () => {
      const d = await api("/today/cash");
      const lo = d.low, at = d.at;
      if (!at) return { value: "—", caption: "No forecast yet", at: d.as_of };
      return { value: money0(lo), caption: `Week ending ${new Date(at + "T00:00:00").toLocaleDateString([], { month: "short", day: "numeric" })} · starts from Cash Flow's opening balance of ${money0(d.opening || 0)}`, bad: lo < 0, at: d.as_of };
    } },
  { key: "setup", cap: "page.assignment", href: "#/setup", label: "New jobs to set up", load: async () => {
      const d = await api("/today/setup");
      const urgent = d.urgent;
      return { value: d.n, caption: urgent ? `${urgent} urgent (not in QuickBooks, starting soon…)` : "Nothing urgent", bad: urgent > 0, at: d.as_of };
    } },
  { key: "dates", cap: "page.pay_dates", href: "#/pay-dates", label: "Invoices overdue to send", load: async () => {
      const s = await api("/today/dates");
      return { value: money0(s.overdue_send), caption: `${s.overdue_send_n} invoices · ${s.late_paid_n} payments late (${money0(s.late_paid)})`, bad: s.overdue_send_n > 0, at: s.as_of };
    } },
  { key: "closeout", cap: "page.closeout", href: "#/closeout", label: "Finished, not closed", load: async () => {
      const d = await api("/today/closeout");
      return { value: d.n, caption: `${d.recent} ended since Oct 1 · ${money0(d.unbilled)} still to bill`, bad: d.unbilled > 0, at: d.as_of };
    } },
  // 12/29: took the place of "Open problems" when the Issues page was retired
  { key: "bills", cap: "page.pay_dates", href: "#/pay-dates?v=bills", label: "Vendor bills past due", load: async () => {
      const d = await api("/today/bills");
      return { value: money0(d.late), caption: `${d.late_n} bill${d.late_n === 1 ? "" : "s"} · ${money0(d.open)} open in all (${d.open_n})`, bad: d.late_n > 0, at: d.as_of };
    } },
];

export function mountToday(el) {
  const tiles = TILES.filter((t) => hasCapability(t.cap));
  if (!tiles.length) { el.innerHTML = ""; return; }
  el.innerHTML = `<div class="flex items-baseline justify-between mb-2"><div class="text-lg font-extrabold">Today</div><div class="text-xs text-white/50" data-asof>Click a tile to open its page</div></div>
    <div class="su-kpis">${tiles.map((t) => `<a href="${t.href}" class="card p-4 block su-kpi" data-t="${t.key}">
      <div class="text-[10px] uppercase tracking-wide font-bold text-black/45">${t.label}</div>
      <div class="text-2xl font-extrabold tabular-nums text-black/30" data-v>…</div><div class="text-xs text-black/50" data-c>Loading</div></a>`).join("")}</div>`;
  for (const t of tiles) {
    const box = el.querySelector(`[data-t="${t.key}"]`);
    t.load().then((r) => {
      box.querySelector("[data-v]").textContent = r.value;
      box.querySelector("[data-v]").className = `text-2xl font-extrabold tabular-nums ${r.bad ? "text-rose-700" : "text-ink-900"}`;
      box.querySelector("[data-c]").textContent = r.caption;
      if (r.at) {
        const t = new Date(r.at * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
        el.querySelector("[data-asof]").textContent = `Click a tile to open its page · numbers as of ${t}`;
      }
    }).catch(() => { box.querySelector("[data-v]").textContent = "—"; box.querySelector("[data-c]").textContent = "Couldn't load"; });
  }
}
