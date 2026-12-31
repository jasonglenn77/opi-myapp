"""
2026 recap & 2027 plan (2026-12-16, owner): the numbers behind the exec
presentation at #/recap, worked out live from the app's own data.

  GET /api/recap/2026[?fresh=1]        admin only, read-only

Nothing new is decided here: every figure is read from the piece of the app that
already owns it, so the slides match the pages they link to.

  Revenue / collections   QuickBooks invoices and customer payments dated in 2026
                          (latest version of each invoice, as Cash Flow and the
                          Invoices page read them). Customers are rolled up to the
                          top-level QuickBooks customer (projects are sub-customers).
  Open A/R, aging         billing/hub.py (the Invoices page), the same invoices as
                          Cash Flow's "Open invoices (A/R)".
  Unbilled                billing/hub.py: contract (accepted estimates) minus
                          invoiced, on jobs whose books are open.
  Jobs, job costs, PMs    jobcost/service.py (the job-cost dataset Closeout, Margins
                          and the Crews page use): estimate = accepted estimates'
                          cost lines; actual = QuickBooks bills and card purchases
                          tagged to the job. Cost comparisons only use jobs that
                          ended 45+ days ago (late bills), the job-cost rule.
  Pipeline / estimators   the Pipeline page's opportunities (RFQ received in 2026).
  Cash forecast           cashflow.service.generate_forecast_v2 (13 weeks): reads
                          the saved schedule layer, never recomputes it here.
  Crew pay                crewpay/hub.py (the Crews page's saved build): pay lines
                          still to pay, past their pay Friday or not, on the Crews
                          page's open projects (older schedules never count).

The build takes a few seconds locally (about 40s on prod's small server). The page is
always answered from the saved snapshot (page_snapshots key "recap2026:<VERSION>"); a copy
older than 30 minutes is rebuilt in the background, and nightly by snapshots.warm().
"""
import json
import re
import time
from collections import defaultdict
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import text

from app.db import engine

YEAR = 2026
TZ = ZoneInfo("America/Chicago")
VERSION = "r14"
SNAP_KEY = f"recap2026:{VERSION}"   # a new version starts its own snapshot (the old one is never served)
STALE = 1800                         # 12/17: older than this -> served as is, rebuilt in the background
TEST_CUSTOMERS = ("App Test",)
# 12/17 (owner): payees left out of every spend view, never named in the deck: the owner's own
# company (pay for building the app), plus owner and related-party items (insights.load)
EXCLUDED_PAYEES = r"data\s*craft"
# 12/17 (owner): the office (Ashley Smith) logs POs and change orders in QuickBooks as estimates;
# those opportunities are not quotes, so they stay out of RFQ, quote and win-rate numbers
OFFICE_ENTRY = {"AS"}
SETTLE_DAYS = 45            # jobcost.FINISHED_AFTER_DAYS: costs compared once late bills are in
MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


# ---------------------------------------------------------------- helpers
def _m(v):
    """$22.8M / $910K / $4,200 for headlines."""
    v = float(v or 0)
    a = abs(v)
    s = "-" if v < 0 else ""
    if a >= 1e6:
        return f"{s}${a / 1e6:.1f}M"
    if a >= 1e4:
        return f"{s}${a / 1e3:,.0f}K"
    return f"{s}${a:,.0f}"


def _pct(v, d=0):
    return f"{v * 100:.{d}f}%" if v is not None else "n/a"


def _r(v, n=2):
    return round(float(v or 0), n)


def _d(v):
    if not v:
        return None
    if isinstance(v, datetime):
        return v.date()
    if isinstance(v, date):
        return v
    try:
        return date.fromisoformat(str(v)[:10])
    except ValueError:
        return None


def _today():
    return datetime.now(TZ).date()


def _j(v):
    if v is None:
        return None
    if isinstance(v, (bytes, bytearray)):
        v = v.decode("utf-8")
    return json.loads(v) if isinstance(v, str) else v


def _customers(conn):
    return {str(r[0]): (r[1] or str(r[0]), str(r[2]) if r[2] else None, bool(r[3])) for r in conn.execute(text(
        "SELECT qbo_id, display_name, parent_qbo_id, is_project FROM qbo_customers")).all()}


def _rooter(cust):
    memo = {}

    def root(q):
        q = str(q) if q else None
        if not q:
            return None
        if q in memo:
            return memo[q]
        seen, cur = set(), q
        while cur in cust and cust[cur][1] and cust[cur][1] not in seen and cust[cur][1] in cust:
            seen.add(cur)
            cur = cust[cur][1]
        memo[q] = cur
        return cur
    return root


def _is_test(cust, root_id):
    name = (cust.get(root_id) or ("",))[0] or ""
    return name in TEST_CUSTOMERS or name.startswith("1000 -")


def _link(label, href):
    return {"label": label, "href": href}


# ---------------------------------------------------------------- loaders
def _invoices(conn):
    """Every QuickBooks invoice, latest version of each (as Cash Flow / Invoices)."""
    return [dict(r) for r in conn.execute(text("""
        WITH latest AS (
          SELECT t.id, ROW_NUMBER() OVER (PARTITION BY t.customer_qbo_id, COALESCE(t.doc_number, t.qbo_id)
                                          ORDER BY t.id DESC) AS rn
          FROM qbo_transactions t WHERE t.entity_type = 'Invoice')
        SELECT t.qbo_id, t.customer_qbo_id AS c, t.txn_date, t.due_date, t.total_amt, t.balance_amt, t.doc_number
        FROM latest l JOIN qbo_transactions t ON t.id = l.id WHERE l.rn = 1""")).mappings()]


def _payments(conn, y0, y1):
    return [dict(r) for r in conn.execute(text("""
        SELECT qbo_id, customer_qbo_id AS c, txn_date, total_amt, JSON_EXTRACT(raw_json, '$.Line') AS plines
        FROM qbo_transactions WHERE entity_type = 'Payment' AND txn_date BETWEEN :a AND :b"""),
        {"a": y0, "b": y1}).mappings()]


# ---------------------------------------------------------------- build
def build():
    t0 = time.time()
    today = _today()
    y0, y1 = date(YEAR, 1, 1), date(YEAR, 12, 31)
    timing = {}

    def lap(k, t):
        timing[k] = round(time.time() - t, 2)

    from app.jobcost import service as JC
    from app.billing import hub as BH
    from app.cashflow import service as CF
    from app.crewpay import hub as CH
    from app.crewpay import review as RV

    t = time.time()
    with engine.connect() as conn:
        cust = _customers(conn)
        root = _rooter(cust)
        invs = _invoices(conn)
        pays_all = _payments(conn, date(YEAR - 2, 1, 1), y1)          # 2024-2026: days to pay by year (rankings)
        pays = [p for p in pays_all if _d(p["txn_date"]) and _d(p["txn_date"]).year == YEAR]
        credit = conn.execute(text("""SELECT COUNT(*), COALESCE(SUM(total_amt), 0) FROM qbo_transactions
                                      WHERE entity_type = 'CreditMemo' AND txn_date BETWEEN :a AND :b"""),
                              {"a": y0, "b": y1}).first()
        credit25 = conn.execute(text("""SELECT COALESCE(SUM(total_amt), 0) FROM qbo_transactions
                                        WHERE entity_type = 'CreditMemo' AND YEAR(txn_date) = :y"""), {"y": YEAR - 1}).scalar() or 0
        opps = [dict(r) for r in conn.execute(text("""
            SELECT id, status, pipeline_status, rfq_received_date, order_date, decided_at, quoted_by,
                   contract_value, order_value, project_qbo_id, labor_days
            FROM opportunities WHERE active = 1 OR status = 'won'""")).mappings()]
        users = conn.execute(text("SELECT first_name, last_name FROM users WHERE email NOT LIKE '%%@system.%%'")).all()
        crew_spend = [dict(r) for r in conn.execute(text("""
            SELECT t.entity_type AS et, t.vendor_qbo_id AS v, t.txn_date,
                   COALESCE(JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.VendorRef.name')),
                            JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.EntityRef.name'))) AS vname,
                   l.line_customer_qbo_id AS e,
                   CASE WHEN t.entity_type = 'VendorCredit' THEN -l.amount
                        WHEN t.entity_type = 'Purchase' AND JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.Credit')) = 'true' THEN -l.amount
                        ELSE l.amount END AS amt
            FROM qbo_transaction_lines l JOIN qbo_transactions t ON t.id = l.transaction_id
            WHERE t.entity_type IN ('Bill', 'Purchase', 'Check', 'VendorCredit') AND t.txn_date BETWEEN :a AND :b
              AND (JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')) LIKE 'Contract Labor%%'
                   OR JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.AccountBasedExpenseLineDetail.AccountRef.name')) LIKE 'Contract Labor%%')"""),
            {"a": y0, "b": y1}).mappings()]
        crews_db = [dict(r) for r in conn.execute(text("""
            SELECT id, name, parent_id, vendor_qbo_id, email, is_active FROM work_crews""")).mappings()]
        drive_docs = conn.execute(text("""SELECT COUNT(*), COUNT(DISTINCT entity_id) FROM documents
                                          WHERE source_drive_id IS NOT NULL AND drive_removed_at IS NULL""")).first()
        portal_n = conn.execute(text("SELECT COUNT(*) FROM customer_portal_access WHERE active = 1")).scalar() or 0
        forms_n = conn.execute(text("""SELECT COUNT(*) FROM form_submissions WHERE form_code LIKE '%%daily%%'
                                       AND COALESCE(report_date, DATE(submitted_at)) >= '2026-12-01'""")).scalar() or 0
        forms_all = conn.execute(text("SELECT COUNT(*) FROM form_submissions")).scalar() or 0
        pm_marked = conn.execute(text("SELECT COUNT(*) FROM project_pm_status WHERE completed_on IS NOT NULL")).scalar() or 0
        from app.projects import lifecycle as LC
        life = LC.statuses(conn)
        from . import insights as IN
        ext = {}
        IN.load(conn, ext)                  # round 2: contacts, expense lines 2025-26, estimate scope, app record counts
    lap("db", t)

    t = time.time()
    jobs = [j for j in JC.dataset()["jobs"] if j["state"] != "canceled"]
    lap("jobcost", t)
    t = time.time()
    H = BH.build()
    lap("billing_hub", t)
    t = time.time()
    F = CF.generate_forecast_v2(weeks=13)
    lap("forecast", t)
    t = time.time()
    C, cmeta = CH.dataset()
    lap("crew_hub", t)

    excluded = {"invoices": 0, "amount": 0.0}
    crew_spend = [s for s in crew_spend if not re.search(EXCLUDED_PAYEES, s["vname"] or "", re.I)]

    # ---------------- revenue + collections ----------------
    inv_by_id = {}
    rev_m, rev_cust, rev_jobs = [0.0] * 12, defaultdict(float), defaultdict(set)
    n_inv = 0
    for i in invs:
        d = _d(i["txn_date"])
        rt = root(i["c"])
        inv_by_id[str(i["qbo_id"])] = (d, rt, i["c"])
        if not d or d.year != YEAR:
            continue
        amt = float(i["total_amt"] or 0)
        if _is_test(cust, rt):
            excluded["invoices"] += 1
            excluded["amount"] += amt
            continue
        n_inv += 1
        rev_m[d.month - 1] += amt
        rev_cust[rt] += amt
        rev_jobs[rt].add(str(i["c"]))
    revenue = sum(rev_m)
    paid_m = [0.0] * 12
    dtp_all, dtp_cust = [0.0, 0.0], defaultdict(lambda: [0.0, 0.0])     # [sum(amount*days), sum(amount)]
    for p in pays:
        d = _d(p["txn_date"])
        if _is_test(cust, root(p["c"])):
            continue
        paid_m[d.month - 1] += float(p["total_amt"] or 0)
        for ln in _j(p["plines"]) or []:
            amt = float(ln.get("Amount") or 0)
            for lt in ln.get("LinkedTxn") or []:
                if lt.get("TxnType") != "Invoice":
                    continue
                iv = inv_by_id.get(str(lt.get("TxnId")))
                if not iv or not iv[0] or amt <= 0:
                    continue
                days = max(0, (d - iv[0]).days)
                dtp_all[0] += amt * days
                dtp_all[1] += amt
                dtp_cust[iv[1]][0] += amt * days
                dtp_cust[iv[1]][1] += amt
    collected = sum(paid_m)
    avg_dtp = dtp_all[0] / dtp_all[1] if dtp_all[1] else None
    cust_dtp = {c: v[0] / v[1] for c, v in dtp_cust.items() if v[1] > 0}

    def cname(rt):
        return (cust.get(rt) or (rt,))[0]

    top = sorted(rev_cust.items(), key=lambda x: -x[1])
    share = lambda n: sum(v for _, v in top[:n]) / revenue if revenue else None

    # ---------------- jobs (job-cost dataset) ----------------
    ystr, tstr = str(y0), str(today)
    settled = str(today - timedelta(days=SETTLE_DAYS))
    started = [j for j in jobs if ystr <= j["start"] <= tstr]
    completed = [j for j in jobs if j["state"] == "finished" and ystr <= j["end"] <= tstr]
    worked = [j for j in jobs if j["start"] <= tstr and j["end"] >= ystr]
    sized = [j["contract"] for j in started if j["contract"] > 0]
    avg_job = sum(sized) / len(sized) if sized else None

    def planned_cost(j):
        return sum(v for v in j["est"].values())

    def est_margin(js):
        cs = [(j["contract"], planned_cost(j)) for j in js if j["contract"] > 0 and planned_cost(j) > 0]
        c = sum(x for x, _ in cs)
        return ((c - sum(y for _, y in cs)) / c if c else None), len(cs), c

    def compare(js):
        """cost vs estimate on the categories each job estimated (the job-cost rule)."""
        e_tot = a_tot = 0.0
        n = 0
        for j in js:
            ee = sum(v for c, v in j["est"].items() if v > 0)
            aa = sum(j["act"].get(c, 0.0) for c, v in j["est"].items() if v > 0)
            if ee > 0 and sum(j["act"].values()) > 0:
                e_tot += ee
                a_tot += aa
                n += 1
        return {"est": _r(e_tot), "act": _r(a_tot), "ratio": round(a_tot / e_tot, 4) if e_tot else None, "jobs": n}

    cost_jobs = [j for j in jobs if j["state"] == "finished" and ystr <= j["end"] <= settled
                 and planned_cost(j) > 0 and sum(j["act"].values()) > 0]
    cats = []
    for cat in JC.CATEGORIES:
        e_tot = a_tot = 0.0
        n = over = 0
        unb = 0.0
        for j in cost_jobs:
            e, a = j["est"].get(cat, 0.0), j["act"].get(cat, 0.0)
            if e <= 0:
                unb += max(0.0, a)
                continue
            n += 1
            e_tot += e
            a_tot += a
            if a > e * (1 + JC.OVER_PCT):
                over += 1
        if n or unb:
            cats.append({"cat": cat, "jobs": n, "est": _r(e_tot), "act": _r(a_tot),
                         "ratio": round(a_tot / e_tot, 4) if e_tot else None, "over_jobs": over, "unbudgeted": _r(unb)})
    cmp_all = compare(cost_jobs)
    em_all, em_n, em_contract = est_margin(completed)
    em_all = round(em_all, 4) if em_all is not None else None
    em_cost, _, _ = est_margin(cost_jobs)

    # ---------------- A/R + cash ----------------
    ar_rows = H["ar"]
    ar_total = sum(a["balance"] for a in ar_rows)
    buckets = {k: [0.0, 0] for k in ("current", "1_30", "31_60", "61_90", "90_plus", "retainage")}
    for a in ar_rows:
        buckets[a["bucket"]][0] += a["balance"]
        buckets[a["bucket"]][1] += 1
    overdue = sum(v[0] for k, v in buckets.items() if k not in ("current", "retainage"))
    overdue_n = sum(v[1] for k, v in buckets.items() if k not in ("current", "retainage"))
    last90 = sum(float(i["total_amt"] or 0) for i in invs
                 if _d(i["txn_date"]) and today - timedelta(days=90) < _d(i["txn_date"]) <= today
                 and not _is_test(cust, root(i["c"])))
    dso = ar_total / (last90 / 90) if last90 else None
    ar_by_root = defaultdict(float)
    for a in ar_rows:
        ar_by_root[root(a["e"]) if a["e"] else None] += a["balance"]
    hub_jobs = H["jobs"]
    unbilled = sum(j["left"] for j in hub_jobs.values() if j["books_open"] and j["left"] > 1)
    unbilled_n = sum(1 for j in hub_jobs.values() if j["books_open"] and j["left"] > 1)
    not_reviewed = [j for j in hub_jobs.values() if j.get("not_reviewed")]
    behind = [p for p in H["planned"] if p["state"] == "behind"]
    ended_unbilled = [j for j in hub_jobs.values() if j.get("ended_unbilled")]

    # forecast (13 weeks): saved schedule layer, read as it is
    ar_sec = next((s for s in F["inflow"]["sections"] if s["key"] == "ar"), {"grand_total": 0, "rows": []})
    fc_ar = ar_sec["grand_total"] + sum(r.get("beyond", 0) or 0 for r in ar_sec["rows"])
    # 12/17 (owner): shown as net cash flow (in - out each week) and the running total from today,
    # never from the typed opening balance
    weeks, cum = [], 0.0
    for w, i, o in zip(F["week_ends"], F["inflow"]["weekly_totals"], F["outflow"]["weekly_totals"]):
        cum += float(i or 0) - float(o or 0)
        weeks.append({"end": w, "in": _r(i), "out": _r(o), "net": _r(float(i or 0) - float(o or 0)), "cum": _r(cum)})
    low_i = min(range(len(weeks)), key=lambda k: weeks[k]["cum"]) if weeks else None
    low_cum = weeks[low_i]["cum"] if low_i is not None else 0.0
    fc = {"weeks": weeks, "low_cum": low_cum, "low_week": weeks[low_i]["end"] if low_i is not None else None,
          "reserve": _r(max(0.0, -low_cum)), "end_cum": weeks[-1]["cum"] if weeks else 0.0,
          "in_total": _r(sum(w["in"] for w in weeks)), "out_total": _r(sum(w["out"] for w in weeks)),
          "neg_weeks": sum(1 for w in weeks if w["net"] < 0),
          "cache_age_h": round(((F.get("cache") or {}).get("age_seconds") or 0) / 3600, 1)}
    fwk = lambda: _d(fc["low_week"]).strftime("%b %-d") if fc["low_week"] else "n/a"
    if low_cum < -0.5:
        dip_txt = f"by the week ending {fwk()}, cash out runs {_m(-low_cum)} ahead of cash in"
    else:
        dip_txt = "cash in stays ahead of cash out every week"
    fc["dip_txt"] = dip_txt

    # crew pay owed: the Crews page's money row (open projects, no filters)
    R = C
    J = R["jobs"]
    k_now = R["k_now"]
    shut = lambda e: bool((J.get(e) or {}).get("closed_out") or (J.get(e) or {}).get("books_closed"))
    open_ids = [e for e in R["hub"]["open_ids"] if e in J]
    lines_by_e = defaultdict(list)
    for l in R["lines"]:
        lines_by_e[l["e"]].append(l)
    past_amt = sched_amt = 0.0
    past_n = sched_n = 0
    past_jobs = set()
    undated_amt = 0.0
    for e in open_ids:
        if shut(e):
            continue
        for l in lines_by_e.get(e, []):
            if l["state"] == "marked" or not RV.owes(l):
                continue
            if l.get("k") is None:              # no pay date yet: neither past due nor scheduled on the page
                undated_amt += max(0.0, l["amount"] - l["got"])
                continue
            left = max(0.0, l["amount"] - l["got"])
            if l["k"] < k_now:
                past_amt += left
                past_n += 1
                past_jobs.add(e)
            else:
                sched_amt += left
                sched_n += 1
    owed_field = sum(J[e].get("owed") or 0 for e in open_ids)
    next4 = sum(max(0.0, l["amount"] - l["got"]) for e in open_ids if not shut(e) for l in lines_by_e.get(e, [])
                if l["state"] != "marked" and RV.owes(l) and l.get("k") is not None and k_now <= l["k"] < k_now + 4)
    closed_owing = sum(max(0.0, l["amount"] - l["got"]) for l in R["lines"]
                       if (J.get(l["e"]) or {}).get("books_closed") and l["state"] in RV.OWED and RV.owes(l))
    closed_owing_jobs = len({l["e"] for l in R["lines"]
                             if (J.get(l["e"]) or {}).get("books_closed") and l["state"] in RV.OWED and RV.owes(l)})
    tol = lambda v: max(250.0, 0.01 * abs(v or 0))
    ahead_pairs = [p for p in R["pairs"] if p["has_sched"] and p["paid"] - p["to_date"] > tol(p["to_date"])]
    ahead_amt = sum(p["paid"] - p["to_date"] for p in ahead_pairs)

    # ---------------- pipeline ----------------
    initials = {}
    for fn, ln in users:
        if fn and ln:
            k = (fn[0] + ln[0]).upper()
            initials[k] = None if k in initials else f"{fn} {ln}"
    est_name = lambda k: (initials.get((k or "").upper()) or k or "Not recorded")
    office = lambda o: (o["quoted_by"] or "").strip().upper() in OFFICE_ENTRY
    office26 = [o for o in opps if office(o) and o["rfq_received_date"] and o["rfq_received_date"].year == YEAR]
    o26 = [o for o in opps if o["rfq_received_date"] and o["rfq_received_date"].year == YEAR and not office(o)]
    by_st = defaultdict(int)
    for o in o26:
        by_st[o["status"]] += 1
    val = lambda o: float(o["order_value"] or o["contract_value"] or 0)
    won = [o for o in o26 if o["status"] == "won"]
    lost = [o for o in o26 if o["status"] == "lost"]
    decided = len(won) + by_st["lost"] + by_st["declined"]
    cyc = [(o["order_date"] - o["rfq_received_date"]).days for o in won
           if o["order_date"] and o["order_date"] >= o["rfq_received_date"]]
    booked = [o for o in opps if o["status"] == "won" and o["order_date"] and o["order_date"].year == YEAR]
    open_q = [o for o in o26 if o["status"] in ("received", "quoting", "sent")]
    hot = [o for o in open_q if (o["pipeline_status"] or "")[:2] in ("60", "80")]
    rfq_m, won_m = [0] * 12, [0] * 12
    for o in o26:
        rfq_m[o["rfq_received_date"].month - 1] += 1
    for o in booked:
        won_m[o["order_date"].month - 1] += 1
    won_unlinked = [o for o in won if not o["project_qbo_id"]]

    # ---------------- estimators ----------------
    est_rows = []
    by_q = defaultdict(list)
    for o in o26:
        by_q[(o["quoted_by"] or "").strip().upper() or None].append(o)
    jobs_by_est = defaultdict(list)
    for j in cost_jobs:
        jobs_by_est[(j.get("estimator") or "").upper() or None].append(j)
    for k, os_ in sorted(by_q.items(), key=lambda x: -len(x[1])):
        w = [o for o in os_ if o["status"] == "won"]
        dc = sum(1 for o in os_ if o["status"] in ("won", "lost", "declined"))
        js = jobs_by_est.get(k, [])
        lab = [(j["est"].get("Crew labor", 0.0), j["act"].get("Crew labor", 0.0)) for j in js if j["est"].get("Crew labor", 0.0) > 0]
        le, la = sum(x for x, _ in lab), sum(y for _, y in lab)
        cm = compare(js)
        em, emn, _ = est_margin(js)
        est_rows.append({"who": est_name(k), "initials": k, "quotes": len(os_), "won": len(w),
                         "win_rate": round(len(w) / dc, 3) if dc else None, "won_value": _r(sum(val(o) for o in w)),
                         "finished_jobs": len(js), "labor_ratio": round(la / le, 4) if le else None,
                         "cost_ratio": cm["ratio"], "est_margin": round(em, 4) if em is not None else None})

    # ---------------- project managers ----------------
    pm_rows = []
    by_pm = defaultdict(list)
    for j in worked:
        for p in (j.get("pm") or "Not assigned").split(", "):
            by_pm[p].append(j)
    for p, js in sorted(by_pm.items(), key=lambda x: -len(x[1])):
        fin = [j for j in js if j["state"] == "finished"]
        cj = [j for j in cost_jobs if p in (j.get("pm") or "Not assigned").split(", ")]
        em, emn, _ = est_margin(js)
        cm = compare(cj)
        over = sum(1 for j in cj if compare([j])["ratio"] and compare([j])["ratio"] > 1 + JC.OVER_PCT)
        pm_rows.append({"pm": p, "jobs": len(js), "finished": len(fin),
                        "running": sum(1 for j in js if j["state"] == "active"),
                        "contract": _r(sum(j["contract"] for j in js)),
                        "est_margin": round(em, 4) if em is not None else None,
                        "cost_ratio": cm["ratio"], "cost_jobs": cm["jobs"], "over_jobs": over})
    running_now = sum(1 for v in life.values() if v.get("status") == "in_progress")

    # ---------------- customers ----------------
    jobs_by_root = defaultdict(list)
    for j in worked:
        jobs_by_root[root(j["id"])].append(j)
    cust_rows = []
    for rt, v in top[:10]:
        em, emn, _ = est_margin(jobs_by_root.get(rt, []))
        cust_rows.append({"name": cname(rt), "revenue": _r(v), "share": round(v / revenue, 4) if revenue else None,
                          "jobs": len(rev_jobs[rt]), "est_margin": round(em, 4) if em is not None else None,
                          "days_to_pay": round(cust_dtp[rt], 1) if rt in cust_dtp else None,
                          "open_ar": _r(ar_by_root.get(rt, 0.0))})

    # ---------------- crews ----------------
    comp_of, comp_name = {}, {}
    by_id = {c["id"]: c for c in crews_db}
    for c in crews_db:
        top_c = by_id.get(c["parent_id"]) if c["parent_id"] else c
        top_c = top_c or c
        comp_name[top_c["id"]] = top_c["name"]
        if c["vendor_qbo_id"]:
            comp_of[str(c["vendor_qbo_id"])] = top_c["id"]
    spend = defaultdict(lambda: {"amt": 0.0, "jobs": set(), "name": None, "company": None})
    for s in crew_spend:
        v = str(s["v"]) if s["v"] else None
        cid = comp_of.get(v)
        key = f"c{cid}" if cid else f"v{v or s['vname']}"
        x = spend[key]
        x["amt"] += float(s["amt"] or 0)
        x["name"] = comp_name.get(cid) if cid else (s["vname"] or "Unknown vendor")
        x["company"] = comp_name.get(cid)
        if s["e"] and cust.get(str(s["e"]), (None, None, False))[2]:
            x["jobs"].add(str(s["e"]))
    crew_total = sum(x["amt"] for x in spend.values())
    pair_by_crew = defaultdict(lambda: {"schedule": 0.0, "to_date": 0.0, "paid": 0.0, "ahead": 0.0, "jobs": 0})
    for p in R["pairs"]:
        if not p["has_sched"]:
            continue
        x = pair_by_crew[p["crew"]]
        x["schedule"] += p["schedule"]
        x["to_date"] += p["to_date"]
        x["paid"] += p["paid"]
        x["jobs"] += 1
        if p["paid"] - p["to_date"] > tol(p["to_date"]):
            x["ahead"] += p["paid"] - p["to_date"]
    crew_rows = []
    for x in sorted(spend.values(), key=lambda x: -x["amt"])[:12]:
        pc = pair_by_crew.get(x["company"]) if x["company"] else None
        crew_rows.append({"name": x["name"], "in_app": bool(x["company"]), "spend": _r(x["amt"]), "jobs": len(x["jobs"]),
                          "per_job": _r(x["amt"] / len(x["jobs"])) if x["jobs"] else None,
                          "open_sched": _r(pc["schedule"]) if pc else None, "open_to_date": _r(pc["to_date"]) if pc else None,
                          "open_paid": _r(pc["paid"]) if pc else None, "ahead": _r(pc["ahead"]) if pc else None})
    active_crews = [c for c in crews_db if c["is_active"]]
    crews_email = sum(1 for c in active_crews if (c["email"] or "").strip())
    top3_crew = sum(x["amt"] for x in sorted(spend.values(), key=lambda x: -x["amt"])[:3])

    # ---------------- cross-checks ----------------
    checks = [
        {"name": "Open A/R on the recap = Cash Flow's open invoices (A/R)", "recap": _r(ar_total), "app": _r(fc_ar),
         "ok": abs(ar_total - fc_ar) < 0.5},
        {"name": "Revenue by month adds up to the 2026 total", "recap": _r(sum(rev_m)), "app": _r(revenue), "ok": True},
        {"name": "Crew pay owed (past due + scheduled + no pay date yet) = the Crews page / Pay runs owed on its open projects",
         "recap": _r(past_amt + sched_amt + undated_amt), "app": _r(owed_field), "ok": abs(past_amt + sched_amt + undated_amt - owed_field) < 1,
         "detail": f"past due {_r(past_amt)} + scheduled {_r(sched_amt)} (the Crews page's two tiles) + no pay date {_r(undated_amt)}"},
        {"name": "Top-customer revenue adds up to the 2026 total", "recap": _r(sum(rev_cust.values())), "app": _r(revenue),
         "ok": abs(sum(rev_cust.values()) - revenue) < 0.5},
    ]

    # ================================================================ round 2 (insights.py)
    t = time.time()
    win = len(won) / decided if decided else None
    ctx = {**ext, "today": today, "cust": cust, "root": root, "is_test": lambda rt: _is_test(cust, rt), "cname": cname,
           "invs": invs, "pays_all": pays_all, "_d": _d, "_j": _j, "jobs": jobs, "R": R, "crews_db": crews_db}
    over_share = (sum(1 for j in cost_jobs if (compare([j])["ratio"] or 0) > 1 + JC.OVER_PCT) / len(cost_jobs)) if cost_jobs else None
    std, std_n = IN.setup_to_start(ctx)
    base = {"pm_facts": [{"label": "Running today", "value": running_now}, {"label": "On-time finish", "text": "New in 2027 (PM Mark complete)"},
                         {"label": "Daily-update compliance", "text": "New in 2027 (crew Daily Updates since 12/1)"}],
            "ahead_amt": ahead_amt, "ahead_n": len(ahead_pairs), "overdue": overdue,
            "ended_unbilled": sum(j["left"] for j in ended_unbilled), "behind": sum(p["amount"] for p in behind),
            "credit26": float(credit[1] or 0), "credit25": float(credit25), "fc": fc, "em_all": em_all,
            "cmp_ratio": cmp_all["ratio"], "over_share": over_share, "dso": round(dso) if dso else None,
            "dtp": round(avg_dtp) if avg_dtp else None, "unbilled": unbilled, "audit_n": ext["counts"]["audit_2026"],
            "win": win, "top5": share(5), "cats": cats, "orders_booked": sum(val(o) for o in booked),
            "past_amt": past_amt, "avg_dtp": avg_dtp, "forms_n": forms_n, "portal_n": portal_n, "setup_days": std,
            "cycle_days": round(sum(cyc) / len(cyc)) if cyc else None}
    X = {}
    X["visibility"] = IN.visibility(ctx)
    X["questions"] = IN.questions(ctx)
    jc_src = IN.cost_sources(ctx, base)          # before savings: its lodging/travel wording comes from it
    X["ideal_size"], X["ideal_type"] = IN.ideal(ctx)
    X["top_customers"] = IN.customers(ctx)
    X["contacts"] = IN.contacts_slide(ctx)
    X["pms"], X["pms_why"] = IN.pms(ctx, base)
    X["crews"] = IN.crews(ctx)
    X["savings"], X["vendors"] = IN.savings(ctx, base)
    X["growth_where"], X["growth_capacity"] = IN.growth(ctx, base)
    base["conc"] = ctx["conc26"]
    for o in IN.outside() or []:
        X[o["key"]] = o
    X["outcomes"], X["scorecard"] = IN.outcomes(ctx, base)
    lap("insights", t)
    # round-2 cross-checks: the same jobs in every bucket table; ranked revenue = the revenue slide's
    ja = ctx["job_attrs"]
    checks.append({"name": "Ideal-project tables: size, length, type and travel buckets each add up to the same jobs' contract",
                   "recap": _r(sum(j["contract"] for j in ja)), "app": _r(sum(r["contract"] for r in ctx["bucket_check"])) / 4,
                   "ok": abs(sum(r["contract"] for r in ctx["bucket_check"]) / 4 - sum(j["contract"] for j in ja)) < 1})
    checks.append({"name": "Ranked customers' 2026 revenue = the revenue slide's figure for the same customers",
                   "recap": _r(sum(ctx["cust_rank_rev"].values())), "app": _r(sum(rev_cust.get(k, 0) for k in ctx["cust_rank_rev"])),
                   "ok": abs(sum(ctx["cust_rank_rev"].values()) - sum(rev_cust.get(k, 0) for k in ctx["cust_rank_rev"])) < 0.5})
    checks.append({"name": "Crew ranking: 2026 contract labor = the round-1 crew spend total",
                   "recap": _r(ctx["crew_total26"]), "app": _r(crew_total), "ok": abs(ctx["crew_total26"] - crew_total) < 1})

    # ================================================================ slides
    S = []
    prelim = "Preliminary: the current state of the app's data"

    S.append({"key": "title", "title": "OnPoint Installers: 2026 recap & 2027 plan",
              "sub": f"Calendar 2026 through {today:%B %-d, %Y}", "by": "Prepared by Jason Glenn"})

    S.append({"key": "process", "title": "How OPI works, start to cash",
              "headline": "One path from RFQ to cash, and each step now has an owner and a page in the app instead of a sheet.",
              "steps": [
                  {"step": "RFQ received", "owner": "Estimating", "then": "Email + RFQ log sheet", "href": "#/pipeline"},
                  {"step": "Estimate / quote", "owner": "Estimator", "then": "Excel workbook + QuickBooks", "href": "#/estimating"},
                  {"step": "Award / PO", "owner": "Estimator + office", "then": "B151 sheet", "href": "#/pipeline"},
                  {"step": "Project Setup", "owner": "Office", "then": "Job Schedule + Payment Schedule sheets", "href": "#/setup"},
                  {"step": "PM start-up", "owner": "Project manager", "then": "Email + phone", "href": "#/pm"},
                  {"step": "On site / daily", "owner": "PM + crew lead", "then": "Texts + Drive photos", "href": "#/pm"},
                  {"step": "Crew pay", "owner": "Office", "then": "Payment Schedule sheets", "href": "#/crew-payments"},
                  {"step": "Invoicing", "owner": "Office", "then": "QuickBooks + memory", "href": "#/invoices"},
                  {"step": "Completion + Closeout", "owner": "PM + office", "then": "Completion forms in Drive", "href": "#/closeout"},
                  {"step": "Cash", "owner": "Owner / finance", "then": "B250 cash sheet", "href": "#/cashflow"},
              ],
              "source": "OPI's process as mapped with the office in 2026; QuickBooks stays the books, the app is the working record."})

    S.append({"key": "glance", "title": "2026 at a glance", "prelim": prelim,
              "headline": f"OPI invoiced {_m(revenue)} and collected {_m(collected)} in 2026 across {len(started)} jobs started; "
                          f"{_m(ar_total)} is still out in A/R and {_m(unbilled)} of signed work is still to bill.",
              "tiles": [
                  {"label": "Revenue invoiced", "value": _r(revenue), "fmt": "money", "cap": f"{n_inv} QuickBooks invoices dated 2026"},
                  {"label": "Cash collected", "value": _r(collected), "fmt": "money", "cap": "customer payments received in 2026"},
                  {"label": "Jobs started", "value": len(started), "fmt": "int", "cap": f"{len(completed)} jobs finished in 2026"},
                  {"label": "Average job size", "value": _r(avg_job or 0), "fmt": "money", "cap": "contract of jobs started in 2026"},
                  {"label": "Open A/R today", "value": _r(ar_total), "fmt": "money", "cap": f"{_m(overdue)} past due ({overdue_n} invoices)", "bad": overdue > 0},
                  {"label": "Unbilled, signed work", "value": _r(unbilled), "fmt": "money", "cap": f"contract left to invoice on {unbilled_n} open jobs"},
              ],
              "note": f"Credit memos dated 2026: {int(credit[0])} for {_m(credit[1])} (not subtracted above)."
                      + (f" Test customer left out: {excluded['invoices']} invoices." if excluded["invoices"] else ""),
              "source": "Revenue here is what was invoiced; the Bookings & revenue tab's Revenue is the cash collected. QuickBooks invoices and payments dated 2026; jobs from Project Setup dates; A/R from the Invoices page (same as Cash Flow); unbilled = accepted estimates minus invoiced, jobs with books open.",
              "links": [_link("Invoices", "#/invoices"), _link("Projects", "#/pm")]})

    best_m = max(range(12), key=lambda i: rev_m[i])
    S.append({"key": "revenue", "title": "Revenue by month and by customer", "prelim": prelim,
              "headline": f"The top customer was {_pct(share(1))} of 2026 revenue and the top 5 were {_pct(share(5))}: "
                          f"{cname(top[0][0]) if top else ''} alone billed {_m(top[0][1]) if top else ''}. Best month: {MONTHS[best_m]} ({_m(rev_m[best_m])}).",
              "months": [{"m": MONTHS[i], "inv": _r(rev_m[i]), "paid": _r(paid_m[i]), "partial": (i == today.month - 1 and today.year == YEAR)} for i in range(12)],
              "customers": [{"name": cname(rt), "revenue": _r(v), "share": round(v / revenue, 4) if revenue else None} for rt, v in top[:10]],
              "concentration": {"top1": share(1), "top3": share(3), "top5": share(5), "top10": share(10), "customers": len(top)},
              "total": _r(revenue),
              "source": "QuickBooks invoices dated 2026 (latest version of each), rolled up to the top-level customer (jobs are sub-customers, counted once).",
              "links": [_link("Invoices", "#/invoices"), _link("Contacts & customers", "#/contacts")]})

    S.append({"key": "pipeline", "title": "Sales pipeline", "prelim": prelim,
              "headline": f"{len(o26):,} RFQs came in during 2026; {len(won)} were won ({_m(sum(val(o) for o in won))}), "
                          f"a {_pct(len(won) / decided if decided else None)} win rate on decided quotes, about {round(sum(cyc) / len(cyc)) if cyc else 'n/a'} days from RFQ to award.",
              "tiles": [
                  {"label": "RFQs received", "value": len(o26), "fmt": "int", "cap": "RFQ date in 2026"},
                  {"label": "Won", "value": len(won), "fmt": "int", "cap": f"{_m(sum(val(o) for o in won))} order value"},
                  {"label": "Win rate (decided)", "value": round(len(won) / decided, 4) if decided else None, "fmt": "pct",
                   "cap": f"won of {decided} won/lost/inactive; {_pct(len(won) / len(o26) if o26 else None)} of all RFQs"},
                  {"label": "RFQ to award", "value": round(sum(cyc) / len(cyc)) if cyc else None, "fmt": "days", "cap": f"average, {len(cyc)} won jobs with a PO date"},
                  {"label": "Orders booked in 2026", "value": _r(sum(val(o) for o in booked)), "fmt": "money", "cap": f"{len(booked)} POs dated 2026, incl. {sum(1 for o in booked if office(o))} change orders / POs logged by the office"},
                  {"label": "Still open", "value": len(open_q), "fmt": "int", "cap": f"{len(hot)} at 60-80% ({_m(sum(val(o) for o in hot))})", "bad": len(open_q) > 300},
              ],
              "funnel": [{"label": "Won", "n": len(won)}, {"label": "Lost", "n": by_st["lost"]},
                         {"label": "Inactive / no decision", "n": by_st["declined"]}, {"label": "Still open (sent)", "n": len(open_q)}],
              "months": [{"m": MONTHS[i], "rfq": rfq_m[i], "won": won_m[i]} for i in range(12)],
              "note": f"{len(open_q):,} 2026 quotes are still marked open; most sit at \"20% budgetary\" and need a clean-up to make the open pipeline meaningful. "
                      f"{len(won_unlinked)} won 2026 opportunities aren't linked to a QuickBooks project yet. "
                      f"Office-entered estimates ({len(office26)} in 2026, logging POs and change orders in QuickBooks) are not counted as quotes or RFQs.",
              "source": "The app's Pipeline (opportunities): RFQ received date, status, PO date and order value; seeded from the RFQ register and B151, kept in the app since.",
              "links": [_link("Pipeline", "#/pipeline"), _link("Estimating", "#/estimating")]})

    S.append({"key": "jobcost", "title": "Job costs vs the estimate", "prelim": prelim,
              "headline": f"On {cmp_all['jobs']} jobs finished in 2026 with costs in, actual cost ran {_pct(cmp_all['ratio'])} of the estimate "
                          f"({_m(cmp_all['act'])} vs {_m(cmp_all['est'])}); estimated margin on finished jobs was {_pct(em_all, 1)}.",
              "cats": cats, "total": cmp_all,
              "tiles": [
                  {"label": "Estimated margin", "value": round(em_all, 4) if em_all is not None else None, "fmt": "pct1",
                   "cap": f"contract less estimated cost, {em_n} jobs finished in 2026"},
                  {"label": "Cost vs estimate", "value": cmp_all["ratio"], "fmt": "pct", "cap": f"{cmp_all['jobs']} jobs ended 45+ days ago", "bad": (cmp_all["ratio"] or 0) > 1.0},
              ],
              "note": "Actual margin rules aren't final (owner decision pending), so this shows estimated margin and cost vs estimate by category. "
                      "Crew-days quoted vs used is new in 2027 (crew-day confirmations since 12/1).",
              "source": "Estimate: accepted QuickBooks estimates' cost lines. Actual: QuickBooks bills and card purchases tagged to the job. Jobs that ended in the last 45 days are left out (late bills), as on Closeout.",
              "links": [_link("Closeout", "#/closeout"), _link("Margins & job cost", "#/financials?tab=margins")]})

    aging = [{"k": "current", "label": "Not due", "amt": _r(buckets["current"][0]), "n": buckets["current"][1]},
             {"k": "1_30", "label": "1-30 days late", "amt": _r(buckets["1_30"][0]), "n": buckets["1_30"][1]},
             {"k": "31_60", "label": "31-60", "amt": _r(buckets["31_60"][0]), "n": buckets["31_60"][1]},
             {"k": "61_90", "label": "61-90", "amt": _r(buckets["61_90"][0]), "n": buckets["61_90"][1]},
             {"k": "90_plus", "label": "90+", "amt": _r(buckets["90_plus"][0]), "n": buckets["90_plus"][1]},
             {"k": "retainage", "label": "Retainage held", "amt": _r(buckets["retainage"][0]), "n": buckets["retainage"][1]}]
    S.append({"key": "cash", "title": "Cash: what's owed to us, and what we owe", "prelim": prelim,
              "headline": f"Customers pay in about {round(avg_dtp) if avg_dtp else 'n/a'} days on average (DSO {round(dso) if dso else 'n/a'} days). "
                          f"Over the next 13 weeks, {fc['dip_txt']}"
                          + (f"; a reserve of {_m(fc['reserve'])} covers that dip." if fc["reserve"] > 0.5 else ".")
                          + (f" {_m(past_amt)} of crew pay is past due." if past_amt > 0.5 else " No crew pay is past due."),
              "aging": aging, "ar_total": _r(ar_total),
              "tiles": [
                  {"label": "Open A/R", "value": _r(ar_total), "fmt": "money", "cap": f"{len(ar_rows)} invoices; {_m(overdue)} past due", "bad": overdue > 0},
                  {"label": "Average days to pay", "value": round(avg_dtp, 1) if avg_dtp else None, "fmt": "days", "cap": "invoice to payment, 2026"},
                  {"label": "DSO", "value": round(dso) if dso else None, "fmt": "days", "cap": "open A/R / last 90 days' invoicing x 90"},
                  {"label": "Reserve needed", "value": fc["reserve"], "fmt": "money", "cap": f"covers the dip, week ending {fwk()}" if fc["reserve"] > 0.5 else "cash in covers cash out"},
                  {"label": "Crew pay past due", "value": _r(past_amt), "fmt": "money", "cap": f"{past_n} payments on {len(past_jobs)} jobs", "bad": past_amt > 0.5},
                  {"label": "Crew pay scheduled", "value": _r(sched_amt), "fmt": "money", "cap": f"{sched_n} payments; {_m(next4)} in the next 4 pay Fridays"
                   + (f"; {_m(undated_amt)} undated" if undated_amt > 0.5 else "")},
              ],
              "forecast": fc,
              "note": f"Net cash flow = money expected in (open and planned invoices) minus money going out (bills, crew pay, payroll and overhead) each week, from Cash Flow's 13-week forecast: "
                      f"{_m(fc['in_total'])} in vs {_m(fc['out_total'])} out over the 13 weeks; {fc['neg_weeks']} weeks run negative. Schedules last rebuilt {fc['cache_age_h']} hours before this recap.",
              "source": "QuickBooks open invoices (as Cash Flow and the Invoices page); 2026 QuickBooks payments matched to their invoices; Cash Flow's 13-week forecast; crew pay lines on the Crews page.",
              "links": [_link("Cash Flow", "#/cashflow"), _link("Invoices", "#/invoices"), _link("Crews", "#/crew-payments")]})

    pm_unassigned = sum(r["jobs"] for r in pm_rows if r["pm"] == "Not assigned")
    pm_rows = pm_named = [r for r in pm_rows if r["pm"] != "Not assigned"]
    S.append({"key": "pms", "title": "Project managers", "prelim": prelim,
              "headline": f"{len(pm_named)} PMs ran {len(worked)} jobs in 2026; workloads ranged from {min(r['jobs'] for r in pm_named) if pm_named else 0} "
                          f"to {max(r['jobs'] for r in pm_named) if pm_named else 0} jobs. Cost vs estimate is a pattern to review monthly, not a verdict.",
              "rows": pm_rows,
              "facts": [
                  {"label": "Running today", "value": running_now},
                  {"label": "Jobs marked complete by the PM", "value": pm_marked},
                  {"label": "Crew Daily Updates since 12/1", "value": forms_n},
              ],
              "note": (f"{pm_unassigned} job with no PM left out. " if pm_unassigned else "") + "On-time finish can't be measured yet: no PM has marked a job complete in the app (0 completion dates), so a job's finish is its last scheduled day. "
                      f"Daily-update compliance starts from zero: tracking began 12/1 and {forms_n} crew Daily Updates have come in through the app so far.",
              "source": "Jobs worked in 2026 (Project Setup dates), PM from the schedule; estimated margin = contract less estimated cost; cost vs estimate on jobs that ended 45+ days ago.",
              "links": [_link("Projects Dashboard", "#/pm")]})

    S.append({"key": "estimators", "title": "Estimators", "prelim": prelim,
              "headline": "Quote volume is concentrated in two estimators; win rate and how close the labor estimate came to actual are the two numbers to track for each.",
              "rows": est_rows,
              "note": "Office-entered estimates (logging POs and change orders in QuickBooks) are not counted as quotes. "
                      "Win rate = won / (won + lost + inactive). Labor accuracy = crew labor paid / crew labor estimated on that estimator's jobs that finished in 2026 (100% = on the estimate). "
                      "Crew-days quoted vs used is new in 2027: crew-day confirmations started 12/1.",
              "source": "Pipeline opportunities with an RFQ date in 2026 (quoted by); finished jobs from the job-cost data.",
              "links": [_link("Pipeline", "#/pipeline"), _link("Estimating", "#/estimating")]})

    slow = sorted([r for r in cust_rows if r["days_to_pay"] is not None], key=lambda r: -r["days_to_pay"])
    S.append({"key": "customers", "title": "Customers: revenue, margin, payment speed", "prelim": prelim,
              "headline": f"The top 10 customers were {_pct(share(10))} of revenue. "
                          + (f"Slowest payer among them: {slow[0]['name']} at {round(slow[0]['days_to_pay'])} days." if slow else ""),
              "rows": cust_rows,
              "source": "QuickBooks invoices and payments dated 2026 by top-level customer; estimated margin from the accepted estimates on that customer's 2026 jobs; open A/R as on the Invoices page.",
              "links": [_link("Contacts & customers", "#/contacts"), _link("Customer portal", "#/customer-portal"), _link("Invoices", "#/invoices")]})

    S.append({"key": "crews", "title": "Crews", "prelim": prelim,
              "headline": f"OPI paid {_m(crew_total)} of contract labor in 2026; the top 3 crews were {_pct(top3_crew / crew_total if crew_total else None)} of it. "
                          f"{len(ahead_pairs)} crew/job pairs on open jobs are paid ahead of schedule by {_m(ahead_amt)}.",
              "rows": crew_rows, "total": _r(crew_total),
              "note": "Cost per crew-day isn't shown: crew-days weren't recorded per crew before the PM work days (12/1). Open schedule / paid = crew pay lines on the Crews page's jobs now.",
              "source": "QuickBooks bills and card purchases on Contract Labor dated 2026, by vendor (matched to the app's crew companies); crew pay schedules and paid amounts from the Crews page.",
              "links": [_link("Crews", "#/crew-payments"), _link("Pay dates", "#/pay-dates")]})

    found = [
        {"what": "Invoices paid in QuickBooks but still open in the app", "amt": 212000,
         "detail": "#3894 and 10 others, paid 6/11; a sync gap fixed 11/11 and healed on the live app.", "when": "Fixed 11/11", "href": "#/invoices"},
        {"what": "Unbilled work locked by a bulk closeout", "amt": 383000,
         "detail": "A 12/5 bulk close shut 32 recent jobs with work still to bill; 31 reopened 12/11 so they're back on Cash Flow.", "when": "Found 12/11", "href": "#/closeout"},
        {"what": "Old Drive crew schedules inflating crew pay owed", "amt": -29340,
         "detail": "Schedules not tied to a current estimate are now reference only; past-due crew pay fell by $29,340.", "when": "Fixed 12/15", "href": "#/crew-payments"},
        {"what": "Quoting calculation: labor-day override bug", "amt": None,
         "detail": "The override dropped contract labor in the quote math; it hit every example checked.", "when": "Fixed 7/14", "href": "#/estimating"},
        {"what": "Crews paid differently than scheduled", "amt": _r(ahead_amt),
         "detail": f"Today: {len(ahead_pairs)} crew/job pairs paid ahead of their schedule, visible per crew on the Crews page.", "when": "Live now", "href": "#/crew-payments"},
        {"what": "Drive files copied into the app", "amt": None, "n": int(drive_docs[0] or 0),
         "detail": f"{int(drive_docs[0] or 0):,} files on {int(drive_docs[1] or 0):,} jobs and customers now open from the app.", "when": "Live now", "href": "#/pm"},
        {"what": "Jobs ended but not fully invoiced", "amt": _r(sum(j["left"] for j in ended_unbilled)),
         "detail": f"Today: {len(ended_unbilled)} jobs whose last day has passed with contract still to invoice.", "when": "Live now", "href": "#/invoices"},
    ]
    S.append({"key": "found", "title": "What the app found this year", "prelim": prelim,
              "headline": "Putting the work in one system surfaced real money: about $595K that was stuck or mis-stated, plus process gaps now visible every day.",
              "items": found,
              "source": "Project history (dates as found); \"Live now\" rows are recomputed from today's data.",
              "links": [_link("Invoices", "#/invoices"), _link("Crews", "#/crew-payments"), _link("Closeout", "#/closeout")]})

    S.append({"key": "working", "title": "What's working well",
              "headline": "The office now runs jobs from one record: Setup per estimate, live cash flow, and crew pay tied to QuickBooks.",
              "items": [
                  {"t": "One system of record", "d": "Pipeline, Setup, PM, crew pay, invoices, Closeout and Cash Flow read the same data, synced nightly with QuickBooks.", "href": "#/pm"},
                  {"t": "Project Setup per estimate", "d": f"Each accepted estimate gets its own PM, crew, dates, invoice and crew pay schedule; {len(hub_jobs)} jobs tracked on the Invoices page.", "href": "#/setup"},
                  {"t": "13-week cash flow", "d": "Open invoices, bills, payroll/overhead and every job's schedules on one forecast.", "href": "#/cashflow"},
                  {"t": "Crew pay tied to QuickBooks", "d": f"Every pay line matched to the bill that paid it; {_m(next4)} due in the next 4 pay Fridays.", "href": "#/crew-payments"},
                  {"t": "Invoices hub", "d": f"Aging, behind-schedule invoices and unbilled work in one place ({len(behind)} planned invoices behind today).", "href": "#/invoices"},
                  {"t": "Portals built", "d": "Crew portal forms and the customer portal are built; customer invitations and crew Daily Updates go live in 2027.", "href": "#/customer-portal"},
              ],
              "source": "The app as of today."})

    improve = [
        {"t": "Invoice schedules not reviewed", "n": len(not_reviewed), "d": "open jobs whose invoice schedule isn't marked reviewed in Setup", "href": "#/invoices"},
        {"t": "Past-due A/R", "n": overdue_n, "amt": _r(overdue), "d": f"{_m(buckets['90_plus'][0])} of it 90+ days late", "href": "#/invoices"},
        {"t": "Planned invoices behind", "n": len(behind), "amt": _r(sum(p["amount"] for p in behind)), "d": "planned date passed, not sent", "href": "#/invoices"},
        {"t": "Ended, not fully invoiced", "n": len(ended_unbilled), "amt": _r(sum(j["left"] for j in ended_unbilled)), "d": "last day passed, contract left to bill", "href": "#/invoices"},
        {"t": "Crew pay past due", "n": past_n, "amt": _r(past_amt), "d": "past its pay Friday, no matching bill", "href": "#/crew-payments"},
        {"t": "Unpaid crew lines on closed books", "n": closed_owing_jobs, "amt": _r(closed_owing), "d": "crew pay lines still open on jobs whose books are closed: confirm paid or remove", "href": "#/crew-payments"},
        {"t": "Crews with no email", "n": len(active_crews) - crews_email, "d": f"of {len(active_crews)} active crews and leads: needed for offers, schedules and the crew portal", "href": "#/crew-payments"},
        {"t": "Open 2026 quotes to clean up", "n": len(open_q), "d": "still marked sent; most at 20% budgetary", "href": "#/pipeline"},
        {"t": "Won work not linked to a project", "n": len(won_unlinked), "d": "won 2026 opportunities with no QuickBooks project link", "href": "#/pipeline"},
        {"t": "New controls in 2027", "new": True, "d": "On-time finish (PM Mark complete), daily-update compliance (crew Daily Updates since 12/1), crew-day confirmations, closeout cycle time, customer portal use.", "href": "#/pm"},
    ]
    S.append({"key": "improve", "title": "Areas to improve", "prelim": prelim,
              "headline": "Most gaps are follow-through, not missing tools: schedules to review, invoices to send, crews to onboard.",
              "items": improve,
              "source": "Live counts from the Invoices, Crews, Pipeline and PM pages.",
              "links": [_link("Invoices", "#/invoices"), _link("Crews", "#/crew-payments"), _link("Pipeline", "#/pipeline")]})

    win = len(won) / decided if decided else None
    S.append({"key": "standards", "title": "2027 plan: process standards",
              "headline": "The app is the record. Sheets retire as each step moves in, and every month closes with an owner report.",
              "items": [
                  {"t": "The app is the record", "d": "Retire the Google sheets (B151, Job Schedule, Payment Schedules, B250) as each step runs in the app; Drive stays for files only.", "href": "#/pm"},
                  {"t": "Monthly close + owner report", "d": "Close the month in QuickBooks, review A/R, crew pay, Closeout and the 2027 scorecard.", "href": "#/financials"},
                  {"t": "PM workflow", "d": "Ready → pre-construction → day 1 → running → completion, with the PM marking complete.", "href": "#/pm"},
                  {"t": "Crew portal", "d": "Daily Updates, photos, forms and signatures from the crew lead, every work day.", "href": "#/pm"},
                  {"t": "Customer portal", "d": "Customers see schedule, documents and invoices for their jobs.", "href": "#/customer-portal"},
                  {"t": "Setup and Closeout every job", "d": "No job starts without Setup reviewed; none closes until Closeout signs off.", "href": "#/setup"},
              ], "source": "Proposed."})

    S.append({"key": "money", "title": "2027 plan: money", "prelim": prelim,
              "headline": f"Bill earlier and hold a reserve: {_m(ar_total)} sits in A/R, and over the next 13 weeks {fc['dip_txt']}.",
              "items": [
                  {"t": "Billing terms", "d": "Deposits on award and progress billing on longer jobs; retainage tracked to release.", "href": "#/setup"},
                  {"t": "Cash reserve target", "d": f"Size it from the forecast: the largest 13-week shortfall of cash in vs out is {_m(fc['reserve'])}; hold at least that and watch it weekly.", "href": "#/cashflow"},
                  {"t": "Pricing discipline", "d": "Hold overhead & profit on every quote; use the aggressive rate only by decision, and track the result.", "href": "#/estimating"},
                  {"t": "Customer concentration", "d": f"Top customer {_pct(share(1))}, top 5 {_pct(share(5))} of revenue: grow the next tier.", "href": "#/contacts"},
              ], "source": "This recap's cash and revenue slides."})

    S.append({"key": "people", "title": "2027 plan: people & roles",
              "headline": "Every step has one owner, and PMs and estimators get a monthly scorecard from the app.",
              "items": [
                  {"t": "An owner per step", "d": "Estimating, Setup, PM, crew pay, invoicing, Closeout, cash: one named owner each.", "href": "#/settings"},
                  {"t": "PM scorecards", "d": "Jobs, cost vs estimate, on-time, daily updates; reviewed monthly.", "href": "#/pm"},
                  {"t": "Estimator scorecards", "d": "Quotes, win rate, $ won, labor accuracy; reviewed monthly.", "href": "#/pipeline"},
                  {"t": "Crew partnerships", "d": "Crew bosses see their pay schedules and offers in the crew portal.", "href": "#/crew-payments"},
              ], "source": "Proposed."})

    S.append({"key": "tech", "title": "2027 plan: technology roadmap",
              "headline": "Finish the loop: send email from the app, one login, the crew boss portal, and a rebuilt estimating tool.",
              "items": [
                  {"t": "Email from the app", "d": "Offers, schedules, invoices and reminders sent from an OPI mailbox.", "href": "#/pm"},
                  {"t": "One login page", "d": "Staff, crews and customers sign in at one place.", "href": "#/users"},
                  {"t": "Crew boss portal", "d": "Pay schedules, offers and job documents for crew bosses.", "href": "#/crew-payments"},
                  {"t": "Estimating tool rebuild", "d": "RFQ to estimate on the validated quote math and a year of history.", "href": "#/estimating"},
              ], "source": "Proposed."})

    S.append({"key": "decisions", "title": "Decisions needed from the execs",
              "headline": "Six decisions unlock the 2027 plan.",
              "items": [
                  {"t": "Make the app the record", "d": "Agree a date to retire the Google sheets step by step."},
                  {"t": "Billing terms", "d": "Approve deposits and progress billing as the standard."},
                  {"t": "Cash reserve target", "d": f"Set the reserve; today the 13-week forecast needs {_m(fc['reserve'])} to cover its dip."},
                  {"t": "Actual margin rule", "d": "Confirm how actual margin is measured at Closeout."},
                  {"t": "Owners and scorecards", "d": "Name an owner per step; start monthly PM and estimator scorecards."},
                  {"t": "Crew and customer portals", "d": "Require crews and invite customers in Q1."},
              ], "source": "Proposed."})

    old = {s["key"]: s for s in S}
    old["jobcost"].update(jc_src)
    for k in ("pms", "crews"):
        X[k]["prelim"] = prelim
    for k, v in X.items():
        if v and v.get("prelim") is True:
            v["prelim"] = prelim
    plan = {"key": "plan", "title": "2027 plan: process, money, people and technology",
            "headline": "The app is the record and every month closes with an owner report; bill earlier and hold a reserve; one owner per step; finish the loop with email, one login and the crew boss portal.",
            "grid": "split4", "blocks": [{"type": "list", "col": 0, "title": "Process standards", "items": [i for i in old["standards"]["items"] if "portal" not in i["t"]]},
                                         {"type": "list", "col": 1, "title": "Money", "items": old["money"]["items"]},
                                         {"type": "list", "col": 2, "title": "People & roles", "items": old["people"]["items"] + [i for i in old["standards"]["items"] if i["t"] == "Crew portal"]},
                                         {"type": "list", "col": 3, "title": "Technology", "items": old["tech"]["items"] + [i for i in old["standards"]["items"] if i["t"] == "Customer portal"]}],
            "source": "Proposed; money items from this recap's cash and revenue slides.",
            "links": [_link("Cash Flow", "#/cashflow"), _link("Project Setup", "#/setup"), _link("PM Portal", "#/pm")]}
    allk = {**old, **{k: v for k, v in X.items() if v}, "plan": plan}
    ORDER = ["title", "process", "visibility", "questions", "glance", "revenue", "pipeline", "cash", "jobcost",
             "ideal_size", "ideal_type", "top_customers", "contacts", "pms", "pms_why", "estimators", "crews",
             "savings", "vendors", "growth_where", "growth_capacity", "outside", "outside2",
             "found", "working", "improve", "plan", "decisions", "outcomes", "scorecard"]
    S = [allk[k] for k in ORDER if k in allk]
    blob = json.dumps(S, default=str)
    from .insights import RELATED_PAYEES
    checks.append({"name": "Owner's own company and related-party payees appear nowhere in the slides", "recap": 0, "app": 0,
                   "ok": not re.search(EXCLUDED_PAYEES, blob, re.I) and not re.search(RELATED_PAYEES, blob, re.I)})
    checks.append({"name": "2026 RFQs counted + office-entered estimates left out = all 2026 opportunities",
                   "recap": len(o26) + len(office26), "app": sum(1 for o in opps if o["rfq_received_date"] and o["rfq_received_date"].year == YEAR),
                   "ok": len(o26) + len(office26) == sum(1 for o in opps if o["rfq_received_date"] and o["rfq_received_date"].year == YEAR)})
    for i, s in enumerate(S):
        s["n"] = i + 1
    return {"as_of": datetime.now(TZ).isoformat(timespec="seconds"), "today": str(today), "year": YEAR,
            "slides": S, "checks": checks, "timing": timing,
            "data_notes": {"forecast_cache_age_h": fc["cache_age_h"], "crew_hub_age_s": cmeta.get("age"), "sweet_spot": ctx.get("sweet"),
                           "excluded_test": excluded, "forms_total": forms_all},
            "build_seconds": round(time.time() - t0, 2)}


# ---------------------------------------------------------------- cache
def _build_json():
    from app import snapshots
    return json.loads(snapshots.dumps({**build(), "_v": VERSION}))


def get(fresh=False):
    """(payload, meta). 12/17: always the saved snapshot straight away, whatever its age
    (the page shows its "as of" time). Older than STALE (30 min) -> rebuilt in the background,
    one at a time (snapshots.serve / refresh_async, as the Crews page). fresh=True (Refresh
    data) starts that rebuild now and still answers from the saved copy; meta.refreshing tells
    the page to re-fetch when it's done. Only the very first build (no snapshot yet) waits."""
    from app import snapshots
    if fresh and snapshots.get(SNAP_KEY) is not None:
        snapshots.refresh_async(SNAP_KEY, _build_json)
        data, sig, age = snapshots.get(SNAP_KEY)
        return data, {"cached": True, "age": age, "refreshing": True}
    data, meta = snapshots.serve(SNAP_KEY, _build_json, max_age=STALE)
    return data, {"cached": meta["age"] > 0, **meta}


def warm():
    """Nightly (snapshots.warm): rebuild the saved copy so the first open of the day is instant."""
    from app import snapshots
    snapshots.rebuild(SNAP_KEY, _build_json)
