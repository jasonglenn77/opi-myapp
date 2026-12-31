"""
Job cost vs estimate, per job and per cost category (the dashboard's
"Job cost vs estimate" panel and its drill-downs).

  estimate = the cost lines of the project's latest accepted / converted /
             closed estimate(s) in QuickBooks (YOUR-RATE cost; Contract Labor
             falls back to the line amount, the same as the Billing tab)
  actual   = QuickBooks bills and card purchases tagged to the project,
             by item or expense account

Only QuickBooks Projects count: OPI moved jobs into QBO Projects in Dec 2024,
and before 2025 job costs were almost never tagged to a job, so older work has
no actuals to compare.

Rules (also listed on the Assumptions page):
  finished     = the job's derived status is closing or closed (the PM marked it
                 complete, or it's past its last day), the same rule as Closeout.
                 Costs can still arrive for a few weeks; pages flag recent ones.
  active       = in progress (or on hold after starting); canceled jobs are left out
  pending      = cost lines on Pending estimates tagged to the project. OPI staff
                 can run behind on change orders, so spend may arrive before the
                 estimate is accepted. Pending is shown beside the estimate, and
                 never added to it silently.
  over         = actual more than OVER_PCT above estimate
  typical job  = the median job's actual / estimate
"""
import time
from collections import defaultdict
from datetime import date, timedelta

from sqlalchemy import bindparam, text

from app.db import engine

FINISHED_AFTER_DAYS = 45   # cost comparisons wait this long after a job ends (late bills)
OVER_PCT = 0.10
CACHE_SECONDS = 600

# Display order. "Lifts" is split out of rentals: it's the biggest non-crew cost.
CATEGORIES = ["Crew labor", "Lifts", "Other rentals", "Materials", "Lodging", "Propane", "Travel", "Other"]

# 2026-12-08 (owner): discount lines on an estimate ("Partnership Appreciation")
# lower the contract; they are not a negative cost. The estimate's header total
# is already net of them, so the planned cost simply leaves them out (before this
# they showed as about -$632K of "Other" cost across 52 jobs). Execs see every
# discount on Financials > Margins & job cost (app/jobtrack discounts).
DISCOUNT_WORDS = ("appreciation", "discount")


def is_discount(item):
    name = (item or "").lower()
    return any(w in name for w in DISCOUNT_WORDS)


def category_of(item):
    """Cost line (estimate item or bill item/account) -> category, or None for
    margin lines (OH&P, Buffer) that are not money going out."""
    from app.expenses.routes import _expense_category
    name = item or ""
    if name.startswith("Contract Labor"):
        return "Crew labor"
    if "lift" in name.lower():
        return "Lifts"
    cat = _expense_category(name)
    if cat is None:
        return None
    return "Other rentals" if cat == "Rentals" else cat


def budget_by_category(conn, ids=None):
    """Estimate cost budget per project per category: accepted/converted estimates
    (latest version of each), contract labor at its line amount, other items at
    their cost. ids: limit to these project qbo_ids."""
    flt = "AND t.customer_qbo_id IN :ids" if ids is not None else ""
    q = text(f"""
        WITH latest AS (
          SELECT t.id, t.customer_qbo_id, ROW_NUMBER() OVER (
                   PARTITION BY t.customer_qbo_id, COALESCE(t.doc_number, CONCAT('__nd__', t.qbo_id))
                   ORDER BY t.id DESC) AS rn
          FROM qbo_transactions t
          JOIN qbo_customers qc ON qc.qbo_id = t.customer_qbo_id AND qc.is_project = 1
          WHERE t.entity_type = 'Estimate' AND (t.total_amt IS NULL OR t.total_amt > 0) {flt}
            AND JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')) IN ('Accepted', 'Converted', 'Closed'))
        SELECT latest.customer_qbo_id AS e, l.item_name AS item,
               SUM(CASE WHEN l.item_name LIKE 'Contract Labor%' THEN COALESCE(l.cost_amount, l.amount)
                        ELSE COALESCE(l.cost_amount, 0) END) AS v
        FROM latest JOIN qbo_sales_transaction_lines l
             ON l.transaction_id = latest.id AND l.line_level = 'child'
        WHERE latest.rn = 1
        GROUP BY latest.customer_qbo_id, l.item_name""")
    out = defaultdict(lambda: defaultdict(float))
    if ids is not None:
        if not ids:
            return out
        q = q.bindparams(bindparam("ids", expanding=True))
    for r in conn.execute(q, {"ids": list(ids)} if ids is not None else {}).all():
        cat = None if is_discount(r[1]) else category_of(r[1])
        if cat and r[2]:
            out[str(r[0])][cat] += float(r[2])
    return out


# ── The one definition of a job's money (2026-11-30) ────────────────────────
# Every page that shows a job's revenue, cost, profit or margin uses these:
# Closeout, Financials (project_financial_summary), Margins by PM, Overview's
# job cost, Running Jobs / the PM Portal money card and the Excel export.
#
#   revenue       = what the customer was billed: the latest version of each
#                   invoice and sales receipt (header total), less credit memos
#                   and refund receipts. Header totals, not line sums: 77 invoices
#                   have line items that don't add up to what was billed.
#   cost          = QuickBooks bills, card purchases and checks tagged to the job,
#                   less card refunds (a Purchase marked Credit) and vendor credits.
#                   Purchase orders are not cost.
#   planned cost  = the accepted estimates' cost lines (budget_by_category):
#                   contract labor at its line amount, other items at their cost,
#                   margin lines (OH&P, Buffer) left out.
#   contract      = the accepted estimates' header totals.
#   margin        = (revenue - cost) / revenue, only when something was billed;
#                   planned margin = (contract - planned cost) / contract.
#   contract margin (2026-12-08, job cost & margin tracking) = (contract - cost)
#                   / contract: the actual margin measured the same way as the
#                   planned one, so the two compare point for point. Shown only
#                   once a job has ended (preliminary) and final at Closeout;
#                   while a job is underway it isn't a margin yet. See track().
COST_TYPES = ("Bill", "Purchase", "Check", "VendorCredit")
COST_SIGNED_SQL = """CASE WHEN t.entity_type = 'VendorCredit' THEN -l.amount
         WHEN t.entity_type = 'Purchase' AND JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.Credit')) = 'true' THEN -l.amount
         ELSE l.amount END"""
REVENUE_TYPES = {"Invoice": 1, "SalesReceipt": 1, "CreditMemo": -1, "RefundReceipt": -1}


def revenue_by_project(conn, ids=None):
    """{project qbo_id: [revenue, open invoice balance]} (see the rules above)."""
    flt = "AND t.customer_qbo_id IN :ids" if ids is not None else ""
    q = text(f"""
        WITH latest AS (
          SELECT t.customer_qbo_id, t.entity_type, t.total_amt, t.balance_amt,
                 ROW_NUMBER() OVER (PARTITION BY t.customer_qbo_id, t.entity_type,
                                    COALESCE(t.doc_number, CONCAT('__nd__', t.qbo_id)) ORDER BY t.id DESC) AS rn
          FROM qbo_transactions t
          JOIN qbo_customers qc ON qc.qbo_id = t.customer_qbo_id AND qc.is_project = 1
          WHERE t.entity_type IN ('Invoice', 'SalesReceipt', 'CreditMemo', 'RefundReceipt') {flt})
        SELECT customer_qbo_id, entity_type, SUM(total_amt), SUM(balance_amt) FROM latest WHERE rn = 1
        GROUP BY customer_qbo_id, entity_type""")
    out = defaultdict(lambda: [0.0, 0.0])
    if ids is not None:
        if not ids:
            return out
        q = q.bindparams(bindparam("ids", expanding=True))
    for r in conn.execute(q, {"ids": list(ids)} if ids is not None else {}).all():
        out[str(r[0])][0] += REVENUE_TYPES[r[1]] * float(r[2] or 0)
        if r[1] == "Invoice":
            out[str(r[0])][1] += float(r[3] or 0)
    return out


def job_money(contract, revenue, planned_cost, cost):
    """Profit and margin from the four numbers above, the same way everywhere.
    Margin needs something billed; a job with no costs yet is flagged, not
    shown as a 100% margin."""
    contract, revenue = float(contract or 0), float(revenue or 0)
    planned_cost, cost = float(planned_cost or 0), float(cost or 0)
    profit = revenue - cost
    flags = []
    if revenue <= 0:
        flags.append("nothing billed")
    if cost <= 0:
        flags.append("no costs yet")
    return {
        "contract": round(contract, 2), "revenue": round(revenue, 2), "cost": round(cost, 2),
        "profit": round(profit, 2),
        "margin_pct": round(profit / revenue * 100, 1) if revenue > 0 and cost > 0 else None,
        "planned_cost": round(planned_cost, 2), "planned_profit": round(contract - planned_cost, 2),
        "planned_margin_pct": round((contract - planned_cost) / contract * 100, 1) if contract > 0 and planned_cost > 0 else None,
        "contract_profit": round(contract - cost, 2),
        "contract_margin_pct": round((contract - cost) / contract * 100, 1) if contract > 0 and cost > 0 else None,
        "flags": flags,
    }


def actual_by_category(conn, ids=None):
    """Job cost per project per category (see the rules above)."""
    flt = "AND l.line_customer_qbo_id IN :ids" if ids is not None else ""
    types = ", ".join(f"'{x}'" for x in COST_TYPES)
    q = text(f"""
        SELECT l.line_customer_qbo_id AS e,
               COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')),
                 SUBSTRING_INDEX(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.AccountBasedExpenseLineDetail.AccountRef.name')), ':', 1)) AS item,
               SUM({COST_SIGNED_SQL}) AS v
        FROM qbo_transaction_lines l JOIN qbo_transactions t ON t.id = l.transaction_id
        JOIN qbo_customers qc ON qc.qbo_id = l.line_customer_qbo_id AND qc.is_project = 1
        WHERE t.entity_type IN ({types}) {flt}
        GROUP BY l.line_customer_qbo_id, item""")
    out = defaultdict(lambda: defaultdict(float))
    if ids is not None:
        if not ids:
            return out
        q = q.bindparams(bindparam("ids", expanding=True))
    for r in conn.execute(q, {"ids": list(ids)} if ids is not None else {}).all():
        cat = category_of(r[1])
        if cat and r[2]:
            out[str(r[0])][cat] += float(r[2])
    return out


_cache = {"at": 0.0, "data": None}


def _load():
    with engine.connect() as conn:
        projects = {}
        for r in conn.execute(text("""
            SELECT qc.qbo_id, qc.display_name, MIN(psi.start_date) AS s, MAX(psi.end_date) AS e,
                   (SELECT psi2.status FROM project_schedule_items psi2 WHERE psi2.project_id = p.id
                    ORDER BY psi2.start_date IS NULL, psi2.start_date DESC, psi2.sort_order DESC, psi2.id DESC
                    LIMIT 1) AS status,
                   (SELECT TRIM(CONCAT(COALESCE(pm.first_name, ''), ' ', COALESCE(pm.last_name, '')))
                    FROM project_schedule_items psi3
                    JOIN project_schedule_item_project_managers spm
                         ON spm.schedule_item_id = psi3.id AND spm.unassigned_at IS NULL
                    JOIN project_managers pm ON pm.id = spm.project_manager_id
                    WHERE psi3.project_id = p.id
                    ORDER BY spm.is_primary DESC, psi3.start_date DESC LIMIT 1) AS pm
            FROM qbo_customers qc
            JOIN projects p ON p.qbo_customer_id = qc.id
            JOIN project_schedule_items psi ON psi.project_id = p.id
            WHERE qc.is_project = 1
            GROUP BY qc.qbo_id, qc.display_name, p.id
        """)).mappings().all():
            projects[str(r["qbo_id"])] = {"name": r["display_name"], "start": r["s"], "end": r["e"],
                                          "status": r["status"], "pm": r["pm"] or None}

        est = budget_by_category(conn)

        pend = defaultdict(lambda: defaultdict(float))
        for r in conn.execute(text("""
            SELECT t.customer_qbo_id AS e, l.item_name AS item,
                   SUM(CASE WHEN l.item_name LIKE 'Contract Labor%' THEN COALESCE(l.cost_amount, l.amount)
                            ELSE COALESCE(l.cost_amount, 0) END) AS v
            FROM qbo_transactions t
            JOIN qbo_customers qc ON qc.qbo_id = t.customer_qbo_id AND qc.is_project = 1
            JOIN qbo_sales_transaction_lines l ON l.transaction_id = t.id AND l.line_level = 'child'
            WHERE t.entity_type = 'Estimate' AND JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')) = 'Pending'
            GROUP BY t.customer_qbo_id, l.item_name
        """)).all():
            cat = None if is_discount(r[1]) else category_of(r[1])
            if cat and r[2]:
                pend[str(r[0])][cat] += float(r[2])

        contract, pend_contract = defaultdict(float), defaultdict(float)
        for r in conn.execute(text("""
            WITH latest AS (
              SELECT t.customer_qbo_id, t.total_amt, JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')) AS st,
                     ROW_NUMBER() OVER (PARTITION BY t.customer_qbo_id, COALESCE(t.doc_number, CONCAT('__nd__', t.qbo_id))
                                        ORDER BY t.id DESC) AS rn
              FROM qbo_transactions t
              JOIN qbo_customers qc ON qc.qbo_id = t.customer_qbo_id AND qc.is_project = 1
              WHERE t.entity_type = 'Estimate')
            SELECT customer_qbo_id, st, SUM(total_amt) FROM latest WHERE rn = 1 GROUP BY customer_qbo_id, st
        """)).all():
            if r[1] in ("Accepted", "Converted", "Closed"):
                contract[str(r[0])] += float(r[2] or 0)
            elif r[1] == "Pending":
                pend_contract[str(r[0])] += float(r[2] or 0)

        billed = revenue_by_project(conn)    # revenue, still open
        xt = _extras(conn)                    # 2026-12-08: estimator, customer, discounts, receipts, crew pay plan

        act = actual_by_category(conn)
        from . import worktype as WT
        work = WT.by_project(conn)            # 12/30: type of work, from the quote's labor lines
        # 2026-11-30: finished / active / upcoming follow the job's derived status
        # (projects/lifecycle.py), the same rule Closeout uses: finished = the PM
        # marked it complete or it's past its last day (closing or closed).
        from app.projects import lifecycle as LC
        life = LC.statuses(conn)

    today = date.today()
    STATE = {"closing": "finished", "closed": "finished", "in_progress": "active", "setup": "upcoming",
             "ready": "upcoming", "canceled": "canceled"}
    jobs = []
    for pid, p in projects.items():
        if not p["start"] or not p["end"]:
            continue
        lv = life.get(pid) or {}
        st = lv.get("status")
        if st == "on_hold":
            state = "active" if p["start"] <= today else "upcoming"
        else:
            state = STATE.get(st) or ("active" if p["start"] <= today else "upcoming")
        p["status"] = st or p["status"]
        cats = set(est.get(pid, {})) | set(act.get(pid, {})) | set(pend.get(pid, {}))
        if not cats:
            continue
        jobs.append({"id": pid, "name": p["name"], "pm": p["pm"], "state": state, "status": p["status"],
                     "start": str(p["start"]), "end": str(p["end"]),
                     "contract": round(contract.get(pid, 0.0), 2), "pending_contract": round(pend_contract.get(pid, 0.0), 2),
                     "invoiced": round(billed[pid][0], 2) if pid in billed else 0.0,
                     "open_ar": round(billed[pid][1], 2) if pid in billed else 0.0,
                     "est": {c: round(est[pid].get(c, 0.0), 2) for c in cats},
                     "pend": {c: round(pend[pid].get(c, 0.0), 2) for c in cats if pend[pid].get(c)},
                     "act": {c: round(act[pid].get(c, 0.0), 2) for c in cats},
                     "estimator": xt["estimator"].get(pid), "customer": xt["customer"].get(pid),
                     "discount": round(xt["discount"].get(pid, 0.0), 2),
                     "unbilled": {c: round(v, 2) for c, v in xt["unbilled"].get(pid, {}).items() if v},
                     "crew_sched": xt["crew_sched"].get(pid), "closed_out": xt["closed_out"].get(pid),
                     "work": work.get(pid, (WT.OTHER, {}))[0], "work_mix": work.get(pid, (WT.OTHER, {}))[1]})
    return {"jobs": jobs, "built": time.time()}


def data_sig():
    """Fingerprint of what _load reads (estimates, bills/purchases, job dates)."""
    with engine.connect() as conn:
        return "|".join(str(conn.execute(text(q)).scalar()) for q in (
            "SELECT MAX(id) FROM qbo_sync_runs",
            "SELECT CONCAT(COUNT(*), '/', COALESCE(MAX(id), '')) FROM qbo_transactions",
            "SELECT CONCAT(COUNT(*), '/', COALESCE(MAX(updated_at), '')) FROM project_schedule_items",
            "SELECT CONCAT(COUNT(*), '/', COALESCE(MAX(updated_at), '')) FROM project_pm_status",
            "SELECT COUNT(*) FROM project_closeout_steps WHERE step_key = 'margin' AND status = 'done'",
            "SELECT CONCAT(COUNT(*), '/', COALESCE(SUM(amount), 0), '/', COALESCE(MAX(matched_at), '')) FROM receipts",
            "SELECT CONCAT(COUNT(*), '/', COALESCE(MAX(updated_at), '')) FROM project_payment_installments",
            "SELECT CONCAT(COUNT(*), '/', COALESCE(MAX(updated_at), '')) FROM opportunities",
            "SELECT CURDATE()"))


SNAP_KEY = "jobcost2"     # 12/30: rows carry the type of work


def refresh_snapshot():
    from app import snapshots
    data = snapshots.rebuild(SNAP_KEY, _load, data_sig)
    if data is not None:
        _cache["data"], _cache["at"] = data, time.time()
    return data


def dataset(force=False):
    """0089: from memory, else the saved snapshot (rebuilt in the background when
    the QuickBooks / schedule data changed), else built now."""
    if force or not _cache["data"] or time.time() - _cache["at"] > CACHE_SECONDS:
        from app import snapshots
        data, _ = snapshots.serve(SNAP_KEY, _load, data_sig, max_age=CACHE_SECONDS * 6, force=force)
        _cache["data"], _cache["at"] = data, time.time()
    return _cache["data"]


def _scoped(scope, months):
    jobs = dataset()["jobs"]
    if scope == "active":
        return [j for j in jobs if j["state"] == "active"]
    # Cost comparisons skip jobs that ended in the last FINISHED_AFTER_DAYS: their
    # late bills haven't landed, so they'd look under budget.
    settled = str(date.today() - timedelta(days=FINISHED_AFTER_DAYS))
    out = [j for j in jobs if j["state"] == "finished" and j["end"] <= settled]
    if months:
        since = str(date.today() - timedelta(days=int(months * 30.4)))
        out = [j for j in out if j["end"] >= since]
    return out


def summary(scope="finished", months=12):
    """One row per category. Only jobs that had an estimate for the category are
    compared (a cost with no estimate line is counted separately as unbudgeted)."""
    jobs = _scoped(scope, months)
    rows = []
    for cat in CATEGORIES:
        ratios, e_tot, a_tot, over_n, zero_n, over_amt = [], 0.0, 0.0, 0, 0, 0.0
        unbudgeted_n, unbudgeted_amt = 0, 0.0
        p_tot, p_explained, p_over_n, p_cleared = 0.0, 0.0, 0, 0
        for j in jobs:
            e, a = j["est"].get(cat, 0.0), j["act"].get(cat, 0.0)
            p = (j.get("pend") or {}).get(cat, 0.0)
            p_tot += p
            if e <= 0:
                if a > 0:
                    unbudgeted_n += 1
                    unbudgeted_amt += a
                continue
            ratios.append(a / e)
            e_tot += e
            a_tot += a
            if a > e * (1 + OVER_PCT):
                over_n += 1
                over_amt += a - e
                if p > 0:
                    p_over_n += 1
                    p_explained += min(p, a - e)
                    p_cleared += 1 if a <= (e + p) * (1 + OVER_PCT) else 0
            if a <= 0:
                zero_n += 1
        if not ratios and not unbudgeted_n:
            continue
        rs = sorted(ratios)
        rows.append({
            "category": cat, "jobs": len(rs),
            "estimated": round(e_tot, 2), "actual": round(a_tot, 2),
            "variance": round(a_tot - e_tot, 2),
            "ratio": round(a_tot / e_tot, 4) if e_tot else None,
            "typical": round(rs[len(rs) // 2], 4) if rs else None,
            "over_jobs": over_n, "over_amount": round(over_amt, 2),
            "pending": round(p_tot, 2), "over_with_pending": p_over_n,
            "over_explained": round(p_explained, 2), "over_cleared": p_cleared,
            "zero_jobs": zero_n,
            "unbudgeted_jobs": unbudgeted_n, "unbudgeted_amount": round(unbudgeted_amt, 2),
        })
    return {"scope": scope, "months": months, "job_count": len(jobs), "categories": rows,
            "rules": {"finished_after_days": FINISHED_AFTER_DAYS, "over_pct": OVER_PCT},
            "built_at": dataset()["built"]}


def _elapsed(j):
    """Share of the scheduled job days already past (active jobs): a job half
    done should have spent about half its budget."""
    s, e = date.fromisoformat(j["start"]), date.fromisoformat(j["end"])
    span = max(1, (e - s).days)
    return round(min(1.0, max(0.0, (date.today() - s).days / span)), 3)


def category_jobs(cat, scope="finished", months=12):
    out = []
    for j in _scoped(scope, months):
        e, a = j["est"].get(cat, 0.0), j["act"].get(cat, 0.0)
        p = (j.get("pend") or {}).get(cat, 0.0)
        if e <= 0 and a <= 0:
            continue
        out.append({"id": j["id"], "name": j["name"], "pm": j["pm"], "start": j["start"], "end": j["end"],
                    "state": j["state"], "elapsed": _elapsed(j) if j["state"] == "active" else None,
                    "estimated": e, "pending": p, "actual": a, "variance": round(a - e, 2),
                    "ratio": round(a / e, 4) if e > 0 else None,
                    "flag": ("unbudgeted" if e <= 0 else "zero" if a <= 0
                             else "pending" if a > e * (1 + OVER_PCT) and a <= (e + p) * (1 + OVER_PCT)
                             else "over" if a > e * (1 + OVER_PCT) else "ok")})
    out.sort(key=lambda r: -r["variance"])
    return out


def job_detail(entity_id, cat):
    """The estimate lines and the QuickBooks bills/purchases behind one job's
    number for one category."""
    with engine.connect() as conn:
        est_lines = [dict(r) for r in conn.execute(text("""
            WITH latest AS (
              SELECT t.id, t.doc_number, t.txn_date, ROW_NUMBER() OVER (
                       PARTITION BY t.customer_qbo_id, COALESCE(t.doc_number, CONCAT('__nd__', t.qbo_id))
                       ORDER BY t.id DESC) AS rn
              FROM qbo_transactions t
              WHERE t.entity_type = 'Estimate' AND t.customer_qbo_id = :e AND (t.total_amt IS NULL OR t.total_amt > 0)
                AND JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')) IN ('Accepted', 'Converted', 'Closed'))
            SELECT latest.doc_number AS doc, l.item_name AS item, l.description AS description,
                   l.qty AS qty,
                   CASE WHEN l.item_name LIKE 'Contract Labor%' THEN COALESCE(l.cost_amount, l.amount)
                        ELSE COALESCE(l.cost_amount, 0) END AS amount
            FROM latest JOIN qbo_sales_transaction_lines l
                 ON l.transaction_id = latest.id AND l.line_level = 'child'
            WHERE latest.rn = 1
        """), {"e": entity_id}).mappings().all()]
        bills = [dict(r) for r in conn.execute(text("""
            SELECT t.entity_type AS type, t.doc_number AS doc, t.txn_date AS date,
                   COALESCE(JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.VendorRef.name')),
                            JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.EntityRef.name'))) AS vendor,
                   COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')),
                     SUBSTRING_INDEX(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.AccountBasedExpenseLineDetail.AccountRef.name')), ':', 1)) AS item,
                   l.description AS description, l.amount AS amount
            FROM qbo_transaction_lines l JOIN qbo_transactions t ON t.id = l.transaction_id
            WHERE l.line_customer_qbo_id = :e AND t.entity_type IN ('Bill', 'Purchase')
            ORDER BY t.txn_date, t.id
        """), {"e": entity_id}).mappings().all()]
        # pending change orders (Change Orders tab) + this category's cost on the QBO ones
        try:
            from app.change_orders.routes import pending_change_orders
            pcos = pending_change_orders(conn, entity_id)
        except Exception:
            pcos = []
        pend_cost = {}
        for r in conn.execute(text("""
            SELECT t.doc_number AS doc, l.item_name AS item,
                   CASE WHEN l.item_name LIKE 'Contract Labor%' THEN COALESCE(l.cost_amount, l.amount)
                        ELSE COALESCE(l.cost_amount, 0) END AS amount
            FROM qbo_transactions t JOIN qbo_sales_transaction_lines l ON l.transaction_id = t.id AND l.line_level = 'child'
            WHERE t.entity_type = 'Estimate' AND t.customer_qbo_id = :e
              AND JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')) = 'Pending'
        """), {"e": entity_id}).mappings():
            if category_of(r["item"]) == cat and not is_discount(r["item"]):
                pend_cost[r["doc"]] = pend_cost.get(r["doc"], 0.0) + float(r["amount"] or 0)
    pending = [{**c, "category_cost": round(pend_cost[c["doc_number"]], 2) if c.get("doc_number") in pend_cost else None}
               for c in pcos]
    est_out = [{"doc": r["doc"], "item": r["item"], "description": r["description"],
                "qty": float(r["qty"]) if r["qty"] is not None else None, "amount": float(r["amount"] or 0)}
               for r in est_lines if category_of(r["item"]) == cat and not is_discount(r["item"]) and float(r["amount"] or 0) != 0]
    act_out = [{"type": "Card" if r["type"] == "Purchase" else "Bill", "doc": r["doc"], "date": str(r["date"]),
                "vendor": r["vendor"] or "Unknown", "item": r["item"], "description": r["description"],
                "amount": float(r["amount"] or 0)}
               for r in bills if category_of(r["item"]) == cat]
    return {"estimate_lines": est_out, "actual_lines": act_out, "pending_change_orders": pending}


# ── Job cost & margin tracking (2026-12-08, owner-approved mock-up) ──────────
# What each job's money looks like at each stage, used by Financials > Margins &
# job cost, the Projects Dashboard, Closeout and the cost alerts (app/jobtrack).
#
#   upcoming / underway  estimated margin only, never an actual one. Per category:
#                        spent so far = QuickBooks cost + receipts logged by the
#                        PM or crew that aren't in QuickBooks yet, against the
#                        estimate. Heads-up at HEADSUP_PCT of a category before the
#                        job ends (and ahead of the job's days), over past 100%.
#                        Crew pay scheduled above the
#                        estimate's crew labor flags as soon as the schedule exists.
#   preliminary          from the job's last day: actual margin = (contract - cost)
#                        / contract. Bills can arrive for FINISHED_AFTER_DAYS.
#   final                Closeout signed the margin off. 5+ points off the estimate
#                        needs a reason (closeout margin reasons).
#   contract             accepted estimates incl. accepted change orders, already
#                        net of discounts (is_discount).
HEADSUP_PCT = 0.90
LOW_PACE = 0.5            # "not recorded yet?": spent under half the job's pace
LOW_MIN_ESTIMATE = 1000.0
LOW_MIN_ELAPSED = 0.3
CREW_TOL_ABS, CREW_TOL_PCT = 250.0, 0.05   # same tolerance as Contractor Payments
REASON_PTS = 5.0          # Closeout needs a reason when the final margin is this far off
RECEIPT_CATEGORY = {"travel": "Travel", "materials": "Materials", "propane_fuel": "Propane", "lodging": "Lodging",
                    "lifts": "Lifts", "rentals": "Other rentals", "other": "Other"}
ACCEPTED = ("Accepted", "Converted", "Closed")


def discount_lines(conn, ids=None):
    """Discount lines on the latest version of every estimate on a project, one
    row per estimate: amount is positive (what the customer was given)."""
    flt = "AND t.customer_qbo_id IN :ids" if ids is not None else ""
    q = text(f"""
        WITH latest AS (
          SELECT t.id, t.qbo_id, t.doc_number, t.txn_date, t.txn_status, t.customer_qbo_id, t.total_amt,
                 ROW_NUMBER() OVER (PARTITION BY t.customer_qbo_id, COALESCE(t.doc_number, CONCAT('__nd__', t.qbo_id))
                                    ORDER BY t.id DESC) AS rn
          FROM qbo_transactions t
          JOIN qbo_customers qc ON qc.qbo_id = t.customer_qbo_id AND qc.is_project = 1
          WHERE t.entity_type = 'Estimate' AND (t.total_amt IS NULL OR t.total_amt > 0) {flt})
        SELECT latest.customer_qbo_id AS e, latest.qbo_id AS est_id, latest.doc_number AS doc, latest.txn_date AS date,
               latest.txn_status AS status, latest.total_amt AS total, SUM(l.amount) AS amount,
               GROUP_CONCAT(DISTINCT NULLIF(TRIM(l.description), '') SEPARATOR ' | ') AS note
        FROM latest JOIN qbo_sales_transaction_lines l ON l.transaction_id = latest.id
        WHERE latest.rn = 1 AND l.amount <> 0
          AND (LOWER(l.item_name) LIKE '%appreciation%' OR LOWER(l.item_name) LIKE '%discount%')
        GROUP BY latest.customer_qbo_id, latest.qbo_id, latest.doc_number, latest.txn_date, latest.txn_status, latest.total_amt""")
    if ids is not None:
        if not ids:
            return []
        q = q.bindparams(bindparam("ids", expanding=True))
    return [{"entity_id": str(r["e"]), "estimate_qbo_id": str(r["est_id"]), "doc": r["doc"], "date": str(r["date"]) if r["date"] else None,
             "status": r["status"], "total": float(r["total"] or 0), "amount": round(-float(r["amount"] or 0), 2), "note": r["note"]}
            for r in conn.execute(q, {"ids": list(ids)} if ids is not None else {}).mappings().all()]


def estimators(conn):
    """{project qbo_id: quoted_by} from the pipeline: the won opportunity with the
    biggest value (a project can carry several quotes)."""
    out = {}
    for r in conn.execute(text("""
        SELECT project_qbo_id, quoted_by FROM opportunities
        WHERE project_qbo_id IS NOT NULL AND quoted_by IS NOT NULL AND quoted_by NOT IN ('', '?')
        ORDER BY project_qbo_id, (pipeline_status LIKE '100%') DESC,
                 COALESCE(order_value, contract_value, 0) DESC, id DESC""")).all():
        out.setdefault(str(r[0]), r[1])
    return out


def _extras(conn):
    out = {"estimator": estimators(conn), "customer": {}, "discount": defaultdict(float),
           "unbilled": defaultdict(lambda: defaultdict(float)), "crew_sched": {}, "closed_out": {}}
    for q, name in conn.execute(text("""
        SELECT qc.qbo_id, COALESCE(par.display_name, qc.display_name) FROM qbo_customers qc
        LEFT JOIN qbo_customers par ON par.qbo_id = qc.parent_qbo_id WHERE qc.is_project = 1""")).all():
        out["customer"][str(q)] = name
    for d in discount_lines(conn):
        if d["status"] in ACCEPTED:
            out["discount"][d["entity_id"]] += d["amount"]
    for e, cat, amt in conn.execute(text("""
        SELECT project_qbo_id, category, SUM(amount) FROM receipts
        WHERE qbo_line_id IS NULL AND project_qbo_id IS NOT NULL GROUP BY project_qbo_id, category""")).all():
        out["unbilled"][str(e)][RECEIPT_CATEGORY.get(cat, "Other")] += float(amt or 0)
    # 12/11: a schedule on a Pending or Rejected estimate isn't crew pay (as in Billing
    # and the Cash Flow forecast); 12/15: nor is an older schedule with no estimate on the job
    for e, total, lodging in conn.execute(text("""
        SELECT s.entity_id, SUM(i.amount), MAX(s.lodging_included)
        FROM project_payment_schedules s JOIN project_payment_installments i ON i.schedule_id = s.id
        WHERE """ + NOT_COUNTED_SQL + """
        GROUP BY s.id, s.entity_id""")).all():
        cur = out["crew_sched"].setdefault(str(e), {"total": 0.0, "lodging": 0.0})
        cur["total"] = round(cur["total"] + float(total or 0), 2)
        cur["lodging"] = round(cur["lodging"] + float(lodging or 0), 2)
    for e, at in conn.execute(text("""
        SELECT entity_id, at FROM project_closeout_steps WHERE step_key = 'margin' AND status = 'done'""")).all():
        out["closed_out"][str(e)] = str(at)[:10] if at else True
    return out


# The filter for a payment schedule (alias s) that counts as crew pay: its estimate's
# latest QuickBooks copy on the job is Accepted / Converted / Closed. A Pending or
# Rejected estimate's isn't crew pay yet (billing.routes NOT_COUNTED); 12/15 (owner,
# #58/#59): nor is an "older schedule" not tied to a current estimate (a Drive
# sheet's 'gs-' scope file, an estimate deleted or moved): reference only, out of
# every total. Python twin: crewlines.service.schedule_counts().
NOT_COUNTED_SQL = """EXISTS (SELECT 1 FROM qbo_transactions t WHERE t.id = (
                SELECT MAX(t2.id) FROM qbo_transactions t2 WHERE t2.entity_type = 'Estimate'
                AND t2.customer_qbo_id = s.entity_id AND t2.qbo_id = s.estimate_qbo_id)
              AND t.txn_status IN ('Accepted', 'Converted', 'Closed'))"""


def track(j, today=None):
    """One job's place in the cost & margin model (see the rules above): phase,
    estimated / actual margin, the per-category burndown and its flags."""
    today = today or date.today()
    contract = float(j.get("contract") or 0)
    est, act = j.get("est") or {}, j.get("act") or {}
    unb, pend = j.get("unbilled") or {}, j.get("pend") or {}
    planned = sum(est.values())
    cost = sum(act.values())
    m = job_money(contract, j.get("invoiced"), planned, cost)
    state = j.get("state")
    phase = {"upcoming": "upcoming", "active": "underway", "canceled": "canceled"}.get(
        state, "final" if j.get("closed_out") else "preliminary")
    end = date.fromisoformat(j["end"])
    elapsed = _elapsed(j) if phase == "underway" else (0.0 if phase == "upcoming" else 1.0)
    bills_until = end + timedelta(days=FINISHED_AFTER_DAYS)
    cats, flags = [], []
    for c in CATEGORIES:
        e, a, u, p = float(est.get(c, 0)), float(act.get(c, 0)), float(unb.get(c, 0)), float(pend.get(c, 0))
        if not (e or a or u or p):
            continue
        so_far = a + u
        used = round(so_far / e, 4) if e > 0 else None
        if phase in ("underway", "upcoming"):
            if e <= 0:
                status = "unbudgeted" if so_far > 0 else "ok"
            elif so_far > e:
                status = "over"
            elif so_far >= HEADSUP_PCT * e and (phase == "upcoming" or (elapsed < 1.0 and used > elapsed + 0.05)):
                status = "headsup"    # 90%+ used before the job ends, and ahead of its days (a job at its
                                      # last day with crew labor 100% paid is on plan, not a heads-up)
            elif phase == "underway" and elapsed >= LOW_MIN_ELAPSED and e >= LOW_MIN_ESTIMATE and used < elapsed * LOW_PACE:
                status = "low"
            else:
                status = "ok"
        else:
            if e <= 0:
                status = "unbudgeted" if a > 0 else "ok"
            elif a <= 0 and e >= LOW_MIN_ESTIMATE:
                status = "none"       # nothing recorded: check bills are tagged before trusting the margin
            elif a > e * (1 + OVER_PCT):
                status = "over"
            elif a < e * (1 - OVER_PCT):
                status = "under"
            else:
                status = "ok"
        row = {"category": c, "estimate": round(e, 2), "pending": round(p, 2), "qbo": round(a, 2), "receipts": round(u, 2),
               "so_far": round(so_far, 2), "used": used, "status": status,
               "difference": round(a - e, 2),
               "margin_pts": round(-(a - e) / contract * 100, 1) if contract > 0 else None}
        cats.append(row)
        if status in ("over", "headsup", "low") and phase in ("underway", "upcoming"):
            flags.append({"kind": status, "category": c, "estimate": row["estimate"], "so_far": row["so_far"], "used": used})
    crew = None
    cs = j.get("crew_sched")
    if cs and cs.get("total"):
        labor = cs["total"] - (cs.get("lodging") or 0)
        crew_est = float(est.get("Crew labor", 0)) + float(pend.get("Crew labor", 0))
        tol = max(CREW_TOL_ABS, CREW_TOL_PCT * crew_est)
        crew = {"scheduled": round(labor, 2), "lodging_in_schedule": round(cs.get("lodging") or 0, 2),
                "estimate": round(crew_est, 2), "gap": round(labor - crew_est, 2),
                "over": crew_est > 0 and labor - crew_est > tol}
        if crew["over"] and phase in ("upcoming", "underway"):
            flags.append({"kind": "crewpay", "category": "Crew labor", "estimate": crew["estimate"], "so_far": crew["scheduled"],
                          "used": round(labor / crew_est, 4) if crew_est else None})
    est_m = m["planned_margin_pct"]
    act_m = m["contract_margin_pct"] if phase in ("preliminary", "final") else None
    gap = round(act_m - est_m, 1) if act_m is not None and est_m is not None else None
    if phase == "preliminary" and today > bills_until and gap is not None:
        flags.append({"kind": "signoff", "gap": gap})
    return {
        "phase": phase, "elapsed": elapsed, "contract": round(contract, 2), "discount": j.get("discount") or 0.0,
        "planned_cost": m["planned_cost"], "est_margin_pct": est_m, "est_profit": m["planned_profit"],
        "cost": m["cost"], "receipts": round(sum(float(v) for v in unb.values()), 2),
        "so_far": round(cost + sum(float(v) for v in unb.values()), 2),
        "actual_margin_pct": act_m, "actual_profit": m["contract_profit"] if act_m is not None else None,
        "gap_pts": gap, "needs_reason": gap is not None and abs(gap) >= REASON_PTS,
        "bills_until": str(bills_until), "late_bills": phase == "preliminary" and today <= bills_until,
        "invoiced": m["revenue"], "categories": cats, "crew": crew, "flags": flags,
    }
