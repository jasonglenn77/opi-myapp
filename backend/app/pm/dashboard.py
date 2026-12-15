"""Projects dashboard (12/5): every open job at a glance for executives and PMs.

GET /api/pm/dashboard returns every open job (the PM board's rows for all PMs:
stage, next step, alerts, crew-days, spend vs budget) plus what the dashboard
draws: contract value, billed and open invoices (project_financial_summary, the
same rollup All Projects reads), the job's date ranges and crews, and its
planned crew pay for the next 10 weeks. Users who can see Financials also get
the estimated profit per job and the company's invoiced / won by month.

The page filters by PM in the browser, so one cached payload serves everyone
(the board takes ~3 s on prod). ?fresh=1 rebuilds it.
"""
import threading
import time
from datetime import timedelta

from fastapi import APIRouter, Depends
from sqlalchemy import bindparam, text

from app.auth import require_capability
from app.db import engine
from app.permissions import PAGE_FINANCIALS, PAGE_PM_PORTAL, has_capability

router = APIRouter(prefix="/api/pm", tags=["pm-dashboard"])

TTL = 90            # seconds a built payload is reused
_cache = {"at": 0.0, "data": None}
_lock = threading.Lock()


def _cached(cache, lock, fn, fresh):
    """Built payload, rebuilt in the background once older than TTL so no
    viewer waits on a rebuild (12/8: a cold build took ~18 s on dev and every
    90 s one viewer waited it out, past nginx's 60 s limit under load -> 504).
    Only a missing payload (startup, bust()) or ?fresh=1 builds while waiting."""
    if fresh or not cache["data"]:
        with lock:
            if fresh or not cache["data"]:
                cache["data"] = fn()
                cache["at"] = time.time()
            return cache["data"]
    if time.time() - cache["at"] > TTL and not cache.get("busy"):
        cache["busy"] = True

        def run():
            try:
                with lock:
                    cache["data"] = fn()
                    cache["at"] = time.time()
            except Exception:
                pass
            finally:
                cache["busy"] = False
        threading.Thread(target=run, daemon=True).start()
    return cache["data"]


def _x(sql, *names):
    t = text(sql)
    for n in names:
        t = t.bindparams(bindparam(n, expanding=True))
    return t


def _f(v):
    return round(float(v or 0))


def build():
    from app.pm import lifecycle as L
    b = L.board(all=1, user={"project_manager_id": None, "id": 0})
    today = L.today_local()
    jobs = [j for j in b["jobs"] if not str(j["name"]).startswith("1000 -")]
    eids = [j["qbo_id"] for j in jobs] or ["-"]
    with engine.connect() as c:
        pfs = {str(r["qbo_id"]): r for r in c.execute(_x("""
            SELECT qc.qbo_id, pfs.estimate_line_amt contract, pfs.estimate_cost_amt est_cost,
                   pfs.invoice_line_amt invoiced, pfs.open_invoice_total_amt open_ar, pfs.projected_profit
            FROM project_financial_summary pfs JOIN qbo_customers qc ON qc.id = pfs.qbo_customer_id
            WHERE qc.qbo_id IN :e""", "e"), {"e": eids}).mappings()}
        lines = [dict(r) for r in c.execute(_x("""
            SELECT psi.id, psi.start_date, psi.end_date, psi.overage_days, qc.qbo_id pq,
                   ph.name AS package, ph.seq
            FROM project_schedule_items psi JOIN projects p ON p.id = psi.project_id
            JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
            LEFT JOIN project_phases ph ON ph.id = psi.package_id
            WHERE psi.start_date IS NOT NULL AND psi.end_date IS NOT NULL
              AND COALESCE(psi.status, '') <> 'canceled' AND qc.qbo_id IN :e
            ORDER BY psi.start_date, psi.id""", "e"), {"e": eids}).mappings()]
        crews = {}
        ids = [r["id"] for r in lines] or [-1]
        for r in c.execute(_x("""
            SELECT swc.schedule_item_id sid, COALESCE(co.name, wc.name) co
            FROM project_schedule_item_work_crews swc JOIN work_crews wc ON wc.id = swc.work_crew_id
            LEFT JOIN work_crews co ON co.id = COALESCE(swc.company_id, wc.parent_id)
            WHERE swc.schedule_item_id IN :i AND swc.unassigned_at IS NULL""", "i"), {"i": ids}).mappings():
            crews.setdefault(r["sid"], set()).add(r["co"])
        # Planned crew pay, next 10 weeks. Schedules "covered by the sheet" share the
        # main sheet's payments, so they're left out (else those Fridays count twice).
        cp = {}
        for r in c.execute(_x("""
            SELECT s.entity_id e, i.pay_date d, SUM(i.amount) amt
            FROM project_payment_installments i JOIN project_payment_schedules s ON s.id = i.schedule_id
            WHERE s.entity_id IN :e AND i.pay_date BETWEEN :t AND :t2
              AND COALESCE(i.status, '') NOT IN ('paid', 'canceled')
              AND COALESCE(s.source, '') <> 'sheet_covered'
              AND COALESCE((SELECT t.txn_status FROM qbo_transactions t WHERE t.entity_type = 'Estimate' AND t.qbo_id = s.estimate_qbo_id
                            ORDER BY t.id DESC LIMIT 1), '') IN ('Accepted', 'Converted', 'Closed')   -- 12/11 (T148): not owed until accepted; 12/15: older schedules (no estimate) don't count
            GROUP BY s.entity_id, i.pay_date""", "e"),
                {"e": eids, "t": today, "t2": today + timedelta(days=70)}).mappings():
            if r["amt"]:
                cp.setdefault(str(r["e"]), {})[str(r["d"])] = _f(r["amt"])
        pms = [r["name"] for r in c.execute(text("""
            SELECT TRIM(CONCAT(COALESCE(first_name, ''), ' ', COALESCE(last_name, ''))) name
            FROM project_managers WHERE is_active = 1 ORDER BY id""")).mappings()]

        def monthly(et, extra=""):
            return [{"ym": r["ym"], "amt": _f(r["amt"])} for r in c.execute(text(f"""
                SELECT DATE_FORMAT(txn_date, '%Y-%m') ym, SUM(total_amt) amt FROM qbo_transactions
                WHERE entity_type = '{et}' AND txn_date >= DATE_SUB(:t, INTERVAL 13 MONTH) {extra}
                GROUP BY ym ORDER BY ym"""), {"t": today}).mappings()]
        # 12/14: the PM's start-up steps per job (pm/startup.py): "Start-up 5 of 8",
        # "Running", late. Never break the dashboard over it.
        try:
            from app.pm.startup import summaries as su_summaries
            su = su_summaries(c, eids, today)
        except Exception:
            c.rollback()
            su = {}
        company = {
            "invoiced": monthly("Invoice"),
            "won": monthly("Estimate", "AND JSON_UNQUOTE(JSON_EXTRACT(raw_json, '$.TxnStatus')) = 'Accepted'"),
            "open_ar": _f(c.execute(text("""SELECT SUM(balance_amt) FROM qbo_transactions
                                            WHERE entity_type = 'Invoice' AND balance_amt > 0""")).scalar()),
        }

    rng, crw = {}, {}
    for ln in lines:
        e = str(ln["pq"])
        rng.setdefault(e, []).append({"s": str(ln["start_date"]), "e": str(ln["end_date"]),
                                      "ov": int(ln["overage_days"] or 0),
                                      "pk": ln["package"] or (f"Package {ln['seq']}" if ln["seq"] else None)})
        crw.setdefault(e, set()).update(x for x in crews.get(ln["id"], ()) if x)

    out = []
    for j in jobs:
        e = j["qbo_id"]
        p = pfs.get(e) or {}
        sp = j.get("spend") or {}
        cd = j.get("crew_days") or {}
        nx = j.get("next") or None
        out.append({
            "id": e, "name": j["name"], "cust": j["customer"], "status": j["status"],
            "pms": [x.strip() for x in (j.get("pm_names") or "").split(",") if x.strip()],
            "stage": j["stage"], "s": j["start_date"] and str(j["start_date"]), "e": j["end_date"] and str(j["end_date"]),
            "fin": j.get("finish"), "wd": j.get("work_days"), "ranges": rng.get(e, []),
            "val": _f(p.get("contract") or sp.get("contract")), "billed": _f(p.get("invoiced")),
            "ar": _f(p.get("open_ar")), "profit": _f(p.get("projected_profit")),
            "cd": {"q": cd.get("quoted"), "u": cd.get("used") or 0, "pl": cd.get("planned"), "src": cd.get("source")},
            "sp": {"k": _f(sp.get("known")), "b": _f(sp.get("budget")),
                   "lines": [{"b": x["bucket"], "bud": _f(x["budget"]), "sp": _f(x["spent"])} for x in sp.get("lines") or []]},
            "alerts": j["alerts"], "od": j["overdue"], "dt": j["due_today"], "att": j["attention"],
            "next": {k: nx.get(k) for k in ("key", "label", "due", "state", "who", "email")} if nx else None,
            "done": j["steps_done"], "total": j["steps_total"], "setup": j["setup_open"],
            "today": j.get("today") or {}, "crews": sorted(crw.get(e, set())), "cp": cp.get(e, {}),
            "su": su.get(e),
        })
    return {"today": str(today), "jobs": out, "pms": pms, "company": company,
            "deadline_hour": b.get("deadline_hour"), "built_at": time.time()}


@router.get("/dashboard")
def dashboard(fresh: int = 0, user=Depends(require_capability(PAGE_PM_PORTAL))):
    d = _cached(_cache, _lock, build, fresh)
    fin = has_capability(user, PAGE_FINANCIALS)
    me = None
    pm_id = user.get("project_manager_id")
    if pm_id:
        with engine.connect() as c:
            me = c.execute(text("""SELECT TRIM(CONCAT(COALESCE(first_name, ''), ' ', COALESCE(last_name, '')))
                                   FROM project_managers WHERE id = :p"""), {"p": pm_id}).scalar()
    jobs = d["jobs"] if fin else [{**j, "profit": None} for j in d["jobs"]]
    return {**d, "jobs": jobs, "company": d["company"] if fin else None, "can_fin": fin, "me": me}


def bust():
    """Drop the cached payload (after a step is ticked, so the page shows it)."""
    _cache["data"] = None


# ── New & in setup (12/5) ─────────────────────────────────────────────────────
# The same jobs as Project Setup's To do list, summarised for the dashboard: what
# was won, how long it has waited, and which setup step is holding each job. The
# work itself stays in Project Setup (the page links there).
_scache = {"at": 0.0, "data": None}
_slock = threading.Lock()


def build_setup():
    from app.setup import routes as SR
    q = SR.queue(include_all=False, scope="todo", user=None)
    rows = []
    for r in q["jobs"]:
        life = (r.get("life") or {}).get("status")
        steps = r.get("steps") or []
        rows.append({
            "key": r["key"], "pid": r.get("project_qbo_id"),
            "name": r.get("project_name") or r.get("title") or r["key"],
            "cust": r.get("customer"), "won": r.get("won"),
            "val": _f(r.get("contract") if r.get("contract") is not None else r.get("value")),
            "pms": r.get("pms") or [], "crews": r.get("crews") or [],
            "s": r.get("start"), "e": r.get("end"),
            "done": r["done"], "total": r["total"],
            # new: still being set up; review: a running job a change sent back
            "kind": "new" if life in (None, "setup") or not r.get("project_qbo_id") else "review",
            "life": (r.get("life") or {}).get("label"),
            "steps": [{"k": x["key"], "st": x["state"]} for x in steps],
            "next": next(({"k": x["key"], "label": x["label"], "st": x["state"]} for x in steps
                          if x["state"] in ("todo", "waiting", "review")), None),
            "flags": [{"tone": f["tone"], "text": f["text"]} for f in r.get("flags") or []],
            "pt": bool(r.get("all_pass_through")),
        })
    return {"today": q["today"], "jobs": rows,
            "steps": [{"k": s["key"], "stage": s["stage"], "label": s["label"]} for s in q["steps"]],
            "built_at": time.time()}


@router.get("/dashboard/setup")
def dashboard_setup(fresh: int = 0, user=Depends(require_capability(PAGE_PM_PORTAL))):
    d = _cached(_scache, _slock, build_setup, fresh)
    return {**d, "can_setup": has_capability(user, "page.assignment")}


def bust_setup():
    _scache["data"] = None
