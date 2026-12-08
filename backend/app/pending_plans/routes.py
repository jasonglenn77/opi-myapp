"""Pending change order plans API (12/8, owner #46). See service.py.

  GET    /api/pending-plans/{eid}                 pending change orders + their plans (syncs first)
  PUT    /api/pending-plans/{eid}/plan            {estimate_qbo_id | co_id, start_date, end_date, crew_id,
                                                   contract_labor, rows, build} create / update a plan
  DELETE /api/pending-plans/{eid}/plan/{plan_id}  take the plan back (withdraws its conditional offer)

The conditional crew offer is sent through the normal offer endpoint
(POST /api/offers/project/{eid} with plan_id).
"""
from typing import List, Optional, Union

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import text

from app.audit import record_audit
from app.auth import get_current_user
from app.db import engine
from app.permissions import has_capability, PAGE_CUSTOMERS
from . import service as S

router = APIRouter(prefix="/api/pending-plans", tags=["pending-plans"])


def _require(user):
    if not has_capability(user, PAGE_CUSTOMERS):
        raise HTTPException(status_code=403, detail="Insufficient permissions")


def _project(conn, eid):
    r = conn.execute(text("SELECT qbo_id, display_name FROM qbo_customers WHERE qbo_id = :e"), {"e": eid}).mappings().first()
    if not r:
        raise HTTPException(404, "Project not found")
    return r


def _payload(eid):
    with engine.connect() as conn:
        pr = _project(conn, eid)
        out = S.overview(conn, eid)
        out["crews"] = [{"id": r["id"], "name": r["name"], "label": r["name"] + (f" · {r['boss_name']}" if r["boss_name"] else "")}
                        for r in conn.execute(text("""SELECT id, name, boss_name FROM work_crews
                                                      WHERE parent_id IS NULL AND (is_active = 1 OR is_active IS NULL)
                                                      ORDER BY sort_order, name""")).mappings()]
    out["project"] = {"id": str(eid), "name": pr["display_name"]}
    return out


@router.get("/{eid}")
def get_plans(eid: str, user=Depends(get_current_user)):
    _require(user)
    try:
        S.sync(eid, user.get("id"))
    except Exception:  # noqa: BLE001 — the list still shows; the watch retries
        pass
    return _payload(eid)


class Row(BaseModel):
    pay_date: Optional[str] = None
    amount: Optional[float] = None
    send_invoice_date: Optional[str] = None
    note: Optional[str] = None


class PlanIn(BaseModel):
    estimate_qbo_id: Optional[str] = None
    co_id: Optional[int] = None
    start_date: Optional[str] = None
    end_date: Optional[str] = None
    crew_id: Optional[int] = None
    contract_labor: Optional[float] = None
    rows: Optional[List[Row]] = None
    build: bool = False          # (re)build the rows from the dates


@router.put("/{eid}/plan")
def save_plan(eid: str, body: PlanIn, user=Depends(get_current_user)):
    _require(user)
    if not (body.estimate_qbo_id or body.co_id):
        raise HTTPException(400, "Which change order?")
    fields = {k: v for k, v in body.model_dump(exclude_unset=True).items() if k not in ("estimate_qbo_id", "co_id")}
    if body.rows is not None:
        fields["rows"] = [r.model_dump() for r in body.rows]
    with engine.begin() as conn:
        pr = _project(conn, eid)
        try:
            pid = S.save(conn, eid, estimate_qbo_id=body.estimate_qbo_id, co_id=body.co_id, fields=fields,
                         user_id=user.get("id"))
        except ValueError as e:
            raise HTTPException(400, str(e))
    record_audit(user, "pending_co.plan", "project", eid, pr["display_name"],
                 {"plan_id": pid, "estimate": body.estimate_qbo_id, "co_id": body.co_id,
                  **{k: (v if k != "rows" else len(v or [])) for k, v in fields.items()}})
    return _payload(eid)


@router.delete("/{eid}/plan/{plan_id}")
def remove_plan(eid: str, plan_id: int, user=Depends(get_current_user)):
    _require(user)
    with engine.begin() as conn:
        pr = _project(conn, eid)
        p = S.plan(conn, plan_id)
        if not p or str(p["entity_id"]) != str(eid) or p["status"] != "planned":
            raise HTTPException(404, "No plan to take back")
        withdrawn = S.drop(conn, p, "removed", "Taken back by the office")
    record_audit(user, "pending_co.plan_removed", "project", eid, pr["display_name"],
                 {"plan_id": plan_id, "offers_withdrawn": [o["id"] for o in withdrawn]})
    return _payload(eid)
