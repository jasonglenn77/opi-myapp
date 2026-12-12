# Closeout rebuild + Projects dashboard consolidation: inventory (2026-12-11)

Closeout mock: https://claude.ai/artifact/UUX7yJmN8YydZoNJ7v1McP (awaiting owner review)

## Closeout today (closeout/routes.py, pages/closeout.js)
- Jobs enter automatically: routes.py:105 `finished = st == "completed" or (end < today) or entity in pm_done`;
  line status set to completed by date in projects/lifecycle.py:121-133 (sync_line_status).
- Steps: marked_complete, completion_form, change_orders, final_invoice, paid, retainage, crew_paid, expenses, signoff, margin.
- Bulk close (routes.py:620) has no guard for money still planned.
- Gaps vs data the app has: receipts (table `receipts`, receipts/routes.py, matching.py) not checked; crew pay uses old
  snapshot not crewlines; expense check vs estimate not the expense schedule; PM completion items
  (pm/workdays.py complete_missing, lifecycle.py off_rent/completion_email/marketing_videos) unused; no marketing check
  (marketing_items job_ref is free text); no customer-share check (documents.customer_share, custportal/sharing.py);
  no comments; old step-card layout with prompt()/confirm().
- Reusable: utils/stepcards.js, utils/schedule-panel.js (head tiles, needs), utils/ui.js kpis/chip; Setup's compact
  section code lives inside setup.js (renderDetailNew :667, grpHtml :819, comments :1549) and would need extracting.

## Projects dashboard (#/pm, pages/projects-dashboard.js, pm/dashboard.py) vs old pages
- Dashboard shows open jobs only: pm/routes.py:143-146 drops completed/canceled; lifecycle.py:700-703 drops stage done;
  dashboard.py:73 drops "1000 -"; JOIN projects p drops QBO projects without a projects row.
- All Projects (#/projects, projects-hub.js) extras: lifecycle status filter + counts, sortable table, per-column filters,
  Created/quote#/files, Outstanding breakdown, actual profit, crew offer/mismatch/A/R-days flags, row expand cards.
- Running Jobs (#/running, running.js) extras: 25/50/75/100% checkpoints + sign-off (only place for 25-75%), cost vs plan
  by bucket, projected margin, Issues problems per job, Past end date view, Drive folder, quick view.
- Bug: dashboard "Project record" link `#/entity/${id}` missing `project/` (projects-dashboard.js:487).
- "Use the old view" lives in setup.js (:445, :1278, oldView opt) + schedule-panel.js:434/452/1424 + setup-overlay.js:72;
  PM timeline links setup.js:2455/2459.
- Inbound links to repoint: #/projects (index.html:110/233/320, app.js:59/93/252/277/318, entity-detail.js:63/83,
  help/notify.py:71, tours.js), #/running (issues/routes.py:205/213), #/issues (today.js:32, pm/routes.py:548),
  #/cashflow-plan (fin-tabs.js:31), #/assumptions (billing.js:55-73, cashflow.js:86, money.js:211, overview.js:197),
  #/review (cashflow.js:1122, overview.js:310, sandbox.js:47, issues/routes.py:116); What's New migrations 0097/0101/0103/0116/0126/0127/0129.
- Cash Plan (cashflow/plan.py) has things Cash Flow lacks: won-unscheduled + weighted pipeline lines, payroll line,
  crew paydays, balance chart, owner print report, Monthly P&L tab -> must move into Cash Flow first.
- Permissions: office "user" role has page.dashboard but not page.pm_portal (permissions.py:76-80) - check live roles.
