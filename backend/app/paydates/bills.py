"""
Open QuickBooks bills for Invoice & Pay Dates (12/29, owner: Bill & Pay shows
everything that needs to be paid, is unpaid or is overdue).

Read only. A bill is paid in QuickBooks; once the payment is there it leaves the
list after the next sync. The rows are the ones Cash Flow counts
(cashflow.service._open_ap_v2: the latest version of each bill with a balance),
so the two pages always add up to the same open bills. This adds:

  jobs        every job on the bill's lines, with its share of what's left (a
              bill can be split over jobs; the part with no job is overhead)
  category    what it was for: crew labor, or the expense type of its lines
  state       overdue (past its due date), due, or no_date
  cash        where Cash Flow has it: "Past due" or the week ending date
  crew        a crew's bill. The crew payment it covers is off the crew pay rows
              (routes.py), so the money is listed once: here.

credits(): vendor credits not used yet and customer credits not applied yet.
They're shown beside the bills, never netted (QuickBooks decides which bill a
credit pays).
"""
from collections import defaultdict
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import bindparam, text

from app.db import engine

QBO = "https://qbo.intuit.com/app"


def office_today():
    return datetime.now(ZoneInfo("America/Chicago")).date()


def week_start(today):
    """First day (Saturday) of the current Cash Flow week, which ends on Friday."""
    return today + timedelta(days=(4 - today.weekday()) % 7) - timedelta(days=6)


def _cash(d, today):
    if d is None:
        return None
    if d < week_start(today):
        return "past_due"
    return (d + timedelta(days=(4 - d.weekday()) % 7)).isoformat()


def open_bills(today=None):
    from app.cashflow.service import _open_ap_v2
    from app.expenses.routes import _expense_category
    today = today or office_today()
    rows = _open_ap_v2()
    ids = [r["id"] for r in rows]
    crew_of = {}
    lines = defaultdict(list)
    tot = {}
    if ids:
        with engine.connect() as conn:
            crew_of = {str(r[0]): r[1] for r in conn.execute(text("""
                SELECT w.vendor_qbo_id, COALESCE(p.name, w.name) FROM work_crews w LEFT JOIN work_crews p ON p.id = w.parent_id
                WHERE w.vendor_qbo_id IS NOT NULL""")).all()}
            for r in conn.execute(text("""
                SELECT l.transaction_id AS t, l.line_customer_qbo_id AS e, qc.display_name AS job, qc.is_project AS p, qc.id AS pid,
                       COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')),
                         SUBSTRING_INDEX(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.AccountBasedExpenseLineDetail.AccountRef.name')), ':', 1)) AS item,
                       SUM(l.amount) AS amt
                FROM qbo_transaction_lines l LEFT JOIN qbo_customers qc ON qc.qbo_id = l.line_customer_qbo_id
                WHERE l.transaction_id IN :ids GROUP BY t, e, job, p, pid, item""").bindparams(bindparam("ids", expanding=True)),
                    {"ids": ids}).mappings():
                lines[r["t"]].append(r)
            tot = {r[0]: float(r[1] or 0) for r in conn.execute(
                text("SELECT id, total_amt FROM qbo_transactions WHERE id IN :ids").bindparams(bindparam("ids", expanding=True)), {"ids": ids}).all()}
    out = []
    for r in rows:
        left = round(float(r["balance_amt"] or 0), 2)
        due = r["due_date"]
        d = due or r["txn_date"]
        ls = [x for x in lines.get(r["id"], []) if abs(float(x["amt"] or 0)) > 0.004]
        whole = sum(float(x["amt"]) for x in ls)
        jobs, cats = {}, defaultdict(float)
        for x in ls:
            a = float(x["amt"])
            j = jobs.setdefault(str(x["e"]) if x["e"] else None,
                                {"id": str(x["e"]) if x["e"] else None, "name": x["job"] if x["e"] else None,
                                 "project": bool(x["p"]), "pid": x["pid"], "amount": 0.0})
            j["amount"] += a
            it = x["item"] or ""
            cats["Crew labor" if it.startswith("Contract Labor") else (_expense_category(it) or it or "Other")] += a
        # each job's share of what's still open, to the cent
        J = sorted(jobs.values(), key=lambda j: -j["amount"]) or [{"id": None, "name": None, "project": False, "pid": None, "amount": 0.0}]
        given = 0.0
        for j in J[1:]:
            j["amount"] = round(left * j["amount"] / whole, 2) if whole else 0.0
            given += j["amount"]
        J[0]["amount"] = round(left - given, 2)
        J = [j for j in J if abs(j["amount"]) > 0.004]
        out.append({
            "id": str(r["qbo_id"]), "vendor": r["vendor"], "doc": r["doc_number"],
            "date": r["txn_date"].isoformat() if r["txn_date"] else None, "due": due.isoformat() if due else None,
            "days_late": (today - due).days if due and due < today else 0,
            "state": "no_date" if not d else "overdue" if d < today else "upcoming",
            "left": left, "total": round(tot.get(r["id"], left), 2), "crew": bool(r["is_labor"]),
            "crew_name": crew_of.get(str(r["vendor_qbo_id"])) if r["is_labor"] else None,
            "category": max(cats, key=lambda c: cats[c]) if cats else None, "jobs": J,
            "cash": _cash(d, today), "url": f"{QBO}/bill?txnId={r['qbo_id']}",
        })
    out.sort(key=lambda b: (b["due"] or b["date"] or "9999", -b["left"]))
    return out


def credits():
    """{"vendor": [...], "customer": [...]}: open vendor credits and customer credit memos."""
    out = {"vendor": [], "customer": []}
    with engine.connect() as conn:
        for kind, et, page, ref in (("vendor", "VendorCredit", "vendorcredit", "VendorRef"), ("customer", "CreditMemo", "creditmemo", "CustomerRef")):
            for r in conn.execute(text(f"""
                SELECT qbo_id, doc_number, txn_date, balance_amt, who FROM (
                  SELECT qbo_id, doc_number, txn_date, balance_amt, JSON_UNQUOTE(JSON_EXTRACT(raw_json, '$.{ref}.name')) AS who,
                         ROW_NUMBER() OVER (PARTITION BY qbo_id ORDER BY id DESC) AS rn
                  FROM qbo_transactions WHERE entity_type = :t) x
                WHERE rn = 1 AND balance_amt > 0.01 ORDER BY who, txn_date"""), {"t": et}).mappings():
                out[kind].append({"id": str(r["qbo_id"]), "doc": r["doc_number"], "who": r["who"], "date": str(r["txn_date"]) if r["txn_date"] else None,
                                  "left": round(float(r["balance_amt"] or 0), 2), "url": f"{QBO}/{page}?txnId={r['qbo_id']}"})
    return out
