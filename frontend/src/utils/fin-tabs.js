// The exec Financials page (#/financials) has three tabs, each its own route so a
// tab can be linked and bookmarked:
//   #/financials?tab=today    Today: results, money coming due, queues (was Overview)
//   #/financials?tab=margins  Margins & job cost (was Margins by PM + Overview's job cost)
//   #/financials?tab=ledger   Projects ledger (was Financials)
//   #/financials?tab=bookings Bookings & revenue by month, this year vs last + past dues (12/8, Chris)
// #/financials alone opens the tab last used. Old #/overview and #/margins links
// redirect here (app.js).
const TABS = [["today", "Today"], ["margins", "Margins & job cost"], ["ledger", "Projects ledger"], ["bookings", "Bookings & revenue"]];
const KEY = "opi_fin_tab";
const valid = (t) => TABS.some(([k]) => k === t);

export function finTab(hash = location.hash) {
  let t = (hash.match(/[?&]tab=([a-z]+)/) || [])[1];
  if (!valid(t)) { try { t = localStorage.getItem(KEY); } catch (_) { t = null; } }
  if (!valid(t)) t = "today";
  try { localStorage.setItem(KEY, t); } catch (_) {}
  return t;
}

export const finTabsHtml = (active) =>
  `<div class="tabs mb-4" role="tablist" id="finTabs">${TABS.map(([k, l]) =>
    `<a role="tab" class="tab" href="#/financials?tab=${k}" aria-selected="${k === active}">${l}</a>`).join("")}</div>`;

// Cash Plan (#/cashflow-plan) has two tabs the same way: the weekly cash plan and
// the Monthly P&L (was Revenue Forecast; old #/revenue redirects).
const CP_TABS = [["weekly", "Weekly cash"], ["pnl", "Monthly P&L"]];
export const cashPlanTab = (hash = location.hash) => ((hash.match(/[?&]tab=([a-z]+)/) || [])[1] === "pnl" ? "pnl" : "weekly");
export const cashPlanTabsHtml = (active) =>
  `<div class="tabs mb-4" role="tablist" id="cpTabs">${CP_TABS.map(([k, l]) =>
    `<a role="tab" class="tab" href="#/cashflow-plan${k === "weekly" ? "" : `?tab=${k}`}" aria-selected="${k === active}">${l}</a>`).join("")}</div>`;
