"""Crew pay lines + per-crew offers for Project Setup's Crew pay step (12/11).

See crewlines/service.py for the model. Gated like billing (page.customers);
every write records an audit row and refreshes the Contractor Payments snapshot.
"""
import json
from datetime import datetime, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import text

from app.audit import record_audit
from app.auth import get_current_user
from app.crewpay.service import refresh_after_write
from app.db import engine
from app.permissions import has_capability, PAGE_CUSTOMERS
from app.crewlines import service as S

router = APIRouter(prefix="/api/crew-lines", tags=["crew-lines"], dependencies=[Depends(refresh_after_write)])


def _require(user):
    if not has_capability(user, PAGE_CUSTOMERS):
        raise HTTPException(status_code=403, detail="Insufficient permissions")


def _bad(msg, code=400):
    raise HTTPException(status_code=code, detail=msg)


def _est(conn, eid, key):
    try:
        return S.find_estimate(conn, eid, key)
    except ValueError as exc:
        _bad(str(exc), 404)


def _touch_forecast():
    try:
        from app.cashflow.schedule_forecast import touch_dirty
        touch_dirty()
    except Exception:  # noqa: BLE001
        pass


# ── read ──────────────────────────────────────────────────────────────────────

@router.get("/project/{eid}")
def get_bundle(eid: str, user=Depends(get_current_user)):
    _require(user)
    with engine.connect() as conn:
        if not conn.execute(text("SELECT 1 FROM qbo_customers WHERE qbo_id = :e AND is_project = 1"), {"e": eid}).scalar():
            _bad("Project not found", 404)
        return S.bundle(conn, eid)


# ── lines ─────────────────────────────────────────────────────────────────────

class LineIn(BaseModel):
    crew_id: Optional[int] = None
    schedule_item_id: Optional[int] = None
    pay_date: Optional[str] = None
    send_invoice_date: Optional[str] = None
    labor: Optional[float] = None
    housing: Optional[float] = None
    note: Optional[str] = None
    status: Optional[str] = None          # pending | paid (a payment made outside QuickBooks' match)
    unlock: Optional[bool] = None         # 12/11 Ashley: change a paid / QuickBooks-matched line on purpose
    # 12/16 (#61): "daily" = labor is day_rate x est_days (the app computes it; labor is ignored)
    pay_basis: Optional[str] = None       # lump | daily
    day_rate: Optional[float] = None
    est_days: Optional[float] = None


def _daily_labor(basis, rate, days, fallback_labor):
    """(pay_basis, day_rate, est_days, labor) for a line. A daily line needs its
    rate; with no days yet, the days come from the labor it had (rate x days ~ labor)."""
    if basis != "daily":
        return None, None, None, fallback_labor
    if rate is None or float(rate) <= 0:
        _bad("A daily-rate line needs its day rate")
    rate = round(float(rate), 2)
    if days is None:
        days = round((fallback_labor or 0) / rate * 2) / 2
    days = round(float(days), 2)
    return "daily", rate, days, round(rate * days, 2)


def _check_line(conn, eid, body, idx):
    if body.crew_id is not None and body.crew_id and not S.company_of(conn, body.crew_id, idx):
        _bad("Unknown crew")
    for f in ("labor", "housing"):
        v = getattr(body, f)
        if v is not None and v < 0:
            _bad(f"{f.capitalize()} can't be negative")
    if body.status is not None and body.status not in ("pending", "paid"):
        _bad("status must be pending or paid")
    if body.pay_basis is not None and body.pay_basis not in ("lump", "daily"):
        _bad("pay_basis must be lump or daily")
    for f, lbl in (("day_rate", "The day rate"), ("est_days", "The estimated days")):
        v = getattr(body, f)
        if v is not None and v < 0:
            _bad(f"{lbl} can't be negative")
    if body.schedule_item_id:
        ok = conn.execute(text("""SELECT 1 FROM project_schedule_items psi JOIN projects pr ON pr.id = psi.project_id
                                  JOIN qbo_customers qc ON qc.id = pr.qbo_customer_id
                                  WHERE psi.id = :i AND qc.qbo_id = :e"""), {"i": body.schedule_item_id, "e": eid}).scalar()
        if not ok:
            _bad("That date range isn't on this job")


def _inst(conn, lid, eid, key):
    r = conn.execute(text("""SELECT i.*, s.entity_id, s.estimate_qbo_id, s.invoice_lead_days FROM project_payment_installments i
                             JOIN project_payment_schedules s ON s.id = i.schedule_id WHERE i.id = :i"""), {"i": lid}).mappings().first()
    if not r or str(r["entity_id"]) != str(eid) or str(r["estimate_qbo_id"]) != str(key):
        _bad("Line not found", 404)
    return dict(r)


def _plan_rows_save(conn, eid, est, rows, user, crew_default=None):
    from app.pending_plans import service as PCP
    fields = {"rows": rows}
    if crew_default is not None:
        fields["crew_id"] = crew_default
    try:
        return PCP.save(conn, eid, estimate_qbo_id=est["estimate_qbo_id"], co_id=est.get("co_id"),
                        fields=fields, user_id=user.get("id"))
    except ValueError as exc:
        _bad(str(exc))


def _row_out(r):
    return {k: (str(v) if hasattr(v, "isoformat") else (float(v) if hasattr(v, "as_tuple") else v)) for k, v in r.items()}


@router.post("/project/{eid}/estimate/{key}/lines")
def add_line(eid: str, key: str, body: LineIn, user=Depends(get_current_user)):
    _require(user)
    with engine.begin() as conn:
        idx = S.crew_index(conn)
        est = _est(conn, eid, key)
        _check_line(conn, eid, body, idx)
        crew = S.company_of(conn, body.crew_id, idx) if body.crew_id else None
        labor, hz = round(body.labor or 0, 2), round(body.housing or 0, 2)
        basis, rate, days, labor = _daily_labor(body.pay_basis, body.day_rate, body.est_days, labor)
        lead = 7
        pd = S._d(body.pay_date)
        inv = S._d(body.send_invoice_date) or (pd - timedelta(days=lead) if pd else None)
        if est["status"] == "accepted":
            sid = S.ensure_schedule(conn, eid, est, crew)
            lead = int(conn.execute(text("SELECT invoice_lead_days FROM project_payment_schedules WHERE id = :s"), {"s": sid}).scalar() or 7)
            inv = S._d(body.send_invoice_date) or (pd - timedelta(days=lead) if pd else None)
            seq = conn.execute(text("SELECT COALESCE(MAX(seq), 0) + 1 FROM project_payment_installments WHERE schedule_id = :s"),
                               {"s": sid}).scalar()
            lid = conn.execute(text("""
                INSERT INTO project_payment_installments (schedule_id, crew_id, schedule_item_id, seq, pay_date, amount, housing,
                    housing_edited, send_invoice_date, status, note, edited, amount_edited, pay_basis, day_rate, est_days)
                VALUES (:s, :c, :si, :seq, :pd, :amt, :h, :he, :inv, :st, :nt, 1, 1, :pb, :dr, :dd)"""),
                {"s": sid, "c": crew, "si": body.schedule_item_id, "seq": seq, "pd": pd, "amt": round(labor + hz, 2),
                 "h": hz or None, "he": 1 if hz else 0, "inv": inv, "st": body.status or "pending",
                 "nt": (body.note or "").strip()[:255] or None, "pb": basis, "dr": rate, "dd": days}).lastrowid
            if hz:
                S.sync_housing(conn, sid)
            detail = {"entity_id": eid, "estimate": est["doc_number"], "schedule_id": sid, "crew_id": crew,
                      "pay_date": S._iso(pd), "labor": labor, "housing": hz, "note": body.note,
                      "pay_basis": basis or "lump", "day_rate": rate, "est_days": days}
            target = ("crew_payment", lid)
            new_id = lid
        else:
            p = S.plan_for(conn, eid, est)
            rows = list((p or {}).get("rows") or [])
            rows.append({"crew_id": crew, "schedule_item_id": body.schedule_item_id, "pay_date": S._iso(pd),
                         "send_invoice_date": S._iso(inv), "amount": round(labor + hz, 2), "housing": hz,
                         "note": (body.note or "")[:255], "pay_basis": basis, "day_rate": rate, "est_days": days})
            pid = _plan_rows_save(conn, eid, est, rows, user, crew_default=(None if (p and p.get("crew_id")) else crew))
            detail = {"entity_id": eid, "estimate": est["doc_number"], "plan_id": pid, "crew_id": crew,
                      "pay_date": S._iso(pd), "labor": labor, "housing": hz, "pending": True}
            target = ("pending_co_plan", pid)
            new_id = f"r{len(rows) - 1}"
    record_audit(user, "crew_line.add", target[0], target[1], f"{est['doc_number'] or key}", detail)
    _touch_forecast()
    return {"ok": True, "id": new_id}


@router.patch("/project/{eid}/estimate/{key}/lines/{lid}")
def edit_line(eid: str, key: str, lid: str, body: LineIn, user=Depends(get_current_user)):
    _require(user)
    given = set(body.model_fields_set) - {"unlock"}
    unlocked = bool(body.unlock)
    with engine.begin() as conn:
        idx = S.crew_index(conn)
        est = _est(conn, eid, key)
        _check_line(conn, eid, body, idx)
        if est["status"] == "accepted":
            if not lid.isdigit():
                _bad("Line not found", 404)
            before = _inst(conn, int(lid), eid, est["estimate_qbo_id"])
            if not unlocked and before["qbo_txn_id"] and set(given) - {"note"}:
                _bad("This line is matched to a QuickBooks bill: unlock it to change more than its note.")
            if not unlocked and before["status"] == "paid" and set(given) - {"note", "status"}:
                _bad("A paid line keeps its amount, crew and date: unlock it to change them.")
            sets, p = [], {"i": int(lid)}
            if "crew_id" in given:
                sets.append("crew_id = :c"); p["c"] = S.company_of(conn, body.crew_id, idx) if body.crew_id else None
            if "schedule_item_id" in given:
                sets.append("schedule_item_id = :si"); p["si"] = body.schedule_item_id
            if "pay_date" in given:
                pd = S._d(body.pay_date)
                sets.append("pay_date = :pd"); p["pd"] = pd
                lead = int(before["invoice_lead_days"] or 7)
                was_pay, was_inv = S._d(before["pay_date"]), S._d(before["send_invoice_date"])
                if "send_invoice_date" not in given and pd and (was_inv is None or (was_pay and was_inv == was_pay - timedelta(days=lead))):
                    sets.append("send_invoice_date = :inv"); p["inv"] = pd - timedelta(days=lead)
            if "send_invoice_date" in given:
                sets.append("send_invoice_date = :inv"); p["inv"] = S._d(body.send_invoice_date)
            old_hz = round(float(before["housing"] or 0), 2)
            old_lab = round(float(before["amount"] or 0) - old_hz, 2)
            lab = round(body.labor, 2) if "labor" in given and body.labor is not None else old_lab
            hz = (round(body.housing or 0, 2)) if "housing" in given else old_hz
            # 12/16 (#61): a daily-rate line's labor is rate x days
            dgiven = bool(given & {"pay_basis", "day_rate", "est_days"})
            basis0 = "daily" if before.get("pay_basis") == "daily" else None
            basis = ("daily" if body.pay_basis == "daily" else None) if "pay_basis" in given else basis0
            if basis == "daily":
                _b, rate, days, lab = _daily_labor(
                    "daily", body.day_rate if "day_rate" in given else before.get("day_rate"),
                    body.est_days if "est_days" in given else (before.get("est_days") if basis0 else None), old_lab)
            else:
                rate = days = None
            if dgiven:
                sets += ["pay_basis = :pb", "day_rate = :dr", "est_days = :dd"]
                p.update(pb=basis, dr=rate, dd=days)
            if "labor" in given or "housing" in given or (dgiven and basis == "daily"):
                sets += ["amount = :amt", "amount_edited = 1"]; p["amt"] = round(lab + hz, 2)
            if "housing" in given:
                sets += ["housing = :h", "housing_edited = 1"]; p["h"] = hz or None
            if "note" in given:
                sets.append("note = :nt"); p["nt"] = (body.note or "").strip()[:255] or None
            if "status" in given and body.status:
                sets.append("status = :st"); p["st"] = body.status
            if not sets:
                return {"ok": True}
            sets.append("edited = 1")
            conn.execute(text(f"UPDATE project_payment_installments SET {', '.join(sets)} WHERE id = :i"), p)
            if "housing" in given:
                S.sync_housing(conn, before["schedule_id"])
            # a line from the Drive Payment Schedule: the change is kept + listed on Data Review (0088)
            try:
                from app.payments.routes import _sheet_row, _ov_ctx
                from app.gsync import overrides as OV
                old = _sheet_row(conn, int(lid))
                if old:
                    for f, k in (("pay_date", "pd"), ("send_invoice_date", "inv"), ("amount", "amt")):
                        if k in p:
                            OV.record(conn, OV.PAYMENT, "project_payment_installments", int(lid), f, p[k], old[f],
                                      user_email=user.get("email"), **_ov_ctx(old))
            except Exception:  # noqa: BLE001 — the edit stands
                pass
            after = dict(conn.execute(text("SELECT * FROM project_payment_installments WHERE id = :i"), {"i": int(lid)}).mappings().first())
            detail = {"entity_id": eid, "estimate": est["doc_number"], "schedule_id": before["schedule_id"],
                      "before": _row_out({k: before[k] for k in after}), "after": _row_out(after)}
            if unlocked:
                detail["unlocked"] = True
                detail["was_locked"] = bool(before["status"] == "paid" or before["qbo_txn_id"] or before.get("sheet_paid"))
            target = ("crew_payment", int(lid))
        else:
            p0 = S.plan_for(conn, eid, est)
            rows = list((p0 or {}).get("rows") or [])
            k = int(lid[1:]) if lid.startswith("r") and lid[1:].isdigit() else -1
            if not (0 <= k < len(rows)):
                _bad("Line not found", 404)
            r = dict(rows[k]); before = dict(r)
            if "crew_id" in given:
                r["crew_id"] = S.company_of(conn, body.crew_id, idx) if body.crew_id else None
            if "schedule_item_id" in given:
                r["schedule_item_id"] = body.schedule_item_id
            if "pay_date" in given:
                r["pay_date"] = S._iso(body.pay_date)
                if "send_invoice_date" not in given and r["pay_date"]:
                    r["send_invoice_date"] = (S._d(r["pay_date"]) - timedelta(days=int(p0.get("invoice_lead_days") or 7))).isoformat()
            if "send_invoice_date" in given:
                r["send_invoice_date"] = S._iso(body.send_invoice_date)
            old_hz = round(float(r.get("housing") or 0), 2)
            old_lab = round(float(r.get("amount") or 0) - old_hz, 2)
            lab = round(body.labor, 2) if "labor" in given and body.labor is not None else old_lab
            hz = round(body.housing or 0, 2) if "housing" in given else old_hz
            basis0 = "daily" if r.get("pay_basis") == "daily" else None
            basis = ("daily" if body.pay_basis == "daily" else None) if "pay_basis" in given else basis0
            if basis == "daily":
                _b, rate, days, lab = _daily_labor(
                    "daily", body.day_rate if "day_rate" in given else r.get("day_rate"),
                    body.est_days if "est_days" in given else (r.get("est_days") if basis0 else None), old_lab)
            else:
                rate = days = None
            r["pay_basis"], r["day_rate"], r["est_days"] = basis, rate, days
            r["amount"], r["housing"] = round(lab + hz, 2), hz
            if "note" in given:
                r["note"] = (body.note or "")[:255]
            rows[k] = r
            pid = _plan_rows_save(conn, eid, est, rows, user)
            detail = {"entity_id": eid, "estimate": est["doc_number"], "plan_id": pid, "row": k, "before": before,
                      "after": r, "pending": True}
            target = ("pending_co_plan", pid)
    record_audit(user, "crew_line.unlocked_update" if unlocked and est["status"] == "accepted" else "crew_line.update",
                 target[0], target[1], f"{est['doc_number'] or key}", detail)
    _touch_forecast()
    return {"ok": True}


@router.delete("/project/{eid}/estimate/{key}/lines/{lid}")
def delete_line(eid: str, key: str, lid: str, user=Depends(get_current_user)):
    _require(user)
    with engine.begin() as conn:
        est = _est(conn, eid, key)
        if est["status"] == "accepted":
            if not lid.isdigit():
                _bad("Line not found", 404)
            before = _inst(conn, int(lid), eid, est["estimate_qbo_id"])
            if before["status"] == "paid" or before["qbo_txn_id"]:
                _bad("A paid line stays: it's what the crew was paid.")
            if S.paid_map(conn, eid).get(int(lid), 0.0) > S.EPS:
                _bad("The crew's QuickBooks bills already cover this line: change its amount instead of deleting it.")
            conn.execute(text("DELETE FROM project_payment_installments WHERE id = :i"), {"i": int(lid)})
            conn.execute(text("""UPDATE app_overrides SET resolved_at = NOW(), resolved_how = 'row_deleted'
                                 WHERE target_table = 'project_payment_installments' AND target_id = :id AND resolved_at IS NULL"""),
                         {"id": int(lid)})
            if before["housing"]:
                S.sync_housing(conn, before["schedule_id"])
            detail = {"entity_id": eid, "estimate": est["doc_number"], "schedule_id": before["schedule_id"], "line": _row_out(before)}
            target = ("crew_payment", int(lid))
        else:
            p0 = S.plan_for(conn, eid, est)
            rows = list((p0 or {}).get("rows") or [])
            k = int(lid[1:]) if lid.startswith("r") and lid[1:].isdigit() else -1
            if not (0 <= k < len(rows)):
                _bad("Line not found", 404)
            gone = rows.pop(k)
            pid = _plan_rows_save(conn, eid, est, rows, user)
            detail = {"entity_id": eid, "estimate": est["doc_number"], "plan_id": pid, "line": gone, "pending": True}
            target = ("pending_co_plan", pid)
    record_audit(user, "crew_line.delete", target[0], target[1], f"{est['doc_number'] or key}", detail)
    _touch_forecast()
    return {"ok": True}


class FillIn(BaseModel):
    schedule_item_id: Optional[int] = None     # only this date range (its lines are replaced)


@router.post("/project/{eid}/estimate/{key}/fill")
def fill(eid: str, key: str, body: Optional[FillIn] = None, user=Depends(get_current_user)):
    """Lines from the crews on the estimate's date ranges, one per crew per range
    per payday, the estimate's contract labor split by days on site. Open lines
    are replaced; paid lines stay and only the labor left is spread over the days
    paid after them. Housing on the removed lines goes back on the same crew's new
    lines (in proportion), so the Lodging budget doesn't move."""
    _require(user)
    body = body or FillIn()
    with engine.begin() as conn:
        idx = S.crew_index(conn)
        est = _est(conn, eid, key)
        if est["contract_labor"] <= S.EPS and est["status"] == "accepted":
            _bad("This estimate has no contract labor: no crew pay is needed.")
        one = None
        if body.schedule_item_id:
            one = next((r for r in S.est_ranges(conn, eid, est)[1] if r["id"] == body.schedule_item_id), None)
            if not one:
                _bad("That date range isn't this estimate's")
        if est["status"] == "accepted":
            sid = S.ensure_schedule(conn, eid, est)
            lead = int(conn.execute(text("SELECT invoice_lead_days FROM project_payment_schedules WHERE id = :s"), {"s": sid}).scalar() or 7)
            cur = S.lines_of(conn, [sid], idx).get(sid, [])
            paid = S.paid_map(conn, eid)
            for x in cur:     # a line QuickBooks already paid (even in part) stays
                x["locked"] = x["locked"] or paid.get(x["id"], 0.0) > S.EPS
            scope = [x for x in cur if (one is None or x["schedule_item_id"] == one["id"])]
            kept = [x for x in cur if x["locked"] or x not in scope]
            gone = [x for x in scope if not x["locked"]]
            last_paid = max((S._d(x["pay_date"]) for x in kept if x["locked"] and x["pay_date"]), default=None)
            if one is None:
                labor = round(est["contract_labor"] - sum(x["labor"] for x in kept), 2)
            else:
                labor = round(sum(x["labor"] for x in gone), 2) or round(
                    est["contract_labor"] - sum(x["labor"] for x in kept), 2)
            hz_by = {}
            for x in gone:
                hz_by[x["crew_id"]] = round(hz_by.get(x["crew_id"], 0.0) + x["housing"], 2)
            try:
                new = S.build_fill(conn, eid, est, max(labor, 0.0), keep_after=last_paid if one is None else None, lead=lead,
                                   fallback_crew=est.get("header_crew_id"), one_range=one)
            except ValueError as exc:
                _bad(str(exc))
            for x in gone:
                conn.execute(text("DELETE FROM project_payment_installments WHERE id = :i"), {"i": x["id"]})
                conn.execute(text("""UPDATE app_overrides SET resolved_at = NOW(), resolved_how = 'row_deleted'
                                     WHERE target_table = 'project_payment_installments' AND target_id = :id AND resolved_at IS NULL"""),
                             {"id": x["id"]})
            _spread_housing(new, hz_by)
            seq = conn.execute(text("SELECT COALESCE(MAX(seq), 0) FROM project_payment_installments WHERE schedule_id = :s"),
                               {"s": sid}).scalar() or 0
            for k, n in enumerate(new, 1):
                hz = n.get("housing") or 0.0
                conn.execute(text("""
                    INSERT INTO project_payment_installments (schedule_id, crew_id, schedule_item_id, seq, pay_date, amount, housing,
                        housing_edited, send_invoice_date, status, note, edited, amount_edited)
                    VALUES (:s, :c, :si, :seq, :pd, :amt, :h, :he, :inv, 'pending', :nt, 1, 1)"""),
                    {"s": sid, "c": n["crew_id"], "si": n["schedule_item_id"], "seq": seq + k, "pd": n["pay_date"],
                     "amt": round(n["labor"] + hz, 2), "h": hz or None, "he": 1 if hz else 0,
                     "inv": n["send_invoice_date"], "nt": n["note"]})
            conn.execute(text("""UPDATE project_payment_schedules SET contract_labor = :cl, sum_ok_total = NULL, sum_ok_by = NULL,
                                 dates_confirmed = 1 WHERE id = :s"""), {"cl": est["contract_labor"], "s": sid})
            S.sync_housing(conn, sid)
            detail = {"entity_id": eid, "estimate": est["doc_number"], "schedule_id": sid, "removed": len(gone),
                      "kept": len(kept), "added": len(new), "labor": labor,
                      "range": one["id"] if one else None,
                      "lines": [{k2: n[k2] for k2 in ("crew_id", "pay_date", "labor", "note")} for n in new]}
            target = ("crew_schedule", sid)
        else:
            from app.pending_plans import service as PCP
            p0 = S.plan_for(conn, eid, est)
            rs = S.est_ranges(conn, eid, est)[1]
            dated = [r for r in rs if r["start"] and r["end"]]
            if one is None and not dated and p0 and p0.get("start_date") and p0.get("end_date"):
                one = {"id": None, "start": S._iso(p0["start_date"]), "end": S._iso(p0["end_date"]), "non_working": None,
                       "crews": []}
            labor = float((p0 or {}).get("contract_labor") or est["contract_labor"] or 0)
            if labor <= S.EPS:
                _bad("Type the contract labor first: this change order has none")
            lead = int((p0 or {}).get("invoice_lead_days") or 7)
            try:
                new = S.build_fill(conn, eid, est, labor, lead=lead, fallback_crew=(p0 or {}).get("crew_id"), one_range=one)
            except ValueError as exc:
                _bad(str(exc).replace("this estimate's dates", "the change order's tentative dates (or put it in a dated package)"))
            old_rows = list((p0 or {}).get("rows") or [])
            hz_by = {}
            for r in old_rows:
                c = S.company_of(conn, r.get("crew_id") or (p0 or {}).get("crew_id"), idx)
                hz_by[c] = round(hz_by.get(c, 0.0) + float(r.get("housing") or 0), 2)
            _spread_housing(new, hz_by)
            rows = [{"crew_id": n["crew_id"], "schedule_item_id": n["schedule_item_id"], "pay_date": n["pay_date"],
                     "send_invoice_date": n["send_invoice_date"], "amount": round(n["labor"] + (n.get("housing") or 0), 2),
                     "housing": n.get("housing") or 0.0, "note": n["note"]} for n in new]
            first_crew = next((n["crew_id"] for n in new if n["crew_id"]), None)
            pid = _plan_rows_save(conn, eid, est, rows, user, crew_default=first_crew if not (p0 or {}).get("crew_id") else None)
            detail = {"entity_id": eid, "estimate": est["doc_number"], "plan_id": pid, "added": len(rows), "labor": labor,
                      "pending": True}
            target = ("pending_co_plan", pid)
    record_audit(user, "crew_lines.fill", target[0], target[1], f"{est['doc_number'] or key}", detail)
    _touch_forecast()
    return {"ok": True, "added": detail.get("added", 0)}


def _spread_housing(new, hz_by):
    """Housing removed with a crew's open lines goes back on its new lines, in
    proportion to their labor (the last one takes the cents)."""
    for cid, h in hz_by.items():
        if h <= S.EPS:
            continue
        mine = [n for n in new if n["crew_id"] == cid] or new[-1:]
        if not mine:
            continue
        tot = sum(n["labor"] for n in mine) or len(mine)
        acc = 0.0
        for k, n in enumerate(mine):
            share = round(h * ((n["labor"] or 1) / tot), 2) if k < len(mine) - 1 else round(h - acc, 2)
            acc = round(acc + share, 2)
            n["housing"] = round((n.get("housing") or 0) + share, 2)


@router.post("/project/{eid}/estimate/{key}/clear")
def clear(eid: str, key: str, user=Depends(get_current_user)):
    """Remove every open line of the estimate (lines paid in QuickBooks, or marked
    paid, stay)."""
    _require(user)
    with engine.begin() as conn:
        idx = S.crew_index(conn)
        est = _est(conn, eid, key)
        if est["status"] == "accepted":
            sid = conn.execute(text("SELECT id FROM project_payment_schedules WHERE entity_id = :e AND estimate_qbo_id = :q"),
                               {"e": eid, "q": est["estimate_qbo_id"]}).scalar()
            if not sid:
                return {"ok": True, "removed": 0}
            cur = S.lines_of(conn, [sid], idx).get(sid, [])
            paid = S.paid_map(conn, eid)
            gone = [x for x in cur if not x["locked"] and paid.get(x["id"], 0.0) <= S.EPS]
            for x in gone:
                conn.execute(text("DELETE FROM project_payment_installments WHERE id = :i"), {"i": x["id"]})
                conn.execute(text("""UPDATE app_overrides SET resolved_at = NOW(), resolved_how = 'row_deleted'
                                     WHERE target_table = 'project_payment_installments' AND target_id = :id AND resolved_at IS NULL"""),
                             {"id": x["id"]})
            conn.execute(text("UPDATE project_payment_installments SET edited = 1 WHERE schedule_id = :s"), {"s": sid})
            conn.execute(text("UPDATE project_payment_schedules SET sum_ok_total = NULL, sum_ok_by = NULL WHERE id = :s"), {"s": sid})
            S.sync_housing(conn, sid)
            detail = {"entity_id": eid, "estimate": est["doc_number"], "schedule_id": sid, "removed": len(gone),
                      "lines": [{"crew_id": x["crew_id"], "pay_date": x["pay_date"], "amount": x["amount"], "note": x["note"]} for x in gone]}
            target = ("crew_schedule", sid)
        else:
            p0 = S.plan_for(conn, eid, est)
            if not p0:
                return {"ok": True, "removed": 0}
            gone = list(p0.get("rows") or [])
            pid = _plan_rows_save(conn, eid, est, [], user)
            detail = {"entity_id": eid, "estimate": est["doc_number"], "plan_id": pid, "removed": len(gone), "lines": gone,
                      "pending": True}
            target = ("pending_co_plan", pid)
    record_audit(user, "crew_lines.clear", target[0], target[1], f"{est['doc_number'] or key}", detail)
    _touch_forecast()
    return {"ok": True, "removed": detail["removed"]}


# ── offers per crew ───────────────────────────────────────────────────────────

def _crew_lines(conn, eid, est, company, idx):
    """(lines of this crew on the estimate, plan or None)."""
    if est["status"] == "accepted":
        sid = conn.execute(text("SELECT id FROM project_payment_schedules WHERE entity_id = :e AND estimate_qbo_id = :q"),
                           {"e": eid, "q": est["estimate_qbo_id"]}).scalar()
        lines = S.lines_of(conn, [sid], idx).get(sid, []) if sid else []
        return [x for x in lines if x["crew_id"] == company], None
    p = S.plan_for(conn, eid, est)
    return ([x for x in S.plan_lines(p, idx) if x["crew_id"] == company] if p else []), p


def _draft(conn, eid, est, company, idx):
    from app.billing.routes import _offer_scopes, _daily_rate_labor
    from app.pending_plans import service as PCP
    lines, plan = _crew_lines(conn, eid, est, company, idx)
    labor = round(sum(x["labor"] for x in lines), 2)
    housing = round(sum(x["housing"] for x in lines), 2)
    daily = None
    if est["estimate_qbo_id"]:
        try:
            daily = _daily_rate_labor(conn, eid).get(str(est["estimate_qbo_id"]))
        except Exception:  # noqa: BLE001
            daily = None
    scope, more = None, set()   # 12/15 (#53): more = the scope took "continued" lines
    if est["estimate_qbo_id"]:
        try:
            scope = _offer_scopes(conn, eid, more).get(str(est["estimate_qbo_id"]))
        except Exception:  # noqa: BLE001
            scope = None
    rng = {r["id"]: r for r in S.est_ranges(conn, eid, est)[1]}
    mine = [rng[x["schedule_item_id"]] for x in lines if x["schedule_item_id"] in rng]
    if not mine:
        mine = [r for r in rng.values() if any(c["company_id"] == company for c in r["crews"])]
    start = min((r["start"] for r in mine if r["start"]), default=None)
    end = max((r["end"] for r in mine if r["end"]), default=None)
    if plan and not start:
        start, end = S._iso(plan.get("start_date")), S._iso(plan.get("end_date"))
    rate = daily["rate"] if daily else None
    # 12/16 (#61): the crew's own daily-rate lines name the rate and days
    l_rate, l_days = S.crew_daily(lines)
    c = conn.execute(text("SELECT name, boss_name, email FROM work_crews WHERE id = :c"), {"c": company}).mappings().first() or {}
    proj = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :e"), {"e": eid}).scalar()
    return {
        "project": proj, "estimate_key": est["key"], "doc_number": est["doc_number"], "status": est["status"],
        "conditional": est["status"] != "accepted", "plan_id": plan["id"] if plan else None,
        "offer_key": (str(est["estimate_qbo_id"]) if est["estimate_qbo_id"] else (PCP.offer_key(plan) if plan else f"co:{est.get('co_id')}")),
        "crew_id": company, "crew": {"company": c.get("name"), "name": c.get("boss_name") or c.get("name"), "email": c.get("email")},
        "lines": lines, "labor": labor, "housing": housing, "total": round(labor + housing, 2),
        "pay_basis": "daily" if (l_rate or daily) else "lump", "day_rate": l_rate or rate,
        "est_days": l_days if l_rate else ((round(labor / rate * 2) / 2) if rate else None),
        "daily_from_lines": bool(l_rate),
        # labor on the crew's lump-sum lines (paid on top of the daily part)
        "lump_labor": round(sum(x["labor"] for x in lines if x.get("pay_basis") != "daily"), 2) if l_rate else 0.0,
        "scope": scope, "scope_continued": bool(est["estimate_qbo_id"]) and str(est["estimate_qbo_id"]) in more,
        "start": start, "end": end,
    }


@router.get("/project/{eid}/estimate/{key}/crew/{crew_id}/offer-draft")
def offer_draft(eid: str, key: str, crew_id: int, user=Depends(get_current_user)):
    """What an offer to this crew on this estimate would say: its lines, labor,
    housing, dates, scope, a daily rate when the estimate is a daily-rate one,
    and the crew's email for the To line."""
    _require(user)
    with engine.connect() as conn:
        idx = S.crew_index(conn)
        est = _est(conn, eid, key)
        company = S.company_of(conn, crew_id, idx)
        if not company:
            _bad("Unknown crew")
        return _draft(conn, eid, est, company, idx)


class OfferIn(BaseModel):
    pay_basis: Optional[str] = None       # lump | daily
    day_rate: Optional[float] = None
    est_days: Optional[float] = None
    scope: Optional[str] = None
    script_html: Optional[str] = None
    script_text: Optional[str] = None
    to: Optional[str] = None
    subject: Optional[str] = None


@router.post("/project/{eid}/estimate/{key}/crew/{crew_id}/offer")
def send_offer(eid: str, key: str, crew_id: int, body: OfferIn, user=Depends(get_current_user)):
    """Send (or send again) this crew's offer on this estimate, built from its
    lines. A waiting offer to the same crew is replaced; an accepted one is set
    aside and the new one revises it (the crew accepts again). Other crews'
    offers on the estimate are untouched. On a pending change order the offer
    is conditional (it says the work depends on the customer approving it)."""
    _require(user)
    basis = body.pay_basis or "lump"
    if basis not in ("lump", "daily"):
        _bad("pay_basis must be lump or daily")
    with engine.begin() as conn:
        idx = S.crew_index(conn)
        est = _est(conn, eid, key)
        if est["status"] == "rejected":
            _bad("This estimate was rejected")
        company = S.company_of(conn, crew_id, idx)
        if not company:
            _bad("Unknown crew")
        d = _draft(conn, eid, est, company, idx)
        if not d["lines"]:
            _bad("Add this crew's pay lines first: the offer is sent with them.")
        if basis == "daily":
            rate = body.day_rate if body.day_rate is not None else d["day_rate"]
            days = body.est_days if body.est_days is not None else (round(d["labor"] / rate * 2) / 2 if rate else None)
            if not rate or rate <= 0 or not days or days <= 0:
                _bad("A daily-rate offer needs the day rate and the estimated days")
            labor = round(rate * days + (d.get("lump_labor") or 0), 2)
        else:
            rate = days = None
            labor = d["labor"]
        plan_id = d["plan_id"] if d["conditional"] else None
        if d["conditional"] and not plan_id:
            _bad("Plan the change order's crew pay first")
        okey = d["offer_key"]
        open_ = conn.execute(text("""
            SELECT o.id, o.status FROM work_offers o LEFT JOIN work_crews wc ON wc.id = o.crew_id
            WHERE o.entity_id = :e AND o.estimate_qbo_id <=> :q AND COALESCE(wc.parent_id, wc.id) = :c
              AND o.status IN ('sent', 'crew_accepted', 'accepted') ORDER BY o.id DESC"""),
            {"e": eid, "q": okey, "c": company}).mappings().all()
        revises = None
        for o in open_:
            if o["status"] == "sent":
                conn.execute(text("UPDATE work_offers SET status = 'withdrawn', response_note = CONCAT_WS(' · ', response_note, 'Replaced by a new offer') WHERE id = :i"),
                             {"i": o["id"]})
            else:
                conn.execute(text("""UPDATE work_offers SET status = 'withdrawn', replaced_at = NOW(), replaced_by_user_id = :u,
                                     response_note = CONCAT_WS(' · ', response_note, 'Set aside for a revised offer') WHERE id = :i"""),
                             {"u": user.get("id"), "i": o["id"]})
                revises = revises or o["id"]
        snap = [{"pay_date": x["pay_date"], "send_invoice_date": x["send_invoice_date"], "labor": x["labor"],
                 "housing": x["housing"], "note": x["note"], "schedule_item_id": x["schedule_item_id"],
                 "pay_basis": x.get("pay_basis") or "lump", "day_rate": x.get("day_rate"), "est_days": x.get("est_days")}
                for x in d["lines"]]
        oid = conn.execute(text("""
            INSERT INTO work_offers (entity_id, crew_id, labor_amount, pay_basis, day_rate, est_days, housing_amount, lines_json,
                                     scope, status, sent_at, created_by_user_id, estimate_qbo_id, script_html, script_text,
                                     emailed_to, replaces_offer_id, conditional_plan_id)
            VALUES (:e, :c, :amt, :pb, :dr, :ed, :h, :lj, :sc, 'sent', NOW(), :u, :q, :sh, :stx, :to, :rv, :cp)"""),
            {"e": eid, "c": company, "amt": labor, "pb": basis, "dr": rate, "ed": days, "h": d["housing"],
             "lj": json.dumps(snap), "sc": (body.scope or d["scope"] or None), "u": user.get("id"), "q": okey,
             "sh": body.script_html or None, "stx": body.script_text or None, "to": (body.to or "").strip()[:500] or None,
             "rv": revises, "cp": plan_id}).lastrowid
        crew_name = (idx.get(company) or {}).get("company")
    record_audit(user, "crew_offer.sent", "work_offer", oid, eid,
                 {"crew": crew_name, "estimate": okey, "labor_amount": labor, "housing": d["housing"], "pay_basis": basis,
                  "day_rate": rate, "est_days": days, "conditional_plan_id": plan_id, "replaces": revises,
                  "per_crew": True, "lines": len(snap)})
    out = {"ok": True, "id": oid, "docs": []}
    try:
        from app.offers import docs as OD
        out["docs"] = OD.save_offer_docs(eid, okey, crew_name, body.script_html, body.script_text, user.get("id"),
                                         to=body.to, subject=body.subject, plan_id=plan_id, crew_id=company)
    except Exception as exc:  # noqa: BLE001 — the offer stands; say what didn't save
        out["docs_error"] = str(exc)[:300]
    return out


class WithdrawIn(BaseModel):
    note: Optional[str] = None


@router.post("/offer/{offer_id}/withdraw")
def withdraw_offer(offer_id: int, body: Optional[WithdrawIn] = None, user=Depends(get_current_user)):
    """Withdraw a crew's offer: one waiting for an answer, one the crew accepted
    in the portal, or an accepted one (the crew stays on the job's dates; take it
    off in the Crew step if it isn't doing the work)."""
    _require(user)
    note = ((body.note if body else None) or "").strip()
    with engine.begin() as conn:
        o = conn.execute(text("SELECT entity_id, status, response_note FROM work_offers WHERE id = :i"), {"i": offer_id}).mappings().first()
        if not o or o["status"] not in ("sent", "crew_accepted", "accepted"):
            _bad("No open offer to withdraw", 404)
        msg = "Withdrawn by the office" + (" after it was accepted" if o["status"] == "accepted" else "") + (f": {note}" if note else "")
        conn.execute(text("UPDATE work_offers SET status = 'withdrawn', response_note = :n WHERE id = :i"),
                     {"n": " · ".join(x for x in [o["response_note"], msg] if x)[:1000], "i": offer_id})
    record_audit(user, "crew_offer.withdrawn", "work_offer", offer_id, o["entity_id"], {"was": o["status"], "note": note or None})
    return {"ok": True}


class AcceptIn(BaseModel):
    via: Optional[str] = None             # phone | email | text | in_person | other
    accepted_date: Optional[str] = None
    note: Optional[str] = None
    proof_document_id: Optional[int] = None


@router.post("/offer/{offer_id}/accept")
def accept_offer(offer_id: int, body: Optional[AcceptIn] = None, user=Depends(get_current_user)):
    """The office records the crew's yes (or approves a yes the crew gave in the
    portal). Only this crew's other open offers on the estimate are withdrawn."""
    _require(user)
    from app.offers import routes as OR
    body = body or AcceptIn()
    with engine.connect() as conn:
        st = conn.execute(text("SELECT status FROM work_offers WHERE id = :i"), {"i": offer_id}).scalar()
    if st == "crew_accepted":
        return OR.approve(offer_id, OR.ApproveIn(note=body.note), user=user)
    return OR.respond(offer_id, OR.OfferResponse(status="accepted", via=body.via or "other", accepted_date=body.accepted_date,
                                                 note=body.note, proof_document_id=body.proof_document_id), user=user)


# ── old % split → per-crew lines ─────────────────────────────────────────────

@router.get("/project/{eid}/estimate/{key}/split-plan")
def split_plan(eid: str, key: str, user=Depends(get_current_user)):
    """What "Convert to crew lines" would do (nothing is written)."""
    _require(user)
    with engine.connect() as conn:
        est = _est(conn, eid, key)
        if not est["estimate_qbo_id"]:
            _bad("Only a QuickBooks estimate can have a % split")
        return S.split_plan(conn, eid, est["estimate_qbo_id"])


@router.post("/project/{eid}/estimate/{key}/split-convert")
def split_convert(eid: str, key: str, user=Depends(get_current_user)):
    """Convert the estimate's % split into per-crew lines and drop the % rows."""
    _require(user)
    with engine.begin() as conn:
        est = _est(conn, eid, key)
        if not est["estimate_qbo_id"]:
            _bad("Only a QuickBooks estimate can have a % split")
        item = S.split_plan(conn, eid, est["estimate_qbo_id"])
        if not item["allocs"]:
            _bad("This estimate has no % split left to convert")
        before = [_row_out(dict(r)) for r in conn.execute(text(
            "SELECT * FROM project_payment_installments WHERE schedule_id = :s ORDER BY seq, id"),
            {"s": item["schedule_id"]}).mappings()] if item["schedule_id"] else []
        S.split_apply(conn, eid, est["estimate_qbo_id"], item)
    record_audit(user, "crew_split.converted", "payment_schedule", item["schedule_id"], f"{est['doc_number'] or key}",
                 {"entity_id": eid, "estimate": est["doc_number"], "allocs": item["allocs"], "lines": item["lines"],
                  "before": before, "note": item["note"]})
    _touch_forecast()
    return {"ok": True, "lines": len(item["lines"]), "result": item["result"]}
