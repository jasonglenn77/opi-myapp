// A job's "Assignment & schedule" in a right-side overlay, so pages like Invoice
// & Pay Dates, Contractor Payments and Project Closeout send every correction
// through Project Setup itself.
//
// 12/14 (owner: "the assignment & schedule has the old version"): the overlay
// used to mount its own copy of the editors (the 12/8 schedule panel, or the
// older assignment + billing tabs) and fell behind when Setup was rebuilt on
// 12/11. It now draws Project Setup's own page for the job (setupPage's embed
// mode: same sections, steps, crew pay lines, offers and money), so the two
// can't drift apart again.
//
//   import { openSetupOverlay } from "../utils/setup-overlay.js";
//   openSetupOverlay({ qboId, name, moneyTab: "crew", onClose: (changed) => { if (changed) reload(); } });
//
// moneyTab ("invoice" | "crew" | "expense") opens that schedule step.
// cash: true pins the job's Cash Flow money above the editors (utils/cash-strip.js).
import "./project-drawer.js";            // the right-side panel styles (.pd-backdrop, .pd-panel, …)
import { escapeHtml as esc } from "./html.js";

// Project Setup's "Use the old view" switch (kept here, where setup.js and the
// schedule panel already read it)
const OLD_KEY = "sp-old-view";
export const useOldView = () => { try { return localStorage.getItem(OLD_KEY) === "1"; } catch (_) { return false; } };
export const setOldView = (on) => { try { if (on) localStorage.setItem(OLD_KEY, "1"); else localStorage.removeItem(OLD_KEY); } catch (_) {} };

const STEP_OF = { invoice: "invoice_schedule", crew: "crew_schedule", expense: "expense_schedule" };

// 12/17 (owner): Finance pages open a job in Project Setup, not the old project
// workspace. Give a link href="#/setup?job=ID" data-setup-job="ID" (optional
// data-setup-tab="invoice|crew|expense") and wire its page root once; ctrl/cmd-
// click still opens Project Setup itself.
export function setupLink(id, name, { tab = "", cls = "font-semibold hover:underline" } = {}) {
  const v = esc(String(id ?? ""));
  return `<a href="#/setup?job=${encodeURIComponent(String(id ?? ""))}" data-setup-job="${v}"${tab ? ` data-setup-tab="${esc(tab)}"` : ""} class="${cls}">${esc(name || id)}</a>`;
}
export function wireSetupLinks(root, onClose) {
  if (!root || root.dataset.setupLinksWired) return;
  root.dataset.setupLinksWired = "1";
  root.addEventListener("click", (e) => {
    const a = e.target.closest("a[data-setup-job]");
    if (!a || !root.contains(a) || e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1) return;
    e.preventDefault();
    e.stopPropagation();
    openSetupOverlay({ qboId: a.dataset.setupJob, name: a.textContent.trim(), moneyTab: a.dataset.setupTab || undefined, onClose });
  });
}

export function openSetupOverlay({ qboId, name, moneyTab, onClose, cash = false } = {}) {
  const setupHref = `#/setup?job=${encodeURIComponent(qboId)}`;
  const wrap = document.createElement("div");
  wrap.className = "pd-backdrop";
  wrap.innerHTML = `<div class="pd-panel so-panel" role="dialog" aria-modal="true" aria-label="Assignment and schedule">
      <div class="pd-head so-head">
        <div class="pd-title"><div class="pd-name">${esc(name || "Project")}</div>
          <div class="pd-sub" data-so-sub>Project Setup for this job, the same page and editors. Changes save as you go.</div></div>
        <a class="pd-btn" href="${setupHref}" data-so-setup>Open in Project Setup →</a>
        <button type="button" class="pd-x" data-so-close aria-label="Close">×</button>
      </div>
      ${cash ? `<div class="so-cash" data-so-cash></div>` : ""}
      <div class="pd-body" data-scroll-host><div data-so-host></div></div>
    </div>`;
  document.body.appendChild(wrap);
  const $ = (s) => wrap.querySelector(s);
  const host = $("[data-so-host]");

  // Anything pressed, typed or saved inside means the page behind may be stale.
  let touched = false, strip = null;
  const touch = () => { touched = true; if (strip) strip.refresh(); };
  if (cash) import("./cash-strip.js").then(({ mountCashStrip }) => mountCashStrip($("[data-so-cash]"), qboId)).then((s) => { strip = s; });
  host.addEventListener("change", touch);
  host.addEventListener("submit", touch);
  host.addEventListener("click", (e) => { if (e.target.closest("button")) touch(); });
  const onBilling = (e) => { if (String(e.detail?.entityId) === String(qboId)) touch(); };
  window.addEventListener("opi:billing-changed", onBilling);

  import("../pages/setup.js")
    .then(({ setupPage }) => setupPage(null, { host, job: qboId, step: STEP_OF[moneyTab] || null }))
    .catch((e) => { host.innerHTML = `<div class="card p-4 text-sm text-red-600">Couldn't open Project Setup for this job: ${esc(e?.message || e)}. <a class="underline" href="${setupHref}">Open it in Project Setup</a>.</div>`; });

  const close = () => {
    if (strip) strip.stop();
    window.removeEventListener("opi:billing-changed", onBilling);
    document.removeEventListener("keydown", onKey);
    wrap.remove();
    if (onClose) onClose(touched);
  };
  // Escape closes the overlay unless one of Setup's own pop-ups is on top.
  const onKey = (e) => {
    if (e.key !== "Escape") return;
    if (document.querySelector(".dv-backdrop") || document.querySelector(".sp-pop") || document.querySelector(".ep-backdrop") || document.querySelector(".hp-modal")
        || [...document.body.children].some((el) => el !== wrap && el.style?.zIndex === "100")) return;
    close();
  };
  document.addEventListener("keydown", onKey);
  wrap.addEventListener("click", (e) => {
    if (e.target === wrap || e.target.closest("[data-so-close]")) return close();
    if (e.target.closest("[data-so-setup]")) close();   // the link navigates on its own
  });
  $("[data-so-close]").focus();
  return { close };
}
