"""
Invoices hub (2026-12-14, owner): everything about invoices in one place, so
nothing about billing slips.

  GET /api/billing/hub[?fresh=1]

Read-only. Every edit is made in Project Setup (the page opens Setup's invoice
schedule step in an overlay), so nothing here writes. Nothing new is worked out
here: every figure is read from the piece of the app that already owns it.

  Open A/R          QuickBooks invoices with a balance: the same rows as Cash
                    Flow's "Open invoices (A/R)" (cashflow.service._open_ar_v2,
                    latest version of each invoice), with its expected-paid
                    date and held retainage. Aged by days past the QuickBooks
                    due date: current, 1-30, 31-60, 61-90, 90+. Held retainage
                    (paid except a held-back 5-15%, billing/retainage.py) isn't
                    past due: it's released at the end of the job.
  Overdue           open A/R past its due date (retainage left out).
  Planned invoices  the Setup invoice schedules (project_invoice_milestones),
                    exactly as Invoice & Pay Dates lists them (paydates.routes:
                    accepted estimates only, a milestone counts as sent once the
                    QuickBooks invoice is matched to it by billing/align.py),
                    on the jobs whose books are open (projects/books.py
                    forecast_candidates, the jobs Cash Flow plans for).
      behind        planned date passed, still not sent
      upcoming      planned in the next 14 / 30 days
      no date       planned with no date yet (the job's dates aren't set)
  Not reviewed      books-open jobs whose "Invoice schedule reviewed" step in
                    Project Setup isn't marked (setup/routes._steps: todo, a
                    change reopened it, or no dates yet so it can't be built).
  Ended, not fully invoiced
                    the job's last day (end + overage days, projects/lifecycle)
                    has passed and the contract (accepted estimates, latest
                    version, as Project Setup) minus what's been invoiced in
                    QuickBooks is more than $1.
"""
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import bindparam, text

from app.db import engine

_cache = {"at": 0.0, "data": None}
TTL = 20                 # seconds: a page reload right after another one reuses it
PLAN_DAYS = 180          # planned invoices listed this far ahead
LEFT_MIN = 1.0           # "not fully invoiced" above a dollar
NOT_REVIEWED = ("todo", "review", "locked")


def _x(sql, *names):
    q = text(sql)
    return q.bindparams(*[bindparam(n, expanding=True) for n in names]) if names else q


def _ds(v):
    return v.isoformat() if v else None


def _bucket(days_late):
    if days_late is None or days_late <= 0:
        return "current"
    if days_late <= 30:
        return "1_30"
    if days_late <= 60:
        return "31_60"
    if days_late <= 90:
        return "61_90"
    return "90_plus"


def _ar():
    from app.cashflow.service import _open_ar_v2
    return _open_ar_v2(date.today() + timedelta(days=400))


def _planned(today):
    from app.paydates import routes as PD
    out = PD.pay_dates(start=today.isoformat(), end=(today + timedelta(days=PLAN_DAYS)).isoformat(), only="invoice")
    return [i for i in out["items"] if i["type"] == "invoice" and i["what"] == "Send invoice"]


def _setup_steps(eids, today):
    """{eid: invoice_schedule step} from Project Setup's own step cards."""
    from app.setup import routes as SR
    if not eids:
        return {}
    with engine.connect() as conn:
        oids = [r[0] for r in conn.execute(_x("""
            SELECT id FROM opportunities WHERE status = 'won' AND pipeline_status LIKE '100%%' AND active = 1
              AND project_qbo_id IN :e""", "e"), {"e": list(eids)}).all()]
        opps, d = SR._gather(conn, opp_ids=oids, extra_eids=list(eids))
        rows = [SR._row(o, d, today) for o in opps]
    out = {}
    for r in rows:
        e = r.get("project_qbo_id")
        if not e or str(e) in out:
            continue
        s = next((s for s in r["steps"] if s["key"] == "invoice_schedule"), None)
        if s:
            out[str(e)] = {"state": s["state"], "detail": s.get("detail") or "", "mark": s.get("mark"),
                           "review": (s.get("review") or {}).get("reason") if s.get("review") else None}
    return out


def build(fresh=False):
    if not fresh and _cache["data"] is not None and time.time() - _cache["at"] < TTL:
        return _cache["data"]
    t0 = time.time()
    today = datetime.now(ZoneInfo("America/Chicago")).date()
    from app.projects.books import forecast_candidates
    from app.projects import lifecycle as LC
    from app.paydates.routes import _projects
    with engine.connect() as conn:
        cand = set(forecast_candidates(conn))
    # the three slow reads run side by side (each opens its own connection)
    with ThreadPoolExecutor(max_workers=3) as ex:
        f_ar, f_pl, f_st = ex.submit(_ar), ex.submit(_planned, today), ex.submit(_setup_steps, sorted(cand), today)
        ar_rows, plan_items, steps = f_ar.result(), f_pl.result(), f_st.result()

    with engine.connect() as conn:
        P = _projects(conn)
        life = LC.statuses(conn)
        cust = {str(r[0]): (r[1], str(r[2]) if r[2] else None, r[3]) for r in conn.execute(text("""
            SELECT qc.qbo_id, qc.display_name, qc.parent_qbo_id, pc.display_name
            FROM qbo_customers qc LEFT JOIN qbo_customers pc ON pc.qbo_id = qc.parent_qbo_id""")).all()}
        ar_e = sorted({str(r["link_id"]) for r in ar_rows if r["link_id"]})
        jobs_e = sorted(cand | set(ar_e))
        # contract: accepted estimates, latest version of each (as Project Setup's header)
        contract = {str(e): float(v or 0) for e, v in conn.execute(_x("""
            WITH latest AS (
              SELECT customer_qbo_id AS e, total_amt, txn_status AS st,
                     ROW_NUMBER() OVER (PARTITION BY customer_qbo_id, COALESCE(doc_number, qbo_id) ORDER BY id DESC) AS rn
              FROM qbo_transactions WHERE entity_type = 'Estimate' AND customer_qbo_id IN :e)
            SELECT e, SUM(total_amt) FROM latest WHERE rn = 1 AND st IN ('Accepted', 'Converted', 'Closed') GROUP BY e""", "e"),
            {"e": jobs_e or ["-"]}).all()}
        # invoiced: every QuickBooks invoice on the job (latest version of each)
        invoiced = {}
        for e, tot, n in conn.execute(_x("""
            WITH latest AS (
              SELECT customer_qbo_id AS e, total_amt,
                     ROW_NUMBER() OVER (PARTITION BY customer_qbo_id, COALESCE(doc_number, qbo_id) ORDER BY id DESC) AS rn
              FROM qbo_transactions WHERE entity_type = 'Invoice' AND customer_qbo_id IN :e)
            SELECT e, SUM(total_amt), COUNT(*) FROM latest WHERE rn = 1 GROUP BY e""", "e"), {"e": jobs_e or ["-"]}).all():
            invoiced[str(e)] = (float(tot or 0), int(n or 0))
        # the schedule row each open invoice was matched to (its label: Deposit, Final...)
        ms_label = {}
        if ar_rows:
            for q, lab, doc in conn.execute(_x("""
                SELECT m.qbo_invoice_id, m.label, s.estimate_doc_number FROM project_invoice_milestones m
                JOIN project_invoice_schedules s ON s.id = m.schedule_id WHERE m.qbo_invoice_id IN :q""", "q"),
                    {"q": [str(r["qbo_id"]) for r in ar_rows]}).all():
                ms_label[str(q)] = (lab, doc)

    def job_of(e):
        e = str(e)
        name, parent, pname = cust.get(e, (None, None, None))
        p = P.get(e) or {}
        lf = life.get(e) or {}
        return {"name": p.get("display_name") or name or e, "customer": pname or name or None,
                "pm": p.get("pms") or None, "is_project": e in P,
                "status": lf.get("label") or ("Setup" if e in P else None), "tone": lf.get("tone") or "quiet",
                "start": lf.get("start"), "last_day": lf.get("last_day"), "books_open": e in cand}

    jobs = {}
    # ---- open A/R ----
    ar = []
    for r in ar_rows:
        e = str(r["link_id"]) if r["link_id"] else None
        if e and e not in jobs:
            jobs[e] = job_of(e)
        due = r["due_date"]
        late = (today - due).days if due else None
        ret = bool(r["retainage"])
        lab = ms_label.get(str(r["qbo_id"]))
        ar.append({"qbo_id": str(r["qbo_id"]), "doc": r["doc_number"], "e": e, "name": r["name"],
                   "sent": _ds(r["txn_date"]), "due": _ds(due), "days_late": late if late and late > 0 else 0,
                   "bucket": "retainage" if ret else _bucket(late), "retainage": ret, "release": _ds(r["release"]),
                   "balance": round(float(r["amount"] or 0), 2), "total": round(float(r["total_amt"] or 0), 2),
                   "expected": _ds(r["expected"]), "expected_src": r["expected_src"],
                   "label": lab[0] if lab else None, "est": lab[1] if lab else None})
    ar.sort(key=lambda a: (a["due"] or "9999", a["doc"] or ""))

    # ---- planned invoices (Setup schedules), books-open jobs ----
    planned, off_books = [], {"n": 0, "amount": 0.0}
    for i in plan_items:
        e = i["entity_id"]
        if e not in cand:
            off_books["n"] += 1
            off_books["amount"] += i["amount"]
            continue
        if e not in jobs:
            jobs[e] = job_of(e)
        st = "no_date" if not i["date"] else "behind" if i["state"] == "overdue" else "upcoming"
        planned.append({"id": i["id"], "e": e, "label": i["label"], "est": i["ref"], "date": i["date"], "due": i["due"],
                        "amount": i["amount"], "state": st,
                        "days": (today - date.fromisoformat(i["date"])).days if i["date"] else None,
                        "reason": i.get("reason")})
    planned.sort(key=lambda p: (p["date"] or "0000", jobs[p["e"]]["name"]))

    # ---- per job: setup step, contract vs invoiced ----
    for e in cand:
        if e not in jobs:
            jobs[e] = job_of(e)
    for e, j in jobs.items():
        c = contract.get(e, 0.0)
        inv, n_inv = invoiced.get(e, (0.0, 0))
        j["contract"], j["invoiced"], j["n_invoices"] = round(c, 2), round(inv, 2), n_inv
        j["left"] = round(c - inv, 2)
        j["ended"] = bool(j["books_open"] and j["last_day"] and j["last_day"] < today.isoformat())
        j["ended_unbilled"] = bool(j["ended"] and j["left"] > LEFT_MIN)
        s = steps.get(e)
        if s and j["books_open"]:
            mk = s.get("mark") or {}
            j["sched"] = {"state": s["state"], "reviewed": s["state"] in ("done", "not_needed"),
                          "not_needed": s["state"] == "not_needed" and not mk,
                          "by": (mk.get("by") or "").split("@")[0] or None, "at": (mk.get("at") or "")[:10] or None,
                          "detail": s["detail"], "reopened": s.get("review") if s["state"] == "review" else None}
        else:
            j["sched"] = None
        j["not_reviewed"] = bool(j["sched"] and j["sched"]["state"] in NOT_REVIEWED)

    out = {
        "today": today.isoformat(), "jobs": jobs, "ar": ar, "planned": planned,
        "off_books": {"n": off_books["n"], "amount": round(off_books["amount"], 2)},
        "rules": {
            "ar": "Open A/R: QuickBooks invoices with a balance, the same invoices as Cash Flow's \"Open invoices (A/R)\". Aged by days past the due date in QuickBooks.",
            "overdue": "Overdue: past the QuickBooks due date with a balance. Held retainage (paid except a held-back 5-15%) isn't counted as overdue: it's released at the end of the job.",
            "planned": "Planned invoices: each job's invoice schedule in Project Setup, the same rows as Invoice & Pay Dates (accepted estimates only). A planned invoice counts as sent once a QuickBooks invoice is matched to it.",
            "behind": "Behind schedule: the planned date has passed and no QuickBooks invoice has been matched to it yet.",
            "reviewed": "Not reviewed: \"Invoice schedule reviewed\" isn't marked in Project Setup, a change reopened it, or the job has no dates yet (the schedule is built from the dates).",
            "ended": "Ended, not fully invoiced: the job's last day (end date plus overage days) has passed and the contract (accepted estimates) is more than what's been invoiced in QuickBooks.",
            "books": "Planned invoices and setup checks are for jobs whose books are open (as on Cash Flow): closed-out jobs and older jobs finished before 10/1/26 are left out. Open A/R always shows.",
        },
        "ms": round((time.time() - t0) * 1000),
    }
    _cache.update(at=time.time(), data=out)
    return out
