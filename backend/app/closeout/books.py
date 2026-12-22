"""Closeout rebuild (2026-12-14): what's behind the new steps, and "Clear leftover".

Each function reads one part of a job for the Closeout page. They reuse the
pages that own the data, so the numbers match them:

  invoiced     Project Setup's invoice schedule per estimate, burned down by the
               QuickBooks invoices (billing/routes.py _compose_estimates: the
               Billing tab and Cash Flow use the same "remaining")
  crews        Contractor Payments' per-job view (crewpay/service.py job_detail):
               each crew's pay lines, which are covered by its QuickBooks bills
  expenses     Setup's expense schedule (project_expense_installments) burned
               down by the bills, per type (billing/routes.py _compose_expenses,
               the same burn-down Cash Flow uses)
  receipts     receipts logged on the job and whether each is matched to a
               QuickBooks line (receipts/matching.py)
  media/docs   photo and video files on the job, and what the customer portal
               shows (custportal/sharing.py)
  impact       what the job's schedules still plan (the forecast's own events,
               as if the books were open): what closing the books drops

"Clear leftover" (POST /api/closeout/job/{id}/clear-leftover) is the one new
action that moves Cash Flow: it sets each expense type's planned rows to what
was spent (rows the bills already cover keep their amount, the rest go to the
covered part or $0), marked as typed so nothing re-balances them back, and
keeps that total on purpose (project_expense_sum_ok), exactly as an office
edit in Setup's expense schedule would. It previews the effect first.
"""
from collections import defaultdict
from datetime import date
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app.audit import record_audit
from app.auth import require_capability
from app.db import engine

router = APIRouter()
CAP = "page.assignment"
EPS = 0.01


def _f(v):
    return float(v or 0)


def _d(v):
    return str(v)[:10] if v else None


# ── Money in: every milestone of every accepted estimate ───────────────────
def invoiced(conn, e):
    import app.billing.routes as B
    t = conn.begin_nested() if conn.in_transaction() else conn.begin()
    try:
        est = B._compose_estimates(conn, e)
    finally:
        t.rollback()
    out = []
    for a in est.get("accepted", []):
        for m in a.get("milestones", []):
            out.append({"estimate": a.get("doc"), "pass_through": bool(a.get("pass_through")), "label": m.get("label"),
                        "amount": round(_f(m.get("amount")), 2), "remaining": round(_f(m.get("remaining")), 2),
                        "invoice_date": m.get("invoice_date"), "due_date": m.get("due_date"),
                        "status": m.get("status_label"), "tier": m.get("tier"), "invoice": m.get("qbo_invoice_doc")})
    return {"milestones": out, "pending": est.get("pending") or [],
            "to_bill": round(sum(x["remaining"] for x in out), 2),
            "no_date": round(sum(x["remaining"] for x in out if x["remaining"] > EPS and not x["invoice_date"]), 2),
            "invoiced_qbo": est.get("invoiced_qbo"), "open_ar": est.get("open_ar"), "contract": est.get("contract_total"),
            "retainage": (est.get("retainage") or {}).get("held") or 0.0}


# ── Money out: crews ─────────────────────────────────────────────────────────
def crews(conn, e):
    from app.crewpay import service as CP
    jd = CP.job_detail(e)
    by = {}
    for s in jd.get("schedules") or []:
        c = by.setdefault(s.get("crew") or "Crew not set", {"crew": s.get("crew") or "Crew not set", "scheduled": 0.0, "paid": 0.0, "owed": 0.0, "lines": []})
        c["scheduled"] += _f(s.get("total"))
        for r in s.get("rows") or []:
            open_ = not r.get("covered") and r.get("status") != "paid"
            if open_:
                c["owed"] += _f(r.get("amount"))
                c["lines"].append({"estimate": s.get("estimate"), "date": r.get("date"), "amount": round(_f(r.get("amount")), 2)})
    for b in jd.get("bills") or []:
        c = by.setdefault(b.get("crew") or "Unknown payee", {"crew": b.get("crew") or "Unknown payee", "scheduled": 0.0, "paid": 0.0, "owed": 0.0, "lines": []})
        # 12/18 (Ashley): paid = what QuickBooks paid; billed = entered, not paid yet
        c["paid"] += _f(b.get("amount")) - _f(b.get("open"))
        c["billed"] = c.get("billed", 0.0) + _f(b.get("open"))
        if _f(b.get("open")) > EPS:
            c.setdefault("open_bills", []).append({"doc": b.get("doc"), "date": b.get("date"), "due": b.get("due"), "open": round(_f(b.get("open")), 2)})
    rows = sorted(by.values(), key=lambda c: (-c["owed"], c["crew"]))
    for c in rows:
        c.setdefault("billed", 0.0)
        c.setdefault("open_bills", [])
        for k in ("scheduled", "paid", "owed", "billed"):
            c[k] = round(c[k], 2)
    return {"crews": rows, "owed": round(sum(c["owed"] for c in rows), 2), "bills": jd.get("bills") or [],
            "pending": [{"number": p.get("doc_number") or p.get("number") or p.get("co_number"), "amount": p.get("amount") or p.get("total")}
                        for p in (jd.get("pending") or []) if isinstance(p, dict)]}


# ── Money out: expenses (the forecast's burn-down) ───────────────────────────
def _expense_rows(conn, e):
    import app.billing.routes as B
    from app.invoices.routes import _project_ctx
    ctx = _project_ctx(conn, e) or {}
    exp = B._compose_expenses(conn, e, False, B._pd(ctx.get("start_date")), B._pd(ctx.get("job_end")))
    has_dates = bool(ctx.get("start_date") and ctx.get("job_end"))
    return exp, has_dates


def _when(w, has_dates, today):
    d = w.get("expected_paid_date") or w.get("week_of")
    if not d or not has_dates:
        return "undated"
    return "past" if d < today else "future"


def expenses(conn, e):
    """Per type: planned (Setup's expense schedule), spent (bills and card
    charges), still planned, and where the still-planned part sits in Cash Flow."""
    exp, has_dates = _expense_rows(conn, e)
    today = date.today().isoformat()
    cats = []
    for c in exp.get("by_category") or []:
        planned = sum(_f(w.get("amount")) for w in c.get("weekly") or [])
        still = {"future": 0.0, "past": 0.0, "undated": 0.0}
        for w in c.get("weekly") or []:
            if w.get("tier") not in ("scheduled", "partial"):
                continue
            left = _f(w.get("amount")) - _f(w.get("paid"))
            if left > EPS:
                still[_when(w, has_dates, today)] += left
        cats.append({"category": c.get("category"), "estimate": round(_f(c.get("estimated")), 2), "planned": round(planned, 2),
                     "spent": round(_f(c.get("actual")), 2), "still": round(sum(still.values()), 2),
                     "still_future": round(still["future"], 2), "still_past": round(still["past"], 2),
                     "still_undated": round(still["undated"], 2), "rows": len(c.get("weekly") or [])})
    return {"categories": cats, "still": round(sum(c["still"] for c in cats), 2),
            "still_future": round(sum(c["still_future"] for c in cats), 2),
            "planned": round(sum(c["planned"] for c in cats), 2), "spent": round(sum(c["spent"] for c in cats), 2),
            "has_dates": has_dates}


def planned_left_batch(conn, ids):
    """{entity_id: expense plan not yet spent} for many jobs at once: Setup's
    expense schedule per type less the bills on the job (the same burn-down as
    Cash Flow, without the crew-housing adjustment on Lodging)."""
    import app.billing.routes as B
    if not ids:
        return {}
    plan = defaultdict(lambda: defaultdict(float))
    for e, c, v in conn.execute(text("""SELECT entity_id, category, SUM(amount) FROM project_expense_installments
                                        WHERE entity_id IN :ids GROUP BY entity_id, category""")
                                .bindparams(bindparam("ids", expanding=True)), {"ids": list(ids)}).all():
        plan[str(e)][c] += _f(v)
    if not plan:
        return {}
    act = defaultdict(lambda: defaultdict(float))
    for e, item, v in conn.execute(text("""
        SELECT l.line_customer_qbo_id,
               COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')),
                        SUBSTRING_INDEX(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.AccountBasedExpenseLineDetail.AccountRef.name')), ':', 1)) AS item,
               SUM(l.amount)
        FROM qbo_transaction_lines l JOIN qbo_transactions t ON t.id = l.transaction_id
        WHERE l.line_customer_qbo_id IN :ids AND t.entity_type IN ('Bill', 'Purchase')
        GROUP BY l.line_customer_qbo_id, item""").bindparams(bindparam("ids", expanding=True)), {"ids": list(plan)}).all():
        cat = B._expense_category(item)
        if cat:
            act[str(e)][cat] += _f(v)
    return {e: round(sum(max(0.0, v - act[e].get(c, 0.0)) for c, v in cats.items()), 2) for e, cats in plan.items()}


# ── Receipts ─────────────────────────────────────────────────────────────────
def receipts(conn, e):
    rows = conn.execute(text("""
        SELECT r.id, r.amount, r.category, r.vendor, r.receipt_date, r.status, r.charged_back, r.source, r.matched_how,
               r.qbo_line_id, r.submitted_by, r.created_at, d.original_filename, r.document_id,
               t.txn_date AS line_date, t.entity_type AS line_type, t.doc_number AS line_doc
        FROM receipts r LEFT JOIN documents d ON d.id = r.document_id
        LEFT JOIN qbo_transaction_lines l ON l.id = r.qbo_line_id
        LEFT JOIN qbo_transactions t ON t.id = l.transaction_id
        WHERE r.project_qbo_id = :e ORDER BY COALESCE(r.receipt_date, DATE(r.created_at)), r.id"""), {"e": e}).mappings().all()
    from app.receipts.routes import _parse_ctx
    out = []
    for r in rows:
        who = _parse_ctx(r["submitted_by"]) or {}
        state = ("charged_back" if r["charged_back"] else "matched" if r["status"] == "allocated"
                 else "found" if r["matched_how"] == "found" else "open")
        out.append({"id": r["id"], "amount": _f(r["amount"]) if r["amount"] is not None else None, "category": r["category"],
                    "vendor": r["vendor"], "date": _d(r["receipt_date"] or r["created_at"]), "status": r["status"], "state": state,
                    "source": r["source"], "file": r["original_filename"], "document_id": r["document_id"],
                    "who": who.get("name") or who.get("crew_name") or who.get("email") or who.get("label"),
                    "line": ({"date": _d(r["line_date"]), "type": "Card charge" if r["line_type"] == "Purchase" else (r["line_type"] or "QuickBooks line"),
                              "doc": r["line_doc"]} if r["qbo_line_id"] else None)})
    return {"receipts": out, "open": sum(1 for x in out if x["state"] in ("open", "found")), "total": len(out)}


def receipts_open_batch(conn, ids):
    if not ids:
        return {}
    try:
        return {str(e): int(n) for e, n in conn.execute(text("""
            SELECT project_qbo_id, COUNT(*) FROM receipts
            WHERE project_qbo_id IN :ids AND status <> 'allocated' AND COALESCE(charged_back, 0) = 0
            GROUP BY project_qbo_id""").bindparams(bindparam("ids", expanding=True)), {"ids": list(ids)}).all()}
    except Exception:
        conn.rollback()
        return {}


# ── PM handoff: photos, videos and what the customer sees ─────────────────────
def media(conn, e):
    from app.closeout.ready import media_counts, VIDEO
    c = media_counts(conn, [e]).get(e) or {}
    vids = [{"id": r[0], "filename": r[1], "folder": r[2]} for r in conn.execute(text("""
        SELECT id, original_filename, folder FROM documents
        WHERE entity_type = 'project' AND entity_id = :e AND drive_removed_at IS NULL
          AND LOWER(SUBSTRING_INDEX(original_filename, '.', -1)) IN :v ORDER BY id DESC LIMIT 30""")
        .bindparams(bindparam("v", expanding=True)), {"e": e, "v": sorted(VIDEO)}).all()]
    return {**c, "video_files": vids}


def customer_docs(conn, e):
    from app.custportal.sharing import shared, why, ext, MEDIA
    files = conn.execute(text("""
        SELECT id, original_filename, folder, customer_share, share_set_by, COALESCE(drive_modified, created_at) AS at
        FROM documents WHERE entity_type = 'project' AND entity_id = :e AND drive_removed_at IS NULL
        ORDER BY folder, at DESC"""), {"e": e}).mappings().all()
    docs, media_n = [], defaultdict(int)
    for f in files:
        if not shared(f["folder"] or "", f["original_filename"], f["customer_share"]):
            continue
        if ext(f["original_filename"]) in MEDIA:
            media_n[f["folder"] or ""] += 1
            continue
        docs.append({"id": f["id"], "filename": f["original_filename"], "folder": f["folder"], "date": _d(f["at"]),
                     "set_by": f["share_set_by"], "chosen": f["customer_share"] is not None,
                     "why": why(f["folder"] or "", f["original_filename"], f["customer_share"]),
                     "customer": {"shown": True, "locked": False, "set": f["customer_share"],
                                  "why": why(f["folder"] or "", f["original_filename"], f["customer_share"])}})
    return {"documents": docs, "media": [{"folder": k, "count": v} for k, v in sorted(media_n.items())],
            "media_total": sum(media_n.values())}


# ── Close the books: what closing drops ──────────────────────────────────────
def impact(conn, e):
    """The schedules' remaining plans, as the forecast computes them (books open),
    split into: counted in Cash Flow's weekly totals (dated today or later), dated
    in the past (Cash Flow lists those as overdue plans, not in the totals), and
    undated (the "Won, not scheduled" box)."""
    from app.cashflow.schedule_forecast import _project_events
    from app.projects import books as BK
    today = date.today().isoformat()
    t = conn.begin_nested() if conn.in_transaction() else conn.begin()
    try:
        ev = _project_events(conn, e, force_open=True) or {}
    finally:
        t.rollback()
    k = {s: {"weekly": 0.0, "past": 0.0} for s in ("invoice", "crew", "expense")}
    for x in ev.get("events", []):
        s = k.get(x.get("src"))
        if s is None:
            continue
        s["past" if x["date"][:10] < today else "weekly"] += _f(x.get("amt"))
    st = BK.state(conn, e)
    return {"in": {**{kk: round(v, 2) for kk, v in k["invoice"].items()}, "undated": round(_f(ev.get("backlog_in")), 2)},
            "crew": {kk: round(v, 2) for kk, v in k["crew"].items()},
            "expense": {kk: round(v, 2) for kk, v in k["expense"].items()},
            "out_undated": round(_f(ev.get("backlog_out")), 2), "books": st}


# ── Clear leftover expense plans ─────────────────────────────────────────────
class ClearIn(BaseModel):
    categories: Optional[List[str]] = None     # None = every type with something still planned
    preview: bool = False
    note: Optional[str] = None


@router.post("/job/{entity_id}/clear-leftover")
def clear_leftover(entity_id: str, body: ClearIn, user=Depends(require_capability(CAP))):
    from app.projects import books as BK
    e = entity_id
    with engine.begin() as conn:
        name = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :e AND is_project = 1"), {"e": e}).scalar()
        if not name:
            raise HTTPException(404, "Project not found")
        st = BK.state(conn, e)
        if st.get("closed"):
            raise HTTPException(409, "This job's books are closed (its plans are already out of Cash Flow). Reopen it first.")
        exp, has_dates = _expense_rows(conn, e)
        today = date.today().isoformat()
        want = set(body.categories) if body.categories else None
        changes, eff = [], {"future": 0.0, "past": 0.0, "undated": 0.0}
        groups = set()
        for c in exp.get("by_category") or []:
            cat = c.get("category")
            if want is not None and cat not in want:
                continue
            for w in c.get("weekly") or []:
                if w.get("tier") not in ("scheduled", "partial"):
                    continue
                amt, paid = _f(w.get("amount")), round(_f(w.get("paid")), 2)
                if amt - paid <= EPS:
                    continue
                eff[_when(w, has_dates, today)] += amt - paid
                changes.append({"id": w["id"], "category": cat, "estimate": w.get("estimate_qbo_id"), "from": round(amt, 2), "to": paid,
                                "date": w.get("expected_paid_date") or w.get("week_of")})
                groups.add((cat, w.get("estimate_qbo_id")))
        effect = {k: round(v, 2) for k, v in eff.items()}
        effect["total"] = round(sum(eff.values()), 2)
        if body.preview or not changes:
            return {"preview": True, "changes": changes, "effect": effect, "has_dates": has_dates}
        for ch in changes:
            conn.execute(text("""UPDATE project_expense_installments SET amount = :a, edited = 1, amount_edited = 1
                                 WHERE id = :i AND entity_id = :e"""), {"a": ch["to"], "i": ch["id"], "e": e})
        for cat, q in groups:   # keep the new total on purpose: Setup won't ask to re-balance it to the estimate
            tot = conn.execute(text("""SELECT COALESCE(SUM(amount), 0) FROM project_expense_installments
                                       WHERE entity_id = :e AND category = :c AND estimate_qbo_id <=> :q"""),
                               {"e": e, "c": cat, "q": q}).scalar()
            conn.execute(text("""INSERT INTO project_expense_sum_ok (entity_id, category, estimate_qbo_id, total, by_email)
                                 VALUES (:e, :c, :q, :t, :u)
                                 ON DUPLICATE KEY UPDATE total = VALUES(total), by_email = VALUES(by_email), at = CURRENT_TIMESTAMP"""),
                         {"e": e, "c": cat, "q": q or "", "t": tot, "u": user.get("email")})
    record_audit(user, "closeout.clear_leftover", "project", e, name,
                 {"note": (body.note or "").strip() or None, "effect": effect, "changes": changes})
    BK.refresh_forecast_for(e)
    try:
        from app.closeout.routes import _patch_snapshot
        _patch_snapshot([e])
    except Exception:
        pass
    return {"preview": False, "changes": changes, "effect": effect, "has_dates": has_dates}
