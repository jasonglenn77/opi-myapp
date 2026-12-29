"""Today tiles (Financials > Today), served from a background-refreshed cache.

  GET /api/today/{tile}   tile = cash | setup | dates | closeout | bills | pastdue

Each tile used to load its page's FULL list in the browser (the Setup queue, Pay
Dates, Closeout, the open bills, the Cash Flow forecast, the past-dues list) just to show
one number: about 50 seconds of server work per visit on prod, holding up every
other page (2026-12-08). Now the server keeps each tile's few numbers, at most
5 minutes old, and rebuilds them in the background (app/swr.py). The numbers are
the same ones those pages show; the tile says how old they are.
"""
from fastapi import APIRouter, Depends, HTTPException

from app import swr
from app.auth import get_current_user

router = APIRouter(prefix="/api/today", tags=["today"])

TTL = 300
# Background builds have no signed-in user. None of these lists filter by who is
# asking (Closeout only uses it for its sign-off button), so a stand-in is safe.
_SYS = {"id": None, "email": "system", "role": "system", "capabilities": set()}


def _cash():
    # The forecast the Cash Flow page shows (forecast-v2: typed opening cash,
    # expected-paid dates, the project schedules), next 13 weeks. Not the older
    # /cashflow/forecast model, which starts from $0.
    from app.cashflow import service
    d = service.generate_forecast_v2(start_date=None, weeks=13)
    end = (d.get("summary") or {}).get("ending") or []
    weeks = d.get("week_ends") or []
    op = (d.get("summary") or {}).get("opening")
    opening = float(op[0] if isinstance(op, list) and op else (op or 0))
    if not end:
        return {"low": None, "at": None, "opening": round(opening, 2)}
    i = min(range(len(end)), key=lambda k: end[k])
    return {"low": round(float(end[i]), 2), "at": str(weeks[i]) if i < len(weeks) else None,
            "opening": round(opening, 2)}   # 12/9: the tile says which opening it starts from


def _setup():
    from app.setup.routes import queue
    d = queue(include_all=False, scope="todo", user=_SYS)
    jobs = d["jobs"]
    return {"n": len(jobs), "urgent": sum(1 for j in jobs if any(f["tone"] == "bad" for f in j["flags"]))}


def _dates():
    from app.paydates.routes import pay_dates
    s = pay_dates(only="invoice")["summary"]
    return {k: s[k] for k in ("overdue_send", "overdue_send_n", "late_paid", "late_paid_n")}


def _closeout():
    from app.closeout.routes import queue
    d = queue(closed=0, user=_SYS)
    return {"n": len(d["jobs"]), "recent": sum(1 for j in d["jobs"] if j.get("bucket") == "recent"),
            "unbilled": round(sum(float(j["money"]["unbilled"] or 0) for j in d["jobs"]), 2)}


def _bills():
    # 12/29: the open QuickBooks bills Invoice & Pay Dates lists (the same as Cash Flow's)
    from app.paydates.bills import open_bills
    rows = open_bills()
    late = [r for r in rows if r["state"] == "overdue"]
    return {"open": round(sum(r["left"] for r in rows), 2), "open_n": len(rows),
            "late": round(sum(r["left"] for r in late), 2), "late_n": len(late)}


def _pastdue():
    from app.bookings.routes import past_due
    d = past_due(user=_SYS)
    return {"total": d["total"], "retainage": d["retainage"], "n": len(d["rows"])}


TILES = {
    "cash": ("page.cashflow", _cash),
    "setup": ("page.assignment", _setup),
    "dates": ("page.pay_dates", _dates),
    "closeout": ("page.closeout", _closeout),
    "bills": ("page.pay_dates", _bills),
    "pastdue": ("page.financials", _pastdue),
}


@router.get("/{tile}")
def today_tile(tile: str, user=Depends(get_current_user)):
    if tile not in TILES:
        raise HTTPException(status_code=404, detail="No such tile")
    cap, fn = TILES[tile]
    if cap not in (user.get("capabilities") or set()):
        raise HTTPException(status_code=403, detail="Insufficient permissions")
    value, at = swr.get(f"today:{tile}", TTL, fn)
    return {"tile": tile, "as_of": at, **value}


def warm():
    """Startup: build every tile in the background so the first visit is quick."""
    import threading
    import time

    def run():
        time.sleep(20)          # let the worker finish starting and the Tracker warm first
        for key, (_, fn) in TILES.items():
            try:
                swr.get(f"today:{key}", TTL, fn)
            except Exception:
                pass
        try:
            from app.margins.routes import _rows
            swr.get("margins:12", 600, lambda: _rows(12))
        except Exception:
            pass
    threading.Thread(target=run, daemon=True).start()
