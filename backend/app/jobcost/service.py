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
        cat = category_of(r[1])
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
            cat = category_of(r[1])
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

        act = actual_by_category(conn)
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
                     "act": {c: round(act[pid].get(c, 0.0), 2) for c in cats}})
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
            "SELECT CURDATE()"))


SNAP_KEY = "jobcost"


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
            if category_of(r["item"]) == cat:
                pend_cost[r["doc"]] = pend_cost.get(r["doc"], 0.0) + float(r["amount"] or 0)
    pending = [{**c, "category_cost": round(pend_cost[c["doc_number"]], 2) if c.get("doc_number") in pend_cost else None}
               for c in pcos]
    est_out = [{"doc": r["doc"], "item": r["item"], "description": r["description"],
                "qty": float(r["qty"]) if r["qty"] is not None else None, "amount": float(r["amount"] or 0)}
               for r in est_lines if category_of(r["item"]) == cat and float(r["amount"] or 0) != 0]
    act_out = [{"type": "Card" if r["type"] == "Purchase" else "Bill", "doc": r["doc"], "date": str(r["date"]),
                "vendor": r["vendor"] or "Unknown", "item": r["item"], "description": r["description"],
                "amount": float(r["amount"] or 0)}
               for r in bills if category_of(r["item"]) == cat]
    return {"estimate_lines": est_out, "actual_lines": act_out, "pending_change_orders": pending}
