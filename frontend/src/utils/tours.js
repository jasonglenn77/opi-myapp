// Guided tours. "app" walks the whole menu; every other tour is keyed by its hash
// route ("#/setup"). tourFor(hash) picks a page's tour, including sub-routes such
// as a project's workspace (#/entity/project/123).
//
// A step: { el, title, body, optional }.
//   el        CSS selector (comma-separated: the first one on screen) or a function
//             returning an element. No el = a card in the middle of the screen.
//   body      plain text; "\n" starts a new line, lines starting "• " become a list
//   optional  skip the step when its element isn't on screen (otherwise the words
//             still show, centered: phones, missing data or no access)
//
// Each page tour opens with what the page is FOR (who uses it, where the numbers
// come from), walks the controls in the order they appear, and ends with what to
// do next and where related answers live. Keep the words in OPI's office language.

import { finTab, cashPlanTab } from "./fin-tabs.js";

const navItem = (href) => () => document.querySelector(`#sidebar a.nav-item[href="${href}"]`);
const navGroup = (href) => () => navItem(href)()?.closest(".nav-group");

export const TOURS = {
  // ───────────────────────────────────────────────────────────── the whole app
  app: {
    title: "The OPI app",
    steps: [
      { title: "Welcome to the OPI app", body: "One place for every job, from the RFQ to the last crew payment.\nEvery night it reads QuickBooks, the B151 (into the Pipeline) and the Job Schedule (into Assignments). Other Drive sheets, like crew payment schedules, PO PDFs and completion forms, are read so you can see them, but they never change the app's schedules or amounts. The menu (on the left, or More at the bottom of a phone) follows a job's life from top to bottom: sell it, set it up, run it, close it, and get paid." },
      { el: navGroup("#/pipeline"), title: "Sales: before a job is won", body: "• Pipeline: the B151. Every RFQ and quote from received to quoting, sent, won or lost.\n• Customers and Contacts: who we quote for, with their projects and history.\n• Customer Portal: a private link a customer opens to see their projects and approve change orders.\nGo here for: \"Where is quote 7766?\" or \"What have we quoted this customer?\"" },
      { el: navGroup("#/setup"), title: "Start projects: from won to ready", body: "• Project Setup: the checklist for every new job (QuickBooks project and estimate, first invoice, PM, crew, dates and schedules).\n• Assignments and Schedules: who is on which job, and when.\n• Crew Operations: crew pay coming up and jobs that still need a crew.\nGo here for: \"What's left to set up?\" or \"Who's free next week?\"" },
      { el: navItem("#/running"), title: "Running Jobs: every job under way", body: "How each job is going: how far along it is against its days, costs against plan, checkpoints and sign-offs, invoices and crew pay, its problems, and the customer and crew updates the PM owes.\nGo here for: \"How is the Amazon job going?\" or \"Which jobs are over budget?\"" },
      { el: navGroup("#/projects"), title: "Run projects: the rest", body: "• All Projects: every project. Click one to open its workspace.\n• PM Portal: the PMs' own page for their jobs, crew forms and receipts.\n• Ashley's Tracker: invoices to send, late and paid.\n• Issues: every problem the app finds, in one list.\n• Project Closeout: finished jobs until they're billed, paid, paid out and closed.\n• Change Orders: every change order from sent to invoiced." },
      { el: navGroup("#/crew-payments"), title: "Bill & pay", body: "• Contractor Payments: each crew's pay schedule against what QuickBooks shows was paid.\n• Invoices: open A/R, overdue invoices, invoice schedules to review, planned invoices behind or coming up.\n• Invoice & Pay Dates: every invoice, crew payment and planned expense across all jobs, by date. Change a date here and the job's schedule changes too.\n• Project Money: money in and out per job, by week.\nGo here for: \"What do we owe crews?\" or \"Which invoices are late?\"" },
      { el: navGroup("#/financials"), title: "Finance: the company view", body: "• Financials: the owners' page. Today (results and queues), Margins & job cost (by PM and month, cost against estimate), and the Projects ledger (every project's numbers).\n• Cash Flow and Cash Plan: the weeks ahead. Cash Plan adds won jobs not yet scheduled, the weighted pipeline and payroll, prints an owner report, and has a Monthly P&L tab.\n• Assumptions: the averages behind every date and amount." },
      { el: navGroup("#/review"), title: "Data: keeping the numbers honest", body: "• Data Review: every place OPI's sheets, QuickBooks and the app disagree, to fix or set aside.\n• QuickBooks: the connection and the nightly sync.\n• Lookup Values and Rate Tables: the numbers quoting uses." },
      { el: navGroup("#/users"), title: "People & access", body: "Users and their roles, PMs and work crews (with crew passcodes), and the feedback people send from the Help menu.", optional: true },
      { title: "Where to go when you want to know…", body: "• A quote's status → Pipeline\n• What's left to set up on a new job → Project Setup\n• Who's free, PM or crew → Schedules, or the PM and crew cards in Project Setup\n• How a running job is doing → Running Jobs\n• Invoices to send or late → Ashley's Tracker or Invoice & Pay Dates\n• What needs attention anywhere → Issues\n• What we owe crews → Contractor Payments\n• Cash for the next 13 weeks → Cash Plan\n• How profitable jobs were → Margins by PM" },
      { title: "Every job has a workspace", body: "Click a project's name almost anywhere to open its workspace. Its tabs hold that one job's overview, assignment, documents, kickoff, change orders, billing and schedules, and financials." },
      { el: "#msgBtn", title: "Messages", body: "The envelope is for writing to each other: one person, several, or everyone. A red number means something new for you.", optional: true },
      { el: "#notifBtn", title: "Alerts", body: "The bell lists changes to your jobs (dates, crew, invoice or crew pay schedules), customer answers to change orders, and replies to your feedback. Its settings choose what you're told about." },
      { el: "#helpBtn", title: "Help, any time", body: "• Tour this page: what the page is for and how to use it.\n• Tour the app: this tour.\n• Explain a control: click anything to see what it does.\n• What's new, and Send feedback (bug, idea or question). Every message is read." },
      { el: "#accountBtn", title: "Your account", body: "Change your password or sign out." },
      { el: "#mobileNav", title: "On a phone", body: "The bar at the bottom has the main pages. More opens the full menu.", optional: true },
      { title: "How a job moves through the app", body: "Pipeline (won) → Project Setup → Running Jobs → Project Closeout → done.\nThe money follows along: Ashley's Tracker and Invoice & Pay Dates for invoices, Contractor Payments for crews, Cash Plan for the whole company. Issues collects anything that's off along the way.\nOpen any page and choose Help → Tour this page to learn it." },
    ],
  },

  // ───────────────────────────────────────────────────────────── Sales
  "#/pipeline": {
    title: "Pipeline",
    steps: [
      { title: "Pipeline: every quote", body: "The B151 in the app: every RFQ and quote, from received to won or lost. Estimators and sales use it to track follow-ups; once a quote is 100% won, it shows up in Project Setup.\nIt's kept in step with the B151 sheet (every night, or Refresh from B151) and QuickBooks estimates." },
      { el: "#pMetrics", title: "The totals", body: "How much is open, quoted, won and lost for what's shown below." },
      { el: "#pFilters", title: "Stages and filters", body: "Pick a stage (Open, Received, Quoting, Sent, Won, Lost, Declined) or All. \"No customer\" lists quotes not yet tied to a QuickBooks customer.\n+ New adds an RFQ; Refresh from B151 pulls in the sheet's latest rows." },
      { el: "#pList", title: "The opportunities", body: "One row per RFQ or quote: status, last contact, quote number, estimator and dates. Click a heading to sort or filter. Expand a row for its documents and quote revisions; a won quote links to the project it became.\nWorkbook ↗ opens the quote's Quoting Metrics sheet in Drive: the B151 row's link, or, when that's empty, the workbook named after the quote number." },
      { title: "Next", body: "• A won job's setup → Project Setup\n• The people at a customer → Contacts\n• Win rate and quote totals over time → Overview" },
    ],
  },
  "#/contacts": {
    title: "Contacts",
    steps: [
      { title: "Contacts", body: "The people we deal with at each customer: who sends RFQs, who approves, who's on site. Quotes in the pipeline point to these contacts, so keep them current." },
      { el: "#cSearch", title: "Search", body: "Find a person by name, company or email." },
      { el: "#cStatusFilter", title: "Active or not", body: "Contacts who've left a company are set inactive instead of deleted, so old quotes keep their history." },
      { el: "#cAdd", title: "Add a contact", body: "Add someone new. Edit, deactivate or delete on each row." },
      { el: "#cList", title: "The list", body: "Every contact with their company, email and phone." },
    ],
  },
  "#/customer-portal": {
    title: "Customer Portal",
    steps: [
      { title: "Customer Portal", body: "Give a customer or dealer a private link to their projects: status and dates, invoices and balances, shared documents, and change orders they can approve or decline online. They never see another customer's projects or OPI's costs." },
      { el: "#cpaQ", title: "Make a link", body: "Pick the customer, who it's for and how long it works, then Create link. The link is shown once: copy it and send it (the app doesn't email yet)." },
      { el: "#cpaRoot", title: "Links already out", body: "Every link with when it was last used. Revoke stops a link working at once." },
      { el: "#cpaView", title: "View as customer", body: "See the portal exactly as that customer does, in a new tab: pick a customer, or use View as customer on a link. It's read-only (Approve/Decline is off), lasts 2 hours and doesn't touch the customer's link." },
      { title: "When a customer answers", body: "Approvals and declines show in the bell for the PM and owners, and Issues lists an approved change order until its estimate is marked Accepted in QuickBooks." },
    ],
  },

  // ───────────────────────────────────────────────────────────── Start projects
  "#/setup": {
    title: "Project Setup",
    steps: [
      { title: "Project Setup: from won to ready, and back when things change", body: "Every new job (100% won) until it's set up: QuickBooks, the PM, crew and dates, and the three schedules. A project that's already set up comes back here when something changes: its dates move, a change order comes in, the crew or the contract value changes. Only the steps that change affects reopen." },
      { el: "#suRoot .su-kpis", title: "What needs attention", body: "Back for re-review, not in QuickBooks yet, first invoices to send, jobs starting within 14 days with gaps, crew offers waiting, and schedules to review. Click a tile to show only those jobs; click it again (or the ✕ chip) to clear it." },
      { el: "#suRoot .su-bar-row .tabs", title: "To do and All active", body: "• To do: new jobs still being set up, plus every project a change sent back.\n• Back for re-review: only those.\n• Urgent: jobs with a red or amber flag.\n• All active: every live project (Setup, Ready, In progress), to edit anything in place." },
      { el: "#suB151", title: "Refresh from B151", body: "Re-reads the B151 now (it also updates every night), so a job just marked 100% Won shows up here right away. It also links won quotes to their QuickBooks projects. New QuickBooks projects arrive with the nightly QuickBooks sync." },
      { el: "#suList", title: "The list", body: "Pick a job. The chips show its status (worked out from the job: Setup, Ready, In progress), what's next and what's wrong (red first)." },
      { el: "#suDetail [data-head], #suDetail section", title: "The job at a glance", body: "Its status, Open workspace, Open in Pipeline (the pipeline record in a side panel, without leaving), the alerts, and every step in three columns. Click a step to jump to it." },
      { el: "#suDetail .su-why", title: "Why it came back", body: "When a change sends a set-up project back, this box says what changed (dates moved, a change order, a new crew, a new contract value), who changed it and when, and which steps it reopened. Click a step to open it. Date changes still waiting for a reason are listed here too." },
      { el: "#suDetail [data-pcomments]", title: "Comments", body: "Comments for everyone working the job, with who wrote them and when. Tick Alert the office to send a bell alert. Every step also has its own Comment link (the number shows how many), and Include step comments shows them all here." },
      { el: "#su-QuickBooks", title: "QuickBooks", body: "• PO: drop the PO in to upload it, or say why there isn't one yet (with the date it's expected).\n• The project and its estimate (with the app's draft to copy from). Not done yet? Say why.\n• First invoice: once sent, its number, dates, terms, amount and status, and the date the money is expected (Billing and Cash Flow follow). Not sent yet: its planned send, due and expected dates, and why it's waiting.\nA note on any of these alerts the office." },
      { el: "#su-Assignment", title: "Assignment", body: "• Dates: start, quoted end and overage days for each set of dates, Hold or Cancel, and the history. When a date moves, the app asks why and whether a change order is needed.\n• PM: who's free, then pick one or more.\n• Crew: who's free (by week on long jobs), the offer (sent from the app, or record one sent outside it with the signed copy), then the crew for each set of dates.\n• Job details: wire guidance, travel and equipment, with hints found in the PO and the estimate." },
      { el: "#su-Schedules", title: "Schedules", body: "Each step shows only its own part: the customer invoices (contract, what's paid, sent and due, the schedule, QuickBooks invoices, pending change orders), the crew payment schedule, or the expense schedule. Check it, fix any date or amount, then Mark reviewed." },
      { title: "Re-review", body: "A step a change reopened shows red with what changed (\"End 12/4 → 12/18, by Ashley\"). Check it, then press Reviewed. Everyone in the office gets a bell alert when a project comes back." },
    ],
  },
  "#/assignment": {
    title: "Assignments",
    steps: [
      { title: "Assignments has moved", body: "This page is retired. Set up and update jobs on Project Setup (To do for new and changed jobs, All active for any live job), finish them on Project Closeout, and look up a project's history on All Projects (its Assignment tab)." },
    ],
  },
  "#/schedule": {
    title: "Schedules",
    steps: [
      { title: "Schedules", body: "A month calendar of every job and crew: who is where, which jobs still need a crew, and crew time off. Use it to answer \"who's free?\" before offering a job." },
      { el: "#prevMonth, #todayBtn", title: "Move through months", body: "Prev, Today and Next, or jump to a month." },
      { el: "#toggleNeedsCrew", title: "Needs a crew", body: "Highlights jobs with dates but no crew yet." },
      { el: "#schAvailBtn", title: "Crew availability", body: "How many crews each company has free on each day of a date range." },
      { el: "#schTimeOffBtn", title: "Crew time off", body: "Add or see days a crew company or lead is off. Time off counts against availability everywhere." },
      { el: "#schedTableScroll", title: "The calendar", body: "Each row is a crew slot; bars are jobs. Click a job to edit its lines, crew and dates." },
    ],
  },
  // ───────────────────────────────────────────────────────────── Run projects
  "#/running": {
    title: "Running Jobs",
    steps: [
      { title: "Running Jobs: how every job is going", body: "Every job under way, and the ones about to start, in one place: how far along it is against its days, costs against plan, checkpoints and sign-offs (this page took over Progress Checks), invoices and crew pay, the job's problems, and the customer and crew updates the PM owes.\nThe numbers come from QuickBooks, the schedules and the app." },
      { el: "#rjRoot .su-kpis", title: "What needs attention", body: "Jobs running now and starting soon, jobs with costs off plan, sign-offs due, jobs with problems, and customer or crew updates due. Click a tile to show only those jobs." },
      { el: "#rjRoot .su-bar-row .tabs", title: "Views", body: "Running now, starting soon, past their end date, or all. Search and the PM filter sit beside them." },
      { el: "#rjList", title: "The jobs", body: "Pick a job. Its line shows the PM, how far along it is, and chips for what's off." },
      { el: "#rjDetail", title: "The job", body: "At the top: day X of Y, how much is billed, cost spent and labor paid against time, and the projected margin.\nBelow, step cards (click to open): costs against plan, the 25/50/75/100% checkpoints with sign-off, invoices and crew pay, the job's problems, and the customer and crew emails." },
      { title: "Checkpoints and sign-offs", body: "At 25, 50, 75 and 100% of the job's days the app checks whether billing, crew pay and costs kept pace. Jobs of $500,000 or more (or any switched on) need an owner to sign off or hold each checkpoint, with a note." },
      { title: "Customer and crew updates", body: "The PM's emails from OPI's templates (kickoff call, kickoff recaps, Day 1, daily updates, completion) come filled in with the job's details. \"Open in email\" starts it in your own email app (attach files there), then \"Mark sent\" records it. Daily updates start from your last one, so you only change what's new." },
      { title: "Next", body: "• When the work is done → Project Closeout\n• Problems across all jobs → Issues\n• Each crew's pay in detail → Contractor Payments" },
    ],
  },
  "#/projects": {
    title: "All Projects",
    steps: [
      { title: "All Projects", body: "Every QuickBooks project, whatever its stage. The status is worked out from the job:\n• Setup: setup steps still open (or a change reopened one).\n• Ready: set up, start date ahead.\n• In progress: between its start and last day.\n• Closing: past its last day, Closeout not finished.\n• Closed: closed out.\n• On hold and Canceled are set by a person, with a reason." },
      { el: "#phFilters", title: "Status and search", body: "Filter by status (the counts show how many) and search by name. A red Re-review chip means a change sent the job back to Project Setup." },
      { el: "#phList", title: "Projects", body: "Flags show what's off (no crew, offer waiting, invoice overdue, missing kickoff). Click a project to open its workspace." },
      { title: "The workspace", body: "A project's own page: overview, assignment, documents, kickoff, change orders, billing and schedules, and financials. Help → Tour this page there explains each tab." },
    ],
  },
  "#/entity/project": {
    title: "Project workspace",
    steps: [
      { title: "One project, everything about it", body: "This job's page: everything the app knows about it, on tabs. It's where you open a job from almost anywhere in the app." },
      { el: "#tabBar", title: "The tabs", body: "• Overview: status, dates, team and money at a glance.\n• Assignment: PM, crew, dates (quoted end, overage days, last day), job details, Hold or Cancel.\n• Documents: the job's Drive folders.\n• Kickoff & Process: the kickoff checklist.\n• Change Orders: estimates after the original.\n• Billing & Schedule: invoice, crew pay and expense schedules.\n• Financials: contract, invoiced, costs and margin." },
      { el: "#tabBody", title: "The open tab", body: "Changes save as you go and are recorded in the job's history." },
    ],
  },
  "#/pm": {
    title: "Projects dashboard",
    steps: [
      { title: "Projects dashboard", body: "Every open job in one place: what's on site, what's starting soon, what it's worth and what needs a hand. Executives see the whole business; a PM starts on their own jobs." },
      { el: "#pdbViews", title: "Underway or new", body: "Underway is the jobs on site, starting and scheduled. New & in setup is the jobs won and still being set up: how long they've waited, which setup step holds each one, and the ones starting soon that aren't ready. A job there opens in Project Setup." },
      { el: "#pdbPm", title: "Filter by PM", body: "Pick a PM, or All PMs. PMs start on My projects and can look at anyone else's jobs here." },
      { el: "#pdbKpis", title: "The numbers", body: "On site now, starting in 30 days, open contract value (billed and left to bill), and jobs that need attention. Click a tile to filter the page to it." },
      { el: "#pdbTl", title: "Timeline", body: "Each dated job, coloured by stage, with its value on the bar. The white line inside a bar is how much has been billed. Click a job to work on it." },
      { el: "#pdbAtt", title: "Needs attention", body: "Budget lines over, crew-days past the quote, overdue steps and missing daily updates, worst first. Click one to open the job." },
      { el: "#pdbCharts", title: "Charts", body: "Invoiced and won by month (Financials access), the work on each PM's plate (click a PM to filter), and the crew pay coming up." },
      { title: "Working on a job", body: "A job opens with the other jobs listed on the left, so you can move between them. Its timeline shows the five stages (get ready, pre-construction, Day 1, running, completion) with the one you're in open, and its tabs hold the job's things: Project, Customer, Crew, Money, Issues, Notes & office changes. Esc or Dashboard goes back; Alt+↑/↓ moves between jobs.\nA job still being got ready shows \"Start-up 5/8\" on its row (red when a step is late)." },
    ],
  },
  // 12/29: every project on a map (pages/project-map.js)
  "#/map": {
    title: "Project map",
    steps: [
      { title: "Project map", body: "Every project as a pin, coloured by stage. A bigger pin is a bigger contract. It opens on the jobs that are still open." },
      { el: "#pmFilters", title: "Filters", body: "Search, or filter by stage, dates on site, PM, crew, customer, state and contract value. Filters add up: pick a PM and a crew to see the jobs they share." },
      { el: "[data-ptab=jobs]", title: "The same jobs as a list", body: "Click a job to find it on the map. Tick \"Only what's on screen\" to list what you've zoomed to. Jobs whose address needs a check are at the bottom." },
      { el: "#pmSum", title: "What's showing", body: "How many jobs match and what they're worth. Each filter you've set is a chip beside it: click one to remove it." },
      { el: "#pmLeaf", title: "Pins and rings", body: "Click a pin for the job's card, then open the job or its address in Google Maps. A ring with a number is several jobs close together: click it to zoom in. Pins sit in the middle of the site's ZIP code, not on the building." },
      { title: "Share a view", body: "The filters are part of the page's address, so you can copy the link from the browser and send it to someone who can see the Projects Dashboard." },
    ],
  },
  // 12/14: one job's working page (pages/projects-dashboard.js working mode + pages/pm-startup.js)
  "#/pm/project": {
    title: "Working on a job",
    steps: [
      { title: "One job, start to finish", body: "Everything a PM needs for one job: a timeline of WHEN things happen, and tabs for WHAT you manage all job long (Project, Customer, Crew, Money, Issues, Notes & office changes). A step on the timeline opens the tab where its work lives." },
      { el: "[data-pw-tl]", title: "The timeline", body: "Five stages in order: 1 Get the job ready, 2 Pre-construction, 3 Day 1, 4 Running (the daily loop), 5 Completion. The stage you're in is open; click any stage to open or close it. Green is done, red is late." },
      { el: "[data-pw-st=ready]", title: "Get the job ready, in order", body: "When you're given a job, work down the list: 1 assigned, 2 customer kickoff call scheduled and the sheet filled, 3 review the whole job, 4 crew lead, 5 crew work days on the calendar, 6 crew kickoff call, 7 crew forms, 8 Ready to start.\nEach step shows done or not, who and when, and a button that opens the tool for it. Red means it's past due. Something that doesn't apply: mark it not needed and say why." },
      { el: "[data-pw-st=running]", title: "Running: the daily loop", body: "Every work day: the crew's Daily Update by the deadline (and any missed days), crew days to confirm, crew forms to review, the customer update, receipts, flags and change orders. Each has the button to do it." },
      { el: "#pdbFull", title: "Full screen", body: "Gives the job the whole window: the menu and the job list fold away and the work-days calendar gets bigger. The app remembers it. Esc or the same button leaves it." },
      { el: "#pwTabs", title: "The job's tabs", body: "Project (overview, documents), Customer (contacts, emails, kickoff checklist), Crew (crews and codes, the crew days calendar, forms and daily updates, crew portal view), Money, Issues, and Notes & office changes. The timeline's buttons open these." },
      { el: ".pdb-laybtn", title: "Old layout", body: "The page as it was before 12/16 (start-up card and Steps tab) is one click away for now. The same button brings you back." },
    ],
  },
  "#/tracker": {
    title: "Ashley's Tracker",
    steps: [
      { title: "Ashley's invoicing tracker", body: "Ashley's invoicing sheet, rebuilt from QuickBooks and the billing schedules: what to invoice next, what's past its send date, what's late to be paid, and retainage held. Accounting uses it every day." },
            { el: "#atBody", title: "Totals and the list", body: "The tiles count projects, what's left to bill, invoices due in 14 days, past their send date, and payments past due; click one to filter. Each row is a project with its next action. Click a project to open its billing." },
      { title: "Next", body: "• Every invoice date across jobs, editable → Invoice & Pay Dates\n• Billing problems in one list → Issues (Invoices tab)" },
    ],
  },
  "#/progress": {
    title: "Job costs to tag",
    steps: [
      { title: "Job costs to tag", body: "Costs the app knows about before QuickBooks does, and charges QuickBooks has with no job. Anything here counts toward the job right away and clears by itself when QuickBooks has it, so nothing is counted twice.\nThe 25 / 50 / 75 / 100% progress checks are on Running Jobs." },
      { el: "#prAdd", title: "Add a cost", body: "A lift booked, a hotel block, a material order: pick the job, the type and the amount. Crews and PMs add receipts with a photo from their portals." },
      { title: "Charges with no job", body: "Bills and card charges from the last 90 days that look like job costs but have no job in QuickBooks. Pick the job and it counts right away. QuickBooks isn't changed; tag it there too." },
    ],
  },
  "#/issues": {
    title: "Issues",
    steps: [
      { title: "Issues: every problem in one list", body: "Everything the app finds wrong, from every page: invoices overdue to send, change orders not billed or not re-offered to the crew, crew paid over or under schedule, costs over the estimate, unpaid bills, sign-offs due, schedule gaps, and data that disagrees.\nEach item says what's wrong, on which job, and where to fix it." },
      { el: "#isCats", title: "Areas", body: "One tab per area; the number is how many are open." },
      { el: "#isFilters", title: "Narrow it", body: "Search, a PM, or how serious. The chips under the tabs split an area by kind." },
      { el: "#isList", title: "Each issue", body: "Open takes you to the page where it's fixed. Decisions made there (fixed, ignored, noted) carry over, so the list shrinks as work gets done." },
      { el: "#isRefresh", title: "Refresh", body: "The list rebuilds every few minutes; Refresh does it now." },
    ],
  },
  "#/closeout": {
    title: "Project Closeout",
    steps: [
      { title: "Project Closeout: finished to closed", body: "Every finished job, whatever its age, until it's closed out: the final invoice, getting paid and retainage, paying the crew in full, unpaid bills, change orders, the completion form, then the Review: the 100% sign-off and a last look at the margin. Every job gets the Review, whatever its size." },
      { el: "#coRoot .su-kpis", title: "What's still open", body: "Still to bill, owed to OPI, owed to crews, forms and status, and jobs ready to close. Click a tile to show those jobs; the ✕ chip clears it." },
      { el: "#coRoot .su-bar-row .tabs", title: "Which jobs", body: "• Ended since Oct 1: the current close-out work (some jobs take about 30 days).\n• Older: open items: ended earlier with money or a change order still open.\n• Older: paperwork only: ended earlier, only paperwork gaps (no crew-pay schedule in the app, no completion form).\n• Closed: jobs already closed out, to look back or reopen." },
      { el: "#coList", title: "The queue", body: "Pick a job. The bar shows its steps done; chips say what's open." },
      { el: "#coDetail [data-fc], #coDetail", title: "Cash forecast", body: "Whether the job's plans still count in the cash forecast. A job that ended on or after Oct 1 counts until it's closed out (a final invoice still to send, crew still to pay). An older one counts only if you include it here, with a note saying why; take it out again any time. Open QuickBooks invoices and bills count either way." },
      { el: "#coDetail", title: "Step cards", body: "The job's money at the top, then its steps by Job, Money in, Money out and Review. Click a step to open what's behind it: the invoices, crew payments, unpaid bills, completion paperwork or cost by category. The next step to do opens by itself." },
      { title: "Closing out", body: "Most steps tick themselves from QuickBooks and the app. Mark the rest Not needed (with why). Owners sign off the 100% review here. Close out on the margin step closes the job; any step still open is marked Reviewed with your note." },
      { el: "#coBulk", title: "Close out many at once", body: "Owners can close out every job in the list shown (for example the older paperwork-only ones) with one note. Each job keeps the note in its history, and Closed → Undo reopens one.", optional: true },
    ],
  },
  "#/change-orders": {
    title: "Change Orders",
    steps: [
      { title: "Change Orders: every one, start to finish", body: "Every change order across all projects, followed from sent → the customer's answer → in QuickBooks → invoiced → the crew re-offered for added labor. Built from QuickBooks estimates, the app's change orders and Customer Portal answers." },
      { el: "#coRegRoot .su-kpis", title: "What's stuck", body: "Waiting on the customer, approved but not in QuickBooks, billing schedule to confirm, crew not re-offered, and not invoiced. Click a tile to filter." },
      { el: "#coRegRoot .su-bar-row", title: "Views and filters", body: "Needs action, waiting on the customer, done, or all; search, PM and how far back." },
      { el: "#corTable", title: "The list", body: "One row per change order: job, number, amount, and where it stands at each stage. Click the job to open its Change Orders tab." },
      { el: "#corCsv", title: "Export", body: "Download the list as a spreadsheet." },
    ],
  },

  // ───────────────────────────────────────────────────────────── Bill & pay
  "#/crew-payments": {
    title: "Crews",
    steps: [
      { title: "Crews", body: "Everything about crews on the open projects: who's assigned, crew offers, the crew pay schedule and what's left to pay. Nothing is edited here: \"Edit crews\" opens the job's crew step in Project Setup." },
      { el: "#cpFunnel", title: "Where every project stands", body: "Projects that need a crew → crew assigned → offer sent → offer accepted → crew pay schedule reviewed in Setup. Click a step to list the projects still missing it; click again to clear. Offers waiting: offers the crew hasn't answered, and ones the crew accepted in the portal that need the office's OK." },
      { el: "#cpMoney", title: "Money", body: "What's still to pay on each of the next four pay Fridays (click one to open it on Pay Fridays), the payments left, and the jobs paid over the estimate, paid ahead or with a crew but no pay lines." },
      { el: "#cpr .tabs", title: "Views", body: "• Projects: one row per project; open a row for its pay schedule.\n• Crews: one row per crew company; open it for its jobs and every payment by date.\n• Pay Fridays: crews down the side, every other Friday across.\n• Pay runs: who to pay each payday, to approve or hold.\n• Offers: every crew offer, when it was sent, answered or withdrawn, and by whom.\n• Checks: crew forms missing and every crew pay check." },
      { el: "#cpMain", title: "Open a job", body: "Crew pay details opens the side pane: what needs a look, each crew pay schedule beside its Drive sheet, the QuickBooks bills that paid each payment, lodging and the change log." },
    ],
  },
  "#/invoices": {
    title: "Invoices",
    steps: [
      { title: "Invoices", body: "Everything about invoices on one page: sent invoices not paid yet (open A/R) and the overdue ones, invoice schedules not reviewed in Project Setup, planned invoices behind schedule or coming up, and jobs that ended but aren't fully invoiced. Nothing is edited here: a row opens the job's invoice schedule in Project Setup." },
      { el: "#ivCounts", title: "What needs a look", body: "Each box counts one kind of problem. Click a box to list only those; click it again to clear. Red numbers need attention." },
      { el: "#ivMoney", title: "Money", body: "Open A/R by age (not due yet, 1-30, 31-60, 61-90, 90+ days past due, and retainage held): click an age to list those invoices. Then the overdue total, planned invoices behind schedule, what's planned in the next 30 days, and what's not invoiced on ended jobs." },
      { el: "#ivh .tabs", title: "Views", body: "• Needs attention: one row per job, a chip for each issue and why.\n• Open A/R: every sent invoice with a balance, most overdue first; the invoice number opens it in QuickBooks.\n• Planned invoices: the invoice schedules by week, behind schedule first.\n• By customer: totals per customer; click one to see its jobs." },
      { el: "#ivCsv", title: "Download", body: "Download the list on the tab you're looking at as a spreadsheet." },
      { el: "#ivMain", title: "Fix it in Project Setup", body: "Click a row (or Invoice schedule) to open the job's invoice schedule step in Project Setup: change dates or amounts, or mark it reviewed. Close it and this page updates." },
    ],
  },
  "#/pay-dates": {
    title: "Invoice & Pay Dates",
    steps: [
      { title: "Every money date, all jobs", body: "Every invoice to send, payment to collect, crew payment and planned expense across all projects, so nothing slips. The same rows as each project's Billing & Schedule tab." },
      { el: "#ipdTiles", title: "What's late and what's coming", body: "Invoices to send in the next 14 days, invoices overdue to send, payments late, crew pay on the next pay run, crew pay past due, and lines with no date. Click a tile to show only those; click it again to clear." },
      { el: "#ipdStrip", title: "Week by week", body: "Invoices (money in) against crew pay (money out) each week, with paydays marked. Click a week, or Overdue, late or no date, to show only it. The date range and Show past weeks are here too." },
      { el: "#ipdTb", title: "Views and filters", body: "• By job: one row per job; click it to open its lines.\n• By week: every line by week, overdue first.\nSearch, a PM, a crew, or what to show (invoices, crew pay, planned expenses)." },
      { el: "#ipdBody", title: "Read only: fix dates in Assignment & schedule", body: "Open a job to see every line. To change a date, press Assignment & schedule (or click the job name in By week): it opens the job's work dates, PM, crew and schedules, the same editors as Project Setup, with the whole schedule in view. Close it and this page updates." },
      { title: "Next", body: "• Invoicing day to day → Ashley's Tracker\n• What it does to cash → Cash Plan" },
    ],
  },
  "#/money": {
    title: "Project Money",
    steps: [
      { title: "Project Money", body: "Money out per job, week by week: crew pay and planned expenses, from the schedules the app builds. Use it to see what each job will cost and when." },
      { el: "#mnPm, #mnQ", title: "Filters", body: "A PM, or search for a job." },
      { el: "#mnRoot", title: "Views", body: "Crew and expenses together or apart, by week or by project. Click an amount to expand it into the payments and bills behind it." },
    ],
  },

  // ───────────────────────────────────────────────────────────── Finance
  "#/financials:today": {
    title: "Financials: Today",
    steps: [
      { title: "Financials", body: "The owners' money page, in four tabs: Today, Margins & job cost, the Projects ledger, and Bookings & revenue." },
      { el: "#finTabs", title: "Tabs", body: "Today is the one glance. Margins & job cost shows how finished jobs did. The Projects ledger lists every project's numbers. Bookings & revenue compares this year's sales and collections with last year's." },
      { el: "#ovResults", title: "Results", body: "Finished jobs in the last 12 months: revenue, cost, profit and margin, against the margin the estimates planned. Jobs with nothing billed or no costs yet aren't counted." },
      { el: "#ovToday", title: "Today", body: "Lowest cash ahead, new jobs to set up, invoices overdue to send, finished jobs not closed, and open problems. Each tile opens its page." },
      { el: "#ovMoney", title: "Money coming in and going out", body: "Customers past due, the next crew payday, crew pay and expenses coming due, and Data Review items. Each tile opens its page." },
    ],
  },
  "#/financials:ledger": {
    title: "Financials: Projects ledger",
    steps: [
      { title: "Projects ledger", body: "Every project's numbers in one table: contract, invoiced, open balance, estimated cost, actual cost and profit. From QuickBooks." },
      { el: "#flRoot .su-kpis", title: "Totals", body: "The totals for the projects shown. Profit so far is invoiced minus cost, so jobs still being billed pull it down." },
      { el: "#flStatus", title: "Status", body: "Each project's status from Project Setup and Closeout. Pick one to list only those." },
      { el: "#flQ", title: "Search and filters", body: "Search a project, PM or crew; pick a PM; or show only projects with an open balance. Export sends exactly what's listed to Excel." },
      { el: ".fl-t", title: "Projects", body: "Click a heading to sort. Click a project's name to open it in the Projects Dashboard; click anywhere else on the row for its cost by item and links to Project Setup, Contractor Payments, Invoice & Pay Dates and the project record." },
    ],
  },
  "#/financials:bookings": {
    title: "Financials: Bookings & revenue",
    steps: [
      { title: "Bookings & revenue", body: "Bookings are estimates accepted in QuickBooks, by accepted date. Revenue is customer payments received, by payment date. This year against last, month by month." },
      { el: "#bkYears", title: "Year and month to date", body: "Pick the years to compare. The current month is left out until you tick \"Include … so far\"." },
      { el: "#bkRoot .bkr-t", title: "Months", body: "Click any amount to list the estimates or payments behind it. A yellow \"note\" means someone explained that month; open it to read, add or edit notes." },
      { el: "#bkNoDate", title: "No accepted date", body: "Accepted estimates with no accepted date in QuickBooks aren't in any month. Click to list them; click an estimate # to see its lines." },
      { el: "#bkPastDue", title: "Past dues", body: "Open invoices past their due date, by customer, retainage included and labelled. Click a customer for its invoices; type a collections note and it's saved." },
      { el: "#bkCopy", title: "Copy for email", body: "Copies the summary, the notes and the past-due invoices, ready to paste into an email." },
    ],
  },
  "#/financials:margins": {
    title: "Financials: Margins & job cost",
    steps: [
      { title: "Margins by PM", body: "Finished jobs grouped by the month they finished and their PM: revenue, cost, profit and margin, against what the estimate planned. A job's month comes from its completion form, else its last scheduled day." },
      { el: "#mgRoot .su-kpis", title: "Totals", body: "Revenue, cost, profit and margin for the period." },
      { el: "#mgMonths, #mgPm, #mgClosed", title: "Period, PM, closed out", body: "Last 6 to 36 months, one PM or all, and optionally only jobs Closeout has signed off (their numbers are final)." },
      { el: ".mg-table", title: "PM by month", body: "Each cell: margin, revenue and job count. Red under 10%, amber under 20%. Click a cell (or a total) to list its jobs." },
      { el: "#mgExport", title: "Export", body: "Sends exactly the jobs listed to Excel. Jobs finished in the last 45 days are marked: their bills may still be coming." },
      { el: "#mgJobCost", title: "Job cost vs estimate", body: "Finished or active jobs: estimate against actual by cost type, and the jobs furthest off. Click a category for its jobs." },
    ],
  },
  "#/cashflow": {
    title: "Cash Flow",
    steps: [
      { title: "Cash Flow forecast", body: "The weeks ahead: open invoices and bills from QuickBooks, every job's invoices, contract labor and expenses, and overhead, starting from the bank balance." },
      { el: "#cfModeV2", title: "Forecast or actuals", body: "Forecast looks ahead; Actuals shows what really happened, week by week." },
      { el: "#cfOpening", title: "Opening cash", body: "Type the bank balance and the date it's as of, then Save. Do it every week: money that moved since that date isn't in the forecast." },
      { el: "#cfOverhead", title: "Overhead", body: "Change a line for good here. To change one week only, type in the grid under Recurring overhead and save." },
      { el: "#cfInfo", title: "The rules", body: "How every dollar is placed, what counts in the balance and what's only shown." },
      { el: "#cfKpis", title: "Summary", body: "The ending balance, the lowest point, and money in and out." },
      { el: "#cfGrid", title: "By week", body: "Not scheduled and Past due come first, each with a switch to count it or leave it out. Click a project to open its schedules and change a date or amount." },
    ],
  },
  "#/cashflow-plan": {
    title: "Cash Plan",
    steps: [
      { el: "#cpTabs", title: "Two views", body: "Weekly cash (this view) and the Monthly P&L: revenue, profit and the breakeven gap by month." },
      { title: "Cash Plan: the owners' cash view", body: "The cash forecast plus what's not on it yet: invoices and costs from won jobs not yet scheduled and from the weighted pipeline, payroll on its own line, and crew pay on the bi-weekly paydays." },
      { el: "#cpnKpis", title: "Where cash lands", body: "Today's balance, the lowest balance ahead and its week, and money in and out." },
      { el: "#cpnProb, #cpnWeeks", title: "What-ifs", body: "Which pipeline quotes count (by win chance), how many weeks, and the crew payday rhythm. Switch the won-jobs and pipeline lines on or off." },
      { el: "#cpnChart", title: "Balance by week", body: "The ending balance week by week." },
      { el: "#cpnGrid", title: "Lines by week", body: "Each line in and out. Point at a line's name to see how it's worked out; \"assumed\" and \"weighted\" lines are the ones not on the forecast yet." },
      { el: "#cpnPrint", title: "Owner report", body: "A clean page to print or save as PDF." },
    ],
  },
  "#/cashflow-plan:pnl": {
    title: "Cash Plan: Monthly P&L",
    steps: [
      { title: "Monthly P&L", body: "Earned revenue, gross profit, overhead and operating profit by month, from scheduled jobs and the weighted pipeline, and the revenue needed to break even. Quotes count by the same rule as the weekly Cash Plan." },
      { el: "#rfStart", title: "Range", body: "Start month and how many months." },
      { el: "#rfRoot", title: "The forecast", body: "Monthly totals, with the jobs and quotes behind them. Jobs and quotes with no usable dates are listed apart, with the reason." },
      { el: "#rfInfo", title: "How it works", body: "How each amount is placed." },
    ],
  },
  "#/assumptions": {
    title: "Assumptions",
    steps: [
      { title: "Assumptions", body: "Every average and rule the app uses to place a date or an amount: how long customers take to pay, when each expense type reaches QuickBooks, payment terms and more. Most are measured from OPI's own history." },
      { el: "#asRoot", title: "Measured values", body: "Each value shows what was measured and from how many jobs. Override replaces it with your own number; Re-measure updates them all from the latest data." },
    ],
  },

  // ───────────────────────────────────────────────────────────── Data
  "#/review": {
    title: "Data Review",
    steps: [
      { title: "Data Review", body: "Every place OPI's Google sheets, QuickBooks and the app disagree, so the numbers stay honest. Each item says what differs and which source is right. Nothing here changes data by itself: you decide." },
      { el: "#rvRoot", title: "Categories", body: "To-do first, then pipeline, schedules, documents, billing, crew payments and QuickBooks bookkeeping gaps. A tab shows only when it has something in it." },
      { el: '#rvRoot [data-cat="schedule"]', title: "Job Schedule: phases and overage days", body: "Under Schedules, every phase on Ashley's Job Schedule is checked against the app's dates:\n• Phase dates / overage days differ: the start, quoted end (the green cell) or overage days (orange days worked past it, weekends included) don't match.\n• Phase on the sheet, not in the app: no app line covers those dates.\n• Overage unclear on the sheet: no green cell, two green cells, crews going orange on different days, or days off inside the overage.\nRecent phases are corrected by the nightly import; finished ones wait for you to review." },
      { el: '#rvRoot [data-cat="payments"]', title: "Crew payment schedules", body: "The crew Payment Schedule sheets in Drive are still read every night, for reference. Where one differs from the app's crew pay schedule it's listed here; the app's schedule is never changed by the sheet." },
      { title: "Decide", body: "Mark an item Fixed or Ignore, with a note. It comes back only if the data changes again. Refresh from Google pulls the sheets now." },
      { title: "Next", body: "Problems across the business (not just data) → Issues." },
    ],
  },
  "#/quickbooks": {
    title: "QuickBooks",
    steps: [
      { title: "QuickBooks connection", body: "The link between the app and QuickBooks. Customers, projects, estimates, invoices, bills and payments sync every night." },
      { el: "#qboConnectBtn", title: "Connect", body: "Reconnect if QuickBooks asks you to sign in again." },
      { el: "#qboSyncBtn, #qboTxSyncBtn", title: "Sync now", body: "Pull customers or transactions now instead of waiting for tonight, e.g. right after creating a project." },
    ],
  },
  "#/settings/lookups": {
    title: "Lookup Values",
    steps: [
      { title: "Lookup Values", body: "The lists and values quoting uses: crew sizes, lodging, fuel costs, travel days and more." },
      { el: "#refNav", title: "Lists", body: "Pick a list." },
      { el: "#refPanel", title: "Values", body: "Edit and Save a row, or Add one. New quotes use the new values; quotes already started keep theirs." },
    ],
  },
  "#/settings/rates": {
    title: "Rate Tables",
    steps: [
      { title: "Rate Tables", body: "Install rates by product (racking, mezzanines, wire deck…) and rental rates, used to price quotes." },
      { el: "#refNav", title: "Tables", body: "Pick a product group." },
      { el: "#refPanel", title: "Rates", body: "Edit and Save. New quotes use the new rates." },
    ],
  },

  // ───────────────────────────────────────────────────────────── People & access
  "#/users": {
    title: "Users",
    steps: [
      { title: "Users", body: "Everyone who signs in, their role and their access." },
      { el: "#newUserBtn", title: "Add someone", body: "Create a user, then Invite sends them a link to set their password." },
      { el: "#pageBody table", title: "Each user", body: "Role, active or not, Reset password, and Permissions for anything beyond the role." },
      { el: "#auditLogBtn", title: "Activity log", body: "Who changed what, and when." },
    ],
  },
  "#/messages": {
    title: "Messages",
    steps: [
      { title: "Messages", body: "Write to anyone who signs in to the app. Only the people in a conversation can open it. Attach a project and it's also kept in that job's Notes & office changes." },
      { el: "#msgNew", title: "New message", body: "Pick one person, several, or everyone. Attach a project and they can open it from the message." },
      { el: "#msgTabs", title: "Inbox and Sent", body: "Bold with a green dot means you haven't read it." },
      { el: "#msgView", title: "Replies", body: "A reply goes to everyone in the conversation. A reply to a message sent to everyone goes only to the person who sent it." },
    ],
  },
  "#/help-admin": {
    title: "Feedback & Notes",
    steps: [
      { title: "Feedback & Notes", body: "What people send from Help → Send feedback, and the What's New notes they see after an update." },
      { el: "#haRoot .tabs", title: "Feedback, notes, tours", body: "Answer feedback (they see the reply under My feedback and in the bell); write and publish What's New notes; see who has taken which tour." },
      { el: "#haBody", title: "The list", body: "Open, answered and closed feedback, or the notes. Drafts aren't shown to anyone until published." },
    ],
  },
  "#/help-mine": {
    title: "My feedback",
    steps: [
      { title: "My feedback", body: "Everything you've sent from Help → Send feedback, and the answers." },
      { el: "#hmNew", title: "Send feedback", body: "A bug, an idea or a question. The page you're on is attached." },
    ],
  },
  "#/teams": {
    title: "Team Management",
    steps: [
      { title: "Team Management", body: "The project managers and work crews the app assigns to jobs." },
      { el: "#teamsPmPanel", title: "PMs and crews", body: "• Project Managers: add, enable or disable, and link a PM to a user so they see My work.\n• Work Crews: each crew company with its boss, capacity and leads, and the passcodes crews use for the crew portal." },
    ],
  },
  "#/settings": {
    title: "Roles & Permissions",
    steps: [
      { title: "Roles & Permissions", body: "What each role can see and do: which pages it opens and which actions (like signing off) it allows." },
      { el: "#setBody", title: "Roles", body: "Tick what a role can do and Save. New role adds one." },
    ],
  },
  "#/crew": {
    title: "Crew Portal",
    steps: [
      { title: "Crew Portal", body: "The crews' view of the business: each crew company, its leads and jobs, and what it has earned." },
      { el: "#pageBody .card", title: "Crews", body: "Click a crew to see its jobs and pay." },
    ],
  },
};

// The project workspace has its id in the route; tours are matched by prefix.
export function tourFor(hash) {
  const h = (hash || "").split("?")[0];
  if (h === "#/financials") { const k = `#/financials:${finTab(hash)}`; return TOURS[k] ? k : null; }
  if (h === "#/cashflow-plan" && cashPlanTab(hash) === "pnl") return "#/cashflow-plan:pnl";
  if (TOURS[h]) return h;
  if (h.startsWith("#/entity/project/")) return "#/entity/project";
  if (h.startsWith("#/pm/project/")) return "#/pm/project";
  return null;
}
