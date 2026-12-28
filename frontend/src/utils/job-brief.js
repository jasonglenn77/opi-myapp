// The first things a PM wants on a job (12/28, Kelly Losee): what the work is and
// where, in the job page's header, and the whole scope one click away in a side
// panel. All of it comes from the job's estimates (backend/app/pm/brief.py).
import { api } from "../api.js";
import { escapeHtml as esc } from "./html.js";
import "./estimate-pane.js";   // the side panel's look (.ep-*), and "See the prices"

const cache = new Map();
export function loadBrief(id) {
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < 5 * 60000) return hit.p;
  const p = api(`/pm/project/${encodeURIComponent(id)}/brief`).catch((e) => { cache.delete(id); throw e; });
  const row = { at: Date.now(), p, b: null };
  p.then((b) => { row.b = b; }).catch(() => {});
  cache.set(id, row);
  return p;
}

// The header's slot. The header redraws often: once loaded, the brief is there at once.
export function briefSlot(id) {
  const b = cache.get(id)?.b;
  if (!b) loadBrief(id).then((x) => document.querySelectorAll("[data-job-brief]").forEach((el) => { if (el.dataset.jobBrief === String(id)) el.innerHTML = briefHtml(x); })).catch(() => {});
  return `<div class="jb" data-job-brief="${esc(id)}">${b ? briefHtml(b) : ""}</div>`;
}

const mapHref = (a) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(a)}`;
const siteHtml = (s) => `${s.label ? `${esc(s.label)}: ` : ""}<a href="${mapHref(s.address)}" target="_blank" rel="noopener" title="Open in Google Maps">${esc(s.address)}</a>`;
export const scopeLine = (b) => [...b.scope.slice(0, 3), ...b.types].join(" · ") + (b.scope.length > 3 ? ` · +${b.scope.length - 3} more` : "");

// Scope and site, under the job's name.
export function briefHtml(b) {
  const who = [b.contact, b.phone].filter(Boolean);
  return `<div class="jb-row"><span class="jb-l">Scope</span><span>${esc(scopeLine(b)) || "No short description on the estimate"}
      ${b.estimates.length ? `<button type="button" class="pd-btn jb-btn" data-scope-pane>See the full scope</button>` : ""}</span></div>
    <div class="jb-row"><span class="jb-l">Site</span><span>${b.sites.length ? b.sites.map(siteHtml).join("<br>") : "No address on the estimate"}${who.length ? ` <span class="jb-who">Contact on the PO: ${esc(who.join(", "))}</span>` : ""}</span></div>`;
}

// The whole scope, estimate by estimate, without prices.
export async function openScopePane(id, jobName = "") {
  document.querySelector(".ep-backdrop")?.remove();
  const back = document.activeElement;
  const wrap = document.createElement("div");
  wrap.className = "ep-backdrop";
  wrap.innerHTML = `<div class="ep-panel" role="dialog" aria-modal="true" aria-label="Scope of work">
      <div class="ep-head"><div class="ep-title"><div class="ep-name">Scope of work</div><div class="ep-sub">${esc(jobName)}</div></div>
        <button type="button" class="ep-x" data-x aria-label="Close">×</button></div>
      <div class="ep-body" data-main><div class="ep-load">Loading the scope…</div></div></div>`;
  document.body.appendChild(wrap);
  const close = () => { wrap.remove(); document.removeEventListener("keydown", onKey, true); back?.focus?.(); };
  // Esc closes this panel only (on the job page Esc also means "back to the dashboard")
  const onKey = (e) => { if (e.key !== "Escape") return; e.stopPropagation(); if (document.body.contains(wrap)) close(); };
  document.addEventListener("keydown", onKey, true);
  wrap.addEventListener("mousedown", (e) => { if (e.target === wrap) close(); });
  wrap.querySelector("[data-x]").addEventListener("click", close);
  wrap.querySelector("[data-x]").focus();
  const main = wrap.querySelector("[data-main]");
  let b;
  try { b = await loadBrief(id); } catch (_) { main.innerHTML = `<div class="ep-load">Couldn't load the scope. Close this and try again.</div>`; return; }
  main.innerHTML = `<div class="jb-top">${b.sites.length ? `<div class="jb-row"><span class="jb-l">Site</span><span>${b.sites.map(siteHtml).join("<br>")}</span></div>` : ""}
      ${b.contact || b.phone ? `<div class="jb-row"><span class="jb-l">Contact</span><span>${esc([b.contact, b.phone].filter(Boolean).join(", "))}</span></div>` : ""}</div>
    ${b.estimates.map((e) => `<section class="jb-est"><h3>Estimate #${esc(e.doc || "")}${e.pending ? ` <span class="jb-pend">Pending: not approved yet</span>` : ""}
        <button type="button" class="pd-btn jb-btn" data-est-pane="${esc(e.qbo_id)}">See the prices</button></h3>
      ${e.parts.map((p) => `<div class="jb-part">${esc(p.text)}</div>`).join("")}</section>`).join("") || `<div class="ep-load">No estimate on this job describes the work.</div>`}
    ${b.rules ? `<section class="jb-est"><h3>Site rules on the estimate</h3><div class="jb-part">${esc(b.rules)}</div></section>` : ""}`;
}
