"""Customer portal (12/14): the pieces of a project the customer sees beyond the
basics in routes.py.

  contracts(conn, ids)        what each project's contract is, from the customer's side:
                              the original estimate plus approved change orders
                              (QuickBooks estimates after the first, and change orders
                              made in the app). Pending ones are listed apart.
  stages(p, today)            Scheduled -> On site -> Finishing -> Complete, with dates
  crew_days(conn, qbo_id)     the days a crew is (or was) on site, how many crews, no
                              names and no pay (app/pm/workdays.py calendars)

Never anything internal: no costs, crew names or pay, margins or estimating data.
"""
from collections import defaultdict
from datetime import date

from sqlalchemy import bindparam, text

APPROVED = {"Converted", "Accepted", "Closed"}


def _X(sql, *names):
    t = text(sql)
    for n in names:
        t = t.bindparams(bindparam(n, expanding=True))
    return t


def contracts(conn, ids):
    """{project qbo id: {original, approved, pending, contract, n_approved, n_pending}}"""
    ids = [str(i) for i in ids]
    if not ids:
        return {}
    ests = defaultdict(list)
    for r in conn.execute(_X("""
            SELECT sl.project_customer_qbo_id pid, t.qbo_id, t.doc_number, t.txn_date, MAX(t.total_amt) amt,
                   MAX(JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus'))) st
            FROM qbo_sales_transaction_lines sl JOIN qbo_transactions t ON t.id = sl.transaction_id
            WHERE sl.project_customer_qbo_id IN :i AND t.entity_type = 'Estimate'
            GROUP BY sl.project_customer_qbo_id, t.qbo_id, t.doc_number, t.txn_date""", "i"), {"i": ids}).mappings():
        ests[str(r["pid"])].append(r)
    ov = defaultdict(list)
    for r in conn.execute(_X("""SELECT project_qbo_id, qbo_estimate_id, kind, status, amount FROM project_change_orders
                                WHERE project_qbo_id IN :i""", "i"), {"i": ids}).mappings():
        ov[str(r["project_qbo_id"])].append(r)
    out = {}
    for e in ids:
        E = sorted(ests.get(e, []), key=lambda r: (str(r["txn_date"] or ""), str(r["doc_number"] or "")))
        by_q = {str(o["qbo_estimate_id"]): o for o in ov.get(e, []) if o["qbo_estimate_id"]}
        original = approved = pending = 0.0
        na = npend = 0
        for ix, r in enumerate(E):
            o = by_q.get(str(r["qbo_id"]))
            st = (o["status"] if o and o["status"] in ("approved", "rejected") else None) or \
                 ("approved" if r["st"] in APPROVED else "sent" if r["st"] == "Pending" else "rejected" if r["st"] == "Rejected" else "draft")
            amt = float(r["amt"] or 0)
            if ix == 0:                       # the oldest estimate is the original contract
                original = amt if st != "rejected" else 0.0
            elif st == "approved":
                approved += amt
                na += 1
            elif st == "sent":
                pending += amt
                npend += 1
        for o in ov.get(e, []):               # change orders made in the app
            if o["qbo_estimate_id"] or o["kind"] != "change_order":
                continue
            if o["status"] == "approved":
                approved += float(o["amount"] or 0)
                na += 1
            elif o["status"] == "sent":
                pending += float(o["amount"] or 0)
                npend += 1
        if E or na or npend:
            out[e] = {"original": round(original, 2), "approved": round(approved, 2), "pending": round(pending, 2),
                      "contract": round(original + approved, 2), "n_approved": na, "n_pending": npend}
    return out


STEP = {"Dates being set": 0, "Scheduled": 0, "Starting soon": 0, "On hold": 0,
        "On site now": 1, "In progress": 1, "Finishing up": 2, "Complete": 3}


def stages(p, today):
    """The four steps the customer follows, each done / now / next, with a date line."""
    cur = STEP.get(p.get("status"), 0)
    s, e = p.get("start"), p.get("end")
    started = bool(s) and date.fromisoformat(s) <= today
    ended = bool(e) and date.fromisoformat(e) < today
    out = [
        {"key": "scheduled", "label": "Scheduled", "date": s, "caption": ("Starts" if s and not started else "Start" if s else "Dates being set")},
        {"key": "onsite", "label": "On site", "date": s if started else None, "caption": "Started" if started else None},
        {"key": "finishing", "label": "Finishing", "date": e, "caption": ("Last day" if ended else "Planned to finish") if e else None},
        {"key": "complete", "label": "Complete", "date": e if cur == 3 else None, "caption": "Finished" if cur == 3 and e else None},
    ]
    for i, x in enumerate(out):
        x["state"] = "done" if i < cur or cur == 3 else "now" if i == cur else "next"
    if p.get("status") == "On hold":
        out[0]["caption"] = "On hold"
    return out


def crew_days(conn, qbo_id, today):
    """[{day, crews, state: done|planned}] from the PM's work days (no crew names)."""
    try:
        from app.pm.workdays import calendars
        cal = calendars(conn, [str(qbo_id)], today).get(str(qbo_id)) or {}
    except Exception:
        return {"days": [], "done": 0, "planned": 0}
    per = defaultdict(lambda: {"crews": 0})
    for _row, cells in (cal.get("cells") or {}).items():
        for iso, c in cells.items():
            st = c.get("state")
            if st in ("worked", "extra", "assumed", "unconfirmed", "planned"):
                per[iso]["crews"] += 1
    days = []
    for iso in sorted(per):
        x = per[iso]
        d = date.fromisoformat(iso)
        state = "today" if d == today else "planned" if d > today else "done"
        days.append({"day": iso, "crews": x["crews"], "state": state})
    done = sum(1 for x in days if x["state"] == "done")
    return {"days": days, "done": done, "planned": len(days),
            "next": next((x["day"] for x in days if x["day"] > today.isoformat()), None),
            "today": any(x["day"] == today.isoformat() for x in days)}
