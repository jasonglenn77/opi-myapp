// A job's "Assignment & schedule" from Project Setup, in a right-side overlay, so
// a read-only page (Invoice & Pay Dates) sends every correction through the same
// editors Project Setup uses: the assignment editor (dates, PM, crew, details;
// pages/assignment-panel.js) and the schedules (invoices, crew payments and
// expenses; pages/billing.js). "Open in Project Setup" goes to the full job.
//
//   import { openSetupOverlay } from "../utils/setup-overlay.js";
//   openSetupOverlay({ qboId, internalId, name, tab: "schedules", onClose: (changed) => { if (changed) reload(); } });
//
// internalId is the qbo_customers row id the assignment editor loads by; without
// it the overlay looks it up from Project Setup. Moving a work date records the
// change straight away (as Setup does), and the overlay says when Project Setup
// is waiting for the reason.
import "./project-drawer.js";            // the right-side panel styles (.pd-backdrop, .pd-panel, …)
import { api } from "../api.js";
import { escapeHtml as esc } from "./html.js";
import { mountAssignmentPanel } from "../pages/assignment-panel.js";
import { mountBillingPanel } from "../pages/billing.js";

const TABS = [["assignment", "Assignment"], ["schedules", "Schedules"]];

export function openSetupOverlay({ qboId, internalId, name, tab = "schedules", onClose } = {}) {
  const setupHref = `#/setup?job=${encodeURIComponent(qboId)}`;
  const wrap = document.createElement("div");
  wrap.className = "pd-backdrop";
  wrap.innerHTML = `<div class="pd-panel so-panel" role="dialog" aria-modal="true" aria-label="Assignment and schedule">
      <div class="pd-head so-head">
        <div class="pd-title"><div class="pd-name">${esc(name || "Project")}</div>
          <div class="pd-sub" data-so-sub>Assignment &amp; schedule, the same editors as Project Setup. Changes save as you go.</div></div>
        <a class="pd-btn" href="${setupHref}" data-so-setup>Open in Project Setup →</a>
        <button type="button" class="pd-x" data-so-close aria-label="Close">×</button>
        <div class="so-tabrow"><div class="tabs" role="tablist" aria-label="Part">${TABS.map(([k, l]) => `<button type="button" role="tab" class="tab" data-so-tab="${k}" aria-selected="${k === tab}">${l}</button>`).join("")}</div>
          <span class="so-hint" data-so-hint>${tab === "assignment" ? HINT.assignment : HINT.schedules}</span></div>
        <div class="so-ask" data-so-ask hidden></div>
      </div>
      <div class="pd-body" data-scroll-host>
        <div class="su-embed" data-so-pane="assignment"${tab === "assignment" ? "" : " hidden"}></div>
        <div class="su-embed" data-so-pane="schedules"${tab === "schedules" ? "" : " hidden"}></div>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  const $ = (s) => wrap.querySelector(s);
  const sub = $("[data-so-sub]");
  let changes = 0, assignDirty = false, cur = tab;
  const mounted = new Set();

  function saved() {
    changes += 1;
    sub.innerHTML = `Assignment &amp; schedule. <b>Saved${changes > 1 ? ` (${changes} changes)` : ""}</b>. The page behind updates when you close this.`;
  }

  let iid = internalId || null;
  async function internal() {
    if (iid) return iid;
    const j = await api(`/setup/job/${encodeURIComponent(qboId)}`);
    iid = (j.job || j).project_internal_id;
    return iid;
  }

  async function mount(k) {
    const slot = $(`[data-so-pane="${k}"]`);
    if (k === "assignment") {
      try { await internal(); } catch (e) { slot.innerHTML = `<div class="card p-4 text-sm text-red-600">Couldn't open the assignment: ${esc(e?.message || e)}</div>`; return; }
      if (!iid) { slot.innerHTML = `<div class="card p-4 text-sm text-black/55">Opens once the project is in QuickBooks.</div>`; return; }
      mountAssignmentPanel(slot, iid, onAssign);
    } else {
      mountBillingPanel(slot, qboId);
    }
    mounted.add(k);
  }

  // Work dates, PM or crew changed: Setup records a moved date (and asks why)
  // when its date history loads, so load it here too and say so.
  let askT = null;
  function onAssign() {
    saved();
    assignDirty = true;
    clearTimeout(askT);
    askT = setTimeout(checkAsk, 600);
  }
  async function checkAsk() {
    const el = $("[data-so-ask]");
    try {
      const d = await api(`/setup/job/${encodeURIComponent(qboId)}/dates`);
      const n = (d.changes || []).filter((c) => !c.answered_at).length;
      el.hidden = !n;
      el.innerHTML = n ? `<b>${n} date change${n === 1 ? "" : "s"}</b> need${n === 1 ? "s" : ""} a reason (why it moved, change order?). <a href="${setupHref}" data-so-setup>Answer it in Project Setup</a>` : "";
    } catch (_) { el.hidden = true; }
  }

  function show(k) {
    cur = k;
    wrap.querySelectorAll("[data-so-tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.soTab === k)));
    wrap.querySelectorAll("[data-so-pane]").forEach((p) => { p.hidden = p.dataset.soPane !== k; });
    $("[data-so-hint]").textContent = HINT[k];
    // the schedules are built from the work dates: rebuild them after an assignment change
    if (k === "schedules" && assignDirty && mounted.has("schedules")) { assignDirty = false; mountBillingPanel($('[data-so-pane="schedules"]'), qboId); return; }
    if (!mounted.has(k)) mount(k);
  }

  // Every schedule edit ends in a reload that fires this (the first render doesn't).
  const onBilling = (e) => { if (String(e.detail?.entityId) === String(qboId)) saved(); };

  const close = () => {
    clearTimeout(askT);
    window.removeEventListener("opi:billing-changed", onBilling);
    document.removeEventListener("keydown", onKey);
    wrap.remove();
    if (onClose) onClose(changes > 0);
  };
  // Escape closes the overlay unless one of the editors' own pop-ups is on top.
  const onKey = (e) => {
    if (e.key !== "Escape") return;
    if (document.querySelector(".dv-backdrop") || [...document.body.children].some((el) => el !== wrap && el.style?.zIndex === "100")) return;
    close();
  };
  window.addEventListener("opi:billing-changed", onBilling);
  document.addEventListener("keydown", onKey);
  wrap.addEventListener("click", (e) => {
    if (e.target === wrap || e.target.closest("[data-so-close]")) return close();
    const t = e.target.closest("[data-so-tab]");
    if (t) return show(t.dataset.soTab);
    if (e.target.closest("[data-so-setup]")) close();   // the link navigates on its own
  });
  $("[data-so-close]").focus();
  mount(cur);
  return { close };
}

const HINT = {
  assignment: "Work dates, PM, crew and job details for each estimate.",
  schedules: "Invoices, crew payments and expenses. Edit any row; the forecast follows.",
};
