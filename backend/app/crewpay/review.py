"""
Crew pay review (2026-12-05, for Shanna): every open job's crew pay on one page.

  GET /api/crew-payments/review

Built on the Contractor Payments dataset (service.py: issues and decisions,
pay runs, crew forms) and adds what the review page needs:

  pay lines     every payment line of a crew pay schedule, with the QuickBooks
                bills that paid it. Bills are matched to lines by pay Friday
                (crews are paid every other Friday): a bill goes to the line
                due the same pay Friday, else to the oldest line still short
                (a late payment) up to one pay Friday ahead; what's left over
                is "paid with no line". A crew Lodging bill (the crew billing
                its housing separately) pays the same line as its labor.
  housing       (12/15) a crew's own Lodging bills are crew pay only up to the
                housing on its pay lines (the rest is a Lodging expense, as in
                Project Setup and the forecast).
                the crew's housing counts once: what the schedule records
                (lodging_included, filled from the Housing column) or the
                crew's Lodging bills, whichever is more. Hotels OPI books
                itself are listed but aren't crew pay.
  job status    Over the estimate  labor paid (paid - housing) above the
                                   estimate's labor + pending change orders
                No schedule        a crew paid on the job, or assigned to a
                                   running job, with no pay schedule (per crew)
                Paid ahead         a crew paid more than its schedule through
                                   this pay Friday, still within the estimate
                Needs a look       any other open check
  older         (12/15, owner #58/#59) a schedule whose estimate isn't on the job
                any more ("Older schedules not tied to a current estimate" in
                Project Setup) is shown for reference only: its payments are in
                ref_lines, never in the pay lines, the pay Fridays or any total
  covered       (12/15) money paid on a job beyond what matched a pay Friday
                (paid early, in a lump, or more than a payment) pays the crew's
                payments still short, oldest first, as the forecast's burn-down
                does: those show as covered, not still to pay
  which jobs    running, not started, finished in the last 90 days, and (12/15)
                every job whose books are open (projects/books.forecast_candidates,
                the Cash Flow rule): crew pay still owed there shows wherever
                Pay runs shows it. A job whose books are closed owes nothing here.
  entered bills (12/16, Ashley) a crew bill entered in QuickBooks but not paid yet
                (an open balance) still matches its pay line, but the line isn't
                paid: it shows "Bill entered, not paid" and stays on Pay runs until
                QuickBooks records the bill payment. A part-paid bill counts only
                what's been paid. "got" on a line is money actually paid; "billed"
                is what's entered and still open. The checks (over the estimate,
                paid ahead) count entered bills too: the crew's work is billed.
  Drive         each schedule beside the Payment Schedule sheet it came from,
                compared live: the app as it is now against the sheet as last
                read (nightly). The app never writes to the sheets.
"""
import json
import math
from collections import defaultdict
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import bindparam, text

from app.db import engine
from app.crewlines.service import ACCEPTED_QBO
from app.jobcost import service as JC
from . import service as S

RECENT_DAYS = 90             # finished jobs kept for the "recently finished" scope
REF_FRIDAY = date(2026, 1, 2)
TZ = ZoneInfo("America/Chicago")      # the office's day; the server runs in UTC
PAPER = {"no_forms"}
DRIVE = {"app_edit", "file"}
REPLACED = {"paid_over", "labor_over", "no_schedule"}   # judged here per crew instead
OWED = ("unpaid", "due", "planned", "part", "billed")   # a pay line still to pay (when short by more than the tolerance)


def _x(sql, *names):
    q = text(sql)
    return q.bindparams(*[bindparam(n, expanding=True) for n in names]) if names else q


def _iso(d):
    return str(d)[:10] if d else None


def _d(v):
    if not v:
        return None
    if isinstance(v, date):
        return v
    try:
        return date.fromisoformat(str(v)[:10])
    except ValueError:
        return None


def _j(v):
    if v is None:
        return {}
    if isinstance(v, (bytes, bytearray)):
        v = v.decode("utf-8")
    return json.loads(v) if isinstance(v, str) else v


class Cycle:
    """Pay Fridays: every other Friday. Which week is worked out from the
    schedules themselves (the parity most Friday payments fall on)."""

    def __init__(self, dates):
        par = [0, 0]
        for d in dates:
            if d and d.weekday() == 4:
                par[((d - REF_FRIDAY).days // 7) % 2] += 1
        self.anchor = REF_FRIDAY + timedelta(days=7 if par[1] > par[0] else 0)
        self.on, self.fridays = max(par), sum(par)

    def k(self, d):
        """The pay Friday a date belongs to; a date a week off goes to the next one."""
        return math.floor((d - self.anchor).days / 14 + 0.5 + 1e-9) if d else None

    def friday(self, k):
        return self.anchor + timedelta(days=14 * k)


def _tol(v):
    return S._tol(v)


def owes(l):
    """A pay line still to pay: nothing paid on it yet, or short by more than the
    tolerance (12/15: a small payment with nothing paid, like 5235's $200, is owed)."""
    left = l["amount"] - l["got"]
    return left > (_tol(l["amount"]) if l["got"] > 0.004 else 0.004)


def build():
    today = datetime.now(TZ).date()
    base = S.dataset()
    alljobs = {j["id"]: j for j in JC.dataset()["jobs"]}

    def keep(j):
        return j and (j["state"] in ("active", "upcoming")
                      or (j["state"] == "finished" and j.get("end") and j["end"] >= str(today - timedelta(days=RECENT_DAYS))))

    from app.projects.books import forecast_candidates
    with engine.connect() as conn:
        books_open = set(forecast_candidates(conn))
    # 12/15 (owner, 5235): a finished job whose books are still open keeps its crew pay owed
    cand = [e for e, j in alljobs.items() if keep(j) or e in books_open]
    with engine.connect() as conn:
        co, by_vendor = S._crews(conn)
        names = {}                          # lower name / boss -> company (lodging vendors)
        for r in conn.execute(text("SELECT id, name, boss_name FROM work_crews")).mappings():
            c = co.get(r["id"])
            for n in (r["name"], r["boss_name"]):
                if c and n and len(n.strip()) > 3:
                    names.setdefault(n.strip().lower(), c)
        scheds = [dict(r) for r in conn.execute(_x("""
            SELECT s.id, s.entity_id, s.estimate_qbo_id, s.estimate_doc_number, s.crew_id, s.source, s.source_file_id, s.source_file_name,
                   s.source_modified, s.lodging_included, s.invoice_lead_days, s.contract_labor,
                   (SELECT d.id FROM documents d WHERE d.source_drive_id = s.source_file_id
                     ORDER BY d.entity_id = s.entity_id DESC, d.id DESC LIMIT 1) AS doc_id
            FROM project_payment_schedules s WHERE s.entity_id IN :es ORDER BY s.id""", "es"), {"es": cand}).mappings()]
        # each schedule's estimate: status (Rejected ones are hidden on the page) and total (12/9)
        est_info = {}
        est_ids = defaultdict(set)          # the job's QuickBooks estimates: a schedule on none of them is "older"
        est_q = {}                          # (job, estimate qbo id) -> its latest QuickBooks status
        for r in conn.execute(_x("""
            SELECT customer_qbo_id AS e, qbo_id AS q, doc_number AS doc, txn_status AS st, total_amt AS amt
            FROM qbo_transactions WHERE entity_type = 'Estimate' AND customer_qbo_id IN :es ORDER BY id""", "es"),
                {"es": cand}).mappings():
            est_info[(str(r["e"]), str(r["doc"]))] = {"status": r["st"] or "", "total": float(r["amt"] or 0)}
            est_ids[str(r["e"])].add(str(r["q"]))
            est_q[(str(r["e"]), str(r["q"]))] = r["st"] or ""
        insts = defaultdict(list)
        if scheds:
            for r in conn.execute(_x("""
                SELECT id, schedule_id, seq, pay_date, send_invoice_date, amount, housing, status, note, sheet_paid, paid_source,
                       crew_id AS own_crew, pay_basis, day_rate, est_days
                FROM project_payment_installments WHERE schedule_id IN :ss AND amount <> 0 ORDER BY seq, id""", "ss"),
                    {"ss": [s["id"] for s in scheds]}).mappings():
                insts[r["schedule_id"]].append(dict(r))
        labor = sorted((dict(l) for l in S._paid_lines(conn, entity_ids=cand)), key=lambda l: l["line_id"])   # a fixed order: bills on one day match lines in it
        lodg = [dict(r) for r in conn.execute(_x("""
            SELECT l.id AS line_id, l.line_customer_qbo_id AS e, t.txn_date AS d, t.entity_type AS type, t.doc_number AS doc, t.qbo_id AS txn,
                   COALESCE(t.vendor_qbo_id, JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.EntityRef.value'))) AS vendor,
                   COALESCE(JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.VendorRef.name')), JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.EntityRef.name'))) AS vendor_name,
                   l.amount AS a, l.description AS descr, t.balance_amt AS bal, t.total_amt AS tot, t.due_date AS due,
                   COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.AccountBasedExpenseLineDetail.AccountRef.name')),
                            JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name'))) AS acct
            FROM qbo_transaction_lines l JOIN qbo_transactions t ON t.id = l.transaction_id
            WHERE l.line_customer_qbo_id IN :es AND t.entity_type IN ('Bill', 'Purchase', 'VendorCredit')
              AND LOWER(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.AccountBasedExpenseLineDetail.AccountRef.name')),
                                 JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')), '')) REGEXP 'lodg|hotel|housing'
            ORDER BY t.txn_date""", "es"), {"es": cand}).mappings()]
        # 12/16 (Ashley): when QuickBooks paid each bill (Bill Payments link to the bills they pay)
        bill_ids = {str(l["txn"]) for l in labor if l["type"] == "Bill"} | {str(l["txn"]) for l in lodg if l["type"] == "Bill"}
        paid_on = {}
        if bill_ids:
            for r in conn.execute(text("""SELECT txn_date, raw_json FROM qbo_transactions
                                         WHERE entity_type = 'BillPayment' AND txn_date >= CURDATE() - INTERVAL 800 DAY""")).mappings():
                try:
                    pj = _j(r["raw_json"])
                except ValueError:
                    continue
                for ln in pj.get("Line") or []:
                    for lt in ln.get("LinkedTxn") or []:
                        t = str(lt.get("TxnId") or "")
                        if lt.get("TxnType") == "Bill" and t in bill_ids and (t not in paid_on or r["txn_date"] > paid_on[t]):
                            paid_on[t] = r["txn_date"]
        assigned = defaultdict(set)
        for e, cid in conn.execute(_x("""SELECT entity_id, crew_id FROM project_estimate_billing
                                         WHERE entity_id IN :es AND crew_id IS NOT NULL AND pass_through = 0""", "es"), {"es": cand}):
            c = co.get(cid)
            if c:
                assigned[str(e)].add(c["name"])
        files = defaultdict(list)
        for r in conn.execute(_x("""SELECT file_id, name, path, modified, entity_id, parsed FROM gsync_payment_files
                                    WHERE entity_id IN :es AND status = 'ok'""", "es"), {"es": cand}).mappings():
            p = _j(r["parsed"])
            if p.get("_superseded_by") or p.get("_duplicate_of"):
                continue
            rows = [{"num": x.get("num"), "date": _iso(x.get("pay_date") or x.get("date")), "amount": float(x["amount"]) if x.get("amount") is not None else None,
                     "paid": bool(x.get("paid")), "note": x.get("note")} for x in (p.get("rows") or [])]
            files[str(r["entity_id"])].append({"fid": r["file_id"], "name": r["name"], "path": r["path"], "modified": _iso(r["modified"]),
                                               "ptd": p.get("ptd"), "rows": rows})

    def crew_of_vendor(vid, vname):
        c = by_vendor.get(str(vid or ""))
        if c:
            return c
        v = (vname or "").strip().lower()
        if not v:
            return None
        if v in names:
            return names[v]
        return next((c for n, c in names.items() if len(n) > 5 and (n in v or v in n)), None)

    # ---- pay lines ----
    lines, sched_out, ref_lines = [], [], []
    for s in scheds:
        e = str(s["entity_id"])
        c = co.get(s["crew_id"]) if s["crew_id"] else None
        crew0 = c["name"] if c else "No crew set"
        # 12/11 (T148): a Pending or Rejected estimate's payments aren't owed: they
        # stay out of the pay Fridays, the pay runs and every total (the schedule
        # itself still lists, marked not counted)
        est_st = ((est_info.get((e, str(s["estimate_doc_number"]))) or {}).get("status") or "").lower()
        # 12/15 (owner #58/#59): a schedule not tied to an estimate on the job (an
        # older Drive sheet, a deleted estimate) is Setup's "Older schedules not tied
        # to a current estimate": reference only, never counted (crewlines.bundle's rule)
        # Counted = the schedule's estimate is an accepted QuickBooks estimate on the
        # job (its latest copy: Accepted / Converted / Closed), the same rule as
        # Project Setup (crewlines.service.schedule_counts, jobcost NOT_COUNTED_SQL).
        older = str(s["estimate_qbo_id"] or "") not in est_ids.get(e, set())
        counted = not older and est_q.get((e, str(s["estimate_qbo_id"]))) in ACCEPTED_QBO
        rows = insts.get(s["id"], []) if counted else []
        for r in (insts.get(s["id"], []) if older else []):
            oc = co.get(r["own_crew"]) if r.get("own_crew") else None
            ref_lines.append({"id": r["id"], "sid": s["id"], "e": e, "crew": oc["name"] if oc else crew0, "seq": r["seq"],
                              "d": r["pay_date"], "date": _iso(r["pay_date"]), "amount": float(r["amount"]),
                              "housing": float(r["housing"] or 0), "status": r["status"], "note": r["note"]})
        # 12/11 (crew pay lines): a line naming its own crew counts for that crew;
        # one estimate's schedule then shows once per crew it pays
        parts = {}
        for r in rows:
            oc = co.get(r["own_crew"]) if r.get("own_crew") else None
            crew = oc["name"] if oc else crew0
            parts.setdefault(crew, []).append(r)
            lines.append({"id": r["id"], "sid": s["id"], "e": e, "crew": crew, "seq": r["seq"], "d": r["pay_date"],
                          "date": _iso(r["pay_date"]), "inv": _iso(r["send_invoice_date"]), "amount": float(r["amount"]),
                          "housing": float(r["housing"] or 0), "status": r["status"], "note": r["note"],
                          "marked": r["status"] == "paid", "paid_source": r["paid_source"],
                          # 12/16 (#61): a daily-rate line: rate x estimated days = its labor
                          "rate": float(r["day_rate"]) if r.get("pay_basis") == "daily" and r.get("day_rate") is not None else None,
                          "days": float(r["est_days"]) if r.get("pay_basis") == "daily" and r.get("est_days") is not None else None})
        if not parts:
            parts = {crew0: []}
        multi = len(parts) > 1
        for crew, prow in parts.items():
            sched_out.append({"id": s["id"], "e": e, "crew": crew, "est": s["estimate_doc_number"], "source": s["source"],
                            "file_id": s["source_file_id"], "file": s["source_file_name"], "modified": _iso(s["source_modified"]),
                            "lodging": (round(sum(float(r["housing"] or 0) for r in prow), 2) if multi else float(s["lodging_included"] or 0)),
                            "lead": int(s["invoice_lead_days"] or 7),
                            "doc_id": s["doc_id"], "total": round(sum(float(r["amount"]) for r in prow), 2),
                            "est_status": (est_info.get((e, str(s["estimate_doc_number"]))) or {}).get("status", ""),
                            "counted": counted, "older": older,
                            "ref_total": round(sum(float(r["amount"]) for r in insts.get(s["id"], [])), 2) if older else None,
                            "est_total": (est_info.get((e, str(s["estimate_doc_number"]))) or {}).get("total")})
    cyc = Cycle([l["d"] for l in lines + ref_lines])
    k_now = cyc.k(today)
    if cyc.friday(k_now) < today:
        k_now += 1
    for l in lines:
        l["k"] = cyc.k(l["d"])

    # ---- bills: contract labor + the crew's own lodging, one per bill per job ----
    bills = {}
    has_sched = {(l["e"], l["crew"]) for l in lines} | {(s["e"], s["crew"]) for s in sched_out if not s["older"]}

    def crew_key(e, c, vname):
        crew = c["name"] if c else (vname or "Unknown vendor")
        if (e, crew) not in has_sched and (e, "No crew set") in has_sched:
            crew = "No crew set"              # an unnamed schedule: its bills count against it
        return crew

    def open_share(l):
        """The part of a bill QuickBooks hasn't paid yet (0..1): its open balance over
        its total. Checks, card charges and credits are paid when entered."""
        if l["type"] != "Bill":
            return 0.0
        tot, bal = float(l.get("tot") or 0), float(l.get("bal") or 0)
        return min(1.0, max(0.0, bal / tot)) if tot > 0.004 else 0.0

    def bill_meta(l):
        sh = open_share(l)
        pd = paid_on.get(str(l["txn"])) if l["type"] == "Bill" else l["d"]
        return {"share": sh, "due": _iso(l.get("due")) if l["type"] == "Bill" else None,
                "pay": "paid" if sh < 0.005 else "open" if sh > 0.995 else "part",
                "paid_on": _iso(pd) if sh < 0.995 else None}

    for l in labor:
        e = str(l["e"])
        crew = crew_key(e, by_vendor.get(str(l["vendor"] or "")), l["vendor_name"])
        key = (e, crew, str(l["txn"]), "labor")
        b = bills.setdefault(key, {"id": f"{l['type'][0]}{l['txn']}:{e}:L", "e": e, "crew": crew, "d": l["d"], "date": _iso(l["d"]),
                                   "amount": 0.0, "kind": "labor", "type": "Card/check" if l["type"] == "Purchase" else "Bill",
                                   "doc": l["doc"], "desc": " ".join((l["descr"] or "").split())[:80], **bill_meta(l)})
        b["amount"] += float(l["a"] or 0)
    lodging_out = []
    for l in lodg:
        e = str(l["e"])
        amt = float(l["a"] or 0) * (-1 if l["type"] == "VendorCredit" else 1)
        c = crew_of_vendor(l["vendor"], l["vendor_name"])
        lodging_out.append({"e": e, "date": _iso(l["d"]), "vendor": l["vendor_name"], "amount": round(amt, 2), "acct": l["acct"],
                            "desc": " ".join((l["descr"] or "").split())[:80], "crew": c["name"] if c else None,
                            "type": {"Purchase": "Card", "VendorCredit": "Credit"}.get(l["type"], l["type"])})
        if not c:
            continue                          # a hotel OPI books itself: not crew pay
        crew = crew_key(e, c, l["vendor_name"])
        key = (e, crew, str(l["txn"]), "housing")
        b = bills.setdefault(key, {"id": f"{l['type'][0]}{l['txn']}:{e}:H", "e": e, "crew": crew, "d": l["d"], "date": _iso(l["d"]),
                                   "amount": 0.0, "kind": "housing", "type": "Lodging bill", "doc": l["doc"],
                                   "desc": " ".join((l["descr"] or "").split())[:80] or (l["vendor_name"] or ""), **bill_meta(l)})
        b["amount"] += amt
    # 12/15: a crew's own Lodging bills are crew pay only up to the housing planned
    # on its pay lines; the rest stays a Lodging expense (Project Setup's and the
    # forecast's rule, crewlines.service.housing_paid_counted). Netted per job and
    # crew, then given to the bills in date order.
    hz_plan = defaultdict(float)
    for l in lines:
        hz_plan[(l["e"], l["crew"])] += l["housing"]
    hz_bills = defaultdict(list)
    for b in bills.values():
        if b["kind"] == "housing":
            hz_bills[(b["e"], b["crew"])].append(b)
    for pair, bl in hz_bills.items():
        room = min(max(0.0, sum(b["amount"] for b in bl)), hz_plan.get(pair, 0.0))
        for b in sorted(bl, key=lambda b: (b["d"] or date.max, b["id"])):
            b["full"] = round(b["amount"], 2)
            b["amount"] = min(max(0.0, b["amount"]), room)
            room -= b["amount"]
    bills = [b for b in bills.values() if abs(b["amount"]) > 0.004]
    for b in bills:
        b["amount"] = round(b["amount"], 2)
        b["open"] = round(b["amount"] * b.pop("share"), 2) if b["amount"] > 0 else 0.0   # entered, not paid yet
        b["k"] = cyc.k(b["d"])
        b["line"] = None

    # ---- match bills to lines, per job and crew ----
    by_pair_l, by_pair_b = defaultdict(list), defaultdict(list)
    for l in lines:
        l["got"], l["bills"], l["cover"], l["open"], l["open_bills"] = 0.0, [], 0.0, 0.0, []
        by_pair_l[(l["e"], l["crew"])].append(l)
    for b in bills:
        by_pair_b[(b["e"], b["crew"])].append(b)
    for pair, bl in by_pair_b.items():
        L = sorted(by_pair_l.get(pair, []), key=lambda x: (x["d"] or date.max, x["seq"], x["id"]))
        if not L:
            continue

        def short(l):
            return l["got"] < l["amount"] - _tol(l["amount"])

        def give(l, b):
            l["got"] += b["amount"]
            l["bills"].append(b["id"])
            b["line"] = l["id"]
            if b["open"] > 0.004:
                l["open"] += b["open"]
                l["open_bills"].append(b["id"])

        bl.sort(key=lambda b: (b["d"] or date.max, b["kind"] != "labor"))
        for b in bl:                                   # same pay Friday
            same = [l for l in L if l["k"] is not None and l["k"] == b["k"]]
            if same:
                give(next((l for l in same if short(l)), same[-1]), b)
        for b in bl:                                   # late (or one run early): the oldest line still short
            if b["line"] is None:
                l = next((l for l in L if l["k"] is not None and l["k"] <= b["k"] + 1 and short(l)), None)
                if l:
                    give(l, b)

    # 12/15 (owner, 5235): what the crew was paid on the job beyond what matched a
    # pay Friday (early, in a lump, more than a payment) pays the payments still
    # short, oldest first: the forecast's burn-down (service.covered_ids), so a
    # payment the money already covers isn't shown as still to pay.
    for pair, L in by_pair_l.items():
        B = by_pair_b.get(pair)
        if not B:
            continue
        L = sorted(L, key=lambda x: (x["d"] or date.max, x["seq"], x["id"]))
        spent = sum(l["amount"] if l["marked"] else min(l["got"], l["amount"]) for l in L)
        pool = sum(b["amount"] for b in B) - spent
        # 12/16: the leftover money's entered-not-paid part (bills matched to no
        # line) is used last, so the oldest payments are covered by money paid
        loose = [b for b in B if b["line"] is None and b["open"] > 0.004]
        loose_ids = [b["id"] for b in loose]
        pool_open = sum(b["open"] for b in loose)
        for l in L:                                    # a bill bigger than its payment: the open part of the extra
            over_open = min(max(0.0, l["got"] - l["amount"]), l["open"]) if not l["marked"] else 0.0
            if over_open > 0.004:                      # moved to the pool, still unpaid; the line keeps its own share
                l["open"] -= over_open
                l["moved"] = over_open
                pool_open += over_open
                loose_ids += [i for i in l["open_bills"] if i not in loose_ids]
        pool_open = min(max(0.0, pool), pool_open)
        for l in L:
            if pool <= 0.004:
                break
            if l["marked"] or not owes(l):
                continue
            c = min(l["amount"] - l["got"], pool)
            from_open = max(0.0, c - (pool - pool_open))
            if from_open > 0.004:
                l["open"] += from_open
                l["open_bills"] += [i for i in loose_ids if i not in l["open_bills"]]
                pool_open -= from_open
            l["got"] += c
            l["cover"] = round(l["cover"] + c, 2)
            pool -= c

    for l in lines:
        tol = _tol(l["amount"])
        got = l["got"] = round(l["got"], 2)
        if got and l["cover"] and got >= l["amount"] - tol:
            l["state"] = "covered"
        elif got:
            l["state"] = "more" if got > l["amount"] + tol else "part" if got < l["amount"] - tol else ("early" if l["k"] is not None and l["k"] > k_now else "paid")
        elif l["marked"]:
            l["state"] = "marked"
        elif l["k"] is not None and l["k"] < k_now:
            l["state"] = "unpaid"
        elif l["k"] == k_now:
            l["state"] = "due"
        else:
            l["state"] = "planned"
        # 12/16 (Ashley): a bill entered in QuickBooks but not paid yet doesn't pay
        # the line. got = money actually paid, billed = entered and still open.
        moved = l.pop("moved", 0.0)                 # an entered bill's extra, used on other payments
        opn = round(min(l["open"], got), 2)
        paid_part = round(max(0.0, got - opn - moved), 2)
        if opn > 0.5 and paid_part < l["amount"] - tol:
            l["state"] = "billed" if got >= l["amount"] - tol or paid_part < 0.5 else "part"
        l["got"] = paid_part if opn > 0.5 or moved > 0.5 else got
        l["billed"] = round(min(opn, l["amount"]), 2) if opn > 0.5 else 0.0
        if l["billed"] == 0.0:
            l["open_bills"] = []
        l.pop("open", None)

    # ---- job x crew ----
    pairs = {}
    ents = set()
    for (e, crew) in set(by_pair_l) | set(by_pair_b) | {(s["e"], s["crew"]) for s in sched_out if s["total"]}:
        ents.add(e)
    for e in cand:
        j = alljobs[e]
        if j["state"] == "active" and assigned.get(e):
            ents.add(e)
    for e in ents:
        crews = {c for (x, c) in set(by_pair_l) | set(by_pair_b) if x == e} | {s["crew"] for s in sched_out if s["e"] == e and s["total"]} | assigned.get(e, set())
        for crew in crews:
            L, B = by_pair_l.get((e, crew), []), by_pair_b.get((e, crew), [])
            ss = [s for s in sched_out if s["e"] == e and s["crew"] == crew]
            housing_sched = sum(s["lodging"] for s in ss)
            housing_lines = sum(l["housing"] for l in L)
            housing_bills = sum(b["amount"] for b in B if b["kind"] == "housing")
            booked = sum(b["amount"] for b in B)          # paid + entered, not paid yet
            billed = sum(b["open"] for b in B)
            paid = booked - billed
            to_date = sum(l["amount"] for l in L if l["k"] is not None and l["k"] <= k_now)
            open_l = [l for l in L if l["state"] in OWED and l["k"] is not None and l["k"] >= k_now and owes(l)]
            nx = min((l["k"] for l in open_l), default=None)
            pairs[(e, crew)] = {
                "e": e, "crew": crew, "has_sched": bool(L), "assigned": crew in assigned.get(e, set()),
                "schedule": round(sum(l["amount"] for l in L), 2), "to_date": round(to_date, 2), "paid": round(paid, 2),
                "billed": round(billed, 2), "booked": round(booked, 2),
                "housing": round(max(housing_sched, housing_lines, housing_bills), 2), "housing_bills": round(housing_bills, 2),
                "left": round(sum(max(0.0, l["amount"] - l["got"]) for l in L if l["state"] != "marked"), 2),
                "extra": round(sum(b["amount"] for b in B if b["line"] is None), 2),
                "next_date": _iso(cyc.friday(nx)) if nx is not None else None,
                "next_amount": round(sum(l["amount"] - l["got"] for l in open_l if l["k"] == nx), 2) if nx is not None else 0.0,
            }

    # ---- Drive: each schedule beside its sheet, compared live ----
    used = defaultdict(set)
    by_line_s = defaultdict(list)
    for l in lines:
        by_line_s[l["sid"]].append(l)
    for s in sched_out:
        fs = files.get(s["e"], [])
        # a "covered" schedule (change-order labor the sheet folds in) carries the
        # main sheet's file id but none of its rows: only the schedule read from
        # the sheet is compared with it, once
        f = next((f for f in fs if s["file_id"] and f["fid"] == s["file_id"]), None) if s["source"] != "sheet_covered" and not s["older"] else None
        if f and f["fid"] in used[s["e"]]:
            f = None
        if f:
            used[s["e"]].add(f["fid"])
        s["sheet"] = f
        s["cmp"] = []
        if not f:
            continue
        app = sorted(by_line_s.get(s["id"], []), key=lambda l: (l["seq"], l["id"]))
        sh = [r for r in f["rows"] if r["amount"]]
        for i in range(max(len(app), len(sh))):
            a, r = (app[i] if i < len(app) else None), (sh[i] if i < len(sh) else None)
            if a and not r:
                s["cmp"].append(f"Payment {i + 1}: in the app ({a['amount']:,.0f} on {a['date'] or 'no date'}), not on the sheet")
            elif r and not a:
                s["cmp"].append(f"Payment {i + 1}: on the sheet ({r['amount']:,.0f} on {r['date'] or 'no date'}), not in the app")
            else:
                diff = []
                if (a["date"] or "") != (r["date"] or ""):
                    diff.append(f"date app {a['date'] or 'blank'}, sheet {r['date'] or 'blank'}")
                if abs((r["amount"] or 0) - a["amount"]) > 0.5:
                    diff.append(f"amount app {a['amount']:,.0f}, sheet {(r['amount'] or 0):,.0f}")
                if diff:
                    s["cmp"].append(f"Payment {i + 1}: " + "; ".join(diff))
    for s in sched_out:
        if s["file_id"]:
            used[s["e"]].add(s["file_id"])
    other_files = {e: [{"fid": f["fid"], "name": f["name"], "path": f["path"], "modified": f["modified"],
                        "rows": len(f["rows"]), "total": round(sum(r["amount"] or 0 for r in f["rows"]), 2)}
                       for f in fs if f["fid"] not in used[e]] for e, fs in files.items() if e in ents}

    # ---- checks ----
    from app.projects.books import closed_out_ids
    with engine.connect() as conn:
        dec = S._decisions(conn)
        shut = closed_out_ids(conn)
    issues = [i for i in base["issues"] if i.get("entity_id") in ents and i["type"] not in REPLACED]

    def add(kind, e, crew, amount, detail, sub, fp_round=-3):
        label, sev, _ = S.ISSUE_TYPES[kind]
        j = alljobs.get(e) or {}
        fp = str(int(round(amount, fp_round))) if amount is not None else ""
        i = {"key": f"{kind}:{e}:{sub}"[:158], "type": kind, "label": label, "severity": sev, "entity_id": e, "job": j.get("name"),
             "pm": j.get("pm"), "crew": crew, "state": j.get("state"), "amount": round(amount, 2) if amount is not None else None,
             "detail": detail, "fingerprint": fp, "decision": None, "changed": False}
        x = dec.get(i["key"])
        if x:
            i["changed"] = (x["fingerprint"] or "") != fp
            i["decision"] = {"status": x["status"], "label": S.DECISION_LABELS.get(x["status"], x["status"]),
                             "amount": float(x["amount"]) if x["amount"] is not None else None, "note": x["note"],
                             "by": x["decided_by"], "at": str(x["decided_at"])}
        issues.append(i)

    m = lambda v: f"${v:,.0f}"
    by_job_l = defaultdict(list)
    for l in lines:
        by_job_l[l["e"]].append(l)
    jobs = {}
    for e in sorted(ents):
        j = alljobs[e]
        P = [p for (x, _), p in pairs.items() if x == e]
        est, pend = j["est"].get(S.LAB, 0.0), (j.get("pend") or {}).get(S.LAB, 0.0)
        lod_est, lod_pend = j["est"].get("Lodging", 0.0), (j.get("pend") or {}).get("Lodging", 0.0)
        paid = sum(p["booked"] for p in P)                 # 12/16: entered bills count here (the work is billed)
        billed = sum(p["billed"] for p in P)
        housing = sum(p["housing"] for p in P)
        labor_paid = paid - housing
        # 12/11 (Ashley): the budget is the accepted estimates' labor; labor on a
        # pending change order is named beside it but doesn't count until accepted
        budget = est
        if budget > 0 and labor_paid > budget + _tol(budget):
            over = labor_paid - budget
            why = f"Labor estimate {m(est)}" + (f" ({m(pend)} more on pending change orders, not counted until accepted)" if pend else "") + f". Paid the crews {m(paid)}" + (f" ({m(billed)} of it billed, not paid yet)" if billed > 0.5 else "")
            why += f", {m(housing)} of it housing, so {m(labor_paid)} for labor." if housing else ", none of it recorded as housing."
            if lod_est and not housing:
                why += f" The estimate has {m(lod_est)} of lodging: if the crew housed itself, type it in the Housing column."
            add("over_est", e, ", ".join(sorted(p["crew"] for p in P if p["booked"])) or None, over, why, "job")
        for p in P:
            if p["has_sched"]:
                ahead = p["booked"] - p["to_date"]
                if ahead > _tol(p["to_date"]):
                    add("ahead", e, p["crew"], ahead,
                        f"Scheduled through the next pay Friday ({cyc.friday(k_now):%b %-d}): {m(p['to_date'])}. Paid: {m(p['booked'])}"
                        + (f" ({m(p['billed'])} of it billed, not paid yet)" if p["billed"] > 0.5 else "")
                        + (f" (all {m(p['schedule'])} of the schedule and {m(p['booked'] - p['schedule'])} more)" if p["booked"] > p["schedule"] + 1 else "")
                        + ".", p["crew"][:60])
            elif p["booked"] > 0 or (j["state"] == "active" and p["assigned"]):
                add("crew_no_sched", e, p["crew"], p["booked"] or None,
                    (f"Paid {m(p['booked'])} on this job in QuickBooks" if p["booked"] else "Assigned to this running job in Project Setup")
                    + ", with no crew pay schedule.", p["crew"][:60], fp_round=-2)

    def is_open(i):
        return i["decision"] is None or i["changed"] or i["decision"]["status"] in S.OPEN_STATUSES

    for e in sorted(ents):
        j = alljobs[e]
        mine = [i for i in issues if i["entity_id"] == e and is_open(i) and i["type"] not in PAPER and i["type"] not in DRIVE]
        types = {i["type"] for i in mine}
        status = ("over" if "over_est" in types else "nosched" if "crew_no_sched" in types
                  else "ahead" if "ahead" in types else "look" if mine else "good")
        jobs[e] = {"id": e, "name": j["name"], "pm": j["pm"], "state": j["state"], "start": j["start"], "end": j["end"],
                   "contract": j.get("contract"), "labor_est": round(j["est"].get(S.LAB, 0.0), 2),
                   "labor_pend": round((j.get("pend") or {}).get(S.LAB, 0.0), 2),
                   "lodging_est": round(j["est"].get("Lodging", 0.0), 2), "lodging_pend": round((j.get("pend") or {}).get("Lodging", 0.0), 2),
                   "lodging_act": round(j["act"].get("Lodging", 0.0), 2), "status": status,
                   "closed_out": e in shut,   # 12/11: its crew pay still scheduled isn't counted as owed
                   # 12/15: the Cash Flow rule: books closed (closed out, or ended before 10/1 and
                   # not included) -> nothing owed here; books open -> what's still to pay
                   "books_closed": e not in books_open,
                   "owed": round(sum(max(0.0, l["amount"] - l["got"]) for l in by_job_l.get(e, [])
                                     if l["state"] in OWED and owes(l)), 2) if e in books_open else 0.0,
                   "drive_differs": sum(len(s["cmp"]) for s in sched_out if s["e"] == e)}

    for l in lines + ref_lines:
        l.pop("d", None)
    for b in bills:
        b.pop("d", None)
    return {
        "asof": today.isoformat(), "anchor": cyc.anchor.isoformat(), "k_now": k_now, "on_cycle": [cyc.on, cyc.fridays],
        "rules": base["rules"], "issue_types": {k: {"label": v[0], "decisions": v[2]} for k, v in S.ISSUE_TYPES.items()},
        "jobs": jobs, "pairs": list(pairs.values()), "scheds": [s for s in sched_out if s["e"] in ents],
        "lines": [l for l in lines if l["e"] in ents], "bills": [b for b in bills if b["e"] in ents],
        "ref_lines": [l for l in ref_lines if l["e"] in ents],      # older schedules' payments: reference only
        "lodging": [x for x in lodging_out if x["e"] in ents], "other_files": other_files,
        "issues": [i for i in issues if i["entity_id"] in ents],
        "other_checks": sum(1 for i in base["issues"] if i.get("entity_id") not in ents),
        "snapshot": base.get("snapshot"),
    }
