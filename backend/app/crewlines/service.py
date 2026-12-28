"""Crew pay lines per crew and date range (2026-12-11, owner + Ashley).

Crew pay is organized BY ESTIMATE: one project_payment_schedules row per accepted
estimate, its pay lines in project_payment_installments. Since migration 0162 a
line can name its own crew company (crew_id) and the date range it pays for
(schedule_item_id, a project_schedule_items row), so several crews can be paid
inside one estimate by AMOUNT (this replaces the % "Split across crews").

    line crew = COALESCE(i.crew_id, s.crew_id)      (NULL = follows the estimate)

Offers go out per crew per estimate, built from that crew's lines (lump sum, or
a daily rate x estimated days). A pending change order keeps its lines in its
plan (pending_co_plans.rows_json, one crew per row) and its offers are
conditional, out of every total until the change order is approved.

Actual crew bills are not tied to an estimate: QuickBooks tags them to the
project. They're grouped by crew company (vendor -> work_crews.vendor_qbo_id on
the company row) and burn down that crew's lines across the job, earliest pay
date first. Crew paid = its Contract Labor lines + its own Lodging lines.

Nothing here touches the Cash Flow forecast directly: the forecast reads the
same installments through billing._compose_crew.
"""
import json
from collections import defaultdict
from datetime import date, timedelta

from sqlalchemy import text, bindparam

ACCEPTED_QBO = ("Accepted", "Converted", "Closed")
OPEN_OFFER = ("sent", "crew_accepted", "accepted")
EPS = 0.005

LINE_CREW = "COALESCE(i.crew_id, s.crew_id)"


def _x(sql, *names):
    q = text(sql)
    for n in names:
        q = q.bindparams(bindparam(n, expanding=True))
    return q


def _d(v):
    if v is None or v == "":
        return None
    if isinstance(v, date):
        return v
    try:
        return date.fromisoformat(str(v)[:10])
    except ValueError:
        return None


def _iso(v):
    d = _d(v)
    return d.isoformat() if d else None


def _m(v):
    return round(float(v or 0), 2)


# ── crews ─────────────────────────────────────────────────────────────────────

def crew_index(conn):
    """{work_crews.id: {"company_id", "company", "name", "boss", "vendor"}}: every
    crew row resolved to its COMPANY (a lead resolves to its parent)."""
    rows = conn.execute(text("""SELECT wc.id, wc.name, wc.parent_id, wc.boss_name, wc.vendor_qbo_id,
                                       pc.name AS pname, pc.boss_name AS pboss, pc.vendor_qbo_id AS pvendor
                                FROM work_crews wc LEFT JOIN work_crews pc ON pc.id = wc.parent_id""")).mappings().all()
    out = {}
    for r in rows:
        if r["parent_id"] is None:
            out[int(r["id"])] = {"company_id": int(r["id"]), "company": r["name"], "name": r["name"],
                                 "boss": r["boss_name"], "vendor": str(r["vendor_qbo_id"]) if r["vendor_qbo_id"] else None}
        else:
            out[int(r["id"])] = {"company_id": int(r["parent_id"]), "company": r["pname"], "name": r["name"],
                                 "boss": r["pboss"], "vendor": str(r["pvendor"]) if r["pvendor"] else None}
    return out


def company_of(conn, crew_id, idx=None):
    if not crew_id:
        return None
    idx = idx or crew_index(conn)
    c = idx.get(int(crew_id))
    return c["company_id"] if c else None


def companies(conn):
    """Crew companies for the selects (active parents)."""
    return [{"id": int(r["id"]), "name": r["name"], "boss_name": r["boss_name"]}
            for r in conn.execute(text("""SELECT id, name, boss_name FROM work_crews
                                          WHERE parent_id IS NULL AND (is_active = 1 OR is_active IS NULL)
                                          ORDER BY sort_order, name""")).mappings()]


# ── estimates, packages, date ranges ─────────────────────────────────────────

def estimates(conn, eid):
    """Every QuickBooks estimate on the job (latest copy), plus app change orders
    not in QuickBooks yet that are still pending. Each: key, status, labor..."""
    from app.billing.routes import _estimates_for_billing
    by = {}
    for e in _estimates_for_billing(conn, eid):
        by[e["qbo_id"]] = e                     # latest copy wins (ordered by date)
    raw_st = {str(q): st or "" for q, st in conn.execute(text("""
        SELECT qbo_id, txn_status FROM qbo_transactions WHERE entity_type = 'Estimate' AND customer_qbo_id = :e ORDER BY id"""),
        {"e": str(eid)}).all()}
    out = []
    for q, e in by.items():
        st = raw_st.get(q, "")
        status = "accepted" if st in ACCEPTED_QBO else ("pending" if st == "Pending" else "rejected" if st == "Rejected" else (st or "").lower())
        out.append({"key": q, "estimate_qbo_id": q, "co_id": None, "doc_number": e["doc_number"],
                    "txn_date": e["txn_date"], "accepted_date": e.get("accepted_date"),
                    "status": status, "qbo_status": st, "value": _m(e["value"]), "contract_labor": _m(e["labor"]),
                    "header_crew_id": e.get("crew_id"), "pass_through": bool(e.get("pass_through"))})
    try:   # app change orders not in QuickBooks yet (pending)
        from app.pending_plans.service import _items
        for it in _items(conn, eid):
            if it.get("qbo_estimate_id") or not it.get("co_id") or it.get("status") not in ("draft", "sent"):
                continue
            out.append({"key": f"co:{it['co_id']}", "estimate_qbo_id": None, "co_id": it["co_id"],
                        "doc_number": it.get("co_number") or it.get("doc_number"), "txn_date": it.get("txn_date"),
                        "accepted_date": None, "status": "pending", "qbo_status": None, "value": _m(it.get("amount")),
                        "contract_labor": _m(it.get("contract_labor")), "header_crew_id": None, "pass_through": False,
                        "title": it.get("title")})
    except Exception:  # noqa: BLE001 — app change orders are an extra
        pass
    accepted = sorted([e for e in out if e["status"] == "accepted"], key=lambda e: (e["txn_date"] or "", e["doc_number"] or ""))
    first = accepted[0]["key"] if accepted else None
    for e in out:
        e["kind"] = "original" if e["key"] == first else "change_order"
    out.sort(key=lambda e: (e["status"] != "accepted", e["txn_date"] or "", e["doc_number"] or ""))
    return out


def find_estimate(conn, eid, key):
    e = next((x for x in estimates(conn, eid) if str(x["key"]) == str(key)), None)
    if not e:
        raise ValueError("That estimate isn't on this job")
    return e


def _non_working(v):
    from app.projects.service import _parse_non_working
    return _parse_non_working(v) or {}


def work_days(start, end, non_working=None):
    """Every calendar day in the range, weekends included (12/11 owner + Ashley),
    minus the range's days off (and weekends when it marks them off)."""
    s, e = _d(start), _d(end)
    if not s or not e or e < s:
        return []
    nw = _non_working(non_working)
    off, wk = set(nw.get("dates") or []), bool(nw.get("weekends_off"))
    out, d = [], s
    while d <= e:
        if not (wk and d.weekday() >= 5) and d.isoformat() not in off:
            out.append(d)
        d += timedelta(days=1)
    return out


def ranges(conn, eid, idx=None):
    """{package_id: [range]} for the job's date ranges (not canceled), each range
    {id, package_id, start, end, days, non_working, crews:[{company_id, name, lead_crew_id, lead_name, slot_code}]}.
    package_id None = ranges in no package."""
    idx = idx or crew_index(conn)
    rows = conn.execute(text("""
        SELECT psi.id, psi.package_id, psi.status, psi.start_date, psi.end_date, psi.non_working
        FROM project_schedule_items psi JOIN projects pr ON pr.id = psi.project_id
        JOIN qbo_customers qc ON qc.id = pr.qbo_customer_id
        WHERE qc.qbo_id = :e AND COALESCE(psi.status, '') <> 'canceled'
        ORDER BY psi.start_date IS NULL, psi.start_date, psi.id"""), {"e": str(eid)}).mappings().all()
    crews = defaultdict(list)
    if rows:
        for r in conn.execute(_x("""
            SELECT swc.schedule_item_id, swc.work_crew_id, swc.company_id, swc.lead_crew_id, swc.slot_code, swc.is_primary
            FROM project_schedule_item_work_crews swc
            WHERE swc.unassigned_at IS NULL AND swc.schedule_item_id IN :ids ORDER BY swc.is_primary DESC, swc.id""", "ids"),
                {"ids": [int(r["id"]) for r in rows]}).mappings():
            wc = idx.get(int(r["work_crew_id"])) or {}
            cid = int(r["company_id"]) if r["company_id"] else wc.get("company_id")
            if not cid:
                continue
            lead = r["lead_crew_id"] or (r["work_crew_id"] if wc and wc.get("company_id") != int(r["work_crew_id"]) else None)
            if any(c["company_id"] == cid for c in crews[r["schedule_item_id"]]):
                continue
            crews[r["schedule_item_id"]].append({
                "company_id": cid, "name": (idx.get(cid) or {}).get("company") or wc.get("company"),
                "lead_crew_id": int(lead) if lead else None,
                "lead_name": (idx.get(int(lead)) or {}).get("name") if lead else None,
                "slot_code": r["slot_code"]})
    out = defaultdict(list)
    for r in rows:
        days = work_days(r["start_date"], r["end_date"], r["non_working"])
        out[r["package_id"]].append({"id": int(r["id"]), "package_id": r["package_id"], "start": _iso(r["start_date"]),
                                     "end": _iso(r["end_date"]), "days": len(days), "non_working": r["non_working"],
                                     "crews": crews.get(r["id"], [])})
    return out


def packages(conn, eid):
    """{estimate key: {"id", "name"}} and {package id: name}."""
    names = {}
    for r in conn.execute(text("SELECT id, seq, name FROM project_phases WHERE entity_id = :e ORDER BY seq, id"),
                          {"e": str(eid)}).mappings():
        names[int(r["id"])] = r["name"] or f"Package {r['seq']}"
    by_est = {}
    for q, pid in conn.execute(text("SELECT estimate_qbo_id, phase_id FROM project_estimate_phase WHERE entity_id = :e"),
                               {"e": str(eid)}).all():
        if pid is not None:
            by_est[str(q)] = {"id": int(pid), "name": names.get(int(pid), f"Package {pid}")}
    return by_est, names


def est_ranges(conn, eid, est, rng=None, pk=None):
    """The date ranges an estimate's crews work: its package's ranges; an estimate
    in no package uses the job's ranges in no package, else all of them."""
    rng = rng if rng is not None else ranges(conn, eid)
    by_est = pk if pk is not None else packages(conn, eid)[0]
    p = by_est.get(str(est.get("estimate_qbo_id") or est["key"]))
    if p:
        return p, rng.get(p["id"], [])
    loose = rng.get(None, [])
    if loose:
        return None, loose
    return None, [r for rs in rng.values() for r in rs]


# ── lines ─────────────────────────────────────────────────────────────────────

def schedules(conn, eid):
    """{estimate_qbo_id: schedule row} for the job."""
    return {str(r["estimate_qbo_id"]): dict(r) for r in conn.execute(text("""
        SELECT id, estimate_qbo_id, estimate_doc_number, crew_id, contract_labor, invoice_lead_days, lodging_included,
               source, source_file_name
        FROM project_payment_schedules WHERE entity_id = :e"""), {"e": str(eid)}).mappings()}


def lines_of(conn, sids, idx):
    """{schedule_id: [line]} with each line's crew resolved to its company."""
    out = defaultdict(list)
    if not sids:
        return out
    for r in conn.execute(_x(f"""
        SELECT i.id, i.schedule_id, i.seq, i.crew_id AS own_crew, {LINE_CREW} AS crew_id, i.schedule_item_id,
               i.pay_date, i.send_invoice_date, i.amount, COALESCE(i.housing, 0) AS housing, i.status, i.note,
               i.sheet_paid, i.qbo_txn_id, i.edited, i.pay_basis, i.day_rate, i.est_days
        FROM project_payment_installments i JOIN project_payment_schedules s ON s.id = i.schedule_id
        WHERE i.schedule_id IN :s ORDER BY i.pay_date IS NULL, i.pay_date, i.seq, i.id""", "s"), {"s": list(sids)}).mappings():
        c = idx.get(int(r["crew_id"])) if r["crew_id"] else None
        hz = _m(r["housing"])
        out[r["schedule_id"]].append({
            "id": int(r["id"]), "seq": r["seq"], "crew_id": c["company_id"] if c else None,
            "crew_name": c["company"] if c else None, "explicit_crew": r["own_crew"] is not None,
            "schedule_item_id": r["schedule_item_id"], "pay_date": _iso(r["pay_date"]),
            "send_invoice_date": _iso(r["send_invoice_date"]), "amount": _m(r["amount"]), "housing": hz,
            "labor": _m(float(r["amount"] or 0) - hz), "status": r["status"] or "pending", "note": r["note"],
            "locked": bool(r["status"] == "paid" or r["sheet_paid"] or r["qbo_txn_id"]),
            **daily_fields(r["pay_basis"], r["day_rate"], r["est_days"])})
    return out


def daily_fields(basis, rate, days):
    """12/16 (#61): a line paid by the day: rate x estimated days = its labor."""
    if (basis or "") == "daily" and rate is not None and days is not None:
        return {"pay_basis": "daily", "day_rate": _m(rate), "est_days": float(days)}
    return {"pay_basis": "lump", "day_rate": None, "est_days": None}


def crew_daily(lines):
    """(day rate, estimated days) over a crew's daily-rate lines, or (None, None).
    Several rates: the one with the most days (the offer names one rate)."""
    d = [x for x in lines if x.get("pay_basis") == "daily" and x.get("day_rate")]
    if not d:
        return None, None
    by = defaultdict(float)
    for x in d:
        by[float(x["day_rate"])] += float(x["est_days"] or 0)
    rate = max(by, key=lambda r: (by[r], r))
    return rate, round(sum(float(x["est_days"] or 0) for x in d), 2)


def plan_for(conn, eid, est):
    from app.pending_plans import service as PCP
    for p in PCP.plans(conn, eid):
        if est.get("estimate_qbo_id") and str(p.get("estimate_qbo_id") or "") == str(est["estimate_qbo_id"]):
            return p
        if est.get("co_id") and p.get("co_id") == est["co_id"]:
            return p
    return None


def plan_lines(p, idx):
    out = []
    for k, r in enumerate(p.get("rows") or []):
        cid = r.get("crew_id") or p.get("crew_id")
        c = idx.get(int(cid)) if cid else None
        hz = _m(r.get("housing"))
        out.append({"id": f"r{k}", "seq": k + 1, "crew_id": c["company_id"] if c else None,
                    "crew_name": c["company"] if c else None, "explicit_crew": bool(r.get("crew_id")),
                    "schedule_item_id": r.get("schedule_item_id"), "pay_date": _iso(r.get("pay_date")),
                    "send_invoice_date": _iso(r.get("send_invoice_date")), "amount": _m(r.get("amount")),
                    "housing": hz, "labor": _m(float(r.get("amount") or 0) - hz), "status": "pending",
                    "note": r.get("note") or "", "locked": False,
                    **daily_fields(r.get("pay_basis"), r.get("day_rate"), r.get("est_days"))})
    return out


# ── offers ────────────────────────────────────────────────────────────────────

def offers(conn, eid, idx):
    """{(estimate key, company_id): offer} — the open one, else the latest."""
    out = {}
    for r in conn.execute(text("""
        SELECT o.id, o.crew_id, o.estimate_qbo_id, o.conditional_plan_id, o.status, o.labor_amount, o.pay_basis,
               o.day_rate, o.est_days, o.housing_amount, o.lines_json, o.sent_at, o.responded_at, o.response_note,
               o.approved_at, o.replaced_at, o.replaces_offer_id, o.accepted_via, o.emailed_to
        FROM work_offers o WHERE o.entity_id = :e ORDER BY o.id"""), {"e": str(eid)}).mappings():
        c = idx.get(int(r["crew_id"])) if r["crew_id"] else None
        if not c:
            continue
        key = str(r["estimate_qbo_id"]) if r["estimate_qbo_id"] else None
        o = {"id": int(r["id"]), "status": r["status"], "crew_id": c["company_id"], "crew_name": c["company"],
             "labor_amount": _m(r["labor_amount"]), "housing_amount": _m(r["housing_amount"]),
             "pay_basis": r["pay_basis"] or "lump", "day_rate": float(r["day_rate"]) if r["day_rate"] is not None else None,
             "est_days": float(r["est_days"]) if r["est_days"] is not None else None,
             "conditional": r["conditional_plan_id"] is not None, "plan_id": r["conditional_plan_id"],
             "sent_at": str(r["sent_at"]) if r["sent_at"] else None,
             "responded_at": str(r["responded_at"]) if r["responded_at"] else None,
             "approved_at": str(r["approved_at"]) if r["approved_at"] else None,
             "response_note": r["response_note"], "accepted_via": r["accepted_via"], "emailed_to": r["emailed_to"],
             "replaced": r["replaced_at"] is not None, "per_crew": r["pay_basis"] is not None,
             "lines": _jl(r["lines_json"])}
        k = (key, c["company_id"])
        cur = out.get(k)
        if cur is None or o["status"] in OPEN_OFFER or cur["status"] not in OPEN_OFFER:
            out[k] = o
    return out


def _jl(v):
    if v is None:
        return None
    if isinstance(v, (bytes, bytearray)):
        v = v.decode()
    if isinstance(v, str):
        try:
            return json.loads(v)
        except ValueError:
            return None
    return v


def offer_state(o):
    """Plain words for the UI chip."""
    if not o:
        return "not_sent"
    return {"sent": "sent", "crew_accepted": "crew_accepted", "accepted": "accepted", "declined": "declined",
            "withdrawn": "replaced" if o.get("replaced") else "withdrawn"}.get(o["status"], o["status"])


def multi_crew(conn, eid, key):
    """True when an estimate's lines (or its plan's rows) pay 2+ crew companies:
    its offers are per crew, so accepting one doesn't withdraw the others."""
    idx = crew_index(conn)
    cos = set()
    s = conn.execute(text("SELECT id FROM project_payment_schedules WHERE entity_id = :e AND estimate_qbo_id = :q"),
                     {"e": str(eid), "q": str(key)}).scalar()
    if s:
        for (cid,) in conn.execute(text(f"""SELECT DISTINCT {LINE_CREW} FROM project_payment_installments i
                                             JOIN project_payment_schedules s ON s.id = i.schedule_id WHERE s.id = :s"""), {"s": s}):
            c = company_of(conn, cid, idx)
            if c:
                cos.add(c)
    if len(cos) >= 2:
        return True
    try:
        from app.pending_plans import service as PCP
        for p in PCP.plans(conn, eid):
            if PCP.offer_key(p) == str(key):
                for r in p.get("rows") or []:
                    c = company_of(conn, r.get("crew_id") or p.get("crew_id"), idx)
                    if c:
                        cos.add(c)
    except Exception:  # noqa: BLE001
        pass
    return len(cos) >= 2


# ── actual crew bills (project + crew company) ───────────────────────────────

def crew_bills(conn, eid, idx):
    """Every Contract Labor line and every Lodging line from a crew's own vendor
    tagged to the job: [{company_id|None, vendor, date, doc, kind, amount, open}].
    open (12/16, Ashley): the part QuickBooks hasn't paid yet (entered, not paid)."""
    vend = {}
    for cid, c in idx.items():
        if c["company_id"] == cid and c["vendor"]:
            vend[c["vendor"]] = cid
    out = []
    for r in conn.execute(text("""
        SELECT t.txn_date, t.doc_number, t.entity_type, t.vendor_qbo_id AS v,
               JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.VendorRef.name')) AS vendor,
               COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')),
                        SUBSTRING_INDEX(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.AccountBasedExpenseLineDetail.AccountRef.name')), ':', 1)) AS item,
               ROUND(SUM(l.amount), 2) AS amt, t.balance_amt AS bal, t.total_amt AS tot, t.due_date AS due
        FROM qbo_transaction_lines l JOIN qbo_transactions t ON t.id = l.transaction_id
        WHERE l.line_customer_qbo_id = :e AND t.entity_type = 'Bill'
        GROUP BY t.id, t.txn_date, t.doc_number, t.entity_type, t.vendor_qbo_id, vendor, item, t.balance_amt, t.total_amt, t.due_date
        ORDER BY t.txn_date, t.id"""), {"e": str(eid)}).mappings():
        item = (r["item"] or "")
        low = item.lower()
        cid = vend.get(str(r["v"] or ""))
        if item.startswith("Contract Labor"):
            kind = "housing" if "housing" in low else "labor"
        elif cid and ("lodg" in low or "housing" in low or "hotel" in low):
            kind = "housing"
        else:
            continue
        tot, bal = float(r["tot"] or 0), float(r["bal"] or 0)
        share = min(1.0, max(0.0, bal / tot)) if tot > EPS else 0.0
        out.append({"company_id": cid, "vendor": r["vendor"] or "Unknown vendor", "date": _iso(r["txn_date"]),
                    "doc": r["doc_number"], "kind": kind, "item": item, "amount": _m(r["amt"]),
                    "open": round(_m(r["amt"]) * share, 2), "due": _iso(r["due"])})
    return out


def crew_lodging_paid(conn, eid):
    """Lodging (not Contract Labor) lines on the job from vendors mapped to a crew
    company, in date order: [{date, amount, vendor_qbo_id}]. Housing the crew is
    paid on its own bill: crew pay, not the Lodging expense, up to the housing
    planned on the crew's lines."""
    vend = {str(v) for (v,) in conn.execute(text(
        "SELECT vendor_qbo_id FROM work_crews WHERE parent_id IS NULL AND vendor_qbo_id IS NOT NULL")).all()}
    if not vend:
        return []
    out = []
    for r in conn.execute(text("""
        SELECT t.txn_date, t.vendor_qbo_id AS v, ROUND(SUM(l.amount), 2) AS amt
        FROM qbo_transaction_lines l JOIN qbo_transactions t ON t.id = l.transaction_id
        WHERE l.line_customer_qbo_id = :e AND t.entity_type = 'Bill'
          AND LOWER(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')),
                             SUBSTRING_INDEX(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.AccountBasedExpenseLineDetail.AccountRef.name')), ':', 1), ''))
              REGEXP 'lodg|hotel|housing'
          AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')), '') NOT LIKE 'Contract Labor%'
        GROUP BY t.id, t.txn_date, t.vendor_qbo_id ORDER BY t.txn_date, t.id"""), {"e": str(eid)}).mappings():
        if str(r["v"] or "") in vend:
            out.append({"date": _iso(r["txn_date"]), "amount": _m(r["amt"]), "vendor_qbo_id": str(r["v"])})
    return out


def schedule_counts(status):
    """12/15 (owner, #58/#59): a crew pay schedule counts only when its estimate is an
    accepted QuickBooks estimate on the job. `status` = that estimate's latest
    QuickBooks status on the job (None when it isn't on the job: a Drive sheet's
    'gs-' scope file, or an estimate deleted / moved). Pending and Rejected aren't
    crew pay yet; a schedule not on a current estimate is an "older schedule":
    reference only. SQL twin: jobcost.service.NOT_COUNTED_SQL."""
    return status in ACCEPTED_QBO


def counted_housing(conn, eid):
    """Housing planned on the job's crew lines that count (accepted estimates only;
    12/15: older schedules don't), for the housing burn-down."""
    from app.billing.routes import _estimate_statuses
    st = _estimate_statuses(conn, str(eid))
    tot = 0.0
    for q, h in conn.execute(text("""
        SELECT s.estimate_qbo_id, COALESCE(SUM(i.housing), 0) FROM project_payment_installments i
        JOIN project_payment_schedules s ON s.id = i.schedule_id
        WHERE s.entity_id = :e GROUP BY s.estimate_qbo_id"""), {"e": str(eid)}).all():
        if not schedule_counts(st.get(str(q))):
            continue
        tot += float(h or 0)
    return round(tot, 2)


def housing_paid_counted(conn, eid):
    """Crew-vendor Lodging paid on the job that counts as crew pay: at most the
    housing planned on its crew lines (the rest stays a Lodging expense)."""
    planned = counted_housing(conn, eid)
    if planned <= EPS:
        return 0.0
    got = sum(x["amount"] for x in crew_lodging_paid(conn, eid))
    return round(max(0.0, min(planned, got)), 2)


# ── the bundle ────────────────────────────────────────────────────────────────

def stray_pay(e):
    """Unpaid pay on estimate e for a crew that isn't on its dates (12/28): the crew
    was changed on the dates and the pay stayed with the old one. Only said, never
    moved by itself: [{crew_id, crew_name, amount, lines, to: [{id, name}]}]."""
    on = {r["id"]: r["crews"] for r in e["ranges"] if r["crews"]}
    anywhere = {c["company_id"]: c["name"] for cs in on.values() for c in cs}
    out = {}
    for x in e["lines"]:
        if not x["crew_id"] or not anywhere or x["locked"] or x.get("paid", 0.0) > EPS or x["amount"] <= EPS:
            continue
        here = {c["company_id"]: c["name"] for c in on.get(x["schedule_item_id"], [])} or anywhere
        if x["crew_id"] in here:
            continue
        g = out.setdefault((x["crew_id"], tuple(sorted(here))), {
            "crew_id": x["crew_id"], "crew_name": x["crew_name"], "amount": 0.0, "lines": [],
            "to": [{"id": i, "name": n} for i, n in here.items()]})
        g["amount"] = round(g["amount"] + x["amount"], 2)
        g["lines"].append(x["id"])
    return list(out.values())


def bundle(conn, eid):
    from app.billing.routes import _daily_rate_labor
    idx = crew_index(conn)
    ests = estimates(conn, eid)
    rng = ranges(conn, eid, idx)
    pk_by_est, _names = packages(conn, eid)
    sch = schedules(conn, eid)
    ls = lines_of(conn, [s["id"] for s in sch.values()], idx)
    offs = offers(conn, eid, idx)
    try:
        daily = _daily_rate_labor(conn, str(eid))
    except Exception:  # noqa: BLE001
        daily = {}
    bills = crew_bills(conn, eid, idx)
    out_ests = []
    counted_lines = []                     # (line, estimate key) for the crew burn-down
    for e in ests:
        if e["status"] == "rejected":
            continue
        key = e["key"]
        pkg, rs = est_ranges(conn, eid, e, rng, pk_by_est)
        s = sch.get(str(e["estimate_qbo_id"])) if e["estimate_qbo_id"] else None
        plan = None
        if e["status"] == "accepted":
            lines = ls.get(s["id"], []) if s else []
        else:
            plan = plan_for(conn, eid, e)
            lines = plan_lines(plan, idx) if plan else []
        counted = e["status"] == "accepted"
        labor_t = round(sum(x["labor"] for x in lines), 2)
        housing_t = round(sum(x["housing"] for x in lines), 2)
        by_crew = {}
        for x in lines:
            k = x["crew_id"]
            g = by_crew.setdefault(k, {"crew_id": k, "crew_name": x["crew_name"] or "No crew set", "labor": 0.0,
                                       "housing": 0.0, "lines": 0, "_ls": []})
            g["_ls"].append(x)
            g["labor"] = round(g["labor"] + x["labor"], 2)
            g["housing"] = round(g["housing"] + x["housing"], 2)
            g["lines"] += 1
            if counted:
                counted_lines.append((x, key))
        offer_key = str(e["estimate_qbo_id"]) if e["estimate_qbo_id"] else (f"co:{e['co_id']}" if e.get("co_id") else None)
        crews_out = []
        for k, g in by_crew.items():
            o = (offs.get((offer_key, k)) or offs.get((None, k))) if k else None
            g["total"] = round(g["labor"] + g["housing"], 2)
            g["offer"] = o
            g["offer_state"] = offer_state(o)
            # 12/16 (#61): a daily-rate offer's agreement is the rate: a new day
            # count doesn't need a new offer, a new rate does
            g["day_rate"], g["est_days"] = crew_daily(g.pop("_ls"))
            if o and (o["pay_basis"] or "lump") == "daily":
                labor_moved = g["day_rate"] is not None and abs(float(o["day_rate"] or 0) - g["day_rate"]) > EPS
            else:
                labor_moved = abs((o or {}).get("labor_amount", 0) - g["labor"]) > EPS
            g["offer_stale"] = bool(o and o["status"] in OPEN_OFFER and o.get("per_crew")
                                    and (labor_moved or abs(o["housing_amount"] - g["housing"]) > EPS))
            crews_out.append(g)
        # crews assigned on the dates but without lines yet: they show with "no lines"
        for r in ([] if (e["contract_labor"] <= EPS and not lines) else rs):
            for c in r["crews"]:
                if c["company_id"] not in by_crew:
                    by_crew[c["company_id"]] = None
                    o = offs.get((offer_key, c["company_id"]))
                    crews_out.append({"crew_id": c["company_id"], "crew_name": c["name"], "labor": 0.0, "housing": 0.0,
                                      "total": 0.0, "lines": 0, "offer": o, "offer_state": offer_state(o), "offer_stale": False})
        labor_need = e["contract_labor"]
        not_needed = labor_need <= EPS and not lines
        out_ests.append({
            "key": key, "estimate_qbo_id": e["estimate_qbo_id"], "co_id": e.get("co_id"), "doc_number": e["doc_number"],
            "kind": e["kind"], "status": e["status"], "counted": counted, "value": e["value"],
            "contract_labor": labor_need, "not_needed": not_needed, "pass_through": e["pass_through"],
            "daily": daily.get(str(e["estimate_qbo_id"])) if e["estimate_qbo_id"] else None,
            "package": pkg, "ranges": [{k2: v for k2, v in r.items() if k2 != "non_working"} for r in rs],
            "schedule_id": s["id"] if s else None, "plan_id": plan["id"] if plan else None,
            "invoice_lead_days": int((s or plan or {}).get("invoice_lead_days") or 7),
            "source": (s or {}).get("source"), "source_file": (s or {}).get("source_file_name"),
            "lines": lines, "by_crew": crews_out,
            "totals": {"labor": labor_t, "housing": housing_t, "total": round(labor_t + housing_t, 2),
                       "diff": round(labor_t - labor_need, 2),
                       "adds_up": (abs(labor_t - labor_need) <= EPS) if (lines or labor_need > EPS) else True},
        })
    # schedules with no estimate on the job (sheet scope files, deleted estimates): listed so nothing hides.
    # 12/15 (owner, #58/#59): "older schedules" are reference only: out of the
    # meters, the burn-down and every total (only the estimates' lines and the
    # QuickBooks bills count). Same rule as schedule_counts() / jobcost.NOT_COUNTED_SQL.
    known = {str(e["estimate_qbo_id"]) for e in ests if e["estimate_qbo_id"]}
    other = []
    for q, s in sch.items():
        if q in known:
            continue
        lines = ls.get(s["id"], [])
        other.append({"key": q, "schedule_id": s["id"], "doc_number": s["estimate_doc_number"], "source": s["source"], "counted": False,
                      "source_file": s["source_file_name"], "lines": lines,
                      "totals": {"labor": round(sum(x["labor"] for x in lines), 2),
                                 "housing": round(sum(x["housing"] for x in lines), 2)}})
    est_total = sum(float(e["contract_labor"] or 0) for e in ests if e["status"] == "accepted") + counted_housing(conn, eid)
    actuals = burn_down(counted_lines, bills, idx, est_total=est_total)
    # 12/15 (owner): a crew paid with no counted schedule on the job (its only one is
    # an older schedule, or none) isn't "paid over": it's "no current schedule:
    # paid $X" (as the Crews review's "No schedule" check), with its older schedule
    # shown for reference. Its pay stays in the job-level labor-paid comparison.
    older_by = defaultdict(float)
    for o in other:
        for x in o["lines"]:
            older_by[x["crew_id"]] += float(x["amount"] or 0)
    for g in actuals["by_crew"]:
        g["older_scheduled"] = round(older_by.get(g["crew_id"], 0.0), 2)
        g["no_schedule"] = g["scheduled"] <= EPS and g["paid"] > EPS
        if g["no_schedule"]:
            g["no_schedule_paid"], g["over"] = g["paid"], 0.0
    for e in out_ests:      # what the crew bills paid on the estimate's lines (labor / housing)
        ls_ = e["lines"]
        e["stray"] = stray_pay(e) if e["counted"] else []
        e["totals"]["paid_labor"] = round(sum(x.get("paid_labor", 0.0) for x in ls_), 2)
        e["totals"]["paid_housing"] = round(sum(x.get("paid_housing", 0.0) for x in ls_), 2)
    # old "% split across crews" rows not converted yet (read-only; Convert to crew lines)
    splits = defaultdict(list)
    for a in conn.execute(text("""SELECT a.estimate_qbo_id, a.company_crew_id, a.pct FROM project_estimate_crew_allocations a
                                  WHERE a.entity_id = :e ORDER BY a.sort_order, a.id"""), {"e": str(eid)}).mappings():
        splits[str(a["estimate_qbo_id"])].append({"crew_id": int(a["company_crew_id"]),
                                                  "crew_name": (idx.get(int(a["company_crew_id"])) or {}).get("company"),
                                                  "pct": float(a["pct"])})
    for e in out_ests:
        e["old_split"] = splits.get(str(e["estimate_qbo_id"])) if e["estimate_qbo_id"] else None
    # the crew companies on this job (Crew company assigned step + each estimate's paid crew)
    assigned = []
    def _add(cid):
        if cid and cid not in assigned:
            assigned.append(cid)
    for rs_ in rng.values():
        for r in rs_:
            for c in r["crews"]:
                _add(c["company_id"])
    for e in ests:
        _add(company_of(conn, e.get("header_crew_id"), idx) if e.get("header_crew_id") else None)
    for s in sch.values():
        _add(company_of(conn, s.get("crew_id"), idx) if s.get("crew_id") else None)
    # summary: paid / accepted-not-paid / not offered, over the counted lines
    paid = accepted = not_offered = 0.0
    st_by = {}
    for e in out_ests:
        for g in e["by_crew"]:
            st_by[(e["key"], g["crew_id"])] = g["offer_state"]
    for x, k in counted_lines:
        cov = x.get("paid", 0.0)
        paid += cov
        rest = x["amount"] - cov
        if rest <= EPS:
            continue
        if st_by.get((k, x["crew_id"])) == "accepted":
            accepted += rest
        else:
            not_offered += rest
    accepted_ests = [e for e in out_ests if e["counted"]]
    # 12/11 (Ashley, 7769): the job-level paid-over. `over_crew` is labor paid past a
    # crew's own lines; `over` also counts everything the crews were paid past the
    # labor + housing on the accepted estimates (12/15: older schedules don't count), and crew
    # labor paid past their contract labor. `over_when_paid` adds the lines not paid yet.
    contract_labor = round(sum(e["contract_labor"] for e in accepted_ests), 2)
    planned = round(sum(e["totals"]["labor"] + e["totals"]["housing"] for e in accepted_ests), 2)
    labor_paid = round(sum(g["labor_paid"] for g in actuals["by_crew"]), 2)
    housing_paid = round(sum(g["housing_counted"] for g in actuals["by_crew"]), 2)
    over_crew = round(sum(g["over"] for g in actuals["by_crew"]), 2)
    over_contract = round(max(0.0, labor_paid - contract_labor), 2) if contract_labor > EPS else 0.0
    paid_all = round(labor_paid + housing_paid, 2)
    over = round(max(over_crew, paid_all - planned if planned > EPS else 0.0, over_contract, 0.0), 2)
    over_when_paid = round(max(over, paid_all + accepted + not_offered - planned if planned > EPS else 0.0, 0.0), 2)
    return {
        "entity_id": str(eid),
        "companies": companies(conn),
        "assigned_crews": assigned,
        "estimates": out_ests,
        "other_schedules": other,
        "actuals": actuals,
        "summary": {"contract_labor": contract_labor, "planned": planned,
                    "labor": round(sum(e["totals"]["labor"] for e in accepted_ests), 2),
                    "housing": round(sum(e["totals"]["housing"] for e in accepted_ests), 2),
                    "paid": round(paid, 2), "accepted_not_paid": round(accepted, 2),
                    "not_offered": round(not_offered, 2),
                    "over": over, "over_crew": over_crew, "over_contract": over_contract, "over_when_paid": over_when_paid,
                    "no_schedule_paid": round(sum(g.get("no_schedule_paid", 0.0) for g in actuals["by_crew"]), 2),
                    "no_schedule_crews": [g["crew_name"] for g in actuals["by_crew"] if g.get("no_schedule")],
                    "paid_all": paid_all, "paid_total": round(sum(g["paid"] for g in actuals["by_crew"]), 2),
                    "labor_paid": labor_paid, "housing_paid": housing_paid,
                    "housing_extra": round(sum(g["housing_extra"] for g in actuals["by_crew"]), 2),
                    "pending_labor": round(sum(e["contract_labor"] for e in out_ests if e["status"] == "pending"), 2)},
    }


def paid_map(conn, eid):
    """{installment id: amount QuickBooks has paid on it} by the crew burn-down
    (a line the crew was already paid for stays when lines are rebuilt)."""
    idx = crew_index(conn)
    from app.billing.routes import _estimate_statuses
    st = _estimate_statuses(conn, str(eid))
    sch = schedules(conn, eid)
    ls = lines_of(conn, [s["id"] for q, s in sch.items() if schedule_counts(st.get(str(q)))], idx)   # 12/15: not older schedules
    counted = [(x, None) for v in ls.values() for x in v]
    burn_down(counted, crew_bills(conn, eid, idx), idx)
    return {x["id"]: x.get("paid", 0.0) for x, _k in counted}


AHEAD_DAYS = 10     # over the estimate, a bill covers a line still ahead only this many days after it


def _burn_dated(mine, bills, amount_key, paid_key, cap=None):
    """Over the estimate: one crew's bills (oldest first) onto its lines. Lines whose
    date passed are covered by any of the money (change orders are often scheduled
    after they were billed: 5402, 6304). A line still ahead counts in full unless a
    bill came in within AHEAD_DAYS of its date. Returns the money left over."""
    today = date.today().isoformat()
    left, used = 0.0, 0.0
    for b in sorted(bills, key=lambda b: str(b.get("date") or "")):
        amt = float(b["amount"] or 0)
        if cap is not None:
            amt = min(amt, max(0.0, cap - used))
            used += amt
        d = _d(b.get("date"))
        until = (d + timedelta(days=AHEAD_DAYS)).isoformat() if d else "9999"
        for x in mine:
            if amt <= EPS:
                break
            if not x["pay_date"] or (x["pay_date"] >= today and x["pay_date"] > until):
                continue
            t = round(min(amt, max(0.0, x[amount_key] - x[paid_key])), 2)
            if t > EPS:
                x[paid_key] = round(x[paid_key] + t, 2)
                amt = round(amt - t, 2)
        left = round(left + max(0.0, amt), 2)
    return left


def burn_down(counted_lines, bills, idx, est_total=None):
    """Each crew company's bills pay its lines off across the job, earliest pay
    date first (12/11 Ashley: labor and housing burn down separately):
      * Contract Labor bills pay the lines' labor; labor paid beyond all of it
        covers housing still unpaid (a crew billed housing as labor), the rest is
        "over" (paid over the schedule);
      * the crew's own Lodging lines (and old "Contract Labor - Housing" lines) pay
        the lines' housing, up to the housing on its lines; beyond that it is a
        Lodging expense (housing_extra), never crew "over".
    Sets line["paid"], line["paid_labor"], line["paid_housing"] and line["state"].
    12/22 (owner): once the job's crew bills pass its labor estimate (est_total =
    labor + housing), pay lines still ahead count in full (_burn_dated). Within the estimate, money
    paid ahead still comes off the next lines.
    12/18 (Ashley): line["billed"] / crew["billed"] = the part of that money on bills
    entered in QuickBooks but not paid yet (the newest money: the paid-over part
    first, then the latest lines). "paid" stays everything billed (paid_map and
    line locking use it); the page shows the entered part as not paid."""
    lab_by, hz_by = defaultdict(float), defaultdict(float)
    bills_by = defaultdict(list)
    other = []
    for b in bills:
        if b["company_id"]:
            (hz_by if b["kind"] == "housing" else lab_by)[b["company_id"]] += b["amount"]
            bills_by[b["company_id"]].append(b)
        else:
            other.append(b)
    sched_by = defaultdict(list)
    for x, _k in counted_lines:
        sched_by[x["crew_id"]].append(x)
    crews_out = []
    over_est = est_total is not None and sum(float(b["amount"] or 0) for b in bills) > float(est_total) + 1.0
    for cid in set(sched_by) | set(lab_by) | set(hz_by):
        mine = sorted(sched_by.get(cid, []), key=lambda x: (x["pay_date"] or "9999", x["seq"] or 0, str(x["id"])))
        lpool, hpool = round(lab_by.get(cid, 0.0), 2), round(hz_by.get(cid, 0.0), 2)
        if over_est:
            for x in mine:
                x["paid_labor"] = x["paid_housing"] = 0.0
                x["_lab"] = max(0.0, round(float(x["amount"] or 0) - float(x["housing"] or 0), 2))
                x["_hz"] = max(0.0, round(float(x["housing"] or 0), 2))
            mb = bills_by.get(cid, [])
            lpool = _burn_dated(mine, [b for b in mb if b["kind"] != "housing"], "_lab", "paid_labor")
            hpool = _burn_dated(mine, [b for b in mb if b["kind"] == "housing"], "_hz", "paid_housing")
            last = max((str(b.get("date") or "") for b in mb), default="")
            for x in mine:
                x.pop("_lab"); x.pop("_hz")
        for x in ([] if over_est else mine):
            lab = max(0.0, round(float(x["amount"] or 0) - float(x["housing"] or 0), 2))
            hz = max(0.0, round(float(x["housing"] or 0), 2))
            pl = round(min(lab, max(0.0, lpool)), 2); lpool = round(lpool - pl, 2)
            ph = round(min(hz, max(0.0, hpool)), 2); hpool = round(hpool - ph, 2)
            x["paid_labor"], x["paid_housing"] = pl, ph
        for x in mine:      # labor paid beyond every line's labor covers unpaid housing
            if over_est and (x["pay_date"] or "9999") > last:
                continue
            gap = round(max(0.0, float(x["housing"] or 0)) - x["paid_housing"], 2)
            if gap > EPS and lpool > EPS:
                t = round(min(gap, lpool), 2); lpool = round(lpool - t, 2)
                x["paid_housing"] = round(x["paid_housing"] + t, 2)
        for x in mine:
            cov = round(x["paid_labor"] + x["paid_housing"], 2)
            x["paid"] = cov
            x["state"] = "paid" if cov >= x["amount"] - EPS and x["amount"] > EPS else ("partial" if cov > EPS else "scheduled")
            x["billed"] = 0.0
        opn = round(sum(float(b.get("open") or 0) for b in bills_by.get(cid, [])), 2)
        opn_left = round(max(0.0, opn - max(0.0, lpool) - max(0.0, hpool)), 2)   # extra money takes the open part first
        for x in sorted(mine, key=lambda x: (x["pay_date"] or "9999", x["seq"] or 0, str(x["id"])), reverse=True):
            if opn_left <= EPS:
                break
            t = round(min(x["paid"], opn_left), 2)
            if t > EPS:
                x["billed"] = t
                opn_left = round(opn_left - t, 2)
        sched = round(sum(x["amount"] for x in mine), 2)
        hz_sched = round(sum(max(0.0, float(x["housing"] or 0)) for x in mine), 2)
        lab_sched = round(sched - hz_sched, 2)
        lab_paid, hz_paid = round(lab_by.get(cid, 0.0), 2), round(hz_by.get(cid, 0.0), 2)
        hz_counted = round(min(hz_paid, hz_sched), 2)
        got = round(sum(x["paid"] for x in mine) + max(0.0, lpool), 2)     # what counts as crew pay
        c = idx.get(cid) if cid else None
        crews_out.append({"crew_id": cid, "crew_name": (c or {}).get("company") or "No crew set",
                          "scheduled": sched, "labor_scheduled": lab_sched, "housing_scheduled": hz_sched,
                          "paid": got, "left": round(max(0.0, sched - got), 2),
                          "over": round(max(0.0, lpool), 2),
                          "labor_paid": lab_paid, "housing_paid": hz_paid, "housing_counted": hz_counted,
                          "housing_extra": round(max(0.0, hpool), 2),
                          "billed": opn,                      # 12/18: entered in QuickBooks, not paid yet
                          "bills": bills_by.get(cid, [])})
    crews_out.sort(key=lambda g: -(g["scheduled"] or g["paid"]))
    return {"by_crew": crews_out,
            "other": other,                       # Contract Labor from a vendor not mapped to a crew company
            "other_total": round(sum(b["amount"] for b in other), 2),
            "total_paid": round(sum(b["amount"] for b in bills), 2),
            "total_billed": round(sum(float(b.get("open") or 0) for b in bills), 2)}


# ── writes ────────────────────────────────────────────────────────────────────

def ensure_schedule(conn, eid, est, crew_id=None):
    """The estimate's crew pay schedule (one per estimate), made when missing."""
    sid = conn.execute(text("SELECT id FROM project_payment_schedules WHERE entity_id = :e AND estimate_qbo_id = :q"),
                       {"e": str(eid), "q": est["estimate_qbo_id"]}).scalar()
    if sid:
        return int(sid)
    rs = est_ranges(conn, eid, est)[1]
    dated = [r for r in rs if r["start"] and r["end"]]
    s = min((r["start"] for r in dated), default=None)
    en = max((r["end"] for r in dated), default=None)
    return int(conn.execute(text("""
        INSERT INTO project_payment_schedules (entity_id, estimate_qbo_id, estimate_doc_number, crew_id, contract_labor,
                                               start_date, end_date, invoice_lead_days, dates_confirmed)
        VALUES (:e, :q, :dn, :c, :cl, :s, :en, 7, 0)"""),
        {"e": str(eid), "q": est["estimate_qbo_id"], "dn": est["doc_number"], "c": crew_id or est.get("header_crew_id"),
         "cl": est["contract_labor"], "s": s, "en": en}).lastrowid)


def sync_housing(conn, sid):
    """The schedule's chosen housing (lodging_included) = the housing typed on its
    lines, and the estimate's Lodging plan follows (payments.set_housing)."""
    from app.payments.routes import set_housing
    tot = conn.execute(text("SELECT COALESCE(SUM(housing), 0) FROM project_payment_installments WHERE schedule_id = :s"),
                       {"s": sid}).scalar()
    cur = conn.execute(text("SELECT COALESCE(lodging_included, 0), lodging_note FROM project_payment_schedules WHERE id = :s"),
                       {"s": sid}).first()
    if cur is None or abs(float(cur[0] or 0) - float(tot or 0)) <= EPS:
        return False
    set_housing(conn, sid, float(tot or 0) or None, cur[1])
    return True


def _pay_rule(conn, eid, est, r, lead):
    """(first, last) payday for a date range, by the crew pay rules in billing
    (2nd payday after the PO, never before the work; short jobs paid on the first
    payday on/after their last day). Dates come from the range as it is now."""
    from app.billing.routes import _crew_plan, _pd
    po = _pd(est.get("accepted_date")) or _pd(est.get("txn_date"))
    plan = _crew_plan(1.0, _d(r["start"]), _d(r["end"]), po, lead)
    return plan[0]["pay_date"], plan[-1]["pay_date"]


def build_fill(conn, eid, est, labor_total, keep_after=None, lead=7, fallback_crew=None, one_range=None):
    """Lines for an estimate from its crews' dates: one per crew per date range per
    payday, labor split by days on site (weekends count unless marked off).
    keep_after: only days paid after this date (paid lines stay as they are).
    Returns [{crew_id, schedule_item_id, pay_date, send_invoice_date, labor, note}]."""
    from app.billing.routes import _payday_after
    idx = crew_index(conn)
    rs = [one_range] if one_range else est_ranges(conn, eid, est)[1]
    rs = [r for r in rs if r.get("start") and r.get("end")]
    if not rs:
        raise ValueError("Set this estimate's dates first: the lines are built from its date ranges.")
    units = []
    for r in rs:
        days = work_days(r["start"], r["end"], r.get("non_working"))
        crews = [c["company_id"] for c in (r.get("crews") or [])] or [company_of(conn, fallback_crew, idx)]
        first, last = _pay_rule(conn, eid, est, r, lead)
        by_pay = defaultdict(list)
        for d in days:
            pay = _payday_after(d - timedelta(days=1))
            pay = min(max(pay, first), last)
            if keep_after and pay <= keep_after:
                continue
            by_pay[pay].append(d)
        for cid in crews:
            for pay, ds in sorted(by_pay.items()):
                units.append({"crew_id": cid, "range": r, "pay": pay, "days": ds})
    n = sum(len(u["days"]) for u in units)
    if not n or labor_total <= EPS:
        return []
    per = labor_total / n
    out, acc = [], 0.0
    for k, u in enumerate(units):
        amt = round(per * len(u["days"]), 2) if k < len(units) - 1 else round(labor_total - acc, 2)
        acc = round(acc + amt, 2)
        a, b = u["days"][0], u["days"][-1]
        span = f"{a.month}/{a.day}" if a == b else f"{a.month}/{a.day}–{b.month}/{b.day}"
        out.append({"crew_id": u["crew_id"], "schedule_item_id": u["range"].get("id"),
                    "pay_date": u["pay"].isoformat(), "send_invoice_date": (u["pay"] - timedelta(days=lead)).isoformat(),
                    "labor": amt, "note": f"{span} · {len(u['days'])} day{'s' if len(u['days']) != 1 else ''}"})
    return out


# ── old "% split across crews" → per-crew lines (12/11, Ashley) ──────────────

def _shares(amount, weights):
    amount = round(float(amount), 2)
    tot = sum(weights)
    out, acc = [], 0.0
    for i, w in enumerate(weights):
        if i < len(weights) - 1:
            s = round(amount * w / tot, 2) if tot > EPS else 0.0
            acc = round(acc + s, 2)
        else:
            s = round(amount - acc, 2)
        out.append(s)
    return out


def split_plan(conn, eid, q):
    """What converting one estimate's % split into per-crew lines would do (no
    writes). Paid / QuickBooks-linked lines stay whole on the crew whose bill
    paid them; every open line is shared so each crew ends at its % of the labor.
    {allocs, schedule_id, labor, target{name: $}, lines:[{row, action, crew_id, crew, pay_date,
     send_invoice_date, labor, housing, status, note, from_amount}], result{name: $}, note}"""
    allocs = [{"company": int(a["company_crew_id"]), "name": a["name"], "pct": float(a["pct"])}
              for a in conn.execute(text("""SELECT a.company_crew_id, a.pct, w.name FROM project_estimate_crew_allocations a
                                            JOIN work_crews w ON w.id = a.company_crew_id
                                            WHERE a.entity_id = :e AND a.estimate_qbo_id = :q ORDER BY a.sort_order, a.id"""),
                                       {"e": str(eid), "q": str(q)}).mappings()]
    item = {"allocs": allocs, "schedule_id": None, "lines": [], "note": "", "labor": 0.0, "target": {}, "result": {}}
    if not allocs:
        item["note"] = "This estimate has no % split."
        return item
    s = conn.execute(text("SELECT id, crew_id FROM project_payment_schedules WHERE entity_id = :e AND estimate_qbo_id = :q"),
                     {"e": str(eid), "q": str(q)}).mappings().first()
    if not s:
        item["note"] = "No payments yet: only the % split is removed."
        return item
    item["schedule_id"] = int(s["id"])
    ins = [dict(r) for r in conn.execute(text("""
        SELECT i.id, i.seq, i.pay_date, i.send_invoice_date, i.amount, COALESCE(i.housing, 0) housing, i.status, i.qbo_txn_id, i.note,
               (SELECT COALESCE(w.parent_id, w.id) FROM qbo_transactions t JOIN work_crews w ON w.vendor_qbo_id = t.vendor_qbo_id
                 WHERE t.qbo_id = i.qbo_txn_id AND t.entity_type = 'Bill' ORDER BY w.parent_id IS NULL DESC LIMIT 1) bill_company
        FROM project_payment_installments i WHERE i.schedule_id = :s ORDER BY i.seq, i.id"""), {"s": s["id"]}).mappings()]
    labor = round(sum(float(i["amount"]) - float(i["housing"]) for i in ins), 2)
    comps = [a["company"] for a in allocs]
    names = {a["company"]: a["name"] for a in allocs}
    target = dict(zip(comps, _shares(labor, [a["pct"] for a in allocs])))
    left = dict(target)
    sched_co = None
    if s["crew_id"]:
        sched_co = company_of(conn, s["crew_id"])
    paid = [i for i in ins if i["status"] == "paid" or i["qbo_txn_id"]]
    open_ = [i for i in ins if i not in paid]
    for i in paid:
        c = i["bill_company"] if i["bill_company"] in left else (sched_co if sched_co in left else comps[0])
        lab = round(float(i["amount"]) - float(i["housing"]), 2)
        left[c] = round(left[c] - lab, 2)
        item["lines"].append({"row": int(i["id"]), "action": "keep (paid)", "crew_id": c, "crew": names[c],
                              "pay_date": _iso(i["pay_date"]), "send_invoice_date": _iso(i["send_invoice_date"]),
                              "labor": lab, "housing": float(i["housing"]), "status": i["status"], "note": i["note"],
                              "from_amount": float(i["amount"])})
    over = {c: -v for c, v in left.items() if v < -EPS}
    if over:
        item["note"] = "Paid payments are more than a crew's share: " + ", ".join(f"{names[c]} by ${v:,.2f}" for c, v in over.items())
    w = [max(0.0, left[c]) for c in comps]
    if sum(w) <= EPS:
        w = [a["pct"] for a in allocs]
    for i in open_:
        lab = round(float(i["amount"]) - float(i["housing"]), 2)
        first = True
        for c, amt in zip(comps, _shares(lab, w)):
            if amt <= EPS and not first:
                continue
            item["lines"].append({"row": int(i["id"]) if first else None, "action": "reuse" if first else "new", "crew_id": c,
                                  "crew": names[c], "pay_date": _iso(i["pay_date"]), "send_invoice_date": _iso(i["send_invoice_date"]),
                                  "labor": amt, "housing": float(i["housing"]) if first else 0.0, "status": i["status"] or "pending",
                                  "note": i["note"], "from_amount": float(i["amount"]), "schedule_item_id": None})
            first = False
    item["labor"] = labor
    item["target"] = {names[c]: target[c] for c in comps}
    tot = {}
    for l in item["lines"]:
        tot[l["crew"]] = round(tot.get(l["crew"], 0) + l["labor"], 2)
    item["result"] = tot
    return item


def split_apply(conn, eid, q, item):
    """Write a split_plan: the % rows go, each line gets its crew."""
    sid = item.get("schedule_id")
    if sid:
        seq = conn.execute(text("SELECT COALESCE(MAX(seq), 0) FROM project_payment_installments WHERE schedule_id = :s"),
                           {"s": sid}).scalar() or 0
        for l in item["lines"]:
            if l["row"] is not None:
                conn.execute(text("""UPDATE project_payment_installments SET crew_id = :c, amount = :a, edited = 1, amount_edited = 1
                                     WHERE id = :i AND schedule_id = :s"""),
                             {"c": l["crew_id"], "a": round(l["labor"] + l["housing"], 2), "i": l["row"], "s": sid})
            else:
                seq += 1
                conn.execute(text("""INSERT INTO project_payment_installments (schedule_id, crew_id, seq, pay_date, send_invoice_date,
                                         amount, status, note, edited, amount_edited)
                                     VALUES (:s, :c, :seq, :pd, :inv, :a, :st, :nt, 1, 1)"""),
                             {"s": sid, "c": l["crew_id"], "seq": seq, "pd": l["pay_date"], "inv": l["send_invoice_date"],
                              "a": l["labor"], "st": l["status"] or "pending", "nt": l["note"]})
    conn.execute(text("DELETE FROM project_estimate_crew_allocations WHERE entity_id = :e AND estimate_qbo_id = :q"),
                 {"e": str(eid), "q": str(q)})
