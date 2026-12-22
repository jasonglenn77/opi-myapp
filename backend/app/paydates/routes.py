"""
Invoice & Pay Dates: every invoice, crew payment and planned expense across all
projects, by date, so nothing slips.

  GET /api/pay-dates?start=YYYY-MM-DD&end=YYYY-MM-DD

Rows come straight from each project's schedules (the Billing tab):
  invoice   project_invoice_milestones: 'pending' = still to send (invoice_date),
            'sent' = in QuickBooks, waiting on payment (due_date, with the
            invoice's open balance), 'retainage' = held back
  crew      project_payment_installments not marked paid. A row counts as paid
            once the crew's QuickBooks bills on the job cover it, oldest first:
            the same burn-down Contractor Payments uses (its saved build).
  expense   project_expense_installments: planned spend by week and category

The page is read only (12/7, owner): every date is changed in the job's
Assignment & schedule (the Project Setup editors), so the whole schedule is in
view when a line moves. Each item carries the project's qbo_customers row id
(pid) the assignment editor loads by.
Anything overdue is listed whatever the window, so it never drops out of sight.
"""
from collections import defaultdict
from datetime import date, timedelta
from typing import Optional

from fastapi import APIRouter, Depends
from sqlalchemy import text

from app.auth import require_capability
from app.db import engine

router = APIRouter(prefix="/api/pay-dates", tags=["pay-dates"])
CAP = "page.pay_dates"
OVERDUE_BACK_DAYS = 400   # how far back an unsent invoice / unpaid crew row is still "overdue"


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


def _crew_covered(conn):
    """Installment ids the crew's QuickBooks bills already cover (burn-down, oldest first)."""
    try:
        from app import snapshots
        got = snapshots.get("crewpay")
    except Exception:
        got = None
    if not got:
        return set(), {}
    rows = got[0].get("rows", [])
    # 12/11 (crew pay lines): one estimate's schedule can pay several crews, so a
    # crew's bills burn down only the lines that pay that crew (a line's own crew,
    # else the schedule's), by the crew company key the snapshot uses ("c<id>")
    comp = {r[0]: (r[1] or r[0]) for r in conn.execute(text("SELECT id, parent_id FROM work_crews")).all()}
    insts = defaultdict(list)
    for i in conn.execute(text("""SELECT i.id, i.schedule_id, i.pay_date, i.amount, i.status, COALESCE(i.crew_id, s.crew_id) AS crew_id
                                  FROM project_payment_installments i JOIN project_payment_schedules s ON s.id = i.schedule_id
                                  WHERE i.amount <> 0 ORDER BY i.pay_date, i.seq, i.id""")).mappings():
        insts[i["schedule_id"]].append(i)
    key_of = lambda i: f"c{comp.get(i['crew_id'], i['crew_id'])}" if i["crew_id"] else "none"
    covered, done = set(), set()
    for r in rows:
        group = tuple(s["id"] for s in r.get("schedules") or [])
        ck = r.get("crew_key")
        if not group or (group, ck) in done:
            continue
        done.add((group, ck))
        left = float(r.get("paid") or 0)
        rows_ = sorted((i for g in group for i in insts.get(g, []) if ck is None or key_of(i) == ck),
                       key=lambda i: (i["pay_date"] or date.max, i["id"]))
        for i in rows_:
            amt = float(i["amount"] or 0)
            if i["status"] == "paid":
                left -= amt
                continue
            if left >= amt - 0.5:
                covered.add(i["id"])
                left -= amt
            else:
                break
    return covered, {}


@router.get("")
def pay_dates(start: Optional[str] = None, end: Optional[str] = None, user=Depends(require_capability(CAP))):
    from datetime import datetime
    from zoneinfo import ZoneInfo
    today = datetime.now(ZoneInfo("America/Chicago")).date()   # the office's today, not the server's UTC date
    s = date.fromisoformat(start) if start else today - timedelta(days=30)
    e = date.fromisoformat(end) if end else today + timedelta(days=90)
    back = today - timedelta(days=OVERDUE_BACK_DAYS)
    items = []
    with engine.connect() as conn:
        P = _projects(conn)
        # 12/11 (owner): a closed-out job's plans are off Cash Flow, so they're off
        # here too (what QuickBooks still has open, A/R, stays). Counted below.
        from app.projects.books import closed_out_ids
        shut = closed_out_ids(conn)
        hidden = {"n": 0, "amount": 0.0, "jobs": set()}

        def off(eid, amt):
            if str(eid) in shut:
                hidden["n"] += 1
                hidden["amount"] += float(amt or 0)
                hidden["jobs"].add(str(eid))
                return True
            return False
        crews = {r[0]: r[1] for r in conn.execute(text("SELECT id, name FROM work_crews")).all()}

        # Invoices
        bal = {str(r[0]): (float(r[1] or 0), r[2]) for r in conn.execute(text("""
            SELECT qbo_id, balance_amt, due_date FROM (
              SELECT qbo_id, balance_amt, due_date, ROW_NUMBER() OVER (PARTITION BY qbo_id ORDER BY id DESC) rn
              FROM qbo_transactions WHERE entity_type = 'Invoice') x WHERE rn = 1""")).all()}
        # Only schedules of accepted estimates (as Ashley's Tracker): a pending
        # estimate's schedule is a plan, not something to send yet.
        accepted = {str(r[0]) for r in conn.execute(text("""
            SELECT qbo_id FROM (SELECT qbo_id, txn_status st,
                   ROW_NUMBER() OVER (PARTITION BY qbo_id ORDER BY id DESC) rn
              FROM qbo_transactions WHERE entity_type = 'Estimate') x
            WHERE rn = 1 AND st IN ('Accepted', 'Converted', 'Closed')""")).all()}
        for r in conn.execute(text("""
            SELECT m.id, m.label, m.invoice_date, s.estimate_qbo_id, m.due_date, m.expected_paid_date, m.amount, m.status, m.qbo_invoice_id,
                   s.entity_id, s.estimate_doc_number
            FROM project_invoice_milestones m JOIN project_invoice_schedules s ON s.id = m.schedule_id
            WHERE m.status IN ('pending', 'sent', 'partial', 'retainage') AND m.amount > 0
        """)).mappings():
            p = P.get(str(r["entity_id"]))
            if not p or p["status"] == "canceled":
                continue
            if r["status"] == "pending" and str(r["estimate_qbo_id"] or "") not in accepted:
                continue
            if r["status"] == "pending" and off(r["entity_id"], r["amount"]):
                continue
            if r["status"] == "pending":
                when = r["invoice_date"]
                state = "overdue" if when and when < today else "upcoming"
                what, amount = "Send invoice", float(r["amount"])
            else:
                b, qdue = bal.get(str(r["qbo_invoice_id"]), (float(r["amount"]), None))
                if b <= 0.01:
                    continue
                when = r["expected_paid_date"] or qdue or r["due_date"]
                due = qdue or r["due_date"]
                state = "retainage" if r["status"] == "retainage" else ("late" if due and due < today else "waiting")
                what, amount = ("Retainage held" if r["status"] == "retainage" else "Payment due"), b
            if not when:
                state, when = "no_date", None
            in_window = when and s <= when <= e
            if not (in_window or state in ("overdue", "late", "no_date") and (when is None or when >= back)):
                continue
            items.append({"type": "invoice", "id": r["id"], "date": _d(when), "due": _d(r["due_date"]), "state": state,
                          "what": what, "label": r["label"], "amount": round(amount, 2), "entity_id": str(r["entity_id"]),
                          "job": p["display_name"], "pm": p["pms"], "crew": None, "ref": r["estimate_doc_number"], "pid": p["pid"]})

        # Crew pay
        covered, _ = _crew_covered(conn)
        for r in conn.execute(text("""
            SELECT i.id, i.pay_date, i.amount, i.housing, i.note, i.send_invoice_date, s.entity_id,
                   s.estimate_qbo_id, s.estimate_doc_number,
                   COALESCE(i.crew_id, s.crew_id) AS crew_id   -- 12/11: a line can name its own crew
            FROM project_payment_installments i JOIN project_payment_schedules s ON s.id = i.schedule_id
            WHERE i.status <> 'paid' AND i.amount > 0
        """)).mappings():
            if r["id"] in covered:
                continue
            # 12/11 (T148): a Pending or Rejected estimate's crew pay isn't owed yet.
            # 12/15 (owner, #58/#59): nor an older schedule with no estimate (a Drive
            # sheet's): reference only (crewlines.service.schedule_counts)
            if str(r["estimate_qbo_id"] or "") not in accepted:
                continue
            p = P.get(str(r["entity_id"]))
            if not p or p["status"] == "canceled":
                continue
            if off(r["entity_id"], r["amount"]):
                continue
            when = r["pay_date"]
            state = "no_date" if not when else ("overdue" if when < today else "upcoming")
            if not ((when and s <= when <= e) or (state in ("overdue", "no_date") and (when is None or when >= back))):
                continue
            hz = round(float(r["housing"] or 0), 2)
            items.append({"type": "crew", "id": r["id"], "date": _d(when), "due": None, "state": state, "what": "Pay crew",
                          "label": r["note"] or "Crew payment", "amount": round(float(r["amount"]), 2),
                          "labor": round(float(r["amount"]) - hz, 2), "housing": hz,
                          "entity_id": str(r["entity_id"]), "job": p["display_name"], "pm": p["pms"],
                          "crew": crews.get(r["crew_id"]) or "No crew set", "ref": r["estimate_doc_number"], "pid": p["pid"]})

        # Planned expenses (no overdue: these are forecasts, paid through bills)
        for r in conn.execute(text("""
            SELECT id, entity_id, category, week_of, expected_paid_date, amount FROM project_expense_installments
            WHERE amount > 0 AND COALESCE(expected_paid_date, week_of) BETWEEN :s AND :e
        """), {"s": max(s, today - timedelta(days=14)), "e": e}).mappings():
            p = P.get(str(r["entity_id"]))
            if not p or p["status"] == "canceled":
                continue
            if off(r["entity_id"], r["amount"]):
                continue
            when = r["expected_paid_date"] or r["week_of"]
            items.append({"type": "expense", "id": r["id"], "date": _d(when), "due": None,
                          "state": "upcoming" if when >= today else "past", "what": r["category"], "label": f"{r['category']} (planned)",
                          "amount": round(float(r["amount"]), 2), "entity_id": str(r["entity_id"]), "job": p["display_name"],
                          "pm": p["pms"], "crew": None, "ref": None, "pid": p["pid"]})

    items.sort(key=lambda i: (i["date"] or "0000", i["type"], i["job"] or ""))
    soon = today + timedelta(days=14)
    def tot(f):
        return round(sum(i["amount"] for i in items if f(i)), 2)
    summary = {
        "overdue_send": tot(lambda i: i["type"] == "invoice" and i["state"] == "overdue"),
        "overdue_send_n": sum(1 for i in items if i["type"] == "invoice" and i["state"] == "overdue"),
        "late_paid": tot(lambda i: i["type"] == "invoice" and i["state"] == "late"),
        "late_paid_n": sum(1 for i in items if i["type"] == "invoice" and i["state"] == "late"),
        "crew_overdue": tot(lambda i: i["type"] == "crew" and i["state"] == "overdue"),
        "crew_overdue_n": sum(1 for i in items if i["type"] == "crew" and i["state"] == "overdue"),
        "in_14": tot(lambda i: i["type"] == "invoice" and i["date"] and today.isoformat() <= i["date"] <= soon.isoformat()),
        "out_14": tot(lambda i: i["type"] in ("crew", "expense") and i["date"] and today.isoformat() <= i["date"] <= soon.isoformat()),
    }
    try:     # 0112: the office's reason notes, written on the old page; shown read only
        with engine.connect() as conn:
            rs = {(r[0], int(r[1])): (r[2], r[3]) for r in conn.execute(text(
                "SELECT item_type, item_id, note, by_email FROM paydate_reasons")).all()}
        for it in items:
            r = rs.get((it["type"], int(it["id"])))
            if r:
                it["reason"], it["reason_by"] = r
    except Exception:
        pass
    return {"today": today.isoformat(), "start": s.isoformat(), "end": e.isoformat(), "items": items, "summary": summary,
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
