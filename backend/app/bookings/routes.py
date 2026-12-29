"""Bookings & Revenue (Financials tab) — Chris's month-start report, 2026-12-08.

Replaces the "Monthly/Yearly Totals" tab of the B250 cash-flow workbook (hand-typed
each month by Julie/Ashley) and the past-dues list in the month-start email.

Definitions (validated against the B250 tab on prod data, see the 12/8 notes):
  Bookings = QuickBooks estimates the customer ACCEPTED, by the estimate's
             AcceptedDate month (status Accepted / Converted / Closed; an estimate
             later marked Rejected or set back to Pending doesn't count). This is
             when the PO comes in and Ashley marks the estimate accepted. Jan 2025
             and Jan 2026 match the workbook to the cent; most months within 0-3%.
  Revenue  = QuickBooks customer Payments, by payment date (TxnDate), full
             payment amount. Dec 2025 and Jan 2026 match to the cent; other months
             differ by payment timing / payments entered after the report went out.

Accepted estimates with no AcceptedDate in QuickBooks can't be placed in a month;
they're counted and shown as a note, never guessed.

Past dues reuse the cash-flow A/R rules: the latest copy of each open invoice
(balance > 0), due before today; held retainage (app.billing.retainage) is shown
on its own (it's past due in the old email, but it's waiting on a release, not a
late payment).
"""
import json
import re
from collections import defaultdict
from datetime import date, datetime
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app.audit import record_audit
from app.auth import get_current_user, require_capability
from app.db import engine

router = APIRouter(prefix="/api/bookings", tags=["bookings"])

ACCEPTED = ("Accepted", "Converted", "Closed")
_fin = require_capability("page.financials")


def _accepted_date(raw):
    try:
        j = json.loads(raw) if isinstance(raw, str) else (raw or {})
    except Exception:
        return None
    v = j.get("AcceptedDate")
    if not v:
        return None
    try:
        return date.fromisoformat(str(v)[:10])
    except ValueError:
        return None


def _year_months(conn, years):
    """{year: {month: {bookings, bookings_n, revenue, revenue_n}}} + no-date note."""
    lo, hi = f"{min(years) - 1}-01-01", f"{max(years) + 1}-12-31"
    out = {y: {m: {"bookings": 0.0, "bookings_n": 0, "revenue": 0.0, "revenue_n": 0} for m in range(1, 13)} for y in years}
    no_date = {"n": 0, "amount": 0.0}
    # Estimates: AcceptedDate lives in raw_json; pull accepted ones from a window
    # around the years (an estimate dated in December can be accepted in January).
    rows = conn.execute(text("""
        SELECT total_amt, raw_json, txn_date,
               JSON_UNQUOTE(JSON_EXTRACT(raw_json, '$.TxnStatus')) AS st
        FROM qbo_transactions
        WHERE entity_type = 'Estimate' AND txn_date BETWEEN :lo AND :hi
          AND JSON_UNQUOTE(JSON_EXTRACT(raw_json, '$.TxnStatus')) IN ('Accepted', 'Converted', 'Closed')
    """), {"lo": lo, "hi": hi}).mappings().all()
    for r in rows:
        d = _accepted_date(r["raw_json"])
        if d is None:
            if r["txn_date"] and r["txn_date"].year in years:
                no_date["n"] += 1
                no_date["amount"] += float(r["total_amt"] or 0)
            continue
        if d.year in out:
            c = out[d.year][d.month]
            c["bookings"] += float(r["total_amt"] or 0)
            c["bookings_n"] += 1
    for r in conn.execute(text("""
        SELECT YEAR(txn_date) y, MONTH(txn_date) m, SUM(total_amt) amt, COUNT(*) n
        FROM qbo_transactions WHERE entity_type = 'Payment' AND YEAR(txn_date) IN :ys
        GROUP BY 1, 2
    """).bindparams(bindparam("ys", expanding=True)), {"ys": list(years)}).mappings().all():
        c = out[int(r["y"])][int(r["m"])]
        c["revenue"] = float(r["amt"] or 0)
        c["revenue_n"] = int(r["n"] or 0)
    for y in out:
        for c in out[y].values():
            c["bookings"] = round(c["bookings"], 2)
            c["revenue"] = round(c["revenue"], 2)
    no_date["amount"] = round(no_date["amount"], 2)
    return out, no_date


@router.get("/summary")
def summary(year: Optional[int] = None, user=Depends(_fin)):
    today = date.today()
    y = int(year or today.year)
    years = [y, y - 1]
    with engine.connect() as conn:
        data, no_date = _year_months(conn, years)
        first = conn.execute(text("SELECT MIN(txn_date) FROM qbo_transactions WHERE entity_type IN ('Payment','Estimate')")).scalar()
    first_year = first.year if first else y - 1
    # "Through the last full month": the current year's current month is partial.
    def block(yr):
        months = []
        for m in range(1, 13):
            partial = (yr == today.year and m == today.month)
            future = (yr > today.year) or (yr == today.year and m > today.month)
            months.append({"month": m, **data[yr][m], "partial": partial, "future": future})
        return months
    cur, prev = block(y), block(y - 1)
    with engine.connect() as conn:
        notes = _month_notes(conn, [f"{yr}-{m:02d}" for yr in years for m in range(1, 13)])
    full = [r for r in cur if not r["partial"] and not r["future"]]
    ytd_b = round(sum(r["bookings"] for r in full), 2)
    ytd_r = round(sum(r["revenue"] for r in full), 2)
    last_m = full[-1]["month"] if full else 0
    prev_same_b = round(sum(r["bookings"] for r in prev if r["month"] <= last_m), 2)
    prev_same_r = round(sum(r["revenue"] for r in prev if r["month"] <= last_m), 2)
    prev_tot_b = round(sum(r["bookings"] for r in prev), 2)
    prev_tot_r = round(sum(r["revenue"] for r in prev), 2)
    return {
        "year": y, "prev_year": y - 1, "years_available": list(range(today.year, first_year - 1, -1)),
        "today": today.isoformat(), "through_month": last_m,
        "current": cur, "previous": prev,
        "ytd": {"bookings": ytd_b, "revenue": ytd_r,
                "prev_same_period": {"bookings": prev_same_b, "revenue": prev_same_r},
                "prev_full_year": {"bookings": prev_tot_b, "revenue": prev_tot_r},
                "to_match_prev_year": {"bookings": round(prev_tot_b - ytd_b, 2), "revenue": round(prev_tot_r - ytd_r, 2)}},
        "no_accepted_date": no_date,
        "notes": notes,
    }


@router.get("/trend")
def trend(user=Depends(_fin)):
    """Feedback #62 (12/29): bookings and revenue by month, one line per year, for
    the last four years. The same sums as the tables, so they always agree."""
    today = date.today()
    years = [today.year - i for i in range(4)]
    with engine.connect() as conn:
        data, _ = _year_months(conn, years)
    return {"this_year": today.year, "this_month": today.month, "today": today.isoformat(),
            "years": [{"year": y, "bookings": [data[y][m]["bookings"] for m in range(1, 13)],
                       "revenue": [data[y][m]["revenue"] for m in range(1, 13)]} for y in sorted(years)]}


def _month_notes(conn, yms):
    if not yms:
        return []
    try:
        rows = conn.execute(text("""
            SELECT id, ym, kind, note, ref_type, ref_qbo_id, COALESCE(updated_by_email, created_by_email) AS by_email, updated_at
            FROM bookings_month_notes WHERE ym IN :yms ORDER BY ym, id""").bindparams(bindparam("yms", expanding=True)),
            {"yms": list(yms)}).mappings().all()
    except Exception:   # table not there yet (before migration 0146)
        return []
    return [{"id": r["id"], "ym": r["ym"], "kind": r["kind"], "note": r["note"], "ref_type": r["ref_type"],
             "ref_qbo_id": r["ref_qbo_id"], "by": r["by_email"],
             "at": r["updated_at"].isoformat() if r["updated_at"] else None} for r in rows]


@router.get("/no-date")
def no_accepted_date(year: Optional[int] = None, user=Depends(_fin)):
    """The accepted estimates the summary can't place in a month: QuickBooks has no
    AcceptedDate on them. Same window as the summary (estimate dated in the year
    shown or the year before)."""
    y = int(year or date.today().year)
    out = []
    with engine.connect() as conn:
        for r in conn.execute(text("""
            SELECT t.qbo_id, t.doc_number, t.txn_date, t.total_amt, t.raw_json, q.display_name name, q.is_project, q.qbo_id cid,
                   JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')) st
            FROM qbo_transactions t LEFT JOIN qbo_customers q ON q.qbo_id = t.customer_qbo_id
            WHERE t.entity_type = 'Estimate' AND YEAR(t.txn_date) IN (:y, :p)
              AND JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')) IN ('Accepted', 'Converted', 'Closed')
            ORDER BY t.txn_date DESC"""), {"y": y, "p": y - 1}).mappings():
            if _accepted_date(r["raw_json"]) is not None:
                continue
            out.append({"estimate_id": r["qbo_id"], "doc": r["doc_number"],
                        "estimate_date": r["txn_date"].isoformat() if r["txn_date"] else None,
                        "amount": float(r["total_amt"] or 0), "status": r["st"],
                        "customer": r["name"], "customer_id": r["cid"], "is_project": bool(r["is_project"])})
    return {"year": y, "rows": out, "n": len(out), "amount": round(sum(x["amount"] for x in out), 2)}


class MonthNoteIn(BaseModel):
    ym: Optional[str] = None
    kind: Optional[str] = None
    note: str = ""
    ref_type: Optional[str] = None
    ref_qbo_id: Optional[str] = None


def _internal(user):
    # Open to every internal role (owner 12/8); crew logins can't.
    if str(user.get("role") or "").startswith("crew"):
        raise HTTPException(status_code=403, detail="Insufficient permissions")


@router.post("/month-note")
def add_month_note(body: MonthNoteIn, user=Depends(get_current_user)):
    _internal(user)
    ym, note = (body.ym or "").strip(), (body.note or "").strip()[:4000]
    if not re.fullmatch(r"\d{4}-\d{2}", ym) or not note:
        raise HTTPException(status_code=400, detail="A month (YYYY-MM) and a note are needed")
    kind = body.kind if body.kind in ("bookings", "revenue") else None
    rt = body.ref_type if body.ref_type in ("payment", "estimate") else None
    with engine.begin() as conn:
        res = conn.execute(text("""INSERT INTO bookings_month_notes (ym, kind, note, ref_type, ref_qbo_id, created_by_email, updated_by_email)
                                   VALUES (:ym, :k, :n, :rt, :rq, :u, :u)"""),
                           {"ym": ym, "k": kind, "n": note, "rt": rt, "rq": (body.ref_qbo_id or None) if rt else None, "u": user.get("email")})
    record_audit(user, "bookings_note.create", "bookings_month", res.lastrowid, ym, {"kind": kind, "note": note})
    return {"ok": True, "id": res.lastrowid}


@router.put("/month-note/{note_id}")
def edit_month_note(note_id: int, body: MonthNoteIn, user=Depends(get_current_user)):
    _internal(user)
    note = (body.note or "").strip()[:4000]
    if not note:
        raise HTTPException(status_code=400, detail="Write a note, or delete it")
    with engine.begin() as conn:
        old = conn.execute(text("SELECT ym, note FROM bookings_month_notes WHERE id = :i"), {"i": note_id}).mappings().first()
        if not old:
            raise HTTPException(status_code=404, detail="Note not found")
        conn.execute(text("UPDATE bookings_month_notes SET note = :n, updated_by_email = :u WHERE id = :i"),
                     {"n": note, "u": user.get("email"), "i": note_id})
    record_audit(user, "bookings_note.update", "bookings_month", note_id, old["ym"], {"changes": {"note": [old["note"], note]}})
    return {"ok": True}


@router.delete("/month-note/{note_id}")
def delete_month_note(note_id: int, user=Depends(get_current_user)):
    _internal(user)
    with engine.begin() as conn:
        old = conn.execute(text("SELECT ym, note FROM bookings_month_notes WHERE id = :i"), {"i": note_id}).mappings().first()
        if not old:
            raise HTTPException(status_code=404, detail="Note not found")
        conn.execute(text("DELETE FROM bookings_month_notes WHERE id = :i"), {"i": note_id})
    record_audit(user, "bookings_note.delete", "bookings_month", note_id, old["ym"], {"was": old["note"]})
    return {"ok": True}


@router.get("/month")
def month_detail(year: int, month: int, kind: str = "bookings", user=Depends(_fin)):
    """The estimates (bookings) or payments (revenue) behind one month's number."""
    if kind not in ("bookings", "revenue"):
        raise HTTPException(status_code=400, detail="kind must be bookings or revenue")
    out = []
    with engine.connect() as conn:
        if kind == "revenue":
            for r in conn.execute(text("""
                SELECT t.qbo_id, t.txn_date, t.total_amt, t.doc_number, q.display_name name, q.is_project, q.qbo_id cid
                FROM qbo_transactions t LEFT JOIN qbo_customers q ON q.qbo_id = t.customer_qbo_id
                WHERE t.entity_type = 'Payment' AND YEAR(t.txn_date) = :y AND MONTH(t.txn_date) = :m
                ORDER BY t.txn_date, t.total_amt DESC"""), {"y": year, "m": month}).mappings():
                out.append({"id": r["qbo_id"], "date": r["txn_date"].isoformat() if r["txn_date"] else None, "amount": float(r["total_amt"] or 0),
                            "doc": r["doc_number"], "customer": r["name"], "customer_id": r["cid"], "is_project": bool(r["is_project"])})
        else:
            lo = date(year - 1, 1, 1) if month < 3 else date(year - 1, 6, 1)
            for r in conn.execute(text("""
                SELECT t.qbo_id, t.txn_date, t.total_amt, t.doc_number, t.raw_json, q.display_name name, q.is_project, q.qbo_id cid,
                       JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')) st
                FROM qbo_transactions t LEFT JOIN qbo_customers q ON q.qbo_id = t.customer_qbo_id
                WHERE t.entity_type = 'Estimate' AND t.txn_date BETWEEN :lo AND :hi
                  AND JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')) IN ('Accepted', 'Converted', 'Closed')"""),
                    {"lo": lo, "hi": date(year, 12, 31)}).mappings():
                d = _accepted_date(r["raw_json"])
                if d and d.year == year and d.month == month:
                    out.append({"id": r["qbo_id"], "date": d.isoformat(), "estimate_date": r["txn_date"].isoformat() if r["txn_date"] else None,
                                "amount": float(r["total_amt"] or 0), "doc": r["doc_number"], "status": r["st"],
                                "customer": r["name"], "customer_id": r["cid"], "is_project": bool(r["is_project"])})
            out.sort(key=lambda x: (x["date"], -x["amount"]))
        for r in out:
            pass
        notes = _month_notes(conn, [f"{year}-{int(month):02d}"])
    return {"year": year, "month": month, "kind": kind, "rows": out, "total": round(sum(x["amount"] for x in out), 2),
            "notes": notes}


_NAME = re.compile(r"^\s*(\d{3,5})\s*-\s*(.+?)\s*-\s*(.+?)\s*$")


def _split_project(name):
    """'7426 - Shoebacca - Irving, TX' -> ('7426', 'Shoebacca', 'Irving, TX')."""
    m = _NAME.match(name or "")
    return (m.group(1), m.group(2), m.group(3)) if m else (None, name, None)


@router.get("/past-due")
def past_due(user=Depends(_fin)):
    from app.billing.retainage import is_retainage
    today = date.today()
    with engine.connect() as conn:
        rows = [dict(r) for r in conn.execute(text("""
            WITH latest AS (
                SELECT qt.*, ROW_NUMBER() OVER (
                           PARTITION BY qt.customer_qbo_id, COALESCE(qt.doc_number, qt.qbo_id)
                           ORDER BY qt.id DESC) AS rn
                FROM qbo_transactions qt WHERE qt.entity_type = 'Invoice'
            )
            SELECT l.qbo_id, l.doc_number, l.txn_date, l.due_date, l.total_amt, l.balance_amt, l.sales_term_name, l.raw_json,
                   qc.qbo_id AS cid, qc.display_name AS name, qc.is_project, qc.parent_qbo_id,
                   par.qbo_id AS parent_id, par.display_name AS parent_name
            FROM latest l
            LEFT JOIN qbo_customers qc ON qc.qbo_id = l.customer_qbo_id
            LEFT JOIN qbo_customers par ON par.qbo_id = qc.parent_qbo_id
            WHERE l.rn = 1 AND l.balance_amt > 0 AND l.due_date < :today
            ORDER BY l.due_date
        """), {"today": today}).mappings().all()]
        cids = {str(r["cid"]) for r in rows if r["cid"]}
        reps = {}
        if cids:
            # Rep = the customer's contact on the job: Main contact (PM portal) first,
            # then the pipeline opportunity's contact.
            for r in conn.execute(text("""
                SELECT pmc.entity_id eid, c.full_name n FROM project_main_contacts pmc JOIN contacts c ON c.id = pmc.contact_id
                WHERE pmc.entity_id IN :ids""").bindparams(bindparam("ids", expanding=True)), {"ids": list(cids)}).mappings():
                reps[str(r["eid"])] = r["n"]
            for r in conn.execute(text("""
                SELECT o.project_qbo_id eid, COALESCE(c.full_name, o.contact_name_raw) n FROM opportunities o
                LEFT JOIN contacts c ON c.id = o.contact_id
                WHERE o.project_qbo_id IN :ids AND COALESCE(c.full_name, o.contact_name_raw) IS NOT NULL
                ORDER BY o.id DESC""").bindparams(bindparam("ids", expanding=True)), {"ids": list(cids)}).mappings():
                reps.setdefault(str(r["eid"]), r["n"])
        notes = {str(r["customer_qbo_id"]): dict(r) for r in conn.execute(text(
            "SELECT customer_qbo_id, note, updated_by_email, updated_at FROM collection_notes")).mappings()}
    out, by_cust = [], defaultdict(lambda: {"amount": 0.0, "retainage": 0.0, "n": 0, "oldest": 0})
    for r in rows:
        bal, tot = float(r["balance_amt"] or 0), float(r["total_amt"] or 0)
        ret = is_retainage(tot, bal, r["raw_json"])
        num, job, loc = _split_project(r["name"])
        cust_id = str(r["parent_id"] or r["cid"] or "")
        cust = r["parent_name"] or r["name"] or "Unknown"
        days = (today - r["due_date"]).days
        out.append({
            "invoice": r["doc_number"], "job_number": num, "job": job if r["is_project"] else (r["name"] or ""),
            "project_id": str(r["cid"]) if r["is_project"] else None, "customer": cust, "customer_id": cust_id,
            "rep": reps.get(str(r["cid"])), "terms": r["sales_term_name"], "location": loc,
            "status": "Partially paid" if bal < tot - 0.005 else "Invoiced",
            "invoice_date": r["txn_date"].isoformat() if r["txn_date"] else None, "due_date": r["due_date"].isoformat(),
            "invoice_amount": round(tot, 2), "past_due": round(bal, 2), "days": days,
            "days_label": "60+" if days > 60 else str(days), "retainage": bool(ret),
        })
        b = by_cust[cust_id]
        b["customer"], b["customer_id"] = cust, cust_id
        b["amount"] += bal
        b["retainage"] += bal if ret else 0
        b["n"] += 1
        b["oldest"] = max(b["oldest"], days)
    custs = []
    for cid, b in by_cust.items():
        n = notes.get(cid) or {}
        custs.append({**b, "amount": round(b["amount"], 2), "retainage": round(b["retainage"], 2),
                      "note": n.get("note") or "", "note_by": n.get("updated_by_email"),
                      "note_at": n["updated_at"].isoformat() if n.get("updated_at") else None})
    custs.sort(key=lambda x: x["customer"].lower())
    total = round(sum(x["past_due"] for x in out), 2)
    ret_total = round(sum(x["past_due"] for x in out if x["retainage"]), 2)
    return {"today": today.isoformat(), "total": total, "retainage": ret_total, "rows": out, "customers": custs}


class NoteIn(BaseModel):
    note: str = ""


@router.put("/collection-note/{customer_qbo_id}")
def set_note(customer_qbo_id: str, body: NoteIn, user=Depends(get_current_user)):
    # Open to every internal role (owner 12/8); crew logins can't.
    if str(user.get("role") or "").startswith("crew"):
        raise HTTPException(status_code=403, detail="Insufficient permissions")
    note = (body.note or "").strip()[:2000]
    with engine.begin() as conn:
        old = conn.execute(text("SELECT note FROM collection_notes WHERE customer_qbo_id = :c"),
                           {"c": customer_qbo_id}).scalar()
        name = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :c"), {"c": customer_qbo_id}).scalar()
        conn.execute(text("""INSERT INTO collection_notes (customer_qbo_id, note, updated_by_email) VALUES (:c, :n, :u)
                             ON DUPLICATE KEY UPDATE note = VALUES(note), updated_by_email = VALUES(updated_by_email)"""),
                     {"c": customer_qbo_id, "n": note or None, "u": user.get("email")})
    record_audit(user, "collection_note.update", "customer", customer_qbo_id, name,
                 {"changes": {"note": [old, note or None]}})
    return {"ok": True, "note": note, "by": user.get("email"), "at": datetime.now().isoformat()}
