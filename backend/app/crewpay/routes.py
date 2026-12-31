"""
Contractor Payments API.

  GET  /api/crew-payments                     issues, jobs, pay runs, crews
  GET  /api/crew-payments/review              the crew pay review page (review.py)
  GET  /api/crew-payments/hub                 the Crews hub: review + crews, offers, steps (hub.py)
  GET  /api/crew-payments/job/{entity_id}     schedules, bills, change log for a job
  GET  /api/crew-payments/job/{entity_id}/forms   crew forms on file for a job
  POST /api/crew-payments/decision            record a decision on an issue
  POST /api/crew-payments/approval            approve / hold upcoming payments
  POST /api/crew-payments/schedule/{id}/lodging   lodging included in a schedule
  GET  /api/crew-payments/contacts            crew bosses and crew leads: name, phone, email
  PATCH /api/crew-payments/contacts/{crew_id} edit one crew boss / crew lead contact

Viewing needs page.cashflow (crew pay across jobs is office and owner data).
Decisions on issues are open to the same people; approving or holding a payment
needs financial.signoff. Holding a payment here is a flag for whoever runs
payroll: the app doesn't pay crews, so it can't stop a payment.
"""
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from sqlalchemy import text

from app.audit import record_audit
from app.auth import get_current_user
from app.db import engine
from app.permissions import has_capability, FINANCIAL_SIGNOFF, PAGE_CREW_PAY, PAGE_CUSTOMERS
from . import forms as FORMS
from . import service as S

router = APIRouter(prefix="/api/crew-payments", tags=["crew-payments"])


def _require(user):
    if not has_capability(user, PAGE_CREW_PAY):
        raise HTTPException(status_code=403, detail="Insufficient permissions")


@router.get("")
def get_all(fresh: bool = False, user=Depends(get_current_user)):
    _require(user)
    return {**S.dataset(force=fresh), "can_sign": has_capability(user, FINANCIAL_SIGNOFF)}


@router.get("/review")
def review(user=Depends(get_current_user)):
    """The crew pay review page: open jobs, pay lines matched to bills, Drive beside the app."""
    _require(user)
    from . import review as R
    return {**R.build(), "can_sign": has_capability(user, FINANCIAL_SIGNOFF)}


@router.get("/hub")
def hub(fresh: bool = False, user=Depends(get_current_user)):
    """The Crews hub: the review dataset plus crew assignment, offers and the
    schedule-reviewed step per open project (hub.py). fresh=1 after an edit."""
    _require(user)
    from . import hub as H
    data, meta = H.dataset(fresh=fresh)
    # 12/15: the saved build is plain JSON already: sent as is (no re-encoding pass).
    # A build made while the crew pay checks were being rebuilt is re-asked for a
    # short while: once they're saved, the hub's fingerprint changes and it rebuilds.
    base = data.get("snapshot") or {}
    refreshing = bool(meta.get("refreshing") or (base.get("refreshing") and (meta.get("age") or 0) < 120))
    from . import runsend as RS
    runs = H.with_approvals(data.get("runs") or [])
    return JSONResponse({**data, "snapshot": {**base, "hub": meta, "refreshing": refreshing},
                         "runs": runs, "sends": RS.sends(runs),
                         "can_sign": has_capability(user, FINANCIAL_SIGNOFF)})


@router.get("/job/{entity_id}")
def job(entity_id: str, user=Depends(get_current_user)):
    _require(user)
    return S.job_detail(entity_id)


@router.get("/job/{entity_id}/forms")
def job_forms(entity_id: str, user=Depends(get_current_user)):
    _require(user)
    with engine.connect() as conn:
        groups = FORMS.for_job(conn, entity_id)
    return {"groups": groups, "can_browse": has_capability(user, PAGE_CUSTOMERS)}


class DecisionIn(BaseModel):
    key: str
    entity_id: Optional[str] = None
    status: Optional[str] = None     # None clears the decision
    amount: Optional[float] = None
    note: Optional[str] = None
    fingerprint: Optional[str] = None


@router.post("/decision")
def decide(body: DecisionIn, user=Depends(get_current_user)):
    _require(user)
    if body.status and body.status not in S.DECISION_LABELS:
        raise HTTPException(status_code=400, detail="Unknown decision")
    with engine.begin() as conn:
        old = conn.execute(text("SELECT status, amount, note FROM review_decisions WHERE ikey = :k"), {"k": body.key}).mappings().first()
        if body.status:
            conn.execute(text("""
                INSERT INTO review_decisions (ikey, area, entity_id, status, amount, note, fingerprint, decided_by)
                VALUES (:k, 'crew_pay', :e, :s, :a, :n, :f, :by)
                ON DUPLICATE KEY UPDATE status = VALUES(status), amount = VALUES(amount), note = VALUES(note),
                  fingerprint = VALUES(fingerprint), decided_by = VALUES(decided_by), decided_at = NOW()
            """), {"k": body.key, "e": body.entity_id, "s": body.status, "a": body.amount,
                   "n": (body.note or "").strip()[:500] or None, "f": body.fingerprint, "by": user.get("email")})
        else:
            conn.execute(text("DELETE FROM review_decisions WHERE ikey = :k"), {"k": body.key})
    record_audit(user, "crew_review.decision", "review_decision", body.key, None,
                 {"entity_id": body.entity_id, "from": dict(old) if old else None, "status": body.status,
                  "amount": body.amount, "note": body.note})
    return {"ok": True}


class ApprovalIn(BaseModel):
    ids: List[int]
    decision: Optional[str] = None   # approved | hold | None to clear
    note: Optional[str] = None


@router.post("/approval")
def approve(body: ApprovalIn, user=Depends(get_current_user)):
    _require(user)
    if not has_capability(user, FINANCIAL_SIGNOFF):
        raise HTTPException(status_code=403, detail="Approving or holding a crew payment needs sign-off access")
    if body.decision not in ("approved", "hold", None):
        raise HTTPException(status_code=400, detail="decision must be approved or hold")
    with engine.begin() as conn:
        for iid in body.ids:
            r = conn.execute(text("""SELECT i.pay_date, i.amount, s.entity_id, s.source_file_name
                                     FROM project_payment_installments i JOIN project_payment_schedules s ON s.id = i.schedule_id
                                     WHERE i.id = :i"""), {"i": iid}).mappings().first()
            if not r:
                continue
            if body.decision:
                conn.execute(text("""
                    INSERT INTO crew_pay_approvals (installment_id, decision, pay_date, amount, note, decided_by)
                    VALUES (:i, :d, :p, :a, :n, :by)
                    ON DUPLICATE KEY UPDATE decision = VALUES(decision), pay_date = VALUES(pay_date), amount = VALUES(amount),
                      note = VALUES(note), decided_by = VALUES(decided_by), decided_at = NOW()
                """), {"i": iid, "d": body.decision, "p": r["pay_date"], "a": r["amount"],
                       "n": (body.note or "").strip()[:500] or None, "by": user.get("email")})
            else:
                conn.execute(text("DELETE FROM crew_pay_approvals WHERE installment_id = :i"), {"i": iid})
            record_audit(user, f"crew_payment.{body.decision or 'approval_cleared'}", "crew_installment", iid, r["source_file_name"],
                         {"entity_id": r["entity_id"], "pay_date": r["pay_date"], "amount": r["amount"], "note": body.note})
    return {"ok": True}


class LodgingIn(BaseModel):
    amount: Optional[float] = None
    note: Optional[str] = None


@router.post("/schedule/{sid}/lodging")
def set_lodging(sid: int, body: LodgingIn, user=Depends(get_current_user)):
    """How much of a schedule's amounts is really lodging (housing the crew is
    paid for). The budget check compares the schedule to labor plus this amount;
    2026-12-04 (#32): the open payments re-balance to labor + housing and the
    estimate's Lodging plan drops by it (payments.routes.set_housing)."""
    _require(user)
    if body.amount is not None and body.amount < 0:
        raise HTTPException(status_code=400, detail="Amount can't be negative")
    with engine.begin() as conn:
        old = conn.execute(text("SELECT entity_id, lodging_included, source_file_name FROM project_payment_schedules WHERE id = :s"),
                           {"s": sid}).mappings().first()
        if not old:
            raise HTTPException(status_code=404, detail="Schedule not found")
        # 2026-12-04 (#32): the same as housing set on the crew offer: the
        # payments re-balance to labor + housing and the Lodging plan drops by it
        from app.payments.routes import set_housing
        set_housing(conn, sid, body.amount, body.note)
    record_audit(user, "crew_schedule.lodging", "crew_schedule", sid, old["source_file_name"],
                 {"entity_id": old["entity_id"], "changes": {"lodging_included": [old["lodging_included"], body.amount]}, "note": body.note})
    return {"ok": True}


# ---------------------------------------------------------------------------
# 12/14 (owner): crew contacts (Crews page)
# ---------------------------------------------------------------------------
import re

EMAIL_RE = re.compile(r"^[^@\s,;]+@[^@\s,;]+\.[A-Za-z]{2,}$")


@router.get("/contacts")
def crew_contacts(user=Depends(get_current_user)):
    """Every crew company (the boss) and its crew leads, with phone and email
    (work_crews: a company row is the boss, a child row is a lead). Nothing is
    sent to these emails except a sign-in link the crew asks for on the login page."""
    _require(user)
    with engine.connect() as conn:
        rows = [dict(r) for r in conn.execute(text("""
            SELECT id, name, boss_name, parent_id, phone, email, COALESCE(is_active, 1) AS active
            FROM work_crews ORDER BY sort_order, name""")).mappings()]
    leads = {}
    for r in rows:
        if r["parent_id"] is not None:
            leads.setdefault(int(r["parent_id"]), []).append(
                {"id": r["id"], "name": r["name"], "phone": r["phone"], "email": r["email"], "active": bool(r["active"])})
    cos = [{"id": r["id"], "name": r["name"], "boss_name": r["boss_name"], "phone": r["phone"], "email": r["email"],
            "active": bool(r["active"]), "leads": leads.get(int(r["id"]), [])} for r in rows if r["parent_id"] is None]
    return {"companies": cos}


class ContactIn(BaseModel):
    boss_name: Optional[str] = None   # a crew company (boss) only
    name: Optional[str] = None        # a crew lead only (a company's name is its QuickBooks vendor match)
    phone: Optional[str] = None
    email: Optional[str] = None


@router.patch("/contacts/{crew_id}")
def edit_crew_contact(crew_id: int, body: ContactIn, user=Depends(get_current_user)):
    _require(user)
    sent = body.model_fields_set
    with engine.begin() as conn:
        cur = conn.execute(text("SELECT name, boss_name, parent_id, phone, email FROM work_crews WHERE id = :i"),
                           {"i": crew_id}).mappings().first()
        if not cur:
            raise HTTPException(status_code=404, detail="Crew not found")
        is_lead = cur["parent_id"] is not None
        new = {}
        if "email" in sent:
            em = (body.email or "").strip() or None
            if em and not EMAIL_RE.match(em):
                raise HTTPException(status_code=400, detail=f"\"{em}\" isn't an email address")
            new["email"] = em[:255] if em else None
        if "phone" in sent:
            ph = " ".join((body.phone or "").split()) or None
            if ph and len(re.sub(r"\D", "", ph)) < 7:
                raise HTTPException(status_code=400, detail="That phone number looks too short")
            new["phone"] = ph[:64] if ph else None
        if "boss_name" in sent:
            if is_lead:
                raise HTTPException(status_code=400, detail="A crew lead has no boss name")
            new["boss_name"] = " ".join((body.boss_name or "").split())[:120] or None
        if "name" in sent:
            if not is_lead:
                raise HTTPException(status_code=400, detail="A crew company's name isn't changed here")
            nm = " ".join((body.name or "").split())[:120]
            if not nm:
                raise HTTPException(status_code=400, detail="A crew lead needs a name")
            new["name"] = nm
        changes = {k: [cur[k], v] for k, v in new.items() if (cur[k] or None) != v}
        if changes:
            conn.execute(text(f"UPDATE work_crews SET {', '.join(f'{k} = :{k}' for k in changes)} WHERE id = :i"),
                         {**{k: v[1] for k, v in changes.items()}, "i": crew_id})
    if changes:
        record_audit(user, "crew.contact", "work_crew", crew_id, cur["name"], {"changes": changes, "from": "crews page"})
    return {"ok": True, "changed": sorted(changes)}
