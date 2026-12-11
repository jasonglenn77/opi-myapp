"""
Contractor (crew) payment schedule — C1 (per project).

A project's crew is paid in arrears every 2 weeks until completion. The default
schedule is an EVEN split of the contract labor across the bi-weekly periods
(project length / 2 weeks); each installment is then editable (amount / date /
send-invoice date / status / note) so office staff can reflect real draws.
Paid-to-date / remaining roll up from installment status. Feeds the cash-flow
outflow (eventually replacing the interim job-cost run-rate).

Gated by page.customers (same as the project detail page it lives on).
"""
from datetime import date, timedelta
from math import ceil
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import text

from app.audit import diff_fields, record_audit
from app.db import engine
from app.gsync import overrides as OV
from app.auth import get_current_user
from app.permissions import has_capability, PAGE_CUSTOMERS

from app.crewpay.service import refresh_after_write

# 12/11: every write here refreshes the crew pay snapshot (Contractor Payments)
router = APIRouter(prefix="/api/payments", tags=["payments"], dependencies=[Depends(refresh_after_write)])


def _require(user):
    if not has_capability(user, PAGE_CUSTOMERS):
        raise HTTPException(status_code=403, detail="Insufficient permissions")


def _inst_row(conn, inst_id):
    r = conn.execute(text("""SELECT i.schedule_id, i.seq, i.pay_date, i.amount, i.housing, i.send_invoice_date, i.status, i.note,
                                    s.entity_id, s.source_file_name
                             FROM project_payment_installments i JOIN project_payment_schedules s ON s.id = i.schedule_id
                             WHERE i.id = :id"""), {"id": inst_id}).mappings().first()
    return dict(r) if r else None


def _audit_inst(user, action, inst_id, before, after=None):
    """Every change to a crew payment row is logged: who, when, old -> new."""
    base = before or after or {}
    fields = ("pay_date", "amount", "send_invoice_date", "status", "note")
    detail = {"entity_id": base.get("entity_id"), "schedule_id": base.get("schedule_id"), "seq": base.get("seq")}
    if before and after:
        detail["changes"] = diff_fields(before, after, fields)
    else:
        detail["row"] = {f: base.get(f) for f in fields}
    record_audit(user, action, "crew_installment", inst_id, base.get("source_file_name"), detail)


def _project_meta(conn, entity_id):
    """Project name + root customer + schedule dates + the assigned crew (suggested)."""
    cust = conn.execute(text("SELECT display_name, parent_qbo_id, is_project FROM qbo_customers WHERE qbo_id=:id"),
                        {"id": entity_id}).mappings().first()
    if not cust:
        return None
    root, pq, guard = cust["display_name"], cust["parent_qbo_id"], 0
    while pq and guard < 10:
        p = conn.execute(text("SELECT display_name, parent_qbo_id FROM qbo_customers WHERE qbo_id=:id"),
                         {"id": pq}).mappings().first()
        if not p:
            break
        root, pq, guard = p["display_name"], p["parent_qbo_id"], guard + 1

    # projects.qbo_customer_id is the qbo_customers INTERNAL id, not the qbo_id.
    pr = conn.execute(text("""
        SELECT p.id,
               COALESCE(p.start_date, MIN(psi.start_date)) AS start_date,
               COALESCE(p.end_date,   MAX(psi.end_date))   AS end_date
        FROM projects p
        JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
        LEFT JOIN project_schedule_items psi ON psi.project_id = p.id
        WHERE qc.qbo_id = :id GROUP BY p.id
    """), {"id": entity_id}).mappings().first()

    suggested_crew_id = None
    if pr:
        c = conn.execute(text("""
            SELECT wc.id
            FROM project_schedule_item_work_crews swc
            JOIN project_schedule_items psi ON psi.id = swc.schedule_item_id
            JOIN work_crews wc ON wc.id = swc.work_crew_id
            WHERE psi.project_id = :pid AND swc.unassigned_at IS NULL
            ORDER BY swc.is_primary DESC, swc.id LIMIT 1
        """), {"pid": pr["id"]}).scalar()
        suggested_crew_id = c
    return {
        "name": cust["display_name"], "customer_name": root,
        "start_date": str(pr["start_date"]) if pr and pr["start_date"] else None,
        "end_date": str(pr["end_date"]) if pr and pr["end_date"] else None,
        "suggested_crew_id": suggested_crew_id,
        "suggested_contract_labor": _estimate_contract_labor(conn, entity_id),
    }


def _crew_options(conn):
    rows = conn.execute(text("""
        SELECT wc.id, wc.name, pc.name AS parent_name
        FROM work_crews wc
        LEFT JOIN work_crews pc ON pc.id = wc.parent_id
        WHERE wc.parent_id IS NOT NULL AND (wc.is_active = 1 OR wc.is_active IS NULL)
        ORDER BY pc.name, wc.name
    """)).mappings().all()
    return [{"id": r["id"], "name": r["name"], "parent_name": r["parent_name"]} for r in rows]


def _estimate_contract_labor(conn, entity_id):
    """Suggested contract labor = the 'Contract Labor' lines on the project's
    WON estimate(s) — Accepted/Converted only, so pending/un-won estimates and
    change-orders don't inflate it. A project can have a main estimate plus
    accepted change-orders, so these are summed. This is a starting suggestion;
    the true crew offer comes from the job-offer (not yet built) and is editable.
    """
    r = conn.execute(text("""
        SELECT ROUND(COALESCE(SUM(COALESCE(sl.cost_amount, sl.amount)), 0), 2)
        FROM qbo_sales_transaction_lines sl
        JOIN qbo_transactions t ON t.id = sl.transaction_id
        WHERE t.entity_type = 'Estimate' AND sl.item_name LIKE 'Contract Labor%'
          AND sl.project_customer_qbo_id = :id
          AND JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')) IN ('Accepted', 'Converted')
    """), {"id": entity_id}).scalar()
    return float(r or 0)


def _crew_vendor(conn, crew_id):
    """The crew's QBO vendor id (crews carry the vendor at the parent level)."""
    if not crew_id:
        return None
    r = conn.execute(text("""SELECT wc.vendor_qbo_id AS v, pc.vendor_qbo_id AS pv
                             FROM work_crews wc LEFT JOIN work_crews pc ON pc.id = wc.parent_id
                             WHERE wc.id = :id"""), {"id": crew_id}).mappings().first()
    if not r:
        return None
    return r["v"] or r["pv"]


def _qbo_payments(conn, entity_id, vendor_qbo_id):
    """Actual crew payments per QuickBooks = Bill lines from the crew's vendor
    tagged to this project (bi-weekly payroll bills split across projects)."""
    if not vendor_qbo_id:
        return {"available": False, "total": 0.0, "payments": []}
    rows = conn.execute(text("""
        SELECT t.txn_date, t.doc_number, ROUND(SUM(l.amount), 2) AS amt
        FROM qbo_transaction_lines l JOIN qbo_transactions t ON t.id = l.transaction_id
        WHERE l.line_customer_qbo_id = :id AND t.entity_type = 'Bill' AND t.vendor_qbo_id = :v
        GROUP BY t.id, t.txn_date, t.doc_number ORDER BY t.txn_date
    """), {"id": entity_id, "v": vendor_qbo_id}).mappings().all()
    payments = [{"date": str(r["txn_date"]) if r["txn_date"] else None,
                 "doc": r["doc_number"], "amount": float(r["amt"] or 0)} for r in rows]
    return {"available": True, "total": round(sum(p["amount"] for p in payments), 2), "payments": payments}


def _converted_estimates_with_labor(conn, entity_id):
    """Each Accepted/Converted estimate tagged to the project that has Contract
    Labor > 0 — the main estimate plus each change-order. One schedule per row."""
    # crew "your rate" = cost_amount (falls back to amount when there's no
    # separate cost); amount is the customer rate used for revenue/financials.
    rows = conn.execute(text("""
        SELECT t.qbo_id, t.doc_number, t.txn_date,
               ROUND(SUM(COALESCE(sl.cost_amount, sl.amount)), 2) AS labor
        FROM qbo_sales_transaction_lines sl JOIN qbo_transactions t ON t.id = sl.transaction_id
        WHERE t.entity_type = 'Estimate' AND sl.item_name LIKE 'Contract Labor%'
          AND sl.project_customer_qbo_id = :id
          AND JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')) IN ('Accepted', 'Converted')
        GROUP BY t.qbo_id, t.doc_number, t.txn_date HAVING labor > 0 ORDER BY t.txn_date, t.doc_number
    """), {"id": entity_id}).mappings().all()
    return [{"qbo_id": r["qbo_id"], "doc_number": r["doc_number"],
             "txn_date": str(r["txn_date"]) if r["txn_date"] else None,
             "contract_labor": float(r["labor"] or 0)} for r in rows]


def _load_schedules(conn, entity_id):
    """All schedules for the project, keyed by estimate_qbo_id -> (schedule, installments)."""
    scheds = conn.execute(text("""
        SELECT s.id, s.estimate_qbo_id, s.estimate_doc_number, s.crew_id, s.contract_labor, s.start_date, s.end_date, s.invoice_lead_days,
               s.source, s.source_file_id, s.source_file_name, s.source_modified, s.dates_confirmed, s.sum_ok_total,
               s.lodging_included, s.lodging_note,
               -- the app's copy of the Drive file the schedule was read from (documents viewer)
               (SELECT d.id FROM documents d WHERE d.source_drive_id = s.source_file_id
                 ORDER BY d.entity_id = s.entity_id DESC, d.id DESC LIMIT 1) AS source_doc_id,
               -- Crew Model v2 (CR3): "Company · Lead" (company-pointing rows
               -- show "Company · lead TBD")
               TRIM(CASE WHEN wc.id IS NULL THEN ''
                         WHEN pc.id IS NULL THEN CONCAT(wc.name, ' · lead TBD')
                         ELSE CONCAT(pc.name, ' · ', wc.name) END) AS crew_name
        FROM project_payment_schedules s
        LEFT JOIN work_crews wc ON wc.id = s.crew_id LEFT JOIN work_crews pc ON pc.id = wc.parent_id
        WHERE s.entity_id = :id
    """), {"id": entity_id}).mappings().all()
    out = {}
    # 12/11 (crew pay lines, 0162): a line can name its own crew company; NULL =
    # the estimate's crew. Each line carries its crew (company) for the readers.
    cnames = None
    for sched in scheds:
        inst = conn.execute(text("""SELECT id, seq, pay_date, amount, housing, housing_edited, send_invoice_date, status, note, edited, amount_edited,
                    crew_id, schedule_item_id
             FROM project_payment_installments WHERE schedule_id=:sid ORDER BY seq, id"""),
            {"sid": sched["id"]}).mappings().all()
        if cnames is None and any(r["crew_id"] for r in inst):
            cnames = {int(r["id"]): (int(r["parent_id"] or r["id"]), r["cname"]) for r in conn.execute(text(
                """SELECT wc.id, wc.parent_id, COALESCE(pc.name, wc.name) AS cname FROM work_crews wc
                   LEFT JOIN work_crews pc ON pc.id = wc.parent_id""")).mappings()}
        schedule = {
            "id": sched["id"], "estimate_qbo_id": sched["estimate_qbo_id"],
            "estimate_doc_number": sched["estimate_doc_number"],
            "crew_id": sched["crew_id"], "crew_name": (sched["crew_name"] or "").strip() or None,
            "contract_labor": float(sched["contract_labor"] or 0),
            "start_date": str(sched["start_date"]) if sched["start_date"] else None,
            "end_date": str(sched["end_date"]) if sched["end_date"] else None,
            "invoice_lead_days": sched["invoice_lead_days"],
            # where the installments came from: 'sheet' = the Payment Schedule in Drive
            "source": sched["source"], "source_file_id": sched["source_file_id"], "source_file_name": sched["source_file_name"],
            "source_modified": str(sched["source_modified"])[:10] if sched["source_modified"] else None,
            "source_doc_id": sched["source_doc_id"],
            "dates_confirmed": sched["dates_confirmed"],
            "sum_ok_total": float(sched["sum_ok_total"]) if sched["sum_ok_total"] is not None else None,
            # 2026-12-04 (#32): housing paid inside the crew's payments (counts
            # against the estimate's Lodging budget). 0/None = OPI books it.
            "housing": round(float(sched["lodging_included"] or 0), 2),
            "housing_note": sched["lodging_note"],
        }
        installments = [{
            "id": r["id"], "seq": r["seq"],
            "pay_date": str(r["pay_date"]) if r["pay_date"] else None,
            "amount": float(r["amount"] or 0),
            "send_invoice_date": str(r["send_invoice_date"]) if r["send_invoice_date"] else None,
            "status": r["status"], "note": r["note"], "edited": bool(r["edited"]),
            "amount_edited": bool(r["amount_edited"]),
            "housing": float(r["housing"] or 0), "housing_typed": bool(r["housing_edited"]),
            "crew_id": r["crew_id"] or sched["crew_id"], "own_crew": r["crew_id"] is not None,
            "crew_name": ((cnames or {}).get(int(r["crew_id"])) or (None, None))[1] if r["crew_id"] else None,
            "schedule_item_id": r["schedule_item_id"],
        } for r in inst]
        _itemize_housing(installments)
        schedule["housing_placed"] = round(sum(i["housing"] for i in installments), 2)
        out[sched["estimate_qbo_id"]] = (schedule, installments)
    return out


def _itemize_housing(installments):
    """Each payment's housing and labor parts. 2026-12-04 (#39): the housing is
    typed on the payment lines (project_payment_installments.housing), not
    spread by the app. Adds "labor" to every row."""
    for i in installments:
        i["housing"] = round(float(i.get("housing") or 0), 2)
        i["labor"] = round(float(i["amount"] or 0) - i["housing"], 2)
    return installments


def _place_housing(conn, sid, typed=None):
    """2026-12-04 (owner #39): housing paid with the crew is typed on the payment
    lines. Lines someone typed keep their housing (paid lines keep theirs too);
    the next open line after the last typed one that nobody typed takes the rest,
    so the lines add up to the schedule's chosen housing. Nothing is placed
    until a line is typed. A line's labor part stays put: an open payment's
    amount moves with its housing; a paid payment's amount never changes.
    typed = {installment_id: amount or None} sets / clears a line first.
    Returns the housing placed on the lines."""
    H = conn.execute(text("SELECT COALESCE(lodging_included, 0) FROM project_payment_schedules WHERE id = :s"), {"s": sid}).scalar()
    H = round(float(H or 0), 2)
    rows = [dict(r) for r in conn.execute(text("""SELECT id, amount, status, housing, housing_edited FROM project_payment_installments
                                                 WHERE schedule_id = :s ORDER BY seq, id"""), {"s": sid}).mappings()]
    for r in rows:
        r["old"] = round(float(r["housing"] or 0), 2)
        r["new"] = r["old"]
        r["typed"] = bool(r["housing_edited"])
        if typed and r["id"] in typed:
            v = typed[r["id"]]
            r["typed"] = v is not None
            r["new"] = round(float(v), 2) if v is not None else 0.0
    if H <= 0.004:
        for r in rows:
            r["new"], r["typed"] = 0.0, False
    else:
        open_ = lambda r: r["status"] == "pending"
        # paid lines keep the housing they were paid with
        locked = [r for r in rows if r["typed"] or (not open_(r) and r["old"] > 0.004)]
        free = [r for r in rows if open_(r) and not r["typed"]]
        for r in free:
            r["new"] = 0.0
        if any(r["typed"] for r in rows) and free:
            last_typed = max(k for k, r in enumerate(rows) if r["typed"])
            after = [r for r in free if rows.index(r) > last_typed]
            bal = after[0] if after else free[-1]
            bal["new"] = max(0.0, round(H - sum(r["new"] for r in locked), 2))
    placed = 0.0
    for r in rows:
        d = round(r["new"] - r["old"], 2)
        amt = round(float(r["amount"] or 0) + (d if r["status"] == "pending" else 0), 2)
        if abs(d) > 0.004 or bool(r["housing_edited"]) != r["typed"]:
            conn.execute(text("""UPDATE project_payment_installments SET housing = :h, housing_edited = :t, amount = :a
                                 WHERE id = :id"""), {"h": r["new"] or None, "t": 1 if r["typed"] else 0, "a": amt, "id": r["id"]})
        placed += r["new"]
    return round(placed, 2)


def set_housing(conn, sid, amount, note=None):
    """2026-12-04 (#32): housing paid inside a crew schedule's payments.
    2026-12-04 (#39): the payments don't change until housing is typed on the
    lines (_place_housing); the estimate's Lodging plan drops by the amount (it's the same budget; the hotel
    bills OPI no longer pays). Returns (entity_id, estimate_qbo_id, old) or None."""
    row = conn.execute(text("""SELECT entity_id, estimate_qbo_id, lodging_included FROM project_payment_schedules
                               WHERE id = :s"""), {"s": sid}).mappings().first()
    if not row:
        return None
    amount = round(float(amount), 2) if amount else None
    conn.execute(text("""UPDATE project_payment_schedules SET lodging_included = :a, lodging_note = :n, sum_ok_total = NULL
                         WHERE id = :s"""), {"a": amount, "n": (note or "").strip()[:255] or None, "s": sid})
    _place_housing(conn, sid)
    eid, q = row["entity_id"], row["estimate_qbo_id"]
    from app.expenses.routes import _group_target, rebalance_group
    # the estimate's own Lodging plan, else the job's whole-project plan (most
    # jobs planned before 2026-11-18 have one)
    grp = q if q and conn.execute(text("""SELECT COUNT(*) FROM project_expense_installments WHERE entity_id = :e
                                           AND category = 'Lodging' AND estimate_qbo_id = :q"""), {"e": eid, "q": q}).scalar() else None
    if grp is None and not conn.execute(text("""SELECT COUNT(*) FROM project_expense_installments WHERE entity_id = :e
                                                AND category = 'Lodging' AND estimate_qbo_id IS NULL"""), {"e": eid}).scalar():
        grp = q      # no plan yet: it's built at the reduced amount
    target = round(_group_target(conn, eid, "Lodging", grp), 2)
    if target <= 0.004:
        # all of the lodging budget is in the crew's pay: no hotel bills to
        # plan (rows someone typed an amount into stay)
        conn.execute(text("""DELETE FROM project_expense_installments WHERE entity_id = :e AND category = 'Lodging'
                             AND estimate_qbo_id <=> :q AND amount_edited = 0"""), {"e": eid, "q": grp})
    else:
        rebalance_group(conn, eid, "Lodging", grp)
    return eid, q, (float(row["lodging_included"]) if row["lodging_included"] is not None else None)


@router.get("/project/{entity_id}")
def get_schedule(entity_id: str, user=Depends(get_current_user)):
    _require(user)
    with engine.connect() as conn:
        meta = _project_meta(conn, entity_id)
        if not meta:
            raise HTTPException(status_code=404, detail="Project not found")
        estimates = _converted_estimates_with_labor(conn, entity_id)
        sched_map = _load_schedules(conn, entity_id)
        crews = _crew_options(conn)
        # actual crew payments (project-level) for the effective crew
        eff_crew = next((s["crew_id"] for (s, _) in sched_map.values() if s and s.get("crew_id")), None) or meta.get("suggested_crew_id")
        qbo = _qbo_payments(conn, entity_id, _crew_vendor(conn, eff_crew))

    packages = []
    for e in estimates:
        s, insts = sched_map.get(e["qbo_id"], (None, []))
        packages.append({**e, "schedule": s, "installments": insts,
                         "scheduled_total": round(sum(i["amount"] for i in insts), 2)})
    return {"entity": {"type": "project", "id": entity_id, **meta},
            "estimates": packages, "qbo": qbo, "crews": crews,
            "totals": {
                "contract_labor": round(sum(e["contract_labor"] for e in estimates), 2),
                "scheduled": round(sum(p["scheduled_total"] for p in packages), 2),
                "paid_qbo": qbo["total"],
            }}


def _parse_d(s):
    if not s:
        return None
    try:
        return date.fromisoformat(str(s)[:10])
    except ValueError:
        raise HTTPException(status_code=400, detail="bad date")


def _friday_on_or_after(d):
    """OPI pays crews on Fridays — snap a date up to the next Friday (weekday 4)."""
    return d + timedelta(days=(4 - d.weekday()) % 7)


def _even_split(contract, start, end, lead_days):
    """Bi-weekly installments in arrears; even split, last row carries the rounding.
    Pay dates land on a Friday (OPI payroll day); the send-invoice date is `lead_days`
    before, which keeps it on a Friday too."""
    days = (end - start).days if (start and end) else 0
    num = max(1, ceil(days / 14)) if days > 0 else 1
    base = round(contract / num, 2)
    out = []
    for i in range(1, num + 1):
        amt = base if i < num else round(contract - base * (num - 1), 2)
        pay = _friday_on_or_after(start + timedelta(days=14 * i))
        out.append({"seq": i, "pay_date": pay, "amount": amt,
                    "send_invoice_date": pay - timedelta(days=lead_days),
                    "status": "pending", "note": "Final" if i == num else f"PMT {i}"})
    return out


# 2026-12-04 (#36): POST /project/{entity_id}/generate retired with the old
# Payments screen; crew schedules are built from dates (Billing / Setup).


class SchedulePatch(BaseModel):
    crew_id: Optional[int] = None


@router.patch("/schedule/{sid}")
def patch_schedule(sid: int, body: SchedulePatch, user=Depends(get_current_user)):
    _require(user)
    with engine.begin() as conn:
        old = conn.execute(text("SELECT entity_id, crew_id FROM project_payment_schedules WHERE id=:id"),
                           {"id": sid}).mappings().first()
        conn.execute(text("UPDATE project_payment_schedules SET crew_id=:c WHERE id=:id"),
                     {"c": body.crew_id, "id": sid})
        # 2026-11-22: one paid crew per estimate; the estimate's crew follows
        if old and body.crew_id:
            conn.execute(text("""UPDATE project_estimate_billing b JOIN project_payment_schedules s
                                   ON s.entity_id = b.entity_id AND s.estimate_qbo_id = b.estimate_qbo_id
                                 SET b.crew_id = :c WHERE s.id = :id"""), {"c": body.crew_id, "id": sid})
    if not old:
        raise HTTPException(status_code=404, detail="No schedule to update")
    record_audit(user, "crew_schedule.crew", "crew_schedule", sid, None,
                 {"entity_id": old["entity_id"], "changes": {"crew_id": [old["crew_id"], body.crew_id]}})
    return {"ok": True}


@router.delete("/schedule/{sid}")
def delete_schedule(sid: int, user=Depends(get_current_user)):
    _require(user)
    with engine.begin() as conn:
        old = conn.execute(text("""SELECT s.entity_id, s.crew_id, s.source_file_name, COALESCE(SUM(i.amount), 0) AS total, COUNT(i.id) AS n
                                   FROM project_payment_schedules s LEFT JOIN project_payment_installments i ON i.schedule_id = s.id
                                   WHERE s.id=:id GROUP BY s.id"""), {"id": sid}).mappings().first()
        conn.execute(text("DELETE FROM project_payment_installments WHERE schedule_id=:sid"), {"sid": sid})
        conn.execute(text("DELETE FROM project_payment_schedules WHERE id=:id"), {"id": sid})
    if old:
        record_audit(user, "crew_schedule.delete", "crew_schedule", sid, old["source_file_name"],
                     {"entity_id": old["entity_id"], "crew_id": old["crew_id"], "rows": old["n"], "total": old["total"]})
    return {"ok": True}


class InstallmentBody(BaseModel):
    pay_date: Optional[str] = None
    amount: Optional[float] = None
    housing: Optional[float] = None      # #39: this payment's housing part; null clears it
    send_invoice_date: Optional[str] = None
    status: Optional[str] = None
    note: Optional[str] = None


@router.patch("/installment/{inst_id}")
def patch_installment(inst_id: int, body: InstallmentBody, user=Depends(get_current_user)):
    _require(user)
    sets, params = [], {"id": inst_id}
    if body.pay_date is not None:
        sets.append("pay_date=:pd"); params["pd"] = _parse_d(body.pay_date)
    if body.send_invoice_date is not None:
        sets.append("send_invoice_date=:inv"); params["inv"] = _parse_d(body.send_invoice_date)
    if body.amount is not None:
        sets.append("amount=:amt"); params["amt"] = body.amount
        sets.append("amount_edited=1")
    if body.status is not None:
        if body.status not in ("pending", "paid"):
            raise HTTPException(status_code=400, detail="bad status")
        sets.append("status=:st"); params["st"] = body.status
    if body.note is not None:
        sets.append("note=:nt"); params["nt"] = body.note
    hz_set = "housing" in body.model_fields_set
    if hz_set and body.housing is not None and body.housing < 0:
        raise HTTPException(status_code=400, detail="Housing can't be negative")
    if not sets and not hz_set:
        return {"ok": True}
    sets.append("edited=1")
    inv_moved = False
    with engine.begin() as conn:
        old = _sheet_row(conn, inst_id)
        before = _inst_row(conn, inst_id)
        if body.pay_date is not None and body.send_invoice_date is None and before and params["pd"]:
            # 2026-12-05 (Shanna): the crew invoice date follows the pay date
            # (pay - the schedule's lead days) unless someone set it to something else
            lead = int(conn.execute(text("SELECT invoice_lead_days FROM project_payment_schedules WHERE id = :s"),
                                    {"s": before["schedule_id"]}).scalar() or 7)
            was_inv, was_pay = _parse_d(before["send_invoice_date"]), _parse_d(before["pay_date"])
            if was_inv is None or (was_pay and was_inv == was_pay - timedelta(days=lead)):
                sets.append("send_invoice_date=:inv"); params["inv"] = params["pd"] - timedelta(days=lead)
                inv_moved = True
        conn.execute(text(f"UPDATE project_payment_installments SET {', '.join(sets)} WHERE id=:id"), params)
        if hz_set and before:
            # #39: housing typed on this line; the next untyped open line takes the rest
            _place_housing(conn, before["schedule_id"], {inst_id: (body.housing or None)})
        # 2026-11-19 (owner): an amount typed here stays as typed and the other
        # rows don't move; if the total is now off, the card says so and offers
        # "Re-balance the open payments" or "Keep it". Adding or removing a row
        # still re-balances (rows nobody typed an amount into).
        after = _inst_row(conn, inst_id)
        if old:   # 0088: a change to a value read from the Drive Payment Schedule is kept + listed on Data Review
            new = {"pay_date": params.get("pd"), "send_invoice_date": params.get("inv"), "amount": params.get("amt")}
            for f, v in new.items():
                if f in ("pay_date", "send_invoice_date", "amount") and (
                        (f == "pay_date" and body.pay_date is not None) or (f == "send_invoice_date" and (body.send_invoice_date is not None or inv_moved))
                        or (f == "amount" and body.amount is not None)):
                    OV.record(conn, OV.PAYMENT, "project_payment_installments", inst_id, f, v, old[f],
                              user_email=user.get("email"), **_ov_ctx(old))
    if not before:
        raise HTTPException(status_code=404, detail="Installment not found")
    _audit_inst(user, "crew_payment.update", inst_id, before, after)
    return {"ok": True}


def _sheet_row(conn, inst_id):
    """The installment + its schedule's Drive file, when the row came from a Payment Schedule sheet."""
    r = conn.execute(text("""SELECT i.id, i.seq, i.pay_date, i.amount, i.send_invoice_date, i.source,
                                    s.id AS schedule_id, s.entity_id, s.source AS s_source, s.source_file_id, s.source_file_name
                             FROM project_payment_installments i JOIN project_payment_schedules s ON s.id = i.schedule_id
                             WHERE i.id = :id"""), {"id": inst_id}).mappings().first()
    return dict(r) if r and r["source"] == "sheet" and r["s_source"] == "sheet" else None


def _ov_ctx(r, seq=None):
    seq = r.get("seq") if seq is None else seq
    return {"entity_id": r["entity_id"], "file_id": r["source_file_id"], "file_name": r["source_file_name"],
            "sheet_ref": f"payment #{seq}" if seq else None}


def _rebalance(conn, sid):
    """2026-11-18 owner feedback: a crew schedule's rows always add up to its
    contract labor. Paid rows and rows whose amount someone typed stay as they
    are; the other rows are scaled together to what's left, keeping their shape
    (a new empty row starts at their average; the last row takes the cents).
    With no such row, the last unpaid row takes the difference."""
    sch = conn.execute(text("SELECT contract_labor, entity_id, estimate_qbo_id FROM project_payment_schedules WHERE id=:sid"),
                       {"sid": sid}).first()
    if not sch:
        return None
    # 2026-11-19: the target is the estimate's contract labor as it is now (the
    # card shows that); a schedule read from the Drive sheet can carry an old 0.
    cur_lab = conn.execute(text("""
        SELECT ROUND(SUM(COALESCE(sl.cost_amount, sl.amount)), 2)
        FROM qbo_sales_transaction_lines sl JOIN qbo_transactions t ON t.id = sl.transaction_id
        WHERE t.entity_type = 'Estimate' AND t.qbo_id = :q AND t.customer_qbo_id = :e AND sl.item_name LIKE 'Contract Labor%'"""),
        {"q": sch[2], "e": sch[1]}).scalar() if sch[2] else None
    if cur_lab is not None and float(cur_lab) > 0:
        total = round(float(cur_lab), 2)
        if sch[0] is None or abs(float(sch[0]) - total) > 0.004:
            conn.execute(text("UPDATE project_payment_schedules SET contract_labor = :t WHERE id = :sid"), {"t": total, "sid": sid})
    elif sch[0] is not None:
        total = round(float(sch[0]), 2)
    else:
        return None
    # 2026-12-04 (#32/#39): housing paid with the crew is typed on the lines;
    # the labor parts (amount - housing) are what balance to the contract labor
    _place_housing(conn, sid)
    rows = conn.execute(text("""SELECT id, amount, COALESCE(housing, 0) AS housing, status, amount_edited FROM project_payment_installments
                                WHERE schedule_id=:sid ORDER BY seq, id"""), {"sid": sid}).mappings().all()
    if not rows:
        return None
    hz = {r["id"]: float(r["housing"] or 0) for r in rows}
    labor_of = lambda r: float(r["amount"] or 0) - hz[r["id"]]
    fixed = [r for r in rows if r["status"] != "pending" or r["amount_edited"]]
    flex = [r for r in rows if r not in fixed]
    left = round(total - sum(labor_of(r) for r in fixed), 2)
    total = round(total + sum(hz.values()), 2)
    if flex:
        # keep the schedule's shape: a new (empty) row starts at the average of the
        # open rows, then the open rows are scaled together to what's left
        amts = [labor_of(r) for r in flex]
        nz = [a for a in amts if abs(a) > 0.004]
        avg = (sum(nz) / len(nz)) if nz else (left / len(flex))
        amts = [a if abs(a) > 0.004 else avg for a in amts]
        cur = sum(amts)
        new = [round(a * left / cur, 2) for a in amts] if abs(cur) > 0.004 else [round(left / len(flex), 2)] * len(flex)
        new[-1] = round(left - sum(new[:-1]), 2)
        new = [round(a + hz[r["id"]], 2) for r, a in zip(flex, new)]
        for r, amt in zip(flex, new):
            if abs(float(r["amount"] or 0) - amt) > 0.004:
                conn.execute(text("UPDATE project_payment_installments SET amount=:a WHERE id=:id"), {"a": amt, "id": r["id"]})
    else:
        pend = [r for r in rows if r["status"] == "pending"]
        if pend and abs(left) > 0.004:
            r = pend[-1]
            conn.execute(text("UPDATE project_payment_installments SET amount=:a WHERE id=:id"),
                         {"a": round(float(r["amount"] or 0) + left, 2), "id": r["id"]})
    return total


@router.post("/schedule/{sid}/rebalance")
def rebalance_now(sid: int, user=Depends(get_current_user)):
    """The open payments nobody typed an amount into absorb the difference, so
    the schedule adds up to the contract labor again (if every open row was
    typed, the last one does)."""
    _require(user)
    with engine.begin() as conn:
        conn.execute(text("UPDATE project_payment_schedules SET sum_ok_total = NULL, sum_ok_by = NULL WHERE id=:sid"), {"sid": sid})
        total = _rebalance(conn, sid)
    record_audit(user, "crew_payment.rebalance", "payment_schedule", str(sid), None, {"schedule_id": sid, "to": total})
    return {"ok": True}


class HousingBody(BaseModel):
    amount: Optional[float] = None      # None / 0 = OPI books the housing
    note: Optional[str] = None


@router.put("/schedule/{sid}/housing")
def put_housing(sid: int, body: HousingBody, user=Depends(get_current_user)):
    """2026-12-04 (#32): housing included in the crew's payments (rare; usually
    OPI books it). The open payments re-balance to labor + housing and the
    estimate's Lodging plan drops by the same amount."""
    _require(user)
    if body.amount is not None and body.amount < 0:
        raise HTTPException(status_code=400, detail="Housing can't be negative")
    with engine.begin() as conn:
        r = set_housing(conn, sid, body.amount, body.note)
        if not r:
            raise HTTPException(status_code=404, detail="Schedule not found")
    record_audit(user, "crew_schedule.housing", "payment_schedule", str(sid), None,
                 {"schedule_id": sid, "entity_id": r[0], "estimate_qbo_id": r[1],
                  "changes": {"housing": [r[2], round(float(body.amount), 2) if body.amount else None]}})
    return {"ok": True}


@router.post("/schedule/{sid}/keep-total")
def keep_total(sid: int, user=Depends(get_current_user)):
    """Keep a schedule that doesn't add up to the contract labor (paying the
    crew more or less on purpose). The alert comes back if the total changes."""
    _require(user)
    with engine.begin() as conn:
        tot = conn.execute(text("SELECT COALESCE(SUM(amount), 0) FROM project_payment_installments WHERE schedule_id=:sid"),
                           {"sid": sid}).scalar()
        conn.execute(text("UPDATE project_payment_schedules SET sum_ok_total = :t, sum_ok_by = :u WHERE id=:sid"),
                     {"t": tot, "u": user.get("email"), "sid": sid})
    record_audit(user, "crew_payment.keep_total", "payment_schedule", str(sid), None, {"schedule_id": sid, "total": float(tot)})
    return {"ok": True}


@router.post("/schedule/{sid}/confirm-dates")
def confirm_dates(sid: int, user=Depends(get_current_user)):
    """The office checked a new schedule's payment dates (first payment = the
    second payday after the PO)."""
    _require(user)
    with engine.begin() as conn:
        n = conn.execute(text("UPDATE project_payment_schedules SET dates_confirmed=1, dates_confirmed_by=:u WHERE id=:sid"),
                         {"u": user.get("email"), "sid": sid}).rowcount
    if not n:
        raise HTTPException(status_code=404, detail="Schedule not found")
    record_audit(user, "crew_payment.dates_confirmed", "payment_schedule", str(sid), None, {"schedule_id": sid})
    return {"ok": True}


@router.post("/schedule/{sid}/clear")
def clear_schedule(sid: int, user=Depends(get_current_user)):
    """2026-12-03 (#22c) Clear all payments: remove every pending row not matched
    to a QuickBooks payment in one go (no re-balance in between). Paid / matched
    rows stay. The emptied schedule is kept: Refresh leaves it empty until
    someone presses "Build from dates" or adds payments."""
    _require(user)
    with engine.begin() as conn:
        s = conn.execute(text("""SELECT id, entity_id, source, source_file_id, source_file_name, contract_labor
                                 FROM project_payment_schedules WHERE id=:sid"""), {"sid": sid}).mappings().first()
        if not s:
            raise HTTPException(status_code=404, detail="Schedule not found")
        rows = conn.execute(text("""SELECT id, seq, pay_date, amount, send_invoice_date, status, note, source
                                    FROM project_payment_installments
                                    WHERE schedule_id=:sid AND status='pending' AND qbo_txn_id IS NULL
                                    ORDER BY seq, id"""), {"sid": sid}).mappings().all()
        for r in rows:
            if s["source"] == "sheet" and r["source"] == "sheet":   # 0088: the import keeps it removed
                OV.record(conn, OV.PAYMENT, "project_payment_schedules", sid, f"deleted:{r['seq']}", None,
                          f"{r['pay_date']} ${float(r['amount'] or 0):,.0f}", user_email=user.get("email"),
                          entity_id=s["entity_id"], file_id=s["source_file_id"], file_name=s["source_file_name"],
                          sheet_ref=f"payment #{r['seq']}")
        ids = [r["id"] for r in rows]
        for i in ids:
            conn.execute(text("DELETE FROM project_payment_installments WHERE id=:id"), {"id": i})
            conn.execute(text("""UPDATE app_overrides SET resolved_at = NOW(), resolved_how = 'row_deleted'
                                 WHERE target_table = 'project_payment_installments' AND target_id = :id AND resolved_at IS NULL"""),
                         {"id": i})
        conn.execute(text("UPDATE project_payment_schedules SET sum_ok_total = NULL, sum_ok_by = NULL WHERE id=:sid"), {"sid": sid})
        # paid / matched rows left behind count as kept, so Refresh doesn't rebuild over them
        conn.execute(text("UPDATE project_payment_installments SET edited = 1 WHERE schedule_id=:sid"), {"sid": sid})
        left =conn.execute(text("SELECT COUNT(*) FROM project_payment_installments WHERE schedule_id=:sid"), {"sid": sid}).scalar()
    record_audit(user, "crew_schedule.clear", "crew_schedule", sid, s["source_file_name"],
                 {"entity_id": s["entity_id"], "schedule_id": sid, "removed": len(ids), "kept_paid": int(left or 0),
                  "rows": [{"pay_date": str(r["pay_date"]) if r["pay_date"] else None, "amount": float(r["amount"] or 0),
                            "note": r["note"]} for r in rows]})
    return {"ok": True, "removed": len(ids), "kept": int(left or 0)}


@router.post("/schedule/{sid}/installment")
def add_installment(sid: int, body: InstallmentBody, user=Depends(get_current_user)):
    _require(user)
    with engine.begin() as conn:
        if not conn.execute(text("SELECT id FROM project_payment_schedules WHERE id=:sid"), {"sid": sid}).scalar():
            raise HTTPException(status_code=404, detail="Schedule not found")
        nxt = conn.execute(text("SELECT COALESCE(MAX(seq),0)+1 FROM project_payment_installments WHERE schedule_id=:sid"),
                           {"sid": sid}).scalar()
        new_id = conn.execute(text("""INSERT INTO project_payment_installments
                             (schedule_id, seq, pay_date, amount, send_invoice_date, status, note)
                             VALUES (:sid,:seq,:pd,:amt,:inv,'pending',:nt)"""),
                     {"sid": sid, "seq": nxt, "pd": _parse_d(body.pay_date),
                      "amt": body.amount or 0, "inv": _parse_d(body.send_invoice_date), "nt": body.note}).lastrowid
        s = conn.execute(text("SELECT entity_id, source, source_file_id, source_file_name FROM project_payment_schedules WHERE id=:sid"),
                         {"sid": sid}).mappings().first()
        if s and s["source"] == "sheet":   # 0088: a row added to a Drive-backed schedule
            OV.record(conn, OV.PAYMENT, "project_payment_installments", new_id, "added",
                      "new payment (date and amount to be set)" if not body.pay_date else f"{body.pay_date} ${float(body.amount or 0):,.0f}",
                      None, user_email=user.get("email"), entity_id=s["entity_id"], file_id=s["source_file_id"],
                      file_name=s["source_file_name"], sheet_ref=None)
        _rebalance(conn, sid)
        added = _inst_row(conn, new_id)
    _audit_inst(user, "crew_payment.add", new_id, None, added)
    return {"ok": True}


@router.delete("/installment/{inst_id}")
def delete_installment(inst_id: int, user=Depends(get_current_user)):
    _require(user)
    with engine.begin() as conn:
        old = _sheet_row(conn, inst_id)
        before = _inst_row(conn, inst_id)
        sid_of = conn.execute(text("SELECT schedule_id FROM project_payment_installments WHERE id=:id"), {"id": inst_id}).scalar()
        conn.execute(text("DELETE FROM project_payment_installments WHERE id=:id"), {"id": inst_id})
        if sid_of:
            _rebalance(conn, sid_of)
        if old:   # 0088: the import would put a Drive row back; remember it was removed in the app
            OV.record(conn, OV.PAYMENT, "project_payment_schedules", old["schedule_id"], f"deleted:{old['seq']}", None,
                      f"{old['pay_date']} ${float(old['amount'] or 0):,.0f}", user_email=user.get("email"), **_ov_ctx(old))
        conn.execute(text("""UPDATE app_overrides SET resolved_at = NOW(), resolved_how = 'row_deleted'
                             WHERE target_table = 'project_payment_installments' AND target_id = :id AND resolved_at IS NULL"""),
                     {"id": inst_id})
    if before:
        _audit_inst(user, "crew_payment.delete", inst_id, before)
    return {"ok": True}
