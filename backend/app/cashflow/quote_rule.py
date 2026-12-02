"""
Which Pipeline quotes count toward the forecasts, one rule for Cash Plan's weekly
lines and Cash Plan > Monthly P&L (2026-12-01; before this, Revenue Forecast
counted every 20% quote at its placeholder date and Cash Plan counted 40%+).

  Open quotes (status sent)       count at their win chance when it is
                                  MIN_PROB (40%) or more.
  100% Won quotes with no         not counted: listed as "not scheduled" until
  QuickBooks project yet          Project Setup creates the QuickBooks project
                                  (then they count from the project, with its
                                  own dates). Counting the quote too could count
                                  the same work twice (e.g. a .1 quote that is
                                  added scope on an existing project).
  80% Red Flag                    never counts: not ordered yet, the estimate is
                                  still Pending in QuickBooks (same rule as
                                  Project Setup, which leaves Red Flags out).
  Quotes tied to a QuickBooks     counted from the project instead (never twice).
  project
  Inactive / Lost / Declined      never count.

A quote is placed by its est. start / end on the Pipeline. It is listed as
"not scheduled" (with the reason) instead of being guessed into a month when:
  * it has no start date;
  * the start date is a placeholder: exactly PLACEHOLDER_DAYS (90) after the RFQ
    was received, which the pipeline import used when no date was known;
  * the start date passed more than STALE_DAYS (30) ago and it's still open.
Won quotes whose start passed long ago are history from before QuickBooks
Projects (Dec 2024) and are left out quietly.
An end date missing, or equal to the start on a multi-day job, is taken from the
quote's labor + travel days (work days, 5 a week).
"""
import math
from datetime import date, timedelta

from sqlalchemy import text

from .revenue_forecast import _bucket_for

MIN_PROB = 40
STALE_DAYS = 30
PLACEHOLDER_DAYS = 90


def _end_from_days(s, o):
    d = float(o["labor_days"] or 0) + float(o["travel_days"] or 0)
    return s + timedelta(days=max(0, math.ceil(max(d, 1) * 7 / 5) - 1)), d


def quotes(conn, today=None, min_prob=MIN_PROB):
    """{"counted": [...], "unscheduled": [...]} with, per quote: id, quote, name,
    customer, bucket, weight, won, value (unweighted), weighted, ohp_amount,
    ohp_pct (fraction of value), start, end (dates), end_estimated, reason."""
    today = today or date.today()
    rows = conn.execute(text("""
        SELECT o.id, o.quote_number, o.title, o.pipeline_status, o.status, o.project_qbo_id,
               o.contract_value, o.order_value, o.ohp_amount, o.ohp_pct, o.rfq_received_date,
               o.target_start_date, o.target_end_date, o.labor_days, o.travel_days,
               COALESCE(qc.display_name, o.customer_name_raw) AS customer
        FROM opportunities o LEFT JOIN qbo_customers qc ON qc.id = o.qbo_customer_id
        WHERE o.active = 1 AND o.status IN ('sent', 'won') AND o.project_qbo_id IS NULL
    """)).mappings().all()
    counted, unscheduled = [], []
    for o in rows:
        bucket, w = _bucket_for(o["pipeline_status"])
        if not bucket or bucket == "red_flag":
            continue  # Red Flag: not ordered, never counted as won (2026-12-01)
        won = bucket == "won"  # only "100% Won" on the Pipeline
        if not won and (o["status"] != "sent" or w * 100 < min_prob):
            continue
        val = float((o["order_value"] if won and o["order_value"] else o["contract_value"]) or 0)
        if val <= 0:
            continue
        tcv = float(o["contract_value"] or 0) or val
        ohp = (float(o["ohp_amount"]) / tcv if o["ohp_amount"] is not None and tcv
               else float(o["ohp_pct"] or 0) / 100)
        s, e = o["target_start_date"], o["target_end_date"]
        q = {"id": o["id"], "quote": o["quote_number"], "customer": o["customer"],
             "name": o["title"] or o["customer"] or f"Quote {o['quote_number']}",
             "bucket": bucket, "weight": w, "won": won, "value": round(val, 2), "weighted": round(val * w, 2),
             "ohp_amount": round(val * ohp, 2), "ohp_pct": ohp, "start": s, "end": e, "end_estimated": False,
             "reason": None}
        rfq = o["rfq_received_date"]
        if won and s and s < today - timedelta(days=STALE_DAYS):
            continue  # history: won before QuickBooks Projects, or long since worked
        if won:
            q["reason"] = "Won, not in QuickBooks yet: set it up in Project Setup"
        elif not s:
            q["reason"] = "No start date"
        elif rfq and (s - rfq).days == PLACEHOLDER_DAYS:
            q["reason"] = "Placeholder start date (RFQ + 90 days)"
        elif s < today - timedelta(days=STALE_DAYS):
            q["reason"] = "Start date has passed"
        if q["reason"]:
            unscheduled.append(q)
            continue
        est, days = _end_from_days(s, o)
        if not e or (e <= s and days > 1):
            q["end"], q["end_estimated"] = est, True
        elif e < s:
            q["end"] = s
        counted.append(q)
    return {"counted": counted, "unscheduled": unscheduled, "min_prob": min_prob,
            "rules": {"min_prob": min_prob, "stale_days": STALE_DAYS, "placeholder_days": PLACEHOLDER_DAYS}}
