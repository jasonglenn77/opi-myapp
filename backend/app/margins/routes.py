"""
Margins by PM and completion month (the new Financials view OPI asked for:
"filter by PM and completion month for margins, and export").

  GET /api/margins?months=12

One row per finished job: its completion month (jobcost/completion.py: the
completion form's date, else the last scheduled day), PM, revenue, cost, profit,
margin and the margin the estimate planned, all from the one definition in
jobcost/service.py (job_money). Jobs with nothing billed or no costs yet are
listed with a flag and left out of the totals. closed = Closeout signed off
(lifecycle status closed). The page groups them by PM x month; exporting a group uses the
existing Financials export (/api/reports/financials.xlsx) with those job ids.
"""
from datetime import date

from fastapi import APIRouter, Depends

from app.auth import require_capability
from app.db import engine
from app.jobcost import completion as COMP, service as JC

router = APIRouter(prefix="/api/margins", tags=["margins"])


@router.get("")
def margins(months: int = 12, user=Depends(require_capability("page.financials"))):
    # 12/8 perf: built in the background and kept up to 10 minutes (app/swr.py);
    # finished jobs' numbers barely move within that.
    from app import swr
    months = max(1, min(int(months), 36))
    rows, at = swr.get(f"margins:{months}", 600, lambda: _rows(months))
    return {**rows, "as_of": at}


def _rows(months):
    today = date.today()
    y, m = today.year, today.month - (months - 1)
    while m <= 0:
        m += 12
        y -= 1
    since = date(y, m, 1)
    with engine.connect() as conn:
        done = COMP.load(conn)
    rows = []
    for j in JC.dataset()["jobs"]:
        if j["state"] != "finished":
            continue
        dd = done.get(str(j["id"])) or {}
        best = dd.get("best")
        if not best or best < since:
            continue
        # One definition (jobcost/service.py job_money, 2026-11-30): revenue is what
        # was billed, never the contract; a job with nothing billed or no costs
        # yet has no margin and stays out of the totals (counted = False).
        m = JC.job_money(j.get("contract"), j.get("invoiced"),
                         sum(float(v or 0) for v in (j.get("est") or {}).values()),
                         sum(float(v or 0) for v in (j.get("act") or {}).values()))
        rows.append({
            "id": str(j["id"]), "name": j["name"], "pm": j.get("pm") or "No PM", "month": best.isoformat()[:7],
            "completed": best.isoformat(), "completed_source": dd.get("best_source"),
            "contract": m["contract"], "revenue": m["revenue"], "cost": m["cost"], "profit": m["profit"],
            "margin": m["margin_pct"], "planned_margin": m["planned_margin_pct"],
            "planned_cost": m["planned_cost"], "planned_profit": m["planned_profit"],
            "closed": j.get("status") == "closed",
            "counted": m["margin_pct"] is not None, "flags": m["flags"],
            "open_ar": round(float(j.get("open_ar") or 0), 2),
        })
    rows.sort(key=lambda r: (r["month"], r["pm"], r["name"]), reverse=True)
    return {"since": since.isoformat(), "rows": rows}
