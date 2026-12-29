"""
Invoice & Pay Dates: everything due, in and out, across all projects, by date, so
nothing slips (12/29, owner: Bill & Pay is where the office sees all invoices,
crew payments, expenses and bills that need to be paid, are unpaid or overdue).

  GET /api/pay-dates?start=YYYY-MM-DD&end=YYYY-MM-DD

Nothing is worked out here twice: each kind of row is read from the part of the
app that owns it, so this page, Invoices, Crews and Cash Flow agree.

  invoice   to send: project_invoice_milestones 'pending' (invoice_date), accepted
            estimates only. Sent: every QuickBooks invoice with a balance
            (cashflow.service._open_ar_v2, as Invoices and Cash Flow), on its
            expected-paid or due date; held retainage on its release date.
  bill      every open QuickBooks bill, jobs or not (bills.py), split by job here
            and one row per bill in "bills"
  crew      the pay lines the Crews page still owes (crewpay/hub.py): books open,
            less what the crew was paid and less its bills already entered (those
            are bill rows). A crew bill is never counted twice.
  expense   what's still planned after spending, from Cash Flow's saved events
            (cashflow/schedule_forecast.py). A week gone by with nothing spent is
            "passed": listed, not called overdue. Money in the accepted estimates
            with no schedule line yet is only added up ("unscheduled").
  overhead  Cash Flow's recurring overhead and payroll, by week. Only for people
            who can see Cash Flow (it has payroll in it).

The page is read only (12/7, owner): every date is changed in the job's
Assignment & schedule (the Project Setup editors), so the whole schedule is in
view when a line moves. Each item carries the project's qbo_customers row id
(pid) the assignment editor loads by.
Anything overdue is listed whatever the window, so it never drops out of sight.
"""
from datetime import date, timedelta
from typing import Optional

from fastapi import APIRouter, BackgroundTasks, Depends
from sqlalchemy import text

from app.auth import require_capability
from app.db import engine
from app.permissions import PAGE_CASHFLOW, has_capability

router = APIRouter(prefix="/api/pay-dates", tags=["pay-dates"])
CAP = "page.pay_dates"
OVERDUE_BACK_DAYS = 400   # how far back an unsent invoice is still "overdue"


def _d(v):
    return v.isoformat() if v else None


def _projects(conn):
    rows = conn.execute(text("""
        SELECT qc.id AS pid, qc.qbo_id, qc.display_name,
               (SELECT psi2.status FROM project_schedule_items psi2 WHERE psi2.project_id = p.id
                ORDER BY psi2.start_date IS NULL, psi2.start_date DESC, psi2.sort_order DESC, psi2.id DESC LIMIT 1) AS status,
               (SELECT GROUP_CONCAT(DISTINCT TRIM(CONCAT(COALESCE(pm.first_name,''),' ',COALESCE(pm.last_name,''))) SEPARATOR ', ')
                FROM project_schedule_items s3
                JOIN project_schedule_item_project_managers spm ON spm.schedule_item_id = s3.id AND spm.unassigned_at IS NULL
                JOIN project_managers pm ON pm.id = spm.project_manager_id WHERE s3.project_id = p.id) AS pms
        FROM qbo_customers qc JOIN projects p ON p.qbo_customer_id = qc.id WHERE qc.is_project = 1
    """)).mappings().all()
    return {str(r["qbo_id"]): dict(r) for r in rows}


def _crew_lines(items, info, s, e, today, P):
    """Crew pay still owed: the Crews page's pay lines, as its Pay runs count them."""
    from app.crewpay import hub as H, review as RV
    data, meta = H.dataset()
    info["refreshing"] = info["refreshing"] or bool(meta.get("refreshing"))
    est = {x["id"]: x.get("est") for x in data["scheds"]}
    for l in data["lines"]:
        if l["state"] not in RV.OWED or not RV.owes(l):
            continue
        j = data["jobs"].get(l["e"]) or {}
        left = round(float(l["amount"]) - float(l["got"] or 0) - float(l.get("billed") or 0), 2)
        if left <= 0.5:
            continue               # its bill is in QuickBooks: a bill row
        if j.get("books_closed"):
            info["crew_closed"]["n"] += 1
            info["crew_closed"]["amount"] = round(info["crew_closed"]["amount"] + left, 2)
            continue
        when = date.fromisoformat(l["date"]) if l["date"] else None
        state = "no_date" if not when else "overdue" if when < today else "upcoming"
        if when and state == "upcoming" and not s <= when <= e:
            continue
        p = P.get(str(l["e"])) or {}
        hz = min(round(float(l["housing"] or 0), 2), left)
        items.append({"type": "crew", "id": l["id"], "date": _d(when), "due": None, "state": state, "what": "Pay crew",
                      "label": l["note"] or "Crew payment", "amount": left, "full": round(float(l["amount"]), 2),
                      "labor": round(left - hz, 2), "housing": hz, "entity_id": str(l["e"]),
                      "job": p.get("display_name") or j.get("name") or l["e"], "pm": p.get("pms"),
                      "crew": l["crew"] or "No crew set", "ref": est.get(l["sid"]), "pid": p.get("pid")})


def _planned(items, info, s, e, today, P):
    """Planned expenses not spent yet: Cash Flow's saved events (what's left of
    each week's plan after QuickBooks spending). Plus what Cash Flow keeps in
    "Not scheduled": lines on jobs with no dates are listed with no date; money in
    the estimates with no line at all is only added up (info["unscheduled"])."""
    from app.cashflow import schedule_forecast as SF
    from .bills import week_start
    payload, meta = SF.get_events()
    info["refreshing"] = info["refreshing"] or bool(meta.get("stale"))
    info["forecast_stale"] = bool(meta.get("stale")) and not meta.get("computing")
    w0 = week_start(today)
    for n, x in enumerate((payload or {}).get("events") or []):
        if x.get("src") != "expense" or not x.get("date"):
            continue
        when = date.fromisoformat(x["date"][:10])
        state = "passed" if when < w0 else "upcoming"
        if state == "upcoming" and when > e:
            continue
        p = P.get(str(x.get("entity_id"))) or {}
        items.append({"type": "expense", "id": n, "date": _d(when), "due": None, "state": state,
                      "what": x.get("cat") or "Expense", "label": "Planned, not spent yet", "amount": round(float(x["amt"] or 0), 2),
                      "entity_id": str(x.get("entity_id")), "job": p.get("display_name") or str(x.get("entity_id")),
                      "pm": p.get("pms"), "crew": None, "ref": None, "pid": p.get("pid")})
    gap = {"invoice": 0.0, "crew": 0.0, "expense": 0.0}
    for q in ((payload or {}).get("backlog") or {}).get("projects") or []:
        p = P.get(str(q["entity_id"])) or {}
        for n, x in enumerate(q.get("items") or []):
            why, src = x.get("why") or "", x.get("src")
            if " not on " in why:                            # no schedule line for it yet
                gap[src] = round(gap.get(src, 0.0) + float(x["amt"] or 0), 2)
            elif src == "expense" or (src == "crew" and why.startswith("Crew pay: job")):
                items.append({"type": src, "id": f"n{q['entity_id']}-{n}", "date": None, "due": None, "state": "no_date",
                              "what": "Pay crew" if src == "crew" else x.get("cat") or "Expense",
                              "label": "The job has no dates yet" if "job has no dates" in why else "No date yet",
                              "amount": round(float(x["amt"] or 0), 2), "entity_id": str(q["entity_id"]),
                              "job": p.get("display_name") or str(q["entity_id"]), "pm": p.get("pms"),
                              "crew": (x.get("crew") or "No crew set") if src == "crew" else None, "ref": None, "pid": p.get("pid")})
    info["unscheduled"] = gap


def _bill_items(items, bills, e, P):
    """The open bills as dated lines, one per job on the bill."""
    for b in bills:
        when = b["due"] or b["date"]
        if b["state"] == "upcoming" and when > e.isoformat():
            continue
        for n, j in enumerate(b["jobs"]):
            p = P.get(j["id"]) or {}
            items.append({"type": "bill", "id": f"{b['id']}-{n}", "date": when, "due": b["due"], "state": b["state"],
                          "what": f"Bill from {b['vendor']}", "label": b["category"], "amount": j["amount"],
                          "entity_id": j["id"] or "none", "job": j["name"] or NO_JOB, "pm": p.get("pms"),
                          "crew": b["crew_name"], "crew_bill": b["crew"], "vendor": b["vendor"],
                          "ref": None, "doc": b["doc"], "url": b["url"], "days_late": b["days_late"],
                          "pid": p.get("pid"), "project": j["project"]})


def _overhead(items, e, today):
    from app.cashflow import overhead as OV
    fri = today + timedelta(days=(4 - today.weekday()) % 7)
    weeks = [fri + timedelta(days=7 * i) for i in range(max(1, (e - fri).days // 7 + 1))]
    for r in OV.expand(weeks)[1]:
        for w, amt in zip(weeks, r["weekly"]):
            if amt > 0.5:
                items.append({"type": "overhead", "id": f"{r['id']}-{w.isoformat()}", "date": w.isoformat(), "due": None,
                              "state": "upcoming", "what": r["label"], "label": r["category"], "amount": amt,
                              "entity_id": "none", "job": NO_JOB, "pm": None, "crew": None, "ref": None, "pid": None, "project": False})


NO_JOB = "Overhead (no job)"


@router.get("")
def pay_dates_page(background: BackgroundTasks, start: Optional[str] = None, end: Optional[str] = None,
                   user=Depends(require_capability(CAP))):
    out = pay_dates(start, end, user=user)
    if out.pop("forecast_stale", False):      # as the Cash Flow page: rebuild after answering
        from app.cashflow.routes import _safe_recompute
        background.add_task(_safe_recompute)
    return out


def pay_dates(start: Optional[str] = None, end: Optional[str] = None, user=None, only: Optional[str] = None):
    """only="invoice": just the invoice rows (the Invoices page, the Today tile)."""
    from app.cashflow.service import _open_ar_v2
    from .bills import credits, office_today, open_bills
    today = office_today()   # the office's today, not the server's UTC date
    s = date.fromisoformat(start) if start else today - timedelta(days=30)
    e = date.fromisoformat(end) if end else today + timedelta(days=90)
    back = today - timedelta(days=OVERDUE_BACK_DAYS)
    items = []
    info = {"refreshing": False, "forecast_stale": False, "crew_closed": {"n": 0, "amount": 0.0}}
    with engine.connect() as conn:
        P = _projects(conn)
        # 12/11 (owner): a closed-out job's plans are off Cash Flow, so they're off
        # here too (what QuickBooks still has open, A/R, stays). Counted below.
        from app.projects.books import closed_out_ids
        shut = closed_out_ids(conn)
        hidden = {"n": 0, "amount": 0.0, "jobs": set()}
        # Only schedules of accepted estimates (as Ashley's Tracker): a pending
        # estimate's schedule is a plan, not something to send yet.
        accepted = {str(r[0]) for r in conn.execute(text("""
            SELECT qbo_id FROM (SELECT qbo_id, txn_status st,
                   ROW_NUMBER() OVER (PARTITION BY qbo_id ORDER BY id DESC) rn
              FROM qbo_transactions WHERE entity_type = 'Estimate') x
            WHERE rn = 1 AND st IN ('Accepted', 'Converted', 'Closed')""")).all()}
        ms = {}       # QuickBooks invoice -> the schedule row it was matched to
        for r in conn.execute(text("""
            SELECT m.id, m.label, m.invoice_date, s.estimate_qbo_id, m.due_date, m.amount, m.status, m.qbo_invoice_id,
                   s.entity_id, s.estimate_doc_number
            FROM project_invoice_milestones m JOIN project_invoice_schedules s ON s.id = m.schedule_id
            WHERE (m.status = 'pending' AND m.amount > 0) OR m.qbo_invoice_id IS NOT NULL
        """)).mappings():
            if r["status"] != "pending":
                if r["qbo_invoice_id"]:
                    ms[str(r["qbo_invoice_id"])] = r
                continue
            p = P.get(str(r["entity_id"]))
            if not p or p["status"] == "canceled" or str(r["estimate_qbo_id"] or "") not in accepted or not r["amount"]:
                continue
            if str(r["entity_id"]) in shut:
                hidden["n"] += 1
                hidden["amount"] += float(r["amount"] or 0)
                hidden["jobs"].add(str(r["entity_id"]))
                continue
            when = r["invoice_date"]
            state = "no_date" if not when else "overdue" if when < today else "upcoming"
            if when and not (s <= when <= e or (state == "overdue" and when >= back)):
                continue
            items.append({"type": "invoice", "id": r["id"], "date": _d(when), "due": _d(r["due_date"]), "state": state,
                          "what": "Send invoice", "label": r["label"], "amount": round(float(r["amount"]), 2),
                          "entity_id": str(r["entity_id"]), "job": p["display_name"], "pm": p["pms"], "crew": None,
                          "ref": r["estimate_doc_number"], "pid": p["pid"]})
    # Sent invoices still open: the same ones as Invoices and Cash Flow
    for r in _open_ar_v2(e):
        m, eid = ms.get(str(r["qbo_id"])), str(r["link_id"]) if r["link_id"] else "none"
        ret, due = bool(r["retainage"]), r["due_date"]
        when = r["release"] if ret else (r["expected"] or due)
        state = "retainage" if ret else "late" if due and due < today else "waiting" if when else "no_date"
        if when and state == "waiting" and when > e:
            continue
        p = P.get(eid) or {}
        items.append({"type": "invoice", "id": m["id"] if m else f"q{r['qbo_id']}", "date": _d(when), "due": _d(due), "state": state,
                      "what": "Retainage held" if ret else "Payment due", "label": m["label"] if m else None,
                      "amount": round(float(r["amount"] or 0), 2), "entity_id": eid, "job": p.get("display_name") or r["name"],
                      "pm": p.get("pms"), "crew": None, "ref": m["estimate_doc_number"] if m else None, "pid": p.get("pid"),
                      "doc": r["doc_number"], "url": f"https://qbo.intuit.com/app/invoice?txnId={r['qbo_id']}",
                      "days_late": (today - due).days if state == "late" else 0, "project": bool(r["is_project"])})
    bills, cr = [], None
    if only != "invoice":
        bills, cr = open_bills(today), credits()
        _bill_items(items, bills, e, P)
        _crew_lines(items, info, s, e, today, P)
        _planned(items, info, s, e, today, P)
        if user and has_capability(user, PAGE_CASHFLOW):
            _overhead(items, e, today)
        for b in bills:
            b["pm"] = ", ".join(dict.fromkeys(x for j in b["jobs"] for x in ((P.get(j["id"]) or {}).get("pms") or "").split(", ") if x)) or None

    items.sort(key=lambda i: (i["date"] or "0000", i["type"], i["job"] or ""))

    def tot(t, st):
        return round(sum(i["amount"] for i in items if i["type"] == t and i["state"] == st), 2)

    def cnt(t, st):
        return sum(1 for i in items if i["type"] == t and i["state"] == st)
    summary = {
        "overdue_send": tot("invoice", "overdue"), "overdue_send_n": cnt("invoice", "overdue"),
        "late_paid": tot("invoice", "late"), "late_paid_n": cnt("invoice", "late"),
        "crew_overdue": tot("crew", "overdue"), "crew_overdue_n": cnt("crew", "overdue"),
    }
    return {"today": today.isoformat(), "start": s.isoformat(), "end": e.isoformat(), "items": items, "summary": summary,
            "bills": bills, "credits": cr, **info,
            "closed_out_hidden": {"n": hidden["n"], "amount": round(hidden["amount"], 2), "jobs": len(hidden["jobs"])}}


@router.get("/paydays")
def paydays(n: int = 14, user=Depends(require_capability(CAP))):
    """Read only (12/5 page redesign): the office's today (America/Chicago; the
    server runs in UTC) and the next crew paydays, every other Friday from the
    payroll anchor, so the page can show "crew pay, next run"."""
    from datetime import datetime
    from zoneinfo import ZoneInfo
    from app.gsync.payment_import import PAYROLL_ANCHOR
    today = datetime.now(ZoneInfo("America/Chicago")).date()
    nxt = today + timedelta(days=(-(today - PAYROLL_ANCHOR).days) % 14)
    return {"today": today.isoformat(), "anchor": PAYROLL_ANCHOR.isoformat(),
            "next": [(nxt + timedelta(days=14 * k)).isoformat() for k in range(max(1, min(n, 52)))]}
