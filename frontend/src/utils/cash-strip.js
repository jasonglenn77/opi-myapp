// One job's money as Cash Flow sees it (12/22): the strip on top of the
// Assignment & Schedule panel when it's opened from Cash Flow. Read only: the
// editors below it are where a date or an amount changes.
import { api } from "../api.js";
import { escapeHtml as esc } from "./html.js";

const usd = (v) => `$${Math.round(Math.abs(v || 0)).toLocaleString("en-US")}`;
const day = (iso) => { const [y, m, d] = String(iso).slice(0, 10).split("-"); return `${+m}/${+d}/${y.slice(2)}`; };

export async function mountCashStrip(el, qboId) {
  let timer = null, gone = false;
  async function load(first) {
    let d;
    try { d = await api(`/cashflow/project/${encodeURIComponent(qboId)}`); }
    catch (_) { if (first) el.innerHTML = ""; return; }
    if (gone) return;
    render(d);
    if (d.updating) timer = setTimeout(() => load(false), 5000);   // the forecast is catching up with an edit
  }
  function render(d) {
    if (!d.known && !d.past.length) {
      el.innerHTML = `<div class="cs-box cs-quiet">Nothing left to bill, pay or spend on this job in Cash Flow.</div>`;
      return;
    }
    const cell = (v, cls = "") => `<td class="cs-n ${cls}">${v == null ? "" : (Math.abs(v) > 0.5 ? usd(v) : `<span class="cs-0">–</span>`)}</td>`;
    const rows = d.rows.map((r) => {
      const over = (r.over || 0) > Math.max(25, 0.005 * (r.estimate || 0));
      return `<tr><th>${esc(r.label)}${over ? ` <span class="cs-over" title="QuickBooks plus what's still planned is more than the estimate">${usd(r.over)} over the estimate</span>` : ""}</th>
        ${cell(r.estimate)}${cell(r.qbo)}${cell(r.unsched, r.unsched > 0.5 ? "cs-warn" : "")}${cell(r.pastdue, r.pastdue > 0.5 ? (r.pd_counts ? "cs-bad" : "cs-memo") : "")}${cell(r.scheduled)}</tr>`;
    }).join("");
    const past = [...d.past].sort((a, b) => (b.counted - a.counted) || b.amount - a.amount).map((p) => `<li><span>${esc(p.what)} · ${day(p.date)}</span><b>${usd(p.amount)}</b>${p.counted ? "" : `<i>not counted</i>`}</li>`).join("");
    const uns = d.unscheduled.map((u) => `<li><span>${esc(u.why)}${u.of ? ` · ${esc(u.of)}` : ""}</span><b>${usd(u.amount)}</b></li>`).join("");
    const open = !!el.querySelector(".cs-why[open]");
    el.innerHTML = `<div class="cs-box">
      <div class="cs-head"><b>This job in Cash Flow</b>${d.updating ? `<span class="cs-upd">Updating with the latest changes…</span>` : ""}</div>
      <div class="overflow-x-auto"><table class="cs-tbl"><thead><tr><th></th><th>Estimate</th><th>In QuickBooks</th><th>Not scheduled</th><th>Past due</th><th>Coming up</th></tr></thead><tbody>${rows}</tbody></table></div>
      ${past || uns ? `<details class="cs-why"${open ? " open" : ""}><summary>${[uns ? "why it isn't scheduled" : "", past ? "what's past due" : ""].filter(Boolean).join(", ").replace(/^./, (c) => c.toUpperCase())}</summary><div class="cs-lists">
        ${uns ? `<div>${past ? `<h4>Why it isn't scheduled</h4>` : ""}<ul>${uns}</ul></div>` : ""}
        ${past ? `<div>${uns ? `<h4>What's past due</h4>` : ""}<ul>${past}</ul></div>` : ""}</div>
      <p class="cs-note">Give these a date in the schedules below and they move into that week. A planned expense that isn't coming can stay as it is: it's shown, not counted.</p></details>` : ""}
    </div>`;
  }
  el.innerHTML = `<div class="cs-box cs-quiet">Loading this job's cash…</div>`;
  await load(true);
  return {
    refresh: () => { clearTimeout(timer); timer = setTimeout(() => load(false), 1500); },
    stop: () => { gone = true; clearTimeout(timer); },
  };
}
