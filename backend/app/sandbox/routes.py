"""Sandbox API (2026-12-02): status + reset, and Practice QuickBooks.

Everything except GET /status answers 404 unless the server runs with
APP_MODE=sandbox, so none of it exists on the real app.
"""
from typing import Dict, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app.audit import record_audit
from app.auth import get_current_user
from . import SANDBOX
from . import fakeqbo as F

router = APIRouter(prefix="/api/sandbox", tags=["sandbox"])


def _sandbox_only():
    if not SANDBOX:
        raise HTTPException(404, "Not found")


def _do(user, action, label, fn, *a, **kw):
    _sandbox_only()
    try:
        out = fn(*a, **kw)
    except F.FakeQboError as e:
        raise HTTPException(400, str(e))
    record_audit(user, f"sandbox.{action}", "sandbox", out.get("qbo_id") if isinstance(out, dict) else None, label,
                 {"result": out})
    return {"result": out, "after": F.after_changes()}


@router.get("/status")
def status(user=Depends(get_current_user)):
    if not SANDBOX:
        return {"sandbox": False}
    from . import reset as R
    return {"sandbox": True, **R.state()}


class ResetIn(BaseModel):
    full: bool = False


@router.post("/reset")
def reset(body: ResetIn, user=Depends(get_current_user)):
    _sandbox_only()
    from . import reset as R
    if R.state().get("running"):
        raise HTTPException(409, "A reset is already running")
    record_audit(user, "sandbox.reset", "sandbox", None, "Reset sandbox", {"full": body.full})
    R.reset_in_background(by=user["email"], full=body.full)
    return {"ok": True}


# ── Practice QuickBooks ──────────────────────────────────────────────────────
@router.get("/qbo/lookups")
def qbo_lookups(user=Depends(get_current_user)):
    _sandbox_only()
    return F.lookups()


@router.get("/qbo/docs/{qbo_id}")
def qbo_docs(qbo_id: str, user=Depends(get_current_user)):
    _sandbox_only()
    return F.project_docs(qbo_id)


@router.get("/qbo/made")
def qbo_made(user=Depends(get_current_user)):
    _sandbox_only()
    return F.made_here()


class CustomerIn(BaseModel):
    name: str


@router.post("/qbo/customer")
def qbo_customer(body: CustomerIn, user=Depends(get_current_user)):
    return _do(user, "customer", body.name, F.create_customer, body.name)


class EstimateIn(BaseModel):
    customer_qbo_id: str
    doc_number: Optional[str] = None
    status: str = "Pending"
    txn_date: Optional[str] = None
    scope: Optional[str] = None
    items: Optional[Dict[str, Dict[str, Optional[float]]]] = None
    copy_from: Optional[str] = None
    total: Optional[float] = None


@router.post("/qbo/estimate")
def qbo_estimate(body: EstimateIn, user=Depends(get_current_user)):
    return _do(user, "estimate", f"Estimate {body.doc_number or ''}", F.create_estimate, body.customer_qbo_id,
               doc_number=body.doc_number, status=body.status, txn_date=body.txn_date, scope=body.scope,
               items=body.items, copy_from=body.copy_from, total=body.total)


class StatusIn(BaseModel):
    status: str


@router.post("/qbo/estimate/{qbo_id}/status")
def qbo_estimate_status(qbo_id: str, body: StatusIn, user=Depends(get_current_user)):
    return _do(user, "estimate_status", body.status, F.set_estimate_status, qbo_id, body.status)


class ProjectIn(BaseModel):
    estimate_qbo_id: str
    name: Optional[str] = None


@router.post("/qbo/project")
def qbo_project(body: ProjectIn, user=Depends(get_current_user)):
    return _do(user, "project", body.name or "", F.create_project, body.estimate_qbo_id, body.name)


class InvoiceIn(BaseModel):
    estimate_qbo_id: str
    percent: float = 100
    txn_date: Optional[str] = None
    terms_days: int = 30


@router.post("/qbo/invoice")
def qbo_invoice(body: InvoiceIn, user=Depends(get_current_user)):
    return _do(user, "invoice", f"{body.percent}%", F.create_invoice, body.estimate_qbo_id, body.percent,
               body.txn_date, body.terms_days)


class PaymentIn(BaseModel):
    invoice_qbo_id: str
    txn_date: Optional[str] = None
    amount: Optional[float] = None


@router.post("/qbo/payment")
def qbo_payment(body: PaymentIn, user=Depends(get_current_user)):
    return _do(user, "payment", "", F.record_payment, body.invoice_qbo_id, body.txn_date, body.amount)


class BillIn(BaseModel):
    project_qbo_id: str
    vendor_qbo_id: str
    item: str
    amount: float
    txn_date: Optional[str] = None
    due_days: int = 30
    paid: bool = False
    paid_date: Optional[str] = None
    doc_number: Optional[str] = None
    memo: Optional[str] = None


@router.post("/qbo/bill")
def qbo_bill(body: BillIn, user=Depends(get_current_user)):
    return _do(user, "bill", body.item, F.create_bill, body.project_qbo_id, body.vendor_qbo_id, body.item, body.amount,
               body.txn_date, body.due_days, body.paid, body.paid_date, body.doc_number, body.memo)


class PayBillIn(BaseModel):
    txn_date: Optional[str] = None


@router.post("/qbo/bill/{qbo_id}/pay")
def qbo_pay_bill(qbo_id: str, body: PayBillIn, user=Depends(get_current_user)):
    return _do(user, "bill_paid", "", F.pay_bill, qbo_id, body.txn_date)


@router.delete("/qbo/{qbo_id}")
def qbo_delete(qbo_id: str, user=Depends(get_current_user)):
    return _do(user, "delete", qbo_id, F.delete_made_here, qbo_id)
