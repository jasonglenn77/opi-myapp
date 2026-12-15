"""Pass-through estimates (2026-12-04, owner feedback #38).

Some estimates are money OPI collects and pays straight back out: 7651 Kompan is
a $5,000 "Permit Running" estimate. The customer is invoiced when OPI is told to,
and a bill for about the same amount arrives later. Counted like a normal job, the
cash flow shows the invoice as income and only the estimate's cost line ($3,500)
going out.

An estimate marked pass-through (project_estimate_billing.pass_through, set on
Project Setup):
  - needs no PM, crew, dates, crew pay or offer (Setup skips those steps for it);
  - has no planned expenses from its cost lines (expenses/routes.py leaves it out);
  - is not forecast until it's invoiced (what's left to bill cancels out, and
    nobody knows when the customer will ask);
  - once invoiced, plans a bill for the invoiced amount LAG_DAYS after the
    customer is expected to pay, less any bill already entered for it in
    QuickBooks. A/R + this bill net to zero.
"""
from datetime import date, timedelta

from sqlalchemy import bindparam, text

LAG_DAYS = 14          # the bill is planned two weeks after the customer's payment
MATCH_TOL = 0.10       # a bill within 10% of the invoice counts as its pass-through bill
MATCH_BEFORE_DAYS = 30  # ...dated no earlier than 30 days before the invoice
PERMIT_WORDS = ("permit",)
# 12/15 (#48): items OPI bills and pays straight on to someone else. A GC license
# quote (7794: "NV GC License Usage", item "GC Licensing") is paid to the license
# holder, not a crew, the same way a permit is paid to the city.
PASS_ITEM_LIKE = ("%permit%", "%licens%")


def _x(sql, *names):
    q = text(sql)
    return q.bindparams(*[bindparam(n, expanding=True) for n in names]) if names else q


def ids(conn, entity_id):
    """Pass-through estimate qbo_ids on this project."""
    try:
        return {str(r[0]) for r in conn.execute(text(
            "SELECT estimate_qbo_id FROM project_estimate_billing WHERE entity_id = :e AND pass_through = 1"),
            {"e": entity_id}).all()}
    except Exception:
        return set()      # column not migrated yet


def by_projects(conn, eids):
    """{entity_id: {estimate qbo_id, ...}} for the given projects."""
    eids = [str(e) for e in eids if e and e != "-"]
    if not eids:
        return {}
    out = {}
    try:
        for e, q in conn.execute(_x("""SELECT entity_id, estimate_qbo_id FROM project_estimate_billing
                                       WHERE pass_through = 1 AND entity_id IN :e""", "e"), {"e": eids}).all():
            out.setdefault(str(e), set()).add(str(q))
    except Exception:
        pass
    return out


def marks(conn, eids):
    """{entity_id: {estimate qbo_id: {by, at}}} for the given projects."""
    eids = [str(e) for e in eids if e and e != "-"]
    out = {}
    if not eids:
        return out
    try:
        for r in conn.execute(_x("""SELECT entity_id, estimate_qbo_id, pass_through_by, pass_through_at
                                    FROM project_estimate_billing WHERE pass_through = 1 AND entity_id IN :e""", "e"),
                              {"e": eids}).mappings():
            out.setdefault(str(r["entity_id"]), {})[str(r["estimate_qbo_id"])] = {
                "by": r["pass_through_by"], "at": str(r["pass_through_at"]) if r["pass_through_at"] else None}
    except Exception:
        pass
    return out


def permit_only(conn, eids):
    """{entity_id: [estimate qbo_id, ...]}: accepted estimates (latest version)
    whose priced lines are all permit or GC license lines (PASS_ITEM_LIKE).
    Setup suggests the mark for these. 12/15: priced lines outside a group
    count too (an estimate with just a "GC Licensing" line and no group)."""
    eids = [str(e) for e in eids if e and e != "-"]
    if not eids:
        return {}
    rows = conn.execute(_x("""
        WITH latest AS (
          SELECT t.id, t.customer_qbo_id AS e, t.qbo_id,
                 t.txn_status AS st,
                 ROW_NUMBER() OVER (PARTITION BY t.customer_qbo_id, COALESCE(t.doc_number, t.qbo_id) ORDER BY t.id DESC) AS rn
          FROM qbo_transactions t WHERE t.entity_type = 'Estimate' AND t.customer_qbo_id IN :e)
        SELECT l.e, l.qbo_id,
               SUM(sl.amount > 0) AS priced,
               SUM(sl.amount > 0 AND (LOWER(COALESCE(sl.item_name, '')) LIKE :w0
                                      OR LOWER(COALESCE(sl.item_name, '')) LIKE :w1)) AS permit
        FROM latest l JOIN qbo_sales_transaction_lines sl ON sl.transaction_id = l.id
         AND (sl.line_level = 'child' OR (sl.line_level = 'parent' AND sl.detail_type = 'SalesItemLineDetail'))
        WHERE l.rn = 1 AND l.st IN ('Accepted', 'Converted', 'Closed')
        GROUP BY l.e, l.qbo_id""", "e"), {"e": eids, "w0": PASS_ITEM_LIKE[0], "w1": PASS_ITEM_LIKE[1]}).mappings().all()
    out = {}
    for r in rows:
        if r["priced"] and r["permit"] == r["priced"]:
            out.setdefault(str(r["e"]), []).append(str(r["qbo_id"]))
    return out


def set_mark(conn, entity_id, estimate_qbo_id, on, by_email):
    """Mark or unmark one estimate. Marking drops the planned expense rows built
    from its cost lines (they're plans, not money; unmarking lets the next
    Billing / forecast pass build them again)."""
    doc = conn.execute(text("""SELECT doc_number FROM qbo_transactions WHERE entity_type = 'Estimate'
                               AND customer_qbo_id = :e AND qbo_id = :q ORDER BY id DESC LIMIT 1"""),
                       {"e": entity_id, "q": estimate_qbo_id}).scalar()
    if doc is None:
        return None
    conn.execute(text("""
        INSERT INTO project_estimate_billing (entity_id, estimate_qbo_id, estimate_doc_number, pass_through, pass_through_by, pass_through_at)
        VALUES (:e, :q, :d, :on, :by, IF(:on = 1, NOW(), NULL))
        ON DUPLICATE KEY UPDATE pass_through = VALUES(pass_through), pass_through_by = VALUES(pass_through_by),
                                pass_through_at = VALUES(pass_through_at)"""),
                 {"e": entity_id, "q": estimate_qbo_id, "d": doc, "on": 1 if on else 0, "by": by_email if on else None})
    dropped = 0
    if on:
        dropped = conn.execute(text("""DELETE FROM project_expense_installments
                                       WHERE entity_id = :e AND estimate_qbo_id = :q"""),
                               {"e": entity_id, "q": estimate_qbo_id}).rowcount
    return {"doc": doc, "dropped_expense_rows": dropped}


def _pd(s):
    if not s:
        return None
    if isinstance(s, date):
        return s
    try:
        return date.fromisoformat(str(s)[:10])
    except ValueError:
        return None


def bills_out(conn, entity_id, pt=None, today=None):
    """The planned pass-through bills for a project: [{date, amt, est, invoice}].
    Each invoice of a pass-through estimate gets a bill for its amount, dated
    LAG_DAYS after the customer is expected to pay (expected-paid date > due
    date > invoice date), less the QuickBooks bills already entered for it.
    When every accepted estimate on the project is pass-through, every invoice
    and every non-labor bill on the project counts. Otherwise only invoices
    linked to the estimate, and bills within MATCH_TOL of an invoice's amount."""
    import app.billing.routes as B
    pt = ids(conn, entity_id) if pt is None else pt
    if not pt:
        return []
    today = today or date.today()
    accepted = {e["qbo_id"] for e in B._estimates_for_billing(conn, entity_id) if e["status"] == "accepted"}
    all_pt = bool(accepted) and accepted <= pt
    invs = [i for i in B._actual_invoices(conn, entity_id)
            if (i["estimate_qbo_id"] in pt) or (all_pt and not i["estimate_qbo_id"])]
    if not invs:
        return []
    bills = B._actual_expenses(conn, entity_id)
    docs = {e["qbo_id"]: e["doc_number"] for e in B._estimates_for_billing(conn, entity_id)}
    out = []
    if all_pt:
        spent = sum(float(b["amount"] or 0) for b in bills)
    else:
        spent, used = 0.0, set()
        for inv in invs:
            sent = _pd(inv["txn_date"]) or today
            for k, b in enumerate(bills):
                bd = _pd(b["date"])
                if k in used or not bd or bd < sent - timedelta(days=MATCH_BEFORE_DAYS):
                    continue
                if abs(float(b["amount"] or 0) - inv["amount"]) <= MATCH_TOL * max(inv["amount"], 1):
                    used.add(k)
                    spent += inv["amount"]      # its bill came in: the whole invoice is settled
                    break
    for inv in sorted(invs, key=lambda i: (i["txn_date"] or "", i["doc_number"] or "")):
        amt = float(inv["amount"] or 0)
        # a bill within MATCH_TOL of the invoice settles it (a $4,800 permit
        # bill against a $5,000 invoice leaves nothing more to pay)
        covered = amt if spent >= amt * (1 - MATCH_TOL) else min(amt, spent)
        spent -= covered
        owed = round(amt - covered, 2)
        if owed <= 0.5:
            continue
        base = _pd(inv["expected_paid_date"]) or _pd(inv["due_date"]) or _pd(inv["txn_date"]) or today
        out.append({"date": (base + timedelta(days=LAG_DAYS)).isoformat(), "amt": owed,
                    "est": docs.get(inv["estimate_qbo_id"]) if inv["estimate_qbo_id"] else None,
                    "invoice": inv["doc_number"], "invoice_paid": inv["status"] == "Paid"})
    return out
