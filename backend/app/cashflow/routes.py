"""Cash Flow Forecast API routes."""
from datetime import date, datetime
from typing import List, Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query
from pydantic import BaseModel

from app.auth import require_any_capability, require_capability
from . import service
from . import schedule_forecast as _sf

router = APIRouter(prefix="/api/cashflow", tags=["cashflow"])


class CategorySettingsRequest(BaseModel):
    excluded: list[str] = []


@router.get("/categories")
def categories(_user=Depends(require_capability("page.cashflow"))):
    """Expense categories with trailing-12-month totals and include/exclude flags."""
    return {"categories": service.list_expense_categories()}


@router.put("/categories")
def update_categories(req: CategorySettingsRequest, _user=Depends(require_capability("page.cashflow"))):
    """Replace the set of categories excluded from operating cash-out."""
    return service.set_excluded_categories(req.excluded)


@router.get("/opening-cash")
def opening_cash(_user=Depends(require_capability("page.cashflow"))):
    """Week 1's opening cash: the balance typed on Cash Flow (2026-11-15)."""
    return service.get_opening_cash()


class OpeningCashRequest(BaseModel):
    amount: float
    as_of: Optional[str] = None     # YYYY-MM-DD, default today
    note: Optional[str] = None


@router.put("/opening-cash")
def set_opening_cash(req: OpeningCashRequest, user=Depends(require_capability("page.cashflow"))):
    """Save the opening cash for everyone (kept as a history)."""
    try:
        d = datetime.strptime(req.as_of, "%Y-%m-%d").date() if req.as_of else date.today()
    except ValueError:
        raise HTTPException(status_code=400, detail="as_of must be YYYY-MM-DD")
    u = user if isinstance(user, dict) else {"id": getattr(user, "id", None), "email": getattr(user, "email", None)}
    out = service.set_opening_cash(req.amount, d, req.note, u)
    from app.audit import record_audit
    record_audit(user, "cashflow.opening_cash", "cashflow_setting", "opening_cash", "Opening cash",
                 {"amount": round(float(req.amount), 2), "as_of": d.isoformat(), "note": req.note})
    return out


@router.get("/opening-balance")
def opening_balance(_user=Depends(require_capability("page.cashflow"))):
    """Opening cash = the QBO Bank accounts chosen on Cash Flow (default: all
    active), with each account's balance, as-of + last-synced time and a
    duplicate-account-number warning."""
    return service.get_bank_balance()


class BankInclusionRequest(BaseModel):
    included: dict[str, bool] = {}   # {qbo_account_id: include?}


@router.put("/bank-accounts")
def set_bank_accounts(req: BankInclusionRequest, user=Depends(require_capability("page.cashflow"))):
    """Persist which QBO bank accounts count toward the opening balance."""
    actor = user.get("email") if isinstance(user, dict) else getattr(user, "email", None)
    return service.set_bank_inclusion(req.included, actor)


class OpeningSourceRequest(BaseModel):
    source: str   # "b250" | "qbo"


@router.put("/opening-source")
def set_opening_source(req: OpeningSourceRequest, user=Depends(require_capability("page.cashflow"))):
    """Where week 1's opening cash comes from: the B250's bank balance or the
    QuickBooks books. Saved for everyone; a typed opening still overrides."""
    if req.source != "qbo":   # the B250 is no longer a source (2026-11-11)
        raise HTTPException(status_code=400, detail="Opening cash comes from QuickBooks bank accounts (or the typed opening)")
    actor = user.get("email") if isinstance(user, dict) else getattr(user, "email", None)
    service.set_setting("opening_source", req.source, actor)
    from app.audit import record_audit
    record_audit(user, "cashflow.opening_source", "cashflow_setting", "opening_source", "Opening cash source", {"source": req.source})
    return service.get_bank_balance()


@router.get("/credit-cards")
def credit_cards(_user=Depends(require_capability("page.cashflow"))):
    """QBO Credit Card accounts + balances. Informational/parked — not folded
    into the forecast yet (pending how the owners schedule card payoffs)."""
    return service.get_credit_cards()


@router.get("/revenue-forecast")
def revenue_forecast(
    start_month: Optional[str] = Query(None, description="First month YYYY-MM (defaults to this month)"),
    months: int = Query(12, ge=1, le=60),
    min_prob: int = Query(40, ge=20, le=80, description="Open quotes at this win chance or more count"),
    _user=Depends(require_any_capability("page.cash_plan", "page.cashflow")),
):
    """B151 Rolling Summary rebuilt from app data: monthly earned revenue
    (won projects + probability-weighted pipeline), GP, overhead, owner comp."""
    from . import revenue_forecast as RF
    sm = None
    if start_month:
        try:
            sm = datetime.strptime(start_month + "-01", "%Y-%m-%d").date()
        except ValueError:
            raise HTTPException(status_code=400, detail="start_month must be YYYY-MM")
    return RF.build(start=sm, months=months, min_prob=min_prob)


@router.get("/forecast")
def forecast(
    start_date: Optional[str] = Query(None, description="Week-1 ending date YYYY-MM-DD (defaults to the coming Friday)"),
    opening_balance: float = Query(0.0, description="Starting cash balance for week 1 (until bank sync lands)"),
    inc_active: bool = Query(True, description="Include projected in-progress un-invoiced balance"),
    inc_awarded: bool = Query(True, description="Include projected awarded/not-started estimates"),
    inc_jobcost: bool = Query(True, description="Include projected job-cost run-rate outflow"),
    _user=Depends(require_capability("page.cashflow")),
):
    sd = None
    if start_date:
        try:
            sd = datetime.strptime(start_date, "%Y-%m-%d").date()
        except ValueError:
            raise HTTPException(status_code=400, detail="start_date must be YYYY-MM-DD")
    return service.generate_forecast(start_date=sd, opening_balance=opening_balance,
                                     inc_active=inc_active, inc_awarded=inc_awarded, inc_jobcost=inc_jobcost)


def _safe_recompute():
    try:
        _sf.recompute_cache()
    except Exception:
        pass  # background best-effort; the next request retries


@router.get("/forecast-v2")
def forecast_v2(
    background: BackgroundTasks,
    start_date: Optional[str] = Query(None, description="Week-1 ending date YYYY-MM-DD (defaults to the coming Friday)"),
    weeks: int = Query(26, ge=1, le=520, description="Horizon in weeks (unbounded — user extends as far as they want)"),
    opening_balance: Optional[float] = Query(None, description="What-if opening balance (defaults to the typed opening cash)"),
    columns: bool = Query(True, description="Not scheduled and Past due as columns before week 1 (the Cash Flow page)"),
    count_pastdue: bool = Query(True, description="Count the Past due column in the balance"),
    count_unsched: bool = Query(False, description="Count the Not scheduled column in the balance"),
    _user=Depends(require_capability("page.cashflow")),
):
    """Phase-3b forecast: real bank anchor + committed QBO layers + recurring +
    the project-schedule scheduled layer (cached). Re-bucketable to any horizon.
    If the scheduled cache is stale/absent, a background recompute is kicked off
    and the current (stale/empty) snapshot is returned immediately."""
    sd = None
    if start_date:
        try:
            sd = datetime.strptime(start_date, "%Y-%m-%d").date()
        except ValueError:
            raise HTTPException(status_code=400, detail="start_date must be YYYY-MM-DD")
    result = service.generate_forecast_v2(start_date=sd, weeks=weeks, opening_balance=opening_balance,
                                          columns=columns, count_pastdue=count_pastdue, count_unsched=count_unsched)
    c = result.get("cache") or {}
    if c.get("stale") and not c.get("computing"):
        background.add_task(_safe_recompute)
    return result


@router.get("/project/{entity_id}")
def project_money(entity_id: str, background: BackgroundTasks, _user=Depends(require_capability("page.cashflow"))):
    """12/22: one job's money the way the forecast sees it, for the strip on top of
    the Assignment & Schedule panel: per invoices / contract labor / expenses the
    estimate, QuickBooks, what's in the weeks, past due and not scheduled, whether
    it adds up, and the items behind Past due and Not scheduled. Read from the
    same saved build as the page."""
    out = service.project_money(entity_id)
    if out.pop("stale") and not out["updating"]:
        background.add_task(_safe_recompute)
        out["updating"] = True
    return out


@router.post("/forecast-v2/refresh")
def forecast_v2_refresh(background: BackgroundTasks, _user=Depends(require_capability("page.cashflow"))):
    """Force a background recompute of the scheduled-cash cache (the ~30s pass)."""
    _, meta = _sf.get_events()
    if not meta.get("computing"):
        background.add_task(_safe_recompute)
    return {"ok": True, "queued": True, "cache": meta}


class OverheadItem(BaseModel):
    name: Optional[str] = None
    category: Optional[str] = None
    amount: Optional[float] = None
    cadence: Optional[str] = None
    anchor_date: Optional[str] = None
    end_date: Optional[str] = None
    active: Optional[bool] = None


@router.get("/overhead")
def overhead_list(_user=Depends(require_capability("page.cashflow"))):
    """The editable recurring-overhead schedule (rent, insurance, payroll, loans).
    Seeds from the trailing run-rate the first time it's read."""
    from . import overhead as OV
    OV.seed_if_empty()
    return {"items": OV.list_overhead(), "cadences": list(OV.CADENCES)}


@router.post("/overhead")
def overhead_create(item: OverheadItem, user=Depends(require_capability("page.cashflow"))):
    from . import overhead as OV
    oid = OV.create(item.model_dump(exclude_none=True), actor=user.get("email"))
    return {"ok": True, "id": oid}


@router.patch("/overhead/{oid}")
def overhead_update(oid: int, item: OverheadItem, user=Depends(require_capability("page.cashflow"))):
    from . import overhead as OV
    OV.update(oid, item.model_dump(exclude_unset=True), actor=user.get("email"))
    return {"ok": True}


@router.delete("/overhead/{oid}")
def overhead_delete(oid: int, user=Depends(require_capability("page.cashflow"))):
    from . import overhead as OV
    OV.delete(oid, actor=user.get("email"))
    return {"ok": True}


@router.post("/overhead/{oid}/revert")
def overhead_revert(oid: int, user=Depends(require_capability("page.cashflow"))):
    """Restore an item to its auto-generated (run-rate seeded) baseline."""
    from . import overhead as OV
    ok = OV.revert_to_auto(oid, actor=user.get("email"))
    if not ok:
        raise HTTPException(status_code=400, detail="No auto-generated baseline to revert to")
    return {"ok": True}


class OverheadWeek(BaseModel):
    id: int
    week_end: date
    amount: Optional[float] = None      # None = back to the line's regular amount
    was: Optional[float] = None


class OverheadWeeks(BaseModel):
    items: List[OverheadWeek]


@router.post("/overhead/weeks")
def overhead_weeks(body: OverheadWeeks, user=Depends(require_capability("page.cashflow"))):
    """12/22: save the amounts typed in the grid's overhead cells (one line, one week)."""
    from . import overhead as OV
    from app.audit import record_audit
    items = [i.model_dump() for i in body.items][:500]
    try:
        n = OV.set_weeks(items, actor=user.get("email"))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    record_audit(user, "cashflow.overhead_weeks", "cashflow_overhead", None, "Overhead by week",
                 {"changes": [{**i, "week_end": i["week_end"].isoformat()} for i in items]})
    return {"ok": True, "saved": n}


@router.get("/overhead/{oid}/history")
def overhead_history(oid: int, _user=Depends(require_capability("page.cashflow"))):
    from . import overhead as OV
    return {"history": OV.list_history(oid)}


@router.get("/overhead-deleted")
def overhead_deleted(_user=Depends(require_capability("page.cashflow"))):
    """Soft-deleted overhead items (restorable)."""
    from . import overhead as OV
    return {"items": OV.list_deleted()}


@router.post("/overhead/refresh")
def overhead_refresh(_user=Depends(require_capability("page.cashflow"))):
    """Re-pull the current trailing-average run-rate: updates auto items (and their
    revert baselines), regenerates any missing accounts, and leaves manual overrides
    and deleted items alone. Runs automatically on each QBO sync too."""
    from . import overhead as OV
    return {"ok": True, **OV.refresh_auto_from_runrate()}


@router.post("/overhead/{oid}/restore")
def overhead_restore(oid: int, user=Depends(require_capability("page.cashflow"))):
    from . import overhead as OV
    ok = OV.restore(oid, actor=user.get("email"))
    if not ok:
        raise HTTPException(status_code=400, detail="Item is not deleted")
    return {"ok": True}


@router.get("/actuals")
def actuals(
    start_date: Optional[str] = Query(None, description="Week-1 ending date YYYY-MM-DD (defaults to trailing 13 weeks)"),
    opening_balance: float = Query(0.0, description="Cash balance at the start of week 1"),
    weeks: int = Query(13, ge=1, le=52, description="Number of weeks to show"),
    _user=Depends(require_capability("page.cashflow")),
):
    sd = None
    if start_date:
        try:
            sd = datetime.strptime(start_date, "%Y-%m-%d").date()
        except ValueError:
            raise HTTPException(status_code=400, detail="start_date must be YYYY-MM-DD")
    return service.generate_actuals(start_date=sd, opening_balance=opening_balance, weeks=weeks)
