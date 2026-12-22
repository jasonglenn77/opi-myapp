"""
Permissions: the single source of truth for what each role/user can do.

Two concepts:
  * Capabilities  - named permissions (page access + actions). The backend
                    enforces these; the frontend mirrors them only to hide
                    nav/buttons (never for security).
  * Data scoping  - which projects a user may see/act on. admin/office see all;
                    a PM sees projects they're assigned to; a crew lead sees
                    projects their crew (and sub-crews) are assigned to.

Effective capabilities = role defaults, then per-user allow/deny overrides
(user_permission_overrides table).

This module must NOT import from auth.py (auth imports from here). Helpers that
need the request user take the plain user dict produced by auth.get_current_user.
"""

import os
from typing import Optional, Set, List, Dict

from sqlalchemy import text, bindparam

from .db import engine

# ---------------------------------------------------------------------------
# Capability names
# ---------------------------------------------------------------------------
# Page access (one per nav destination)
PAGE_DASHBOARD  = "page.dashboard"
PAGE_FINANCIALS = "page.financials"
PAGE_ESTIMATE   = "page.estimate"
PAGE_SCHEDULE   = "page.schedule"
PAGE_ASSIGNMENT = "page.assignment"
PAGE_TEAMS      = "page.teams"
PAGE_USERS      = "page.users"
PAGE_QUICKBOOKS = "page.quickbooks"
PAGE_CASHFLOW   = "page.cashflow"
PAGE_CREW_PORTAL = "page.crew_portal"   # crew hierarchy drill-down (parents → children → projects → foreman)
PAGE_CUSTOMERS  = "page.customers"      # customers → legacy jobs drill-down (revenue not tied to QBO Projects)
PAGE_SETTINGS   = "page.settings"       # Lookup Values + Rate Tables
PAGE_PM_PORTAL  = "page.pm_portal"      # Projects Dashboard + the job's working page
# 2026-12-22 (owner): one permission per page in the menu. Until now most pages
# hung off page.customers / page.cashflow, so a page couldn't be given or taken
# away on its own. Migration 0170 gave everyone the pages they already had.
PAGE_CONTACTS   = "page.contacts"
PAGE_CUSTOMER_PORTAL = "page.customer_portal"
PAGE_MARKETING  = "page.marketing"
PAGE_RUNNING    = "page.running"
PAGE_TRACKER    = "page.tracker"
PAGE_ISSUES     = "page.issues"
PAGE_CLOSEOUT   = "page.closeout"
PAGE_CHANGE_ORDERS = "page.change_orders"
PAGE_CREW_PAY   = "page.crew_pay"
PAGE_INVOICES   = "page.invoices"
PAGE_PAY_DATES  = "page.pay_dates"
PAGE_COST_TAGS  = "page.cost_tags"
PAGE_CASH_PLAN  = "page.cash_plan"
PAGE_ASSUMPTIONS = "page.assumptions"
PAGE_DATA_REVIEW = "page.data_review"

# Action capabilities
PROJECT_VIEW_ALL    = "project.view_all"      # see every project (vs. only assigned)
ASSIGNMENT_EDIT_ANY = "assignment.edit_any"   # edit any project's schedule items
ASSIGNMENT_EDIT_OWN = "assignment.edit_own"   # edit only your own assigned items
USERS_MANAGE        = "users.manage"          # create/edit users & permissions
TEAMS_MANAGE        = "teams.manage"          # create/edit PMs & work crews
QBO_SYNC            = "qbo.sync"              # run QuickBooks syncs
PROJECTS_ADMIN      = "projects.admin_tools"  # refresh financials, reset statuses, etc.
FINANCIAL_SIGNOFF   = "financial.signoff"     # approve/hold crew payments, sign off progress checks
JOBS_MONEY          = "jobs.money"            # contract, cost and profit figures on the project pages

# ---------------------------------------------------------------------------
# The catalog the Users and Roles screens show (2026-12-22): every permission,
# grouped like the menu, with the page or action it really opens. (key, label,
# what it does.) ADMIN_ONLY ones can't be given to a role or a person: the pages
# behind them only answer administrators, so granting them did nothing.
# ---------------------------------------------------------------------------
CATALOG = [
    ("Sales", [
        (PAGE_ESTIMATE, "Pipeline and Estimating", "The pipeline, the estimating tool and quotes."),
        (PAGE_CONTACTS, "Contacts", "Customers and their contacts."),
        (PAGE_CUSTOMER_PORTAL, "Customer Portal", "Who has portal access, and what customers see."),
    ]),
    ("Marketing", [
        (PAGE_MARKETING, "Marketing", "Marketing items and files."),
    ]),
    ("Start projects", [
        (PAGE_ASSIGNMENT, "Project Setup", "The setup steps, assignment and schedules for every job."),
        (PAGE_SCHEDULE, "Schedules", "The crew calendar and Schedule2."),
    ]),
    ("Run projects", [
        (PAGE_RUNNING, "Running Jobs", "Jobs underway: cost, progress and what needs attention."),
        (PAGE_DASHBOARD, "All Projects", "Every project and its record."),
        (PAGE_PM_PORTAL, "Projects Dashboard", "The dashboard and each job's working page."),
        (PAGE_TRACKER, "Ashley's Tracker", "The tracker and progress sheet."),
        (PAGE_ISSUES, "Issues", "What needs fixing across jobs."),
        (PAGE_CLOSEOUT, "Project Closeout", "Finished jobs and closing their books."),
        (PAGE_CHANGE_ORDERS, "Change Orders", "The change order register."),
    ]),
    ("Bill & pay", [
        (PAGE_CREW_PAY, "Crews", "Crew payments, pay runs and crew contacts."),
        (PAGE_INVOICES, "Invoices", "Invoices to send and open invoices."),
        (PAGE_PAY_DATES, "Invoice & Pay Dates", "Money in and out by date."),
        (PAGE_COST_TAGS, "Job costs to tag", "Bills not tagged to a job."),
    ]),
    ("Finance", [
        (PAGE_FINANCIALS, "Financials", "Company results, margins and bookings."),
        (PAGE_CASHFLOW, "Cash Flow", "The forecast, actuals, opening cash and overhead."),
        (PAGE_CASH_PLAN, "Cash Plan", "The owners' cash view and monthly P&L."),
        (PAGE_ASSUMPTIONS, "Assumptions", "The timing rules behind the forecast."),
    ]),
    ("Data", [
        (PAGE_DATA_REVIEW, "Data Review", "Differences between the app, QuickBooks and Drive."),
        (PAGE_QUICKBOOKS, "QuickBooks", "Connection status and the last syncs."),
        (PAGE_SETTINGS, "Lookup Values and Rate Tables", "The lists and rates behind the estimating tool."),
    ]),
    ("People & access", [
        (PAGE_USERS, "Users", "Logins and each person's permissions."),
        (USERS_MANAGE, "Feedback & Notes", "Read and answer feedback, post What's New notes."),
        (PAGE_TEAMS, "Team Management", "PMs, crews and crew codes."),
    ]),
    ("What they can do", [
        (PAGE_CUSTOMERS, "Work on project records", "Open and edit a job's estimates, schedules, crew pay, expenses, change orders and documents. Most project pages need this."),
        (PROJECT_VIEW_ALL, "See every project", "Off: only the projects they're assigned to."),
        (ASSIGNMENT_EDIT_ANY, "Edit any project's assignment", "Dates, PM and crews on every job."),
        (ASSIGNMENT_EDIT_OWN, "Edit their own projects' assignment", "Dates, PM and crews on jobs they're assigned to."),
        (JOBS_MONEY, "See money on project pages", "Contract, cost and profit on the dashboard and job pages."),
        (FINANCIAL_SIGNOFF, "Approve and sign off", "Approve or hold crew payments, sign off progress checks, close a job's books."),
        (TEAMS_MANAGE, "Edit PMs and crews", "Add and change people on Team Management."),
        (QBO_SYNC, "Run QuickBooks syncs", "Also opens the QuickBooks page. Connecting QuickBooks stays with administrators."),
        (PROJECTS_ADMIN, "Project repair tools", "Recalculate project financials and reset statuses."),
    ]),
    ("Crews", [
        (PAGE_CREW_PORTAL, "Crew Portal (staff login)", "The crew view for a login linked to a crew."),
    ]),
]
ADMIN_ONLY = {PAGE_USERS}      # Users, Roles & Permissions, 2026 Recap: administrators only

ALL_CAPABILITIES: List[str] = [c for _s, items in CATALOG for c, _l, _d in items]

# Having the first opens the second too, unless it's denied for that person:
# running a sync happens on the QuickBooks page (Shanna, 12/22).
IMPLIED = {QBO_SYNC: PAGE_QUICKBOOKS, TEAMS_MANAGE: PAGE_TEAMS}

# On the staff sandbox PMs can also try the approval steps (nothing there is real).
SANDBOX_EXTRA = {"pm": {FINANCIAL_SIGNOFF}}


def catalog() -> list:
    return [{"section": s, "items": [{"cap": c, "label": l, "about": d, "admin_only": c in ADMIN_ONLY}
                                     for c, l, d in items]} for s, items in CATALOG]

# ---------------------------------------------------------------------------
# Role defaults.
#
# Roles + their default capabilities live in the DB (`roles`, `role_capabilities`)
# so an admin can create roles and manage defaults from the Settings page. This
# dict is the SEED (used to populate the tables on first run) and the FALLBACK
# (used if the tables don't exist yet, e.g. before migration 0003). After seeding,
# the DB is the source of truth. The admin role is always forced to ALL caps and
# can't be edited or deleted — you can't lock yourself out.
#
# Note: 'user' is the office-staff tier (kept as 'user' to avoid migrating rows).
# ---------------------------------------------------------------------------
FALLBACK_ROLE_DEFAULTS: Dict[str, Set[str]] = {
    "admin": set(ALL_CAPABILITIES),

    "user": {  # office staff
        PAGE_DASHBOARD, PAGE_FINANCIALS, PAGE_ESTIMATE, PAGE_SCHEDULE,
        PAGE_ASSIGNMENT, PAGE_TEAMS, PAGE_CASHFLOW, PAGE_CUSTOMERS,
        PAGE_CONTACTS, PAGE_CUSTOMER_PORTAL, PAGE_MARKETING, PAGE_RUNNING, PAGE_TRACKER, PAGE_ISSUES,
        PAGE_CLOSEOUT, PAGE_CHANGE_ORDERS, PAGE_CREW_PAY, PAGE_INVOICES, PAGE_PAY_DATES, PAGE_COST_TAGS,
        PAGE_CASH_PLAN, PAGE_ASSUMPTIONS, PAGE_DATA_REVIEW, JOBS_MONEY,
        PROJECT_VIEW_ALL, ASSIGNMENT_EDIT_ANY, TEAMS_MANAGE, PROJECTS_ADMIN,
    },

    "pm": {  # project manager. 12/22 owner: everything in Sales, Marketing, Start and Run projects,
             # nothing in Bill & pay, Finance, Data or People & access; sees and edits every project
        PAGE_ESTIMATE, PAGE_CONTACTS, PAGE_CUSTOMER_PORTAL, PAGE_MARKETING,
        PAGE_ASSIGNMENT, PAGE_SCHEDULE,
        PAGE_RUNNING, PAGE_DASHBOARD, PAGE_PM_PORTAL, PAGE_TRACKER, PAGE_ISSUES, PAGE_CLOSEOUT, PAGE_CHANGE_ORDERS,
        PAGE_CUSTOMERS, PROJECT_VIEW_ALL, ASSIGNMENT_EDIT_ANY, JOBS_MONEY,
    },

    "crew_lead": {  # parent crew (boss): enters the portal at their subtree (children → projects → foreman)
        PAGE_CREW_PORTAL,
    },

    "crew_foreman": {  # child crew foreman: enters straight at their project's foreman view
        PAGE_CREW_PORTAL,
    },
}

# Friendly metadata for the built-in roles (label, description, is_system).
# is_system roles can't be deleted; only the admin role's caps are locked.
BUILTIN_ROLE_META = {
    "admin":        ("Administrator", "Full access to everything (locked).", True),
    "user":         ("Office staff", "Office team: projects, financials, estimates, scheduling, cash flow.", True),
    "pm":           ("Project manager", "Sales, Marketing, Start and Run projects: sees and edits every project.", True),
    "crew_lead":    ("Crew lead", "Parent-crew boss: their crew subtree in the Crew Portal.", True),
    "crew_foreman": ("Crew foreman", "Child-crew foreman: their assigned project's foreman view.", True),
}

ADMIN_ROLE = "admin"

# Short-lived cache so we don't hit the DB for role defaults on every request.
_roles_cache: Dict[str, object] = {"exp": 0.0, "defaults": None, "valid": None}
_ROLES_TTL = 10.0  # seconds


def _seed_roles_if_empty(conn) -> None:
    """Populate roles/role_capabilities from the code defaults on first run."""
    n = conn.execute(text("SELECT COUNT(*) FROM roles")).scalar()
    if n and int(n) > 0:
        return
    for name, caps in FALLBACK_ROLE_DEFAULTS.items():
        label, desc, is_sys = BUILTIN_ROLE_META.get(name, (name, None, False))
        conn.execute(
            text("INSERT INTO roles (name, label, description, is_system) VALUES (:n, :l, :d, :s)"),
            {"n": name, "l": label, "d": desc, "s": 1 if is_sys else 0},
        )
        rid = conn.execute(text("SELECT id FROM roles WHERE name = :n"), {"n": name}).scalar()
        for cap in caps:
            conn.execute(
                text("INSERT IGNORE INTO role_capabilities (role_id, capability) VALUES (:r, :c)"),
                {"r": rid, "c": cap},
            )


def get_role_defaults() -> Dict[str, Set[str]]:
    """{role_name: set(capabilities)} from the DB (seeded + cached). admin = ALL."""
    import time
    now = time.time()
    if _roles_cache["defaults"] is not None and now < float(_roles_cache["exp"]):
        return _roles_cache["defaults"]  # type: ignore[return-value]
    try:
        with engine.begin() as conn:
            _seed_roles_if_empty(conn)
            roles = conn.execute(text("SELECT id, name FROM roles")).mappings().all()
            caps = conn.execute(text("SELECT role_id, capability FROM role_capabilities")).mappings().all()
    except Exception:
        # Tables not present yet (pre-migration) — use the code fallback.
        return {k: set(v) for k, v in FALLBACK_ROLE_DEFAULTS.items()}
    by_id = {r["id"]: r["name"] for r in roles}
    out: Dict[str, Set[str]] = {r["name"]: set() for r in roles}
    for c in caps:
        nm = by_id.get(c["role_id"])
        if nm:
            out[nm].add(c["capability"])
    out[ADMIN_ROLE] = set(ALL_CAPABILITIES)  # admin always has everything
    _roles_cache.update(exp=now + _ROLES_TTL, defaults=out, valid=set(out.keys()))
    return out


def valid_roles() -> Set[str]:
    get_role_defaults()
    return set(_roles_cache["valid"]) if _roles_cache["valid"] else set(FALLBACK_ROLE_DEFAULTS.keys())  # type: ignore[arg-type]


def bump_roles_cache() -> None:
    """Invalidate the role-defaults cache (call after any role mutation)."""
    _roles_cache.update(exp=0.0, defaults=None, valid=None)


# ---------------------------------------------------------------------------
# Effective capabilities
# ---------------------------------------------------------------------------
def load_capabilities(user_id: int, role: str) -> Set[str]:
    """Role defaults (from DB), adjusted by this user's allow/deny overrides.

    Resilient to the overrides table not existing yet (pre-migration): falls
    back to role defaults.
    """
    caps = set(get_role_defaults().get((role or "").lower(), set()))
    try:
        with engine.connect() as conn:
            rows = conn.execute(text("""
                SELECT capability, effect
                FROM user_permission_overrides
                WHERE user_id = :uid
            """), {"uid": user_id}).mappings().all()
    except Exception:
        return caps  # table not migrated yet
    denied = set()
    for r in rows:
        if r["effect"] == "allow":
            caps.add(r["capability"])
        elif r["effect"] == "deny":
            caps.discard(r["capability"])
            denied.add(r["capability"])
    for have, also in IMPLIED.items():
        if have in caps and also not in denied:
            caps.add(also)
    if os.getenv("APP_MODE", "").lower() == "sandbox":
        caps |= SANDBOX_EXTRA.get((role or "").lower(), set()) - denied
    if (role or "").lower() != ADMIN_ROLE:
        caps -= ADMIN_ONLY
    return caps


def has_capability(user: dict, cap: str) -> bool:
    return cap in (user.get("capabilities") or set())


def permission_snapshot(user_id: int, role: str) -> dict:
    """For the admin UI: role defaults, raw overrides, and resulting effective set."""
    role = (role or "").lower()
    defaults = sorted(get_role_defaults().get(role, set()))
    overrides = []
    try:
        with engine.connect() as conn:
            rows = conn.execute(text("""
                SELECT capability, effect
                FROM user_permission_overrides
                WHERE user_id = :uid
                ORDER BY capability
            """), {"uid": user_id}).mappings().all()
        overrides = [dict(r) for r in rows]
    except Exception:
        overrides = []
    return {
        "role": role,
        "all_capabilities": ALL_CAPABILITIES,
        "catalog": catalog(),
        "defaults": defaults,
        "overrides": overrides,
        "effective": sorted(load_capabilities(user_id, role)),
    }


# ---------------------------------------------------------------------------
# Data scoping
# ---------------------------------------------------------------------------
def visible_project_ids(user: dict) -> Optional[Set[int]]:
    """Set of qbo_customer_id the user may see, or None meaning "all projects".

    - PROJECT_VIEW_ALL  -> None (no filtering)
    - linked PM         -> projects assigned to that PM (active assignments)
    - linked crew lead  -> projects assigned to that crew or its sub-crews
    - otherwise         -> empty set (sees nothing)
    """
    if PROJECT_VIEW_ALL in (user.get("capabilities") or set()):
        return None

    ids: Set[int] = set()
    pm_id = user.get("project_manager_id")
    crew_id = user.get("work_crew_id")

    with engine.connect() as conn:
        if pm_id:
            rows = conn.execute(text("""
                SELECT DISTINCT p.qbo_customer_id
                FROM myapp.projects p
                JOIN myapp.project_schedule_items psi
                  ON psi.project_id = p.id
                JOIN myapp.project_schedule_item_project_managers spm
                  ON spm.schedule_item_id = psi.id
                WHERE spm.project_manager_id = :pm
                  AND spm.unassigned_at IS NULL
            """), {"pm": pm_id}).scalars().all()
            ids.update(int(x) for x in rows if x is not None)

        if crew_id:
            rows = conn.execute(text("""
                SELECT DISTINCT p.qbo_customer_id
                FROM myapp.projects p
                JOIN myapp.project_schedule_items psi
                  ON psi.project_id = p.id
                JOIN myapp.project_schedule_item_work_crews swc
                  ON swc.schedule_item_id = psi.id
                JOIN myapp.work_crews wc
                  ON wc.id = swc.work_crew_id
                WHERE swc.unassigned_at IS NULL
                  AND (wc.id = :crew OR wc.parent_id = :crew)
            """), {"crew": crew_id}).scalars().all()
            ids.update(int(x) for x in rows if x is not None)

    return ids


def visible_project_qbo_ids(user: dict) -> Optional[Set[str]]:
    """Like visible_project_ids but returns QBO id strings (qbo_customers.qbo_id).

    Used by endpoints that filter on the QBO id rather than the internal
    qbo_customer_id. Returns None meaning "all projects".
    """
    internal = visible_project_ids(user)
    if internal is None:
        return None
    if not internal:
        return set()
    stmt = text("SELECT qbo_id FROM myapp.qbo_customers WHERE id IN :ids").bindparams(
        bindparam("ids", expanding=True)
    )
    with engine.connect() as conn:
        rows = conn.execute(stmt, {"ids": list(internal)}).scalars().all()
    return {str(x) for x in rows if x is not None}


def filter_visible(rows: list, user: dict, key: str = "qbo_customer_id") -> list:
    """Drop rows the user isn't allowed to see. No-op for view-all users."""
    allowed = visible_project_ids(user)
    if allowed is None:
        return rows
    out = []
    for r in rows or []:
        v = r.get(key)
        if v is not None and int(v) in allowed:
            out.append(r)
    return out


def can_edit_assignment(user: dict, qbo_customer_id) -> bool:
    """True if the user may create/edit/delete schedule items for this project."""
    caps = user.get("capabilities") or set()
    if ASSIGNMENT_EDIT_ANY in caps:
        return True
    if ASSIGNMENT_EDIT_OWN in caps:
        allowed = visible_project_ids(user)
        return allowed is None or (qbo_customer_id is not None and int(qbo_customer_id) in allowed)
    return False
