"""
Job cost & margin tracking API (Financials > Margins & job cost, the Projects
Dashboard cost card). Read-only except the exec alert switch.

  GET  /api/jobtrack/board?view=finished|closed|underway&months=12  or  &start=&end= (jobs that ended
                                              between two dates), &recent=1 counts jobs still waiting on late bills
  GET  /api/jobtrack/compare?start=&end=      from these contracts to the Bookings tab's total, step by step
  GET  /api/jobtrack/job/{entity_id}          one job: model, receipts, discounts, Closeout reason
  GET  /api/jobtrack/discounts?months=0       every discount, totals per customer / estimator
  GET  /api/jobtrack/alerts/me                is the exec switch on for me
  POST /api/jobtrack/alerts/me {on}           switch it (audited)
"""
from datetime import date
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import text

from app import swr
from app.audit import record_audit
from app.auth import get_current_user
from app.db import engine
from app.permissions import has_capability, PAGE_CASHFLOW, PAGE_FINANCIALS, PAGE_PM_PORTAL
from . import alerts as A, compare as CMP, service as S

router = APIRouter(prefix="/api/jobtrack", tags=["jobtrack"])


def _require(user, pm_ok=False):
    caps = (PAGE_FINANCIALS, PAGE_CASHFLOW) + ((PAGE_PM_PORTAL,) if pm_ok else ())
    if not any(has_capability(user, c) for c in caps):
        raise HTTPException(status_code=403, detail="Insufficient permissions")


@router.get("/board")
def board(view: str = "finished", months: int = Query(12, ge=0, le=120), start: Optional[date] = None,
          end: Optional[date] = None, recent: bool = False, user=Depends(get_current_user)):
    _require(user)
    if view not in ("finished", "closed", "underway"):
        raise HTTPException(400, "view must be finished, closed or underway")
    _order(start, end)
    if start or end or recent:              # any dates: worked out now from the saved job rows, not kept
        return S.board(view, months, start, end, recent)
    data, built = swr.get(f"jobtrack:{view}:{months}", 300, lambda: S.board(view, months or None))
    return {**data, "built_at": built}


def _order(start, end):
    if start and end and start > end:
        raise HTTPException(400, "The first date is after the last one")


@router.get("/compare")
def compare(start: Optional[date] = None, end: Optional[date] = None, recent: bool = False, user=Depends(get_current_user)):
    _require(user)
    _order(start, end)
    return CMP.compare(start or date(2015, 1, 1), end or date.today(), recent)


@router.get("/job/{entity_id}")
def job(entity_id: str, user=Depends(get_current_user)):
    _require(user, pm_ok=True)
    d = S.job(entity_id)
    if d is None:
        raise HTTPException(404, "No estimate or job cost on record for this project yet")
    return d


@router.get("/discounts")
def discounts(months: int = Query(0, ge=0, le=120), start: Optional[date] = None, end: Optional[date] = None,
              user=Depends(get_current_user)):
    _require(user)
    _order(start, end)
    if start or end:
        return S.discounts(months, start, end)
    data, built = swr.get(f"jobtrack:discounts:{months}", 300, lambda: S.discounts(months))
    return {**data, "built_at": built}


@router.get("/alerts/me")
def alerts_me(user=Depends(get_current_user)):
    _require(user, pm_ok=True)
    return {"on": user["id"] in A.exec_users()}


class Switch(BaseModel):
    on: bool


@router.post("/alerts/me")
def alerts_switch(body: Switch, user=Depends(get_current_user)):
    _require(user)
    with engine.begin() as conn:
        conn.execute(text(
            "INSERT INTO notification_prefs (user_id, kind, in_app, email) VALUES (:u, :k, :a, :a) "
            "ON DUPLICATE KEY UPDATE in_app = VALUES(in_app), email = VALUES(email)"),
            {"u": user["id"], "k": A.EXEC_KIND, "a": int(body.on)})
    record_audit(user, "jobtrack.exec_alerts", "user", str(user["id"]), user.get("email"), {"on": body.on})
    return {"on": body.on}
