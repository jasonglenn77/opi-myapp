# PM workspace map (12/16 reorganisation)

Owner feedback 12/16: the job page (#/pm/project/<id>) had "Get the job ready" (start-up steps)
above a "Steps" tab (PM Lifecycle) whose cards overlapped, so it read as two checklists.

New layout (default), `frontend/src/pages/pm-workspace.js`, mounted by the Projects dashboard's
working mode (`pages/projects-dashboard.js`):

- **A. Timeline (when things happen):** 1 Get the job ready, 2 Pre-construction, 3 Day 1,
  4 Running, 5 Completion. The stage you're in is open (plus a late start-up); any stage opens on click.
- **B. Tabs (what you manage all job long):** Project (Overview, Documents, Drawings), Customer
  (Contacts, Emails, Kickoff checklist), Crew (Crews and codes, Crew days, Forms and daily updates,
  Kickoff checklist, Crew contacts), Money (Budget vs spent, Billing and spend, Receipts), Issues,
  Notes & office changes.
- Rule: a timeline step holds no copy of a form. It shows done / not done and opens the tab where
  the work lives.
- **Old layout:** the "Old layout" button in the job header, or `#/pm/project/<id>?layout=old`
  (stored in localStorage `opi_pm_layout`). "New layout" or `?layout=new` switches back. Hide before you remove.
- **Backend:** no new endpoints and no new writes. The page uses the same GET/POST calls as before
  (`/pm/project/<id>/startup`, `/lifecycle`, `/step`, `/email/<kind>`, `/complete`, `/flags`,
  `/changes`, `/workdays`, `/job`, `/crew-leads`, `/documents/...`, `/forms/...`, `/jobtrack/job/<id>`,
  `/closeout/job/<id>/ready`).

How each step was checked: Playwright as admin (jobs 1984 running, 1953 Day 1, 2101 not started with
a PM, 1986 finished) and as Leonardo (PM) on 1953. Screens are 1440x900 and 390x844. There were no JS
errors and no 4xx/5xx responses. The only 404 is the existing favicon.

## Built features: where they were, where they are now

| # | Feature | Where it was | Where it is now | Verified (how) |
|---|---|---|---|---|
| 1 | Start-up steps 1-8 (assigned → customer call → review → crew lead → work days → crew call → forms → Ready to start) | "Get the job ready" card above the tabs | Timeline › 1 Get the job ready (same component, `mountPmStartup` embed mode) | Rendered on 2101/1953. Clicked the review tick then untick, and the state changed both times |
| 2 | Start-up: call date/time for the customer and crew calls, "Not needed" with a note, Undo | Start-up card | Timeline › 1 (steps 2 and 6) | Rendered on 2101. The handlers are the same code as before |
| 3 | "Ready to start" gate (disabled until 1-7 are done or marked not needed) | Start-up card | Timeline › 1, step 8 | Rendered disabled on 2101 with its list of open steps |
| 4 | pm.assigned bell: who was alerted, opened, last login | Start-up step 1 | Timeline › 1, step 1 | Rendered on 2101 ("alert in the bell 12/03/26, not opened yet") |
| 5 | Step tools that open the job's tabs (Work days, Checklists, Forms, Crew tab, Contacts, review "Open" links incl. BOM folder) | Start-up buttons → old tab names | The same buttons, routed to the new tabs (`route()` in pm-workspace.js) | Clicked: Open Work days → Crew › Crew days; Crew Kickoff Checklist → Crew › Kickoff checklist; BOM Open → Project › Documents (folder) |
| 6 | Steps list (Lifecycle, 23 steps over 6 stages) | Steps tab (one stage at a time) | Timeline: steps linked to a start-up step sit inside it (setup_ready, crew_offer, kickoff_email, checklist_sent, cost_findings, precall_planning, crew_setup, crew_kickoff, crew_email). The other steps are in stages 2, 3 and 5. customer_kickoff, workdays_set and forms_set share the same evidence as start-up steps 2, 5 and 7, so those steps stand for them | Rendered on all four jobs. Every key is placed, and a key added later falls into its stage |
| 7 | Step actions: Mark done / Not needed (note) / Reopen | Steps tab | Timeline rows | Clicked text_threads: Mark done → Done, then Reopen → open |
| 8 | Email composer (Leo's templates, main contacts, add contact inline, mailto, Copy, Mark as sent → project_comms + .eml to 7 Notes, customer-portal link warning) | Steps tab rows + start-up "Email the customer" | Timeline rows ("Write email"), Running › "Write customer update", Customer › Emails (every template + log) | Opened from stage 1 (subject filled: "Kickoff Call: HarperCollins…"). Closed without saving |
| 9 | Kickoff checklist PDF | Steps rows | Timeline rows (recap email, crew boss email) | Button rendered. Same `openChecklistPdf` |
| 10 | Customer / Crew Kickoff Checklists (fill, held date, shared items) | Checklists tab | Customer › Kickoff checklist, Crew › Kickoff checklist | Both loaded on 2101 |
| 11 | Kickoff review: findings that cost money and open items | Steps › Pre-construction | Issues › "Kickoff checklists" (cost findings, the cost_findings step, open items per checklist). Pre-construction rows "Materials and equipment" and "Site access and safety" read the same answers | Seeded test answers on 2101 (then removed): rows showed "3 of 6 answered", "To confirm: Lockbox: TBD", cost items. Issues listed 3 findings + open items |
| 12 | Upload boxes (before photos + BOLs, completion form + photos): drag-drop, file list, thumbnails, customer-portal share chip, viewer, "open the folder" | Steps › Day 1 / Completion | Timeline › 3 Day 1 and 5 Completion | Rendered on 1953 (empty) and 1986 (12 files, share chips, Open folder). Upload not exercised: dev uploads go to the prod bucket |
| 13 | Job card: PM, crews, day count (Leo #1), travel, overage, wire guidance, equipment, office notes, "crew line has no lead" prompt | Steps tab › Job card (details) | Project › Overview | Rendered on 1984/2101/1986 |
| 14 | Schedule card (ranges, crew-days quoted/planned/used/ahead, Job Schedule check) | Steps tab › Job card | Project › Overview | Rendered |
| 15 | Money card: contract, invoiced, owed, budget lines (Leo's labor/travel/materials/equipment) | Steps tab › Job card | Money › Budget vs spent | Rendered on 2101 |
| 16 | Change orders (status, invoiced, work dates) | Steps tab › Money card | Issues › Change orders. Also Project › Overview › Scope (all estimates) and the Running tile | Rendered on 1986 (2 change orders) |
| 17 | Progress card (steps done/overdue, forms to review, receipts, emails sent) | Steps tab › Job card | Header "Job steps" meter, Running tiles, tab badges, Customer › Emails log | Rendered |
| 18 | Emails recorded on the job | Steps tab › Emails | Customer › Emails (list) + Notes log (Emails filter) | Rendered (none recorded locally) |
| 19 | Changes from the office (dates with reasons, crews, PM, schedules, setup; last 60 days) | Steps tab › Office changes | Notes & office changes (one log with notes, flags, emails; filter chips) | 1986: 15 office changes listed |
| 20 | Project Setup readiness: "Setup not finished" / "re-checking" banners, setup steps + flags | Steps tab banners + side card "Project Setup" | Timeline banners (re-check links to Notes), stage 1 sub-row "Project Setup finished by the office", Notes › Project Setup card | 2101: warn banner. 1986: re-check banner + Notes card (10 of 11, 2 flags) |
| 21 | Mark complete (completion check modal) / Reopen; marked-complete banner | Steps › Completion | Timeline › 5 Completion (+ banner with Reopen) | 1986: modal opened listing what's still open, then cancelled |
| 22 | Ready for closeout (checklist, sent-back, take back) | Box above the tabs | Timeline › 5 Completion | 1986: "Work finished? … Ready for closeout…" rendered |
| 23 | Work days: Management setup (weekends switch, days off), confirm each day worked / not (reason), day sheet with that day's crew forms + per-day form switches, notes, "Work days and forms are set" | Work days tab | Crew › Crew days (same `mountPmSchedule`) | Loaded on 2101. Opened from a start-up button |
| 24 | Crew forms: submissions review (Daily Updates, photos, videos, drawings, checklists, signatures), form settings (cadence, weekdays, skip days, custom questions), review badge | Forms tab | Crew › Forms and daily updates. The badge is on the Crew tab and the sub-tab | Loaded on 2101. Badge code listens to `pm-form-reviewed` as before |
| 25 | Crew tab: crew leads, crew codes (lead / boss passcodes), copy invite / link, **Open crew view (#/field?p=…&pmview=1)** | Crew tab | Crew › Crews and codes. "Crew portal view" link also in Running › Crew forms tile and Project › Overview | As Leonardo: Open crew view → #/field?p=1953&pmview=1 (PM view banner, job). Back to PM Portal → #/pm/project/1953 |
| 26 | Contacts: main-contact stars, site / customer contacts, crew boss / lead phone + email | Contacts tab | Customer › Contacts. Crew › Crew contacts is the same panel with crews first | Loaded on 2101 |
| 27 | Documents tree (drag-drop, viewer, share) | Documents tab | Project › Documents, Project › Drawings (opens 2 Drawings and Calcs) | Loaded on 2101 |
| 28 | Money: Billing and spend (read-only financials), Receipts (add, reconcile, charge-back flag) | Money tab | Money › Billing and spend, Money › Receipts | Both loaded on 2101 |
| 29 | Side column: Today chips | Right column | Timeline › 4 Running (tiles + today's Daily Update chip in the stage header) | 1984 |
| 30 | Side column: Job cost card (estimate vs spent per category, /jobtrack) | Right column | Money › Budget vs spent | Loaded on 2101 |
| 31 | Side column: Elsewhere in the app (Project Setup, Crew pay, Schedule2, Project record) | Right column | Project › Overview › Elsewhere (+ Crew portal view, BOM, Drawings) | Rendered |
| 32 | Flags / Ask for help: raise, bell to office + PMs, open-flag box with Resolve, resolved history | Header button + box under the header | Header button (unchanged), Running tile, Issues tab (open + history + Resolve). One-line alert under the header links to Issues | As Leonardo on 1953: raised, alert line + Issues badge 1, resolved from Issues → history. Test flag deleted afterwards |
| 33 | Red-flag crew forms | Forms queue / Today chips | Issues › Red flags from the crew + Issues badge + Running tile | Rendered (none locally) |
| 34 | Crew-days and spend meters | Steps summary / header | Header meters (unchanged) + Running stage meters | 1984 |
| 35 | Daily deadline 7 PM Sun–Thu + reminders 6:30 PM / 9 PM / 7 AM (pm/reminders.py) | Backend + "due by 7 PM" chips | Unchanged backend. Running tile shows "due by 7 PM" / "No Daily Update by 7 PM" | Rendered on 1984 |
| 36 | Header: name, chips (start-up n/8, setup), meters, dates bar, Full screen (opi_pm_full), Prev / Next, Esc, Alt+↑/↓, job rail | Working mode | Unchanged (+ Old layout button) | Full screen on 2101: two columns (timeline 440px + tabs). Esc leaves |
| 37 | Projects dashboard (#/pm): start-up chip, timeline, PM filter, "New & in setup", All projects, attention items opening a job tab | Dashboard | Unchanged. The "forms to review" item opens Crew › Forms (route map) | Smoke #/pm loaded, no errors |
| 38 | Kickoff / daily surfacing on All Projects (pm_summary), PM Daily Update reminders, pm.assigned bell | Backend | Unchanged | Not touched |
| 39 | Help tour for the job page | utils/tours.js | Updated to the timeline, tabs and Old layout button | Text only |
| 40 | Old layout | Was the only layout | "Old layout" button / `?layout=old` | Toggled both ways, then `?layout=old` → old layout (hash cleaned) and `?layout=new` → new |

Summary: 40 rows, all built features kept and checked. Nothing was dropped.

## Not built yet (where each would go)

| Item (source) | Where it would go |
|---|---|
| % complete by area (Leo) | Timeline › Running (a progress tile) and Project › Overview |
| BOM vs BOL check (Leo) | Timeline › Pre-construction "Materials and equipment" row. BOLs are already uploaded on Day 1 |
| Housing / travel confirmed by the PM | Pre-construction "Housing and travel" row (read-only from Project Setup today; a PM tick needs a step key) |
| Customer reminder before the start, separate from "start date and delivery confirmed" | Pre-construction (today the start_confirm email covers it) |
| Punch list | Timeline › Completion |
| Procedures library with print (Leo) | Project tab (a Procedures sub-view) |
| Change-order tracker beyond the QuickBooks estimates (Leo) | Issues › Change orders |
| Gear, equipment and propane requests (Leo) | Issues (a request list) and Pre-construction |
| Receipt OCR (Leo) | Money › Receipts |
| "Buffer dollars" budget line (Leo, source unknown) | Money › Budget vs spent |
| Free-text PM notes (no generic notes table today) | Notes & office changes (the log is read-only now: step / crew-day / flag notes, office changes, emails) |
| Customer and crew text threads (SMS provider needed) | Customer › Emails, Crew |
| Sending email from the app (needs a mailbox) | The composer (today: open in Outlook + Mark as sent) |
| Company stats / calendar / B151 on the PM home (Leo) | Projects dashboard (#/pm) |
| Boss view of offers / pay | Crew portal (#/field), outside this page |
| Marketing video submission with the safety form | Timeline › Completion ("Marketing videos filed" step exists) |

## Follow-ups worth doing in the backend later
- `precall_planning` (Steps list) and the start-up "Project reviewed" ticks mean the same thing. The
  Steps row still shows inside step 3, so the dashboard's next-step nag can be cleared. Deriving one
  from the other would remove the last visible overlap.
- `crew_setup` overlaps start-up step 4 in the same way (shown inside it).
- The kickoff panel's back button still reads "Back to lifecycle" (kickoff.js is shared with the office
  record page).
