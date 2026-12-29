import { getToken, setToken, clearToken, fetchMe, getMe, hasCapability } from "./api.js";
import { setShell, applyNavPermissions } from "./shell.js";
import { loginPage } from "./pages/login.js";
import { initHomeIcon, setManifest } from "./utils/home-icon.js";
import { setPasswordPage } from "./pages/set-password.js";
import { dashboardPage } from "./pages/dashboard.js";
import { projectsPage } from "./pages/projects.js";
import { finLedgerPage } from "./pages/fin-ledger.js";
import { schedulePage } from "./pages/schedule.js";
import { schedule2Page } from "./pages/schedule2.js";
// assignment.js (the old Assignments sheet) is retired 2026-11-16 and no longer routed
import { assignmentRetiredPage } from "./pages/assignment-retired.js";
import { usersPage } from "./pages/users.js";
import { messagesPage } from "./pages/messages.js";
import { teamsPage } from "./pages/teams.js";
import { quickBooksPage } from "./pages/quickbooks.js";
import { estimatePage } from "./pages/estimate.js";
import { estimatingPage } from "./pages/estimating.js";
import { cashflowPage } from "./pages/cashflow.js";
import { revenuePage } from "./pages/revenue.js";
import { crewPortalPage } from "./pages/crew.js";
import { crewFormsPage } from "./pages/crew-forms.js";
import { trackerPage } from "./pages/tracker.js";
import { reviewPage } from "./pages/review.js";
import { assumptionsPage } from "./pages/assumptions.js";
import { crewPaymentsPage } from "./pages/crew-payments.js";
import { crewPayPage } from "./pages/crew-pay.js";
import { progressPage } from "./pages/progress.js";
import { moneyPage } from "./pages/money.js";
import { overviewPage } from "./pages/overview.js";
import { projectsDashboardPage, showAllProjects } from "./pages/projects-dashboard.js";
// Customers page retired 12/9 (owner): #/customers redirects to Contacts (pages/customers.js kept, unused)
import { contactsPage } from "./pages/contacts.js";
import { marketingPage } from "./pages/marketing.js";
import { pipelinePage } from "./pages/opportunities.js";
import { settingsPage, lookupValuesPage, rateTablesPage } from "./pages/settings.js";
import { estimateTrackingPage } from "./pages/estimate-tracking.js";
import { entityDetailPage } from "./pages/entity-detail.js";
import { setupPage } from "./pages/setup.js";
import { helpMinePage, helpAdminPage } from "./pages/help.js";
import { closeoutPage } from "./pages/closeout.js";
import { changeOrdersRegisterPage } from "./pages/change-orders-register.js";
import { payDatesPage } from "./pages/pay-dates.js";
import { invoicesHubPage } from "./pages/invoices-hub.js";
import { projectMapPage } from "./pages/project-map.js";
import { recapPage } from "./pages/recap.js";   // 12/16 2026 recap & 2027 plan (admin)
import { cashPlanPage } from "./pages/cash-plan.js";
import { clientPage } from "./pages/client.js";
import { customerPortalAdminPage } from "./pages/customer-portal-admin.js";
import { marginsPage } from "./pages/margins.js";
import { bookingsPage } from "./pages/bookings.js";
import { finTab, cashPlanTab } from "./utils/fin-tabs.js";
import { sandboxPage } from "./pages/sandbox.js";
import { initSandbox } from "./utils/sandbox.js";
// Base Quoting Metrics is embedded inside the Estimate page now; the standalone
// route is intentionally retired. The mountable function is still exported from
// base-quoting-metrics.js and is consumed by estimate.js.

// The permission each page needs: one per page in the menu (backend/app/permissions.py
// CATALOG, 12/22). The API behind each page checks the same one.
const ADMIN = "admin only";
const ROUTE_CAPS = {
  // Sales, Marketing
  "#/pipeline": "page.estimate", "#/estimate": "page.estimate", "#/estimating": "page.estimate",
  "#/contacts": "page.contacts", "#/customers": "page.contacts", "#/customer-portal": "page.customer_portal",
  "#/marketing": "page.marketing",
  // Start projects
  "#/setup": "page.assignment", "#/assignment": "page.assignment",
  "#/schedule": "page.schedule", "#/schedule2": "page.schedule",
  // Run projects
  "#/pm": "page.pm_portal", "#/map": "page.pm_portal", "#/tracker": "page.tracker",
  "#/closeout": "page.closeout", "#/change-orders": "page.change_orders",
  // Bill & pay
  "#/crew-payments": "page.crew_pay", "#/crew-payments/checks": "page.crew_pay", "#/crew-ops": "page.crew_pay",
  "#/invoices": "page.invoices", "#/pay-dates": "page.pay_dates", "#/progress": "page.cost_tags",
  // Finance
  "#/financials": "page.financials", "#/margins": "page.financials", "#/overview": "page.financials", "#/money": "page.cashflow",
  "#/cashflow": "page.cashflow", "#/cashflow-plan": "page.cash_plan", "#/revenue": "page.cash_plan",
  "#/assumptions": "page.assumptions", "#/recap": ADMIN,
  // Data
  "#/review": "page.data_review", "#/quickbooks": "page.quickbooks",
  "#/settings/lookups": "page.settings", "#/settings/rates": "page.settings",
  // People & access
  "#/users": ADMIN, "#/settings": ADMIN, "#/help-admin": "users.manage", "#/teams": "page.teams",
  "#/crew": "page.crew_portal",
};
const can = (cap) => !cap || (cap === ADMIN ? getMe()?.role === "admin" : hasCapability(cap));

// Preference order for choosing a landing page the user is actually allowed to see.
const ROUTE_ORDER = [
  "#/pm", "#/setup", "#/schedule", "#/pipeline", "#/financials", "#/cashflow", "#/crew-payments",
  "#/invoices", "#/pay-dates", "#/closeout", "#/contacts", "#/marketing", "#/crew", "#/teams", "#/review", "#/quickbooks",
];

function requiredCapForHash(hash) {
  if (hash.startsWith("#/entity/")) return "page.customers";
  if (hash.startsWith("#/estimating") || hash.startsWith("#/estimate") || hash === "#/base-quoting-metrics") return "page.estimate";
  if (hash.startsWith("#/crew/")) return "page.crew_portal";
  if (hash.startsWith("#/pm/")) return "page.pm_portal";
  return ROUTE_CAPS[hash.split("?")[0]] || null;
}

// Pages retired 12/29 (owner). Old bookmarks and links land on the page that took
// over, before the permission check; a ?job= is carried along.
//   Running Jobs, All Projects   the Projects Dashboard (All Projects: its list of every project)
//   Issues                       unpaid bills on Invoice & Pay Dates (else the dashboard)
function retiredRoute(hash) {
  const [base, qs] = hash.split("?");
  if (!["#/running", "#/projects", "#/dashboard", "#/issues"].includes(base)) return null;
  const job = new URLSearchParams(qs || "").get("job");
  if (job) return `#/pm/project/${encodeURIComponent(job)}`;
  if (base === "#/issues" && can(ROUTE_CAPS["#/pay-dates"])) return "#/pay-dates?v=bills";
  if (base === "#/projects" || base === "#/dashboard") showAllProjects();
  return "#/pm";
}

function firstAllowedRoute() {
  return ROUTE_ORDER.find((r) => can(ROUTE_CAPS[r])) || null;
}

function renderNoAccess() {
  const first = firstAllowedRoute();
  setShell({
    title: "No access",
    subtitle: "",
    bodyHtml: `<div class="card p-6 space-y-2"><p>${first ? "Your account doesn't have access to this page. An administrator can turn it on for you on the Users page." : "Your account doesn't have access to any pages yet. Please contact an administrator."}</p>
      ${first ? `<p><a href="${first}" class="text-brand-700 font-semibold hover:underline">Go to your start page</a></p>` : ""}</div>`,
    routeFn: route,
  });
}

// The page the user was on before the current one — the project workspace's
// "← Back" returns there (an in-app history that survives re-renders).
let _currentHash = null;
function trackPreviousRoute(hash) {
  if (hash === _currentHash) return;
  if (_currentHash) {
    try { sessionStorage.setItem("opi_prev_route", _currentHash); } catch (_) {}
  }
  _currentHash = hash;
}

// New version after a deploy: deploy.sh writes /version.json (the commit). A tab
// that was open during a deploy notices on its next navigation (or when it comes
// back into view), loads the new code once, and nobody needs a hard refresh.
let _bootVersion = null, _newVersion = false, _verCheckedAt = 0;
async function fetchVersion() {
  try {
    const r = await fetch("/version.json", { cache: "no-store" });
    if (!r.ok) return null;
    const j = await r.json();
    return (j && j.v) || null;
  } catch (_) { return null; }
}
fetchVersion().then((v) => { _bootVersion = v; });
function showUpdateBar() {
  if (document.getElementById("appUpdateBar")) return;
  const bar = document.createElement("div");
  bar.id = "appUpdateBar";
  bar.setAttribute("role", "status");
  bar.style.cssText = "position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:9999;background:#111827;color:#fff;border-radius:999px;padding:8px 10px 8px 16px;font-size:13px;display:flex;gap:10px;align-items:center;box-shadow:0 6px 24px rgba(0,0,0,.35)";
  bar.innerHTML = `<span>The app was updated.</span><button type="button" style="background:#fff;color:#111827;border-radius:999px;padding:4px 12px;font-weight:600">Reload</button>`;
  bar.querySelector("button").addEventListener("click", () => location.reload());
  document.body.appendChild(bar);
}
async function checkForNewVersion(force = false) {
  if (_newVersion) return true;
  if (!_bootVersion) { _bootVersion = await fetchVersion(); return false; }
  const now = Date.now();
  if (!force && now - _verCheckedAt < 60000) return false;
  _verCheckedAt = now;
  const v = await fetchVersion();
  if (v && v !== _bootVersion) { _newVersion = true; showUpdateBar(); }
  return _newVersion;
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) checkForNewVersion(true); });
setInterval(() => { if (!document.hidden) checkForNewVersion(true); }, 5 * 60 * 1000);

// A page that fails to load (an API refused it, a server error) says so in place,
// instead of leaving the previous page on screen under the new address
// (2026-11-19 feedback: Teams "navigated to Projects" when its calls were refused).
async function route() {
  const hash = location.hash || "#/start";
  // A deploy happened since this tab loaded: open the page on the new code.
  if (_newVersion) { location.reload(); return; }
  checkForNewVersion();
  try {
    return await routePage();
  } catch (err) {
    if ((location.hash || "#/start") !== hash) return;   // the user already moved on
    console.error("Page failed to load:", err);
    const msg = String((err && err.message) || err || "Unknown error")
      .replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const denied = err && err.status === 403;
    setShell({
      title: denied ? "No access" : "This page didn't load",
      subtitle: "",
      bodyHtml: `<div class="card p-6 space-y-2">
        <p>${denied ? "Your account doesn't have access to part of this page. Ask an administrator to check your permissions." : "Something went wrong loading this page. Try again, or send feedback with the help button if it keeps happening."}</p>
        <p class="text-xs text-black/50">${msg}</p></div>`,
      routeFn: route,
    });
  }
}

async function routePage() {
  const hash = location.hash || "#/start";
  trackPreviousRoute(hash);
  setManifest();

  // PUBLIC route: crew field forms (#/field) are passcode-gated inside the
  // page itself (crew tokens, not user tokens) — same pattern as #/set-password.
  if (hash.startsWith("#/field")) return crewFormsPage(route);
  // PUBLIC route: the customer portal (private link -> customer session; backend/app/custportal).
  if (hash.startsWith("#/client")) return clientPage();

  // Back from "Sign in with Microsoft" (backend/app/msauth): keep the app token, drop it from the URL.
  if (hash.startsWith("#/sso")) {
    const t = (hash.match(/token=([^&]+)/) || [])[1];
    if (t) setToken(decodeURIComponent(t), true);
    history.replaceState(null, "", location.pathname + "#/start");
    return route();
  }

  // Auto-login UX: if token exists, validate via /me before rendering the landing page.
  // Only clear the token on genuine auth failures (401/403). Transient server errors
  // (500, 503, network blips) must NOT log the user out — those tokens are still valid.
  if (!hash.startsWith("#/login") && !hash.startsWith("#/set-password")) {
    const token = getToken();
    if (!token) {
      location.hash = "#/login";
      return loginPage(route);
    }
    if (!getMe()) {
      // Cold start only: we have no cached user yet, so block on /me once to
      // validate the token and load capabilities before rendering/guarding.
      try {
        await fetchMe(true);
      } catch (err) {
        if (err && (err.status === 401 || err.status === 403)) {
          clearToken();
          location.hash = "#/login";
          return loginPage(route);
        }
        // Transient error (500/503/network): keep the user signed in and let the
        // target page render; its own API calls surface backend errors.
        console.warn("Token validation skipped (transient error):", err?.message || err);
      }
    } else {
      // Warm navigation: render instantly from the cached user and refresh /me
      // in the background so an admin's permission change is still picked up —
      // without blocking every nav click on a round-trip.
      fetchMe(true)
        .then(() => applyNavPermissions())
        .catch((err) => {
          if (err && (err.status === 401 || err.status === 403)) {
            clearToken();
            location.hash = "#/login";
            route();
          }
        });
    }

    // 12/7 (owner): the app opens on the Projects Dashboard (#/pm) for anyone who can see it;
    // others land on the first page they're allowed. "#/start" = "where you land".
    if (hash === "#/start" || hash === "#/" || hash === "#") {
      const dest = (!getMe() || hasCapability("page.pm_portal")) ? "#/pm" : (firstAllowedRoute() || "#/pm");
      history.replaceState(null, "", location.pathname + dest);
      return route();
    }

    // Reflect capabilities in the nav (no-op if /me was unavailable).
    applyNavPermissions();
    // 12/16: admin-only links (the 2026 recap): shown for the admin role only
    document.querySelectorAll("[data-admin-only]").forEach((el) => el.classList.toggle("hidden", getMe()?.role !== "admin"));

    const moved = retiredRoute(hash);
    if (moved) { location.replace(moved); return; }

    // Route guard (UI only; the backend enforces too). A page they can't open says
    // so. (It used to jump to another page without a word: Shanna, 12/22.)
    if (getMe() && !can(requiredCapForHash(hash))) return renderNoAccess();
  }

  if (hash.startsWith("#/login")) return loginPage(route);
  if (hash.startsWith("#/set-password")) return setPasswordPage(route);
  if (hash.split("?")[0] === "#/financials") {
    // One exec Financials page, three tabs (utils/fin-tabs.js), 2026-12-01.
    const t = finTab(hash);
    if (t === "margins") return marginsPage(route);
    if (t === "bookings") return bookingsPage(route);
    // Ledger rebuilt 12/8/26 (pages/fin-ledger.js); the old page stays at ?tab=ledger&v=old until signed off.
    if (t === "ledger") return /[?&]v=old\b/.test(hash) ? projectsPage(route) : finLedgerPage(route);
    return overviewPage(route);
  }
  if (hash === "#/cashflow") return cashflowPage(route);
  if (hash === "#/revenue") { location.replace("#/cashflow-plan?tab=pnl"); return; }
  if (hash === "#/customers") { location.replace("#/contacts"); return; }   // Customers retired 12/9
  if (hash === "#/contacts") return contactsPage(route);
  if (hash === "#/marketing") return marketingPage(route);
  if (hash.split("?")[0] === "#/pipeline") return pipelinePage(route);   // ?q= prefills the search (Customers links)
  if (hash.startsWith("#/entity/")) {
    const m = hash.match(/^#\/entity\/(estimate|job|project)\/([^?]+)(?:\?tab=([a-z]+))?$/);
    if (m) {
      // "?tab=billing" (e.g. Data Review links) opens that tab — same one-shot
      // hint the Projects hub / Tracker set before navigating.
      if (m[3]) { try { sessionStorage.setItem("opi_entity_tab", m[3]); } catch (_) {} }
      return entityDetailPage(route, { entityType: m[1], entityId: decodeURIComponent(m[2]) });
    }
    location.hash = "#/pm";
    return;
  }
  if (hash === "#/settings/lookups") return lookupValuesPage(route);
  if (hash === "#/settings/rates") return rateTablesPage(route);
  if (hash === "#/settings" || hash.startsWith("#/settings/")) return settingsPage(route);
  if (hash === "#/pm" || hash.startsWith("#/pm/")) {
    const pmMatch = hash.match(/^#\/pm\/project\/(.+)$/);
    if (pmMatch) return projectsDashboardPage(route, { projectId: decodeURIComponent(pmMatch[1]) });
    return projectsDashboardPage(route, null);
  }
  if (hash.split("?")[0] === "#/map") return projectMapPage(route);   // the filters are in ?…
  if (hash.startsWith("#/crew") && !hash.startsWith("#/crew-ops") && !hash.startsWith("#/crew-payments")) {
    const cm = hash.match(/^#\/crew\/child\/([^/]+)(?:\/project\/(.+))?$/);
    if (cm) return crewPortalPage(route, { childId: decodeURIComponent(cm[1]), projectId: cm[2] ? decodeURIComponent(cm[2]) : null });
    return crewPortalPage(route, null);
  }
  if (hash === "#/schedule") return schedulePage(route);
  if (hash === "#/schedule2") return schedule2Page(route);
  if (hash === "#/assignment") return assignmentRetiredPage(route);   // retired: points to Project Setup / the Projects Dashboard
  if (hash.split("?")[0] === "#/setup") return setupPage(route);   // #/setup?job=<key> opens that job (bell alerts)
  if (hash.split("?")[0] === "#/closeout") return closeoutPage(route);   // ?job=<id> opens that job (12/8 cost alerts)
  if (hash === "#/change-orders") return changeOrdersRegisterPage(route);
  if (hash.split("?")[0] === "#/pay-dates") return payDatesPage(route);   // ?v=bills opens the open bills
  if (hash.split("?")[0] === "#/invoices") return invoicesHubPage(route);
  if (hash.split("?")[0] === "#/recap") return recapPage(route);   // admin only (page + API check the role)
  if (hash.split("?")[0] === "#/cashflow-plan") return cashPlanTab(hash) === "pnl" ? revenuePage(route) : cashPlanPage(route);
  if (hash === "#/customer-portal") return customerPortalAdminPage(route);
  if (hash === "#/margins") { location.replace("#/financials?tab=margins"); return; }
  if (hash === "#/help-mine") return helpMinePage(route);
  if (hash.split("?")[0] === "#/messages") return messagesPage(route);   // ?id= opens a conversation
  if (hash === "#/sandbox") return sandboxPage(route);       // Practice QuickBooks (sandbox copy only)
  if (hash === "#/help-admin") return helpAdminPage(route);
  if (hash === "#/crew-ops") { location.replace("#/crew-payments"); return; }   // Crew Operations retired 11/25
  if (hash === "#/tracker") return trackerPage(route);
  if (hash === "#/review") return reviewPage(route);
  if (hash === "#/assumptions") return assumptionsPage(route);
  if (hash.split("?")[0] === "#/crew-payments") return crewPayPage(route);            // ?job= opens a job
  if (hash.split("?")[0] === "#/crew-payments/checks") return crewPaymentsPage(route);  // ?tab=issues|runs|forms
  if (hash === "#/progress") return progressPage(route);
  if (hash === "#/money") return moneyPage(route);
  if (hash === "#/overview") { location.replace("#/financials?tab=today"); return; }
  if (hash === "#/users") return usersPage(route);
  if (hash === "#/teams") return teamsPage(route);
  if (hash === "#/quickbooks") return quickBooksPage(route);
  // Estimates-tracking page retired: the pipeline supersedes estimator/QBO-estimate
  // tracking, and project estimates get a purpose-built view during the project
  // flow. The page fn + endpoints/data are kept for that future buildout.
  if (hash === "#/estimates" || hash.startsWith("#/estimates")) { location.hash = "#/pipeline"; return; }
  if (hash.startsWith("#/estimating")) return estimatingPage(route);   // guided estimating tool (new)
  if (hash.startsWith("#/estimate") || hash === "#/base-quoting-metrics") return estimatePage(route);

  // placeholder pages
  return dashboardPage(route);
}

window.addEventListener("hashchange", route);
initHomeIcon();
initSandbox();   // amber banner + Practice QuickBooks on the sandbox copy; no-op on the real app
route();
