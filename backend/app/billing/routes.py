"""
Billing & Schedule bundle (Projects hub Phase 3a).

One read-only endpoint that turns a project into its full cash picture:

  * AUTO-GENERATES the three schedules from the estimate baseline + assignment
    dates the first time (invoices 35/35/30 net-30, crew bi-weekly in arrears,
    expenses per estimate cost category) — so schedules exist "within the
    project" without a manual click. Never overwrites: it only creates a
    schedule that has zero rows, so hand-edits made via the per-panel endpoints
    survive.
  * BURNS DOWN each schedule against QuickBooks actuals so every line carries a
    confidence tier:
        realized   — paid/received (already in the bank balance)
        committed  — a real QBO invoice/bill, still open (A/R, A/P)
        scheduled  — from the app schedule (estimate + assignment dates)
        estimated  — allocated, not yet dated/matched
  * Rolls up the anatomy KPIs (contract / collected / open A/R / unbilled /
    crew left / expenses left) the cash-flow forecast aggregates.

The existing /api/invoices, /api/payments, /api/expenses endpoints stay the
source of truth for editing individual lines; this bundle composes them for the
tab + auto-seeds. Gated by page.customers.
"""
import json
import re
from datetime import date, timedelta
from math import ceil

from typing import Optional
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import text, bindparam

from app.db import engine
from app.auth import get_current_user
from app.audit import record_audit
from app.permissions import ADMIN_ROLE, has_capability, PAGE_CUSTOMERS

from app.invoices.routes import DEFAULT_TERMS, _project_ctx
from app.expenses.routes import CATEGORIES, _estimate_costs_by_category, _expense_category
from app.payments.routes import (
    _project_meta, _crew_options, _crew_vendor, _qbo_payments,
    _even_split, _converted_estimates_with_labor, _load_schedules,
)
from app.projects.routes import _operational_status, _latest_status
from app.offers.routes import _offer_rows, _estimate_suggestions
from app.billing.align import align_project, record_alignment
from app.billing.retainage import is_retainage, held as retainage_held, release_dates as retainage_release

from app.crewpay.service import refresh_after_write

# 12/11: every write here refreshes the crew pay snapshot (Contractor Payments)
router = APIRouter(prefix="/api/billing", tags=["billing"], dependencies=[Depends(refresh_after_write)])

EPS = 0.5  # dollars of slop when tiering against QBO totals


def _require(user):
    if not has_capability(user, PAGE_CUSTOMERS):
        raise HTTPException(status_code=403, detail="Insufficient permissions")


def _pd(s):
    if not s:
        return None
    try:
        return date.fromisoformat(str(s)[:10])
    except ValueError:
        return None


def _iso_d(d):
    return d.isoformat() if d else None


def _weekly_split(total, start, end):
    """Total estimated expenses spread evenly across the weeks in the project
    window (last week carries the rounding). The expense cash-out schedule."""
    if not start or not end or end < start or total <= 0:
        return []
    days = (end - start).days
    num = max(1, ceil(days / 7)) if days > 0 else 1
    base = round(total / num, 2)
    out = []
    for i in range(1, num + 1):
        amt = base if i < num else round(total - base * (num - 1), 2)
        out.append({"seq": i, "week_of": str(start + timedelta(days=7 * (i - 1))), "amount": amt})
    return out


def _weekly_remaining_split(estimated, paid, start, end):
    """Forward-looking weekly cash-out: only what's LEFT to pay (estimated minus
    what's already been paid), spread across the weeks that haven't happened yet
    (from today, or the project start if it hasn't started). Keeps the cash-flow
    forecast accurate as bills come in — paid amounts drop out of the schedule."""
    remaining = round(max(0.0, float(estimated or 0) - float(paid or 0)), 2)
    if remaining <= 0 or not start or not end or end < start:
        return []
    today = date.today()
    span_start = start if today < start else (end if today > end else today)
    days = (end - span_start).days
    num = max(1, ceil(days / 7)) if days > 0 else 1
    base = round(remaining / num, 2)
    out = []
    for i in range(1, num + 1):
        amt = base if i < num else round(remaining - base * (num - 1), 2)
        out.append({"seq": i, "week_of": str(span_start + timedelta(days=7 * (i - 1))), "amount": amt})
    return out


# ---------------------------------------------------------------------------
# Project default invoice terms (migration 0058). Stored per project in
# project_billing_terms — its own table (not on project_invoice_schedules)
# because schedules are per-estimate and get deleted/recreated by the
# refresh/rebuild flows, which would lose the choice. No row / NULL fields
# = the built-in 35/35/30 net-30.
# ---------------------------------------------------------------------------
DEFAULT_PERCENTS = [35.0, 35.0, 30.0]
DEFAULT_NET_DAYS = 30
MAX_TERM_PARTS = 6


def _parse_percents(s):
    """'35,35,30' -> [35.0, 35.0, 30.0], or None if invalid: 1-6 parts, each
    > 0, summing to 100 (±0.1)."""
    try:
        parts = [round(float(p), 2) for p in str(s).split(",") if str(p).strip() != ""]
    except (TypeError, ValueError):
        return None
    if not parts or len(parts) > MAX_TERM_PARTS:
        return None
    if any(p <= 0 for p in parts):
        return None
    if abs(sum(parts) - 100.0) > 0.1:
        return None
    return parts


def _project_terms(conn, entity_id):
    """The project's saved default terms, else the built-in 35/35/30 net-30."""
    row = conn.execute(text(
        "SELECT terms_percents, terms_net_days FROM project_billing_terms WHERE entity_id = :e"),
        {"e": entity_id}).mappings().first()
    percents = _parse_percents(row["terms_percents"]) if row and row["terms_percents"] else None
    net_days = int(row["terms_net_days"]) if row and row["terms_net_days"] is not None else None
    return {
        "percents": percents or list(DEFAULT_PERCENTS),
        "net_days": net_days if net_days is not None else DEFAULT_NET_DAYS,
        "custom": bool(percents or net_days is not None),
    }


def _fmt_pct(p):
    return str(int(p)) if float(p) == int(p) else str(round(float(p), 2))


def _terms_label(percents, net_days):
    return " / ".join(_fmt_pct(p) for p in percents) + f" · net-{net_days}"


def _terms_lines(percents):
    """Milestone blueprint for a percent split: (seq, label, pct, date-key).
    First line bills at PO, last at completion, middles at start — mirroring
    DEFAULT_TERMS semantics for any number of parts."""
    n = len(percents)
    out = []
    for i, p in enumerate(percents):
        if n == 1:   # small jobs / change orders: billed once, at completion (0087)
            out.append((1, "Payment in full (at completion)", p, "end"))
        elif i == 0:
            out.append((1, "Deposit (at PO)", p, "po"))
        elif i == n - 1:
            out.append((n, "Final (at completion)", p, "end"))
        else:
            label = "Mobilization (at start)" if (n == 3 and i == 1) else f"Progress {i} (at start)"
            out.append((i + 1, label, p, "start"))
    return out


# ---------------------------------------------------------------------------
# Project context: name, dates, contract value, books-closed
# ---------------------------------------------------------------------------
def _canonical_status(conn, entity_id):
    """The Billing tab shows the SAME status as the Projects hub / Assignment: the
    project's final assignment-row status (NOT a derived operational status). A
    project can have dates + a paid deposit yet still be 'not started' / 'pending'
    — the office's status is the source of truth."""
    return _latest_status(conn, entity_id)


# ---------------------------------------------------------------------------
# Auto-generation (create-if-missing; never overwrites existing rows)
# ---------------------------------------------------------------------------
def _ensure_invoice_schedule(conn, entity_id, ctx):
    sid = conn.execute(text("SELECT id FROM project_invoice_schedules WHERE entity_id = :e"),
                       {"e": entity_id}).scalar()
    if sid:
        return
    contract = float(ctx.get("contract_value") or 0)
    start, end = _pd(ctx.get("start_date")), _pd(ctx.get("job_end"))
    if contract <= 0:
        return  # no baseline yet -> nothing to schedule
    net_days = 30
    terms = f"35% at PO / 35% at start / 30% at end, net-{net_days}"
    date_for = {"po": start, "start": start, "end": end}
    sid = conn.execute(text("""
        INSERT INTO project_invoice_schedules (entity_id, contract_value, terms_note, net_days)
        VALUES (:e, :c, :t, :n)
    """), {"e": entity_id, "c": contract, "t": terms, "n": net_days}).lastrowid
    n, acc = len(DEFAULT_TERMS), 0.0
    for idx, (seq, label, pct, key) in enumerate(DEFAULT_TERMS):
        amt = round(contract * pct / 100.0, 2) if idx < n - 1 else round(contract - acc, 2)
        if idx < n - 1:
            acc += amt
        inv_d = date_for.get(key)
        due_d = (inv_d + timedelta(days=net_days)) if inv_d else None
        conn.execute(text("""
            INSERT INTO project_invoice_milestones
              (schedule_id, seq, label, pct, invoice_date, due_date, amount, status, note)
            VALUES (:s, :seq, :l, :p, :iv, :du, :a, 'pending', NULL)
        """), {"s": sid, "seq": seq, "l": label, "p": pct, "iv": inv_d, "du": due_d, "a": amt})


def _ensure_crew_schedules(conn, entity_id, ctx, meta, only_estimate=None):
    win = _est_windows(conn, entity_id, ctx, strict=True)
    # crew per estimate comes from the estimate's billing header (rollup key); the
    # per-estimate schedules are grouped by crew in the rollup view. 2026-12-03
    # (#24): no project-default crew here, so an estimate left without a crew
    # ("don't know who yet") doesn't get one through its schedule.
    for e in _estimates_for_billing(conn, entity_id):
        if e["status"] != "accepted" or e["labor"] <= 0:
            continue
        if only_estimate is not None and str(e["qbo_id"]) != str(only_estimate):
            continue
        crew_id = e["crew_id"]
        exists = conn.execute(text(
            "SELECT id FROM project_payment_schedules WHERE entity_id=:e AND estimate_qbo_id=:eq"),
            {"e": entity_id, "eq": e["qbo_id"]}).scalar()
        if exists:
            continue
        start, end = win(e["qbo_id"])
        if not start or not end or end < start:
            continue  # no dates for this estimate yet -> nothing to place
        lead = 7
        rows = _crew_plan(float(e["labor"] or 0), start, end, _pd(e.get("accepted_date")) or _pd(e.get("txn_date")), lead)
        sid = conn.execute(text("""
            INSERT INTO project_payment_schedules
              (entity_id, estimate_qbo_id, estimate_doc_number, crew_id, contract_labor,
               start_date, end_date, invoice_lead_days, dates_confirmed)
            VALUES (:e,:eq,:dn,:c,:cl,:s,:en,:l,0)
        """), {"e": entity_id, "eq": e["qbo_id"], "dn": e["doc_number"], "c": crew_id,
               "cl": e["labor"], "s": start, "en": end, "l": lead}).lastrowid
        for r in rows:
            conn.execute(text("""
                INSERT INTO project_payment_installments
                  (schedule_id, seq, pay_date, amount, send_invoice_date, status, note)
                VALUES (:sid,:seq,:pd,:amt,:inv,:st,:nt)
            """), {"sid": sid, "seq": r["seq"], "pd": r["pay_date"], "amt": r["amount"],
                   "inv": r["send_invoice_date"], "st": r["status"], "nt": r["note"]})


def _ensure_expense_items(conn, entity_id, ctx):
    existing = conn.execute(text(
        "SELECT COUNT(*) FROM project_expense_items WHERE entity_id = :e"), {"e": entity_id}).scalar()
    if existing:
        return
    by_cat = _estimate_costs_by_category(conn, entity_id)
    if not by_cat:
        return
    start = _pd(ctx.get("start_date"))
    so = 0
    for cat, amt in by_cat.items():
        so += 1
        conn.execute(text("""
            INSERT INTO project_expense_items
              (entity_id, category, description, amount, expense_date, status, sort_order, note)
            VALUES (:e, :c, :d, :a, :dt, 'planned', :so, 'From estimate')
        """), {"e": entity_id, "c": cat, "d": f"{cat} (estimated)", "a": amt,
               "dt": start, "so": so})


# 2026-11-19 (owner): these items are billed at the END OF EACH MONTH the work
# runs: the estimate is split evenly over the month-ends from the start to the
# last day, each paid that month-end. (Lodging keeps Hotel Engine's calendar.)
MONTH_END_CATEGORIES = ("Materials", "Propane", "Rentals", "Travel")


def _month_ends(start, end):
    import calendar
    out = []
    y, m = start.year, start.month
    while (y, m) <= (end.year, end.month):
        out.append(date(y, m, calendar.monthrange(y, m)[1]))
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return out


def _month_end_split(total, start, end):
    ends = _month_ends(start, end)
    if not ends or total <= 0:
        return []
    base = round(total / len(ends), 2)
    rows = []
    for i, d in enumerate(ends, start=1):
        amt = base if i < len(ends) else round(total - base * (len(ends) - 1), 2)
        rows.append({"seq": i, "week_of": str(d), "expected_paid_date": str(d), "amount": amt})
    return rows


def _insert_expense_rows(conn, entity_id, cat, q, rows, basis):
    for r in rows:
        conn.execute(text("""
            INSERT INTO project_expense_installments
              (entity_id, category, seq, week_of, expected_paid_date, amount, basis, estimate_qbo_id,
               app_week_of, app_expected_paid_date, app_amount)
            VALUES (:e, :c, :s, :w, :p, :a, :b, :q, :w, :p, :a)
        """), {"e": entity_id, "c": cat, "s": r["seq"], "w": r["week_of"],
               "p": r.get("expected_paid_date"), "a": r["amount"], "b": basis, "q": q})


def replan_month_end(conn, entity_id, ctx):
    """Re-plan this project's Materials / Propane / Rentals / Travel rows on the
    month-end rule, keeping each plan's total, unless someone edited a row of it.
    Returns how many plans were re-planned."""
    win = _est_windows(conn, entity_id, ctx)
    ps, pe = _pd(ctx.get("start_date")), _pd(ctx.get("job_end"))
    n = 0
    for g in conn.execute(text("""
        SELECT category, estimate_qbo_id, SUM(amount) AS total, MAX(edited) AS ed, MAX(amount_edited) AS aed,
               SUM(basis = 'auto_month_end') AS me, COUNT(*) AS k
        FROM project_expense_installments WHERE entity_id = :e AND category IN :c
        GROUP BY category, estimate_qbo_id""").bindparams(bindparam("c", expanding=True)),
            {"e": entity_id, "c": list(MONTH_END_CATEGORIES)}).mappings().all():
        if g["ed"] or g["aed"] or (g["me"] == g["k"]):
            continue
        start, end = win(g["estimate_qbo_id"]) if g["estimate_qbo_id"] else (ps, pe)
        if not start or not end or end < start:
            continue
        rows = _month_end_split(round(float(g["total"] or 0), 2), start, end)
        if not rows:
            continue
        conn.execute(text("""DELETE FROM project_expense_installments WHERE entity_id = :e AND category = :c
                             AND estimate_qbo_id <=> :q"""), {"e": entity_id, "c": g["category"], "q": g["estimate_qbo_id"]})
        _insert_expense_rows(conn, entity_id, g["category"], g["estimate_qbo_id"], rows, "auto_month_end")
        n += 1
    return n


def _ensure_expense_installments(conn, entity_id, ctx):
    """One editable WEEKLY cash-out schedule per expense category (create-if-
    missing). 0086: Lodging follows Hotel Engine's monthly statement (nights
    spread over the job's days, each month billed ~the 11th of the next month,
    paid after the measured lag). 0084: other categories are spread by a timing profile
    measured from QBO history (Assumptions page) — e.g. materials land early,
    lift and lodging bills trail the end date — with the cash-out date set by
    the measured bill-to-payment lag. Categories without a profile fall back to
    an even spread across the project weeks. The office can then edit
    amounts/dates, add or delete rows."""
    from app.assumptions.calibrate import expense_timing, profile_split, lodging_billing, lodging_split
    from app.expenses.routes import _estimate_costs_by_estimate
    # 2026-11-18: planned per estimate (its package's dates), rolled up by item.
    # A category planned before this for the whole project (estimate NULL) is
    # left as it is.
    win = _est_windows(conn, entity_id, ctx)
    legacy = {r[0] for r in conn.execute(text(
        "SELECT DISTINCT category FROM project_expense_installments WHERE entity_id=:e AND estimate_qbo_id IS NULL"),
        {"e": entity_id}).all()}
    plan = [(q, cat, est) for q, cats in (_estimate_costs_by_estimate(conn, entity_id) or {}).items() for cat, est in cats.items()]
    for q, cat, est in plan:
        if float(est or 0) <= 0 or cat in legacy:
            continue
        start, end = win(q)
        if not start or not end or end < start:
            continue
        if conn.execute(text(
            "SELECT COUNT(*) FROM project_expense_installments WHERE entity_id=:e AND category=:c AND estimate_qbo_id=:q"),
            {"e": entity_id, "c": cat, "q": q}).scalar():
            continue
        rows, basis = [], None
        if cat == "Lodging":   # 0086: on Hotel Engine's monthly billing calendar
            rows, basis = lodging_split(float(est), start, end, lodging_billing(conn)), "auto_lodging"
        elif cat in MONTH_END_CATEGORIES:   # 2026-11-19: billed at each month-end
            rows, basis = _month_end_split(float(est), start, end), "auto_month_end"
        if not rows:
            rows, basis = profile_split(float(est), start, end, expense_timing(conn, cat)), "auto_profile"
        if not rows:
            rows, basis = _weekly_split(float(est), start, end), "auto_even"
        _insert_expense_rows(conn, entity_id, cat, q, rows, basis)


# ---------------------------------------------------------------------------
# Slice 2: billing organized by ESTIMATE
#   Each accepted/converted estimate has a billing header (assigned crew +
#   confirmed) and its own 35/35/30 invoice schedule. The project rolls them up.
# ---------------------------------------------------------------------------
_EST_STATUS = {"Accepted": "accepted", "Converted": "accepted",
               "Pending": "pending", "Rejected": "declined", "Closed": "declined"}


def _estimates_for_billing(conn, entity_id):
    """Every estimate on the project with its value, Contract-Labor total, status,
    and its billing header (assigned crew + confirmed), if any."""
    rows = conn.execute(text("""
        SELECT t.qbo_id, t.doc_number, t.txn_date, t.total_amt AS value,
               ROUND(SUM(CASE WHEN sl.item_name LIKE 'Contract Labor%'
                              THEN COALESCE(sl.cost_amount, sl.amount) ELSE 0 END), 2) AS labor,
               t.txn_status,
               JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.AcceptedDate')) AS accepted_date
        FROM qbo_transactions t
        LEFT JOIN qbo_sales_transaction_lines sl ON sl.transaction_id = t.id
        WHERE t.entity_type='Estimate' AND t.customer_qbo_id = :e
        GROUP BY t.qbo_id, t.doc_number, t.txn_date, t.total_amt, t.txn_status, accepted_date
        ORDER BY t.txn_date, t.doc_number
    """), {"e": entity_id}).mappings().all()
    hdrs = {str(r["estimate_qbo_id"]): r for r in conn.execute(text(
        "SELECT estimate_qbo_id, crew_id, confirmed, pass_through FROM project_estimate_billing WHERE entity_id=:e"),
        {"e": entity_id}).mappings().all()}
    out = []
    for r in rows:
        h = hdrs.get(str(r["qbo_id"]))
        out.append({
            "qbo_id": str(r["qbo_id"]), "doc_number": r["doc_number"],
            "txn_date": str(r["txn_date"]) if r["txn_date"] else None,
            "accepted_date": (str(r["accepted_date"])[:10] if r["accepted_date"] and r["accepted_date"] != "null" else None),
            "value": float(r["value"] or 0), "labor": float(r["labor"] or 0),
            "status": _EST_STATUS.get(r["txn_status"], (r["txn_status"] or "").lower()),
            "crew_id": (h["crew_id"] if h else None),
            "confirmed": (bool(h["confirmed"]) if h else False),
            "has_header": bool(h),
            # 2026-12-04 (#38): money collected and paid straight back out (a permit)
            "pass_through": (bool(h["pass_through"]) if h else False),
        })
    return out


def _crew_choices(conn):
    """Crew Model v2 (CR3): the Billing tab's crew list. Assignable choices are
    COMPANIES (is_company=1, label "MTY · Jesse Rosales Jr."); active leads are
    included with is_company=0 (label "MTY · Gustavo Ramirez") so legacy
    child-crew assignments keep resolving to a readable name — the UI offers
    only companies in the select."""
    rows = conn.execute(text("""
        SELECT wc.id, wc.name, wc.parent_id, wc.boss_name,
               pc.name AS parent_name
        FROM work_crews wc LEFT JOIN work_crews pc ON pc.id = wc.parent_id
        WHERE (wc.is_active = 1 OR wc.is_active IS NULL)
        ORDER BY COALESCE(wc.parent_id, wc.id), wc.parent_id IS NOT NULL, wc.sort_order, wc.name
    """)).mappings().all()
    out = []
    for r in rows:
        if r["parent_id"] is None:
            label = r["name"] + (f" · {r['boss_name']}" if r["boss_name"] else "")
            out.append({"id": r["id"], "name": r["name"], "parent_name": None,
                        "label": label, "is_company": True, "company_id": r["id"]})
        else:
            label = f"{r['parent_name'] or ''} · {r['name']}".strip(" ·")
            out.append({"id": r["id"], "name": r["name"], "parent_name": r["parent_name"],
                        "label": label, "is_company": False, "company_id": r["parent_id"]})
    return out


def _default_crew_for_project(conn, entity_id, meta):
    """Crew to seed a new estimate's assignment: whatever crew is already on the
    project's payment schedules, else the suggested crew from the assignment."""
    c = conn.execute(text(
        "SELECT crew_id FROM project_payment_schedules WHERE entity_id=:e AND crew_id IS NOT NULL ORDER BY id LIMIT 1"),
        {"e": entity_id}).scalar()
    return c or (meta or {}).get("suggested_crew_id")


def _ensure_estimate_billing(conn, entity_id, default_crew_id):
    """Create a billing header for any accepted estimate that lacks one, inheriting
    the project's default crew. The estimates present when a project is FIRST set
    up are auto-confirmed (they're the known baseline); estimates that convert
    LATER — after headers already exist — arrive unconfirmed (= needs review), so
    the office knows something new showed up."""
    initial_setup = conn.execute(text(
        "SELECT COUNT(*) FROM project_estimate_billing WHERE entity_id=:e"), {"e": entity_id}).scalar() == 0
    for e in _estimates_for_billing(conn, entity_id):
        if e["status"] == "accepted" and not e["has_header"]:
            conn.execute(text("""
                INSERT INTO project_estimate_billing
                  (entity_id, estimate_qbo_id, estimate_doc_number, crew_id, confirmed,
                   confirmed_at)
                VALUES (:e, :eq, :dn, :c, :cf, CASE WHEN :cf=1 THEN NOW() ELSE NULL END)
            """), {"e": entity_id, "eq": e["qbo_id"], "dn": e["doc_number"],
                   "c": default_crew_id, "cf": 1 if initial_setup else 0})


def _single_assigned_company(conn, entity_id, package_id=None):
    """The ONE company assigned on the project's schedule, or None. Companies are
    resolved the Crew-Model-v2 way (COALESCE(company_id, parent, self)) across
    active assignment rows on non-canceled items. More than one distinct
    company, or none → None. package_id (2026-12-03 #24): only that package's
    date ranges count."""
    rows = conn.execute(text(f"""
        SELECT DISTINCT COALESCE(swc.company_id, wc.parent_id, wc.id) AS company_id
        FROM project_schedule_item_work_crews swc
        JOIN project_schedule_items psi ON psi.id = swc.schedule_item_id
        JOIN projects p ON p.id = psi.project_id
        JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
        JOIN work_crews wc ON wc.id = swc.work_crew_id
        WHERE qc.qbo_id = :e AND swc.unassigned_at IS NULL
          AND COALESCE(psi.status, '') <> 'canceled'
          {"AND psi.package_id = :k" if package_id is not None else ""}
    """), {"e": entity_id, "k": package_id}).scalars().all()
    ids = {int(c) for c in rows if c is not None}
    return ids.pop() if len(ids) == 1 else None


_SCHED_CREW_DRIFT = """
    SELECT s.id, b.crew_id
    FROM project_payment_schedules s
    JOIN project_estimate_billing b ON b.entity_id = s.entity_id AND b.estimate_qbo_id = s.estimate_qbo_id
    LEFT JOIN work_crews sc ON sc.id = s.crew_id
    LEFT JOIN work_crews bc ON bc.id = b.crew_id
    WHERE s.entity_id = :e AND b.crew_id IS NOT NULL
      AND (s.crew_id IS NULL OR COALESCE(sc.parent_id, sc.id) <> COALESCE(bc.parent_id, bc.id))
      AND NOT EXISTS (SELECT 1 FROM project_estimate_crew_allocations a
                      WHERE a.entity_id = s.entity_id AND a.estimate_qbo_id = s.estimate_qbo_id)
"""


def _align_schedule_crews(conn, entity_id):
    """2026-11-22 (Lee, 6755): the estimate's crew company is the paid crew; its
    payment schedule follows it. Schedules copied from the Drive Payment
    Schedule kept the sheet's crew, so the roll-up showed the old company with
    the new company's QBO payments under "Other crews paid". Read first, write
    only when a schedule's company differs (split estimates keep theirs)."""
    rows = conn.execute(text(_SCHED_CREW_DRIFT), {"e": entity_id}).all()
    for sid, crew_id in rows:
        conn.execute(text("UPDATE project_payment_schedules SET crew_id = :c WHERE id = :i"),
                     {"c": crew_id, "i": sid})
    return len(rows)


def _apply_assignment_default_crew(conn, entity_id):
    """Assignment-workflow glue (Jason item #4, 2026-10-06): an estimate whose
    billing header has NO crew chosen defaults to the project's assigned company
    when EXACTLY ONE company is assigned on the schedule. PERSISTED here in the
    bundle's ensure pass (both tables, mirroring assign_estimate_crew) so the
    rollups/schedules group correctly immediately; the office can still override
    via the existing crew select. Multiple companies or none → left unset.
    2026-12-03 (#24): per estimate, from ITS package's date ranges only (6321:
    a crew unassigned on an undated package was refilled from the change
    order's crew). Estimates in no package keep the project-wide rule. And
    only a header nobody has touched since it was created: a crew someone took
    off ("don't know who yet") stays off, even though picking it earlier put
    that company on the package's date ranges (sync_lines never removes it)."""
    _align_schedule_crews(conn, entity_id)
    blank = conn.execute(text("""
        SELECT b.estimate_qbo_id, ep.phase_id FROM project_estimate_billing b
        LEFT JOIN project_estimate_phase ep ON ep.entity_id = b.entity_id AND ep.estimate_qbo_id = b.estimate_qbo_id
        WHERE b.entity_id=:e AND b.crew_id IS NULL AND b.updated_at <= b.created_at"""), {"e": entity_id}).all()
    if not blank:
        return
    by_pkg = {}
    for q, pkg in blank:
        if pkg not in by_pkg:
            by_pkg[pkg] = _single_assigned_company(conn, entity_id, pkg)
        company_id = by_pkg[pkg]
        if not company_id:
            continue
        conn.execute(text(
            "UPDATE project_estimate_billing SET crew_id=:c WHERE entity_id=:e AND estimate_qbo_id=:q AND crew_id IS NULL"),
            {"c": company_id, "e": entity_id, "q": q})
        conn.execute(text(
            "UPDATE project_payment_schedules SET crew_id=:c WHERE entity_id=:e AND estimate_qbo_id=:q AND crew_id IS NULL"),
            {"c": company_id, "e": entity_id, "q": q})


# ---------------------------------------------------------------------------
# Multi-crew payment split (Jason item #3, 2026-10-06).
#
# project_estimate_crew_allocations (migration 0059): zero rows for an
# (entity, estimate) = single-crew mode (today's behavior — the billing
# header's crew_id governs); 2+ rows (pcts sum 100 ±0.1) = split mode. The
# payment schedule itself is UNTOUCHED (one installment row per date at the
# full amount); the compose layer carries per-company shares.
#
# BURN-DOWN RULE (split mode): company-level. Each company's shares across
# the project's split installments (pay-date order) burn down against that
# company's actual Contract-Labor bills on this project (bill vendor →
# company via work_crews.vendor_qbo_id on PARENT rows — the same mapping the
# crew-consistency check uses). Totals always reconcile: the shares of an
# installment sum to its full amount (the last allocation absorbs rounding),
# so project-level figures are unchanged by a split. The project-wide
# installment tier (and the cash-flow forecast riding on it) keeps using the
# existing project-level burn — split changes neither amounts nor dates, so
# the forecast's crew outflow events are identical pre/post split.
# ---------------------------------------------------------------------------
def _crew_splits(conn, entity_id):
    """estimate_qbo_id -> ordered allocations [{company_crew_id, name, pct,
    sort_order}] for this project. Empty dict when nothing is split."""
    rows = conn.execute(text("""
        SELECT a.estimate_qbo_id, a.company_crew_id, a.pct, a.sort_order,
               wc.name AS company_name
        FROM project_estimate_crew_allocations a
        JOIN work_crews wc ON wc.id = a.company_crew_id
        WHERE a.entity_id = :e
        ORDER BY a.estimate_qbo_id, a.sort_order, a.id
    """), {"e": entity_id}).mappings().all()
    out = {}
    for r in rows:
        out.setdefault(str(r["estimate_qbo_id"]), []).append({
            "company_crew_id": int(r["company_crew_id"]),
            "name": r["company_name"],
            "pct": float(r["pct"] or 0),
            "sort_order": int(r["sort_order"] or 0),
        })
    return out


def _split_shares(amount, allocs):
    """Split one installment amount per the allocation pcts. Every company but
    the last gets round(amount·pct/100, 2); the LAST allocation absorbs the
    rounding so the shares always sum exactly to the amount."""
    amount = round(float(amount or 0), 2)
    shares, acc = [], 0.0
    for idx, a in enumerate(allocs):
        if idx < len(allocs) - 1:
            s = round(amount * a["pct"] / 100.0, 2)
            acc = round(acc + s, 2)
        else:
            s = round(amount - acc, 2)
        shares.append(s)
    return shares


def _company_labor_paid(conn, entity_id):
    """Actual Contract-Labor paid on this project per crew COMPANY:
    {company_id: paid}. Bill vendors map to companies via
    work_crews.vendor_qbo_id on parent rows (unmapped vendors are excluded —
    they can't be credited to any allocation)."""
    rows = conn.execute(text("""
        SELECT w.id AS company_id, ROUND(SUM(l.amount), 2) AS amt
        FROM qbo_transaction_lines l
        JOIN qbo_transactions t ON t.id = l.transaction_id
        JOIN work_crews w
          ON w.vendor_qbo_id = t.vendor_qbo_id AND w.parent_id IS NULL
        WHERE l.line_customer_qbo_id = :e AND t.entity_type = 'Bill'
          AND JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')) LIKE 'Contract Labor%'
        GROUP BY w.id
    """), {"e": entity_id}).mappings().all()
    return {int(r["company_id"]): float(r["amt"] or 0) for r in rows}


PAYDAY_ANCHOR = date(2026, 1, 2)     # OPI pays crews every other Friday from this one


def _payday_after(d):
    """The first payday strictly after d (every other Friday from PAYDAY_ANCHOR)."""
    k = (d - PAYDAY_ANCHOR).days // 14 + 1
    return PAYDAY_ANCHOR + timedelta(days=14 * k)


def _first_crew_payday(po_date, start):
    """THE RULE for a new schedule's first crew payment (one place to change it).
    2026-11-18 owner feedback: the SECOND payday after the PO came in. 2026-12-03
    (#22/#25/#29, default until Jason decides): never before the work, so it's
    the later of that and the first payday on/after the estimate's start (a PO
    months ahead of a 2027 start put payments in 2026). No PO date: the first
    payday on/after the start."""
    on_after_start = _payday_after(start - timedelta(days=1))
    if not po_date:
        return on_after_start
    return max(_payday_after(po_date) + timedelta(days=14), on_after_start)


def _crew_plan(labor, start, end, po_date, lead_days=7):
    """First payment per _first_crew_payday, then every other Friday through the
    first payday on/after the end. Even split; the last row carries the
    rounding. The office confirms the dates."""
    first = _first_crew_payday(po_date, start)
    last = _payday_after(end - timedelta(days=1))
    if last < first:
        # 2026-12-08 (#42, owner): a short job finished before the "2nd payday after
        # the PO" is paid on the first payday on/after its last day, in arrears, but
        # never before the first payday after the PO (8197: PO 12/4, work 12/9-12/13
        # -> 12/18, not 1/1/27). Matches the office's own edits on 8203, 8099, 8197.
        first = max(last, _payday_after(po_date)) if po_date else last
        last = first
    days = [first + timedelta(days=14 * i) for i in range((last - first).days // 14 + 1)]
    n = len(days)
    base = round(float(labor) / n, 2)
    out = []
    for i, pay in enumerate(days, 1):
        amt = base if i < n else round(float(labor) - base * (n - 1), 2)
        out.append({"seq": i, "pay_date": pay, "amount": amt, "send_invoice_date": pay - timedelta(days=lead_days),
                    "status": "pending", "note": "Final" if i == n else f"PMT {i}"})
    return out


def _est_windows(conn, entity_id, ctx, strict=False):
    """(start, last day) for an estimate: its work package's dates (packages
    service), else the project's. 2026-11-18: schedules follow each estimate.
    strict (crew pay, 2026-12-03 #22b): an estimate placed in a package that has
    no dates yet gets (None, None), not the project's dates (6321's undated
    package borrowed change order 8080's dates). Estimates in no package keep
    the project fallback. Invoice milestones still use the non-strict window."""
    try:
        from app.packages import service as PKS
        dd = PKS.dates_by_estimate(conn, [entity_id])
    except Exception:
        dd = {}
    placed = set()
    if strict:
        placed = {str(q) for q in conn.execute(text(
            "SELECT estimate_qbo_id FROM project_estimate_phase WHERE entity_id = :e AND phase_id IS NOT NULL"),
            {"e": entity_id}).scalars().all()}
    ps, pe = _pd(ctx.get("start_date")), _pd(ctx.get("job_end"))

    def win(q):
        w = dd.get((str(entity_id), str(q)))
        if w:
            return (_pd(w["start"]), _pd(w["finish"]))
        if strict and str(q) in placed:
            return (None, None)
        return (ps, pe)
    return win


def _ensure_invoice_schedules(conn, entity_id, ctx):
    """One invoice schedule per accepted estimate (create-if-missing), seeded
    from the project's saved default terms (built-in 35/35/30 net-30 when none
    were chosen) — so estimates that convert AFTER the office picked custom
    terms arrive on the right split automatically."""
    # 0087: dates come from the job dates + measured billing history
    # (billing/invoice_dates.py); small jobs and change orders bill once.
    from app.billing.invoice_dates import plan_dates, single_invoice, change_order_ids
    from app.assumptions.calibrate import invoice_timing, invoice_kind
    it = invoice_timing(conn)
    win = _est_windows(conn, entity_id, ctx)
    t = _project_terms(conn, entity_id)
    net_days = t["net_days"]
    cos = None
    for e in _estimates_for_billing(conn, entity_id):
        if e["status"] != "accepted" or e["value"] <= 0:
            continue
        exists = conn.execute(text(
            "SELECT id FROM project_invoice_schedules WHERE entity_id=:e AND estimate_qbo_id=:eq"),
            {"e": entity_id, "eq": e["qbo_id"]}).scalar()
        if exists:
            continue
        cos = change_order_ids(conn, entity_id) if cos is None else cos
        is_co = str(e["qbo_id"]) in cos
        start, end = win(e["qbo_id"])
        percents = t["percents"] if t["custom"] or not single_invoice(e["value"], is_co, it) else [100.0]
        lines = _terms_lines(percents)
        terms = f"{' / '.join(_fmt_pct(p) + '%' for p in percents)}, net-{net_days}"
        contract = e["value"]
        sid = conn.execute(text("""
            INSERT INTO project_invoice_schedules
              (entity_id, estimate_qbo_id, estimate_doc_number, contract_value, terms_note, net_days)
            VALUES (:e, :eq, :dn, :c, :t, :n)
        """), {"e": entity_id, "eq": e["qbo_id"], "dn": e["doc_number"],
               "c": contract, "t": terms, "n": net_days}).lastrowid
        n, acc = len(lines), 0.0
        for idx, (seq, label, pct, key) in enumerate(lines):
            amt = round(contract * pct / 100.0, 2) if idx < n - 1 else round(contract - acc, 2)
            if idx < n - 1:
                acc += amt
            pd = plan_dates(invoice_kind(label), start, end, net_days, it, e.get("txn_date"))
            conn.execute(text("""
                INSERT INTO project_invoice_milestones
                  (schedule_id, seq, label, pct, invoice_date, due_date, expected_paid_date, date_basis, amount, status, note)
                VALUES (:s,:seq,:l,:p,:iv,:du,:x,'auto_history',:a,'pending',NULL)
            """), {"s": sid, "seq": seq, "l": label, "p": pct, "a": amt,
                   "iv": pd[0] if pd else None, "du": pd[1] if pd else None, "x": pd[2] if pd else None})


def _pending_cos(conn, entity_id):
    try:
        from app.change_orders.routes import pending_change_orders
        return pending_change_orders(conn, entity_id)
    except Exception:
        return []


def _align_invoice_schedules(conn, entity_id):
    """Best-effort: align this project's schedules to its actual QBO invoices
    (billing/align.py) inside a savepoint, so a failure never breaks the tab.
    Returns audit entries to record once the transaction commits."""
    try:
        with conn.begin_nested():
            return align_project(conn, entity_id)
    except Exception:
        return []


def _compose_estimates(conn, entity_id):
    """The per-estimate billing view: each accepted estimate with its invoice
    schedule (tiered against QBO), plus the pending tray and a needs-review count.
    Invoice milestones tier by a single project-wide burn-down (collected fills the
    earliest invoice dates, then invoiced-A/R, then scheduled) since QBO invoices
    aren't reliably tagged per estimate."""
    ests = _estimates_for_billing(conn, entity_id)
    invoiced, open_ar = _qbo_invoiced(conn, entity_id)
    collected = round(invoiced - open_ar, 2)
    # 2026-11-19 (owner): the crew offer and its scope of work are per estimate.
    est_offers = _estimate_offers(conn, entity_id, ests)
    est_scopes_more = set()   # #53: estimates whose scope took "continued" lines
    est_scopes = _offer_scopes(conn, entity_id, est_scopes_more)
    est_daily = _daily_rate_labor(conn, entity_id)
    # 2026-12-03 (#21): the offer shows the estimate's own package dates (a
    # change order's, not the project's); an undated package shows TBD.
    _ctx = _project_ctx(conn, entity_id) or {}
    est_win = _est_windows(conn, entity_id, _ctx, strict=True)

    # actual QBO invoices grouped by the estimate they're linked to (LinkedTxn),
    # and each estimate's own crew payment installments — both shown per estimate.
    actuals_by_est = {}
    for a in _actual_invoices(conn, entity_id):
        # keyed by the estimate's QBO id (doc numbers can repeat across estimates)
        actuals_by_est.setdefault(str(a.get("estimate_qbo_id") or ""), []).append(a)
    crew_map = _load_schedules(conn, entity_id)  # keyed by estimate_qbo_id
    crew_orphans_ids, crew_covered = _schedule_context(conn, entity_id, crew_map)

    # load per-estimate invoice schedules + milestones
    scheds, sched_terms = {}, {}
    for s in conn.execute(text(
        "SELECT id, estimate_qbo_id, terms_note, net_days FROM project_invoice_schedules WHERE entity_id=:e AND estimate_qbo_id IS NOT NULL"),
        {"e": entity_id}).mappings().all():
        ms = conn.execute(text("""
            SELECT id, seq, label, pct, invoice_date, due_date, expected_paid_date,
                   amount, status, note, edited, amount_edited, qbo_invoice_id, date_basis
            FROM project_invoice_milestones WHERE schedule_id=:sid ORDER BY seq, id
        """), {"sid": s["id"]}).mappings().all()
        scheds[str(s["estimate_qbo_id"])] = (s["id"], ms)
        sched_terms[str(s["estimate_qbo_id"])] = (s["terms_note"], s["net_days"])

    # Per-estimate burn-down: each estimate's milestones burn down against the
    # actual QBO invoices LINKED to that estimate (LinkedTxn) — so an estimate
    # with sent invoices shows Sent·A/R and one with none shows To bill, instead
    # of one project-wide pool spilling across estimates. Invoices with no
    # estimate link fold into the first accepted estimate as a catch-all.
    def _tier_est(ms, est_invoiced, est_collected, est_actuals=()):
        # Milestones aligned to a specific QBO invoice (billing/align.py sets
        # qbo_invoice_id) take THAT invoice's status; the rest burn down against
        # whatever invoiced/collected isn't already claimed by a linked milestone.
        out, cum = {}, 0.0
        by_q = {str(a.get("qbo_id")): a for a in est_actuals if a.get("qbo_id")}
        rest = []
        for m in ms:
            a = by_q.pop(str(m.get("qbo_invoice_id")), None) if m.get("qbo_invoice_id") else None
            if a is None:
                rest.append(m)
                continue
            amt = float(m["amount"] or 0)
            inv_amt, bal = float(a["amount"] or 0), float(a["balance"] or 0)
            covered = min(amt, inv_amt)
            paid = max(0.0, min(covered, inv_amt - bal))
            est_invoiced -= inv_amt
            est_collected -= (inv_amt - bal)
            held = float(a.get("retainage") or 0)
            if bal <= 0.01:
                tier, label = "realized", "Paid"
            elif held > 0.01:
                tier, label = "retainage", "Retainage held"
            elif paid > EPS:
                tier, label = "committed", f"Partial · ${round(bal):,} due"
            else:
                tier, label = "committed", "Sent · A/R"
            out[m["id"]] = {"tier": tier, "label": label, "covered": round(covered, 2),
                            "paid": round(paid, 2), "remaining": round(amt - covered, 2),
                            "doc": a.get("doc_number"), "retainage": round(held, 2)}
        for m in sorted(rest, key=lambda m: (str(m["invoice_date"] or "9999"), m["seq"] or 0)):
            amt = float(m["amount"] or 0)
            covered = min(amt, max(0.0, est_invoiced - cum))   # sent (invoiced)
            paid = min(amt, max(0.0, est_collected - cum))     # collected (paid)
            cum += amt
            if paid >= amt - EPS:
                tier, label = "realized", "Paid"
            elif covered >= amt - EPS:
                tier, label = "committed", "Sent · A/R"
            elif covered > EPS:
                tier, label = "partial", f"Partial · ${round(covered):,} sent"
            else:
                tier, label = "scheduled", "To bill"
            out[m["id"]] = {"tier": tier, "label": label, "covered": round(covered, 2),
                            "paid": round(paid, 2), "remaining": round(amt - covered, 2)}
        return out

    def _ms_out(m, tb):
        t = tb.get(m["id"], {"tier": "scheduled", "label": "To bill",
                             "covered": 0.0, "paid": 0.0, "remaining": float(m["amount"] or 0)})
        return {
            "id": m["id"], "seq": m["seq"], "label": m["label"], "pct": float(m["pct"] or 0),
            "invoice_date": str(m["invoice_date"]) if m["invoice_date"] else None,
            "due_date": str(m["due_date"]) if m["due_date"] else None,
            "expected_paid_date": str(m["expected_paid_date"]) if m["expected_paid_date"] else None,
            "amount": float(m["amount"] or 0), "tier": t["tier"], "edited": bool(m["edited"]),
            "covered": t["covered"], "paid": t["paid"], "remaining": t["remaining"],
            "status_label": t["label"], "status": m["status"],
            "qbo_invoice_id": m.get("qbo_invoice_id"), "qbo_invoice_doc": t.get("doc"),
            "retainage_held": t.get("retainage") or 0.0,
            "amount_edited": bool(m.get("amount_edited")),
            "date_basis": m.get("date_basis"),
        }

    unlinked = actuals_by_est.get("", [])
    unlinked_inv = round(sum(a["amount"] for a in unlinked), 2)
    unlinked_coll = round(sum(a["amount"] - a["balance"] for a in unlinked), 2)

    accepted, pending, needs_review = [], [], 0
    first_accepted = True
    _lodging_net = None
    for e in ests:
        if e["status"] == "pending":
            pending.append({"qbo_id": e["qbo_id"], "doc": e["doc_number"], "value": e["value"]})
            continue
        if e["status"] != "accepted":
            continue
        sid, ms = scheds.get(e["qbo_id"], (None, []))
        est_actuals = list(actuals_by_est.get(str(e["qbo_id"]), []))
        est_invoiced = round(sum(a["amount"] for a in est_actuals), 2)
        est_collected = round(sum(a["amount"] - a["balance"] for a in est_actuals), 2)
        if first_accepted and unlinked:          # fold unlinked invoices into the first estimate
            est_invoiced = round(est_invoiced + unlinked_inv, 2)
            est_collected = round(est_collected + unlinked_coll, 2)
            est_actuals = est_actuals + unlinked
        first_accepted = False
        tb = _tier_est(ms, est_invoiced, est_collected, est_actuals)
        milestones = [_ms_out(m, tb) for m in ms]
        if not e["confirmed"]:
            needs_review += 1
        cs, cinsts = crew_map.get(e["qbo_id"], (None, []))
        if _lodging_net is None:   # 2026-12-04 (#32): Lodging budget per estimate, once
            from app.expenses.routes import _estimate_costs_by_estimate
            _lodging_net = {k: float(v.get("Lodging") or 0) for k, v in (_estimate_costs_by_estimate(conn, entity_id) or {}).items()}
        h_paid = round(sum(mo["paid"] for mo in milestones), 2)
        h_sent_ar = round(sum(mo["covered"] - mo["paid"] for mo in milestones), 2)
        h_tobill = round(sum(mo["remaining"] for mo in milestones), 2)
        h_ret = round(sum(float(x.get("retainage") or 0) for x in est_actuals), 2)
        ms_total = round(sum(m["amount"] for m in milestones), 2)
        # The schedule auto-adds-up (billing/align.py trues the un-overridden rows
        # up to the current estimate). When it doesn't, say WHY: the user's own
        # amount overrides, or invoices beyond the estimate.
        off = round(ms_total - float(e["value"] or 0), 2)
        if abs(off) <= 0.5 or not milestones:
            sum_state = "ok"
        elif off > 0 and est_invoiced > float(e["value"] or 0) + 0.5:
            sum_state = "overbilled"
        elif any(m["amount_edited"] for m in milestones):
            sum_state = "user_override"
        else:
            sum_state = "pending_align"
        accepted.append({
            "qbo_id": e["qbo_id"], "doc": e["doc_number"], "value": e["value"],
            "txn_date": e["txn_date"], "accepted_date": e["accepted_date"],
            "labor": e["labor"], "confirmed": e["confirmed"], "crew_id": e["crew_id"],
            "schedule_id": sid, "milestones": milestones, "pass_through": e.get("pass_through", False),
            # 12/9: this estimate's own invoice terms (Project Setup's terms pill per estimate)
            "terms_note": sched_terms.get(e["qbo_id"], (None, None))[0],
            "net_days": sched_terms.get(e["qbo_id"], (None, None))[1],
            "invoice_subtotal": round(sum(m["amount"] for m in milestones), 2),
            "invoice_actuals": est_actuals,
            "paid": h_paid, "sent_ar": h_sent_ar, "to_bill": h_tobill,
            "retainage_held": h_ret, "schedule_off": off, "schedule_sum_state": sum_state,
            "crew_schedule_id": (cs["id"] if cs else None),
            "crew_dates_confirmed": (bool(cs.get("dates_confirmed", 1)) if cs else True),
            "crew_installments": cinsts,
            # 2026-12-04 (#32): housing paid inside the crew's payments, and the
            # estimate's whole Lodging budget it comes out of
            "crew_housing": (cs.get("housing") or 0.0) if cs else 0.0,
            # #39: how much of it is typed on the payment lines so far
            "crew_housing_placed": (cs.get("housing_placed") or 0.0) if cs else 0.0,
            "lodging_budget": round(_lodging_net.get(str(e["qbo_id"]), 0.0) + ((cs.get("housing") or 0.0) if cs else 0.0), 2),
            # 2026-11-24 (owner): labor vs what this estimate's own rows add up to
            "crew_scheduled": round(sum(float(i.get("amount") or 0) for i in cinsts), 2),
            "crew_covered_by": crew_covered.get(str(e["qbo_id"])),
            "crew_sum_ok_total": (cs.get("sum_ok_total") if cs else None),
            "crew_start": (cs.get("start_date") if cs else None), "crew_end": (cs.get("end_date") if cs else None),
            "crew_invoice_lead_days": (cs.get("invoice_lead_days") if cs else None),
            "est_start": _iso_d(est_win(e["qbo_id"])[0]), "est_end": _iso_d(est_win(e["qbo_id"])[1]),
            "offer": est_offers.get(e["qbo_id"]),
            "offer_scope": est_scopes.get(e["qbo_id"]),
            "offer_scope_continued": str(e["qbo_id"]) in est_scopes_more,
            "offer_daily": est_daily.get(str(e["qbo_id"])),
            "crew_source": ({k: cs.get(k) for k in ("source", "source_file_name", "source_modified", "source_doc_id")}
                            if cs else None),
        })
    # Retainage held on this project's invoices (paid except a held-back 5-15%)
    # — with how long each has been held and when release is expected.
    est_doc = {str(e["qbo_id"]): e["doc_number"] for e in ests}
    ret_invs = [{**h, "estimate_doc": est_doc.get(str(h.get("estimate_qbo_id") or ""))}
                for h in retainage_held(conn, [entity_id])]
    rel = retainage_release(conn, [entity_id]).get(str(entity_id)) if ret_invs else None
    return {
        "accepted": accepted, "pending": pending, "needs_review": needs_review,
        "pending_cos": _pending_cos(conn, entity_id),
        "retainage": {"held": round(sum(x["held"] for x in ret_invs), 2), "invoices": ret_invs,
                      "release_expected": rel.isoformat() if rel else None},
        "invoiced_qbo": round(invoiced, 2), "collected": collected, "open_ar": round(open_ar, 2),
        "contract_total": round(sum(a["value"] for a in accepted), 2),
        # crew payment schedules whose estimate is no longer on this job in QuickBooks
        "crew_orphans": [{
            "qbo_id": eq, "doc": s.get("estimate_doc_number"), "crew_id": s.get("crew_id"),
            "crew_name": s.get("crew_name"), "schedule_id": s.get("id"),
            "scheduled": round(sum(float(i.get("amount") or 0) for i in insts), 2),
            "source_file_name": s.get("source_file_name"), "source_doc_id": s.get("source_doc_id"),
            "installments": [{"pay_date": i.get("pay_date"), "amount": float(i.get("amount") or 0),
                              "note": i.get("note"), "status": i.get("status")} for i in insts],
        } for eq, (s, insts) in crew_map.items() if s and str(eq) in crew_orphans_ids],
    }


# ---------------------------------------------------------------------------
# QBO burn-down
# ---------------------------------------------------------------------------
def _qbo_invoiced(conn, entity_id):
    """Latest-version invoices for this project customer -> (invoiced, open A/R)."""
    r = conn.execute(text("""
        WITH latest AS (
          SELECT qt.total_amt, qt.balance_amt,
                 ROW_NUMBER() OVER (
                   PARTITION BY qt.customer_qbo_id, COALESCE(qt.doc_number, qt.qbo_id)
                   ORDER BY qt.id DESC) AS rn
          FROM qbo_transactions qt
          WHERE qt.entity_type = 'Invoice' AND qt.customer_qbo_id = :e
        )
        SELECT COALESCE(SUM(total_amt),0) AS invoiced,
               COALESCE(SUM(balance_amt),0) AS open_ar
        FROM latest WHERE rn = 1
    """), {"e": entity_id}).mappings().first()
    invoiced = float(r["invoiced"] or 0)
    open_ar = float(r["open_ar"] or 0)
    return invoiced, open_ar


def _all_crew_vendor_ids(conn, entity_id):
    """Every crew vendor tied to the project — from its payment schedules AND from
    the crews assigned on the Assignment page. A project can have more than one
    crew (e.g. two installers), so crew burn-down must sum across all of them."""
    ids = set()
    crew_ids = set(conn.execute(text(
        "SELECT DISTINCT crew_id FROM project_payment_schedules WHERE entity_id=:e AND crew_id IS NOT NULL"),
        {"e": entity_id}).scalars().all())
    crew_ids |= set(conn.execute(text("""
        SELECT DISTINCT swc.work_crew_id
        FROM projects p JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
        JOIN project_schedule_items psi ON psi.project_id = p.id
        JOIN project_schedule_item_work_crews swc
             ON swc.schedule_item_id = psi.id AND swc.unassigned_at IS NULL
        WHERE qc.qbo_id = :e AND swc.work_crew_id IS NOT NULL
    """), {"e": entity_id}).scalars().all())
    for cid in crew_ids:
        v = _crew_vendor(conn, cid)
        if v:
            ids.add(v)
    return ids


def _crew_labor_bills(conn, entity_id):
    """Actual crew cash = every 'Contract Labor' bill line tagged to this project,
    from ANY vendor. This is the reliable signal (verified across projects): it
    captures every crew that worked — even ones not registered in the app — and
    excludes non-labor lines a crew vendor might also bill (e.g. materials).
    Returns per-vendor/date rows; the total is what's been paid to crews."""
    rows = conn.execute(text("""
        SELECT t.txn_date, t.doc_number,
               JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.VendorRef.name')) AS vendor,
               ROUND(SUM(l.amount), 2) AS amt
        FROM qbo_transaction_lines l JOIN qbo_transactions t ON t.id = l.transaction_id
        WHERE l.line_customer_qbo_id = :e AND t.entity_type = 'Bill'
          AND JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')) LIKE 'Contract Labor%'
        GROUP BY t.id, t.txn_date, t.doc_number, vendor
        ORDER BY t.txn_date
    """), {"e": entity_id}).mappings().all()
    return [{"date": str(r["txn_date"]) if r["txn_date"] else None,
             "vendor": r["vendor"] or "Unknown vendor", "amount": float(r["amt"] or 0),
             "doc": r["doc_number"]} for r in rows]


def _estimate_docs(conn, entity_id):
    """qbo estimate id -> doc_number for this project (to tag actuals by estimate)."""
    return {str(r["qbo_id"]): r["doc_number"] for r in conn.execute(text(
        "SELECT qbo_id, doc_number FROM qbo_transactions WHERE entity_type='Estimate' AND customer_qbo_id=:e"),
        {"e": entity_id}).mappings().all()}


def _linked_estimate_doc(raw_json, est_docs):
    """Find the estimate a QBO doc was created from, via its LinkedTxn."""
    try:
        for l in (json.loads(raw_json or "{}").get("LinkedTxn") or []):
            if l.get("TxnType") == "Estimate":
                return est_docs.get(str(l.get("TxnId")))
    except Exception:
        pass
    return None


def _linked_estimate_id(raw_json, est_docs):
    """QBO id of this project's estimate a doc was created from (LinkedTxn)."""
    try:
        for l in (json.loads(raw_json or "{}").get("LinkedTxn") or []):
            if l.get("TxnType") == "Estimate" and str(l.get("TxnId")) in est_docs:
                return str(l.get("TxnId"))
    except Exception:
        pass
    return None


def _actual_invoices(conn, entity_id):
    """The real QBO invoices for this project — shown next to the planned
    milestones so office staff can compare plan vs. actual, tagged by estimate #."""
    est_docs = _estimate_docs(conn, entity_id)
    rows = conn.execute(text("""
        WITH latest AS (
          SELECT qt.qbo_id, qt.doc_number, qt.txn_date, qt.due_date, qt.total_amt, qt.balance_amt, qt.raw_json,
                 ROW_NUMBER() OVER (PARTITION BY COALESCE(qt.doc_number, qt.qbo_id) ORDER BY qt.id DESC) AS rn
          FROM qbo_transactions qt
          WHERE qt.entity_type = 'Invoice' AND qt.customer_qbo_id = :e
        )
        SELECT qbo_id, doc_number, txn_date, due_date, total_amt, balance_amt, raw_json
        FROM latest WHERE rn = 1 ORDER BY txn_date, doc_number
    """), {"e": entity_id}).mappings().all()
    exp_override, exp_ms = invoice_expected_dates(conn, [str(r["qbo_id"]) for r in rows])
    out = []
    for r in rows:
        total = float(r["total_amt"] or 0)
        bal = float(r["balance_amt"] or 0)
        ret = is_retainage(total, bal, r["raw_json"])
        out.append({
            "qbo_id": str(r["qbo_id"]), "doc_number": r["doc_number"],
            "estimate_doc": _linked_estimate_doc(r["raw_json"], est_docs),
            "estimate_qbo_id": _linked_estimate_id(r["raw_json"], est_docs),
            "txn_date": str(r["txn_date"]) if r["txn_date"] else None,
            "due_date": str(r["due_date"]) if r["due_date"] else None,
            "amount": round(total, 2), "balance": round(bal, 2),
            "status": "Paid" if bal <= 0.01 else ("Retainage" if ret else "Partial" if bal < total else "Open"),
            # paid except a held-back 5-15% (billing/retainage.py): held, not overdue A/R
            "retainage": round(bal, 2) if ret else 0.0,
            # 0079: when the cash is expected (override > linked milestone > due)
            "expected_paid_date": exp_override.get(str(r["qbo_id"])) or exp_ms.get(str(r["qbo_id"])),
            "expected_override": exp_override.get(str(r["qbo_id"])),
        })
    return out


def invoice_expected_dates(conn, invoice_qbo_ids):
    """(overrides, milestone_dates) for actual QBO invoices — each a dict of
    invoice qbo_id -> 'YYYY-MM-DD'. overrides = the office's expected-paid date
    set on the invoice itself (qbo_invoice_expected_paid, 0079); milestone_dates
    = the expected_paid_date of the planned milestone aligned to that invoice.
    The forecast uses override > milestone > QBO due date."""
    ids = [str(i) for i in invoice_qbo_ids if i]
    if not ids:
        return {}, {}
    from sqlalchemy import bindparam
    ov, ms = {}, {}
    try:
        for r in conn.execute(text(
                "SELECT invoice_qbo_id, expected_paid_date FROM qbo_invoice_expected_paid "
                "WHERE invoice_qbo_id IN :ids AND expected_paid_date IS NOT NULL"
        ).bindparams(bindparam("ids", expanding=True)), {"ids": ids}).all():
            ov[str(r[0])] = str(r[1])
    except Exception:
        pass  # table not migrated yet
    # 2026-11-19: a schedule row's date carries over to its invoice only when it
    # still fits the invoice: on/after the send date and no later than 60 days
    # past the due date. A row planned "at completion" (say 6/2/27) whose invoice
    # went out early (due 11/29/26) kept its old date, and Cash Flow put the money
    # 6 months late; such a stale date falls back to the due date.
    for r in conn.execute(text(
            "SELECT m.qbo_invoice_id, MAX(m.expected_paid_date), MAX(t.txn_date), MAX(t.due_date) "
            "FROM project_invoice_milestones m "
            "LEFT JOIN qbo_transactions t ON t.entity_type = 'Invoice' AND t.qbo_id = m.qbo_invoice_id "
            "WHERE m.qbo_invoice_id IN :ids AND m.expected_paid_date IS NOT NULL GROUP BY m.qbo_invoice_id"
    ).bindparams(bindparam("ids", expanding=True)), {"ids": ids}).all():
        exp, sent, due = r[1], r[2], r[3]
        if due and (exp > due + timedelta(days=60) or (sent and exp < sent)):
            continue
        ms[str(r[0])] = str(exp)
    return ov, ms


def _actual_expenses(conn, entity_id):
    """Real QBO bills/purchases tagged to this project — the actual per-line spend,
    categorized by item / expense account. 'Contract Labor' lines (and margin
    items) are skipped here because they're crew payments, not project expenses —
    they belong to the crew section (any vendor, registered or not)."""
    rows = conn.execute(text("""
        SELECT t.txn_date, t.entity_type, t.vendor_qbo_id, t.doc_number,
               JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.VendorRef.name')) AS vendor,
               COALESCE(
                 JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')),
                 SUBSTRING_INDEX(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.AccountBasedExpenseLineDetail.AccountRef.name')), ':', 1)
               ) AS item_or_account,
               ROUND(SUM(l.amount), 2) AS amt
        FROM qbo_transaction_lines l JOIN qbo_transactions t ON t.id = l.transaction_id
        WHERE l.line_customer_qbo_id = :e AND t.entity_type IN ('Bill', 'Purchase')
        GROUP BY t.id, t.txn_date, t.entity_type, t.vendor_qbo_id, t.doc_number, vendor, item_or_account
        ORDER BY t.txn_date
    """), {"e": entity_id}).mappings().all()
    out = []
    for r in rows:
        cat = _expense_category(r["item_or_account"])
        if cat is None:
            continue  # Contract Labor / Buffer / OH&P — crew or margin, not an expense
        out.append({
            "date": str(r["txn_date"]) if r["txn_date"] else None,
            "vendor": r["vendor"] or "Unknown vendor", "amount": float(r["amt"] or 0),
            "type": r["entity_type"], "doc": r["doc_number"],
            "category": cat, "source_item": r["item_or_account"],
            "_vid": str(r["vendor_qbo_id"] or ""),
        })
    # 12/11 (housing): a crew's own Lodging line paid on its bill is crew pay up
    # to the housing planned on its crew pay lines (the Lodging plan was lowered
    # by that housing), so it doesn't count again here. Earliest first.
    try:
        from app.crewlines.service import housing_paid_counted
        left = housing_paid_counted(conn, entity_id)
    except Exception:  # noqa: BLE001
        left = 0.0
    if left > EPS:
        crew_v = {str(v) for (v,) in conn.execute(text(
            "SELECT vendor_qbo_id FROM work_crews WHERE parent_id IS NULL AND vendor_qbo_id IS NOT NULL")).all()}
        for x in out:
            if left <= EPS:
                break
            if x["category"] == "Lodging" and x["_vid"] in crew_v and x["type"] == "Bill" and x["amount"] > 0:
                take = round(min(x["amount"], left), 2)
                x["amount"] = round(x["amount"] - take, 2)
                x["crew_housing"] = take
                left = round(left - take, 2)
        out = [x for x in out if x["amount"] > EPS or not x.get("crew_housing")]
    for x in out:
        x.pop("_vid", None)
    return out


def _offer_scope(conn, entity_id):
    """Scope of work for the crew offer script = the 'Installation (Labor)' group
    line's description on the latest accepted/converted estimate (that's where the
    BOM / scope narrative lives on OPI estimates)."""
    desc = conn.execute(text("""
        SELECT sl.description
        FROM qbo_sales_transaction_lines sl JOIN qbo_transactions t ON t.id = sl.transaction_id
        WHERE t.entity_type = 'Estimate' AND t.customer_qbo_id = :e
          AND JSON_UNQUOTE(JSON_EXTRACT(sl.raw_json, '$.DetailType')) = 'GroupLineDetail'
          AND JSON_UNQUOTE(JSON_EXTRACT(sl.raw_json, '$.GroupLineDetail.GroupItemRef.name')) = 'Installation (Labor)'
          AND JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')) IN ('Accepted', 'Converted')
          AND sl.description IS NOT NULL AND sl.description <> ''
        ORDER BY t.txn_date DESC LIMIT 1
    """), {"e": entity_id}).scalar()
    return _crew_scope(desc) if desc else desc   # 2026-12-03 (#12): no customer pricing


def _estimate_offers(conn, entity_id, ests):
    """{estimate qbo_id: its crew offer} (2026-11-19: offers per estimate). The
    latest accepted, else waiting, else declined offer naming the estimate. An
    offer from before (naming no estimate) counts for every estimate whose crew is
    that company (shown as the project offer)."""
    offers = _offer_rows(conn, "o.entity_id = :e AND o.status <> 'withdrawn'", {"e": entity_id})
    set_aside = _offer_rows(conn, "o.entity_id = :e AND o.status = 'withdrawn' AND o.replaced_at IS NOT NULL", {"e": entity_id})
    by_id = {o["id"]: o for o in set_aside}
    company = {r[0]: r[1] for r in conn.execute(text("SELECT id, COALESCE(parent_id, id) FROM work_crews")).all()}
    rank = {"accepted": 0, "crew_accepted": 1, "sent": 2, "declined": 3}   # 12/7: crew_accepted waits for approval
    out = {}
    for e in ests:
        mine = [o for o in offers if o.get("estimate_qbo_id") == e["qbo_id"]]
        legacy = False
        if not mine and e.get("crew_id"):
            co = company.get(e["crew_id"])
            mine = [o for o in offers if not o.get("estimate_qbo_id") and o.get("company_id") == co]
            legacy = bool(mine)
        # 12/8 "Change offer": the offer set aside for this estimate (crew stays on);
        # until a revised offer goes out the card says so ("replaced"), and the
        # revised offer carries what it replaced.
        aside = [o for o in set_aside if o.get("estimate_qbo_id") == e["qbo_id"]
                 or (not o.get("estimate_qbo_id") and e.get("crew_id") and o.get("company_id") == company.get(e["crew_id"]))]
        rep = max(aside, key=lambda o: o["id"]) if aside else None
        best = sorted(mine, key=lambda o: (rank.get(o["status"], 9), -(o["id"] or 0)))[0] if mine else None
        if rep and (not best or best["id"] < rep["id"]):
            out[e["qbo_id"]] = {**rep, "status": "replaced", "project_level": not rep.get("estimate_qbo_id")}
        elif best:
            prev = by_id.get(best.get("replaces_offer_id"))
            out[e["qbo_id"]] = {**best, "project_level": legacy,
                                "revises": ({"id": prev["id"], "status_was": "accepted" if prev.get("approved_at") else "crew_accepted",
                                             "responded_at": prev.get("responded_at"), "labor_amount": prev.get("labor_amount"),
                                             "replaced_at": prev.get("replaced_at")} if prev else None)}
    return out


# ── Crew offer scope of work (2026-12-03, #12) ──────────────────────────────
# The estimate's labor group descriptions carry the CUSTOMER's pricing (labor
# days @ $/day, the T&M deal structure, "***Daily rate…" notes). The crew sees
# only the scope description: these rules strip the rest.
_SCOPE_SKIP_GROUPS = ("mobilization", "downtime")          # "(Labor)" groups that aren't scope
_SCOPE_CUT_FROM = re.compile(r"(?im)^\s*time\s*(and|&)\s*materials?\b")   # T&M section onward
_SCOPE_DROP_PARA = re.compile(r"(?i)^\s*(this quote is budgeting for|for this project,\s*on point"
                              r"|as of the time of this estimate)")
_SCOPE_DROP_LINE = re.compile(r"(?i)\$\s*\d|per day|daily charge|labor days?\s*@")
_SCOPE_DAILY_NOTE = re.compile(r"(?i)^\s*\*+.*\b(daily rate|days?)\b")


def _is_scope_group(name):
    n = (name or "").strip().lower()
    return n.endswith("(labor)") and not any(k in n for k in _SCOPE_SKIP_GROUPS)


def _crew_scope(desc):
    """The scope description of one labor group, without the customer pricing."""
    t = (desc or "").replace("\r\n", "\n").replace("\xa0", " ")
    m = _SCOPE_CUT_FROM.search(t)
    if m:
        t = t[:m.start()]
    keep = []
    for para in re.split(r"\n\s*\n", t):
        if _SCOPE_DROP_PARA.match(para):
            continue
        lines = [ln for ln in para.split("\n") if not _SCOPE_DROP_LINE.search(ln) and not _SCOPE_DAILY_NOTE.match(ln)]
        p2 = "\n".join(lines).strip("\n")
        if p2.strip():
            keep.append(p2.rstrip())
    return "\n\n".join(keep).strip()


_CONT_HEAD = re.compile(r"(?i)^\s*[^\n]{0,60}\bcontinued\b\s*[.\u2026]*\s*(\n|$)")   # "Scope of Work/BOM Continued ....."


def _is_continuation(r):
    """A line with words and nothing else: no item, no amount (a QuickBooks
    description-only line). Estimators put the rest of a labor group's scope on
    one when the group's description runs out of room (#53, 6856: "Scope of
    Work/BOM Continued ...")."""
    dt = r["dt"] or r["detail_type"]
    if dt in ("GroupLineDetail", "SubTotalLineDetail") or r["item_name"]:
        return False
    return not float(r["amount"] or 0) and bool((r["description"] or "").strip())


def _offer_scopes(conn, entity_id, continued=None):
    """{estimate qbo_id: scope of work for its crew offer}: every labor group's
    description (any '… (Labor)' group but mobilization/downtime, joined in
    estimate order), cleaned by _crew_scope; else its Contract Labor lines'
    own descriptions; else its customer memo.
    12/15 (#53): a labor group's scope also takes the description-only lines
    right after it (or inside it), up to the next priced line or group: the
    estimator's "Scope of Work/BOM Continued ..." when the group's own box ran
    out of room. A description-only line before any labor group (the PO /
    ship-to block at the top) is not scope. Pass a set as `continued` to get
    the estimates whose scope took such a line."""
    groups, labor = {}, {}
    blocks, cur = {}, None      # (txn id, group line key, qbo_id) -> {parts, more}; cur = the labor group open now
    for r in conn.execute(text("""
        SELECT t.id AS tid, t.qbo_id, sl.description, sl.line_level, sl.line_key, sl.parent_line_key,
               sl.detail_type, sl.amount,
               JSON_UNQUOTE(JSON_EXTRACT(sl.raw_json, '$.DetailType')) AS dt,
               JSON_UNQUOTE(JSON_EXTRACT(sl.raw_json, '$.GroupLineDetail.GroupItemRef.name')) AS grp,
               sl.item_name
        FROM qbo_sales_transaction_lines sl JOIN qbo_transactions t ON t.id = sl.transaction_id
        WHERE t.entity_type = 'Estimate' AND t.customer_qbo_id = :e
        ORDER BY t.id, sl.id"""), {"e": entity_id}).mappings():
        q = str(r["qbo_id"])
        desc = r["description"] or ""
        top = r["line_level"] != "child"
        if cur is not None and cur[0] != r["tid"]:
            cur = None
        if r["dt"] == "GroupLineDetail" and _is_scope_group(r["grp"]):
            cur = (r["tid"], r["line_key"], q)
            blocks[cur] = {"parts": [_crew_scope(desc)] if desc.strip() else [], "more": False}
            continue
        if cur is not None and _is_continuation(r) and (top or r["parent_line_key"] == cur[1]):
            s = _crew_scope(_CONT_HEAD.sub("", desc, count=1))
            if s:
                blocks[cur]["parts"].append(s)
                blocks[cur]["more"] = True
            continue
        if top:
            cur = None          # a priced line or another group ends the labor group's scope
        if (r["item_name"] or "").startswith("Contract Labor") and desc.strip() and desc.strip() != r["item_name"]:
            s = _crew_scope(desc)
            if s:
                labor.setdefault(q, []).append(s)
    for k, b in blocks.items():
        s = "\n\n".join(x for x in b["parts"] if x)
        if s and s not in groups.setdefault(k[2], []):
            groups[k[2]].append(s)
            if continued is not None and b["more"]:
                continued.add(k[2])
    out = {q: "\n\n".join(v) for q, v in groups.items() if v}
    for q, v in labor.items():
        out.setdefault(q, "\n".join(v))
    for r in conn.execute(text("""
        SELECT qbo_id, JSON_UNQUOTE(JSON_EXTRACT(raw_json, '$.CustomerMemo.value')) FROM qbo_transactions
        WHERE entity_type = 'Estimate' AND customer_qbo_id = :e"""), {"e": entity_id}).all():
        if str(r[0]) not in out and r[1] and r[1] != "null":
            s = _crew_scope(r[1])
            if s:
                out[str(r[0])] = s
    return out


def _daily_rate_labor(conn, entity_id):
    """{estimate qbo_id: {"rate", "days", "total"}} for a daily-rate estimate
    (#28, 2026-12-03): its labor item is a 'Contract Labor - Daily Rate …' one,
    or a labor group's text says "Daily Rate". rate = the crew's cost per day
    (the line's UnitCostPrice, else cost / qty), days = its qty."""
    lines, daily_txt = {}, set()
    for r in conn.execute(text("""
        SELECT t.qbo_id, sl.item_name, sl.qty, sl.cost_amount, sl.amount, sl.description,
               JSON_UNQUOTE(JSON_EXTRACT(sl.raw_json, '$.DetailType')) AS dt,
               JSON_UNQUOTE(JSON_EXTRACT(sl.raw_json, '$.GroupLineDetail.GroupItemRef.name')) AS grp,
               JSON_EXTRACT(sl.raw_json, '$.SalesItemLineDetail.UnitCostPrice') AS ucp
        FROM qbo_sales_transaction_lines sl JOIN qbo_transactions t ON t.id = sl.transaction_id
        WHERE t.entity_type = 'Estimate' AND t.customer_qbo_id = :e
        ORDER BY t.id, sl.id"""), {"e": entity_id}).mappings():
        q = str(r["qbo_id"])
        if r["dt"] == "GroupLineDetail" and _is_scope_group(r["grp"]) and re.search(r"(?i)daily rate", r["description"] or ""):
            daily_txt.add(q)
        if (r["item_name"] or "").startswith("Contract Labor"):
            qty = float(r["qty"] or 0)
            cost = float(r["cost_amount"] if r["cost_amount"] is not None else (r["amount"] or 0))
            try:
                rate = float(r["ucp"]) if r["ucp"] not in (None, "null") else None
            except (TypeError, ValueError):
                rate = None
            if rate is None and qty:
                rate = cost / qty
            if qty > 0 and rate and rate > 0:
                lines.setdefault(q, []).append({"item": r["item_name"], "days": qty, "rate": round(rate, 2)})
    out = {}
    for q, ls in lines.items():
        named = [x for x in ls if "daily rate" in (x["item"] or "").lower()]
        if not named and q not in daily_txt:
            continue
        # the day-rate line: one named Daily Rate, else the most days (8080: 4 days
        # x $1,500, not its 1 x $200 mobilization line)
        best = max(named or ls, key=lambda x: (x["days"], x["rate"] * x["days"]))
        days = int(best["days"]) if float(best["days"]).is_integer() else best["days"]
        out[q] = {"rate": best["rate"], "days": days, "total": round(best["rate"] * best["days"], 2)}
    return out


def _project_offer(conn, entity_id):
    """Current crew job-offer state for the project (surfaced in the crew section)."""
    offers = _offer_rows(conn, "o.entity_id = :e", {"e": entity_id})
    accepted = next((o for o in offers if o["status"] == "accepted"), None)
    current = accepted or next((o for o in offers if o["status"] == "sent"), None)
    labor, scope = _estimate_suggestions(conn, entity_id)
    return {"current": current, "accepted": accepted,
            "suggested_labor": labor, "suggested_scope": scope}


def _qbo_expense_spend(conn, entity_id, crew_vendor_ids):
    """Bills/Purchases tagged to this project (line_customer_qbo_id) that are NOT
    the crew vendor(s) — i.e. materials/rentals/etc. actually spent to date."""
    rows = conn.execute(text("""
        SELECT COALESCE(t.vendor_qbo_id,'') AS v, ROUND(SUM(l.amount),2) AS amt
        FROM qbo_transaction_lines l
        JOIN qbo_transactions t ON t.id = l.transaction_id
        WHERE l.line_customer_qbo_id = :e AND t.entity_type IN ('Bill','Purchase')
        GROUP BY t.vendor_qbo_id
    """), {"e": entity_id}).mappings().all()
    excl = {str(v) for v in (crew_vendor_ids or []) if v}
    total = 0.0
    for r in rows:
        if str(r["v"]) in excl:
            continue
        total += float(r["amt"] or 0)
    return round(total, 2)


# ---------------------------------------------------------------------------
# Tiering
# ---------------------------------------------------------------------------
def _tier_by_burndown(amount, cum_before, paid, committed):
    """Given a line's amount and the cumulative amount before it, decide its tier
    by how far QBO's paid/committed totals reach down the stack."""
    cum_after = cum_before + amount
    if cum_after <= paid + EPS:
        return "realized"
    if cum_after <= committed + EPS:
        return "committed"
    return "scheduled"


# ---------------------------------------------------------------------------
# Compose
# ---------------------------------------------------------------------------
def _compose_invoices(conn, entity_id, books_closed):
    """Project-level invoice roll-up — aggregates ALL per-estimate schedules into
    the summary + flat milestone list the cash view uses. (Per-estimate breakdown
    is in _compose_estimates.)"""
    first = conn.execute(text(
        "SELECT id FROM project_invoice_schedules WHERE entity_id = :e ORDER BY id LIMIT 1"),
        {"e": entity_id}).scalar()
    ms = conn.execute(text("""
        SELECT m.* FROM project_invoice_milestones m
        JOIN project_invoice_schedules s ON s.id = m.schedule_id
        WHERE s.entity_id = :e
        ORDER BY m.invoice_date, m.seq, m.id
    """), {"e": entity_id}).mappings().all()
    estimate_total = round(sum(float(m["amount"] or 0) for m in ms), 2)
    invoiced, open_ar = _qbo_invoiced(conn, entity_id)
    paid = max(0.0, invoiced - open_ar)

    lines, cum = [], 0.0
    for m in ms:
        amt = float(m["amount"] or 0)
        tier = _tier_by_burndown(amt, cum, paid, invoiced)
        if books_closed and tier == "scheduled":
            tier = "realized"  # books closed: nothing left to bill on the plan
        cum += amt
        label = {"realized": "Paid", "committed": "Sent · A/R", "scheduled": "Scheduled"}[tier]
        lines.append({
            "id": m["id"], "seq": m["seq"], "label": m["label"], "pct": float(m["pct"] or 0),
            "invoice_date": str(m["invoice_date"]) if m["invoice_date"] else None,
            "due_date": str(m["due_date"]) if m["due_date"] else None,
            "expected_paid_date": str(m["expected_paid_date"]) if m["expected_paid_date"] else None,
            "amount": amt, "tier": tier, "status_label": label, "edited": bool(m["edited"]),
        })

    if books_closed:
        # Trust actuals: the "contract" for the bar is what was actually invoiced,
        # nothing is left to bill, and we surface the estimate-vs-actual variance.
        total = round(invoiced, 2)
        bar_paid = round(paid, 2)
        bar_ar = round(open_ar, 2)
        bar_sched = 0.0
    else:
        total = estimate_total
        bar_paid = round(min(paid, total), 2)
        bar_ar = round(max(0.0, min(invoiced, total) - bar_paid), 2)
        bar_sched = round(max(0.0, total - bar_paid - bar_ar), 2)
    return {
        "schedule_id": first,
        "contract_value": total,
        "estimate_total": estimate_total,
        "invoiced_qbo": round(invoiced, 2),
        "paid_qbo": round(paid, 2),
        "variance": round(invoiced - estimate_total, 2),
        "milestones": lines,
        "actuals": _actual_invoices(conn, entity_id),
        "summary": {"paid": bar_paid, "ar": bar_ar, "scheduled": bar_sched, "total": round(bar_paid + bar_ar + bar_sched, 2)},
    }


NOT_COUNTED = ("Pending", "Rejected")


def _estimate_statuses(conn, entity_id):
    """estimate qbo_id -> its QuickBooks status (latest copy)."""
    out = {}
    for q, st in conn.execute(text("""
        SELECT qbo_id, txn_status FROM qbo_transactions
        WHERE entity_type = 'Estimate' AND customer_qbo_id = :e ORDER BY id"""), {"e": str(entity_id)}).all():
        out[str(q)] = st or ""
    return out


def _compose_crew(conn, entity_id, meta, crew_vendor_ids, books_closed):
    full_map = _load_schedules(conn, entity_id)
    # 12/11 (Ashley): a schedule on a Pending or Rejected estimate isn't crew pay
    # yet (or ever): it stays listed, marked, but out of the totals, "crew left to
    # pay" and the Cash Flow forecast. Accepted / Converted / Closed count.
    # 12/15 (owner, #58/#59): an older schedule not tied to a current estimate on
    # the job (a Drive sheet's scope file, a deleted estimate) no longer counts
    # either: listed for reference only (crewlines.service.schedule_counts).
    est_st = _estimate_statuses(conn, entity_id)
    not_counted = {eq: (est_st.get(str(eq)) or "older") for eq in full_map
                   if est_st.get(str(eq)) in NOT_COUNTED or str(eq) not in est_st}
    sched_map = {eq: v for eq, v in full_map.items() if eq not in not_counted}
    labor_bills = _crew_labor_bills(conn, entity_id)   # all crews, item-based
    paid = round(sum(b["amount"] for b in labor_bills), 2)
    # 12/11 (housing): housing a crew is paid on its own bill is a Lodging line
    # (not Contract Labor). Up to the housing planned on the crew's lines it is
    # crew pay, so it burns the lines down too (and leaves the Lodging expense).
    try:
        from app.crewlines.service import housing_paid_counted
        housing_paid = housing_paid_counted(conn, entity_id)
    except Exception:  # noqa: BLE001
        housing_paid = 0.0
    paid = round(paid + housing_paid, 2)

    # Multi-crew split (item #3): per-company shares + a COMPANY-LEVEL burn
    # for split estimates. Installment rows stay one-per-date at the full
    # amount; each gains "split":[{company_id,name,pct,amount,paid,remaining}]
    # and each split schedule a per-company "split_summary". Single-crew
    # estimates are untouched (no keys added).
    splits = _crew_splits(conn, entity_id)
    split_by_inst = {}            # installment id -> [share entries]
    if splits:
        company_paid = _company_labor_paid(conn, entity_id)
        split_insts = []          # (inst, allocs) across ALL split schedules
        for eq, (s, insts) in sched_map.items():
            allocs = splits.get(str(eq))
            if allocs and len(allocs) >= 2:
                for i in insts:
                    split_insts.append((i, allocs))
        split_insts.sort(key=lambda x: (x[0].get("pay_date") or "9999", x[0].get("id") or 0))
        cum_by_company = {}
        for (i, allocs) in split_insts:
            shares = _split_shares(i.get("amount"), allocs)
            entries = []
            for a, share in zip(allocs, shares):
                cid = a["company_crew_id"]
                cum = cum_by_company.get(cid, 0.0)
                covered = min(share, max(0.0, company_paid.get(cid, 0.0) - cum))
                cum_by_company[cid] = round(cum + share, 2)
                entries.append({"company_id": cid, "name": a["name"],
                                "pct": a["pct"], "amount": share,
                                "paid": round(covered, 2),
                                "remaining": round(share - covered, 2)})
            split_by_inst[i["id"]] = entries

    # Sum installments that land on the same pay date across all of the project's
    # schedules (main estimate + change orders) — the cash view cares about total
    # crew cash per date, not per estimate.
    # Tier each installment by a single burn-down across the whole project (paid
    # QBO fills the earliest pay dates first). Installments are grouped by estimate
    # for display + editing, but the tiering order is global by pay_date.
    flat = []
    for est_qbo, (s, insts) in sched_map.items():
        for i in insts:
            flat.append((i, s))
    flat.sort(key=lambda x: (x[0].get("pay_date") or "9999", x[0].get("id") or 0))
    estimate_total = round(sum(float(i["amount"] or 0) for (i, _) in flat), 2)
    tier_by_id, cum = {}, 0.0
    for (i, _s) in flat:
        amt = float(i["amount"] or 0)
        tier_by_id[i["id"]] = "realized" if (books_closed or cum + amt <= paid + EPS) else "scheduled"
        cum += amt

    def _inst_out(i):
        t = tier_by_id.get(i["id"], "scheduled")
        out = {
            "id": i["id"], "seq": i["seq"], "pay_date": i.get("pay_date"),
            "amount": float(i["amount"] or 0), "note": i.get("note"),
            "tier": t, "status_label": "Paid" if t == "realized" else "Scheduled",
            "edited": bool(i.get("edited")),
            # 12/11: the line's own crew when it names one (crew pay lines)
            "crew_id": i.get("crew_id"), "line_crew_name": i.get("crew_name"),
        }
        if i["id"] in split_by_inst:
            out["split"] = split_by_inst[i["id"]]
        return out

    crew_name = None
    schedules, flat_lines = [], []
    for est_qbo, (s, insts) in sorted(full_map.items(), key=lambda kv: (kv[1][0] or {}).get("estimate_doc_number") or ""):
        if not s:
            continue
        if est_qbo in not_counted:
            why = {"Pending": "pending", "older": "older"}.get(not_counted[est_qbo], "rejected")
            lbl = "Not counted (older schedule, not on a current estimate)" if why == "older" else f"Not counted ({why} estimate)"
            out_insts = [{"id": i["id"], "seq": i["seq"], "pay_date": i.get("pay_date"), "amount": float(i["amount"] or 0),
                          "note": i.get("note"), "tier": "not_counted",
                          "status_label": lbl, "edited": bool(i.get("edited"))} for i in insts]
            schedules.append({
                "schedule_id": s["id"], "estimate_qbo_id": s.get("estimate_qbo_id"),
                "estimate_doc_number": s.get("estimate_doc_number"),
                "crew_id": s.get("crew_id"), "crew_name": s.get("crew_name"),
                "start_date": s.get("start_date"), "end_date": s.get("end_date"),
                "contract_labor": s.get("contract_labor"), "installments": out_insts,
                "subtotal": round(sum(x["amount"] for x in out_insts), 2), "not_counted": why})
            continue
        if s.get("crew_name"):
            crew_name = crew_name or s["crew_name"]
        out_insts = [_inst_out(i) for i in insts]
        flat_lines.extend(out_insts)
        sched_out = {
            "schedule_id": s["id"], "estimate_qbo_id": s.get("estimate_qbo_id"),
            "estimate_doc_number": s.get("estimate_doc_number"),
            "crew_id": s.get("crew_id"), "crew_name": s.get("crew_name"),
            "start_date": s.get("start_date"), "end_date": s.get("end_date"),
            "contract_labor": s.get("contract_labor"),
            "installments": out_insts,
            "subtotal": round(sum(x["amount"] for x in out_insts), 2),
        }
        # split mode: per-company subtotals for THIS estimate's schedule
        allocs = splits.get(str(s.get("estimate_qbo_id"))) if splits else None
        if allocs and len(allocs) >= 2:
            summary = {a["company_crew_id"]: {"company_id": a["company_crew_id"],
                                              "name": a["name"], "pct": a["pct"],
                                              "scheduled": 0.0, "paid": 0.0,
                                              "remaining": 0.0} for a in allocs}
            for x in out_insts:
                for se in x.get("split") or []:
                    row = summary.get(se["company_id"])
                    if row:
                        row["scheduled"] = round(row["scheduled"] + se["amount"], 2)
                        row["paid"] = round(row["paid"] + se["paid"], 2)
                        row["remaining"] = round(row["remaining"] + se["remaining"], 2)
            sched_out["split_summary"] = [summary[a["company_crew_id"]] for a in allocs]
        schedules.append(sched_out)

    if books_closed:
        total = round(paid, 2)          # actual paid is the truth
        bar_paid = round(paid, 2)
        bar_sched = 0.0
    else:
        total = estimate_total
        bar_paid = round(min(paid, total), 2)
        bar_sched = round(max(0.0, total - bar_paid), 2)
    # crews actually paid in QBO (any vendor) — surfaces multi-crew reality
    paid_by_vendor = {}
    for b in labor_bills:
        paid_by_vendor[b["vendor"]] = round(paid_by_vendor.get(b["vendor"], 0) + b["amount"], 2)
    return {
        "contract_labor": total,
        "estimate_total": estimate_total,
        "paid_qbo": round(paid, 2),
        "housing_paid": housing_paid,
        "variance": round(paid - estimate_total, 2),
        "crew_name": crew_name,
        "schedules": schedules,       # grouped by estimate, each editable
        "installments": flat_lines,   # flattened, for the contribution strip
        "actuals": labor_bills,       # actual crew (Contract Labor) bills from QBO
        "paid_by_vendor": paid_by_vendor,
        "vendor_available": bool(crew_vendor_ids),
        "summary": {"paid": bar_paid, "scheduled": bar_sched, "total": round(bar_paid + bar_sched, 2)},
    }


def _schedule_context(conn, entity_id, sched_map):
    """(orphans, covered_by) for the project's crew payment schedules.
    orphans     estimate ids of schedules whose estimate is no longer a QuickBooks
                estimate on this job (deleted, or its number now belongs to another
                customer's estimate: 5184's #7115). 'gs-' keys are sheet scope files,
                never estimates, so they are not orphans.
    covered_by  estimate id -> {"doc", "file"}: a 'sheet_covered' schedule ($0,
                folded into the job's Drive Payment Schedule) and the schedule that
                holds that sheet's rows (same source file)."""
    on_job = {str(r[0]) for r in conn.execute(text(
        "SELECT DISTINCT qbo_id FROM qbo_transactions WHERE entity_type = 'Estimate' AND customer_qbo_id = :e"),
        {"e": entity_id}).all()}
    orphans = {str(eq) for eq in sched_map if eq and not str(eq).startswith("gs-") and str(eq) not in on_job}
    holders = {}
    for eq, (s, insts) in sched_map.items():
        if s and s.get("source") == "sheet" and s.get("source_file_id") and insts:
            holders.setdefault(s["source_file_id"], s)
    covered = {}
    for eq, (s, _i) in sched_map.items():
        if s and s.get("source") == "sheet_covered":
            h = holders.get(s.get("source_file_id"))
            covered[str(eq)] = {"doc": (h or {}).get("estimate_doc_number"),
                                "file": (h or s).get("source_file_name")}
    return orphans, covered


def _tier_installments(by_date, paid, books_closed, undated=0.0):
    """Burn a crew rollup's bi-weekly lumps down against what was ACTUALLY paid to
    this crew — earliest dates fill first, splitting the boundary lump (partial).
    Status reflects real payment even on a closed project: if this crew wasn't paid
    (e.g. the work went to another crew), it shows unpaid, not a blanket "Paid"."""
    out, cum = [], 0.0
    for idx, d in enumerate(sorted(by_date.keys())):
        amt = by_date[d]
        covered = min(amt, max(0.0, paid - cum))
        cum += amt
        if covered >= amt - EPS:
            tier, label = "realized", "Paid"
        elif covered > EPS:
            tier, label = "partial", f"Partial · ${round(covered):,} paid"
        elif books_closed:
            tier, label = "scheduled", "Not paid"   # closed project, this crew unpaid
        else:
            tier, label = "scheduled", "Scheduled"
        out.append({"seq": idx + 1, "pay_date": d, "amount": amt, "tier": tier,
                    "paid": round(covered, 2), "remaining": round(amt - covered, 2),
                    "status_label": label})
    # 2026-11-24 (owner, 5184): rows with no pay date ("Phase 3 - TBD") were left
    # out, so the dated rows didn't add up to the labor. They show last, burn last.
    if undated > EPS:
        amt = round(undated, 2)
        covered = min(amt, max(0.0, paid - cum))
        if covered >= amt - EPS:
            tier, label = "realized", "Paid"
        elif covered > EPS:
            tier, label = "partial", f"Partial · ${round(covered):,} paid"
        elif books_closed:
            tier, label = "undated", "Not paid"
        else:
            tier, label = "undated", "Needs a date"
        out.append({"seq": len(out) + 1, "pay_date": None, "undated": True, "amount": amt, "tier": tier,
                    "paid": round(covered, 2), "remaining": round(amt - covered, 2), "status_label": label})
    return out


def _compose_crew_rollups(conn, entity_id, books_closed):
    """Crew payments grouped into rollups by assigned crew: per-estimate schedules
    for one crew are summed into a single lump per pay date and burned down against
    that crew's actual QBO Contract-Labor bills (partial fills the earliest date).
    Contract-Labor paid to a vendor that ISN'T an assigned crew (no crew assigned,
    or paid to a different vendor — common on legacy projects picked up as-is) is
    kept in a separate 'Other crews paid' group, so every crew and every dollar is
    represented and the totals reconcile — without mis-crediting an assigned crew."""
    from app.payments.routes import _crew_vendor
    sched_map = _load_schedules(conn, entity_id)
    paid_rows = conn.execute(text("""
        SELECT t.vendor_qbo_id AS vid,
               JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.VendorRef.name')) AS vendor,
               ROUND(SUM(l.amount), 2) AS amt
        FROM qbo_transaction_lines l JOIN qbo_transactions t ON t.id = l.transaction_id
        WHERE l.line_customer_qbo_id = :e AND t.entity_type = 'Bill'
          AND JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')) LIKE 'Contract Labor%'
          AND t.vendor_qbo_id IS NOT NULL
        GROUP BY t.vendor_qbo_id, vendor
    """), {"e": entity_id}).mappings().all()
    paid_by_vid = {str(r["vid"]): float(r["amt"] or 0) for r in paid_rows}
    vendor_name = {str(r["vid"]): (r["vendor"] or "—") for r in paid_rows}
    offers = _offer_rows(conn, "o.entity_id = :e", {"e": entity_id})

    # CR3: offers point at COMPANIES — match a rollup's offer at the company
    # level so legacy child-keyed rollups still find their (re-targeted) offer.
    parent_of = {int(r["id"]): (int(r["parent_id"]) if r["parent_id"] is not None else int(r["id"]))
                 for r in conn.execute(text("SELECT id, parent_id FROM work_crews")).mappings().all()}

    # Multi-crew split (item #3): a split estimate contributes a SHARE to each
    # allocated company's rollup (labor + per-date lumps per the pcts, last
    # allocation absorbing rounding) instead of landing whole on the header
    # crew — so each company's rollup burns against ITS OWN vendor's bills and
    # the totals still sum to the full schedule.
    splits = _crew_splits(conn, entity_id)
    orphans, covered_by = _schedule_context(conn, entity_id, sched_map)

    groups = {}

    def _group_for(cid, crew_name):
        g = groups.setdefault(cid, {"crew_id": cid, "crew_name": crew_name,
                                    "estimates": [], "labor": 0.0, "by_date": {}, "undated": 0.0,
                                    "orphan_labor": 0.0, "vid": None})
        g["vid"] = str(_crew_vendor(conn, cid)) if cid else None
        return g

    def _sched_labor(s, insts):
        # 2026-11-22 (Ashley, 7607): the roll-up's contract labor is what the
        # payment rows add up to (what the forecast pays); the schedule's stored
        # contract value can be a stale Drive-sheet number ($7,000 vs $1,400)
        if insts:
            return round(sum(float(i["amount"] or 0) for i in insts), 2)
        return round(float(s.get("contract_labor") or 0), 2)

    co_of = {int(r["id"]): (int(r["parent_id"]) if r["parent_id"] is not None else int(r["id"]))
             for r in conn.execute(text("SELECT id, parent_id FROM work_crews")).mappings().all()}
    cname = {int(r["id"]): r["name"] for r in conn.execute(text("SELECT id, name FROM work_crews")).mappings().all()}
    for eq, (s, insts) in sched_map.items():
        if not s:
            continue
        allocs = splits.get(str(eq))
        if any(i.get("own_crew") for i in insts) and not (allocs and len(allocs) >= 2):
            # 12/11 (crew pay lines): lines naming their own crew go to that crew's
            # roll-up; the rest follow the estimate's crew, as before
            sc = s.get("crew_id")
            parts = {}
            for i in insts:
                own = i.get("crew_id") if i.get("own_crew") else None
                if own and sc and co_of.get(int(own)) == co_of.get(int(sc)):
                    own = None
                k = int(own) if own else sc
                parts.setdefault(k, []).append(i)
            for k, mine in parts.items():
                g = _group_for(k, s.get("crew_name") if k == sc else cname.get(int(k)) if k else None)
                lab = round(sum(float(i["amount"] or 0) for i in mine), 2)
                g["estimates"].append({"doc": s.get("estimate_doc_number"), "qbo_id": eq, "labor": lab,
                                       "orphan": str(eq) in orphans, "covered_by": covered_by.get(str(eq))})
                g["labor"] = round(g["labor"] + lab, 2)
                g["housing"] = round(g.get("housing", 0.0) + sum(float(i.get("housing") or 0) for i in mine), 2)
                if str(eq) in orphans:
                    g["orphan_labor"] = round(g["orphan_labor"] + lab, 2)
                for i in mine:
                    d = i.get("pay_date")
                    if d:
                        g["by_date"][d] = round(g["by_date"].get(d, 0.0) + float(i["amount"] or 0), 2)
                    else:
                        g["undated"] = round(g["undated"] + float(i["amount"] or 0), 2)
            continue
        if allocs and len(allocs) >= 2:
            labor_shares = _split_shares(_sched_labor(s, insts), allocs)
            inst_shares = {i["id"]: _split_shares(i.get("amount"), allocs) for i in insts}
            for idx, a in enumerate(allocs):
                g = _group_for(a["company_crew_id"], a["name"])
                g["estimates"].append({"doc": s.get("estimate_doc_number"), "qbo_id": eq,
                                       "labor": labor_shares[idx], "split_pct": a["pct"],
                                       "orphan": str(eq) in orphans, "covered_by": covered_by.get(str(eq))})
                g["labor"] = round(g["labor"] + labor_shares[idx], 2)
                if str(eq) in orphans:
                    g["orphan_labor"] = round(g["orphan_labor"] + labor_shares[idx], 2)
                for i in insts:
                    d = i.get("pay_date")
                    if d:
                        g["by_date"][d] = round(g["by_date"].get(d, 0.0) + inst_shares[i["id"]][idx], 2)
                    else:
                        g["undated"] = round(g["undated"] + inst_shares[i["id"]][idx], 2)
            continue
        cid = s.get("crew_id")
        g = _group_for(cid, s.get("crew_name"))
        g["estimates"].append({"doc": s.get("estimate_doc_number"), "qbo_id": eq,
                               "labor": _sched_labor(s, insts),
                               "orphan": str(eq) in orphans, "covered_by": covered_by.get(str(eq))})
        g["labor"] = round(g["labor"] + _sched_labor(s, insts), 2)
        g["housing"] = round(g.get("housing", 0.0) + sum(float(i.get("housing") or 0) for i in insts), 2)
        if str(eq) in orphans:
            g["orphan_labor"] = round(g["orphan_labor"] + _sched_labor(s, insts), 2)
        for i in insts:
            d = i.get("pay_date")
            if d:
                g["by_date"][d] = round(g["by_date"].get(d, 0.0) + float(i["amount"] or 0), 2)
            else:
                g["undated"] = round(g["undated"] + float(i["amount"] or 0), 2)

    matched_vids = {g["vid"] for g in groups.values() if g["vid"]}
    null_group = next((g for g in groups.values() if g["crew_id"] is None), None)
    unmatched = {v: a for v, a in paid_by_vid.items() if v not in matched_vids}
    unmatched_total = round(sum(unmatched.values()), 2)

    # A vendor backing SEVERAL rollups (e.g. a split company + another estimate
    # keyed to that company's lead) is a shared pool: each group draws up to its
    # scheduled labor, the LAST one absorbs any overage — so total_paid stays
    # the real vendor total instead of double-counting it per group. A vendor
    # backing a single rollup keeps today's behavior (full vendor total).
    vid_members = {}
    for cid, g in groups.items():
        if g["vid"]:
            vid_members.setdefault(g["vid"], []).append(cid)
    shared_paid = {}
    for vid, members in vid_members.items():
        if len(members) < 2:
            continue
        pool = paid_by_vid.get(vid, 0.0)
        for idx, mcid in enumerate(members):
            take = pool if idx == len(members) - 1 else min(groups[mcid]["labor"], pool)
            shared_paid[mcid] = round(take, 2)
            pool = round(pool - take, 2)

    # 12/11 (housing): the crew's own Lodging lines pay its housing, up to the
    # housing on its lines (same rule as _compose_crew)
    lodg_by_vid = {}
    try:
        from app.crewlines.service import crew_lodging_paid
        for x in crew_lodging_paid(conn, entity_id):
            lodg_by_vid[x["vendor_qbo_id"]] = round(lodg_by_vid.get(x["vendor_qbo_id"], 0.0) + x["amount"], 2)
    except Exception:  # noqa: BLE001
        pass
    out = []
    for cid, g in groups.items():
        if cid in shared_paid:
            paid = shared_paid[cid]
        else:
            paid = paid_by_vid.get(g["vid"], 0.0) if g["vid"] else 0.0
        if g["vid"] and g.get("housing", 0.0) > EPS and lodg_by_vid.get(g["vid"]):
            paid = round(paid + min(g["housing"], lodg_by_vid[g["vid"]]), 2)
        if cid is None:               # unassigned rollup absorbs the unmatched cash
            paid = round(paid + unmatched_total, 2)
        g_company = parent_of.get(int(cid)) if cid else None
        crew_offer = next((o for o in offers
                           if o.get("company_id") is not None and g_company is not None
                           and int(o["company_id"]) == g_company
                           and o["status"] in ("accepted", "sent")), None)
        tiers = _tier_installments(g["by_date"], paid, books_closed, g["undated"])
        out.append({
            "crew_id": cid, "crew_name": g["crew_name"],
            "estimates": sorted(g["estimates"], key=lambda x: x["doc"] or ""),
            "labor": g["labor"], "paid_qbo": round(paid, 2),
            "remaining": round(max(0.0, g["labor"] - paid), 2),
            # 2026-11-24 (owner): the header says it all, no math: paid, dated rows
            # still to pay, rows with no date yet, of the labor
            "scheduled_left": round(sum(t["remaining"] for t in tiers if not t.get("undated")), 2),
            "undated_left": round(sum(t["remaining"] for t in tiers if t.get("undated")), 2),
            "orphan_labor": g["orphan_labor"],
            "installments": tiers,
            "offer": crew_offer, "is_other": False,
        })
    out.sort(key=lambda x: -x["labor"])

    # Unmatched crew cash not absorbed by a null-crew rollup → its own group.
    if unmatched_total > EPS and null_group is None:
        out.append({
            "crew_id": None, "crew_name": "Other crews paid (not assigned)",
            "estimates": [], "labor": 0.0, "paid_qbo": unmatched_total, "remaining": 0.0,
            "installments": [], "offer": None, "is_other": True,
            "vendors": sorted([{"vendor": vendor_name[v], "amount": round(a, 2)}
                               for v, a in unmatched.items()], key=lambda x: -x["amount"]),
        })

    return {"rollups": out,
            "total_labor": round(sum(g["labor"] for g in out), 2),
            "total_paid": round(sum(g["paid_qbo"] for g in out), 2),
            # schedules on estimates no longer on this job in QuickBooks: in the
            # total above, shown labeled (never silently counted or dropped)
            "orphan_labor": round(sum(g.get("orphan_labor") or 0 for g in out), 2)}


def _compose_expenses(conn, entity_id, books_closed, start=None, end=None):
    items = conn.execute(text("""
        SELECT id, category, description, amount, expense_date, status, note, sort_order, edited
        FROM project_expense_items WHERE entity_id = :e ORDER BY sort_order, expense_date, id
    """), {"e": entity_id}).mappings().all()
    # 12/28 (owner, 5323): the estimate is what the accepted estimates have today,
    # change orders included, like Cash Flow. The items are what the estimates had
    # when the schedule was first made; they're only the fallback.
    try:
        est_cost = {k: float(v or 0) for k, v in (_estimate_costs_by_category(conn, entity_id) or {}).items()}
    except Exception:  # noqa: BLE001
        est_cost = None
    estimate_total = round(sum(est_cost.values()) if est_cost is not None else sum(float(i["amount"] or 0) for i in items), 2)
    actuals = _actual_expenses(conn, entity_id)
    # Spend = the real (non-crew) QBO bills/purchases we actually list as actuals,
    # so the bar and the drill-down always reconcile to the same number.
    spent = round(sum(a["amount"] for a in actuals), 2)

    lines = []
    for i in items:
        st = (i["status"] or "planned").lower()
        tier = {"paid": "realized", "ordered": "committed"}.get(st, "estimated")
        if books_closed:
            tier = "realized"
        lines.append({
            "id": i["id"], "category": i["category"], "description": i["description"],
            "amount": float(i["amount"] or 0),
            "expense_date": str(i["expense_date"]) if i["expense_date"] else None,
            "status": i["status"], "note": i["note"], "edited": bool(i["edited"]),
            "tier": tier,
            "status_label": {"realized": "Paid", "committed": "Bill · A/P"}.get(tier, "Allocated"),
        })

    # Overspend surfaces explicitly: if actual QBO spend exceeds the estimate, the
    # bar shows the estimate as spent + an "over" segment; otherwise estimate less
    # what's been spent is still "allocated".
    over = round(max(0.0, spent - estimate_total), 2)
    if books_closed:
        base = round(min(spent, estimate_total), 2) if estimate_total else 0.0
        bar_committed = base
        bar_allocated = 0.0
    else:
        bar_committed = round(min(spent, estimate_total), 2)
        bar_allocated = round(max(0.0, estimate_total - spent), 2)

    # Per-category estimated-vs-actual, so the UI can lay the two side by side.
    # Estimated = the accepted estimates' cost; actual = the categorized QBO bills.
    # Every type the schedule was made with stays listed, even at $0.
    cat_est, cat_act = {}, {}
    for i in items:
        c = i["category"] or "Other"
        cat_est[c] = round(cat_est.get(c, 0.0) + float(i["amount"] or 0), 2)
    cat_acts = {}
    for a in actuals:
        c = a["category"] or "Other"
        cat_act[c] = round(cat_act.get(c, 0.0) + a["amount"], 2)
        cat_acts.setdefault(c, []).append(a)
    if est_cost is not None:
        cat_est = {c: round(est_cost.get(c, 0.0), 2) for c in set(cat_est) | set(cat_act)}
    # per-category schedule mode override (weekly spread | lump at project end)
    # Stored, editable weekly schedule per category (like invoices / crew). Each
    # category's actual bills tier off it (earliest weeks fill first → Paid), so
    # only the still-scheduled rows count toward the cash-flow forecast.
    inst_by_cat = {}
    for r in conn.execute(text("""
        SELECT id, category, seq, week_of, expected_paid_date, amount, edited, basis, estimate_qbo_id,
               amount_edited, app_week_of, app_expected_paid_date, app_amount
        FROM project_expense_installments WHERE entity_id=:e
        ORDER BY category, estimate_qbo_id IS NOT NULL, CASE WHEN estimate_qbo_id IS NULL THEN seq ELSE 0 END, week_of, seq, id
    """), {"e": entity_id}).mappings().all():
        inst_by_cat.setdefault(r["category"], []).append(r)
    # 12/29 (owner, 4456): a type with rows is listed even when no item was saved for
    # it, or its dated rows sit in Cash Flow's Not scheduled
    for c in inst_by_cat:
        cat_est.setdefault(c, round((est_cost or {}).get(c, 0.0), 2))

    # 12/22 (owner): once a type's spend passes its estimate, rows still ahead count
    # in full (crewlines.service._burn_dated); rows whose date passed are covered as before.
    _est_by_cat = est_cost or {}

    def _covered_dated(cat):
        from app.crewlines.service import _burn_dated
        ls = [{"id": r["id"], "pay_date": str(r["week_of"]) if r["week_of"] else None,
               "amt": float(r["amount"] or 0), "paid": 0.0} for r in inst_by_cat.get(cat, [])]
        _burn_dated(sorted(ls, key=lambda x: x["pay_date"] or "9999"), cat_acts.get(cat, []), "amt", "paid")
        return {x["id"]: x["paid"] for x in ls}

    def _cat_weekly(cat, actual):
        # Burn each category's weekly plan down against ACTUAL spend — earliest
        # weeks fill first, splitting the boundary week (partial). On a closed
        # project, weeks the money never reached show "Not spent", not "Paid".
        out, cum = [], 0.0
        dated = _covered_dated(cat) if actual > float(_est_by_cat.get(cat) or 0) + 1.0 else None
        for r in inst_by_cat.get(cat, []):
            amt = float(r["amount"] or 0)
            covered = dated[r["id"]] if dated is not None else min(amt, max(0.0, actual - cum))
            cum += amt
            if covered >= amt - EPS:
                tier, label = "realized", "Paid"
            elif covered > EPS:
                tier, label = "partial", f"Partial · ${round(covered):,} spent"
            elif books_closed:
                tier, label = "scheduled", "Not spent"
            else:
                tier, label = "scheduled", "Scheduled"
            out.append({"id": r["id"], "seq": r["seq"],
                        "week_of": str(r["week_of"]) if r["week_of"] else None,
                        # 0079: when the cash actually goes out (blank = week_of)
                        "expected_paid_date": str(r["expected_paid_date"]) if r["expected_paid_date"] else None,
                        "amount": amt, "tier": tier, "edited": bool(r["edited"]),
                        "amount_edited": bool(r["amount_edited"]),
                        # 2026-11-19: what the app planned, so an edited row can go back to it
                        "app": ({"week_of": str(r["app_week_of"]) if r["app_week_of"] else None,
                                 "expected_paid_date": str(r["app_expected_paid_date"]) if r["app_expected_paid_date"] else None,
                                 "amount": float(r["app_amount"])} if r["app_amount"] is not None else None),
                        "basis": r["basis"], "estimate_qbo_id": r["estimate_qbo_id"],
                        "estimate_doc": est_doc.get(str(r["estimate_qbo_id"])) if r["estimate_qbo_id"] else None,
                        "paid": round(covered, 2), "status_label": label})
        return out

    # 2026-11-18: what each estimate plans per item (rows made before this belong
    # to the whole project)
    est_doc = {str(x["qbo_id"]): x["doc_number"] for x in _estimates_for_billing(conn, entity_id)}

    # 2026-11-19 (owner): each plan (item x estimate) should add up to what the
    # estimate has for it; when it doesn't, the card says so (Re-balance / Keep it).
    from app.expenses.routes import _estimate_costs_by_estimate, whole_project_target
    per_est = _estimate_costs_by_estimate(conn, entity_id) or {}
    kept = {(r[0], r[1] or ""): float(r[2]) for r in conn.execute(text(
        "SELECT category, estimate_qbo_id, total FROM project_expense_sum_ok WHERE entity_id = :e"), {"e": entity_id}).all()}

    def _by_est(cat):
        tot = {}
        for r in inst_by_cat.get(cat, []):
            k = str(r["estimate_qbo_id"]) if r["estimate_qbo_id"] else ""
            tot[k] = tot.get(k, 0.0) + float(r["amount"] or 0)
        out = []
        for k, v in tot.items():
            target = (float((per_est.get(k) or {}).get(cat) or 0) if k else whole_project_target(per_est, cat, set(tot)))
            out.append({"estimate_qbo_id": k or None, "doc": est_doc.get(k) if k else None, "planned": round(v, 2),
                        "target": round(target, 2), "kept_total": kept.get((cat, k)),
                        "rows": sum(1 for r in inst_by_cat.get(cat, []) if (str(r["estimate_qbo_id"] or "")) == k)})
        return out
    # 0086: say how the lodging dates were estimated (Hotel Engine's measured calendar)
    from app.assumptions.calibrate import lodging_billing
    lb = lodging_billing(conn) if "Lodging" in inst_by_cat else None
    lodging_note = (
        f"Estimated dates. This job's lodging estimate is spread over its scheduled nights. "
        f"Hotel Engine bills each month's stays on one statement dated about the {lb.get('bill_day', 11)}th "
        f"of the following month, and OPI pays it about {round(lb.get('paid_lag_days') or 0)} days later "
        f"(measured from Hotel Engine's recent bills; see the Assumptions page). "
        f"When the real statement posts in QuickBooks, it replaces these estimates."
    ) if lb else None
    by_category = [
        {"category": c, "estimated": round(cat_est.get(c, 0.0), 2),
         "timing_note": lodging_note if c == "Lodging" else None,
         "actual": round(cat_act.get(c, 0.0), 2),
         "variance": round(cat_act.get(c, 0.0) - cat_est.get(c, 0.0), 2),
         "remaining": round(max(0.0, cat_est.get(c, 0.0) - cat_act.get(c, 0.0)), 2),
         "weekly": _cat_weekly(c, cat_act.get(c, 0.0)),
         "by_estimate": _by_est(c),
         "actuals": cat_acts.get(c, [])}
        for c in sorted(set(cat_est) | set(cat_act))
    ]
    # 12/18 (owner, 6304): what Cash Flow shows as Not scheduled for each type, the
    # same sum: the accepted estimates' cost for it, less QuickBooks, less what's
    # still planned on a date. Display only (the forecast computes its own).
    est_cost = est_cost or {}
    for x in by_category:
        owed = 0.0
        for w in x.get("weekly") or []:
            if w.get("tier") == "scheduled":
                owed += float(w.get("amount") or 0)
            elif w.get("tier") == "partial":
                owed += max(0.0, float(w.get("amount") or 0) - float(w.get("paid") or 0))
        base = float(est_cost.get(x["category"]) or 0)
        x["estimate_cost"] = round(base, 2)
        x["not_scheduled"] = round(max(0.0, base - float(x["actual"] or 0) - owed), 2)
    have = {x["category"] for x in by_category}
    for c, base in sorted(est_cost.items()):
        if c not in have and float(base or 0) > EPS:
            by_category.append({"category": c, "estimated": round(float(base), 2), "timing_note": None, "actual": 0.0,
                                "variance": round(-float(base), 2), "remaining": round(float(base), 2), "weekly": [], "by_estimate": [], "actuals": [],
                                "estimate_cost": round(float(base), 2), "not_scheduled": round(float(base), 2)})
    # 12/11 (owner + Ashley): housing paid to crews comes out of the one Lodging
    # budget. The planned rows above stay the hotel plan (budget less the crew
    # housing, so Cash Flow counts each dollar once); this says how the whole
    # budget is used: hotels OPI books, housing paid to crews, housing still
    # committed to crews (on unpaid crew pay lines), and what's left.
    lod = next((x for x in by_category if x["category"] == "Lodging"), None)
    try:
        from app.crewlines.service import counted_housing
        hz_sched = round(counted_housing(conn, entity_id), 2)
    except Exception:  # noqa: BLE001
        hz_sched = 0.0
    hz_paid = round(sum(float(a.get("crew_housing") or 0) for a in actuals), 2)
    if lod is not None and (hz_sched > EPS or hz_paid > EPS):
        full = round(float((_estimate_costs_by_category(conn, entity_id, net_housing=False) or {}).get("Lodging") or 0), 2)
        hotel = round(float(lod["actual"] or 0), 2)
        crew_part = max(hz_sched, hz_paid)
        hotel_plan = round(sum(float(r["amount"] or 0) for r in inst_by_cat.get("Lodging", [])), 2)
        lod["housing"] = {"budget": full, "hotel_actual": hotel, "hotel_planned": hotel_plan,
                          "crew_scheduled": hz_sched, "crew_paid": hz_paid,
                          "crew_committed": round(max(0.0, hz_sched - hz_paid), 2),
                          "left": round(max(0.0, full - hotel - crew_part), 2),
                          "over": round(max(0.0, hotel + crew_part - full), 2) if full > EPS else 0.0}
    return {
        "estimate_total": estimate_total,
        "spent_qbo": round(spent, 2),
        "over": over,
        "variance": round(spent - estimate_total, 2),
        "items": lines,
        "actuals": actuals,
        "by_category": by_category,
        "categories": CATEGORIES,
        "summary": {"committed": bar_committed, "allocated": bar_allocated, "over": over,
                    "total": estimate_total},
    }


@router.post("/project/{entity_id}/regenerate")
def regenerate(entity_id: str, force: bool = False, user=Depends(get_current_user)):
    """Refresh the schedules from the current estimate + assignment dates.

    Default (Refresh): edit-PRESERVING — a schedule that has any hand-edited row
    is left untouched; only untouched schedules are rebuilt, and brand-new
    estimates get their schedule created. This is what the app calls when it
    detects drift, so the office rarely has to think about it.

    force=true (Rebuild all): discard everything and rebuild from scratch.
    2026-12-04 (#36): admins only - it wipes the office's edits.
    """
    _require(user)
    if force and (user or {}).get("role") != ADMIN_ROLE:
        raise HTTPException(status_code=403, detail="Only an admin can discard and rebuild every schedule")
    with engine.begin() as conn:
        ctx = _project_ctx(conn, entity_id)
        if not ctx:
            raise HTTPException(status_code=404, detail="Project not found")
        meta = _project_meta(conn, entity_id) or {}

        # invoices — per estimate schedule; rebuild each unless a milestone was hand-edited
        for isid in conn.execute(text("SELECT id FROM project_invoice_schedules WHERE entity_id=:e"),
                                 {"e": entity_id}).scalars().all():
            # aligned-to-QBO rows (qbo_invoice_id) count as kept, like hand edits
            inv_edited = conn.execute(text(
                "SELECT MAX(edited OR qbo_invoice_id IS NOT NULL) FROM project_invoice_milestones WHERE schedule_id=:s"),
                {"s": isid}).scalar()
            if force or not inv_edited:
                conn.execute(text("DELETE FROM project_invoice_milestones WHERE schedule_id=:s"), {"s": isid})
                conn.execute(text("DELETE FROM project_invoice_schedules WHERE id=:s"), {"s": isid})

        # crew — per estimate schedule; keep any that has an edited installment,
        # and (2026-12-03 #22c) any the office cleared to zero rows: "Build from
        # dates" on that estimate brings it back, Refresh doesn't.
        crew_rebuilt = crew_kept = 0
        for cs, n_rows, cs_edited in conn.execute(text("""
                SELECT s.id, COUNT(i.id), MAX(i.edited) FROM project_payment_schedules s
                LEFT JOIN project_payment_installments i ON i.schedule_id = s.id
                WHERE s.entity_id=:e GROUP BY s.id"""), {"e": entity_id}).all():
            if force or (n_rows and not cs_edited):
                conn.execute(text("DELETE FROM project_payment_installments WHERE schedule_id=:s"), {"s": cs})
                conn.execute(text("DELETE FROM project_payment_schedules WHERE id=:s"), {"s": cs})
                crew_rebuilt += 1
            else:
                crew_kept += 1

        # expenses — keep if any item was hand-edited
        exp_edited = conn.execute(text(
            "SELECT MAX(edited) FROM project_expense_items WHERE entity_id=:e"), {"e": entity_id}).scalar()
        if force or not exp_edited:
            conn.execute(text("DELETE FROM project_expense_items WHERE entity_id=:e"), {"e": entity_id})
        # expense weekly schedule — rebuild per category unless that category has an edited row
        for cat in conn.execute(text(
            "SELECT DISTINCT category FROM project_expense_installments WHERE entity_id=:e"),
            {"e": entity_id}).scalars().all():
            cat_edited = conn.execute(text(
                "SELECT MAX(edited) FROM project_expense_installments WHERE entity_id=:e AND category=:c"),
                {"e": entity_id, "c": cat}).scalar()
            if force or not cat_edited:
                conn.execute(text("DELETE FROM project_expense_installments WHERE entity_id=:e AND category=:c"),
                             {"e": entity_id, "c": cat})

        # re-create whatever is now missing (untouched-and-cleared, or brand-new estimate)
        _ensure_estimate_billing(conn, entity_id, _default_crew_for_project(conn, entity_id, meta))
        _apply_assignment_default_crew(conn, entity_id)   # #4: single assigned company fills blanks
        _ensure_invoice_schedules(conn, entity_id, ctx)
        _ensure_crew_schedules(conn, entity_id, ctx, meta)
        _ensure_expense_items(conn, entity_id, ctx)
        _ensure_expense_installments(conn, entity_id, ctx)
        headers = _sync_crew_headers(conn, entity_id, ctx)
    record_audit(user, "billing.regenerate", "project", entity_id, ctx.get("name"),
                 {"entity_id": entity_id, "force": bool(force), "crew_rebuilt": crew_rebuilt,
                  "crew_kept": crew_kept, "crew_headers_redated": headers})
    return get_bundle(entity_id, user)


def _sync_crew_headers(conn, entity_id, ctx):
    """2026-12-03 (#22d): a kept crew schedule's start/end follow its estimate's
    current package dates (the offer and the out-of-date check read them).
    Undated package: left as is. Returns how many moved."""
    win = _est_windows(conn, entity_id, ctx, strict=True)
    n = 0
    for sid, q, s0, e0 in conn.execute(text(
            "SELECT id, estimate_qbo_id, start_date, end_date FROM project_payment_schedules WHERE entity_id=:e"),
            {"e": entity_id}).all():
        if not q:
            continue
        s1, e1 = win(q)
        if s1 and e1 and (_pd(s0) != s1 or _pd(e0) != e1):
            conn.execute(text("UPDATE project_payment_schedules SET start_date=:s, end_date=:en WHERE id=:i"),
                         {"s": s1, "en": e1, "i": sid})
            n += 1
    return n


@router.post("/project/{entity_id}/estimate/{estimate_qbo_id}/crew-schedule/build")
def build_crew_schedule(entity_id: str, estimate_qbo_id: str, user=Depends(get_current_user)):
    """2026-12-03 (#22c) "Build from dates": (re)build ONE estimate's crew pay
    schedule from its package dates, when it has no payment rows (cleared, or
    never built). A schedule with rows is left alone (Clear all first)."""
    _require(user)
    with engine.begin() as conn:
        ctx = _project_ctx(conn, entity_id)
        if not ctx:
            raise HTTPException(status_code=404, detail="Project not found")
        s, e = _est_windows(conn, entity_id, ctx, strict=True)(estimate_qbo_id)
        if not s or not e or e < s:
            raise HTTPException(status_code=400, detail="Set this estimate's package dates first: the payments are built from them")
        sid = conn.execute(text(
            "SELECT id FROM project_payment_schedules WHERE entity_id=:e AND estimate_qbo_id=:q"),
            {"e": entity_id, "q": estimate_qbo_id}).scalar()
        housing = None
        if sid:
            if conn.execute(text("SELECT COUNT(*) FROM project_payment_installments WHERE schedule_id=:s"), {"s": sid}).scalar():
                raise HTTPException(status_code=409, detail="This schedule already has payments: clear them first")
            housing = conn.execute(text("SELECT lodging_included, lodging_note FROM project_payment_schedules WHERE id=:s"),
                                   {"s": sid}).first()
            conn.execute(text("DELETE FROM project_payment_schedules WHERE id=:s"), {"s": sid})
        _ensure_crew_schedules(conn, entity_id, ctx, _project_meta(conn, entity_id) or {}, only_estimate=estimate_qbo_id)
        if housing and housing[0]:
            # 2026-12-04 (#32/#39): the rebuilt schedule keeps its housing amount (typed on the new lines)
            from app.payments.routes import set_housing
            nsid = conn.execute(text("SELECT id FROM project_payment_schedules WHERE entity_id=:e AND estimate_qbo_id=:q"),
                                {"e": entity_id, "q": estimate_qbo_id}).scalar()
            if nsid:
                set_housing(conn, nsid, float(housing[0]), housing[1])
        new = conn.execute(text("""SELECT s.id, COUNT(i.id), COALESCE(SUM(i.amount), 0) FROM project_payment_schedules s
                                   LEFT JOIN project_payment_installments i ON i.schedule_id = s.id
                                   WHERE s.entity_id=:e AND s.estimate_qbo_id=:q GROUP BY s.id"""),
                           {"e": entity_id, "q": estimate_qbo_id}).first()
    record_audit(user, "crew_schedule.build", "crew_schedule", new[0] if new else None, ctx.get("name"),
                 {"entity_id": entity_id, "estimate": estimate_qbo_id, "rows": new[1] if new else 0,
                  "total": float(new[2]) if new else 0, "start": str(s), "end": str(e)})
    return get_bundle(entity_id, user)


# 2026-12-04 (#36): "Mark complete" retired. It set every line (canceled ones
# too) to completed with no audit; jobs are now finished from their dates and
# closed out on Project Closeout.


@router.post("/project/{entity_id}/estimate/{estimate_qbo_id}/confirm")
def confirm_estimate(entity_id: str, estimate_qbo_id: str, user=Depends(get_current_user)):
    """Office reviewed a (newly-converted) estimate's invoice schedule + crew
    assignment and confirms it — clears the 'needs review' state."""
    _require(user)
    with engine.begin() as conn:
        n = conn.execute(text("""
            UPDATE project_estimate_billing SET confirmed=1, confirmed_at=NOW(), confirmed_by_user_id=:u
            WHERE entity_id=:e AND estimate_qbo_id=:eq
        """), {"u": user.get("id"), "e": entity_id, "eq": estimate_qbo_id}).rowcount
    if not n:
        raise HTTPException(status_code=404, detail="Estimate billing header not found")
    return get_bundle(entity_id, user)


# 2026-12-04 (#36): the Billing crew picker (POST .../estimate/{q}/crew) is
# retired. The crew is picked per estimate on Project Setup
# (POST /api/packages/{eid}/estimate/{q}/crew), which checks dates, re-syncs the
# lines and audits.


class CrewAllocation(BaseModel):
    company_crew_id: int
    pct: float


class CrewSplitUpdate(BaseModel):
    allocations: list[CrewAllocation] = []


@router.post("/project/{entity_id}/estimate/{estimate_qbo_id}/crew-split")
@router.put("/project/{entity_id}/estimate/{estimate_qbo_id}/crew-split")
def set_estimate_crew_split(entity_id: str, estimate_qbo_id: str, body: CrewSplitUpdate,
                            user=Depends(get_current_user)):
    """Multi-crew payment split (item #3): opt an estimate's crew payments into
    a split across 2+ crew COMPANIES. ONE payment schedule (same dates); each
    installment's amount splits per the allocation pcts at compose time.

    * allocations = 2+ {company_crew_id (a PARENT work_crews row), pct} rows,
      pcts summing to 100 (±0.1) → split mode. The header crew_id is pointed
      at the FIRST allocation's company (both billing header and payment
      schedule, mirroring assign_estimate_crew) so legacy readers keep working.
    * allocations = [] → revert to single-crew mode: the allocation rows are
      deleted and the header crew_id is left AS-IS.
    Audited as billing.crew_split (old → new allocation lists)."""
    _require(user)
    allocs = body.allocations or []
    with engine.begin() as conn:
        ctx = _project_ctx(conn, entity_id)
        if not ctx:
            raise HTTPException(status_code=404, detail="Project not found")
        hdr = conn.execute(text(
            "SELECT 1 FROM project_estimate_billing WHERE entity_id=:e AND estimate_qbo_id=:eq"),
            {"e": entity_id, "eq": estimate_qbo_id}).scalar()
        if not hdr:
            raise HTTPException(status_code=404, detail="Estimate billing header not found")

        if allocs:
            if len(allocs) < 2:
                raise HTTPException(status_code=422,
                                    detail="A split needs at least 2 crew companies (send an empty list to revert to single-crew)")
            ids = [int(a.company_crew_id) for a in allocs]
            if len(set(ids)) != len(ids):
                raise HTTPException(status_code=422, detail="Each crew company may appear only once")
            if any(float(a.pct) <= 0 for a in allocs):
                raise HTTPException(status_code=422, detail="Every percentage must be greater than 0")
            if abs(sum(float(a.pct) for a in allocs) - 100.0) > 0.1:
                raise HTTPException(status_code=422, detail="Percentages must sum to 100 (±0.1)")
            rows = conn.execute(text(
                "SELECT id, name, parent_id FROM work_crews WHERE id IN :ids").bindparams(
                bindparam("ids", expanding=True)), {"ids": ids}).mappings().all()
            by_id = {int(r["id"]): r for r in rows}
            bad = [str(i) for i in ids if i not in by_id or by_id[i]["parent_id"] is not None]
            if bad:
                raise HTTPException(status_code=422,
                                    detail="Allocations must point at crew COMPANIES (parent crews); invalid id(s): " + ", ".join(bad))

        old = [{"company_crew_id": a["company_crew_id"], "name": a["name"], "pct": a["pct"]}
               for a in (_crew_splits(conn, entity_id).get(str(estimate_qbo_id)) or [])]
        conn.execute(text(
            "DELETE FROM project_estimate_crew_allocations WHERE entity_id=:e AND estimate_qbo_id=:eq"),
            {"e": entity_id, "eq": estimate_qbo_id})
        new = []
        if allocs:
            for so, a in enumerate(allocs):
                conn.execute(text("""
                    INSERT INTO project_estimate_crew_allocations
                      (entity_id, estimate_qbo_id, company_crew_id, pct, sort_order)
                    VALUES (:e, :eq, :c, :p, :so)
                """), {"e": entity_id, "eq": estimate_qbo_id,
                       "c": int(a.company_crew_id), "p": round(float(a.pct), 2), "so": so})
                new.append({"company_crew_id": int(a.company_crew_id),
                            "name": by_id[int(a.company_crew_id)]["name"],
                            "pct": round(float(a.pct), 2)})
            # keep legacy readers working: header crew = the FIRST allocation's
            # company (same dual update as assign_estimate_crew)
            first = int(allocs[0].company_crew_id)
            conn.execute(text(
                "UPDATE project_estimate_billing SET crew_id=:c WHERE entity_id=:e AND estimate_qbo_id=:eq"),
                {"c": first, "e": entity_id, "eq": estimate_qbo_id})
            conn.execute(text(
                "UPDATE project_payment_schedules SET crew_id=:c WHERE entity_id=:e AND estimate_qbo_id=:eq"),
                {"c": first, "e": entity_id, "eq": estimate_qbo_id})
    record_audit(user, "billing.crew_split", "project", entity_id, ctx["name"], {
        "estimate_qbo_id": estimate_qbo_id,
        "changes": {"allocations": [old, new]},
    })
    return get_bundle(entity_id, user)


class TermsUpdate(BaseModel):
    percents: list[float]
    net_days: int
    # 12/9 (owner): apply to ONE estimate's schedule (Project Setup's per-estimate
    # terms pill). Omitted = the project default + every estimate (as before).
    estimate_qbo_id: Optional[str] = None


@router.put("/project/{entity_id}/terms")
def update_terms(entity_id: str, body: TermsUpdate, user=Depends(get_current_user)):
    """Save the project's default invoice terms and re-seed every estimate's
    milestone schedule from them.

    Guardrails / REDISTRIBUTION RULE:
      * Milestones already invoiced or paid are KEPT untouched (original seq,
        dates and amounts). "Invoiced or paid" reuses BOTH ways the app tracks
        it: the stored status column ('sent'/'paid'), OR the Billing tab's QBO
        burn-down tier ('realized' = paid / 'committed' = sent·A/R, from
        _compose_estimates) — so a deposit that's paid in QuickBooks is kept
        even if nobody flipped its status field. Partially-covered rows are
        rebuilt (their covered dollars re-burn onto the new rows).
      * Everything else on the schedule is rebuilt: with K kept milestones, the
        first K lines of the new split are treated as consumed by them, and the
        estimate's REMAINING value (contract_value minus the kept amounts) is
        spread across lines K+1..N of the new split in proportion to those
        lines' percents (the last new line absorbs rounding). If the new split
        has K or fewer lines and value remains, one "Final (at completion)"
        line carries the whole remainder. Stored pct on each new line is its
        actual share of the estimate value (1 decimal), so % and $ agree.
      * Hand-edited rows that are NOT invoiced/paid are rebuilt like the rest —
        the UI asks the office to confirm before calling this.
    """
    _require(user)
    percents = _parse_percents(",".join(str(p) for p in (body.percents or [])))
    if percents is None:
        raise HTTPException(status_code=422,
                            detail="Percents must be 1-6 positive numbers summing to 100 (±0.1)")
    if int(body.net_days) < 0 or int(body.net_days) > 365:
        raise HTTPException(status_code=422, detail="Net days must be between 0 and 365")
    net_days = int(body.net_days)
    percents_str = ",".join(_fmt_pct(p) for p in percents)
    only_eq = str(body.estimate_qbo_id) if body.estimate_qbo_id else None
    reseeded, kept_total = 0, 0
    with engine.begin() as conn:
        ctx = _project_ctx(conn, entity_id)
        if not ctx:
            raise HTTPException(status_code=404, detail="Project not found")
        if only_eq:
            old = conn.execute(text(
                "SELECT terms_note AS terms_percents, net_days AS terms_net_days FROM project_invoice_schedules WHERE entity_id=:e AND estimate_qbo_id=:eq"),
                {"e": entity_id, "eq": only_eq}).mappings().first()
            if not old:
                raise HTTPException(status_code=404, detail="That estimate has no invoice schedule yet")
        else:
            old = conn.execute(text(
                "SELECT terms_percents, terms_net_days FROM project_billing_terms WHERE entity_id=:e"),
                {"e": entity_id}).mappings().first()
            conn.execute(text("""
                INSERT INTO project_billing_terms (entity_id, terms_percents, terms_net_days)
                VALUES (:e, :p, :n)
                ON DUPLICATE KEY UPDATE terms_percents=VALUES(terms_percents),
                                        terms_net_days=VALUES(terms_net_days)
            """), {"e": entity_id, "p": percents_str, "n": net_days})

        # 2026-12-04 (#36): each estimate's milestones use ITS package dates
        # (the same window the invoice schedules are built with), not the
        # project's overall span.
        win = _est_windows(conn, entity_id, ctx)
        lines = _terms_lines(percents)
        terms_note = f"{' / '.join(_fmt_pct(p) + '%' for p in percents)}, net-{net_days}"
        # locked = invoiced/paid by stored status OR by the QBO burn-down tier
        locked_ids = set()
        for a in _compose_estimates(conn, entity_id).get("accepted", []):
            for m in a.get("milestones", []):
                if ((m.get("status") or "").lower() in ("sent", "paid", "partial", "retainage")
                        or m.get("tier") in ("realized", "committed", "retainage") or m.get("qbo_invoice_id")):
                    locked_ids.add(m["id"])
        scheds = conn.execute(text(
            "SELECT id, contract_value, estimate_qbo_id FROM project_invoice_schedules WHERE entity_id=:e"),
            {"e": entity_id}).mappings().all()
        for s in scheds:
            if only_eq and str(s["estimate_qbo_id"]) != only_eq:
                continue
            start, end = win(s["estimate_qbo_id"])
            date_for = {"po": start, "start": start, "end": end}
            ms = conn.execute(text("""
                SELECT id, seq, amount FROM project_invoice_milestones
                WHERE schedule_id=:s ORDER BY seq, id
            """), {"s": s["id"]}).mappings().all()
            kept = [m for m in ms if m["id"] in locked_ids]
            kept_total += len(kept)
            for m in ms:
                if m["id"] not in locked_ids:
                    conn.execute(text("DELETE FROM project_invoice_milestones WHERE id=:id"),
                                 {"id": m["id"]})
            conn.execute(text(
                "UPDATE project_invoice_schedules SET terms_note=:t, net_days=:n WHERE id=:id"),
                {"t": terms_note, "n": net_days, "id": s["id"]})
            reseeded += 1
            contract = float(s["contract_value"] or 0)
            kept_amt = round(sum(float(m["amount"] or 0) for m in kept), 2)
            remaining = round(contract - kept_amt, 2)
            if remaining <= 0.5:
                continue  # fully covered by invoiced/paid milestones
            k = len(kept)
            rem_lines = lines[k:] if k < len(lines) else []
            if not rem_lines:
                rem_lines = [(k + 1, "Final (at completion)", 100.0, "end")]
            pct_pool = sum(p for (_, _, p, _) in rem_lines) or 100.0
            base_seq = max((m["seq"] or 0) for m in kept) if kept else 0
            acc = 0.0
            for idx, (_, label, p, key) in enumerate(rem_lines):
                last = idx == len(rem_lines) - 1
                amt = round(remaining - acc, 2) if last else round(remaining * p / pct_pool, 2)
                acc = round(acc + amt, 2)
                stored_pct = round(amt / contract * 100.0, 1) if contract else round(p, 1)
                inv_d = date_for.get(key)
                due_d = (inv_d + timedelta(days=net_days)) if inv_d else None
                conn.execute(text("""
                    INSERT INTO project_invoice_milestones
                      (schedule_id, seq, label, pct, invoice_date, due_date, amount, status, note)
                    VALUES (:s,:seq,:l,:p,:iv,:du,:a,'pending',NULL)
                """), {"s": s["id"], "seq": base_seq + idx + 1, "l": label, "p": stored_pct,
                       "iv": inv_d, "du": due_d, "a": amt})
    record_audit(user, "billing.terms_update", "project", entity_id, ctx["name"], {
        "changes": {
            "terms_percents": [(old["terms_percents"] if old else None), percents_str],
            "terms_net_days": [(old["terms_net_days"] if old else None), net_days],
        },
        "reseeded_schedules": reseeded, "kept_milestones": kept_total,
        **({"estimate_qbo_id": only_eq} if only_eq else {}),
    })
    bundle = get_bundle(entity_id, user)
    bundle["terms_result"] = {"reseeded": reseeded, "kept": kept_total}
    return bundle


def _drift_reasons(conn, entity_id, ctx, inv):
    """Has the schedule fallen out of sync with the current dates / estimate?
    Only flags UNEDITED schedules (edited ones are intentionally preserved)."""
    reasons = []
    # 2026-12-03 (#22e): each schedule against ITS estimate's package dates (not
    # the project's span); cleared (zero-row) schedules aren't out of date.
    win = _est_windows(conn, entity_id, ctx, strict=True)
    for (s, insts) in _load_schedules(conn, entity_id).values():
        if not s or not insts:
            continue
        if any(i.get("edited") for i in insts):
            continue
        ws, we = win(s.get("estimate_qbo_id"))
        if not ws or not we:
            continue
        if _pd(s.get("start_date")) != ws or _pd(s.get("end_date")) != we:
            reasons.append("Assignment dates changed since the crew schedule was built")
            break
    cur_contract = ctx.get("contract_value")
    inv_edited = any(m.get("edited") for m in inv["milestones"])
    if cur_contract and not inv_edited and abs(float(cur_contract) - inv["estimate_total"]) > 1:
        reasons.append("Estimate value changed since the invoice schedule was built")
    return reasons


@router.get("/project/{entity_id}")
def get_bundle(entity_id: str, user=Depends(get_current_user)):
    _require(user)
    try:   # 12/8 (#46): a pending change order approved since -> its plan becomes the schedule first
        from app.pending_plans import service as PCP
        PCP.sync(entity_id, user.get("id"))
    except Exception:  # noqa: BLE001 — the watch retries; billing still loads
        pass
    with engine.begin() as conn:
        ctx = _project_ctx(conn, entity_id)
        if not ctx:
            raise HTTPException(status_code=404, detail="Project not found")
        meta = _project_meta(conn, entity_id) or {}

        # auto-generate schedules the first time (create-if-missing)
        _ensure_estimate_billing(conn, entity_id, _default_crew_for_project(conn, entity_id, meta))
        _apply_assignment_default_crew(conn, entity_id)   # #4: single assigned company fills blanks
        _ensure_invoice_schedules(conn, entity_id, ctx)   # per estimate (35/35/30)
        align_audits = _align_invoice_schedules(conn, entity_id)  # follow actual QBO invoices
        try:  # 0087: app-dated planned invoices follow the current job dates
            with conn.begin_nested():
                from app.billing.invoice_dates import redate_project
                redate_project(conn, entity_id)
        except Exception:
            pass
        _ensure_crew_schedules(conn, entity_id, ctx, meta)
        _ensure_expense_items(conn, entity_id, ctx)
        _ensure_expense_installments(conn, entity_id, ctx)

        # Status = the project's final assignment-row status (same as the hub).
        # Books (2026-11-15, projects/books.py): closed when the job is closed out
        # on Project Closeout; a job that ended before Oct 1 2026 is closed
        # unless someone included it in the cash forecast.
        op_status = _canonical_status(conn, entity_id)
        has_dates = bool(ctx.get("start_date") and ctx.get("job_end"))
        from app.projects import books as BK
        books = BK.state(conn, entity_id, op_status)
        books_closed = books["closed"]

        crew_vendor_ids = _all_crew_vendor_ids(conn, entity_id)
        inv = _compose_invoices(conn, entity_id, books_closed)
        crew = _compose_crew(conn, entity_id, meta, crew_vendor_ids, books_closed)
        crew["offer"] = _project_offer(conn, entity_id)
        # Already-started projects: the offer was accepted historically (in Google
        # Drive), so there's no app offer record — infer the working crew from the
        # real QBO bills so the office can one-click backfill an accepted offer.
        offers_exist = conn.execute(text(
            "SELECT COUNT(*) FROM work_offers WHERE entity_id=:e"), {"e": entity_id}).scalar()
        assigned = next((s for s in crew.get("schedules", []) if s.get("crew_id")), None)
        crew["offer"].update({
            "has_record": bool(offers_exist),
            "started": crew["paid_qbo"] > 0.5,
            "working": [{"vendor": v, "amount": a} for v, a in
                        sorted((crew.get("paid_by_vendor") or {}).items(), key=lambda kv: -kv[1])],
            "assigned_crew": ({"crew_id": assigned["crew_id"], "crew_name": assigned["crew_name"]}
                              if assigned else None),
        })
        exp = _compose_expenses(conn, entity_id, books_closed,
                                _pd(ctx.get("start_date")), _pd(ctx.get("job_end")))
        estimates = _compose_estimates(conn, entity_id)
        crew_rollups = _compose_crew_rollups(conn, entity_id, books_closed)
        crews = _crew_choices(conn)
        drift = _drift_reasons(conn, entity_id, ctx, inv)
        offer_scope = _offer_scope(conn, entity_id)
        terms = _project_terms(conn, entity_id)
        terms["label"] = _terms_label(terms["percents"], terms["net_days"])
        # item #3: per-estimate crew-split allocations. Key present ONLY when a
        # split exists, so single-crew bundles are byte-identical to before.
        crew_splits = _crew_splits(conn, entity_id)
        # 0078: active project hold (dates below are already shifted by it)
        from app.projects.holds import active_holds
        hold = active_holds(conn).get(str(entity_id))

    record_alignment(align_audits)
    kpis = {
        "contract": inv["summary"]["total"],
        "collected": inv["summary"]["paid"],
        "open_ar": inv["summary"]["ar"],
        "unbilled": inv["summary"]["scheduled"],
        "retainage": estimates.get("retainage", {}).get("held", 0.0),
        "crew_left": crew["summary"]["scheduled"],
        "expenses_left": exp["summary"]["allocated"],
    }

    try:
        from app.projects import lifecycle as LC
        with engine.connect() as lconn:
            _lf = LC.statuses(lconn, [entity_id]).get(str(entity_id))
        life = ({"status": _lf.get("status"), "label": _lf.get("label") or LC.LABELS.get(_lf.get("status")),
                 "tone": _lf.get("tone") or LC.TONE.get(_lf.get("status"))} if _lf else None)
    except Exception:
        life = None
    # "Looks complete" review flag: fully invoiced AND fully paid, but not yet
    # marked complete. Office reviews + confirms (late bills / under-runs mean we
    # never auto-close).
    # 2026-12-04 (#36): "not closed out yet" (the old check compared against
    # "complete", which no status ever is, so the banner showed on finished jobs).
    appears_complete = (not books_closed and inv["invoiced_qbo"] > 0
                        and inv["summary"]["ar"] < 1 and inv["summary"]["scheduled"] < 1)

    out = {
        "project": {
            "id": entity_id, "name": ctx["name"],
            "customer_name": meta.get("customer_name"),
            "start_date": ctx.get("start_date"), "end_date": ctx.get("end_date"),
            "contract_value": ctx.get("contract_value"),
            "has_dates": has_dates, "books_closed": books_closed, "books": books,
            "operational_status": op_status,
            # 2026-12-03 (#36): the status every other page shows (Setup / Ready /
            # In progress / Closing / Closed / On hold / Canceled); op_status above
            # still drives the books + "Mark complete" internally.
            "lifecycle": life,
            "appears_complete": appears_complete,
            "drift": drift,
            "hold": hold,
        },
        "invoices": inv,
        "crew": crew,
        "expenses": exp,
        "estimates": estimates,
        "crew_rollups": crew_rollups,
        "kpis": kpis,
        "crews": crews,
        "offer_scope": offer_scope,
        "terms": terms,
    }
    if crew_splits:
        out["crew_splits"] = crew_splits
    try:    # 2026-11-22: crew paid (QuickBooks) vs the app's crew vs the Job Schedule
        from app import crewcheck
        out["crew_check"] = crewcheck.check_one(entity_id)
    except Exception:
        out["crew_check"] = None
    return out


def run_month_end_replan(eids=None):
    """One-time (2026-11-19 deploy): re-plan Materials / Propane / Rentals /
    Travel on the month-end rule for every project whose books are open (the
    ones in the cash forecast), keeping each plan's total. Plans someone edited
    are left alone. Returns {projects, plans}."""
    from app.projects import books as BK
    with engine.connect() as conn:
        ids = eids or BK.forecast_candidates(conn)
    done = {"projects": 0, "plans": 0}
    for eid in ids:
        with engine.begin() as conn:
            ctx = _project_ctx(conn, eid)
            if not ctx:
                continue
            n = replan_month_end(conn, eid, ctx)
            if n:
                done["projects"] += 1
                done["plans"] += n
    return done

# 2026-12-14 (owner): the Invoices page (#/invoices). Read only: everything about
# invoices in one place (billing/hub.py); edits happen in Project Setup.
@router.get("/hub")
def invoices_hub(fresh: bool = False, user=Depends(get_current_user)):
    if not has_capability(user, "page.invoices"):
        raise HTTPException(status_code=403, detail="Insufficient permissions")
    from app.billing import hub as HUB
    return HUB.build(fresh=fresh)
