"""Shared "Assignment & schedule" panel (frontend/src/utils/schedule-panel.js),
2026-12-08 owner review. Two read-only helpers the panel needs; everything it
edits goes through the existing endpoints (packages, payments, invoices,
expenses, offers), so nothing here calculates money.

  GET /api/schedule-panel/{eid}/facts    est. profit and margin: the SAME numbers
      the Projects Dashboard shows (pm/routes._pfs_row + _contract_block:
      project_financial_summary estimate_line_amt - estimate_cost_amt).
      12/9: also "receipts": the PM/crew receipts not yet matched to a
      QuickBooks line (receipts.qbo_line_id IS NULL), so the Expenses tab can
      file them under their expense type next to what QuickBooks has.
  GET /api/schedule-panel/{eid}/history  this project's edit history: audit_log
      rows about the project, its offers, invoice milestones, crew schedules and
      payments, plus the date-range history (project_schedule_item_history).
      Open to every signed-in user (owner 12/8: editing is open for now, the
      edit log is the safety net).
"""
import json

from fastapi import APIRouter, Depends
from sqlalchemy import text

from app.auth import get_current_user
from app.db import engine

router = APIRouter(prefix="/api/schedule-panel", tags=["schedule-panel"])


@router.get("/{eid}/facts")
def facts(eid: str, user=Depends(get_current_user)):
    from app.pm.routes import _pfs_row, _contract_block
    with engine.connect() as conn:
        pfs = _pfs_row(conn, eid)
        iid = conn.execute(text("SELECT id FROM qbo_customers WHERE qbo_id = :e LIMIT 1"), {"e": eid}).scalar()
        receipts = _receipts(conn, eid)
    if pfs is None:
        return {"internal_id": iid, "est_profit": None, "est_margin_pct": None, "project_value": None, "receipts": receipts}
    blk = _contract_block(pfs, {"summary": {"total": 0}, "invoiced_qbo": None})
    return {"internal_id": iid, "est_profit": blk["est_profit"], "est_margin_pct": blk["est_margin_pct"],
            "project_value": blk["project_value"], "estimate_cost_amt": blk["estimate_cost_amt"], "receipts": receipts}


# receipts.category -> the expense plan's types (billing/routes.py categories)
_RECEIPT_TYPE = {"travel": "Travel", "materials": "Materials", "propane_fuel": "Propane", "other": "Other"}


def _receipts(conn, eid):
    try:
        rows = conn.execute(text("""
            SELECT id, amount, category, vendor, receipt_date, status, charged_back
            FROM receipts WHERE project_qbo_id = :e AND qbo_line_id IS NULL
            ORDER BY receipt_date, id"""), {"e": eid}).mappings().all()
    except Exception:
        return []
    return [{"id": r["id"], "amount": float(r["amount"] or 0), "type": _RECEIPT_TYPE.get(r["category"], "Other"),
             "vendor": r["vendor"], "date": str(r["receipt_date"]) if r["receipt_date"] else None,
             "status": r["status"], "charged_back": bool(r["charged_back"])} for r in rows]


def _ids(conn, sql, eid):
    return [str(r[0]) for r in conn.execute(text(sql), {"e": eid})]


@router.get("/{eid}/history")
def history(eid: str, limit: int = 200, user=Depends(get_current_user)):
    limit = max(1, min(int(limit or 200), 500))
    with engine.connect() as conn:
        offers = _ids(conn, "SELECT id FROM work_offers WHERE entity_id = :e", eid)
        mss = _ids(conn, """SELECT m.id FROM project_invoice_milestones m
                            JOIN project_invoice_schedules s ON s.id = m.schedule_id WHERE s.entity_id = :e""", eid)
        pss = _ids(conn, "SELECT id FROM project_payment_schedules WHERE entity_id = :e", eid)
        insts = _ids(conn, """SELECT i.id FROM project_payment_installments i
                              JOIN project_payment_schedules s ON s.id = i.schedule_id WHERE s.entity_id = :e""", eid)
        conds = ["(target_type = 'project' AND target_id = :e)",
                 "(target_type = 'work_offer' AND target_label = :e)"]
        params = {"e": eid, "lim": limit}

        def _in(tt, ids, key):
            if not ids:
                return
            names = []
            for i, v in enumerate(ids[:2000]):
                params[f"{key}{i}"] = v
                names.append(f":{key}{i}")
            types = "','".join(tt)
            conds.append(f"(target_type IN ('{types}') AND target_id IN ({','.join(names)}))")
        _in(["work_offer"], offers, "o")
        _in(["invoice_milestone"], mss, "m")
        _in(["payment_schedule", "crew_schedule"], pss, "s")
        _in(["crew_installment"], insts, "i")
        rows = conn.execute(text(f"""SELECT id, actor_email, action, target_type, target_id, target_label, detail, created_at
                                     FROM audit_log WHERE {' OR '.join(conds)} ORDER BY id DESC LIMIT :lim"""), params).mappings().all()
        out = []
        for r in rows:
            try:
                det = json.loads(r["detail"]) if r["detail"] else None
            except Exception:
                det = r["detail"]
            out.append({"at": r["created_at"], "who": r["actor_email"], "action": r["action"],
                        "what": r["target_type"], "target": r["target_id"], "label": r["target_label"],
                        "detail": det, "source": "audit"})
        # date ranges (assignment editor): who moved which dates
        for r in conn.execute(text("""
                SELECT h.changed_at, h.action, h.changes, h.schedule_item_id, u.email
                FROM project_schedule_item_history h
                JOIN project_schedule_items si ON si.id = h.schedule_item_id
                JOIN qbo_customers q ON q.id = si.project_id
                LEFT JOIN users u ON u.id = h.changed_by_user_id
                WHERE q.qbo_id = :e ORDER BY h.id DESC LIMIT :lim"""), {"e": eid, "lim": limit}).mappings():
            try:
                ch = json.loads(r["changes"]) if isinstance(r["changes"], str) else r["changes"]
            except Exception:
                ch = r["changes"]
            out.append({"at": r["changed_at"], "who": r["email"], "action": f"dates.{r['action']}",
                        "what": "date_range", "target": str(r["schedule_item_id"]), "label": None,
                        "detail": {"changes": ch}, "source": "dates"})
    out.sort(key=lambda x: str(x["at"] or ""), reverse=True)
    return {"entity_id": eid, "rows": out[:limit]}
