"""
Project Closeout: every finished job until it's closed — the final invoice,
getting paid, paying the crew in full, expenses, change orders and the paperwork.
Same shape as Project Setup (setup/routes.py): a queue of jobs, each with steps;
steps the data can answer tick themselves, the rest are marked here.

  GET  /api/closeout/queue                       finished jobs still being closed out
  GET  /api/closeout/job/{entity_id}             one job: steps + the numbers behind them
  GET  /api/closeout/job/{entity_id}/detail      what's behind each step (for the step cards)
  POST /api/closeout/job/{entity_id}/step/{step} {status: done|not_needed|reviewed|null, note, close_all}
  POST /api/closeout/bulk-close                  {entity_ids: [...], note}: close out many jobs at once

Which jobs (owner decision 2026-11-12): every project whose status is Completed,
or whose last scheduled day has passed (not Canceled), at any age, until it is
CLOSED OUT: the Review step "Closed out: final margin reviewed" is marked done.
Every job needs the Review (the 100% sign-off and the margin), whatever its size.
Closing out with steps still open marks them "reviewed" (seen and accepted as
they are) with the closer's note. Each job carries a bucket for the views:
  recent      ended on or after CUTOVER (Oct 1 2026: some jobs take ~30 days to close)
  open        ended earlier, with real open items (money or a pending change order)
  paperwork   ended earlier, only paperwork gaps (no crew-pay schedule, no form...)

2026-12-14 rebuild (owner, approved mock): jobs stay Underway past their end
date and come to Closeout when the PM ticks "Ready for closeout" (ready.py,
table project_closeout_ready). Each job carries a scope for the page's list:
  ready       the PM marked it ready (or marked it complete the older way)
  past        finished (past its last day / completed) but the PM hasn't marked
              it ready: listed so the office can nudge the PM; nothing dropped
  closed      books closed (margin step done); closed_money = closed with money
              still planned (to bill, crew owed, expenses planned)
Steps sit in four sections: PM handoff, Money in, Money out, Close the books.
Old step keys keep their records: marked_complete folds into "PM marked ready",
"margin" done is still "books closed" (projects/books.py).
"""
import json
from collections import defaultdict
from datetime import date, timedelta
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app.audit import record_audit
from app.auth import require_any_capability, require_capability
from app.permissions import FINANCIAL_SIGNOFF, has_capability
from app.billing import retainage as RET
from app.db import engine
from app import snapshots

router = APIRouter(prefix="/api/closeout", tags=["closeout"])
CAP = "page.closeout"
from app.projects import books as BK
from app.jobcost.service import NOT_COUNTED_SQL   # 12/11: pending/rejected estimates' crew schedules don't count
CUTOVER = BK.CUTOVER          # jobs ending from here on are the current closeout work (books open until closed out)
TOL = 1.0               # dollars

# (key, section, label, auto|manual). 12/14: four sections (the approved mock).
SECTIONS = ["PM handoff", "Money in", "Money out", "Close the books"]
STEPS = [
    ("pm_ready", "PM handoff", "PM marked ready for closeout", "auto"),
    ("completion_form", "PM handoff", "Completion form on file", "auto"),
    ("media", "PM handoff", "Photos and marketing videos filed", "auto"),
    ("customer_docs", "PM handoff", "Customer documents checked", "manual"),
    ("signoff", "PM handoff", "100% progress sign-off", "auto"),
    ("final_invoice", "Money in", "Everything invoiced", "auto"),
    ("paid", "Money in", "Everything collected", "auto"),
    ("retainage", "Money in", "Retainage collected", "auto"),
    ("change_orders", "Money in", "Change orders settled", "auto"),
    ("crew_paid", "Money out", "Crews paid", "auto"),
    ("expenses", "Money out", "Expenses paid, leftover plans cleared", "auto"),
    ("receipts", "Money out", "Receipts matched to QuickBooks", "auto"),
    ("margin_review", "Close the books", "Final margin reviewed", "manual"),
    ("margin", "Close the books", "What closing will change", "manual"),
]
# Retired from the list (12/14), records kept: the PM's hand-off is now "pm_ready".
OLD_KEYS = {"marked_complete"}
STEP_KEYS = {s[0] for s in STEPS} | OLD_KEYS
MARKS = {"done", "not_needed", "reviewed", "noted"}   # noted = reviewed, not ready yet (stays open)
MONEY_STEPS = ("final_invoice", "paid", "retainage", "crew_paid", "expenses", "change_orders")


def _q(sql, *expanding):
    t = text(sql)
    return t.bindparams(*[bindparam(e, expanding=True) for e in expanding]) if expanding else t


def _f(v):
    return float(v or 0)


def _projects(conn, ids=None, finished_only=None):
    """Finished (or ids-given) projects with dates, status and PMs.
    finished_only: apply the finished/not-canceled filter even with ids."""
    today = date.today()
    where = "qc.qbo_id IN :ids" if ids else "1=1"
    sql = f"""
        SELECT qc.qbo_id AS e, qc.id AS cid, qc.display_name AS name, qc.parent_qbo_id,
               MIN(psi.start_date) AS start,
               MAX(CASE WHEN psi.status <> 'canceled' THEN DATE_ADD(psi.end_date, INTERVAL COALESCE(psi.overage_days, 0) DAY) END) AS end,
               (SELECT psi2.status FROM project_schedule_items psi2 WHERE psi2.project_id = p.id
                ORDER BY psi2.start_date IS NULL, psi2.start_date DESC, psi2.sort_order DESC, psi2.id DESC LIMIT 1) AS status
        FROM qbo_customers qc
        JOIN projects p ON p.qbo_customer_id = qc.id
        JOIN project_schedule_items psi ON psi.project_id = p.id
        WHERE qc.is_project = 1 AND {where}
        GROUP BY qc.qbo_id, qc.id, qc.display_name, qc.parent_qbo_id, p.id
    """
    rows = conn.execute(_q(sql, "ids") if ids else text(sql), {"ids": list(ids)} if ids else {}).mappings().all()
    # 2026-11-25 (owner): the PM marking a job complete hands it to Closeout,
    # even before its last scheduled day.
    pm_done = {}
    try:
        pm_done = {str(r[0]): r[1] for r in conn.execute(text(
            "SELECT entity_id, completed_on FROM project_pm_status WHERE completed_on IS NOT NULL")).all()}
    except Exception:
        conn.rollback()
    from app.closeout.ready import ready_rows
    ready = {e for e, x in ready_rows(conn).items() if x["status"] == "ready"}   # 12/14: the PM's hand-off
    out = {}
    for r in rows:
        st = r["status"]
        if ids is None or finished_only:
            if st == "canceled":
                continue
            finished = st == "completed" or (r["end"] and r["end"] < today) or str(r["e"]) in pm_done or str(r["e"]) in ready
            if not finished:
                continue
        out[str(r["e"])] = {**dict(r), "pm_done": pm_done.get(str(r["e"]))}
    return out


def _gather(conn, ids=None, finished_only=None):
    P = _projects(conn, ids, finished_only)
    E = sorted(P)
    d = {"p": P, "est": {}, "pend_est": defaultdict(int), "inv": defaultdict(lambda: [0.0, 0.0]), "ret": defaultdict(float),
         "crew_sched": defaultdict(float), "crew_paid": defaultdict(float), "crew_left": defaultdict(float),
         "exp_open": defaultdict(lambda: [0, 0.0]), "crew_open": defaultdict(float), "cos": defaultdict(int), "signoff": {}, "forms": {},
         "pms": defaultdict(list), "marks": defaultdict(dict), "cost": {}, "dealer": {}, "included": {}}
    if not E:
        return d
    p = {"ids": E}
    try:   # older jobs someone included in the cash forecast (projects/books.py)
        d["included"] = {str(r[0]): {"note": r[1], "by": r[2], "at": str(r[3])} for r in conn.execute(_q(
            "SELECT entity_id, note, by_email, at FROM project_books_open WHERE include = 1 AND entity_id IN :ids", "ids"), p).all()}
    except Exception:
        pass

    # Contract: latest version of each accepted estimate.
    for r in conn.execute(_q("""
        WITH latest AS (
          SELECT t.customer_qbo_id AS e, t.total_amt, t.txn_status AS st,
                 ROW_NUMBER() OVER (PARTITION BY t.customer_qbo_id, COALESCE(t.doc_number, t.qbo_id) ORDER BY t.id DESC) AS rn
          FROM qbo_transactions t WHERE t.entity_type = 'Estimate' AND t.customer_qbo_id IN :ids)
        SELECT e, st, SUM(total_amt) AS v, COUNT(*) AS n FROM latest WHERE rn = 1 GROUP BY e, st""", "ids"), p).all():
        if r[1] in ("Accepted", "Converted", "Closed"):
            d["est"][str(r[0])] = d["est"].get(str(r[0]), 0.0) + _f(r[2])
        elif r[1] == "Pending":
            d["pend_est"][str(r[0])] += int(r[3])

    # Invoiced and open balance: latest version of each invoice.
    for r in conn.execute(_q("""
        WITH latest AS (
          SELECT t.customer_qbo_id AS e, t.total_amt, t.balance_amt, t.raw_json,
                 ROW_NUMBER() OVER (PARTITION BY t.customer_qbo_id, COALESCE(t.doc_number, t.qbo_id) ORDER BY t.id DESC) AS rn
          FROM qbo_transactions t WHERE t.entity_type = 'Invoice' AND t.customer_qbo_id IN :ids)
        SELECT e, total_amt, balance_amt, raw_json FROM latest WHERE rn = 1""", "ids"), p).all():
        e = str(r[0])
        d["inv"][e][0] += _f(r[1])
        if RET.is_retainage(r[1], r[2], r[3]):
            d["ret"][e] += _f(r[2])
        else:
            d["inv"][e][1] += _f(r[2])

    # 2026-11-18 (owner): a finished job is judged against its ESTIMATES. Budget per
    # cost category from the accepted estimates, burned down by the bills and card
    # charges on the job (any vendor). Same figures as Financials / job cost.
    from app.jobcost import service as JCS
    d["budget"] = JCS.budget_by_category(conn, E)
    d["actual"] = JCS.actual_by_category(conn, E)

    # The crew's deal (Payment Schedule) is shown for reference only: the Contractor
    # Payments numbers where it has the job, else the job's schedules (a Drive
    # schedule already covered by an app one isn't counted twice).
    snap = None
    try:
        from app import snapshots
        got = snapshots.get("crewpay")
        snap = got[0] if got else None
    except Exception:
        snap = None
    in_snap = set()
    if snap:
        want = set(E)
        for r in snap.get("rows", []):
            e = str(r.get("entity_id"))
            if e in want:
                in_snap.add(e)
                d["crew_sched"][e] += _f(r.get("schedule"))
                d["crew_paid"][e] += _f(r.get("paid"))
                d["crew_left"][e] += max(0.0, _f(r.get("remaining")))
    rest = [e for e in E if e not in in_snap]
    if rest:
        for r in conn.execute(_q("""
            SELECT s.entity_id, SUM(i.amount) FROM project_payment_schedules s
            JOIN project_payment_installments i ON i.schedule_id = s.id
            WHERE s.entity_id IN :ids AND COALESCE(s.source, 'app') <> 'sheet_covered'
              AND """ + NOT_COUNTED_SQL + """
            GROUP BY s.entity_id""", "ids"), {"ids": rest}).all():
            e = str(r[0])
            d["crew_sched"][e] = _f(r[1])
            d["crew_paid"][e] = d["actual"][e].get("Crew labor", 0.0)
            d["crew_left"][e] = max(0.0, d["crew_sched"][e] - d["crew_paid"][e])

    # Unpaid bills charged to the job (latest version of each bill).
    for r in conn.execute(_q("""
        WITH latest AS (
          SELECT t.id, t.qbo_id, t.balance_amt,
                 ROW_NUMBER() OVER (PARTITION BY t.qbo_id ORDER BY t.id DESC) AS rn
          FROM qbo_transactions t WHERE t.entity_type = 'Bill'
            AND t.id IN (SELECT l.transaction_id FROM qbo_transaction_lines l WHERE l.line_customer_qbo_id IN :ids))
        SELECT l.line_customer_qbo_id, COUNT(DISTINCT latest.qbo_id), SUM(l.amount)
        FROM latest JOIN qbo_transaction_lines l ON l.transaction_id = latest.id
        WHERE latest.rn = 1 AND latest.balance_amt > 0.01 AND l.line_customer_qbo_id IN :ids
          AND COALESCE(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')),
                       SUBSTRING_INDEX(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.AccountBasedExpenseLineDetail.AccountRef.name')), ':', 1)), '') NOT LIKE 'Contract Labor%'
        GROUP BY l.line_customer_qbo_id""", "ids"), p).all():
        d["exp_open"][str(r[0])] = [int(r[1]), _f(r[2])]
    # 12/18 (Ashley): crew bills entered in QuickBooks but not paid yet (their open share)
    for r in conn.execute(_q("""
        WITH latest AS (
          SELECT t.id, t.qbo_id, t.balance_amt, t.total_amt,
                 ROW_NUMBER() OVER (PARTITION BY t.qbo_id ORDER BY t.id DESC) AS rn
          FROM qbo_transactions t WHERE t.entity_type = 'Bill'
            AND t.id IN (SELECT l.transaction_id FROM qbo_transaction_lines l WHERE l.line_customer_qbo_id IN :ids))
        SELECT l.line_customer_qbo_id, SUM(l.amount * LEAST(1, latest.balance_amt / NULLIF(latest.total_amt, 0)))
        FROM latest JOIN qbo_transaction_lines l ON l.transaction_id = latest.id
        WHERE latest.rn = 1 AND latest.balance_amt > 0.01 AND l.line_customer_qbo_id IN :ids
          AND COALESCE(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')),
                       SUBSTRING_INDEX(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.AccountBasedExpenseLineDetail.AccountRef.name')), ':', 1)), '') LIKE 'Contract Labor%'
        GROUP BY l.line_customer_qbo_id""", "ids"), p).all():
        d["crew_open"][str(r[0])] = round(_f(r[1]), 2)

    # App change orders not settled.
    for r in conn.execute(_q("""SELECT project_qbo_id, COUNT(*) FROM project_change_orders
                                WHERE project_qbo_id IN :ids AND kind = 'change_order' AND status IN ('draft', 'sent')
                                GROUP BY project_qbo_id""", "ids"), p).all():
        d["cos"][str(r[0])] = int(r[1])

    for r in conn.execute(_q("""SELECT entity_id, decision, signed_by, signed_at FROM progress_signoffs
                                WHERE entity_id IN :ids AND milestone = 100""", "ids"), p).mappings():
        d["signoff"][str(r["entity_id"])] = dict(r)

    # Completion form: a non-draft file in the completion folder, or a crew-portal submission.
    for r in conn.execute(_q("""SELECT entity_id, MAX(created_at) FROM documents
                                WHERE entity_type = 'project' AND entity_id IN :ids AND drive_removed_at IS NULL
                                  AND (folder LIKE '%%project_completion%%' OR LOWER(original_filename) LIKE '%%completion%%')
                                  AND LOWER(original_filename) NOT LIKE '%%.docx'
                                GROUP BY entity_id""", "ids"), p).all():
        d["forms"][str(r[0])] = {"source": "Drive", "at": r[1]}
    for r in conn.execute(_q("""SELECT project_qbo_id, MAX(submitted_at) FROM form_submissions
                                WHERE form_code = 'completion' AND project_qbo_id IN :ids GROUP BY project_qbo_id""", "ids"), p).all():
        d["forms"][str(r[0])] = {"source": "Crew portal", "at": r[1]}

    # Revenue, cost, profit and margin for the margin step: the one definition in
    # jobcost/service.py (2026-11-30), from the same budget/actual loaded above.
    rev = JCS.revenue_by_project(conn, E)
    for e in E:
        d["cost"][e] = JCS.job_money(d["est"].get(e, 0.0), rev[e][0] if e in rev else 0.0,
                                     sum(d["budget"][e].values()) if e in d["budget"] else 0.0,
                                     sum(d["actual"][e].values()) if e in d["actual"] else 0.0)

    cids = [P[e]["cid"] for e in E]
    for r in conn.execute(_q("""
        SELECT DISTINCT p.qbo_customer_id, TRIM(CONCAT(COALESCE(pm.first_name,''), ' ', COALESCE(pm.last_name,'')))
        FROM projects p JOIN project_schedule_items s ON s.project_id = p.id
        JOIN project_schedule_item_project_managers spm ON spm.schedule_item_id = s.id AND spm.unassigned_at IS NULL
        JOIN project_managers pm ON pm.id = spm.project_manager_id
        WHERE p.qbo_customer_id IN :c""", "c"), {"c": cids}).all():
        e = next((k for k in E if P[k]["cid"] == r[0]), None)
        if e and r[1] not in d["pms"][e]:
            d["pms"][e].append(r[1])

    parents = sorted({str(P[e]["parent_qbo_id"]) for e in E if P[e]["parent_qbo_id"]})
    if parents:
        names = dict(conn.execute(_q("SELECT qbo_id, display_name FROM qbo_customers WHERE qbo_id IN :p", "p"), {"p": parents}).all())
        for e in E:
            d["dealer"][e] = names.get(str(P[e]["parent_qbo_id"]))

    for r in conn.execute(_q("""SELECT entity_id, step_key, status, note, by_email, at FROM project_closeout_steps
                                WHERE entity_id IN :ids""", "ids"), p).mappings():
        d["marks"][str(r["entity_id"])][r["step_key"]] = dict(r)
    try:    # 2026-11-22: crew paid vs the app's crew vs the Job Schedule
        from app import crewcheck
        d["crewcheck"] = crewcheck.check(conn, E)
    except Exception:
        d["crewcheck"] = {}
    # 12/14 rebuild: the PM's hand-off, photos/videos, receipts, expense plans left
    from app.closeout import ready as RD, books as CB
    d["ready"] = RD.ready_rows(conn, E)
    d["media"] = RD.media_counts(conn, E)
    d["rcpt_open"] = CB.receipts_open_batch(conn, E)
    try:
        d["exp_plan_left"] = CB.planned_left_batch(conn, E)
    except Exception:
        conn.rollback()
        d["exp_plan_left"] = {}
    return d


def _steps(e, d):
    P = d["p"][e]
    contract = d["est"].get(e, 0.0)
    invoiced, open_ar = d["inv"][e]
    ret = d["ret"][e]
    unbilled = round(contract - invoiced, 2)
    sched, owed = d["crew_sched"][e], d["crew_left"][e]          # the crew's deal (reference)
    bud, act = d["budget"].get(e, {}), d["actual"].get(e, {})
    lab_bud, lab_paid = bud.get("Crew labor", 0.0), act.get("Crew labor", 0.0)
    lab_left = round(lab_bud - lab_paid, 2)
    exp_cats = sorted((set(bud) | set(act)) - {"Crew labor"})
    exp_bud = sum(bud.get(c, 0.0) for c in exp_cats)
    exp_spent = sum(act.get(c, 0.0) for c in exp_cats)
    exp_left = max(0.0, exp_bud - exp_spent)
    tol_lab = max(TOL, lab_bud * 0.005)
    tol_bill = max(50.0, contract * 0.005)   # OPI rounds invoices; a few dollars off is not a final invoice
    n_exp, exp_amt = d["exp_open"][e]
    crew_billed = d["crew_open"][e]
    co_n = d["cos"][e] + d["pend_est"][e]
    so = d["signoff"].get(e)
    form = d["forms"].get(e)
    rd = (d.get("ready") or {}).get(e)
    mc = (d.get("media") or {}).get(e) or {}
    n_rc = (d.get("rcpt_open") or {}).get(e, 0)
    plan_left = (d.get("exp_plan_left") or {}).get(e, 0.0)
    if rd and rd["status"] == "ready":
        ready = (True, f"{rd.get('ready_by') or 'The PM'} · {(lambda v: f'{v[5:7]}/{v[8:10]}/{v[2:4]}' if len(v) == 10 else v)(str(rd.get('ready_at') or '')[:10])}"
                       + (f" · {sum(1 for i in rd['checklist'] if i.get('status') == 'not_yet')} checklist item(s) not yet"
                          if any(i.get("status") == "not_yet" for i in rd["checklist"]) else " · checklist done"))
    elif P.get("pm_done"):
        ready = (True, f"The PM marked it complete {P['pm_done']:%m/%d/%y} (before the closeout checklist)")
    elif rd and rd["status"] == "sent_back":
        ready = (False, f"Sent back to the PM by {rd.get('cleared_by')}: {rd.get('cleared_note') or ''}")
    else:
        ready = (False, "The PM hasn't marked it ready for closeout yet"
                 + (" (past its last day)" if P["status"] == "completed" or (P.get("end") and P["end"] < date.today()) else ""))

    auto = {
        "pm_ready": ready,
        "completion_form": (bool(form), f"From {form['source']}" if form else "No completion form in the Drive folder or the crew portal"),
        "media": (bool(mc.get("videos") or mc.get("marketing")),
                  f"{mc.get('photos', 0)} photos · {mc.get('videos', 0)} videos"
                  + (f" · {mc['marketing']} marketing files" if mc.get("marketing") else "")),
        "customer_docs": (False, "Check what the customer portal shows"),
        "change_orders": (co_n == 0, "Nothing pending" if co_n == 0 else f"{co_n} change order{'s' if co_n != 1 else ''} or estimate{'s' if co_n != 1 else ''} still pending"),
        "final_invoice": (contract > 0 and unbilled <= tol_bill,
                          "No contract (accepted estimate) in QuickBooks" if contract <= 0 else
                          (f"Invoiced ${invoiced:,.0f} of ${contract:,.0f}" if unbilled <= tol_bill else f"${unbilled:,.0f} not invoiced yet (invoiced ${invoiced:,.0f} of ${contract:,.0f})")),
        "paid": (invoiced > 0 and open_ar <= TOL, "Nothing invoiced yet" if invoiced <= 0 else ("All invoices paid" if open_ar <= TOL else f"${open_ar:,.0f} sent, waiting on payment")),
        "retainage": (ret <= TOL, "No retainage held" if ret <= TOL else f"${ret:,.0f} retainage held"),
        "crew_paid": _crew_check(lab_bud, lab_paid, sched, owed, crew_billed),
        "expenses": _plan_check(plan_left, exp_spent, n_exp, exp_amt),
        "receipts": (n_rc == 0, "No receipts waiting on QuickBooks" if n_rc == 0 else f"{n_rc} receipt{'s' if n_rc != 1 else ''} not matched to QuickBooks yet"),
        "signoff": (bool(so and so["decision"] == "approved"),
                    f"Approved by {so['signed_by']}" if so and so["decision"] == "approved" else
                    ("On hold on Progress Checks" if so else "Not signed off yet: sign off here or on Progress Checks (every job, any size)")),
        "margin_review": (False, ""),
        "margin": (False, ""),
    }
    out = []
    for key, group, label, how in STEPS:
        ok, why = auto[key]
        mark = d["marks"][e].get(key)
        if key == "pm_ready" and not mark:
            mark = d["marks"][e].get("marked_complete")     # the older step's record carries over
        if key == "retainage" and ok and not mark and ret <= TOL:
            continue        # 12/14: only shown when retainage is held
        state = "done" if ok else "todo"
        if not ok and mark:
            state = "todo" if mark["status"] == "noted" else mark["status"]
        if key in ("margin", "margin_review"):
            # 2026-12-08: the final margin is measured against the contract, the
            # same way as the estimated one (jobcost/service.py track).
            c = d["cost"].get(e) or {}
            pct = c.get("contract_margin_pct")
            est = c.get("planned_margin_pct")
            why = (f"Margin {pct:.1f}% of the contract (profit ${c['contract_profit']:,.0f})"
                   + (f" against {est:.1f}% estimated, {pct - est:+.1f} pts" if est is not None else "")
                   if pct is not None else
                   "No margin yet: " + " and ".join(c.get("flags") or ["no money on the job"]))
        out.append({"key": key, "group": group, "label": label, "how": how, "state": state, "why": why,
                    "mark": {k: (str(v) if k == "at" else v) for k, v in mark.items()} if mark else None})
    money = {"contract": round(contract, 2), "invoiced": round(invoiced, 2), "unbilled": max(0, unbilled) if unbilled > tol_bill else 0,
             "open_ar": round(open_ar, 2), "retainage": round(ret, 2),
             "labor_budget": round(lab_bud, 2), "labor_paid": round(lab_paid, 2), "labor_left": lab_left,
             "exp_budget": round(exp_bud, 2), "exp_spent": round(exp_spent, 2), "exp_left": round(exp_left, 2),
             "crew_deal": round(sched, 2), "crew_deal_owed": round(owed, 2), "crew_billed": round(crew_billed, 2), "bills_open": round(exp_amt, 2),
             "exp_planned_left": round(plan_left, 2), "receipts_open": n_rc,
             "photos": mc.get("photos", 0), "videos": mc.get("videos", 0), "marketing": mc.get("marketing", 0)}
    return out, money


def _crew_check(lab_bud, lab_paid, deal, owed, billed=0.0):
    """12/14: the crews' pay lines (Contractor Payments) against their QuickBooks
    bills; the estimate's labor line is shown for reference only. 12/18 (Ashley):
    a crew bill entered in QuickBooks but not paid yet keeps the step open."""
    ref = f" Estimate's labor ${lab_bud:,.0f}." if lab_bud > TOL else ""
    if billed > TOL:
        return False, (f"${billed:,.0f} of crew bills entered in QuickBooks, not paid yet"
                       + (f"; ${owed:,.0f} more still owed on the crew pay lines" if deal > TOL and owed > max(TOL, deal * 0.005) else "")
                       + "." + ref)
    if deal > TOL:
        if owed <= max(TOL, deal * 0.005):
            return True, f"All crews paid: ${deal - owed:,.0f} of ${deal:,.0f} scheduled." + ref
        return False, f"${owed:,.0f} still owed to crews (paid ${deal - owed:,.0f} of ${deal:,.0f} scheduled)." + ref
    if lab_paid > TOL:
        return True, f"Paid ${lab_paid:,.0f} to crews (no crew pay schedule)." + ref
    if lab_bud > TOL:
        return False, f"No crew pay schedule and nothing paid to crews yet.{ref}"
    return True, "No crew labor on this job"


def _plan_check(plan_left, spent, n_unpaid, unpaid_amt):
    """12/14: the expense plan (Setup's schedule) not spent yet, and unpaid bills."""
    unpaid = f" {n_unpaid} unpaid bill{'s' if n_unpaid != 1 else ''} (${unpaid_amt:,.0f})." if n_unpaid else ""
    if plan_left > TOL:
        return False, f"${plan_left:,.0f} still planned, not spent (spent ${spent:,.0f})." + unpaid
    if n_unpaid:
        return False, "Nothing still planned." + unpaid
    return True, f"Nothing still planned; spent ${spent:,.0f}, every bill paid."


def _labor_check(bud, paid, left, tol, deal, deal_owed):
    """Contract labor on the estimates, burned down by Contract Labor bills."""
    if bud <= TOL and paid <= TOL:
        return True, "No contract labor on the estimates or in QuickBooks"
    if bud <= TOL:
        return False, f"${paid:,.0f} paid to crews, but the accepted estimates have no contract labor line"
    ref = ""
    if deal > TOL:
        ref = f" Crew's Payment Schedule: ${deal:,.0f}" + (f", ${deal_owed:,.0f} of it unpaid." if deal_owed > TOL else ", paid in full.")
    if left <= tol:
        over = f" (${-left:,.0f} over the estimate)" if left < -tol else ""
        return True, f"Paid ${paid:,.0f} of ${bud:,.0f} on the estimates{over}.{ref}"
    return False, (f"${left:,.0f} of the estimates' ${bud:,.0f} contract labor not paid (paid ${paid:,.0f}).{ref}"
                   " Review it: close it if the crew is paid in full.")


def _expense_check(bud, spent, left, n_unpaid, unpaid_amt):
    """Expense items on the estimates (rentals, lodging, travel...) vs what was spent."""
    unpaid = f" {n_unpaid} unpaid bill{'s' if n_unpaid != 1 else ''} (${unpaid_amt:,.0f})." if n_unpaid else ""
    if bud <= TOL and spent <= TOL:
        return (n_unpaid == 0), "No expense items on the estimates or in QuickBooks." + unpaid
    if bud <= TOL:
        return (n_unpaid == 0), f"Spent ${spent:,.0f}; the estimates had no expense items." + (unpaid or " Every bill paid.")
    if left <= TOL and n_unpaid == 0:
        return True, f"Spent ${spent:,.0f} of ${bud:,.0f} on the estimates; every bill paid."
    head = (f"${left:,.0f} of the estimates' ${bud:,.0f} expense items not spent (spent ${spent:,.0f})." if left > TOL
            else f"Spent ${spent:,.0f} of ${bud:,.0f}.")
    return False, head + unpaid + " Review it: close it once nothing more is coming."


def _row(e, d, today):
    P = d["p"][e]
    steps, money = _steps(e, d)
    done = sum(1 for s in steps if s["state"] in ("done", "not_needed", "reviewed"))
    end = P["end"]
    flags = []
    if money["unbilled"] > TOL:
        flags.append({"text": f"${money['unbilled']:,.0f} to bill", "tone": "bad"})
    if money["open_ar"] > TOL:
        flags.append({"text": f"${money['open_ar']:,.0f} owed to us", "tone": "warn"})
    if money["labor_left"] > TOL and any(s["key"] == "crew_paid" and s["state"] == "todo" for s in steps):
        flags.append({"text": f"Labor ${money['labor_left']:,.0f} under estimate", "tone": "info"})
    if not d["forms"].get(e):
        flags.append({"text": "No completion form", "tone": "info"})
    cc = (d.get("crewcheck") or {}).get(e) or {}
    if cc.get("diffs"):
        flags.append({"text": "Crew paid differs", "tone": "warn", "title": " · ".join(x["text"] for x in cc["diffs"])})
    c = d["cost"].get(e) or {}
    st_of = {s["key"]: s["state"] for s in steps}
    closed = st_of.get("margin") == "done"
    # The cash forecast (projects/books.py): open until closed out for jobs that
    # ended on/after CUTOVER; older ones only when someone included them.
    inc = d["included"].get(e)
    forecast = "closed" if closed else "open" if (end and end >= CUTOVER) else "included" if inc else "off"
    if end and end >= CUTOVER:
        bucket = "recent"
    elif (money["unbilled"] > TOL or money["open_ar"] > TOL or money["retainage"] > TOL or money["crew_deal_owed"] > TOL
          or money["bills_open"] > TOL or st_of.get("change_orders") == "todo") and any(st_of.get(k) == "todo" for k in MONEY_STEPS):
        bucket = "open"
    else:
        bucket = "paperwork"
    rd = (d.get("ready") or {}).get(e)
    is_ready = bool((rd and rd["status"] == "ready") or P.get("pm_done"))
    left = money_left({"money": money}) if closed else []
    scope = ("closed_money" if left else "closed") if closed else "ready" if is_ready else "past"
    return {
        "entity_id": e, "name": P["name"], "dealer": d["dealer"].get(e), "pms": d["pms"][e],
        "closed": closed, "bucket": bucket, "forecast": forecast, "included": inc, "scope": scope,
        "ready": ({"status": rd["status"], "by": rd.get("ready_by"), "at": rd.get("ready_at"), "checklist": rd["checklist"],
                   "note": rd.get("note"), "cleared_by": rd.get("cleared_by"), "cleared_at": rd.get("cleared_at"),
                   "cleared_note": rd.get("cleared_note")} if rd else None),
        "pm_done": str(P["pm_done"]) if P.get("pm_done") else None,
        "money_left": left, "closed_at": next((s["mark"]["at"] for s in steps if s["key"] == "margin" and s.get("mark")), None),
        "start": str(P["start"]) if P["start"] else None, "end": str(end) if end else None,
        "days_since_end": (today - end).days if end else None,
        "status": P["status"], "steps": steps, "done": done, "total": len(steps), "money": money, "flags": flags,
        "crew_diffs": [x["text"] for x in cc.get("diffs") or []],
        "margin_pct": c.get("margin_pct"),
        "profit": c.get("profit") if c.get("margin_pct") is not None else None,
        **_margin_check(c),
    }


def _margin_check(c):
    """Estimated vs final margin (both against the contract) and whether
    signing it off needs a reason (5+ points off, jobcost REASON_PTS)."""
    from app.jobcost import service as JCS
    est, fin = c.get("planned_margin_pct"), c.get("contract_margin_pct")
    gap = round(fin - est, 1) if est is not None and fin is not None else None
    return {"est_margin_pct": est, "final_margin_pct": fin, "final_profit": c.get("contract_profit") if fin is not None else None,
            "gap_pts": gap, "needs_reason": gap is not None and abs(gap) >= JCS.REASON_PTS}


def _save_reason(conn, entity_id, chk, reason, note, user):
    conn.execute(text("""
        INSERT INTO project_closeout_margin_reasons (entity_id, reason, note, est_margin_pct, final_margin_pct, gap_pts, by_user_id, by_email)
        VALUES (:e, :r, :n, :em, :fm, :g, :u, :m)
        ON DUPLICATE KEY UPDATE reason = VALUES(reason), note = VALUES(note), est_margin_pct = VALUES(est_margin_pct),
            final_margin_pct = VALUES(final_margin_pct), gap_pts = VALUES(gap_pts), by_user_id = VALUES(by_user_id),
            by_email = VALUES(by_email), at = CURRENT_TIMESTAMP"""),
        {"e": entity_id, "r": reason, "n": (note or None) and note[:1000], "em": chk["est_margin_pct"], "fm": chk["final_margin_pct"],
         "g": chk["gap_pts"], "u": user.get("id"), "m": user.get("email")})


def _visible(r, today):
    """Every finished job until it's closed out (2026-11-12: no age cut-off)."""
    return not r["closed"]


# 2026-11-19 (owner: "Closeout takes a long time to load"): the list of every
# finished job (~600) took 15-20s to build on prod. It's kept as a page snapshot
# (app/snapshots.py): served at once, rebuilt in the background when QuickBooks
# or Drive data changed. Jobs changed in the app since the snapshot (closeout
# steps, forecast choice, dates, crew pay, expense or invoice schedules) are
# recomputed live, so an edit shows straight away.
SNAP_KEY = "closeout_queue_v3"     # 12/14 rebuild: new steps and scopes; v3 12/18 crew bills entered, not paid


def _build_all():
    with engine.connect() as conn:
        built = str(conn.execute(text("SELECT NOW()")).scalar())
        d = _gather(conn)
    today = date.today()
    return {"built": built, "today": str(today), "rows": [_row(e, d, today) for e in d["p"]]}


def _data_sig():
    """Changes the app doesn't make itself (QuickBooks sync, Drive documents,
    crew forms, Contractor Payments snapshot) and the day."""
    with engine.connect() as conn:
        r = conn.execute(text("""SELECT CONCAT_WS('|', CURDATE(),
            (SELECT MAX(id) FROM qbo_sync_runs WHERE finished_at IS NOT NULL),
            (SELECT MAX(id) FROM documents), (SELECT COUNT(*) FROM documents WHERE drive_removed_at IS NOT NULL),
            (SELECT MAX(id) FROM form_submissions),
            (SELECT MAX(signed_at) FROM progress_signoffs),
            (SELECT MAX(updated_at) FROM project_change_orders),
            (SELECT MAX(computed_at) FROM page_snapshots WHERE skey IN ('crewpay', 'jobcost')))""")).scalar()
    return r or ""


def _changed_since(conn, built):
    """Projects edited in the app after the snapshot was built."""
    rows = conn.execute(text("""
        SELECT entity_id FROM project_closeout_steps WHERE at > :b
        UNION SELECT entity_id FROM project_books_open WHERE at > :b
        UNION SELECT entity_id FROM project_closeout_ready WHERE updated_at > :b
        UNION SELECT entity_id FROM project_expense_sum_ok WHERE at > :b
        UNION SELECT entity_id FROM project_pm_status WHERE updated_at > :b
        UNION SELECT qc.qbo_id FROM project_schedule_items psi JOIN projects p ON p.id = psi.project_id
              JOIN qbo_customers qc ON qc.id = p.qbo_customer_id WHERE psi.updated_at > :b
        UNION SELECT s.entity_id FROM project_payment_schedules s WHERE s.updated_at > :b
        UNION SELECT s.entity_id FROM project_payment_installments i JOIN project_payment_schedules s ON s.id = i.schedule_id
              WHERE i.updated_at > :b
        UNION SELECT entity_id FROM project_expense_installments WHERE updated_at > :b
        UNION SELECT s.entity_id FROM project_invoice_milestones m JOIN project_invoice_schedules s ON s.id = m.schedule_id
              WHERE m.updated_at > :b
        UNION SELECT target_id FROM audit_log WHERE created_at > :b AND target_type = 'project'
              AND LEFT(action, 9) = 'closeout.'"""), {"b": built}).scalars().all()
    # 12/14: the audit rows catch undo/reopen (they delete step rows) even when a
    # background rebuild that started before them overwrote _patch_snapshot's fix
    return sorted({str(r) for r in rows if r})


def _all_rows():
    snap, meta = snapshots.serve(SNAP_KEY, _build_all, _data_sig, max_age=3600)
    rows = {r["entity_id"]: r for r in snap.get("rows", [])}
    today = date.today()
    with engine.connect() as conn:
        dirty = _changed_since(conn, snap.get("built") or "1970-01-01")
        if dirty:
            d = _gather(conn, dirty, finished_only=True)
            for e in dirty:
                rows.pop(e, None)
            for e in d["p"]:
                rows[e] = _row(e, d, today)
    return list(rows.values()), meta


def _patch_snapshot(entity_ids):
    """Put these jobs' fresh rows into the saved list straight away (a step undo
    deletes its row, which _changed_since can't see)."""
    got = snapshots.get(SNAP_KEY)
    if not got:
        return
    payload, sig, _age = got
    ids = {str(e) for e in entity_ids}
    today = date.today()
    with engine.connect() as conn:
        d = _gather(conn, sorted(ids), finished_only=True)
    rows = [r for r in payload.get("rows", []) if r["entity_id"] not in ids]
    rows += [_row(e, d, today) for e in d["p"]]
    payload["rows"] = rows
    snapshots.put(SNAP_KEY, payload, sig)


def refresh_snapshot():
    """Nightly warm-up (snapshots.warm) and after deploys."""
    return snapshots.rebuild(SNAP_KEY, _build_all, _data_sig)


@router.get("/queue")
def queue(closed: int = 0, user=Depends(require_capability(CAP))):
    """Jobs not closed out yet; closed=1: the ones that are (newest end first)."""
    today = date.today()
    rows, _meta = _all_rows()
    counts = {"ready": 0, "past": 0, "closed_money": 0, "closed": 0}
    for r in rows:
        if r["closed"]:
            r["scope"] = "closed_money" if money_planned(r) else "closed"
            r["money_left"] = money_planned(r)
        counts[r.get("scope") or "past"] = counts.get(r.get("scope") or "past", 0) + 1
    if closed:
        done = sorted((r for r in rows if r["closed"]), key=lambda r: r["end"] or "", reverse=True)
        return {"jobs": done, "cutover": str(CUTOVER), "can_sign": has_capability(user, FINANCIAL_SIGNOFF), "counts": counts}
    jobs = [r for r in rows if _visible(r, today)]
    jobs.sort(key=lambda r: (r["end"] or "9999"))
    closed_recent = sum(1 for r in rows if r["closed"] and (r["days_since_end"] or 0) <= 60)
    return {"jobs": jobs, "closed_recent": closed_recent, "cutover": str(CUTOVER), "counts": counts,
            "can_sign": has_capability(user, FINANCIAL_SIGNOFF)}


@router.get("/job/{entity_id}")
def job(entity_id: str, user=Depends(require_any_capability(CAP, "page.assignment"))):
    with engine.connect() as conn:
        d = _gather(conn, [entity_id])
    if entity_id not in d["p"]:
        raise HTTPException(404, "Not a project with a schedule")
    return _row(entity_id, d, date.today())


class StepMark(BaseModel):
    status: Optional[str] = None
    note: Optional[str] = None
    close_all: Optional[bool] = None    # closing out: mark every open step "reviewed" too
    reason: Optional[str] = None        # margin sign-off 5+ points off the estimate (jobtrack REASONS)
    accept_uncollected: Optional[bool] = None   # 12/11: closing with contract never invoiced = "we will not collect it"


def money_left(row):
    """12/11 (owner, after the 12/5 bulk close): money a job still plans to bill
    or pay. Closing out drops these plans from Cash Flow (open A/R stays, it's
    real QuickBooks money), so a job with any of it isn't closed in bulk, and
    closing it alone with contract never invoiced needs "we will not collect it"."""
    m = row.get("money") or {}
    out = []
    if (m.get("unbilled") or 0) > TOL:
        out.append({"key": "unbilled", "amount": round(m["unbilled"], 2), "text": f"${m['unbilled']:,.0f} of the contract never invoiced"})
    if (m.get("crew_deal_owed") or 0) > TOL:
        out.append({"key": "crew", "amount": round(m["crew_deal_owed"], 2), "text": f"${m['crew_deal_owed']:,.0f} crew pay still scheduled"})
    return out


def money_planned(row):
    """money_left plus expense plans not spent (12/14: the "Closed with money
    left" list). Kept apart so bulk close's hold rule doesn't change."""
    m = row.get("money") or {}
    out = money_left(row)
    if (m.get("exp_planned_left") or 0) > TOL:
        out.append({"key": "expenses", "amount": round(m["exp_planned_left"], 2), "text": f"${m['exp_planned_left']:,.0f} of expenses still planned"})
    return out


def _mark(conn, entity_id, step, status, note, user):
    if status is None:
        conn.execute(text("DELETE FROM project_closeout_steps WHERE entity_id = :e AND step_key = :k"), {"e": entity_id, "k": step})
        return
    conn.execute(text("""
        INSERT INTO project_closeout_steps (entity_id, step_key, status, note, by_user_id, by_email)
        VALUES (:e, :k, :s, :n, :u, :m)
        ON DUPLICATE KEY UPDATE status = VALUES(status), note = VALUES(note), by_user_id = VALUES(by_user_id),
                                by_email = VALUES(by_email), at = CURRENT_TIMESTAMP"""),
                 {"e": entity_id, "k": step, "s": status, "n": note or None, "u": user.get("id"), "m": user.get("email")})


def _close_out(conn, entity_id, row, note, user):
    """Close one job out: every step still to do is marked reviewed (with the
    note), then the margin step done. The 100% sign-off needs sign-off access."""
    open_steps = [s["key"] for s in row["steps"] if s["state"] == "todo" and s["key"] != "margin"]
    if "signoff" in open_steps and not has_capability(user, FINANCIAL_SIGNOFF):
        raise HTTPException(403, "The 100% sign-off needs someone with sign-off access (owners). Ask them to close this job out.")
    for k in open_steps:
        _mark(conn, entity_id, k, "reviewed", note or "Reviewed at close-out", user)
    _mark(conn, entity_id, "margin", "done", note, user)
    return open_steps


@router.post("/job/{entity_id}/step/{step}")
def mark_step(entity_id: str, step: str, req: StepMark, user=Depends(require_any_capability(CAP, "page.assignment"))):
    if step not in STEP_KEYS:
        raise HTTPException(400, "Unknown step")
    if req.status is not None and req.status not in MARKS:
        raise HTTPException(400, "status must be done, not_needed, reviewed or noted")
    if step == "signoff" and req.status is not None and not has_capability(user, FINANCIAL_SIGNOFF):
        raise HTTPException(403, "The 100% sign-off needs someone with sign-off access (owners).")
    reviewed = []
    chk = None
    unb_amt = None
    with engine.begin() as conn:
        if step == "margin_review" and req.status in ("done", "reviewed"):
            # 12/14: the reason is given when the margin is reviewed (the mock's
            # "Final margin reviewed"); closing the books uses it
            from app.jobtrack.service import REASON_KEYS
            g = _gather(conn, [entity_id])
            chk = _margin_check(g["cost"].get(entity_id) or {})
            if chk["needs_reason"]:
                if req.reason not in REASON_KEYS:
                    raise HTTPException(400, f"The final margin is {chk['gap_pts']:+.1f} points off the estimate: pick the main reason.")
                if req.reason == "other" and not (req.note or "").strip():
                    raise HTTPException(400, "Say what happened in the note (reason: something else).")
                _save_reason(conn, entity_id, chk, req.reason, req.note, user)
        from_saved = False
        if step == "margin" and req.status == "done" and not req.reason:
            saved = conn.execute(text("SELECT reason, note FROM project_closeout_margin_reasons WHERE entity_id = :e"),
                                 {"e": entity_id}).first()
            if saved:      # given on the "Final margin reviewed" step
                req.reason = saved[0]
                from_saved = True      # keep it as given there (a Reopen must not drop it)
                if saved[0] == "other" and not (req.note or "").strip():
                    req.note = saved[1]
        if step == "margin" and req.status == "done":
            # 2026-12-08 (owner): a final margin 5+ points off the estimate needs a reason
            from app.jobtrack.service import REASON_KEYS
            g = _gather(conn, [entity_id])
            chk = _margin_check(g["cost"].get(entity_id) or {})
            if chk["needs_reason"]:
                if req.reason not in REASON_KEYS:
                    raise HTTPException(400, f"The final margin is {chk['gap_pts']:+.1f} points off the estimate: "
                                             "pick the main reason on the Margin step before signing it off.")
                if req.reason == "other" and not (req.note or "").strip():
                    raise HTTPException(400, "Say what happened in the note (reason: something else).")
                if not from_saved:
                    _save_reason(conn, entity_id, chk, req.reason, req.note, user)
        if step == "margin" and req.status == "done":
            g0 = _gather(conn, [entity_id])
            if entity_id in g0["p"]:
                left = money_left(_row(entity_id, g0, date.today()))
                unb = next((x for x in left if x["key"] == "unbilled"), None)
                if unb and not req.accept_uncollected:
                    raise HTTPException(409, f"{unb['text']}. Closing out means OPI will not collect it: tick "
                                             "\"We will not collect this\" and say why in the note, or bill it first.")
                if unb and not (req.note or "").strip():
                    raise HTTPException(400, "Say why the rest of the contract won't be collected (kept with the job).")
                unb_amt = unb["amount"] if unb else None
        if step == "margin" and req.status == "done" and req.close_all:
            d = _gather(conn, [entity_id])
            if entity_id not in d["p"]:
                raise HTTPException(404, "Not a project with a schedule")
            reviewed = _close_out(conn, entity_id, _row(entity_id, d, date.today()), req.note, user)
        else:
            _mark(conn, entity_id, step, req.status, req.note, user)
        d = _gather(conn, [entity_id])
    if entity_id not in d["p"]:
        raise HTTPException(404, "Not a project with a schedule")
    row = _row(entity_id, d, date.today())
    record_audit(user, "closeout.step", "project", entity_id, row["name"],
                 {"step": step, "status": req.status, "note": req.note, "reviewed": reviewed,
                  **({"accept_uncollected": True, "uncollected": unb_amt} if unb_amt else {}),
                  **({"margin_reason": req.reason, "est_margin_pct": chk["est_margin_pct"], "final_margin_pct": chk["final_margin_pct"],
                      "gap_pts": chk["gap_pts"]} if chk and chk["needs_reason"] else {})})
    if step == "margin":
        BK.refresh_forecast_for(entity_id)   # closing out (or undoing it) closes / reopens the books
    _patch_snapshot([entity_id])
    return row


class BulkClose(BaseModel):
    entity_ids: List[str]
    note: str


@router.post("/bulk-close")
def bulk_close(req: BulkClose, user=Depends(require_capability(CAP))):
    """Close out many finished jobs at once (e.g. the older paperwork-only ones):
    every open step is marked reviewed with the note, then the job is closed.
    Needs sign-off access, since it signs off each job's 100% review."""
    if not has_capability(user, FINANCIAL_SIGNOFF):
        raise HTTPException(403, "Closing out jobs in bulk needs sign-off access (owners).")
    note = (req.note or "").strip()
    if not note:
        raise HTTPException(400, "Add a note saying why these jobs are being closed (kept with each job).")
    ids = [str(x) for x in dict.fromkeys(req.entity_ids)][:1000]
    today = date.today()
    closed, skipped, held = [], [], []
    with engine.begin() as conn:
        d = _gather(conn, ids)
        for e in ids:
            if e not in d["p"]:
                skipped.append(e)
                continue
            row = _row(e, d, today)
            if row["closed"]:
                skipped.append(e)
                continue
            left = money_left(row)
            if left:      # 12/11: money still planned: close it on its own, after a look
                held.append({"entity_id": e, "name": row["name"], "left": left})
                continue
            reviewed = _close_out(conn, e, row, f"Bulk close: {note}", user)
            if row.get("needs_reason"):     # 5+ points off: the bulk note is kept as the reason
                _save_reason(conn, e, row, "other", f"Bulk close: {note}", user)
            closed.append((e, row["name"], reviewed))
    for e, name, reviewed in closed:
        record_audit(user, "closeout.bulk_close", "project", e, name, {"note": note, "reviewed": reviewed})
        BK.refresh_forecast_for(e)
    if closed:
        _patch_snapshot([e for e, _n, _r in closed])
    return {"ok": True, "closed": len(closed), "skipped": len(skipped), "held": held}


class Reopen(BaseModel):
    note: str


def reopen_job(conn, entity_id, user):
    """Undo a close-out: the margin step, and the steps the close-out itself
    marked Reviewed (same note, same moment), so they show what's really left.
    Steps someone reviewed on their own stay. Returns what was removed."""
    m = conn.execute(text("""SELECT note, at, by_email FROM project_closeout_steps
                            WHERE entity_id = :e AND step_key = 'margin' AND status = 'done'"""), {"e": entity_id}).mappings().first()
    if not m:
        return None
    auto = [r[0] for r in conn.execute(text("""
        SELECT step_key FROM project_closeout_steps
        WHERE entity_id = :e AND step_key <> 'margin' AND status = 'reviewed'
          AND (note <=> :n OR note = 'Reviewed at close-out')
          AND ABS(TIMESTAMPDIFF(SECOND, at, :at)) <= 120"""), {"e": entity_id, "n": m["note"], "at": m["at"]}).all()]
    for k in auto + ["margin"]:
        _mark(conn, entity_id, k, None, None, user)
    if m["note"]:      # the margin reason saved with this close-out (same note); asked again at the next close
        conn.execute(text("DELETE FROM project_closeout_margin_reasons WHERE entity_id = :e AND note <=> :n"),
                     {"e": entity_id, "n": m["note"]})
    return {"closed_by": m["by_email"], "closed_at": m["at"].isoformat() if m["at"] else None,
            "closed_note": m["note"], "steps_reopened": auto}


@router.post("/job/{entity_id}/reopen")
def reopen(entity_id: str, req: Reopen, user=Depends(require_any_capability(CAP, "page.assignment"))):
    """12/11 (owner): bring back a job closed out too early. Its plans return to
    Cash Flow, Invoice & Pay Dates and Contractor Payments, and Setup is editable."""
    note = (req.note or "").strip()
    if not note:
        raise HTTPException(400, "Say why the job is being reopened (kept with the job).")
    with engine.begin() as conn:
        undone = reopen_job(conn, entity_id, user)
        if undone is None:
            raise HTTPException(409, "This job isn't closed out.")
        d = _gather(conn, [entity_id])
    name = d["p"][entity_id]["name"] if entity_id in d["p"] else entity_id
    record_audit(user, "closeout.reopen", "project", entity_id, name, {"note": note, **undone})
    BK.refresh_forecast_for(entity_id)
    _patch_snapshot([entity_id])
    return {"ok": True, **undone}


# ── Cash forecast: older jobs come in only by choice (projects/books.py) ────────
@router.get("/job/{entity_id}/forecast")
def job_forecast(entity_id: str, user=Depends(require_any_capability(CAP, "page.assignment"))):
    """Whether the job's plans count in the cash forecast, and what they add
    (or would add, for an older job not included)."""
    from app.cashflow.schedule_forecast import preview_books_open
    with engine.connect() as conn:
        st = BK.state(conn, entity_id)
        info = BK.closed_out_info(conn, entity_id) if st.get("closed_out") else None
    return {"state": st, "closed_out": info, "cutover": str(CUTOVER), "plans": preview_books_open(entity_id)}


@router.get("/job/{entity_id}/planned")
def job_planned(entity_id: str, user=Depends(require_any_capability(CAP, "page.assignment"))):
    """2026-11-22 "Still planned": what the job's invoice, crew and expense
    schedules still plan to bill or pay (the forecast's own per-job events,
    computed as if the books were open, read-only), so staff can fix or clear
    stale plans before closing out. Closing out drops all of it from Cash Flow."""
    from app.cashflow.schedule_forecast import _project_events
    today = date.today()
    with engine.connect() as conn:
        t = conn.begin()
        try:
            ev = _project_events(conn, entity_id, force_open=True)
        finally:
            t.rollback()
        st = BK.state(conn, entity_id)
    kinds = {k: {"total": 0.0, "past": 0.0, "n": 0, "n_past": 0, "items": []} for k in ("invoice", "crew", "expense")}
    for e in (ev or {}).get("events", []):
        k = kinds.get(e.get("src"))
        if k is None:
            continue
        past = e["date"][:10] < today.isoformat()
        what = (e.get("label") or "Invoice") + (f" · #{e['est']}" if e.get("est") else "") if e["src"] == "invoice" \
            else (e.get("crew") or "Crew payment") if e["src"] == "crew" else (e.get("cat") or "Expense")
        k["items"].append({"date": e["date"][:10], "amount": round(e["amt"], 2), "what": what, "past": past})
        k["total"] += e["amt"]
        k["n"] += 1
        if past:
            k["past"] += e["amt"]
            k["n_past"] += 1
    for k in kinds.values():
        k["items"].sort(key=lambda x: x["date"])
        k["total"], k["past"] = round(k["total"], 2), round(k["past"], 2)
    return {"state": st, "kinds": kinds,
            "undated_in": round(float((ev or {}).get("backlog_in") or 0), 2),
            "undated_out": round(float((ev or {}).get("backlog_out") or 0), 2)}


class ForecastChoice(BaseModel):
    include: bool
    note: Optional[str] = None


@router.post("/job/{entity_id}/forecast")
def set_job_forecast(entity_id: str, req: ForecastChoice, user=Depends(require_any_capability(CAP, "page.assignment"))):
    """Include an older finished job (ended before CUTOVER) in the cash
    forecast until it's closed out, or take it back out."""
    note = (req.note or "").strip()
    if req.include and not note:
        raise HTTPException(400, "Say why its plans still count (for example: final invoice still to send).")
    with engine.begin() as conn:
        d = _gather(conn, [entity_id])
        if entity_id not in d["p"]:
            raise HTTPException(404, "Not a finished project")
        name = d["p"][entity_id]["name"]
        conn.execute(text("""
            INSERT INTO project_books_open (entity_id, include, note, by_user_id, by_email)
            VALUES (:e, :i, :n, :u, :m)
            ON DUPLICATE KEY UPDATE include = VALUES(include), note = VALUES(note), by_user_id = VALUES(by_user_id),
                                    by_email = VALUES(by_email), at = CURRENT_TIMESTAMP"""),
                     {"e": entity_id, "i": 1 if req.include else 0, "n": note or None, "u": user.get("id"), "m": user.get("email")})
    record_audit(user, "closeout.forecast_include" if req.include else "closeout.forecast_exclude", "project", entity_id, name,
                 {"note": note, "entity_id": entity_id})
    BK.refresh_forecast_for(entity_id)
    _patch_snapshot([entity_id])
    return job_forecast(entity_id, user)


# ── Step detail: what's behind each step, for the expandable step cards ─────────
def _j(v):
    if isinstance(v, (dict, list)) or v is None:
        return v
    try:
        return json.loads(v)
    except Exception:
        return None


def _d(v):
    return str(v)[:10] if v else None


def _soft(fn):
    try:
        return fn()
    except Exception as ex:   # one section failing must not hide the others
        return {"error": f"{type(ex).__name__}: {ex}"[:300]}


def _det_job(conn, e, P, d):
    items = [{"id": r["id"], "start": _d(r["start_date"]), "end": _d(r["end_date"]), "status": r["status"],
              "overage_days": int(r["overage_days"] or 0)}
             for r in conn.execute(text("""
                SELECT psi.id, psi.start_date, psi.end_date, psi.status, psi.overage_days
                FROM projects p JOIN project_schedule_items psi ON psi.project_id = p.id
                WHERE p.qbo_customer_id = :c ORDER BY psi.start_date IS NULL, psi.start_date, psi.id"""),
                {"c": P["cid"]}).mappings()]
    return {"status": P["status"], "items": items, "pms": d["pms"][e]}


def _det_form(conn, e):
    subs = []
    for r in conn.execute(text("""SELECT id, submitted_at, crew_context, answers, status FROM form_submissions
                                   WHERE form_code = 'completion' AND project_qbo_id = :e ORDER BY submitted_at DESC"""),
                          {"e": e}).mappings():
        ctx, ans = _j(r["crew_context"]) or {}, _j(r["answers"]) or {}
        sig = ans.get("customer_signoff")
        signer = (sig.get("name") or sig.get("signer") or sig.get("signed_by")) if isinstance(sig, dict) else None
        by = ctx.get("crew_name") or ctx.get("label") or ctx.get("user") or ctx.get("email")
        if ctx.get("on_behalf") and ctx.get("user"):
            by = f"{ctx['user']} (for the crew)"
        subs.append({"id": r["id"], "submitted_at": str(r["submitted_at"]) if r["submitted_at"] else None,
                     "by": by, "signer": signer, "status": r["status"]})
    docs = [{"id": r["id"], "filename": r["original_filename"], "folder": r["folder"],
             "date": _d(r["drive_modified"] or r["created_at"]),
             "draft": str(r["original_filename"] or "").lower().endswith(".docx")}
            for r in conn.execute(text("""
                SELECT id, original_filename, folder, drive_modified, created_at FROM documents
                WHERE entity_type = 'project' AND entity_id = :e AND drive_removed_at IS NULL
                  AND (folder LIKE '%project_completion%' OR LOWER(original_filename) LIKE '%completion%'
                       OR LOWER(original_filename) LIKE '%sign%off%')
                ORDER BY COALESCE(drive_modified, created_at) DESC LIMIT 30"""), {"e": e}).mappings()]
    return {"submissions": subs, "documents": docs}


def _det_cos(conn, e):
    ests = []
    for r in conn.execute(text("""
        WITH latest AS (
          SELECT t.qbo_id, t.doc_number, t.txn_date, t.total_amt, t.raw_json,
                 ROW_NUMBER() OVER (PARTITION BY COALESCE(t.doc_number, t.qbo_id) ORDER BY t.id DESC) AS rn
          FROM qbo_transactions t WHERE t.entity_type = 'Estimate' AND t.customer_qbo_id = :e)
        SELECT qbo_id, doc_number, txn_date, total_amt, raw_json FROM latest WHERE rn = 1 ORDER BY txn_date, qbo_id"""),
            {"e": e}).mappings():
        raw = _j(r["raw_json"]) or {}
        linked = [x for x in (raw.get("LinkedTxn") or []) if x.get("TxnType") == "Invoice"]
        ests.append({"source": "QuickBooks", "qbo_id": str(r["qbo_id"]), "number": r["doc_number"], "date": _d(r["txn_date"]),
                     "amount": round(_f(r["total_amt"]), 2), "status": raw.get("TxnStatus"), "invoiced": bool(linked),
                     "original": False})
    if ests:
        ests[0]["original"] = True   # the first estimate is the contract; later ones are change orders / added scope
    app = [{"source": "App", "id": r["id"], "number": r["co_number"], "title": r["title"], "date": _d(r["created_at"]),
            "amount": round(_f(r["amount"]), 2), "status": r["status"], "qbo_estimate_id": r["qbo_estimate_id"]}
           for r in conn.execute(text("""SELECT id, co_number, title, created_at, amount, status, qbo_estimate_id
                                          FROM project_change_orders WHERE project_qbo_id = :e AND kind = 'change_order'
                                          ORDER BY created_at"""), {"e": e}).mappings()]
    return {"estimates": ests, "app_change_orders": app,
            "pending": sum(1 for x in ests if x["status"] == "Pending") + sum(1 for x in app if x["status"] in ("draft", "sent"))}


def _det_money_in(conn, e, money):
    invs = []
    for r in conn.execute(text("""
        WITH latest AS (
          SELECT t.qbo_id, t.doc_number, t.txn_date, t.total_amt, t.balance_amt, t.raw_json,
                 ROW_NUMBER() OVER (PARTITION BY COALESCE(t.doc_number, t.qbo_id) ORDER BY t.id DESC) AS rn
          FROM qbo_transactions t WHERE t.entity_type = 'Invoice' AND t.customer_qbo_id = :e)
        SELECT qbo_id, doc_number, txn_date, total_amt, balance_amt, raw_json FROM latest WHERE rn = 1
        ORDER BY txn_date, qbo_id"""), {"e": e}).mappings():
        raw = _j(r["raw_json"]) or {}
        invs.append({"qbo_id": str(r["qbo_id"]), "doc_number": r["doc_number"], "date": _d(r["txn_date"]),
                     "due_date": raw.get("DueDate"), "total": round(_f(r["total_amt"]), 2), "balance": round(_f(r["balance_amt"]), 2),
                     "retainage": RET.is_retainage(r["total_amt"], r["balance_amt"], r["raw_json"])})
    sched = [{"id": r["id"], "label": r["label"], "pct": _f(r["pct"]) if r["pct"] is not None else None,
              "invoice_date": _d(r["invoice_date"]), "due_date": _d(r["due_date"]), "amount": round(_f(r["amount"]), 2),
              "estimate": r["estimate_doc_number"]}
             for r in conn.execute(text("""
                SELECT m.id, m.label, m.pct, m.invoice_date, m.due_date, m.amount, s.estimate_doc_number
                FROM project_invoice_milestones m JOIN project_invoice_schedules s ON s.id = m.schedule_id
                WHERE s.entity_id = :e AND m.qbo_invoice_id IS NULL AND m.status = 'pending' AND m.amount <> 0
                ORDER BY m.invoice_date IS NULL, m.invoice_date, m.seq"""), {"e": e}).mappings()]
    return {"contract": money["contract"], "invoiced": money["invoiced"], "unbilled": money["unbilled"],
            "open_ar": money["open_ar"], "retainage": money["retainage"], "invoices": invs, "schedule_to_bill": sched}


def _det_crew(conn, e, money):
    """Contract labor: the estimates' budget, what was paid (per crew, from the
    QuickBooks bills), and the crew's Payment Schedule for reference."""
    from app import snapshots
    from app.crewpay import service as CP
    co, by_vendor = CP._crews(conn)
    lines = sorted(CP._paid_lines(conn, e), key=lambda x: str(x["d"]))
    pays, paid_by = [], defaultdict(float)
    for l in lines:
        crew = (by_vendor.get(str(l["vendor"] or "")) or {}).get("name") or l["vendor_name"] or "Unknown payee"
        paid_by[crew] += _f(l["a"])
        pays.append({"date": _d(l["d"]), "type": "Card/check" if l["type"] == "Purchase" else "Bill", "doc": l["doc"],
                     "crew": crew, "description": l["descr"], "amount": round(_f(l["a"]), 2)})
    deal = defaultdict(lambda: {"scheduled": 0.0, "owed": 0.0})
    got = snapshots.get("crewpay")
    rows = [r for r in (got[0].get("rows", []) if got else []) if str(r.get("entity_id")) == e]
    if rows:
        for r in rows:
            deal[r.get("crew") or "Crew"]["scheduled"] += _f(r.get("schedule"))
            deal[r.get("crew") or "Crew"]["owed"] += max(0.0, _f(r.get("remaining")))
    else:
        for r in conn.execute(text("""
            SELECT s.crew_id, SUM(i.amount) FROM project_payment_schedules s
            JOIN project_payment_installments i ON i.schedule_id = s.id
            WHERE s.entity_id = :e AND COALESCE(s.source, 'app') <> 'sheet_covered'
              AND """ + NOT_COUNTED_SQL + """
            GROUP BY s.crew_id"""), {"e": e}).all():
            name = (co.get(r[0]) or {}).get("name") or "Crew (not set)"
            deal[name]["scheduled"] += _f(r[1])
    crews = []
    for name in sorted(set(paid_by) | set(deal)):
        crews.append({"crew": name, "paid": round(paid_by.get(name, 0.0), 2),
                      "deal": round(deal[name]["scheduled"], 2) if name in deal else None,
                      "deal_owed": round(deal[name]["owed"], 2) if name in deal and rows else None})
    return {"budget": money["labor_budget"], "paid": money["labor_paid"], "left": money["labor_left"],
            "deal": money["crew_deal"], "crews": crews, "payments": pays}


def _det_bills(conn, e):
    """Expenses: each cost category on the estimates next to what was spent, then
    the bills on the job that are still unpaid."""
    from app.jobcost import service as JCS
    bud = JCS.budget_by_category(conn, [e]).get(e, {})
    act = JCS.actual_by_category(conn, [e]).get(e, {})
    order = [c for c in JCS.CATEGORIES if c != "Crew labor"]
    cats = [{"category": c, "estimate": round(bud.get(c, 0.0), 2), "spent": round(act.get(c, 0.0), 2),
             "left": round(bud.get(c, 0.0) - act.get(c, 0.0), 2)}
            for c in order if abs(bud.get(c, 0.0)) > 0.005 or abs(act.get(c, 0.0)) > 0.005]
    rows = conn.execute(text("""
        WITH latest AS (
          SELECT t.id, t.qbo_id, t.doc_number, t.txn_date, t.total_amt, t.balance_amt, t.raw_json,
                 ROW_NUMBER() OVER (PARTITION BY t.qbo_id ORDER BY t.id DESC) AS rn
          FROM qbo_transactions t WHERE t.entity_type = 'Bill'
            AND t.id IN (SELECT l.transaction_id FROM qbo_transaction_lines l WHERE l.line_customer_qbo_id = :e))
        SELECT latest.qbo_id, latest.doc_number, latest.txn_date, latest.total_amt, latest.balance_amt,
               JSON_UNQUOTE(JSON_EXTRACT(latest.raw_json, '$.VendorRef.name')) AS vendor,
               JSON_UNQUOTE(JSON_EXTRACT(latest.raw_json, '$.DueDate')) AS due,
               SUM(l.amount) AS job_amount
        FROM latest JOIN qbo_transaction_lines l ON l.transaction_id = latest.id AND l.line_customer_qbo_id = :e
        WHERE latest.rn = 1 AND latest.balance_amt > 0.01
          AND COALESCE(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')),
                       SUBSTRING_INDEX(JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.AccountBasedExpenseLineDetail.AccountRef.name')), ':', 1)), '') NOT LIKE 'Contract Labor%'
        GROUP BY latest.qbo_id, latest.doc_number, latest.txn_date, latest.total_amt, latest.balance_amt, vendor, due
        ORDER BY due IS NULL, due, latest.txn_date"""), {"e": e}).mappings().all()
    today = str(date.today())
    bills = [{"qbo_id": str(r["qbo_id"]), "vendor": r["vendor"], "doc_number": r["doc_number"], "date": _d(r["txn_date"]),
              "due_date": r["due"], "total": round(_f(r["total_amt"]), 2), "balance": round(_f(r["balance_amt"]), 2),
              "job_amount": round(_f(r["job_amount"]), 2), "past_due": bool(r["due"] and r["due"] < today)} for r in rows]
    return {"categories": cats, "bills": bills, "job_amount": round(sum(b["job_amount"] for b in bills), 2)}


def _det_signoff(conn, e, d, money):
    from app import snapshots
    required = True       # 2026-11-12: every job gets the 100% review at close-out
    rule = "every job at close-out"
    signs = [{"milestone": r["milestone"], "decision": r["decision"], "note": r["note"], "by": r["signed_by"],
              "at": str(r["signed_at"]) if r["signed_at"] else None}
             for r in conn.execute(text("""SELECT milestone, decision, note, signed_by, signed_at FROM progress_signoffs
                                           WHERE entity_id = :e ORDER BY milestone"""), {"e": e}).mappings()]
    out = {"required": required, "rule": rule, "signoffs": signs, "progress": None}
    got = snapshots.get("progress")
    j = next((x for x in (got[0].get("jobs", []) if got else []) if str(x.get("id")) == e), None)
    if j:
        last = max((p for p in j.get("points", []) if p.get("reached")), key=lambda p: p["milestone"], default=None)
        out["progress"] = {"status": j.get("status"), "pct_time": j.get("pct_time"), "pct_invoiced": j.get("pct_invoiced"),
                           "pct_labor": j.get("pct_labor"), "pct_cost": j.get("pct_cost"),
                           "last_checkpoint": last["milestone"] if last else None,
                           "last_checkpoint_date": last["date"] if last else None}
    return out


def _det_margin(conn, e, d, money):
    from app import snapshots
    c = d["cost"].get(e) or {}
    # One definition (jobcost/service.py job_money): revenue - cost = profit, always.
    from app.jobtrack import service as JTS
    out = {"contract": money["contract"], "revenue": c.get("revenue"), "cost": c.get("cost"),
           "profit": c.get("profit"), "margin_pct": c.get("margin_pct"),
           "planned_cost": c.get("planned_cost"), "planned_margin_pct": c.get("planned_margin_pct"),
           "planned_profit": c.get("planned_profit"),
           **_margin_check(c), "reason": JTS.margin_reason(conn, e), "reasons": JTS.REASONS,
           "flags": c.get("flags") or [], "categories": []}
    # Categories from the same live budget/actual as the numbers above; pending
    # estimates' cost (spend can arrive before a change order is accepted) from
    # the job-cost snapshot, shown inside the estimate column as before.
    est = dict(d["budget"][e]) if e in d["budget"] else {}
    act = dict(d["actual"][e]) if e in d["actual"] else {}
    got = snapshots.get(JC.SNAP_KEY)
    j = next((x for x in (got[0].get("jobs", []) if got else []) if str(x.get("id")) == e), None)
    pend = (j or {}).get("pend") or {}
    for cat in sorted(set(est) | set(pend) | set(act), key=lambda k: -max(_f(est.get(k)) + _f(pend.get(k)), _f(act.get(k)))):
        budget = _f(est.get(cat)) + _f(pend.get(cat))
        actual = _f(act.get(cat))
        out["categories"].append({"category": cat, "estimate": round(budget, 2), "actual": round(actual, 2),
                                  "over": round(actual - budget, 2),
                                  "pts": round(-(actual - budget) / money["contract"] * 100, 1) if money["contract"] else None})
    return out


@router.get("/job/{entity_id}/detail")
def job_detail(entity_id: str, user=Depends(require_any_capability(CAP, "page.assignment"))):
    from app.closeout import books as CB
    e = entity_id
    with engine.connect() as conn:
        d = _gather(conn, [e])
        if e not in d["p"]:
            raise HTTPException(404, "Not a project with a schedule")
        P = d["p"][e]
        _, money = _steps(e, d)
        money_in = _soft(lambda: _det_money_in(conn, e, money))
        return {
            "entity_id": e, "money": money,
            "marked_complete": _soft(lambda: _det_job(conn, e, P, d)),
            "completion_form": _soft(lambda: _det_form(conn, e)),
            "change_orders": _soft(lambda: _det_cos(conn, e)),
            "final_invoice": money_in, "paid": money_in, "retainage": money_in,
            "crew_paid": _soft(lambda: _det_crew(conn, e, money)),
            "expenses": _soft(lambda: _det_bills(conn, e)),
            "signoff": _soft(lambda: _det_signoff(conn, e, d, money)),
            "margin": _soft(lambda: _det_margin(conn, e, d, money)),
            "folders": _soft(lambda: _det_folders(conn, e)),
            # 12/14 rebuild (closeout/books.py)
            "invoiced": _soft(lambda: CB.invoiced(conn, e)),
            "crews": _soft(lambda: CB.crews(conn, e)),
            "plan": _soft(lambda: CB.expenses(conn, e)),
            "receipts": _soft(lambda: CB.receipts(conn, e)),
            "media": _soft(lambda: CB.media(conn, e)),
            "customer_docs": _soft(lambda: CB.customer_docs(conn, e)),
            "impact": _soft(lambda: CB.impact(conn, e)),
        }


def _det_folders(conn, e):
    """2026-12-08 (owner #8): the job's document folders (the Drive tree mirrored
    into documents), so Closeout can check the paperwork without leaving."""
    files = conn.execute(text("""
        SELECT id, original_filename, folder, drive_modified, created_at FROM documents
        WHERE entity_type = 'project' AND entity_id = :e AND drive_removed_at IS NULL
        ORDER BY folder, COALESCE(drive_modified, created_at) DESC LIMIT 1500"""), {"e": e}).mappings().all()
    groups = {}
    for r in files:
        f = r["folder"] or ""
        g = groups.setdefault(f, {"folder": f, "count": 0, "files": []})
        g["count"] += 1
        if len(g["files"]) < 60:
            g["files"].append({"id": r["id"], "filename": r["original_filename"], "date": _d(r["drive_modified"] or r["created_at"])})
    return {"folders": sorted(groups.values(), key=lambda g: g["folder"]), "total": len(files)}


# 12/14 rebuild: the PM's Ready for closeout and Clear leftover (own modules)
from app.closeout.ready import router as _ready_router      # noqa: E402
from app.closeout.books import router as _books_router      # noqa: E402
router.include_router(_ready_router)
router.include_router(_books_router)
