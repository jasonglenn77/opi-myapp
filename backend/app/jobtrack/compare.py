"""How the money pages fit together for a span of dates (2026-12-30, owner: "the
financials should be consistent across the app, or say why they differ").

Margins & job cost counts CONTRACTS of jobs by the day the job ENDED. Bookings
counts ESTIMATES by the day the customer ACCEPTED them. This walks from one to the
other, line by line, from the same rows both pages read; the lines always add up
(anything unexplained would show as its own line). Read-only.
"""
from collections import defaultdict
from datetime import date

from sqlalchemy import text

from app.bookings.routes import ACCEPTED, _accepted_date
from app.db import engine
from . import service as S


def compare(start: date, end: date, recent=False):
    lo, hi = str(start), str(end)
    rows = {r["id"]: r for r in S.all_rows()}
    ended = {i: r for i, r in rows.items() if r["phase"] in ("preliminary", "final") and lo <= r["end"] <= hi}
    counted = [r for r in ended.values() if S.counted(r, recent)]
    contract = sum(r["contract"] for r in ended.values())
    con_counted = sum(r["contract"] for r in counted)
    with engine.connect() as conn:
        est = conn.execute(text("""
            SELECT customer_qbo_id AS c, total_amt AS a, raw_json FROM qbo_transactions
            WHERE entity_type = 'Estimate' AND JSON_UNQUOTE(JSON_EXTRACT(raw_json, '$.TxnStatus')) IN :st""")
                           .bindparams(_in("st")), {"st": list(ACCEPTED)}).all()
        paid = conn.execute(text("""SELECT COALESCE(SUM(total_amt), 0), COUNT(*) FROM qbo_transactions
                                    WHERE entity_type = 'Payment' AND txn_date BETWEEN :a AND :b"""), {"a": start, "b": end}).first()
        inv = conn.execute(text("""
            WITH latest AS (SELECT t.*, ROW_NUMBER() OVER (PARTITION BY t.customer_qbo_id, COALESCE(t.doc_number, t.qbo_id)
                                                           ORDER BY t.id DESC) AS rn
                            FROM qbo_transactions t WHERE t.entity_type = 'Invoice')
            SELECT COALESCE(SUM(total_amt), 0), COUNT(*) FROM latest WHERE rn = 1 AND txn_date BETWEEN :a AND :b"""),
            {"a": start, "b": end}).first()
    book, book_n, inside = 0.0, 0, 0.0
    off, on = defaultdict(lambda: [0.0, 0]), defaultdict(lambda: [0.0, 0])
    for c, a, raw in est:
        c, a, d = str(c), float(a or 0), _accepted_date(raw)
        hit = d is not None and start <= d <= end
        if hit:
            book, book_n = book + a, book_n + 1
        if c in ended:
            if hit:
                inside += a
            else:
                k = "none" if d is None else "before" if d < start else "after"
                off[k][0] += a
                off[k][1] += 1
        elif hit:
            r = rows.get(c)
            k = "other" if not r else r["phase"] if r["phase"] in ("underway", "upcoming") else "ended_out"
            on[k][0] += a
            on[k][1] += 1
    steps = [{"kind": "start", "text": "Contracts on Margins & job cost: finished jobs counted for these dates", "n": len(counted), "what": "jobs", "amount": con_counted}]

    def add(amount, n, what, txt):
        if abs(amount) >= 0.5:
            steps.append({"kind": "step", "text": txt, "n": n, "what": what, "amount": amount})
    add(contract - con_counted, len(ended) - len(counted), "jobs", "Jobs that ended in these dates but aren't counted yet (late bills may still come in, or no estimate or costs)")
    add(-off["before"][0], off["before"][1], "estimates", f"Accepted before {start:%b} {start.day}, {start.year}: booked in an earlier period")
    add(-off["after"][0], off["after"][1], "estimates", f"Accepted after {end:%b} {end.day}, {end.year}: booked in a later period")
    add(-off["none"][0], off["none"][1], "estimates", "Accepted, but QuickBooks has no accepted date: in no month on Bookings")
    add(on["underway"][0], on["underway"][1], "estimates", "Booked in these dates on jobs still running")
    add(on["upcoming"][0], on["upcoming"][1], "estimates", "Booked in these dates on jobs that haven't started")
    add(on["ended_out"][0], on["ended_out"][1], "estimates", "Booked in these dates on jobs that ended outside them")
    add(on["other"][0], on["other"][1], "estimates", "Booked in these dates, not on a job with dates here yet (no project, no schedule, or canceled)")
    rest = book - sum(s["amount"] for s in steps)
    add(rest, None, None, "Other: older copies of an estimate")
    steps.append({"kind": "end", "text": "Bookings: estimates accepted in these dates", "n": book_n, "what": "estimates", "amount": book})
    for s in steps:
        s["amount"] = round(s["amount"], 2)
    return {"from": lo, "to": hi, "steps": steps, "contracts": round(con_counted, 2), "contracts_all": round(contract, 2),
            "bookings": round(book, 2), "invoiced": round(float(inv[0]), 2), "invoiced_n": int(inv[1]),
            "collected": round(float(paid[0]), 2), "collected_n": int(paid[1])}


def _in(name):
    from sqlalchemy import bindparam
    return bindparam(name, expanding=True)
