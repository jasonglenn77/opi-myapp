// Sandbox banner (2026-12-02). On the practice copy of the app (APP_MODE=sandbox on
// the server, see docs/sandbox.md) every screen carries an amber strip saying so,
// the tab title starts with "SANDBOX", and the menu gets Practice QuickBooks.
// On the real app /api/health says sandbox: false and this does nothing.
import { escapeHtml as esc } from "./html.js";

let _on = null;

export function isSandbox() { return _on === true; }

const BANNER = `SANDBOX · practice copy. Changes here never reach the real app or QuickBooks.`;

function strip(extra = "") {
  return `<div class="sbx-strip ${extra}" role="note">
    <span class="sbx-dot" aria-hidden="true"></span>
    <span class="font-bold">${esc(BANNER)}</span>
    <a href="#/sandbox" class="sbx-link">Practice QuickBooks &amp; reset</a>
  </div>`;
}

function navLink(mobile) {
  return mobile
    ? `<a href="#/sandbox" data-sbx-nav class="nav-item flex items-center gap-3 rounded-xl px-3 py-3 text-white/85 hover:bg-white/5 hover:text-white">
         <span class="sbx-dot" aria-hidden="true"></span><span class="font-semibold">Practice QuickBooks</span></a>`
    : `<a href="#/sandbox" data-sbx-nav class="nav-item">
         <svg class="nav-icon" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/><path d="M4 9h16M9 20V9"/></svg>
         <span class="nav-text">Practice QuickBooks</span></a>`;
}

/** Call once at boot. Resolves to true on the sandbox. */
export async function initSandbox() {
  if (_on !== null) return _on;
  try {
    const r = await fetch("/api/health", { cache: "no-store" });
    _on = !!(await r.json()).sandbox;
  } catch (_) {
    _on = false;
  }
  if (!_on) return false;
  document.documentElement.classList.add("is-sandbox");
  if (!document.title.startsWith("SANDBOX")) document.title = `SANDBOX · ${document.title}`;
  const top = document.getElementById("topBar");
  if (top && !top.querySelector(".sbx-strip")) top.insertAdjacentHTML("afterbegin", strip());
  const auth = document.getElementById("authRoot");
  if (auth && !document.querySelector(".sbx-strip-auth")) auth.insertAdjacentHTML("beforebegin", strip("sbx-strip-auth"));
  // menu: Practice QuickBooks first in the Data group (sidebar + phone drawer)
  document.querySelectorAll('a[href="#/review"]').forEach((a) => {
    if (a.parentElement.querySelector("[data-sbx-nav]")) return;
    a.insertAdjacentHTML("beforebegin", navLink(!a.querySelector(".nav-text")));
  });
  return true;
}
