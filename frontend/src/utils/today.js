// "Today" strip for the Overview page: the owner's one glance across every queue.
// Each tile loads on its own (the slow ones don't hold up the fast ones) and links
// to the page that owns it. A tile the person can't open is left out.
import { api, hasCapability } from "../api.js";
import { money0 } from "./ui.js";
// Tiles open the page that owns them: Cash Flow, Project Setup, Invoice & Pay Dates,
// Project Closeout, Issues.

const TILES = [
  // 12/8 review: the same 13-week forecast the Cash Flow page shows (it used to read
  // the Cash Plan, a different model with its own opening balance).
  { key: "cash", cap: "page.cashflow", href: "#/cashflow", label: "Lowest cash, next 13 weeks", load: async () => {
      const d = await api("/cashflow/forecast");
      const end = d.summary?.ending || [];
      let lo = Infinity, at = null;
      end.forEach((v, i) => { if (v < lo) { lo = v; at = d.week_ends[i]; } });
      if (!at) return { value: "—", caption: "No forecast yet" };
      return { value: money0(lo), caption: `Week ending ${new Date(at + "T00:00:00").toLocaleDateString([], { month: "short", day: "numeric" })} · Cash Flow forecast`, bad: lo < 0 };
    } },
  { key: "setup", cap: "page.assignment", href: "#/setup", label: "New jobs to set up", load: async () => {
      const d = await api("/setup/queue");
      const urgent = d.jobs.filter((j) => j.flags.some((f) => f.tone === "bad")).length;
      return { value: d.jobs.length, caption: urgent ? `${urgent} urgent (not in QuickBooks, starting soon…)` : "Nothing urgent", bad: urgent > 0 };
    } },
  { key: "dates", cap: "page.cashflow", href: "#/pay-dates", label: "Invoices overdue to send", load: async () => {
      const d = await api("/pay-dates");
      const s = d.summary;
      return { value: money0(s.overdue_send), caption: `${s.overdue_send_n} invoices · ${s.late_paid_n} payments late (${money0(s.late_paid)})`, bad: s.overdue_send_n > 0 };
    } },
  { key: "closeout", cap: "page.assignment", href: "#/closeout", label: "Finished, not closed", load: async () => {
      const d = await api("/closeout/queue");
      const unb = d.jobs.reduce((a, j) => a + j.money.unbilled, 0);
      const recent = d.jobs.filter((j) => j.bucket === "recent").length;
      return { value: d.jobs.length, caption: `${recent} ended since Oct 1 · ${money0(unb)} still to bill`, bad: unb > 0 };
    } },
  { key: "issues", cap: "page.customers", href: "#/issues", label: "Open problems", load: async () => {
      const d = await api("/issues");
      const bad = d.areas.reduce((a, x) => a + x.bad, 0);
      const top = d.areas.filter((a) => a.key !== "data").sort((a, b) => b.bad - a.bad)[0];
      return { value: bad, caption: top ? `Most in ${top.label.toLowerCase()} (${top.bad})` : "", bad: bad > 0 };
    } },
];

export function mountToday(el) {
  const tiles = TILES.filter((t) => hasCapability(t.cap));
  if (!tiles.length) { el.innerHTML = ""; return; }
  el.innerHTML = `<div class="flex items-baseline justify-between mb-2"><div class="text-lg font-extrabold">Today</div><div class="text-xs text-white/50">Click a tile to open its page</div></div>
    <div class="su-kpis">${tiles.map((t) => `<a href="${t.href}" class="card p-4 block su-kpi" data-t="${t.key}">
      <div class="text-[10px] uppercase tracking-wide font-bold text-black/45">${t.label}</div>
      <div class="text-2xl font-extrabold tabular-nums text-black/30" data-v>…</div><div class="text-xs text-black/50" data-c>Loading</div></a>`).join("")}</div>`;
  for (const t of tiles) {
    const box = el.querySelector(`[data-t="${t.key}"]`);
    t.load().then((r) => {
      box.querySelector("[data-v]").textContent = r.value;
      box.querySelector("[data-v]").className = `text-2xl font-extrabold tabular-nums ${r.bad ? "text-rose-700" : "text-ink-900"}`;
      box.querySelector("[data-c]").textContent = r.caption;
    }).catch(() => { box.querySelector("[data-v]").textContent = "—"; box.querySelector("[data-c]").textContent = "Couldn't load"; });
  }
}
