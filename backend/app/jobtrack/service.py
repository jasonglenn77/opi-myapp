"""
Job cost & margin tracking (2026-12-08, owner-approved mock-up): the read side
of Financials > Margins & job cost, the Projects Dashboard cost card and the
cost alerts (alerts.py).

The numbers all come from jobcost/service.py: the job list (dataset) and the
model per job (track). This module only groups them:

  underway   every job in progress: estimated margin, spent so far per
             category against the estimate, heads-up / over / not recorded yet /
             crew pay over the estimate.
  finished   jobs that ended in the window: estimated vs actual margin, both
             measured against the contract. Roll-up totals leave out jobs still
             inside the late-bills window (FINISHED_AFTER_DAYS) and jobs with no
             estimate or no costs; they're listed, marked.
  closed     the same, only jobs Closeout signed off (final margins).
  discounts  every discount line on an estimate: who quoted it, when, which
             project and customer, totals per customer and per estimator.
"""
import time
from collections import defaultdict
from datetime import date, timedelta

from sqlalchemy import text

from app.db import engine
from app.jobcost import service as JC

REASONS = [
    ("quote_low", "Quote too low for the work (estimator)"),
    ("ran_long", "Job ran long or cost control (PM)"),
    ("scope_no_co", "Scope added without a change order"),
    ("delay", "Customer or site delay"),
    ("other", "Something else"),
]
REASON_KEYS = {k for k, _ in REASONS}
FLAG_TEXT = {"over": "Over", "headsup": "Heads-up", "low": "Not recorded yet?", "crewpay": "Crew pay over", "signoff": "Margin to sign off"}
_tag_cache = {}


def _pct(v):
    return f"{v * 100:.0f}%" if v is not None else "—"


def _money(v):
    return f"{'-' if v < 0 else ''}${abs(v):,.0f}"


def flag_text(f):
    k = f["kind"]
    if k == "signoff":
        return f"Final margin to sign off · {f['gap']:+.1f} pts"
    if k == "crewpay":
        return f"Crew pay scheduled {_money(f['so_far'])} of {_money(f['estimate'])} estimated"
    if k == "low":
        return f"{f['category']}: not recorded yet? {_pct(f['used'])} used"
    return f"{f['category']} {_pct(f['used'])}" + (" used" if k == "headsup" else "")


def _row(j, t):
    """A job, compact, for the lists and the client-side drill-downs."""
    over = sorted((c for c in t["categories"] if c["difference"] > 0 and c["estimate"] > 0), key=lambda c: -c["difference"])
    return {
        "id": j["id"], "name": j["name"], "pm": j["pm"] or "No PM", "estimator": j.get("estimator") or "Not recorded",
        "customer": j.get("customer"), "work": j.get("work") or "Other / not stated", "work_mix": j.get("work_mix") or {}, "start": j["start"], "end": j["end"], "status": j.get("status"),
        "phase": t["phase"], "elapsed": t["elapsed"], "contract": t["contract"], "discount": t["discount"],
        "planned_cost": t["planned_cost"], "cost": t["cost"], "receipts": t["receipts"], "so_far": t["so_far"],
        "est_margin": t["est_margin_pct"], "actual_margin": t["actual_margin_pct"], "gap": t["gap_pts"],
        "est_profit": t["est_profit"], "actual_profit": t["actual_profit"],
        "late_bills": t["late_bills"], "bills_until": t["bills_until"], "needs_reason": t["needs_reason"],
        "closed_out": j.get("closed_out"),
        "driver": {"category": over[0]["category"], "amount": over[0]["difference"]} if over else None,
        "cats": {c["category"]: [c["estimate"], c["so_far"] if t["phase"] in ("underway", "upcoming") else c["qbo"], c["status"]]
                 for c in t["categories"]},
        "crew": t["crew"],
        "flags": [{**f, "text": flag_text(f)} for f in t["flags"]],
    }


def all_rows():
    today = date.today()
    return [_row(j, JC.track(j, today)) for j in JC.dataset()["jobs"] if j["state"] != "canceled"]


def counted(r, recent=False):
    """In the roll-up totals: estimate, costs and out of the late-bills window
    (recent=True also counts jobs still inside it, 12/30)."""
    return r["contract"] > 0 and r["planned_cost"] > 0 and r["cost"] > 0 and (recent or not r["late_bills"])


def window(months=12, start=None, end=None):
    """(first, last) end date shown, as ISO strings: typed dates win over the last N months."""
    if start or end:
        return str(start or "0000"), str(end or "9999")
    return (str(date.today() - timedelta(days=int(months * 30.4))) if months else "0000"), "9999"


def _agg(rows, underway=False):
    con = sum(r["contract"] for r in rows)
    plan = sum(r["planned_cost"] for r in rows)
    cost = sum(r["so_far"] if underway else r["cost"] for r in rows)
    est = (con - plan) / con * 100 if con > 0 else None
    act = None if underway else ((con - cost) / con * 100 if con > 0 else None)
    drivers = defaultdict(float)
    for r in rows:
        for c, (e, a, _s) in r["cats"].items():
            if e > 0 and a > e:
                drivers[c] += a - e
    top = max(drivers.items(), key=lambda x: x[1]) if drivers else None
    return {"n": len(rows), "contract": round(con, 2), "planned_cost": round(plan, 2), "cost": round(cost, 2),
            "est_margin": round(est, 1) if est is not None else None, "actual_margin": round(act, 1) if act is not None else None,
            "gap": round(act - est, 1) if act is not None and est is not None else None,
            "profit_diff": round((con - cost) - (con - plan), 2) if not underway else None,
            "over": sum(1 for r in rows if r["cost"] > r["planned_cost"]) if not underway else None,
            "driver": {"category": top[0], "amount": round(top[1], 2)} if top else None}


def _group(rows, key, underway=False):
    g = defaultdict(list)
    for r in rows:
        g[r[key]].append(r)
    out = [{"name": k, **_agg(v, underway)} for k, v in g.items()]
    out.sort(key=lambda x: -x["contract"])
    return out


def tagged_share(since, until):
    """Per category: the share of QuickBooks spend in the window that carries a
    project (low = an under-run may only be bills nobody tagged)."""
    until = min(until, str(date.today()))
    since = max(since, "2000-01-01")
    hit = _tag_cache.get((since, until))
    if hit and time.time() - hit[0] < JC.CACHE_SECONDS:
        return hit[1]
    types = ", ".join(f"'{x}'" for x in JC.COST_TYPES)
    with engine.connect() as conn:
        rows = conn.execute(text(f"""
            SELECT COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')),
                     SUBSTRING_INDEX(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.AccountBasedExpenseLineDetail.AccountRef.name')), ':', 1)) AS item,
                   (qc.qbo_id IS NOT NULL) AS tagged, SUM({JC.COST_SIGNED_SQL}) AS v
            FROM qbo_transaction_lines l JOIN qbo_transactions t ON t.id = l.transaction_id
            LEFT JOIN qbo_customers qc ON qc.qbo_id = l.line_customer_qbo_id AND qc.is_project = 1
            WHERE t.entity_type IN ({types}) AND t.txn_date BETWEEN :since AND :until
            GROUP BY item, tagged"""), {"since": since, "until": until}).all()
    tot, tag = defaultdict(float), defaultdict(float)
    for item, tagged, v in rows:
        c = JC.category_of(item)
        if c and v:
            tot[c] += float(v)
            if tagged:
                tag[c] += float(v)
    out = {c: min(1.0, round(tag[c] / tot[c], 3)) for c in tot if tot[c] > 0}
    if len(_tag_cache) > 30:
        _tag_cache.clear()
    _tag_cache[(since, until)] = (time.time(), out)
    return out


def _categories(rows, since, until):
    tags = tagged_share(since, until)
    out = []
    for c in JC.CATEGORIES:
        e_tot = a_tot = 0.0
        n = over = 0
        save_amt, save_n = 0.0, 0
        for r in rows:
            e, a, _s = r["cats"].get(c, (0.0, 0.0, None))
            if e <= 0:
                continue
            n += 1
            e_tot += e
            a_tot += a
            if a > e * (1 + JC.OVER_PCT):
                over += 1
            if a < e:
                save_amt += e - a
                save_n += 1
        if not n:
            continue
        out.append({"category": c, "jobs": n, "estimated": round(e_tot, 2), "actual": round(a_tot, 2),
                    "difference": round(a_tot - e_tot, 2), "ratio": round(a_tot / e_tot, 4) if e_tot else None,
                    "over_jobs": over, "tagged": tags.get(c), "under_amount": round(save_amt, 2), "under_jobs": save_n})
    return out


def _quotes_move(cats):
    """Plain-language notes: where quotes run high or low."""
    out = []
    for c in cats:
        r, tg = c["ratio"], c["tagged"]
        if r is None or c["jobs"] < 5:
            continue
        if r <= 0.85:
            if tg is not None and tg >= 0.8:
                out.append({"category": c["category"], "tone": "under",
                            "text": f"{c['category']} came in {1 - r:.0%} under across {c['jobs']} jobs, and {tg:.0%} of it is tagged to a job: quotes may carry more {c['category'].lower()} than jobs use."})
            else:
                out.append({"category": c["category"], "tone": "check",
                            "text": f"{c['category']} came in {1 - r:.0%} under across {c['jobs']} jobs, but only {_pct(tg)} of that spend gets a job in QuickBooks: some of it may be bills nobody tagged, not savings."})
        elif r >= 1.03:
            out.append({"category": c["category"], "tone": "over",
                        "text": f"{c['category']} ran {r - 1:.0%} over, and {c['over_jobs']} jobs were 10%+ over: the line that takes margin away."})
    return out


def board(view="finished", months=12, start=None, end=None, recent=False):
    """Everything the Margins & job cost page shows for one view. start / end: jobs that
    ended between two dates (12/30); recent: also count jobs still waiting on late bills."""
    rows = all_rows()
    since, until = window(months, start, end)
    alerts = [dict(f, job=r["id"], name=r["name"], pm=r["pm"], phase=r["phase"]) for r in rows
              for f in r["flags"] if r["phase"] in ("underway", "upcoming")]
    to_sign = sorted(({"id": r["id"], "name": r["name"], "pm": r["pm"], "end": r["end"], "est_margin": r["est_margin"],
                       "actual_margin": r["actual_margin"], "gap": r["gap"], "needs_reason": r["needs_reason"]}
                      for r in rows if r["phase"] == "preliminary" and any(f["kind"] == "signoff" for f in r["flags"])),
                     key=lambda x: x["end"], reverse=True)
    if view == "underway":
        sel = [r for r in rows if r["phase"] == "underway"]
        tot = _agg([r for r in sel if r["contract"] > 0 and r["planned_cost"] > 0], underway=True)
        flags = defaultdict(int)
        for r in sel:
            for f in r["flags"]:
                flags[f["kind"]] += 1
        cats = []
        for c in JC.CATEGORIES:
            e = sum(r["cats"].get(c, (0, 0, 0))[0] for r in sel)
            a = sum(r["cats"].get(c, (0, 0, 0))[1] for r in sel)
            if e or a:
                cats.append({"category": c, "estimated": round(e, 2), "so_far": round(a, 2),
                             "over_jobs": sum(1 for r in sel if r["cats"].get(c, (0, 0, ""))[2] == "over"),
                             "headsup_jobs": sum(1 for r in sel if r["cats"].get(c, (0, 0, ""))[2] == "headsup")})
        return {"view": view, "months": months, "jobs": sel, "totals": tot, "flag_counts": flags,
                "pms": _group(sel, "pm", True), "estimators": _group(sel, "estimator", True),
                "works": _group(sel, "work", True), "categories": cats,
                "upcoming": [r for r in rows if r["phase"] == "upcoming" and r["flags"]],
                "alerts": alerts, "to_sign": to_sign, "rules": _rules()}
    sel = [r for r in rows if r["phase"] in ("preliminary", "final") and since <= r["end"] <= until]
    if view == "closed":
        sel = [r for r in sel if r["phase"] == "final"]
    cnt = [r for r in sel if counted(r, recent)]
    for r in sel:
        r["counted"] = counted(r, recent)
    cats = _categories(cnt, *((since, until) if months or start or end else window(12)))
    closed_n = sum(1 for r in sel if r["phase"] == "final")
    return {"view": view, "months": months, "from": since if since != "0000" else None, "to": until if until != "9999" else None,
            "recent": recent, "waiting": sum(1 for r in sel if not r["counted"] and counted(r, True)),
            "jobs": sel, "counted": len(cnt), "closed_n": closed_n, "works": _group(cnt, "work"),
            "totals": _agg(cnt), "pms": _group(cnt, "pm"), "estimators": _group(cnt, "estimator"),
            "categories": cats, "quotes_move": _quotes_move(cats),
            "savings": sorted([{"category": c["category"], "amount": c["under_amount"], "jobs": c["under_jobs"],
                                "of": c["jobs"], "tagged": c["tagged"]} for c in cats if c["under_amount"] > 0],
                              key=lambda x: -x["amount"]),
            "no_estimator": sum(1 for r in cnt if r["estimator"] == "Not recorded"),
            "alerts": alerts, "to_sign": to_sign, "rules": _rules()}


def _rules():
    return {"headsup_pct": JC.HEADSUP_PCT, "over_pct": JC.OVER_PCT, "late_bills_days": JC.FINISHED_AFTER_DAYS,
            "reason_pts": JC.REASON_PTS, "reasons": REASONS}


def margin_reason(conn, entity_id):
    r = conn.execute(text("""SELECT reason, note, est_margin_pct, final_margin_pct, gap_pts, by_email, at
                             FROM project_closeout_margin_reasons WHERE entity_id = :e"""), {"e": entity_id}).mappings().first()
    if not r:
        return None
    return {"reason": r["reason"], "label": dict(REASONS).get(r["reason"], r["reason"]), "note": r["note"],
            "est_margin": float(r["est_margin_pct"]) if r["est_margin_pct"] is not None else None,
            "final_margin": float(r["final_margin_pct"]) if r["final_margin_pct"] is not None else None,
            "gap": float(r["gap_pts"]) if r["gap_pts"] is not None else None, "by": r["by_email"], "at": str(r["at"])}


def job(entity_id):
    """One job for the side panel: its model, receipts, discounts and reason."""
    j = next((x for x in JC.dataset()["jobs"] if x["id"] == str(entity_id)), None)
    if not j:
        return None
    t = JC.track(j)
    with engine.connect() as conn:
        receipts = [{"id": r["id"], "date": str(r["receipt_date"]) if r["receipt_date"] else None, "vendor": r["vendor"],
                     "category": JC.RECEIPT_CATEGORY.get(r["category"], "Other"), "amount": float(r["amount"] or 0),
                     "in_qbo": r["qbo_line_id"] is not None, "by": r["submitted_by"], "source": r["source"]}
                    for r in conn.execute(text("""
                        SELECT id, receipt_date, vendor, category, amount, qbo_line_id, submitted_by, source FROM receipts
                        WHERE project_qbo_id = :e ORDER BY COALESCE(receipt_date, created_at) DESC LIMIT 100"""),
                        {"e": str(entity_id)}).mappings()]
        discounts = JC.discount_lines(conn, [str(entity_id)])
        reason = margin_reason(conn, str(entity_id))
    row = _row(j, t)
    return {**row, "track": t, "receipts": receipts, "discount_lines": discounts, "reason": reason,
            "invoiced": t["invoiced"], "rules": _rules()}


def discounts(months=0, start=None, end=None):
    """Every discount line on a project estimate (latest version of each), with
    who quoted it, when, the project and customer; totals per customer and per
    estimator. given = on an accepted / converted / closed estimate."""
    with engine.connect() as conn:
        lines = JC.discount_lines(conn)
        by_est, by_quote = {}, {}
        for r in conn.execute(text("""
            SELECT qbo_estimate_id, quote_number, quoted_by FROM opportunities
            WHERE quoted_by IS NOT NULL AND quoted_by NOT IN ('', '?')""")).all():
            if r[0]:
                by_est.setdefault(str(r[0]), r[2])
            if r[1]:
                by_quote.setdefault(str(r[1]), r[2])
        est_of = JC.estimators(conn)
        names = {str(q): (n, c) for q, n, c in conn.execute(text("""
            SELECT qc.qbo_id, qc.display_name, COALESCE(par.display_name, qc.display_name) FROM qbo_customers qc
            LEFT JOIN qbo_customers par ON par.qbo_id = qc.parent_qbo_id WHERE qc.is_project = 1""")).all()}
    since, until = window(months, start, end)
    out = []
    for d in lines:
        if not since <= (d["date"] or "0000") <= until or d["status"] == "Rejected":
            continue
        who = by_est.get(d["estimate_qbo_id"]) or by_quote.get(str(d["doc"] or "")) or est_of.get(d["entity_id"])
        name, cust = names.get(d["entity_id"], (d["entity_id"], None))
        out.append({**d, "project": name, "customer": cust or name, "who": who or "Not recorded",
                    "given": d["status"] in JC.ACCEPTED,
                    "pct": round(d["amount"] / (d["total"] + d["amount"]) * 100, 1) if d["total"] + d["amount"] > 0 else None})
    out.sort(key=lambda x: x["date"] or "", reverse=True)

    def tot(key):
        g = defaultdict(lambda: {"amount": 0.0, "n": 0, "offered": 0.0, "projects": set()})
        for d in out:
            x = g[d[key]]
            if d["given"]:
                x["amount"] += d["amount"]
                x["n"] += 1
                x["projects"].add(d["entity_id"])
            else:
                x["offered"] += d["amount"]
        rows = [{"name": k, "amount": round(v["amount"], 2), "n": v["n"], "projects": len(v["projects"]),
                 "offered": round(v["offered"], 2)} for k, v in g.items()]
        return sorted(rows, key=lambda r: -r["amount"])
    given = [d for d in out if d["given"]]
    return {"months": months, "lines": out, "total": round(sum(d["amount"] for d in given), 2), "count": len(given),
            "offered": round(sum(d["amount"] for d in out if not d["given"]), 2),
            "by_customer": tot("customer"), "by_who": tot("who")}
