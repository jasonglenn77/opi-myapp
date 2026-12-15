"""All projects (12/14): every QuickBooks project on one list for the Projects dashboard.

GET /api/pm/dashboard/all returns one row per project: where it is in the job's life
(the derived status from projects/lifecycle.statuses, plus "Ready for closeout" when
the PM has said so), its PMs and dates, the money (contract, invoiced, collected,
open A/R, cost to date, crew pay still planned), field activity (photos filed in
the last 7 days, from the app or the nightly Google Drive copy, and the last crew
Daily Update) and open flags. Profit only for users who can see Financials.

Jobs with no app schedule are older QuickBooks-only jobs: they're "History", or
"Billing" while an invoice is still open.

One cached payload serves everyone (same pattern as dashboard.py); ?fresh=1 rebuilds.
"""
import threading
import time
from collections import defaultdict
from datetime import timedelta

from fastapi import APIRouter, Depends
from sqlalchemy import bindparam, text

from app.auth import require_capability
from app.db import engine
from app.permissions import PAGE_FINANCIALS, PAGE_PM_PORTAL, has_capability
from app.pm.dashboard import _cached

router = APIRouter(prefix="/api/pm", tags=["pm-portfolio"])

_cache = {"at": 0.0, "data": None}
_lock = threading.Lock()


def _x(sql, *names):
    t = text(sql)
    for n in names:
        t = t.bindparams(bindparam(n, expanding=True))
    return t


def _f(v):
    return round(float(v or 0))


def _safe(c, sql, params=None):
    """Optional sources (tables a later migration adds) must never break the list."""
    try:
        return c.execute(text(sql), params or {}).all()
    except Exception:
        c.rollback()
        return []


def build():
    from app.pm import lifecycle as PL
    from app.projects import lifecycle as LC
    today = PL.today_local()
    wk = today - timedelta(days=7)
    with engine.connect() as c:
        st = LC.statuses(c)
        from app.projects import books as BK
        books_open = set(BK.forecast_candidates(c))
        rows = c.execute(text("""
            SELECT qc.qbo_id e, qc.display_name name, par.display_name cust,
                   pfs.estimate_line_amt contract, pfs.estimate_cost_amt est_cost, pfs.invoice_line_amt invoiced,
                   pfs.open_invoice_total_amt open_ar, pfs.expense_line_amt cost, pfs.projected_profit pp,
                   pfs.actual_profit ap
            FROM qbo_customers qc
            LEFT JOIN qbo_customers par ON par.qbo_id = qc.parent_qbo_id
            LEFT JOIN project_financial_summary pfs ON pfs.qbo_customer_id = qc.id
            WHERE qc.is_project = 1""")).mappings().all()
        pms = defaultdict(set)
        for e, nm in c.execute(text("""
            SELECT qc.qbo_id, TRIM(CONCAT(COALESCE(pm.first_name, ''), ' ', COALESCE(pm.last_name, '')))
            FROM project_schedule_item_project_managers m
            JOIN project_managers pm ON pm.id = m.project_manager_id
            JOIN project_schedule_items s ON s.id = m.schedule_item_id
            JOIN projects p ON p.id = s.project_id JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
            WHERE m.unassigned_at IS NULL""")).all():
            if nm:
                pms[str(e)].add(nm)
        crews = defaultdict(set)
        for e, co in c.execute(text("""
            SELECT qc.qbo_id, COALESCE(co.name, wc.name)
            FROM project_schedule_item_work_crews swc JOIN work_crews wc ON wc.id = swc.work_crew_id
            LEFT JOIN work_crews co ON co.id = COALESCE(swc.company_id, wc.parent_id)
            JOIN project_schedule_items s ON s.id = swc.schedule_item_id
            JOIN projects p ON p.id = s.project_id JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
            WHERE swc.unassigned_at IS NULL""")).all():
            if co:
                crews[str(e)].add(co)
        # Crew pay still planned: unpaid installments of accepted estimates (same
        # rule as the dashboard's crew pay chart; sheet_covered schedules excluded).
        # Estimate status = its latest QuickBooks row (one grouped query; a correlated
        # subquery here took 15 s).
        est_st = {str(q): st for q, st in c.execute(text("""
            SELECT t.qbo_id, t.txn_status FROM qbo_transactions t
            JOIN (SELECT qbo_id, MAX(id) mid FROM qbo_transactions WHERE entity_type = 'Estimate' GROUP BY qbo_id) m
              ON m.mid = t.id""")).all()}
        crew_left = defaultdict(float)
        for e, q, a in c.execute(text("""
            SELECT s.entity_id, s.estimate_qbo_id, SUM(i.amount)
            FROM project_payment_installments i JOIN project_payment_schedules s ON s.id = i.schedule_id
            WHERE COALESCE(i.status, '') NOT IN ('paid', 'canceled')
              AND COALESCE(s.source, '') <> 'sheet_covered'
            GROUP BY s.entity_id, s.estimate_qbo_id""")).all():
            if est_st.get(str(q), "") in ("Accepted", "Converted", "Closed"):   # 12/15: older schedules (no estimate) don't count
                crew_left[str(e)] += float(a or 0)
        photos = {str(e): (int(n7 or 0), last) for e, n7, last in c.execute(text("""
            SELECT entity_id,
                   SUM(COALESCE(drive_modified, created_at) >= :wk),
                   MAX(DATE(COALESCE(drive_modified, created_at)))
            FROM documents
            WHERE entity_type = 'project' AND content_type LIKE 'image/%%' AND drive_removed_at IS NULL
            GROUP BY entity_id"""), {"wk": wk}).all()}
        daily = {str(e): d for e, d in _safe(c, """
            SELECT project_qbo_id, MAX(report_date) FROM form_submissions
            WHERE form_code = 'daily_update' GROUP BY project_qbo_id""")}
        flags = defaultdict(int)
        for e, n in _safe(c, "SELECT entity_id, COUNT(*) FROM project_flags WHERE resolved_at IS NULL GROUP BY entity_id"):
            flags[str(e)] = int(n)
        ready = {str(e): at for e, at in _safe(c, """
            SELECT entity_id, ready_at FROM project_closeout_ready WHERE status = 'ready' AND cleared_at IS NULL""")}
        # 12/14: the PM's start-up steps (pm/startup.py) for jobs not yet finished:
        # su = {n, of, ready, running, label, late, late_n, late_why, next, next_key}
        try:
            from app.pm.startup import summaries as su_summaries
            su = su_summaries(c, [e for e, x in st.items() if x.get("status") in ("setup", "scheduled", "in_progress")], today)
        except Exception:
            c.rollback()
            su = {}

    out = []
    for r in rows:
        e = str(r["e"])
        s = st.get(e)
        contract, invoiced, ar = _f(r["contract"]), _f(r["invoiced"]), _f(r["open_ar"])
        if s:
            status, label, why = s["status"], s["label"], s["why"]
            start, last = s["start"], s["last_day"]
            if status == "closing" and e not in books_open:
                # Finished before the app's 10/1/26 start and not brought back: its books are closed.
                status, label, why = "closed", "Closed", "Finished before the app started (10/01/26): books closed"
            elif status in ("in_progress", "closing") and e in ready:
                status, label, why = "ready_closeout", "Ready for closeout", f"PM marked ready {ready[e]:%m/%d/%y}"
        else:
            status = "billing" if ar > 0 else "history"
            label, why, start, last = ("Billing" if ar > 0 else "History"), "No app schedule (QuickBooks only)", None, None
        n7, lastp = photos.get(e, (0, None))
        name = r["name"] or e
        out.append({
            "id": e, "name": name, "cust": r["cust"] or "", "status": status, "label": label, "why": why,
            "review": bool(s and s["needs_review"]), "s": start, "e": last,
            "pms": sorted(pms.get(e, ())), "crews": sorted(crews.get(e, ())),
            "val": contract, "billed": invoiced, "paid": max(0, invoiced - ar), "ar": ar,
            "unbilled": max(0, contract - invoiced), "cost": _f(r["cost"]), "est_cost": _f(r["est_cost"]),
            "crew_left": _f(crew_left.get(e, 0)),
            "profit": _f(r["ap"] if status in ("closed", "history") else r["pp"]),
            "ph7": n7, "ph_last": str(lastp) if lastp else None,
            "du_last": str(daily[e]) if daily.get(e) else None, "flags": flags.get(e, 0),
            "su": su.get(e),
        })
    out.sort(key=lambda j: (j["e"] or j["s"] or "0000"), reverse=True)
    return {"today": str(today), "jobs": out, "built_at": time.time()}


@router.get("/dashboard/all")
def dashboard_all(fresh: int = 0, user=Depends(require_capability(PAGE_PM_PORTAL))):
    d = _cached(_cache, _lock, build, fresh)
    fin = has_capability(user, PAGE_FINANCIALS)
    jobs = d["jobs"] if fin else [{**j, "profit": None, "cost": None, "est_cost": None} for j in d["jobs"]]
    return {**d, "jobs": jobs, "can_fin": fin}


def bust():
    _cache["data"] = None
