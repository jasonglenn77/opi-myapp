// 2026-12-03 (feedback #17): a QuickBooks estimate, line by line, in a right-hand
// panel, so the office can check what's in an estimate without leaving Project
// Setup. Compact: one row per line, sections with their subtotal, long
// descriptions folded to one line (click to open), $0 lines faded and
// hideable. Read-only; "Open in QuickBooks" for the real thing.
//
//   import { openEstimatePane } from "../utils/estimate-pane.js";
//   openEstimatePane(qboEstimateId);
import { api } from "../api.js";
import { escapeHtml as esc } from "./html.js";

const CSS = `
.ep-backdrop{position:fixed;inset:0;z-index:70;background:rgba(15,23,33,.30);display:flex;justify-content:flex-end}
.ep-panel{background:#fff;width:min(720px,96vw);height:100%;display:flex;flex-direction:column;box-shadow:-12px 0 32px rgba(0,0,0,.28);animation:ep-in .16s ease-out}
@keyframes ep-in{from{transform:translateX(24px);opacity:.6}to{transform:none;opacity:1}}
@media (prefers-reduced-motion:reduce){.ep-panel{animation:none}}
.ep-head{padding:12px 16px 10px;border-bottom:1px solid #e5e8ec;display:flex;gap:10px;align-items:flex-start}
.ep-title{flex:1;min-width:0}
.ep-name{font-size:15px;font-weight:800;color:#1c2430}
.ep-sub{font-size:11.5px;color:#6b7684;margin-top:2px}
.ep-x{font-size:22px;line-height:1;color:#6b7684;background:none;border:0;cursor:pointer;padding:2px 8px;border-radius:6px}
.ep-x:hover{background:#eef2f6;color:#1c2430}
.ep-facts{display:flex;flex-wrap:wrap;gap:6px 16px;padding:8px 16px;background:#f6f8fa;border-bottom:1px solid #eef0f3;font-size:12px;color:#4b5563}
.ep-facts b{color:#1c2430;font-variant-numeric:tabular-nums}
.ep-tools{display:flex;align-items:center;gap:12px;padding:6px 16px;font-size:11.5px;color:#6b7684}
.ep-tools label{display:inline-flex;align-items:center;gap:5px;cursor:pointer}
.ep-tools a{margin-left:auto;color:#1f3a5f;font-weight:600}
.ep-body{flex:1;min-height:0;overflow:auto;padding:0 16px 32px}
.ep-t{width:100%;border-collapse:collapse;font-size:12px;font-variant-numeric:tabular-nums}
.ep-t th{position:sticky;top:0;background:#fff;text-align:left;font-size:10.5px;text-transform:uppercase;letter-spacing:.04em;color:#6b7684;font-weight:700;padding:6px 6px;border-bottom:1px solid #e5e8ec}
.ep-t td{padding:4px 6px;border-bottom:1px solid rgba(0,0,0,.05);vertical-align:top;color:#1c2430}
.ep-t .n{text-align:right;white-space:nowrap}
.ep-t tr.g td{background:#eef3f8;font-weight:700;border-bottom:1px solid #dde5ee;padding-top:6px}
.ep-t tr.k td:first-child{padding-left:16px}
.ep-t tr.z td{color:#9aa3ad}
.ep-t td.c{color:#0b5d4b;border-left:1px dashed #e5e8ec}
.ep-t tr.note td{color:#4b5563;font-style:italic;background:#fafbfc}
.ep-d{color:#6b7684;font-weight:400;font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:330px;cursor:pointer}
.ep-d.open{white-space:pre-wrap;overflow:visible;max-width:none}
.ep-t tr.g .ep-d{font-weight:400}
.ep-tot td{font-weight:800;border-top:2px solid #1c2430;border-bottom:0}
.ep-hide-zero tr.z{display:none}
.ep-load{padding:24px 0;color:#6b7684;font-size:12.5px}
`;
(function inject() {
  if (document.getElementById("ep-css")) return;
  const s = document.createElement("style");
  s.id = "ep-css";
  s.textContent = CSS;
  document.head.appendChild(s);
})();

const money = (n) => (n == null ? "" : "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const qtyF = (n) => (n == null ? "" : Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 }));
const md = (iso) => { if (!iso) return ""; const [y, m, d] = String(iso).slice(0, 10).split("-"); return `${Number(m)}/${Number(d)}/${y}`; };
const desc = (t) => (t && String(t).trim() ? `<div class="ep-d" title="Click to show it all">${esc(String(t).trim())}</div>` : "");

// Our cost from the QuickBooks line (what OPI expects to pay), beside the
// customer price. Blank when QuickBooks has no cost on that line.
const costF = (v) => (v === null || v === undefined ? `<span class="text-black/25">—</span>` : money(v));

function rowsHtml(e) {
  const out = [];
  for (const s of e.sections) {
    if (s.kind === "group") {
      out.push(`<tr class="g"><td>${esc(s.name)}${desc(s.description)}</td><td class="n">${qtyF(s.qty)}</td><td></td><td class="n">${money(s.amount)}</td><td class="n c">${costF(s.cost)}</td></tr>`);
      for (const l of s.lines) {
        out.push(`<tr class="k${l.amount ? "" : " z"}"><td>${esc(l.item || "")}${desc(l.description)}</td><td class="n">${qtyF(l.qty)}</td><td class="n">${money(l.rate)}</td><td class="n">${money(l.amount)}</td><td class="n c">${costF(l.cost)}</td></tr>`);
      }
    } else if (s.kind === "note") {
      out.push(`<tr class="note"><td colspan="5">${desc(s.description)}</td></tr>`);
    } else {
      out.push(`<tr class="${s.amount ? "" : "z"}"><td>${esc(s.item || "")}${desc(s.description)}</td><td class="n">${qtyF(s.qty)}</td><td class="n">${money(s.rate)}</td><td class="n">${money(s.amount)}</td><td class="n c">${costF(s.cost)}</td></tr>`);
    }
  }
  return out.join("");
}

export function openEstimatePane(qboId) {
  document.querySelector(".ep-backdrop")?.remove();
  const wrap = document.createElement("div");
  wrap.className = "ep-backdrop";
  wrap.innerHTML = `<div class="ep-panel" role="dialog" aria-modal="true" aria-label="Estimate">
      <div class="ep-head"><div class="ep-title"><div class="ep-name">Estimate</div><div class="ep-sub">Loading…</div></div>
        <button type="button" class="ep-x" data-x aria-label="Close">×</button></div>
      <div data-main class="ep-body"><div class="ep-load">Loading the estimate…</div></div></div>`;
  document.body.appendChild(wrap);
  const close = () => { wrap.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  wrap.addEventListener("mousedown", (e) => { if (e.target === wrap) close(); });
  wrap.querySelector("[data-x]").addEventListener("click", close);
  wrap.querySelector("[data-x]").focus();

  api(`/setup/estimate/${encodeURIComponent(qboId)}/layout`).then((e) => {
    const panel = wrap.querySelector(".ep-panel");
    const zeros = e.sections.reduce((n, s) => n + (s.kind === "group" ? s.lines.filter((l) => !l.amount).length : (s.kind === "line" && !s.amount ? 1 : 0)), 0);
    const st = e.status === "Accepted" || e.status === "Closed" ? (e.status === "Closed" ? "Accepted · invoiced" : "Accepted") : (e.status || "");
    panel.innerHTML = `
      <div class="ep-head"><div class="ep-title"><div class="ep-name">Estimate #${esc(e.doc || "")}${st ? ` · ${esc(st)}` : ""}</div>
        <div class="ep-sub">${esc(e.project || "")}</div></div>
        <button type="button" class="ep-x" data-x aria-label="Close">×</button></div>
      <div class="ep-facts"><span>Total <b>${money(e.total)}</b></span>${e.date ? `<span>Dated <b>${md(e.date)}</b></span>` : ""}${e.accepted_date ? `<span>Accepted <b>${md(e.accepted_date)}</b>${e.accepted_by ? ` by ${esc(e.accepted_by)}` : ""}</span>` : ""}${e.po ? `<span>PO <b>${esc(e.po)}</b></span>` : ""}${e.tax ? `<span>Tax <b>${money(e.tax)}</b></span>` : ""}${e.cost_total !== null && e.cost_total !== undefined ? `<span>Our cost <b>${money(e.cost_total)}</b></span><span>Est. profit <b>${money(e.est_profit)}</b>${e.est_profit !== null && e.cost_total + e.est_profit ? ` (${Math.round((e.est_profit / (e.cost_total + e.est_profit)) * 100)}%)` : ""}</span>${e.cost_coverage !== null && e.cost_coverage < 0.995 ? `<span class="text-black/45" title="Some lines have no cost in QuickBooks, so they're left out of cost and profit">Cost covers ${Math.round(e.cost_coverage * 100)}% of the price</span>` : ""}` : ""}</div>
      <div class="ep-tools">${zeros ? `<label><input type="checkbox" data-zero> Hide ${zeros} $0 line${zeros === 1 ? "" : "s"}</label>` : ""}
        <label><input type="checkbox" data-open> Show full descriptions</label>
        <a href="https://qbo.intuit.com/app/estimate?txnId=${encodeURIComponent(e.qbo_id)}" target="_blank" rel="noopener">Open in QuickBooks ↗</a></div>
      <div class="ep-body"><table class="ep-t"><thead><tr><th>Item / description</th><th class="n">Qty</th><th class="n">Rate</th><th class="n">Amount</th><th class="n" title="Our cost from the QuickBooks line, e.g. the crew offer">Our cost</th></tr></thead>
        <tbody>${rowsHtml(e) || `<tr><td colspan="5" class="ep-load">No lines on this estimate.</td></tr>`}</tbody>
        <tfoot><tr class="ep-tot"><td colspan="3">Total</td><td class="n">${money(e.total)}</td><td class="n c">${e.cost_total !== null && e.cost_total !== undefined ? money(e.cost_total) : ""}</td></tr></tfoot></table>
        ${e.memo ? `<div class="mt-3 text-[11.5px] text-black/55 whitespace-pre-wrap"><b class="text-black/70">Message to the customer:</b> ${esc(e.memo)}</div>` : ""}</div>`;
    panel.querySelector("[data-x]").addEventListener("click", close);
    const body = panel.querySelector(".ep-body");
    panel.querySelector("[data-zero]")?.addEventListener("change", (ev) => body.classList.toggle("ep-hide-zero", ev.target.checked));
    panel.querySelector("[data-open]").addEventListener("change", (ev) => body.querySelectorAll(".ep-d").forEach((d) => d.classList.toggle("open", ev.target.checked)));
    body.addEventListener("click", (ev) => { const d = ev.target.closest(".ep-d"); if (d) d.classList.toggle("open"); });
  }).catch((err) => {
    wrap.querySelector("[data-main]").innerHTML = `<div class="ep-load">Couldn't load the estimate: ${esc(err?.message || "error")}</div>`;
    wrap.querySelector(".ep-sub").textContent = "";
  });
}

// Any element with data-est-pane="<QuickBooks estimate id>" opens the panel.
if (!window.__epBound) {
  window.__epBound = true;
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-est-pane]");
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    openEstimatePane(b.dataset.estPane);
  }, true);
}
