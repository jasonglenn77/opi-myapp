"""
2026 recap, second round (2026-12-16, owner): the analysis slides.

Called by service.build() with the data it already loaded (ctx), plus a few reads
of its own. Every number is from QuickBooks-synced tables or the app's own
records; nothing here writes.

  visibility      what the app records now (audit trail, schedules, documents...)
  rankings        customers / PMs / crews on a balanced score, 2026 and 2025
  ideal project   finished jobs by size, duration, type and travel
  savings         over-estimate costs, vendors, rentals, lodging, overhead accounts
  growth          customers, states, job types, capacity, win rate, pipeline leaks
  CFO / COO       2027 commitments and the scorecard

Balanced score: for each ingredient, a candidate's percentile among the
candidates (0 = lowest, 1 = highest; "lower is better" ingredients are flipped),
weighted and summed to 0-100. A missing ingredient counts as the middle (0.5).
The ingredients are shown next to the score so it can be explained.

Margin words: "estimated margin" = contract less the accepted estimates' cost.
"After actual cost" = contract less the QuickBooks costs tagged to the job (the
job-cost rule, jobcost.job_money's contract margin); preliminary until the
actual-margin rule is final.
"""
import re
from collections import defaultdict
from datetime import date, timedelta
from statistics import median

from sqlalchemy import text

RELATED_PAYEES = r"opi ventures"     # 12/17: related party (not confirmed by the owner): never named in the deck
SIZE_BANDS = [(0, 25000, "Under $25K"), (25000, 75000, "$25K-75K"), (75000, 150000, "$75K-150K"),
              (150000, 300000, "$150K-300K"), (300000, 1e12, "$300K+")]
DUR_BANDS = [(1, 3, "1-3 days"), (4, 7, "4-7 days"), (8, 15, "8-15 days"), (16, 30, "16-30 days"), (31, 10000, "31+ days")]
# first match wins (most specific first); matched on the won quote titles and the estimates' scope lines
TYPES = [
    ("Wire guidance", r"wire guid"),
    ("Dismantle / relocate", r"dismantl|tear ?down|teardown|relocat|remov(e|al)\b|demo\b"),
    ("Conveyor", r"conveyor"),
    ("Mezzanine / pick module", r"mezzanine|pick module|platform|catwalk"),
    ("Protection & safety", r"netting|guard|protect|backstop|bollard|bullnose|safety gate|column|end of aisle|barrier"),
    ("Labels", r"\blabel"),
    ("Repairs / replacements", r"repair|replac|upright swap|damage"),
    ("Shelving / flow", r"shelv|carton flow|pallet flow|push ?back"),
    ("Rack installation", r"rack|selective|structural|drive.?in|cantilever|upright|beam"),
]


def _m(v):
    v = float(v or 0)
    a, s = abs(v), "-" if v < 0 else ""
    if a >= 1e6:
        return f"{s}${a / 1e6:.1f}M"
    if a >= 1e4:
        return f"{s}${a / 1e3:,.0f}K"
    return f"{s}${a:,.0f}"


def _pct(v, d=0):
    return f"{v * 100:.{d}f}%" if v is not None else "n/a"


def C(v, f="money", **kw):
    """A table cell for the page: value + format (money/pct/pct1/int/days/x/text)."""
    return {"v": v, "f": f, **kw}


def _link(label, href):
    return {"label": label, "href": href}


def _ranks(vals, higher_better=True):
    """{key: percentile 0..1} among the keys with a value (ties share the average)."""
    have = [(k, v) for k, v in vals.items() if v is not None]
    n = len(have)
    out = {k: 0.5 for k in vals}
    if n <= 1:
        return out
    srt = sorted(have, key=lambda x: x[1])
    i = 0
    while i < n:
        j = i
        while j + 1 < n and srt[j + 1][1] == srt[i][1]:
            j += 1
        p = ((i + j) / 2) / (n - 1)
        for k in range(i, j + 1):
            out[srt[k][0]] = p if higher_better else 1 - p
        i = j + 1
    return out


def _score(rows, spec):
    """rows {key: {ingredient: value}}; spec [(ingredient, weight, higher_better)] -> {key: 0..100}."""
    tot = sum(w for _, w, _ in spec)
    rk = {name: _ranks({k: r.get(name) for k, r in rows.items()}, hb) for name, _, hb in spec}
    return {k: round(sum(rk[name][k] * w for name, w, _ in spec) / tot * 100) for k in rows}


def _band(v, bands):
    for lo, hi, lab in bands:
        if lo <= v < hi or (bands is DUR_BANDS and lo <= v <= hi):
            return lab
    return bands[-1][2]


def _jtype(txt):
    t = (txt or "").lower()
    for lab, rx in TYPES:
        if re.search(rx, t):
            return lab
    return "Other / not stated"


def _in_year(j, y):
    return j["start"] <= f"{y}-12-31" and j["end"] >= f"{y}-01-01"


# ================================================================ loaders
def load(conn, ctx):
    """Extra reads for these slides, added to ctx."""
    x = {}
    x["cust_id"] = {int(r[0]): str(r[1]) for r in conn.execute(text("SELECT id, qbo_id FROM qbo_customers")).all()}
    x["opps"] = [dict(r) for r in conn.execute(text("""
        SELECT id, qbo_customer_id, customer_name_raw, contact_name_raw, title, state, status, pipeline_status,
               rfq_received_date, order_date, contract_value, order_value, project_qbo_id, quoted_by
        FROM opportunities WHERE rfq_received_date IS NOT NULL OR status = 'won'""")).mappings()]
    x["contacts"] = [dict(r) for r in conn.execute(text("""
        SELECT qbo_customer_id, COALESCE(NULLIF(full_name, ''), TRIM(CONCAT(COALESCE(first_name, ''), ' ', COALESCE(last_name, '')))) AS name,
               title, email, phone, is_primary, source
        FROM contacts WHERE active = 1""")).mappings()]
    # expense lines 2025-2026 (bills, card purchases, checks; vendor credits negative)
    x["exp"] = [dict(r) for r in conn.execute(text("""
        SELECT YEAR(t.txn_date) AS y, t.txn_date AS d, t.entity_type AS et, t.vendor_qbo_id AS v,
               COALESCE(JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.VendorRef.name')),
                        JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.EntityRef.name'))) AS vname,
               l.line_customer_qbo_id AS e, qc.is_project AS isp,
               JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')) AS item,
               a.name AS acct, SUBSTRING_INDEX(a.fully_qualified_name, ':', 1) AS acct_top, a.account_type AS atype,
               CASE WHEN t.entity_type = 'VendorCredit' THEN -l.amount
                    WHEN t.entity_type = 'Purchase' AND JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.Credit')) = 'true' THEN -l.amount
                    ELSE l.amount END AS amt
        FROM qbo_transaction_lines l JOIN qbo_transactions t ON t.id = l.transaction_id
        LEFT JOIN qbo_accounts a ON a.qbo_id = l.account_qbo_id
        LEFT JOIN qbo_customers qc ON qc.qbo_id = l.line_customer_qbo_id
        WHERE t.entity_type IN ('Bill', 'Purchase', 'Check', 'VendorCredit')
          AND t.txn_date BETWEEN '2025-01-01' AND '2026-12-31'""")).mappings()]
    # owner-related payments (accounts named "Owner ...") are left out of the vendor, overhead and savings views,
    # with every line from those payees; they're not operating spend
    # 12/17 (owner): plus the owner's own company (service.EXCLUDED_PAYEES), everywhere; related-party
    # payees stay in their expense accounts but never appear by name (vendor list)
    from .service import EXCLUDED_PAYEES, OFFICE_ENTRY
    owners = {r["vname"] for r in x["exp"] if (r["acct"] or "").startswith("Owner")}
    x["exp"] = [r for r in x["exp"] if r["vname"] not in owners and r["atype"] in ("Expense", "Cost of Goods Sold", None)
                and not re.search(EXCLUDED_PAYEES, r["vname"] or "", re.I)]
    x["related"] = {r["vname"] for r in x["exp"] if re.search(RELATED_PAYEES, r["vname"] or "", re.I)}
    x["owner_n"] = len(owners)
    # office-entered estimates (POs and change orders logged in QuickBooks) are not quotes
    x["quotes"] = [o for o in x["opps"] if (o["quoted_by"] or "").strip().upper() not in OFFICE_ENTRY]
    # what each job's scope says: estimate scope lines (first line) per project
    scope = defaultdict(list)
    for e, g, dsc in conn.execute(text("""
        SELECT project_customer_qbo_id, group_item_name, LEFT(description, 120)
        FROM qbo_sales_transaction_lines
        WHERE transaction_entity_type = 'Estimate' AND line_level = 'parent' AND project_customer_qbo_id IS NOT NULL
          AND (group_item_name IS NOT NULL OR description IS NOT NULL)""")).all():
        if len(scope[str(e)]) < 12:
            scope[str(e)].append(f"{g or ''} {(dsc or '').splitlines()[0] if dsc else ''}")
    x["scope"] = scope
    q = lambda sql: conn.execute(text(sql)).scalar() or 0
    x["counts"] = {
        "audit_2026": q("SELECT COUNT(*) FROM audit_log WHERE created_at >= '2026-01-01'"),
        "audit_people": q("SELECT COUNT(DISTINCT actor_email) FROM audit_log WHERE created_at >= '2026-01-01'"),
        "audit_since": conn.execute(text("SELECT DATE(MIN(created_at)) FROM audit_log")).scalar(),
        "sched_lines": q("SELECT COUNT(*) FROM project_schedule_items"),
        "projects": q("SELECT COUNT(*) FROM projects"),
        "inv_sched": q("SELECT COUNT(*) FROM project_invoice_milestones"),
        "pay_lines": q("SELECT COUNT(*) FROM project_payment_installments"),
        "estimates": q("SELECT COUNT(*) FROM qbo_transactions WHERE entity_type = 'Estimate'"),
        "opps": q("SELECT COUNT(*) FROM opportunities"),
        "docs": q("SELECT COUNT(*) FROM documents WHERE drive_removed_at IS NULL"),
        "photos": q("SELECT COUNT(*) FROM documents WHERE drive_removed_at IS NULL AND content_type LIKE 'image/%%'"),
        "forms": q("SELECT COUNT(*) FROM form_submissions"),
        "reviews": q("SELECT COUNT(*) FROM project_setup_reviews"),
        "setup_steps": q("SELECT COUNT(*) FROM project_setup_steps"),
        "closeout_steps": q("SELECT COUNT(*) FROM project_closeout_steps"),
        "offers": q("SELECT COUNT(*) FROM work_offers"),
        "contacts": q("SELECT COUNT(*) FROM contacts WHERE active = 1"),
        "qbo_txns": q("SELECT COUNT(*) FROM qbo_transactions"),
        "qbo_runs": q("SELECT COUNT(*) FROM qbo_sync_runs"),
        "qbo_last": str(conn.execute(text("SELECT MAX(started_at) FROM qbo_sync_runs")).scalar() or ""),
    }
    x["audit_areas"] = [(r[0], int(r[1])) for r in conn.execute(text("""
        SELECT SUBSTRING_INDEX(action, '.', 1) AS area, COUNT(*) FROM audit_log
        WHERE created_at >= '2026-01-01' GROUP BY area ORDER BY 2 DESC""")).all()]
    ctx.update(x)


# ================================================================ helpers on ctx
def _rev_by_root_year(ctx):
    rev = defaultdict(lambda: defaultdict(float))
    for i in ctx["invs"]:
        d = ctx["_d"](i["txn_date"])
        if not d:
            continue
        rt = ctx["root"](i["c"])
        if ctx["is_test"](rt):
            continue
        rev[d.year][rt] += float(i["total_amt"] or 0)
    return rev


def _dtp_by_root_year(ctx):
    inv_d = {str(i["qbo_id"]): (ctx["_d"](i["txn_date"]), ctx["root"](i["c"])) for i in ctx["invs"]}
    acc = defaultdict(lambda: [0.0, 0.0])
    for p in ctx["pays_all"]:
        d = ctx["_d"](p["txn_date"])
        for ln in ctx["_j"](p["plines"]) or []:
            amt = float(ln.get("Amount") or 0)
            for lt in ln.get("LinkedTxn") or []:
                iv = inv_d.get(str(lt.get("TxnId"))) if lt.get("TxnType") == "Invoice" else None
                if iv and iv[0] and amt > 0:
                    acc[(d.year, iv[1])][0] += amt * max(0, (d - iv[0]).days)
                    acc[(d.year, iv[1])][1] += amt
    return {k: v[0] / v[1] for k, v in acc.items() if v[1]}


def _est(j):
    return sum(v for v in j["est"].values())


def _act(j):
    return sum(v for v in j["act"].values())


def _cmp(j):
    """actual / estimate on the categories the job estimated (the job-cost rule)."""
    ee = sum(v for v in j["est"].values() if v > 0)
    aa = sum(j["act"].get(c, 0.0) for c, v in j["est"].items() if v > 0)
    return aa / ee if ee > 0 and _act(j) > 0 else None


def _settled(ctx):
    cut = str(ctx["today"] - timedelta(days=45))
    return [j for j in ctx["jobs"] if j["state"] == "finished" and j["end"] <= cut
            and j["contract"] > 0 and _est(j) > 0 and _act(j) > 0]


# ================================================================ visibility
def visibility(ctx):
    c = ctx["counts"]
    AREA = {"billing": "Invoice schedules", "crew_payment": "Crew pay", "setup": "Project Setup", "closeout": "Closeout",
            "auth": "Sign-ins", "crew_line": "Crew pay lines", "packages": "Dates & crews per estimate",
            "opportunity": "Pipeline", "crew_offer": "Crew offers", "feedback": "Feedback", "schedule": "Schedules",
            "crew": "Crews", "form": "Forms", "pm": "PM", "projects": "Projects", "customer_portal": "Customer portal",
            "documents": "Documents", "work_offer": "Crew offers", "expense": "Expenses", "cashflow": "Cash Flow"}
    areas = [{"label": AREA.get(a, a.replace("_", " ").capitalize()), "v": n, "text": f"{n:,}"} for a, n in ctx["audit_areas"][:6]]
    tiles = [
        {"label": "Changes recorded", "value": c["audit_2026"], "fmt": "int", "cap": f"who + when, since {c['audit_since']:%b %-d} (when the log began), {c['audit_people']} people" if c['audit_since'] else ""},
        {"label": "QuickBooks records synced", "value": c["qbo_txns"], "fmt": "int", "cap": f"invoices, bills, estimates, payments; {c['qbo_runs']:,} syncs"},
        {"label": "Schedule lines", "value": c["sched_lines"], "fmt": "int", "cap": f"dates per estimate on {c['projects']:,} projects"},
        {"label": "Invoice + crew pay lines", "value": c["inv_sched"] + c["pay_lines"], "fmt": "int", "cap": f"{c['inv_sched']:,} planned invoices, {c['pay_lines']:,} crew payments"},
        {"label": "Documents", "value": c["docs"], "fmt": "int", "cap": f"{c['photos']:,} of them photos; open from each job"},
        {"label": "Quotes in the pipeline", "value": c["opps"], "fmt": "int", "cap": f"plus {c['estimates']:,} QuickBooks estimates synced"},
        {"label": "Setup + Closeout checks", "value": c["setup_steps"] + c["closeout_steps"], "fmt": "int", "cap": f"{c['reviews']:,} Setup re-reviews after a change"},
        {"label": "Crew offers + contacts", "value": c["offers"] + c["contacts"], "fmt": "int", "cap": f"{c['offers']:,} crew offers, {c['contacts']:,} customer contacts"},
    ]
    return {"key": "visibility", "title": "Now we can see everything",
            "headline": f"Every job now has one record: {c['audit_2026']:,} changes this year are logged with who and when, "
                        f"and {c['qbo_txns']:,} QuickBooks records sit next to the schedules, crew pay and documents they belong to.",
            "blocks": [
                {"type": "compare", "col": 0, "before": ["Job Schedule, Payment Schedule, B151 and B250 Google sheets",
                                                          "Files in Drive folders, by memory", "Decisions in email and texts",
                                                          "Who changed what: unknown", "Numbers rebuilt by hand each month"],
                 "after": ["One record per job, per estimate", "Documents and photos on the job",
                           "Offers, reviews and sign-offs in the app", "Every change: who, when, before and after",
                           "Numbers live, from QuickBooks + the app"]},
                {"type": "hbars", "col": 0, "title": "Changes recorded in 2026, by area", "rows": areas},
                {"type": "tiles", "col": 1, "tiles": tiles, "cols": 2},
            ], "grid": "split",
            "source": "The app's own tables (audit log, schedules, documents, forms, reviews) and the QuickBooks sync log. Change history starts when the audit log did.",
            "links": [_link("Projects", "#/projects"), _link("QuickBooks sync", "#/quickbooks")]}


def questions(ctx):
    qs = [
        ("What's past due, and who owes it?", "#/invoices?f=overdue", "Invoices"),
        ("Which jobs ended but aren't fully billed?", "#/invoices?f=ended", "Invoices"),
        ("Will cash hold up over the next 13 weeks?", "#/cashflow", "Cash Flow"),
        ("What do we pay crews this Friday, and who's paid ahead?", "#/crew-payments", "Crews"),
        ("Which jobs ran over the estimate, and on what?", "#/financials?tab=margins", "Margins & job cost"),
        ("Where is every open quote, and what's our win rate?", "#/pipeline", "Pipeline"),
        ("What changed on this job's dates or pay, by whom, when?", "#/setup", "Project Setup"),
        ("Which jobs start soon and aren't set up yet?", "#/setup", "Project Setup"),
        ("What is each PM running today?", "#/pm", "PM Portal"),
        ("Which finished jobs still need Closeout?", "#/closeout", "Closeout"),
    ]
    return {"key": "questions", "title": "Questions we can answer in minutes",
            "headline": "Questions that took a day of sheet work, or couldn't be answered, are now one page away.",
            "blocks": [{"type": "qa", "items": [{"q": q, "href": h, "label": l} for q, h, l in qs]}],
            "source": "Each answer is a page in the app, live from its data.",
            "links": [_link("Projects dashboard", "#/pm"), _link("Invoices", "#/invoices")]}


# ================================================================ rankings
def _cust_rows(ctx, y, rev, dtp):
    root = ctx["root"]
    cand = [rt for rt, _ in sorted(rev[y].items(), key=lambda x: -x[1])[:15]]
    jobs_by = defaultdict(list)
    for j in ctx["jobs"]:
        if _in_year(j, y):
            jobs_by[root(j["id"])].append(j)
    opp_by = defaultdict(lambda: [0, 0])
    for o in ctx["quotes"]:
        if not o["rfq_received_date"] or o["rfq_received_date"].year != y or o["status"] not in ("won", "lost", "declined"):
            continue
        q = ctx["cust_id"].get(int(o["qbo_customer_id"])) if o["qbo_customer_id"] else None
        rt = root(q) if q else None
        if rt:
            opp_by[rt][1] += 1
            opp_by[rt][0] += o["status"] == "won"
    rows = {}
    for rt in cand:
        js = [j for j in jobs_by.get(rt, []) if j["contract"] > 0 and _est(j) > 0]
        c = sum(j["contract"] for j in js)
        em = (c - sum(_est(j) for j in js)) / c if c else None
        prev = rev[y - 1].get(rt, 0.0)
        w, n = opp_by.get(rt, [0, 0])
        rows[rt] = {"revenue": rev[y][rt], "margin": em, "days": dtp.get((y, rt)),
                    "growth": (rev[y][rt] / prev - 1) if prev > 1000 else None,
                    "win": (w / n) if n >= 3 else None, "rfqs": n}
    sc = _score(rows, [("revenue", 35, True), ("margin", 25, True), ("days", 15, False), ("growth", 15, True), ("win", 10, True)])
    return rows, sc


def customers(ctx):
    rev, dtp = _rev_by_root_year(ctx), _dtp_by_root_year(ctx)
    name = ctx["cname"]
    rows, sc = _cust_rows(ctx, 2026, rev, dtp)
    rows25, sc25 = _cust_rows(ctx, 2025, rev, dtp)
    top = sorted(rows, key=lambda k: -sc[k])[:10]
    rk_rev = {k: i + 1 for i, k in enumerate(sorted(rows, key=lambda k: -rows[k]["revenue"]))}
    t26 = [[C(sc[k], "int", strong=True), C(name(k), "text", strong=True), C(rows[k]["revenue"], "money", sub=f"#{rk_rev[k]}"),
            C(rows[k]["margin"], "pct1"), C(rows[k]["days"], "days", bad=(rows[k]["days"] or 0) > 45),
            C(rows[k]["growth"], "pctd"), C(rows[k]["win"], "pct", sub=f"of {rows[k]['rfqs']}" if rows[k]["rfqs"] else None)] for k in top]
    top25 = sorted(rows25, key=lambda k: -sc25[k])[:8]
    t25 = [[C(sc25[k], "int", strong=True), C(name(k), "text"), C(rows25[k]["revenue"], "money")] for k in top25]
    ctx["top_customers"] = top
    ctx["cust_rank_rev"] = {k: rows[k]["revenue"] for k in rows}
    lead = top[0] if top else None
    return {"key": "top_customers", "title": "Top customers: a balanced score", "prelim": True,
            "headline": (f"{name(lead)} scores highest in 2026 ({sc[lead]}/100) on revenue, margin, payment speed, growth and win rate together; "
                         f"{sum(1 for k in top if k in sc25 and k in top25)} of the 2026 top 10 were also top 8 in 2025.") if lead else "",
            "grid": "split-wide",
            "blocks": [
                {"type": "table", "col": 0, "title": "2026 (top 15 by revenue, ranked by score)",
                 "head": [{"t": "Score", "r": 1}, {"t": "Customer"}, {"t": "Revenue (rank)", "r": 1}, {"t": "Est. margin", "r": 1},
                          {"t": "Days to pay", "r": 1}, {"t": "vs 2025", "r": 1}, {"t": "Win rate (RFQs)", "r": 1}], "rows": t26},
                {"type": "table", "col": 1, "title": "2025, same score", "head": [{"t": "Score", "r": 1}, {"t": "Customer"}, {"t": "Revenue", "r": 1}], "rows": t25},
                {"type": "note", "col": 1, "text": "Score = revenue 35% + estimated margin 25% + payment speed 15% + growth 15% + win rate on decided RFQs 10%, each as a percentile among the year's top 15 customers by revenue. Win rate needs 3+ decided RFQs."},
            ],
            "source": "QuickBooks invoices and payments by top-level customer; estimated margin from accepted estimates on the customer's jobs that year; win rate from the Pipeline.",
            "links": [_link("Contacts & customers", "#/contacts"), _link("Pipeline", "#/pipeline")]}


def contacts_slide(ctx):
    top = ctx.get("top_customers", [])[:8]
    id_of = {v: k for k, v in ctx["cust_id"].items()}
    by_cust = defaultdict(list)
    for c in ctx["contacts"]:
        by_cust[int(c["qbo_customer_id"])].append(c)
    rfq_by_name = defaultdict(int)
    for o in ctx["quotes"]:
        if o["contact_name_raw"] and o["rfq_received_date"] and o["rfq_received_date"].year >= 2025:
            rfq_by_name[o["contact_name_raw"].strip().lower()] += 1
    cards = []
    for rt in top:
        cs = by_cust.get(id_of.get(rt), [])
        cs = sorted(cs, key=lambda c: ("@" in (c["name"] or "@"), -int(c["is_primary"] or 0), -rfq_by_name.get((c["name"] or "").strip().lower(), 0),
                                       not c["email"], c["name"] or ""))[:3]
        cards.append({"t": ctx["cname"](rt), "people": [
            {"name": c["name"], "title": c["title"], "email": c["email"], "phone": c["phone"], "primary": bool(c["is_primary"]),
             "rfqs": rfq_by_name.get((c["name"] or "").strip().lower(), 0)} for c in cs], "n": len(by_cust.get(id_of.get(rt), []))})
    missing = sum(1 for c in cards if not c["people"])
    return {"key": "contacts", "title": "Who we work with at our top customers",
            "headline": f"The main contacts at the top {len(cards)} customers, from the app's contact records"
                        + (f"; {missing} of them have no contact on file yet." if missing else "."),
            "blocks": [{"type": "people", "items": cards}],
            "note": "Primary contacts first, then whoever sent the most RFQs since 2025.",
            "source": "The app's Contacts (customer contacts, primary flag) and the Pipeline's RFQ contact names.",
            "links": [_link("Contacts", "#/contacts"), _link("Customer portal", "#/customer-portal")]}


def _pm_rows(ctx, y):
    settled = _settled(ctx)
    by = defaultdict(lambda: {"jobs": 0, "contract": 0.0, "running": 0, "ratios": [], "e": 0.0, "a": 0.0})
    for j in ctx["jobs"]:
        if not _in_year(j, y):
            continue
        for p in (j.get("pm") or "").split(", "):
            if not p:
                continue
            by[p]["jobs"] += 1
            by[p]["contract"] += j["contract"]
            by[p]["running"] += j["state"] == "active"
    for j in settled:
        if not j["end"].startswith(str(y)):
            continue
        r = _cmp(j)
        if r is None:
            continue
        for p in (j.get("pm") or "").split(", "):
            if p in by:
                by[p]["ratios"].append(r)
                by[p]["e"] += sum(v for v in j["est"].values() if v > 0)
                by[p]["a"] += sum(j["act"].get(c, 0.0) for c, v in j["est"].items() if v > 0)
    rows = {}
    for p, v in by.items():
        if v["jobs"] < 5:
            continue
        rows[p] = {"jobs": v["jobs"], "contract": v["contract"], "running": v["running"],
                   "ratio": v["a"] / v["e"] if v["e"] else None, "n": len(v["ratios"]),
                   "consistency": (sum(1 for r in v["ratios"] if r <= 1.10) / len(v["ratios"])) if len(v["ratios"]) >= 3 else None}
    sc = _score(rows, [("jobs", 20, True), ("contract", 25, True), ("ratio", 35, False), ("consistency", 20, True)])
    return rows, sc


PM_GROUPS = [("Crew labor", ("Crew labor",)), ("Lifts", ("Lifts",)), ("Lodging", ("Lodging",)), ("Travel", ("Travel",)),
             ("Materials", ("Materials",)), ("Other", ("Other rentals", "Propane", "Other"))]


def _short(name, n=34):
    name = (name or "").replace(" - ", " ").strip()
    return name if len(name) <= n else name[:n - 1].rstrip() + "…"


def _pm_why(ctx, y=2026):
    """Per PM: cost vs estimate by category group, the jobs with the biggest gaps, caveats.
    Same jobs and rule as the score: finished, ended 45+ days ago, estimated categories only."""
    out = {}
    for j in _settled(ctx):
        if not j["end"].startswith(str(y)) or _cmp(j) is None:
            continue
        gaps = {}
        for g, cs in PM_GROUPS:
            e = sum(j["est"].get(c, 0.0) for c in cs if j["est"].get(c, 0.0) > 0)
            a = sum(j["act"].get(c, 0.0) for c in cs if j["est"].get(c, 0.0) > 0)
            gaps[g] = (e, a)
        d = sum(a - e for e, a in gaps.values())
        drv = max(gaps.items(), key=lambda kv: abs(kv[1][1] - kv[1][0]))[0]
        for p in (j.get("pm") or "").split(", "):
            if not p:
                continue
            r = out.setdefault(p, {"g": defaultdict(lambda: [0.0, 0.0]), "jobs": [], "over": 0, "nolodge": 0})
            for g, (e, a) in gaps.items():
                r["g"][g][0] += e
                r["g"][g][1] += a
            r["jobs"].append({"label": _short(j["name"]), "d": d, "cat": drv, "ratio": _cmp(j)})
            r["over"] += _cmp(j) > 1.10
            r["nolodge"] += j["est"].get("Lodging", 0) > 0 and j["act"].get("Lodging", 0) <= 0
    return out


def pms(ctx, base):
    rows, sc = _pm_rows(ctx, 2026)
    rows25, sc25 = _pm_rows(ctx, 2025)
    order = sorted(rows, key=lambda k: -sc[k])
    t = [[C(sc[p], "int", strong=True), C(p, "text", strong=True), C(rows[p]["jobs"], "int"),
          C(rows[p]["running"], "int"), C(rows[p]["contract"], "money"), C(rows[p]["ratio"], "pct", bad=(rows[p]["ratio"] or 0) > 1.1, sub=f"({rows[p]['n']})"),
          C(rows[p]["consistency"], "pct")] for p in order]
    t25 = [[C(sc25[p], "int", strong=True), C(p, "text"), C(rows25[p]["jobs"], "int"), C(rows25[p]["ratio"], "pct")] for p in sorted(rows25, key=lambda k: -sc25[k])]
    s1 = {"key": "pms", "title": "Project managers: patterns to review", "prelim": True,
          "headline": f"{len(rows)} PMs ran {sum(r['jobs'] for r in rows.values())} job-assignments in 2026. The score weighs workload, revenue managed, cost vs estimate and consistency; it's a starting point for monthly reviews, not a verdict.",
          "grid": "split-wide",
          "blocks": [
              {"type": "facts", "col": 0, "items": base["pm_facts"]},
              {"type": "table", "col": 0, "title": "2026",
               "head": [{"t": "Score", "r": 1}, {"t": "Project manager"}, {"t": "Jobs", "r": 1}, {"t": "Running", "r": 1}, {"t": "Contract managed", "r": 1},
                        {"t": "Cost vs est. (jobs)", "r": 1}, {"t": "Jobs within 10%", "r": 1}], "rows": t},
              {"type": "table", "col": 1, "title": "2025, same score", "head": [{"t": "Score", "r": 1}, {"t": "PM"}, {"t": "Jobs", "r": 1}, {"t": "Cost vs est.", "r": 1}], "rows": t25},
              {"type": "note", "col": 1, "text": "Score = jobs 20% + contract managed 25% + cost vs estimate 35% (lower is better) + share of finished jobs within 10% of estimate 20%, as percentiles among PMs with 5+ jobs. Cost uses jobs that ended 45+ days ago. On-time finish is new in 2027: tracked as PMs Mark complete in the app. The next slide shows what drives each PM's cost vs estimate."},
          ],
          "source": "Jobs with Project Setup dates in the year and their PM; costs from QuickBooks bills and card purchases tagged to the job vs the accepted estimates.",
          "links": [_link("PM Portal", "#/pm"), _link("Margins & job cost", "#/financials?tab=margins")]}
    why = _pm_why(ctx)
    cards, tot = [], defaultdict(float)
    for p in order:
        w = why.get(p)
        if not w:
            continue
        e_all = sum(v[0] for v in w["g"].values())
        a_all = sum(v[1] for v in w["g"].values())
        for g, (e, a) in w["g"].items():
            tot[g] += a - e
        cats = [{"k": g, "ratio": (w["g"][g][1] / w["g"][g][0]) if w["g"][g][0] else None, "d": w["g"][g][1] - w["g"][g][0]}
                for g, _ in PM_GROUPS if w["g"][g][0] > 0]
        jobs = sorted(w["jobs"], key=lambda x: -abs(x["d"]))[:3]
        n = len(w["jobs"])
        cav = []
        if n < 10:
            cav.append(f"Only {n} finished jobs with costs: read with care.")
        if w["nolodge"]:
            cav.append(f"{w['nolodge']} job{'s' if w['nolodge'] != 1 else ''} with lodging estimated but no lodging bill on the job.")
        big = max(cats, key=lambda c: c["d"]) if cats else None
        cards.append({"name": p, "ratio": a_all / e_all if e_all else None, "n": n, "over": w["over"], "d": a_all - e_all,
                      "cats": cats, "jobs": jobs, "caveats": cav, "driver": big["k"] if big and big["d"] > 0 else None,
                      "driver_d": big["d"] if big else 0})
    worst = max(cards, key=lambda c: c["ratio"] or 0) if cards else None
    lead = max(tot.items(), key=lambda kv: kv[1]) if tot else None
    head = ""
    if lead and lead[1] > 0:
        head = f"Across all PMs, {lead[0].lower()} is the biggest gap ({_m(lead[1])} over the estimate on these jobs). "
    if worst and worst["ratio"]:
        top = worst["jobs"][0] if worst["jobs"] else None
        head += (f"{worst['name']}'s {_pct(worst['ratio'])} comes mostly from {worst['driver'].lower() if worst['driver'] else 'several categories'}"
                 f" ({_m(worst['driver_d'])} over)" + (f", led by {top['label']} ({'+' if top['d'] >= 0 else ''}{_m(top['d'])})." if top else "."))
    s2 = {"key": "pms_why", "title": "Project managers: what drives cost vs estimate", "prelim": True,
          "headline": head, "blocks": [{"type": "pmwhy", "items": cards}],
          "source": "Each PM's finished 2026 jobs (ended 45+ days ago), estimated categories only; + = cost over the estimate. Travel reads low: most is untagged card spend. QuickBooks costs tagged to each job vs its accepted estimates.",
          "links": [_link("Margins & job cost", "#/financials?tab=margins"), _link("Closeout", "#/closeout")]}
    return s1, s2


def _crew_maps(ctx):
    """vendor -> crew company, and each job's main crew (most contract labor paid, any year)."""
    comp_of, comp_name = {}, {}
    by_id = {c["id"]: c for c in ctx["crews_db"]}
    for c in ctx["crews_db"]:
        top = (by_id.get(c["parent_id"]) if c["parent_id"] else c) or c
        comp_name[top["id"]] = top["name"]
        if c["vendor_qbo_id"]:
            comp_of[str(c["vendor_qbo_id"])] = top["id"]
    lab = [x for x in ctx["exp"] if (x["item"] or "").startswith("Contract Labor") or (x["acct"] or "").startswith("Contract Labor")]
    per_job = defaultdict(lambda: defaultdict(float))
    for x in lab:
        cid = comp_of.get(str(x["v"])) if x["v"] else None
        if cid and x["e"] and x["isp"]:
            per_job[str(x["e"])][cid] += float(x["amt"] or 0)
    main = {e: max(v.items(), key=lambda kv: kv[1])[0] for e, v in per_job.items() if v}
    return comp_of, comp_name, lab, main


def crews(ctx):
    comp_of, comp_name, lab, main = _crew_maps(ctx)
    settled = _settled(ctx)
    R = ctx["R"]
    tol = lambda v: max(250.0, 0.01 * abs(v or 0))
    ahead = defaultdict(float)
    for p in R["pairs"]:
        if p["has_sched"] and p["paid"] - p["to_date"] > tol(p["to_date"]):
            ahead[p["crew"]] += p["paid"] - p["to_date"]

    def rows_for(y):
        spend, jobs = defaultdict(float), defaultdict(set)
        for x in lab:
            if x["y"] != y:
                continue
            cid = comp_of.get(str(x["v"])) if x["v"] else None
            if not cid:
                continue
            spend[cid] += float(x["amt"] or 0)
            if x["e"] and x["isp"]:
                jobs[cid].add(str(x["e"]))
        le, la, n = defaultdict(float), defaultdict(float), defaultdict(int)
        for j in settled:
            cid = main.get(j["id"])
            e = j["est"].get("Crew labor", 0.0)
            if cid and j["end"].startswith(str(y)) and e > 0:
                le[cid] += e
                la[cid] += j["act"].get("Crew labor", 0.0)
                n[cid] += 1
        rows = {}
        for cid, s in spend.items():
            if s < 50000:
                continue
            nm = comp_name.get(cid)
            rows[cid] = {"name": nm, "spend": s, "jobs": len(jobs[cid]), "ratio": la[cid] / le[cid] if le[cid] else None,
                         "n": n[cid], "ahead": ahead.get(nm, 0.0) if y == 2026 else None}
        spec = [("spend", 25, True), ("jobs", 20, True), ("ratio", 40, False)] + ([("ahead", 15, False)] if y == 2026 else [])
        return rows, _score(rows, spec)

    rows, sc = rows_for(2026)
    rows25, sc25 = rows_for(2025)
    order = sorted(rows, key=lambda k: -sc[k])
    mx = max([r["spend"] for r in rows.values()] or [1])
    t = [[C(sc[k], "int", strong=True), C(rows[k]["name"], "text", strong=True), C(rows[k]["spend"], "money", bar=mx), C(rows[k]["jobs"], "int"),
          C(rows[k]["ratio"], "pct", bad=(rows[k]["ratio"] or 0) > 1.1, sub=f"({rows[k]['n']})" if rows[k]["n"] else None),
          C(rows[k]["ahead"] or None, "money", warn=bool(rows[k]["ahead"]))] for k in order]
    t25 = [[C(sc25[k], "int", strong=True), C(rows25[k]["name"], "text"), C(rows25[k]["spend"], "money"), C(rows25[k]["ratio"], "pct")]
           for k in sorted(rows25, key=lambda k: -sc25[k])[:8]]
    tot = sum(float(x["amt"] or 0) for x in lab if x["y"] == 2026)
    ctx["crew_total26"] = tot
    return {"key": "crews", "title": "Crews: patterns to review", "prelim": True,
            "headline": f"OPI paid {_m(tot)} of contract labor in 2026 ({_m(sum(float(x['amt'] or 0) for x in lab if x['y'] == 2025))} in 2025). "
                        f"Crews are scored on volume, jobs, crew labor vs the estimate on the jobs they led, and pay ahead of schedule.",
            "grid": "split-wide",
            "blocks": [
                {"type": "table", "col": 0, "title": "2026 (crews paid $50K+)",
                 "head": [{"t": "Score", "r": 1}, {"t": "Crew company"}, {"t": "Contract labor"}, {"t": "Jobs", "r": 1},
                          {"t": "Labor vs est.", "r": 1}, {"t": "Paid ahead", "r": 1}], "rows": t},
                {"type": "table", "col": 1, "title": "2025, same score (no paid-ahead)", "head": [{"t": "Score", "r": 1}, {"t": "Crew"}, {"t": "Paid", "r": 1}, {"t": "vs est.", "r": 1}], "rows": t25},
                {"type": "note", "col": 1, "text": "Score = contract labor paid 25% + jobs 20% + crew labor vs estimate on the jobs it led 40% (lower is better) + paid ahead of schedule now 15% (lower is better). A job's lead crew = the crew paid the most contract labor on it. Cost per crew-day is new in 2027 (crew-day confirmations since 12/1)."},
            ],
            "source": "QuickBooks bills and card purchases on Contract Labor by vendor (matched to the app's crew companies); estimates' crew labor; Crews page pay lines for paid ahead.",
            "links": [_link("Crews", "#/crew-payments"), _link("Pay dates", "#/pay-dates")]}


# ================================================================ ideal project
def _job_attrs(ctx):
    titles = defaultdict(list)
    for o in ctx["quotes"]:
        if o["project_qbo_id"] and o["title"]:
            titles[str(o["project_qbo_id"])].append(o["title"])
    out = []
    for j in _settled(ctx):
        if not (j["end"] >= "2025-01-01"):
            continue
        s, e = date.fromisoformat(j["start"]), date.fromisoformat(j["end"])
        days = (e - s).days + 1
        txt = " | ".join(titles.get(j["id"], [])) + " | " + " | ".join(ctx["scope"].get(j["id"], [])) + " | " + (j["name"] or "")
        out.append({**j, "days": days, "size": _band(j["contract"], SIZE_BANDS), "dur": _band(days, DUR_BANDS),
                    "type": _jtype(txt), "travel": "Out of town (lodging)" if (j["est"].get("Lodging", 0) > 0 or j["act"].get("Lodging", 0) > 0) else "Local (no lodging)",
                    "year": int(j["end"][:4])})
    return out


def _bucket_rows(js, key, order=None):
    g = defaultdict(list)
    for j in js:
        g[j[key]].append(j)
    keys = order or sorted(g, key=lambda k: -sum(j["contract"] for j in g[k]))
    rows = []
    for k in keys:
        b = g.get(k, [])
        if not b:
            continue
        c = sum(j["contract"] for j in b)
        est = sum(_est(j) for j in b)
        act = sum(_act(j) for j in b)
        days = sum(j["days"] for j in b)
        over = sum(1 for j in b if (_cmp(j) or 0) > 1.10)
        rows.append({"k": k, "jobs": len(b), "revenue": sum(j["invoiced"] for j in b), "contract": c,
                     "em": (c - est) / c if c else None, "am": (c - act) / c if c else None, "gp": c - act,
                     "gp_day": (c - act) / days if days else None, "over": over / len(b), "ratio": act / est if est else None})
    return rows


def _btable(rows, label):
    return {"head": [{"t": label}, {"t": "Jobs", "r": 1}, {"t": "Contract", "r": 1}, {"t": "Est. margin", "r": 1},
                     {"t": "After actual cost", "r": 1}, {"t": "Gross profit", "r": 1}, {"t": "GP / sched. day", "r": 1}, {"t": "Ran 10%+ over", "r": 1}],
            "rows": [[C(r["k"], "text", strong=True), C(r["jobs"], "int"), C(r["contract"], "money"), C(r["em"], "pct1"),
                      C(r["am"], "pct1", bad=(r["am"] or 0) < 0.25), C(r["gp"], "money"), C(r["gp_day"], "money"),
                      C(r["over"], "pct", bad=r["over"] > 0.3)] for r in rows]}


def ideal(ctx):
    js = _job_attrs(ctx)
    size = _bucket_rows(js, "size", [b[2] for b in SIZE_BANDS])
    dur = _bucket_rows(js, "dur", [b[2] for b in DUR_BANDS])
    typ = _bucket_rows(js, "type")
    trv = _bucket_rows(js, "travel")
    big = [r for r in size if r["jobs"] >= 15]
    best_m = max(big, key=lambda r: r["am"] or -9) if big else None
    best_d = max(big, key=lambda r: r["gp_day"] or -9) if big else None
    small = next((r for r in size if r["k"] == SIZE_BANDS[0][2]), None)
    tbig = [r for r in typ if r["jobs"] >= 15 and r["k"] != "Other / not stated"]
    best_t = max(tbig, key=lambda r: r["am"] or -9) if tbig else None
    worst_t = min(tbig, key=lambda r: r["am"] or 9) if tbig else None
    sweet = (f"Sweet spot: {best_d['k']} jobs earn the most gross profit per scheduled day ({_m(best_d['gp_day'])})"
             + (f" and {best_m['k']} the best margin after cost ({_pct(best_m['am'], 1)})" if best_m and best_m is not best_d else f" at {_pct(best_d['am'], 1)} after cost")
             + (f". Under-$25K jobs keep {_pct(small['am'], 1)} after cost but only {_m(small['gp_day'])} a day: price small jobs with a minimum charge." if small else ".")) if best_d else ""
    ctx["sweet"] = sweet
    ctx["bucket_check"] = size + dur + typ + trv
    n25 = sum(1 for j in js if j["year"] == 2025)
    yr = {y: _bucket_rows([j for j in js if j["year"] == y], "year") for y in (2025, 2026)}
    em_y = {y: (yr[y][0]["em"] if yr[y] else None) for y in yr}
    am_y = {y: (yr[y][0]["am"] if yr[y] else None) for y in yr}
    s1 = {"key": "ideal_size", "title": "Which jobs pay best: size and duration", "prelim": True,
          "headline": sweet,
          "blocks": [{"type": "table", **_btable(size, "Contract size")}, {"type": "table", **_btable(dur, "Scheduled length")}],
          "note": f"{len(js)} finished jobs ({n25} from 2025, {len(js) - n25} from 2026) that ended 45+ days ago with an estimate and costs in QuickBooks. "
                  "After actual cost = contract less QuickBooks costs tagged to the job (preliminary: the actual-margin rule isn't final); compare buckets on it, because 2025 estimates carry less cost detail "
                  f"(estimated margin {_pct(em_y[2025], 1)} in 2025 vs {_pct(em_y[2026], 1)} in 2026; after actual cost {_pct(am_y[2025], 1)} vs {_pct(am_y[2026], 1)}). GP per scheduled day = gross profit / calendar days from first to last scheduled day.",
          "source": "Accepted QuickBooks estimates (contract, estimated cost), QuickBooks bills and card purchases tagged to each job, Project Setup dates.",
          "links": [_link("Margins & job cost", "#/financials?tab=margins"), _link("Estimating", "#/estimating")]}
    s2 = {"key": "ideal_type", "title": "Which jobs pay best: type of work and travel", "prelim": True,
          "headline": (f"{best_t['k']} jobs keep the most after cost ({_pct(best_t['am'], 1)}); {worst_t['k']} the least ({_pct(worst_t['am'], 1)}). "
                       + (lambda t: f"Out-of-town jobs keep {_pct(t[0]['am'], 1)} vs {_pct(t[1]['am'], 1)} local." if len(t) == 2 else "")(
                           sorted(trv, key=lambda r: r["k"] != "Out of town (lodging)")))
                       + (lambda r: f" Rack installation, the most common job ({r['jobs']}), keeps {_pct(r['am'], 1)} and {_pct(r['over'])} of them ran 10%+ over." if r else "")(
                           next((r for r in typ if r["k"] == "Rack installation"), None)) if best_t else "",
          "blocks": [{"type": "table", "cls": "rc-dense", **_btable(typ, "Type of work")}, {"type": "table", "cls": "rc-dense", **_btable(trv, "Travel")}],
          "source": "Type of work read from won quote titles and estimate scope lines (first keyword match); dealer vs end-user customer isn't recorded in the app, so not split. Costs as on the previous slide.",
          "links": [_link("Pipeline", "#/pipeline"), _link("Estimating", "#/estimating")]}
    ctx["job_attrs"] = js
    return s1, s2


# ================================================================ savings
def _vendor_cat(x):
    from app.jobcost.service import category_of
    name = x["item"] or x["acct"] or ""
    try:
        cat = category_of(name)
    except Exception:
        cat = None
    if cat:
        return cat
    return x["acct_top"] or "Other"


def savings(ctx, base):
    settled = [j for j in _settled(ctx) if j["end"] >= "2026-01-01"]
    over_by = defaultdict(float)
    for j in settled:
        for cat, e in j["est"].items():
            a = j["act"].get(cat, 0.0)
            if e > 0 and a > e * 1.10:
                over_by[cat] += a - e
    over_tot = sum(over_by.values())
    top_over = sorted(over_by.items(), key=lambda x: -x[1])[:3]
    exp = ctx["exp"]
    # job costs not tagged to a job: cost-of-goods accounts with no project on the line
    untagged = defaultdict(float)
    for x in exp:
        if x["atype"] == "Cost of Goods Sold" and not x["isp"]:
            untagged[x["y"]] += float(x["amt"] or 0)
    cats = defaultdict(lambda: defaultdict(float))
    rent_v = defaultdict(lambda: [0.0, 0])
    for x in exp:
        if not x["isp"]:
            continue
        c = _vendor_cat(x)
        cats[x["y"]][c] += float(x["amt"] or 0)
        if c in ("Lifts", "Other rentals") and x["y"] == 2026:
            rent_v[x["vname"] or "Unknown"][0] += float(x["amt"] or 0)
            rent_v[x["vname"] or "Unknown"][1] += 1
    rentals = cats[2026]["Lifts"] + cats[2026]["Other rentals"]
    ctx["rentals26"] = rentals
    rentals25 = cats[2025]["Lifts"] + cats[2025]["Other rentals"]
    lodging, travel = cats[2026]["Lodging"], cats[2026]["Travel"]
    top_rent = sorted(rent_v.items(), key=lambda x: -x[1][0])[:5]
    # overhead: operating expense accounts (QuickBooks type Expense), not on a job
    oh = defaultdict(lambda: defaultdict(float))
    for x in exp:
        if x["atype"] == "Expense" and not x["isp"]:
            oh[x["acct_top"] or x["acct"] or "Other"][x["y"]] += float(x["amt"] or 0)
    oh25, oh26 = sum(v[2025] for v in oh.values()), sum(v[2026] for v in oh.values())
    cm25 = base["credit25"]
    items = [
        {"what": "Costs over the estimate (2026 jobs)", "amt": over_tot / 2, "kind": "Savings (estimate)",
         "d": f"On {len(settled)} settled 2026 jobs, the categories that ran 10%+ over cost {_m(over_tot)} more than estimated: "
              + ", ".join(f"{c.lower()} {_m(v)}" for c, v in top_over) + f". Landing half of that on the estimate = {_m(over_tot / 2)}, via over-estimate alerts while the job runs.", "href": "#/financials?tab=margins"},
        {"what": "Lifts and rentals", "amt": rentals * 0.10, "kind": "Savings (estimate)",
         "d": f"{_m(rentals)} on jobs in 2026 ({_m(rentals25)} in 2025); top vendor {top_rent[0][0] if top_rent else 'n/a'} {_m(top_rent[0][1][0]) if top_rent else ''} on {top_rent[0][1][1] if top_rent else 0} charges; {len([v for v in rent_v.values() if v[1] >= 10])} rental vendors billed 10+ times. A 10% national-account rate = {_m(rentals * 0.10)}; repeat lift rentals are the rent-vs-buy question.", "href": "#/financials?tab=margins"},
        {"what": "Lodging and travel", "amt": (lodging + travel) * 0.08, "kind": "Savings (estimate)",
         "d": f"{_m(lodging)} lodging + {_m(travel)} travel on jobs in 2026. Negotiated hotel rates and booking ahead at 8% = {_m((lodging + travel) * 0.08)}. "
              + ctx.get("src_short", ""), "href": "#/financials?tab=margins"},
        {"what": "Job costs not tagged to a job", "amt": untagged[2026], "kind": "Control",
         "d": f"{_m(untagged[2026])} of cost-of-goods spend in 2026 ({_m(untagged[2025])} in 2025) has no job on it in QuickBooks, so job margins look better than they are. Not a saving: tag it to the job at entry.", "href": "#/quickbooks"},
        {"what": "Crews paid ahead of schedule", "amt": base["ahead_amt"], "kind": "Working capital",
         "d": f"{base['ahead_n']} crew/job pairs paid {_m(base['ahead_amt'])} more than their schedule to date: cash out early and risk if a job changes. Pay to schedule.", "href": "#/crew-payments"},
        {"what": "Past-due A/R and unbilled finished work", "amt": base["overdue"] + base["ended_unbilled"], "kind": "Cash",
         "d": f"{_m(base['overdue'])} past due + {_m(base['ended_unbilled'])} not yet invoiced on jobs that ended (+ {_m(base['behind'])} planned invoices behind). Cash, not savings: collect and bill.", "href": "#/invoices"},
        {"what": "Credit memos", "amt": base["credit26"], "kind": "Pricing",
         "d": f"{_m(base['credit26'])} given back in 2026 ({_m(cm25)} in 2025). Each one is a pricing or scope miss worth a reason code.", "href": "#/invoices"},
    ]
    sized = sum(i["amt"] for i in items if i["kind"] == "Savings (estimate)")
    ctx["untagged26"] = untagged[2026]
    oh_rows = sorted(oh.items(), key=lambda x: -x[1][2026])[:9]
    s1 = {"key": "savings", "title": "Money-saving opportunities", "prelim": True,
          "headline": f"About {_m(sized)} a year in savings is within reach (estimates), plus {_m(base['overdue'] + base['ended_unbilled'])} of cash to collect or bill "
                      f"and {_m(base['ahead_amt'])} paid to crews ahead of schedule.",
          "blocks": [{"type": "sized", "items": items}],
          "source": "Savings rows are estimates (the % is on each row); cash and working-capital rows are money owed or paid early, not savings. QuickBooks bills, card purchases, credit memos; accepted estimates; Invoices and Crews pages.",
          "links": [_link("Margins & job cost", "#/financials?tab=margins"), _link("Invoices", "#/invoices"), _link("Crews", "#/crew-payments")]}
    # vendors
    comp_of, comp_name, _, _ = _crew_maps(ctx)
    vend = defaultdict(lambda: {2025: 0.0, 2026: 0.0, "cat": defaultdict(float)})
    for x in exp:
        if x["vname"] in ctx["related"]:
            continue
        cid = comp_of.get(str(x["v"])) if x["v"] else None
        nm = comp_name.get(cid) if cid else (x["vname"] or "Unknown")
        vend[nm][x["y"]] += float(x["amt"] or 0)
        vend[nm]["cat"][_vendor_cat(x)] += float(x["amt"] or 0)
    vrows = sorted(vend.items(), key=lambda x: -x[1][2026])[:12]
    vt = [[C(n, "text", strong=True), C(max(v["cat"].items(), key=lambda kv: kv[1])[0] if v["cat"] else "", "text"),
           C(v[2025], "money"), C(v[2026], "money"), C((v[2026] / v[2025] - 1) if v[2025] > 1000 else None, "pctd")] for n, v in vrows]
    ot = [[C(n, "text", strong=True), C(v[2025], "money"), C(v[2026], "money"), C((v[2026] / v[2025] - 1) if v[2025] > 1000 else None, "pctd")] for n, v in oh_rows]
    s2 = {"key": "vendors", "title": "Where the money goes: vendors and overhead", "prelim": True,
          "headline": f"The top 12 vendors took {_m(sum(v[2026] for _, v in vrows))} in 2026. Operating expense accounts recorded through bills and card purchases: "
                      f"{_m(oh26)} in 2026 vs {_m(oh25)} in 2025 (2026 is through mid-December).",
          "grid": "split",
          "blocks": [
              {"type": "table", "col": 0, "title": "Top vendors, 2026 vs 2025",
               "head": [{"t": "Vendor"}, {"t": "Mostly"}, {"t": "2025", "r": 1}, {"t": "2026", "r": 1}, {"t": "Change", "r": 1}], "rows": vt},
              {"type": "table", "col": 1, "title": "Operating expense accounts (not on a job)",
               "head": [{"t": "Account"}, {"t": "2025", "r": 1}, {"t": "2026", "r": 1}, {"t": "Change", "r": 1}], "rows": ot},
              {"type": "note", "col": 1, "text": "Related-party and owner items are not shown. Not a P&L: payroll run outside QuickBooks bills/purchases and journal entries aren't here. Next step: bring the monthly P&L from QuickBooks into the app so overhead is complete and tracked against budget."},
          ],
          "source": "QuickBooks bills, card purchases, checks and vendor credits (2025-2026), by vendor and by QuickBooks expense account.",
          "links": [_link("Cash Plan", "#/cashflow-plan"), _link("QuickBooks", "#/quickbooks")]}
    return s1, s2


def _jc_cat(x):
    from app.jobcost.service import category_of
    try:
        return category_of(x["item"] or x["acct_top"] or "")
    except Exception:
        return None


SRC_CATS = ("Lodging", "Propane", "Travel", "Lifts")


def cost_sources(ctx, base):
    """2026 spend on lodging, propane, travel and lifts by how it was recorded (bill vs card
    purchase vs check) and whether the line is tagged to a job, next to actual vs estimate on
    the settled 2026 jobs (the job-cost slide's table)."""
    agg = {c: defaultdict(float) for c in SRC_CATS}
    for x in ctx["exp"]:
        if x["y"] != 2026:
            continue
        c = _jc_cat(x)
        if c not in agg:
            continue
        a = float(x["amt"] or 0)
        g = agg[c]
        g["total"] += a
        g["bill" if x["et"] in ("Bill", "VendorCredit") else "card" if x["et"] == "Purchase" else "check"] += a
        g["job" if x["isp"] else "cust" if x["e"] else "none"] += a
    ratio = {r["cat"]: r for r in base["cats"]}
    rows = []
    for c in SRC_CATS:
        g, r = agg[c], ratio.get(c) or {}
        tt = g["total"] or 1
        rows.append({"cat": c, "total": g["total"], "bill": g["bill"] / tt, "card": g["card"] / tt, "job": g["job"] / tt,
                     "untagged": g["none"] + g["cust"], "est": r.get("est"), "act": r.get("act"), "ratio": r.get("ratio")})
    R = {r["cat"]: r for r in rows}
    L, P, T, F = R["Lodging"], R["Propane"], R["Travel"], R["Lifts"]
    note = (f"Lodging ({_m(L['total'])}) and propane ({_m(P['total'])}) come in on vendor bills and are almost all tagged to jobs ({_pct(L['job'])} and {_pct(min(1, P['job']))}), "
            f"so running at {_pct(L['ratio'])} and {_pct(P['ratio'])} of the estimate isn't a tagging gap: jobs spend less on them than the estimates carry, and the customer pays the estimate's price. "
            f"Travel is the exception: {_pct(T['card'])} of {_m(T['total'])} is card purchases and {_m(T['untagged'])} isn't tagged to a job, so travel at {_pct(T['ratio'])} of the estimate is understated. "
            f"Lifts are bills, {_pct(F['job'])} tagged, at {_pct(F['ratio'])} of the estimate.")
    ctx["src_short"] = (f"Lodging is billed and tagged to jobs and runs {_pct(L['ratio'])} of the estimate; "
                        f"travel is mostly card spend, {_m(T['untagged'])} of it not tagged to a job.")
    ctx["src_rows"] = rows
    return {"sources": rows, "sources_note": note}


# ================================================================ growth
def growth(ctx, base):
    rev = _rev_by_root_year(ctx)
    name = ctx["cname"]
    ch = []
    for rt in set(rev[2025]) | set(rev[2026]):
        a, b = rev[2025].get(rt, 0.0), rev[2026].get(rt, 0.0)
        if max(a, b) >= 150000:
            ch.append((rt, a, b, b - a))
    gain = sorted(ch, key=lambda x: -x[3])[:6]
    lose = sorted(ch, key=lambda x: x[3])[:4]
    ct = [[C(name(rt), "text", strong=True), C(a, "money"), C(b, "money"), C(d, "moneyd", bad=d < 0)] for rt, a, b, d in gain + lose]
    st = defaultdict(lambda: {2025: 0.0, 2026: 0.0, "n26": 0})
    for o in ctx["opps"]:
        if o["status"] == "won" and o["order_date"] and o["order_date"].year in (2025, 2026):
            k = (o["state"] or "Not recorded").strip().upper()[:2] if o["state"] else "Not recorded"
            st[k][o["order_date"].year] += float(o["order_value"] or o["contract_value"] or 0)
            st[k]["n26"] += o["order_date"].year == 2026
    srows = sorted(st.items(), key=lambda x: -x[1][2026])[:9]
    stt = [[C(k, "text", strong=True), C(v[2025], "money"), C(v[2026], "money"), C((v[2026] / v[2025] - 1) if v[2025] > 1000 else None, "pctd")] for k, v in srows]
    tx = st.get("TX", {2025: 0, 2026: 0})
    tot26 = sum(v[2026] for v in st.values()) or 1
    # job types, finished jobs by year (all finished, by contract)
    tyy = defaultdict(lambda: {2025: 0.0, 2026: 0.0})
    for j in ctx.get("job_attrs", []):
        tyy[j["type"]][j["year"]] += j["contract"]
    tyr = sorted(tyy.items(), key=lambda x: -x[1][2026])
    tyt = [[C(k, "text", strong=True), C(v[2025], "money"), C(v[2026], "money"), C((v[2026] / v[2025] - 1) if v[2025] > 1000 else None, "pctd")] for k, v in tyr]
    s1 = {"key": "growth_where", "title": "Growth: where 2026 came from", "prelim": True,
          "headline": f"Texas was {_pct(tx[2026] / tot26)} of 2026 orders. Biggest customer gain: {name(gain[0][0])} (+{_m(gain[0][3])}); biggest drop: {name(lose[0][0])} ({_m(lose[0][3])})." if gain and lose else "",
          "grid": "split3",
          "blocks": [
              {"type": "table", "col": 0, "title": "Customers: biggest changes", "head": [{"t": "Customer"}, {"t": "2025", "r": 1}, {"t": "2026", "r": 1}, {"t": "Change", "r": 1}], "rows": ct},
              {"type": "table", "col": 1, "title": "Orders won by state (PO date)", "head": [{"t": "State"}, {"t": "2025", "r": 1}, {"t": "2026", "r": 1}, {"t": "Change", "r": 1}], "rows": stt},
              {"type": "table", "col": 2, "title": "Finished jobs by type (contract)", "head": [{"t": "Type"}, {"t": "2025", "r": 1}, {"t": "2026", "r": 1}, {"t": "Change", "r": 1}], "rows": tyt},
          ],
          "note": "Types use finished jobs that ended 45+ days ago (2026 is partial). States are from the Pipeline's job location; some won orders have no state recorded.",
          "source": "QuickBooks invoices by customer; Pipeline won orders (PO date, value, state); finished jobs from the job-cost data.",
          "links": [_link("Pipeline", "#/pipeline"), _link("Contacts & customers", "#/contacts")]}
    # capacity: jobs running per week
    def concurrency(y):
        weeks = [date(y, 1, 5) + timedelta(days=7 * i) for i in range(52)]
        weeks = [w for w in weeks if w <= ctx["today"]]
        cnt = [sum(1 for j in ctx["jobs"] if j["start"] <= str(w) <= j["end"]) for w in weeks]
        return (sum(cnt) / len(cnt) if cnt else 0, max(cnt) if cnt else 0)
    c25, c26 = concurrency(2025), concurrency(2026)
    ctx["conc26"] = c26[0]
    pm26 = len({p for j in ctx["jobs"] if _in_year(j, 2026) for p in (j.get("pm") or "").split(", ") if p})
    crews26 = len({x["v"] for x in ctx["exp"] if x["y"] == 2026 and ((x["item"] or "").startswith("Contract Labor") or (x["acct"] or "").startswith("Contract Labor"))})
    # win rate by size band, 2026 decided
    band = defaultdict(lambda: [0, 0, 0.0])
    for o in ctx["quotes"]:
        if o["rfq_received_date"] and o["rfq_received_date"].year == 2026 and o["status"] in ("won", "lost", "declined"):
            v = float(o["contract_value"] or o["order_value"] or 0)
            b = _band(v, SIZE_BANDS)
            band[b][1] += 1
            band[b][0] += o["status"] == "won"
            band[b][2] += v if o["status"] == "won" else 0
    brows = [{"label": b[2], "v": band[b[2]][0] / band[b[2]][1] if band[b[2]][1] else 0,
              "text": f"{_pct(band[b[2]][0] / band[b[2]][1]) if band[b[2]][1] else 'n/a'} · {band[b[2]][0]} of {band[b[2]][1]}"} for b in SIZE_BANDS]
    o26 = [o for o in ctx["quotes"] if o["rfq_received_date"] and o["rfq_received_date"].year == 2026]
    stale = sum(1 for o in o26 if o["status"] in ("received", "quoting", "sent") and (ctx["today"] - o["rfq_received_date"]).days > 60)
    leak = [{"label": "Won", "v": sum(o["status"] == "won" for o in o26)}, {"label": "Lost to a competitor", "v": sum(o["status"] == "lost" for o in o26)},
            {"label": "Went inactive", "v": sum(o["status"] == "declined" for o in o26)},
            {"label": "Open, RFQ 60+ days old", "v": stale}, {"label": "Open, newer", "v": sum(o["status"] in ("received", "quoting", "sent") for o in o26) - stale}]
    n26 = len(o26) or 1
    for l in leak:
        l["text"] = f"{l['v']:,} · {_pct(l['v'] / n26)}"
    s2 = {"key": "growth_capacity", "title": "Growth: capacity and where the pipeline leaks", "prelim": True,
          "headline": f"OPI ran {c26[0]:.0f} jobs at a time on average in 2026 (peak {c26[1]}) vs {c25[0]:.0f} in 2025, with {pm26} PMs and {crews26} crew vendors. "
                      f"Most 2026 RFQs that didn't close went quiet ({_pct(leak[2]['v'] / n26)} inactive, {_pct(leak[3]['v'] / n26)} still open 60+ days) rather than lost ({_pct(leak[1]['v'] / n26)}).",
          "grid": "split",
          "blocks": [
              {"type": "tiles", "col": 0, "cols": 2, "tiles": [
                  {"label": "Jobs running at once", "value": round(c26[0], 1), "fmt": "num1", "cap": f"2026 weekly average; peak {c26[1]}; 2025 avg {c25[0]:.1f}"},
                  {"label": "RFQ to award", "value": base["cycle_days"], "fmt": "days", "cap": "average, 2026 won jobs"},
                  {"label": "Jobs per PM", "value": round(sum(1 for j in ctx['jobs'] if _in_year(j, 2026)) / pm26, 1) if pm26 else None, "fmt": "num1", "cap": f"2026, {pm26} PMs"},
                  {"label": "Crew vendors paid", "value": crews26, "fmt": "int", "cap": "on Contract Labor in 2026"}]},
              {"type": "hbars", "col": 0, "title": "Win rate by quote size (2026 decided RFQs)", "rows": brows, "max": 1},
              {"type": "hbars", "col": 1, "title": "Where the 2026 RFQs went", "rows": leak},
              {"type": "note", "col": 1, "text": "Inactive and stale quotes are the leak to work: a follow-up cadence in the Pipeline (last contact, follow-ups) turns some into wins and the rest into a clean \"no\" with a reason."},
          ],
          "source": "Project Setup dates (jobs running each week), Pipeline (RFQ, status, value), QuickBooks Contract Labor vendors.",
          "links": [_link("Pipeline", "#/pipeline"), _link("Projects dashboard", "#/pm"), _link("Crews", "#/crew-payments")]}
    return s1, s2


# ================================================================ outside
def outside():
    try:
        from . import outside as O
        data = getattr(O, "OUTSIDE", None)
    except Exception:
        return None
    if not data or not data.get("sections"):
        return None
    secs, pages, cur, n = data["sections"], [], [], 0
    for sec in secs:                                   # about 9 items a slide, whole sections only
        k = len(sec.get("items") or [])
        if cur and n + k > 10:
            pages.append(cur)
            cur, n = [], 0
        cur.append(sec)
        n += k
    if cur:
        pages.append(cur)
    out = []
    for i, pg in enumerate(pages[:2]):
        out.append({"key": "outside" if i == 0 else f"outside{i + 1}",
                    "title": "Outside opportunities" + (f" ({i + 1} of {min(2, len(pages))})" if len(pages) > 1 else ""),
                    "headline": (data.get("intro") or "Opportunities in OPI's market from public sources.") if i == 0
                                else "Ways to win more work, and to spend less as OPI grows.",
                    "blocks": [{"type": "outside", "sections": pg}],
                    "source": f"Public sources as of {data.get('as_of') or 'n/a'}; each item links to its source. Outside research, not app data: verify before acting.",
                    "links": [_link("Pipeline", "#/pipeline"), _link("Marketing", "#/marketing")]})
    return out


# ================================================================ CFO / COO
NEW27 = "New in 2027"


def outcomes(ctx, base):
    fc = base["fc"]
    cash_base = (f"Live, updated weekly; {fc['dip_txt']}" if fc["reserve"] > 0.5 else "Live, updated weekly; cash in covers cash out every week")
    rows = [
        ("Accurate financial statements within 10 business days", "Books in QuickBooks, synced nightly into the app", "#/quickbooks", "Monthly close checklist and P&L in the app"),
        ("Reliable 13-week cash flow forecast", cash_base, "#/cashflow", "Live bank balance in the app (bank feed)"),
        ("Improved gross margin", f"Estimated margin {_pct(base['em_all'], 1)} on finished jobs", "#/financials?tab=margins", "Final actual-margin rule; every job cost tagged to its job"),
        ("Improved EBITDA / operating profit", "Not in the app yet", "#/cashflow-plan", "Monthly P&L and overhead budget in the app"),
        ("Better project-level cost controls", f"Cost {_pct(base['cmp_ratio'])} of estimate; {_pct(base['over_share'])} of jobs 10%+ over", "#/closeout", "Over-estimate alerts while jobs run; Closeout on every job"),
        ("Improved A/R collections", f"DSO {base['dso']}; {base['dtp']} days to pay; {_m(base['overdue'])} past due", "#/invoices", "Collection notes and a follow-up cadence"),
        ("Inventory and working capital", f"{_m(base['ahead_amt'])} crew pay ahead of schedule; {_m(base['unbilled'])} unbilled", "#/crew-payments", "Pay crews to schedule; bill on schedule"),
        ("Accurate annual budget and ongoing forecasting", "Revenue forecast from won work and the pipeline", "#/cashflow-plan", "2027 budget entered; monthly forecast vs actual"),
        ("Strong financial controls and risk management", f"{base['audit_n']:,} changes logged with who and when; admin roles", "#/settings", "Approval limits, segregation of duties, insurance/COI tracking"),
        ("Financial analysis before major decisions", "This deck: live numbers in minutes", "#/recap", "A standard decision memo (cash, margin, risk)"),
    ]
    s1 = {"key": "outcomes", "title": "2027 financial outcomes: where we start and how they're tracked",
          "headline": "Ten financial outcomes for 2027, each with its 2026 starting point, the app page that tracks it, and what's still needed.",
          "blocks": [{"type": "table", "cls": "rc-cfo", "head": [{"t": "#", "r": 1}, {"t": "Outcome"}, {"t": "2026 baseline"}, {"t": "Tracked in"}, {"t": "What's needed"}],
                      "rows": [[C(i + 1, "int"), C(o, "text", strong=True), C(b_, "text"), C(None, "link", href=h, label=_page(h)), C(m, "text", faint=True)]
                               for i, (o, b_, h, m) in enumerate(rows)]}],
          "source": "Baselines from this recap's live numbers.",
          "links": [_link("Cash Flow", "#/cashflow"), _link("Invoices", "#/invoices"), _link("Margins & job cost", "#/financials?tab=margins")]}
    N = lambda t: C(NEW27, "text", chip=True)
    T = lambda v: C(v, "text")
    groups = [
        ("Cash & collections", [("DSO", T(f"{base['dso']} days"), "#/invoices"), ("Days to pay", T(f"{base['dtp']} days"), "#/invoices"),
                                ("Past-due A/R", T(_m(base["overdue"])), "#/invoices"),
                                ("13-week cash dip to cover", T(_m(fc["reserve"]) if fc["reserve"] > 0.5 else "None"), "#/cashflow"),
                                ("Ended, not fully invoiced", T(_m(base["ended_unbilled"])), "#/invoices")]),
        ("Profitability & job costs", [("Estimated margin", T(_pct(base["em_all"], 1)), "#/financials?tab=margins"),
                                       ("Cost vs estimate", T(_pct(base["cmp_ratio"])), "#/closeout"),
                                       ("Jobs 10%+ over estimate", T(_pct(base["over_share"])), "#/closeout"),
                                       ("Job costs not tagged to a job", T(_m(ctx.get("untagged26", 0))), "#/quickbooks")]),
        ("Reporting & controls", [("Month-end close (days)", N("close checklist"), "#/quickbooks"),
                                  ("Changes logged, who and when", T(f"{base['audit_n']:,}"), "#/projects")]),
        ("Budget & forecast", [("13-week cash forecast", T("Live, weekly"), "#/cashflow"), ("2027 budget vs actual", N("monthly"), "#/cashflow-plan")]),
        ("Growth & sales", [("Win rate (decided quotes)", T(_pct(base["win"])), "#/pipeline"), ("RFQ to award", T(f"{base['cycle_days']} days"), "#/pipeline"),
                            ("Orders booked", T(_m(base["orders_booked"])), "#/pipeline"), ("Top 5 customers' share", T(_pct(base["top5"])), "#/contacts")]),
        ("Delivery & operations", [("On-time finish", N("PM Mark complete"), "#/pm"), ("Daily-update compliance", N("crew Daily Updates since 12/1"), "#/pm"),
                                   ("Jobs running at once", T(f"{base['conc']:.1f} avg"), "#/pm"),
                                   ("Setup to start (PO to day 1)", T(f"{base['setup_days']} days" if base["setup_days"] is not None else "n/a"), "#/setup"),
                                   ("Closeout cycle time", N("PM-driven closeout"), "#/closeout")]),
        ("Customers & crews", [("Customer portal use", N("invitations"), "#/customer-portal"), ("Crew pay ahead of schedule", T(_m(base["ahead_amt"])), "#/crew-payments"),
                               ("Crew-day confirmations", N("since 12/1"), "#/pm"), ("Crew boss pay visibility", N("crew boss portal"), "#/crew-payments")]),
    ]
    cols = {0: (0, 1), 1: (2, 3, 4), 2: (5, 6)}
    blocks = []
    for col, gi in cols.items():
        for i in gi:
            g, rs = groups[i]
            blocks.append({"type": "table", "col": col, "cls": "rc-sc",
                           "head": [{"t": g}, {"t": "2026 baseline"}, {"t": "Tracked in"}],
                           "rows": [[C(m, "text", strong=True), v, C(None, "link", href=h, label=_page(h))] for m, v, h in rs]})
    s2 = {"key": "scorecard", "title": "2027 scorecard: the numbers to move",
          "headline": "The numbers to move in 2027, by business area, each from its 2026 baseline and tracked live in the app.",
          "grid": "split3", "blocks": blocks,
          "chips": {"title": "New controls in 2027: the app starts measuring",
                    "items": ["On-time finish (PM Mark complete)", "Daily-update compliance (crew Daily Updates since 12/1)", "Crew-day confirmations",
                              "Closeout cycle time", "Customer portal use", "Crew boss pay visibility"]},
          "source": "Baselines from this recap's live numbers; new controls start measuring as each goes live.",
          "links": [_link("Cash Flow", "#/cashflow"), _link("PM Portal", "#/pm"), _link("Closeout", "#/closeout")]}
    return s1, s2


PAGES = {"#/quickbooks": "QuickBooks", "#/cashflow": "Cash Flow", "#/financials?tab=margins": "Margins",
         "#/cashflow-plan": "Cash Plan", "#/closeout": "Closeout", "#/invoices": "Invoices", "#/crew-payments": "Crews",
         "#/settings": "Roles & permissions", "#/recap": "This recap", "#/pipeline": "Pipeline", "#/contacts": "Contacts",
         "#/pm": "PM Portal", "#/setup": "Project Setup", "#/projects": "Projects", "#/customer-portal": "Customer portal"}


def _page(h):
    return PAGES.get(h, h)


def setup_to_start(ctx):
    po = {}
    for o in ctx["quotes"]:
        if o["status"] == "won" and o["project_qbo_id"] and o["order_date"]:
            e = str(o["project_qbo_id"])
            po[e] = min(po.get(e, o["order_date"]), o["order_date"])
    ds = [(date.fromisoformat(j["start"]) - po[j["id"]]).days for j in ctx["jobs"]
          if j["id"] in po and j["start"] >= "2026-01-01" and j["start"] <= str(ctx["today"])]
    ds = [d for d in ds if 0 <= d <= 365]
    return (round(median(ds)), len(ds)) if ds else (None, 0)
