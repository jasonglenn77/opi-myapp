"""
Project Setup: everything the office does between a purchase order arriving and
the job being ready to start, for every won job, in one place.

  GET  /api/setup/queue?scope=todo|all     To do: new jobs still being set up + any project a change
                                           sent back (re-review); All active: every live project
  GET  /api/setup/job/{key}                one job: steps, opportunity, project, links
  GET  /api/setup/job/{key}/estimate-draft the project's first estimate, drafted (estimate.py)
  POST /api/setup/job/{key}/step/{step}    mark a step done / not needed / confirmed, or clear it
  POST /api/setup/job/{key}/review/{step}  {note}: re-checked after a change (resolves the re-review)
  POST /api/setup/job/{key}/note           {step, reason_code, note, expected_date}: why a step
                                           isn't done yet (no PO, estimate, first invoice); alerts the office
  GET  /api/setup/job/{key}/dates          every date change (the line's end-date history) + answers
  POST /api/setup/date-change/{id}         {reason_code, co_needed, note}: why it moved, change order?
  GET  /api/setup/job/{key}/first-invoice  the first invoice (sent: from QuickBooks) and its billing row
  GET  /api/setup/job/{key}/hints          wire / travel / equipment words found in the PO and estimate

`key` is the QuickBooks project id once the project exists, else "opp:<id>".

Most steps are read from the data (PM assigned, dates set, offer accepted,
invoice sent...). The rest need a person: checking the job details, and
reviewing each schedule the app built. Those marks live in project_setup_steps.
"""
from datetime import date, datetime, timedelta
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app.audit import record_audit
from app.auth import require_capability
from app.db import engine
from . import estimate as EST
from . import reviews as RV
from . import first_invoices as FI
from . import parked as PK

router = APIRouter(prefix="/api/setup", tags=["setup"])
CAP = "page.assignment"
# Jobs with a QuickBooks project show however long ago they were won (a job won in
# spring can start in January); _visible() drops them once finished or long under
# way. Won jobs with no project yet only count if won recently: older unlinked
# pipeline rows are history, not work.
WON_WINDOW_DAYS = 150
# Only "100% Won" pipeline rows: "80% Red Flag > Goes to Ops Tab" also counts as
# won in the pipeline, but the customer hasn't ordered (the estimate is still
# Pending in QuickBooks), so there's nothing to set up yet.

# (key, stage, label, how it completes)
STEPS = [
    ("po", "QuickBooks", "Purchase order on file", "auto"),
    ("qbo_project", "QuickBooks", "Project created in QuickBooks", "auto"),
    ("qbo_estimate", "QuickBooks", "Project estimate created", "auto"),
    ("first_invoice", "QuickBooks", "First invoice sent", "auto"),
    # 2026-11-19 (owner): dates first, then details, PM, crew. The crew card is
    # "Crew company assigned" (per estimate); the offer is sent from Schedules.
    ("dates", "Assignment", "Start and end dates set", "auto"),
    ("details", "Assignment", "Job details checked (wire guidance, travel, days off, equipment)", "manual"),
    ("pm", "Assignment", "Project manager assigned", "auto"),
    ("crew", "Assignment", "Crew company assigned", "auto"),
    ("invoice_schedule", "Schedules", "Invoice schedule reviewed", "manual"),
    ("crew_schedule", "Schedules", "Crew payment schedule reviewed", "manual"),
    ("expense_schedule", "Schedules", "Expense schedule reviewed", "manual"),
]
STEP_KEYS = {s[0] for s in STEPS}
MARKS = {"done", "not_needed", "confirmed"}


def _q(sql, *expanding):
    t = text(sql)
    return t.bindparams(*[bindparam(e, expanding=True) for e in expanding]) if expanding else t


def _project_rows(conn, eids):
    """Rows shaped like a pipeline opportunity for projects with no won pipeline
    row (older jobs, add-on projects), so All active can show every live project."""
    if not eids:
        return []
    # 12/11 (Ashley): the value is the accepted estimates only (latest version of
    # each), like the contract everywhere else in Setup: pending and rejected
    # estimates (and old versions) used to be added in
    val = {str(e): float(v or 0) for e, v in conn.execute(_q("""
        WITH latest AS (
          SELECT customer_qbo_id AS e, total_amt, txn_status AS st,
                 ROW_NUMBER() OVER (PARTITION BY customer_qbo_id, COALESCE(doc_number, qbo_id) ORDER BY id DESC) AS rn
          FROM qbo_transactions WHERE entity_type = 'Estimate' AND customer_qbo_id IN :e)
        SELECT e, SUM(total_amt) FROM latest WHERE rn = 1 AND st IN ('Accepted', 'Converted', 'Closed') GROUP BY e""", "e"),
        {"e": [str(x) for x in eids]}).all()}
    out = []
    for r in conn.execute(_q("""
        SELECT qc.id AS project_internal_id, qc.qbo_id AS project_qbo_id, qc.display_name AS project_name,
               pc.display_name AS customer
        FROM qbo_customers qc LEFT JOIN qbo_customers pc ON pc.qbo_id = qc.parent_qbo_id
        WHERE qc.qbo_id IN :e""", "e"), {"e": list(eids)}).mappings():
        name = r["project_name"] or ""
        out.append({"id": None, "title": name, "quote_number": name.split(" ")[0] if name[:1].isdigit() else None,
                    "project_qbo_id": str(r["project_qbo_id"]), "pipeline_status": None, "order_date": None,
                    "decided_at": None, "order_value": val.get(str(r["project_qbo_id"])), "contract_value": None, "labor_days": None,
                    "travel_days": None, "workbook_url": None, "city": None, "state": None, "target_start_date": None,
                    "target_end_date": None, "customer_name_raw": None, "quoted_by": None,
                    "project_internal_id": r["project_internal_id"], "project_name": name, "customer": r["customer"],
                    "dealer": r["customer"], "key": str(r["project_qbo_id"]), "other_opportunities": [], "no_pipeline": True})
    return out


def _gather(conn, opp_ids=None, extra_eids=None):
    """Won opportunities (or the given ones) with everything the steps need, in bulk.
    extra_eids: live projects with no won pipeline row, added as their own rows."""
    since = date.today() - timedelta(days=WON_WINDOW_DAYS)
    where = "o.id IN :ids" if opp_ids else \
        ("o.status = 'won' AND o.pipeline_status LIKE '100%%' "
         "AND o.active = 1 "          # archived (Pipeline Deactivate, or retired by the B151 mirror) leave Setup
         "AND (o.project_qbo_id IS NOT NULL "
         "OR COALESCE(o.order_date, DATE(o.decided_at), DATE(o.updated_at)) >= :since)")
    opps = [dict(r) for r in conn.execute(_q(f"""
        SELECT o.id, o.title, o.quote_number, o.project_qbo_id, o.pipeline_status, o.order_date, o.decided_at,
               o.order_value, o.contract_value, o.labor_days, o.travel_days, o.workbook_url, o.city, o.state,
               o.target_start_date, o.target_end_date, o.customer_name_raw, o.quoted_by,
               qc.id AS project_internal_id, qc.display_name AS project_name, pc.display_name AS customer,
               dealer.display_name AS dealer
        FROM opportunities o
        LEFT JOIN qbo_customers qc ON qc.qbo_id = o.project_qbo_id
        LEFT JOIN qbo_customers pc ON pc.qbo_id = qc.parent_qbo_id
        LEFT JOIN qbo_customers dealer ON dealer.id = o.qbo_customer_id
        WHERE {where}
    """, *(["ids"] if opp_ids else [])), {"ids": opp_ids, "since": since}).mappings()] if opp_ids != [] else []
    if extra_eids:
        have = {str(o["project_qbo_id"]) for o in opps if o["project_qbo_id"]}
        extra = _project_rows(conn, [e for e in extra_eids if str(e) not in have])
    else:
        extra = []
    if not opps and not extra:
        return [], {}
    # several opportunities can point at one project (add-on scope): one row per project
    seen, rows = {}, []
    for o in sorted(opps, key=lambda o: (o["order_date"] or date.min), reverse=True):
        k = o["project_qbo_id"] or f"opp:{o['id']}"
        if k in seen:
            seen[k]["other_opportunities"].append(o["id"])
            continue
        o["key"] = k
        o["other_opportunities"] = []
        seen[k] = o
        rows.append(o)
    rows += extra
    eids = [o["project_qbo_id"] for o in rows if o["project_qbo_id"]] or ["-"]
    iids = [o["project_internal_id"] for o in rows if o["project_internal_id"]] or [-1]
    oids = [str(o["id"]) for o in opps]
    # 2026-12-03 (feedback #30): a linked project with no line yet gets one
    # (undated) and its package, so the PM and the dates can be set right away
    if eids != ["-"]:
        try:
            from app.packages import service as PKS0
            with engine.begin() as c0:
                PKS0.ensure_lines(c0, eids)
        except Exception:
            pass
    d = {}
    d["items"] ={r["cid"]: dict(r) for r in conn.execute(_q("""
        SELECT p.qbo_customer_id AS cid, MIN(psi.start_date) AS start_date, MAX(psi.end_date) AS end_date,
               MAX(DATE_ADD(psi.end_date, INTERVAL COALESCE(psi.overage_days, 0) DAY)) AS job_end,
               MAX(psi.wire_guidance) AS wire_guidance, MAX(psi.travel_days) AS travel_days,
               MAX(psi.overage_days) AS overage_days, MAX(psi.equipment_type) AS equipment_type,
               SUBSTRING_INDEX(GROUP_CONCAT(psi.status ORDER BY psi.id DESC), ',', 1) AS status
        FROM projects p JOIN project_schedule_items psi ON psi.project_id = p.id
        WHERE p.qbo_customer_id IN :iids GROUP BY p.qbo_customer_id""", "iids"), {"iids": iids}).mappings()}
    d["pms"] = {}
    for r in conn.execute(_q("""
        SELECT p.qbo_customer_id AS cid, m.first_name, m.last_name, MAX(spm.is_primary) AS prim
        FROM projects p JOIN project_schedule_items psi ON psi.project_id = p.id
        JOIN project_schedule_item_project_managers spm ON spm.schedule_item_id = psi.id AND spm.unassigned_at IS NULL
        JOIN project_managers m ON m.id = spm.project_manager_id
        WHERE p.qbo_customer_id IN :iids GROUP BY p.qbo_customer_id, m.id, m.first_name, m.last_name""", "iids"),
            {"iids": iids}).mappings():
        d["pms"].setdefault(r["cid"], []).append(f"{r['first_name'] or ''} {r['last_name'] or ''}".strip())
    d["offers"] = {}
    for r in conn.execute(_q("""
        SELECT w.entity_id, w.status, w.sent_at, w.responded_at, c.name AS crew FROM work_offers w
        LEFT JOIN work_crews c ON c.id = w.crew_id
        WHERE w.entity_id IN :eids AND w.status <> 'withdrawn' AND w.conditional_plan_id IS NULL ORDER BY w.sent_at""", "eids"), {"eids": eids}).mappings():
        d["offers"].setdefault(r["entity_id"], []).append(dict(r))
    d["assigned_crews"] = {}
    for r in conn.execute(_q("""
        SELECT p.qbo_customer_id AS cid, c.name FROM projects p
        JOIN project_schedule_items psi ON psi.project_id = p.id
        JOIN project_schedule_item_work_crews wc ON wc.schedule_item_id = psi.id AND wc.unassigned_at IS NULL
        JOIN work_crews c ON c.id = COALESCE(wc.company_id, wc.work_crew_id)
        WHERE p.qbo_customer_id IN :iids""", "iids"), {"iids": iids}).mappings():
        d["assigned_crews"].setdefault(r["cid"], set()).add(r["name"])
    # Latest version of each estimate: the contract = accepted ones (2026-11-18),
    # pending change orders counted apart, rejected ones left out.
    d["estimates"] = {r["e"]: dict(r) for r in conn.execute(_q("""
        WITH latest AS (
          SELECT customer_qbo_id AS e, txn_date, total_amt, txn_status AS st,
                 ROW_NUMBER() OVER (PARTITION BY customer_qbo_id, COALESCE(doc_number, qbo_id) ORDER BY id DESC) AS rn
          FROM qbo_transactions WHERE entity_type = 'Estimate' AND customer_qbo_id IN :eids)
        SELECT e, COUNT(*) AS n, MIN(txn_date) AS first_date,
               SUM(CASE WHEN st IN ('Accepted', 'Converted', 'Closed') THEN total_amt ELSE 0 END) AS total,
               SUM(st = 'Pending') AS pending_n, SUM(CASE WHEN st = 'Pending' THEN total_amt ELSE 0 END) AS pending_total
        FROM latest WHERE rn = 1 GROUP BY e""", "eids"),
        {"eids": eids}).mappings()}
    # 2026-11-19: date ranges where the Job Schedule sheet says something else
    d["js_diff"] = {}
    try:
        from app.gsync.schedule_import import live_proposals
        props = [dict(r) for r in conn.execute(_q("""
            SELECT qc.qbo_id AS e, g.qbo_customer_id, g.schedule_item_id, g.visit_first, g.visit_last, g.changes
            FROM gsync_schedule_proposals g JOIN qbo_customers qc ON qc.id = g.qbo_customer_id
            WHERE qc.qbo_id IN :eids""", "eids"), {"eids": eids}).mappings().all()]
        for r in live_proposals(conn, props):     # 2026-12-03 (#35): not the ones the app already matches
            d["js_diff"][str(r["e"])] = d["js_diff"].get(str(r["e"]), 0) + 1
    except Exception:
        pass
    # 2026-11-22: crew paid (QuickBooks) vs the app's crew vs the Job Schedule
    try:
        from app import crewcheck
        d["crewcheck"] = crewcheck.check(conn, eids)
    except Exception:
        d["crewcheck"] = {}
    # 2026-11-19: the crew company per accepted estimate (Billing's crew = who's paid)
    d["est_crews"] = {}
    for r in conn.execute(_q("""
        WITH latest AS (
          SELECT id, customer_qbo_id AS e, qbo_id, doc_number, txn_status AS st,
                 ROW_NUMBER() OVER (PARTITION BY customer_qbo_id, COALESCE(doc_number, qbo_id) ORDER BY id DESC) AS rn
          FROM qbo_transactions WHERE entity_type = 'Estimate' AND customer_qbo_id IN :eids)
        SELECT l.e, l.qbo_id, l.doc_number, b.crew_id, COALESCE(pc.name, wc.name) AS crew,
               COALESCE(b.pass_through, 0) AS pass_through,
               (SELECT COALESCE(SUM(CASE WHEN sl.item_name LIKE 'Contract Labor%'
                                         THEN COALESCE(sl.cost_amount, sl.amount) ELSE 0 END), 0)
                FROM qbo_sales_transaction_lines sl WHERE sl.transaction_id = l.id) AS labor,
               (SELECT COALESCE(SUM(i.amount), 0) FROM project_payment_schedules ps
                JOIN project_payment_installments i ON i.schedule_id = ps.id
                WHERE ps.entity_id = l.e AND ps.estimate_qbo_id = l.qbo_id) AS crew_pay
        FROM latest l
        LEFT JOIN project_estimate_billing b ON b.entity_id = l.e AND b.estimate_qbo_id = l.qbo_id
        LEFT JOIN work_crews wc ON wc.id = b.crew_id
        LEFT JOIN work_crews pc ON pc.id = wc.parent_id
        WHERE l.rn = 1 AND l.st IN ('Accepted', 'Converted', 'Closed')
        ORDER BY l.e, l.doc_number""", "eids"), {"eids": eids}).mappings():
        d["est_crews"].setdefault(str(r["e"]), []).append(dict(r))
    # 12/15 (#60, 7593): since 12/11 a crew is put on the package's date ranges (the
    # Crew step) and on the estimate's crew pay lines, not only on the estimate's
    # header. Any of them means the estimate has its crew company.
    from collections import defaultdict
    other = defaultdict(set)
    for e, q, name in conn.execute(_q("""
        SELECT s.entity_id, s.estimate_qbo_id, COALESCE(pc.name, wc.name)
        FROM project_payment_schedules s
        LEFT JOIN project_payment_installments i ON i.schedule_id = s.id
        JOIN work_crews wc ON wc.id = COALESCE(i.crew_id, s.crew_id)
        LEFT JOIN work_crews pc ON pc.id = wc.parent_id
        WHERE s.entity_id IN :eids
        UNION
        SELECT ep.entity_id, ep.estimate_qbo_id, COALESCE(cc.name, pc.name, wc.name)
        FROM project_estimate_phase ep
        JOIN project_schedule_items psi ON psi.package_id = ep.phase_id AND psi.status <> 'canceled'
        JOIN project_schedule_item_work_crews w ON w.schedule_item_id = psi.id AND w.unassigned_at IS NULL
        JOIN work_crews wc ON wc.id = w.work_crew_id
        LEFT JOIN work_crews pc ON pc.id = wc.parent_id
        LEFT JOIN work_crews cc ON cc.id = w.company_id
        WHERE ep.entity_id IN :eids""", "eids"), {"eids": eids}).all():
        if name:
            other[(str(e), str(q))].add(name)
    for e, rs in d["est_crews"].items():
        for r in rs:
            r["other_crews"] = sorted(other.get((e, str(r["qbo_id"])), set()))
    # 12/11: crew pay anywhere on the job (on an accepted estimate; 12/15: older
    # schedules not tied to a current estimate don't count): a job with some isn't "no crew needed"
    from app.jobcost.service import NOT_COUNTED_SQL
    d["crew_pay_any"] = {str(r[0]): float(r[1] or 0) for r in conn.execute(_q("""
        SELECT s.entity_id, SUM(i.amount) FROM project_payment_schedules s
        JOIN project_payment_installments i ON i.schedule_id = s.id
        WHERE s.entity_id IN :eids AND """ + NOT_COUNTED_SQL + """ GROUP BY s.entity_id""", "eids"), {"eids": eids}).all()}
    d["invoices"] = {r["e"]: dict(r) for r in conn.execute(_q("""
        SELECT customer_qbo_id AS e, COUNT(*) AS n, MIN(txn_date) AS first_date,
               SUBSTRING_INDEX(GROUP_CONCAT(total_amt ORDER BY txn_date, id), ',', 1) AS first_amount
        FROM qbo_transactions WHERE entity_type = 'Invoice' AND customer_qbo_id IN :eids GROUP BY customer_qbo_id""", "eids"),
        {"eids": eids}).mappings()}
    # work packages (2026-11-18): make sure each job's estimates and lines are in
    # one; which packages with an accepted estimate have no dates; new estimates
    # not placed yet
    real_e = [e for e in eids if e and e != "-"]
    d["pk_missing"], d["pk_new"] = {}, {}
    if real_e:
        from app.packages import service as PKS
        try:
            with engine.begin() as c2:
                PKS.ensure_all(c2, real_e)
            seen = {}
            for r in conn.execute(_q("""
                SELECT ph.entity_id, ph.id, ph.seq, ph.name,
                       MAX(psi.start_date IS NOT NULL AND psi.end_date IS NOT NULL) AS dated,
                       SUM(t.txn_status IN ('Accepted', 'Converted', 'Closed')
                           AND COALESCE(pb.pass_through, 0) = 0) AS acc
                FROM project_phases ph
                LEFT JOIN project_estimate_phase ep ON ep.phase_id = ph.id
                LEFT JOIN qbo_transactions t ON t.customer_qbo_id = ep.entity_id AND t.entity_type = 'Estimate' AND t.qbo_id = ep.estimate_qbo_id
                LEFT JOIN project_estimate_billing pb ON pb.entity_id = ep.entity_id AND pb.estimate_qbo_id = ep.estimate_qbo_id
                LEFT JOIN project_schedule_items psi ON psi.package_id = ph.id AND psi.status <> 'canceled'
                WHERE ph.entity_id IN :e GROUP BY ph.entity_id, ph.id, ph.seq, ph.name ORDER BY ph.entity_id, ph.seq, ph.id""", "e"),
                    {"e": real_e}).mappings().all():
                n = seen[r["entity_id"]] = seen.get(r["entity_id"], 0) + 1
                if r["acc"] and not r["dated"]:
                    d["pk_missing"].setdefault(str(r["entity_id"]), []).append(r["name"] or f"Package {n}")
            for r in conn.execute(_q("""
                SELECT DISTINCT ep.entity_id, t.doc_number FROM project_estimate_phase ep
                JOIN qbo_transactions t ON t.customer_qbo_id = ep.entity_id AND t.entity_type = 'Estimate' AND t.qbo_id = ep.estimate_qbo_id
                WHERE ep.entity_id IN :e AND ep.confirmed = 0
                  AND t.txn_status IN ('Accepted', 'Converted', 'Closed')
                  AND NOT EXISTS (SELECT 1 FROM project_estimate_billing pb WHERE pb.entity_id = ep.entity_id
                                  AND pb.estimate_qbo_id = ep.estimate_qbo_id AND pb.pass_through = 1)""", "e"),
                    {"e": real_e}).all():
                d["pk_new"].setdefault(str(r[0]), []).append(r[1])
        except Exception:
            pass
    # first invoice per accepted estimate (first_invoices.py, 2026-11-18)
    d["first_inv"] = FI.by_project(conn, [e for e in eids if e and e != "-"])
    # 2026-12-04 (#38): pass-through estimates, and permit-only ones to suggest it for
    from app.billing import passthrough as PT
    d["pt"] = PT.by_projects(conn, eids)
    d["pt_suggest"] = {e: [q for q in qs if q not in d["pt"].get(e, set())]
                       for e, qs in PT.permit_only(conn, eids).items()}
    d["po_docs"] = {}
    for r in conn.execute(_q("""
        SELECT entity_type, entity_id, COUNT(*) AS n FROM documents
        WHERE folder = '5_purchase_orders' AND drive_removed_at IS NULL
          AND ((entity_type = 'opportunity' AND entity_id IN :oids) OR (entity_type = 'project' AND entity_id IN :eids))
        GROUP BY entity_type, entity_id""", "oids", "eids"), {"oids": oids, "eids": eids}).mappings():
        d["po_docs"][(r["entity_type"], str(r["entity_id"]))] = r["n"]
    # 2026-11-24 (owner, 5184): a project's PO files can sit under any of the
    # pipeline items linked to it (one per change order), and the PO list shows
    # them all, so the step counts them all too
    d["po_by_project"] = {}
    for r in conn.execute(_q("""
        SELECT o.project_qbo_id AS e, COUNT(*) AS n FROM opportunities o
        JOIN documents d ON d.entity_type = 'opportunity' AND d.entity_id = CAST(o.id AS CHAR) COLLATE utf8mb4_unicode_ci
        WHERE o.project_qbo_id IN :eids AND d.folder = '5_purchase_orders' AND d.drive_removed_at IS NULL
        GROUP BY o.project_qbo_id""", "eids"), {"eids": eids}).mappings():
        d["po_by_project"][str(r["e"])] = int(r["n"])
    d["sched"] = {}
    for tbl, k in (("project_invoice_schedules", "invoice"), ("project_payment_schedules", "crew"),
                   ("project_expense_installments", "expense")):
        for r in conn.execute(_q(f"SELECT entity_id AS e, COUNT(*) AS n FROM {tbl} WHERE entity_id IN :eids GROUP BY entity_id",
                                 "eids"), {"eids": eids}).mappings():
            d["sched"][(r["e"], k)] = r["n"]
    # Not linked yet: is there already a project at the same site? Then this may be
    # added scope (a change order) rather than a new project. "4456.1" quotes and
    # "Maersk-Hopedale MA-Additional Scope" style titles both land here.
    unlinked = [o for o in rows if not o["project_qbo_id"]]
    if unlinked:
        projects = conn.execute(text("SELECT qbo_id, display_name FROM qbo_customers WHERE is_project = 1")).all()
        for o in unlinked:
            base = str(o["quote_number"] or "").split(".")[0]
            hit = next((p for p in projects if base and "." in str(o["quote_number"]) and p[1].startswith(base + " ")), None)
            bits = [b.strip() for b in (o["title"] or "").split("-")]
            if not hit and len(bits) >= 3:
                company, city = bits[0].lower(), " ".join(bits[1].split()[:-1]).lower()
                if company and city:
                    hit = next((p for p in projects if company in p[1].lower() and city in p[1].lower()), None)
            o["same_site"] = {"qbo_id": str(hit[0]), "name": hit[1]} if hit else None
        # Another quote with the same title already became the project (e.g. 6340 and
        # 6341 were both priced; 6341 was the one entered in QuickBooks).
        titles = list({(o["title"] or "").strip().lower() for o in unlinked if o["title"]})
        if titles:
            sib = {}
            for r in conn.execute(_q("""
                SELECT LOWER(TRIM(o.title)) AS t, o.id, o.quote_number, o.project_qbo_id, qc.display_name
                FROM opportunities o JOIN qbo_customers qc ON qc.qbo_id = o.project_qbo_id
                WHERE o.project_qbo_id IS NOT NULL AND LOWER(TRIM(o.title)) IN :t""", "t"), {"t": titles}).mappings():
                sib.setdefault(r["t"], r)
            for o in unlinked:
                r = sib.get((o["title"] or "").strip().lower())
                if r and r["id"] != o["id"]:
                    o["same_site"] = {"qbo_id": str(r["project_qbo_id"]), "name": r["display_name"],
                                      "sibling_quote": r["quote_number"]}
    subjects = [o["key"] for o in rows] + [f"opp:{o['id']}" for o in opps]
    d["marks"] = {}
    for r in conn.execute(_q("""SELECT subject, step_key, status, note, by_email, at FROM project_setup_steps
                                WHERE subject IN :s""", "s"), {"s": subjects}).mappings():
        d["marks"].setdefault(r["subject"], {})[r["step_key"]] = dict(r)
    # setup notes (no PO yet, estimate not done, first invoice not sent): newest per step
    d["notes"] = {}
    for r in conn.execute(_q("""SELECT subject, step_key, reason_code, note, expected_date, by_email, at
                                FROM project_setup_notes WHERE subject IN :s ORDER BY at""", "s"), {"s": subjects}).mappings():
        d["notes"].setdefault(r["subject"], {})[r["step_key"]] = {
            "reason_code": r["reason_code"], "note": r["note"], "by": r["by_email"], "at": str(r["at"]),
            "expected_date": str(r["expected_date"]) if r["expected_date"] else None}
    d["comments"] = {}
    try:
        for subj, sk, n in conn.execute(_q("""SELECT subject, COALESCE(step_key, ''), COUNT(*) FROM project_comments
                                              WHERE subject IN :s GROUP BY subject, step_key""", "s"), {"s": subjects}).all():
            d["comments"].setdefault(subj, {})[sk] = int(n)
    except Exception:
        pass     # table not migrated yet
    real = [e for e in eids if e != "-"]
    d["reviews"] = RV.open_reviews(conn, real)
    d["unanswered"] = {str(e): int(n) for e, n in conn.execute(_q("""SELECT entity_id, COUNT(*) FROM schedule_date_changes
        WHERE answered_at IS NULL AND entity_id IN :e GROUP BY entity_id""", "e"), {"e": real or ["-"]}).all()}
    from app.projects import lifecycle as LC
    d["life"] = LC.statuses(conn, real) if real else {}
    return rows, d


def _steps(o, d, today):
    eid, cid = o["project_qbo_id"], o["project_internal_id"]
    marks = {**d["marks"].get(f"opp:{o['id']}", {}), **d["marks"].get(o["key"], {})}
    item = d["items"].get(cid) or {}
    offers = d["offers"].get(eid, []) if eid else []
    accepted = [x for x in offers if x["status"] == "accepted"]
    has_dates = bool(item.get("start_date") and item.get("end_date"))
    out = []

    reviews = d.get("reviews", {}).get(str(eid), {}) if eid else {}
    notes = {**d.get("notes", {}).get(f"opp:{o['id']}", {}), **d.get("notes", {}).get(o["key"], {})}
    ccount = _comment_counts(o, d)

    def add(key, state, detail="", **extra):
        m = marks.get(key)
        if m and state not in ("done",):
            state = "done" if m["status"] in ("done", "confirmed") else "not_needed"
            detail = (detail + " · " if detail else "") + f"marked by {m['by_email'] or 'someone'} {str(m['at'])[:10]}"
        rv = reviews.get(key)
        if rv and state in ("done", "not_needed", "waiting"):
            state = "review"        # a change reopened it: re-check, then "Reviewed"
            detail = f"Re-review: {rv['reason']}"
        stage, label, how = next((s[1], s[2], s[3]) for s in STEPS if s[0] == key)
        out.append({"key": key, "stage": stage, "label": label, "how": how, "state": state, "detail": detail,
                    "mark": ({"status": m["status"], "by": m["by_email"], "at": str(m["at"]), "note": m["note"]} if m else None),
                    "review": rv, "note": notes.get(key), "comments": ccount.get(key, 0), **extra})

    po_n = d["po_docs"].get(("opportunity", str(o["id"])), 0) + (d["po_docs"].get(("project", eid), 0) if eid else 0)
    if eid:
        po_n = max(po_n, d["po_by_project"].get(str(eid), 0) + d["po_docs"].get(("project", eid), 0))
    add("po", "done" if po_n else "todo", f"{po_n} file(s) in 5 Purchase Orders" if po_n else "No PO in the job's Drive folder yet")
    add("qbo_project", "done" if eid else "todo", o["project_name"] or "Not linked to a QuickBooks project yet")
    est = d["estimates"].get(eid) if eid else None
    add("qbo_estimate", "done" if est else ("todo" if eid else "locked"),
        (f"{est['n']} estimate{'s' if est['n'] != 1 else ''}, contract ${float(est['total'] or 0):,.0f}"
         + (f", {int(est['pending_n'])} pending (${float(est['pending_total'] or 0):,.0f})" if est["pending_n"] else ""))
        if est else ("" if eid else "After the project exists"))
    inv = d["invoices"].get(eid) if eid else None
    # 2026-12-04 (#38): pass-through estimates need no PM, crew, dates or crew pay;
    # a job made only of them needs none of the assignment or schedule steps
    ptset = d.get("pt", {}).get(str(eid), set()) if eid else set()
    ec = d.get("est_crews", {}).get(str(eid), []) if eid else []
    all_pt = bool(ec) and all(str(r["qbo_id"]) in ptset for r in ec)
    PT_NOTE = "Pass-through: billed when the customer asks and paid straight back out"
    # 2026-12-11 (owner): an accepted estimate with no contract labor needs no crew,
    # crew pay or offer (like a pass-through, but its other steps still count), unless
    # crew pay lines were put on it anyway (as the Crew pay step: not needed = no labor, no lines)
    nolab = {str(r["qbo_id"]) for r in ec if float(r.get("labor") or 0) <= 0.005 and float(r.get("crew_pay") or 0) <= 0.005}
    if ec and all(str(r["qbo_id"]) in (ptset | nolab) for r in ec) and d.get("crew_pay_any", {}).get(str(eid), 0.0) > 0.005:
        nolab = set()           # crew pay lines on the job anyway: it still needs its crew
    crewless = ptset | nolab
    no_crew = bool(ec) and not all_pt and all(str(r["qbo_id"]) in crewless for r in ec)
    NL_NOTE = "No contract labor on the accepted estimates: no crew, crew pay or offer needed"
    fi_rows = d.get("first_inv", {}).get(str(eid), []) if eid else []
    fi_rows = [dict(r, need="not_needed") if str(r["qbo_id"]) in ptset else r for r in fi_rows]
    if all_pt:
        add("first_invoice", "not_needed", PT_NOTE)
    elif fi_rows:      # per accepted estimate: each one that needs a first invoice has one
        fi_done, fi_txt = FI.step_state(fi_rows)
        add("first_invoice", "done" if fi_done else "todo", fi_txt)
    else:
        add("first_invoice", "done" if inv else ("todo" if eid else "locked"),
            f"Invoiced {inv['first_date']} (${float(inv['first_amount'] or 0):,.0f})" if inv else "")
    pms = d["pms"].get(cid, []) if cid else []
    add("pm", "done" if pms else ("not_needed" if all_pt else "todo" if eid else "locked"),
        ", ".join(pms) if pms or not all_pt else PT_NOTE)
    crews = sorted(d["assigned_crews"].get(cid, set())) if cid else []
    # 2026-11-19: done when every accepted estimate has its crew company (the
    # offer is sent per estimate from Schedules and shows there).
    if all_pt:
        cs, cd = "not_needed", PT_NOTE
    elif no_crew:
        cs, cd = "not_needed", NL_NOTE
    elif ec:
        miss = [f"#{r['doc_number']}" for r in ec if not r["crew_id"] and not r.get("other_crews")
                and str(r["qbo_id"]) not in crewless]
        names = sorted({r["crew"] for r in ec if r["crew"]} | {n for r in ec for n in (r.get("other_crews") or [])})
        nl = [f"#{r['doc_number']}" for r in ec if str(r["qbo_id"]) in nolab and str(r["qbo_id"]) not in ptset]
        nl_txt = (" · " if names else "") + f"no labor, no crew needed: {', '.join(nl)}" if nl else ""
        if miss:
            cs, cd = "todo", (f"{', '.join(names)} · " if names else "") + f"no crew yet: {', '.join(miss)} (put a crew on its package's dates here, or pick its crew in Schedules › Crew pay)" + ((" · " + nl_txt.lstrip(" ·")) if nl else "")
        else:
            cs, cd = "done", ", ".join(names) + nl_txt
    elif crews:
        cs, cd = "done", f"Assigned: {', '.join(crews)}"
    else:
        cs, cd = ("todo" if eid else "locked"), ""
    add("crew", cs, cd)
    # 2026-11-18: dates are per package; every package with an accepted estimate needs them
    missing = d.get("pk_missing", {}).get(str(eid), []) if eid else []
    new_est = d.get("pk_new", {}).get(str(eid), []) if eid else []
    dtxt = (f"{item['start_date']} to {item['end_date']}" + (f" (+{item['overage_days']} overage)" if item.get("overage_days") else "")
            if has_dates else "")
    if missing:
        dtxt = (dtxt + " · " if dtxt else "") + f"No dates yet: {', '.join(missing)}"
    if new_est:
        dtxt = (dtxt + " · " if dtxt else "") + (f"New estimate{'s' if len(new_est) > 1 else ''} {', '.join('#' + str(n) for n in new_est)} "
                                                 f"arrived after the job was set up: in step 1 below, press “Keep it here” under "
                                                 f"{'each' if len(new_est) > 1 else 'it'} (or pick another package for it)")
    if all_pt and not has_dates:
        add("dates", "not_needed", PT_NOTE, dated=False)
    else:
        add("dates", "done" if has_dates and not missing and not new_est else ("todo" if eid else "locked"), dtxt,
            dated=bool(has_dates and not missing))
    det = []
    if item:
        det = [("Wire guidance" if item.get("wire_guidance") else "No wire guidance"), f"{item.get('travel_days') or 0} travel days",
               item.get("equipment_type") or "equipment not set"]
    if all_pt:
        add("details", "not_needed", PT_NOTE)
        add("invoice_schedule", "not_needed", "Invoice it when the customer asks. Cash Flow counts it once it's sent, "
                                              "with the bill going back out two weeks after they pay.")
        add("crew_schedule", "not_needed", PT_NOTE)
        add("expense_schedule", "not_needed", "The bill is planned from the invoice, for the same amount")
        _pos = {k: i for i, (k, *_r) in enumerate(STEPS)}
        out.sort(key=lambda x: _pos.get(x["key"], 99))
        return out, item, pms, crews
    add("details", "todo" if eid else "locked", ", ".join(det))
    for key, k, what in (("invoice_schedule", "invoice", "invoice"), ("crew_schedule", "crew", "crew payment"),
                         ("expense_schedule", "expense", "expense")):
        n = d["sched"].get((eid, k), 0) if eid else 0
        if key == "crew_schedule" and no_crew:
            add(key, "not_needed", NL_NOTE)
        elif not has_dates:
            add(key, "locked", "Built once the start and end dates are set")
        else:
            warn = "No crew company assigned yet" if key == "crew_schedule" and cs != "done" else ""
            add(key, "todo", (f"Built by the app" if n else f"Opens the {what} schedule to build it") + (f" · {warn}" if warn else ""),
                warning=warn or None)
    _pos = {k: i for i, (k, *_r) in enumerate(STEPS)}
    out.sort(key=lambda x: _pos.get(x["key"], 99))     # cards follow STEPS (2026-11-19 order)
    return out, item, pms, crews


def _flags(o, steps, item, today):
    st = {s["key"]: s["state"] for s in steps}
    fl = []
    won = o["order_date"] or (o["decided_at"].date() if o["decided_at"] else None)
    start = item.get("start_date")
    sib = (o.get("same_site") or {}).get("sibling_quote")
    if st["qbo_project"] != "done" and sib:
        fl.append(("warn", f"Not in QuickBooks: quote {sib} with the same title is. Duplicate quote?"))
    elif st["qbo_project"] != "done" and won and (today - won).days >= 2:
        fl.append(("bad", f"Won {(today - won).days} days ago, not in QuickBooks"))
    elif st["qbo_project"] != "done" and not won:
        fl.append(("bad", "Not in QuickBooks (no won date on the pipeline)"))
    if st["first_invoice"] == "todo" and won and (today - won).days >= 7:
        fl.append(("warn", "First invoice not sent"))
    if start:
        days = (start - today).days
        # 2026-12-03 (#34): "no dates" only when dates are missing, not when a
        # dated job just has an estimate to place in a package
        dated = any(s.get("dated") for s in steps if s["key"] == "dates")
        missing = [w for k, w in (("pm", "no PM"), ("crew", "no crew"), ("dates", "no dates"))
                   if st[k] in ("todo", "waiting") and not (k == "dates" and dated)]
        if 0 <= days <= 14 and missing:
            fl.append(("bad", f"Starts in {days} day{'s' if days != 1 else ''}, {', '.join(missing)}"))
    if st["dates"] == "done" and any(st[k] == "todo" for k in ("invoice_schedule", "crew_schedule", "expense_schedule")):
        fl.append(("info", "Dates set: review the schedules"))
    # (crew offers are per estimate in Schedules now: the tile counts them)
    jsd = (o.get("_js_diff") or 0)
    if jsd:
        fl.append(("warn", f"Job Schedule differs on {jsd} date range{'s' if jsd != 1 else ''}"))
    if o.get("_crew_diffs"):
        fl.append(("warn", "Crew paid differs: " + o["_crew_diffs"][0] + (f" (+{len(o['_crew_diffs']) - 1} more)" if len(o["_crew_diffs"]) > 1 else "")))
    n_rv = sum(1 for s in steps if s["state"] == "review")
    if n_rv:
        fl.insert(0, ("bad", f"Back for re-review: {n_rv} step{'s' if n_rv != 1 else ''}"))
    if any(s.get("warning") for s in steps):
        fl.append(("warn", "Crew pay scheduled, no crew yet"))
    if o.get("same_site") and not sib:
        fl.append(("info", f"Same site as {o['same_site']['name']}: may be added scope"))
    return [{"tone": t, "text": x} for t, x in fl]


def _comment_subjects(o):
    """A job's comments may sit on the project, the won quote, or an add-on quote."""
    return [o["key"]] + [f"opp:{i}" for i in [o["id"], *o.get("other_opportunities", [])] if i]


def _comment_counts(o, d):
    out = {}
    for subj in dict.fromkeys(_comment_subjects(o)):
        for k, n in d.get("comments", {}).get(subj, {}).items():
            out[k] = out.get(k, 0) + n
    return out


def _row(o, d, today):
    cdiffs = [x["text"] for x in ((d.get("crewcheck") or {}).get(str(o["project_qbo_id"])) or {}).get("diffs") or []] if o["project_qbo_id"] else []
    o = {**o, "_js_diff": d.get("js_diff", {}).get(str(o["project_qbo_id"]), 0) if o["project_qbo_id"] else 0,
         "_crew_diffs": cdiffs}
    steps, item, pms, crews = _steps(o, d, today)
    if item.get("status") in ("completed", "canceled"):
        cdiffs = []                       # finished jobs: Project Closeout calls the crew out
        o["_crew_diffs"] = []
    done = sum(1 for s in steps if s["state"] in ("done", "not_needed"))
    stage = next((s["stage"] for s in steps if s["state"] in ("todo", "waiting", "review")), "Ready")
    life = d.get("life", {}).get(str(o["project_qbo_id"])) if o["project_qbo_id"] else None
    if o["project_qbo_id"] and not life:
        # 2026-12-03 (#14): a project with no schedule line yet is being set up
        life = {"status": "setup", "label": "Setup", "tone": "warn", "needs_review": False, "reviews": 0,
                "start": None, "last_day": None, "why": "No dates yet"}
    n_review = sum(1 for s in steps if s["state"] == "review")
    # 2026-12-04 (#38): each accepted estimate's pass-through mark, and permit-only
    # ones Setup suggests it for
    eid_s = str(o["project_qbo_id"]) if o["project_qbo_id"] else None
    pts = d.get("pt", {}).get(eid_s, set()) if eid_s else set()
    sug = set(d.get("pt_suggest", {}).get(eid_s, [])) if eid_s else set()
    pt_rows = [{"qbo_id": str(r["qbo_id"]), "doc": r["doc_number"], "pass_through": str(r["qbo_id"]) in pts,
                "suggest": str(r["qbo_id"]) in sug} for r in (d.get("est_crews", {}).get(eid_s, []) if eid_s else [])]
    all_pt = bool(pt_rows) and all(r["pass_through"] for r in pt_rows)
    if all_pt and (not life or life.get("status") == "setup"):
        life = {"status": "pass_through", "label": "Pass-through", "tone": "muted", "needs_review": False, "reviews": 0,
                "start": None, "last_day": None, "why": "Billed and paid straight back out: no crew or dates"}
    row = {
        "key": o["key"], "opportunity_id": o["id"], "other_opportunities": o["other_opportunities"],
        "job_schedule_differs": d.get("js_diff", {}).get(str(o["project_qbo_id"]), 0) if o["project_qbo_id"] else 0,
        "crew_paid_differs": len(cdiffs), "crew_diffs": cdiffs,
        "offers_waiting": sum(1 for x in (d["offers"].get(o["project_qbo_id"], []) if o["project_qbo_id"] else []) if x["status"] == "sent"),
        "offers_to_approve": sum(1 for x in (d["offers"].get(o["project_qbo_id"], []) if o["project_qbo_id"] else []) if x["status"] == "crew_accepted"),
        "title": o["title"], "quote_number": o["quote_number"], "project_qbo_id": o["project_qbo_id"],
        "project_internal_id": o["project_internal_id"], "project_name": o["project_name"],
        "customer": o["customer"] or o["customer_name_raw"], "dealer": o["dealer"],
        "pipeline_status": o["pipeline_status"], "won": str(o["order_date"] or (o["decided_at"].date() if o["decided_at"] else "")) or None,
        "value": float(o["order_value"] or o["contract_value"] or 0), "labor_days": float(o["labor_days"] or 0) or None,
        "travel_days": float(o["travel_days"] or 0) or None, "workbook_url": o["workbook_url"],
        "target_start": str(o["target_start_date"]) if o["target_start_date"] else None,
        "target_end": str(o["target_end_date"]) if o["target_end_date"] else None,
        "start": str(item["start_date"]) if item.get("start_date") else None,
        "end": str(item["job_end"] or item["end_date"]) if item.get("end_date") else None,
        "status": item.get("status"), "pms": pms, "crews": crews, "same_site": o.get("same_site"),
        "steps": steps, "done": done, "total": len(steps), "stage": stage, "flags": _flags(o, steps, item, today),
        "life": life, "needs_review": n_review, "unanswered_dates": d.get("unanswered", {}).get(str(o["project_qbo_id"]), 0),
        "no_pipeline": bool(o.get("no_pipeline")),
        "pass_through": pt_rows, "all_pass_through": all_pt,
        "comments": _comment_counts(o, d).get("", 0),
        **_contract(o, d),
    }
    if row["offers_to_approve"]:     # 12/6: a crew accepted in the crew portal; the office approves
        row["flags"].insert(0, {"tone": "bad", "text": "Crew accepted an offer: approve it in Schedules", "step": "crew_schedule"})
    # 12/8 (#44, owner): a sent offer nobody has answered doesn't block Ready, but
    # says so (8197 showed "Set up" with its offer still out).
    if row["offers_waiting"]:
        n = row["offers_waiting"]
        row["flags"].append({"tone": "warn", "step": "crew_schedule",
                             "text": f"Crew offer{'s' if n != 1 else ''} not answered: mark accepted or withdraw"})
    # To do: won jobs; a live project with no won pipeline row too (2026-12-04,
    # owner) when it has an estimate and steps left, or a change has it open for
    # re-review. Placeholder customers with no estimate ("1000 - Unassigned
    # Project Costs") stay out.
    row["in_todo"] = _visible(row, today) and (not o.get("no_pipeline")
                                               or (row.get("estimates_n") or 0) > 0
                                               or str(o["project_qbo_id"]) in d.get("reviews", {}))
    # 12/7 (owner test): a crew offer waiting for the office's approval keeps the
    # job on To do whatever its status, so the bell's link always finds it.
    if row["offers_to_approve"]:
        row["in_todo"] = True
    return row


def _contract(o, d):
    """The project's contract (every accepted estimate, latest version) and the
    pending change orders, for the header. None before the project exists."""
    est = d["estimates"].get(o["project_qbo_id"]) if o["project_qbo_id"] else None
    if not est:
        return {"contract": None, "pending_total": 0.0, "pending_n": 0, "estimates_n": 0}
    return {"contract": round(float(est["total"] or 0), 2), "pending_total": round(float(est["pending_total"] or 0), 2),
            "pending_n": int(est["pending_n"] or 0), "estimates_n": int(est["n"] or 0)}


def _visible(r, today):
    """To do: new jobs that still need something done (a job leaves the list once
    every step is done or not needed, or once it's finished or long under way),
    plus any live project a change sent back for re-review."""
    if r["needs_review"] or r["unanswered_dates"] or r.get("job_schedule_differs") or r.get("crew_paid_differs"):
        return (r.get("life") or {}).get("status") not in ("closed", "canceled")
    if r["status"] in ("completed", "canceled"):
        return False
    if r["done"] == r["total"]:
        return False
    if r["start"] and date.fromisoformat(r["start"]) < today - timedelta(days=60):
        return False     # running well past its start: setup is history now, the job is the PM's
    return True


LIVE = ("setup", "ready", "in_progress", "pass_through")   # pass_through: 2026-12-04 (#38), until closed out


@router.get("/queue")
def queue(include_all: bool = False, scope: str = "todo", user=Depends(require_capability(CAP))):
    """scope=todo: the To do list. scope=all: every live project (Setup, Ready, In
    progress, or anything with a re-review open), set up or not, to edit in place."""
    today = date.today()
    with engine.connect() as conn:
        # every live project is a candidate for To do too (2026-12-04: one with
        # no won pipeline row counts when it still has steps left)
        from app.projects import lifecycle as LC
        extra = [e for e, v in LC.statuses(conn).items() if v["status"] in LIVE or v["needs_review"]]
        reviewed = [str(r[0]) for r in conn.execute(text(
            "SELECT DISTINCT entity_id FROM project_setup_reviews WHERE resolved_at IS NULL")).all()]
        to_approve = [str(r[0]) for r in conn.execute(text(
            "SELECT DISTINCT entity_id FROM work_offers WHERE status = 'crew_accepted'")).all()]
        opps, d = _gather(conn, extra_eids=sorted(set((extra or []) + reviewed + to_approve)))
    rows = [_row(o, d, today) for o in opps]
    with engine.connect() as conn:      # 12/8: parked jobs leave To do (setup/parked.py)
        PK.apply(conn, rows)
    if scope == "all":
        # 2026-12-03 (feedback #14): All active is a superset of To do, so one
        # load serves every tab (each row says whether it's in To do: in_todo)
        rows = [r for r in rows if (r.get("life") or {}).get("status") in LIVE or r["needs_review"] or r["in_todo"]]
    elif not include_all:
        rows = [r for r in rows if r["in_todo"]]
    order = {"bad": 0, "warn": 1, "info": 2}
    rows.sort(key=lambda r: (min([order[f["tone"]] for f in r["flags"]] or [3]), r["done"] == r["total"],
                             r["start"] or "9999", r["won"] or ""))
    return {"today": str(today), "scope": scope, "jobs": rows,
            "steps": [{"key": k, "stage": s, "label": l} for k, s, l, _ in STEPS],
            "reasons": RV.REASONS, "note_reasons": NOTE_REASONS}


class ParkIn(BaseModel):
    note: str
    revisit_on: Optional[str] = None


@router.get("/find")
def find(q: str = "", user=Depends(require_capability(CAP))):
    """12/11 (Ashley): find ANY project to open in Setup, ended, closed out and on
    hold included (the lists only carry live ones), by project name or number or
    quote number. Opening one uses /job/{key} as usual; nothing about its status changes."""
    q = (q or "").strip()
    if len(q) < 2:
        return {"q": q, "projects": []}
    like = f"%{q}%"
    with engine.connect() as conn:
        found = {}
        for r in conn.execute(text("""
            SELECT qbo_id, display_name FROM qbo_customers
            WHERE is_project = 1 AND (display_name LIKE :l OR qbo_id = :q)
            ORDER BY display_name LIKE :p DESC, CAST(qbo_id AS UNSIGNED) DESC LIMIT 25"""),
                {"l": like, "q": q, "p": f"{q}%"}).mappings():
            found[str(r["qbo_id"])] = {"key": str(r["qbo_id"]), "name": r["display_name"]}
        # quote numbers: the project a won quote became, or the quote itself before it has one
        for r in conn.execute(text("""
            SELECT o.id, o.quote_number, o.title, o.project_qbo_id, qc.display_name
            FROM opportunities o LEFT JOIN qbo_customers qc ON qc.qbo_id = o.project_qbo_id
            WHERE o.quote_number LIKE :p AND (o.project_qbo_id IS NOT NULL OR o.status = 'won')
            ORDER BY o.id DESC LIMIT 25"""), {"p": f"{q}%"}).mappings():
            if len(found) >= 25:
                break
            if r["project_qbo_id"]:
                found.setdefault(str(r["project_qbo_id"]), {"key": str(r["project_qbo_id"]), "name": r["display_name"] or r["title"]})
            else:
                found.setdefault(f"opp:{r['id']}", {"key": f"opp:{r['id']}", "name": r["title"] or f"Quote {r['quote_number']}"})
        # 12/15 (#48): QuickBooks estimate numbers too. An add-on estimate (7794, a GC
        # license on 6908 ORS Nasco) has no pipeline quote, so searching its number
        # found nothing; it opens the job it's on.
        if len(found) < 25:
            for r in conn.execute(text("""
                SELECT DISTINCT t.customer_qbo_id, qc.display_name FROM qbo_transactions t
                JOIN qbo_customers qc ON qc.qbo_id = t.customer_qbo_id AND qc.is_project = 1
                WHERE t.entity_type = 'Estimate' AND t.doc_number LIKE :p LIMIT 25"""), {"p": f"{q}%"}).mappings():
                if len(found) >= 25:
                    break
                found.setdefault(str(r["customer_qbo_id"]), {"key": str(r["customer_qbo_id"]), "name": r["display_name"]})
        rows = list(found.values())[:25]
        from app.projects import lifecycle as LC
        eids = [r["key"] for r in rows if not r["key"].startswith("opp:")]
        life = LC.statuses(conn, eids) if eids else {}
    out = []
    for r in rows:
        name = r["name"] or ""
        lf = life.get(r["key"]) or {}
        out.append({"key": r["key"], "name": name,
                    "number": name.split(" ")[0] if name[:1].isdigit() else None,
                    "life_status": lf.get("status") or ("setup" if not r["key"].startswith("opp:") else None),
                    "life_label": lf.get("label") or ("Setup" if not r["key"].startswith("opp:") else "Won quote"),
                    "start_date": str(lf["start"]) if lf.get("start") else None,
                    "end_date": str(lf["last_day"]) if lf.get("last_day") else None})
    return {"q": q, "projects": out}


@router.post("/job/{key}/park")
def park_job(key: str, req: ParkIn, user=Depends(require_capability(CAP))):
    """12/8 (Ashley): park a job she has reviewed but can't schedule yet. It leaves
    To do for the Parked tab; on the optional revisit date it comes back by itself.
    Changes no dates, schedules or Cash Flow."""
    with engine.connect() as conn:
        o, d = _one(conn, key)
        row = _row(o, d, date.today())
    try:
        with engine.begin() as conn:
            PK.park(conn, row, req.note, req.revisit_on, user)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"ok": True}


@router.post("/job/{key}/unpark")
def unpark_job(key: str, user=Depends(require_capability(CAP))):
    with engine.connect() as conn:
        o, d = _one(conn, key)
        row = _row(o, d, date.today())
    with engine.begin() as conn:
        n = PK.unpark(conn, row, user)
    return {"ok": True, "ended": n}


@router.get("/canceled")
def canceled_projects(user=Depends(require_capability(CAP))):
    """12/8 (owner): canceled projects drop off Setup's lists; the Canceled tab
    lists them (who, when, why) so they can be found and restored."""
    with engine.connect() as conn:
        return {"projects": PK.canceled(conn)}


def _one(conn, key):
    if key.startswith("opp:"):
        ids = [int(key[4:])]
    else:
        ids = [r[0] for r in conn.execute(text("SELECT id FROM opportunities WHERE project_qbo_id = :e"), {"e": key}).all()]
    if not ids and not key.startswith("opp:"):
        opps, d = _gather(conn, [], extra_eids=[key])
        if opps:
            return opps[0], d
    if not ids:
        raise HTTPException(status_code=404, detail="No won job with that key")
    opps, d = _gather(conn, ids)
    if not opps:
        raise HTTPException(status_code=404, detail="No won job with that key")
    return opps[0], d


@router.get("/job/{key}")
def job(key: str, user=Depends(require_capability(CAP))):
    with engine.connect() as conn:
        o, d = _one(conn, key)
        return PK.apply(conn, [_row(o, d, date.today())])[0]


@router.get("/job/{key}/estimates")
def job_estimates(key: str, user=Depends(require_capability(CAP))):
    """Every estimate on the project, one line each, with its PO comparison
    (estimates_list.py). Empty before the project is in QuickBooks."""
    from . import estimates_list as EL
    with engine.begin() as conn:     # begin: a PO read is cached on first use
        o, d = _one(conn, key)
        eid = o["project_qbo_id"]
        if not eid:
            return {"estimates": [], "po_files": [], "accepted_total": 0, "accepted_n": 0, "pending_total": 0, "pending_n": 0, "other_n": 0}
        opp_ids = [r[0] for r in conn.execute(text("SELECT id FROM opportunities WHERE project_qbo_id = :e"), {"e": eid}).all()]
        return EL.overview(conn, eid, opp_ids or [o["id"]], d.get("reviews", {}).get(str(eid), {}))


@router.get("/job/{key}/history")
def job_history(key: str, user=Depends(require_capability(CAP))):
    """Read-only job history (2026-11-24 owner): estimates + POs placed on Ashley's
    Job Schedule, the bi-weekly crew pay ledger and the invoices (history.py)."""
    from . import history as H
    with engine.begin() as conn:     # begin: a PO read is cached on first use
        o, d = _one(conn, key)
        eid = o["project_qbo_id"]
        if not eid:
            return {"empty": True}
        opp_ids = [r[0] for r in conn.execute(text("SELECT id FROM opportunities WHERE project_qbo_id = :e"), {"e": eid}).all()]
        return H.history(conn, eid, opp_ids or [o["id"]])


class PoLinkIn(BaseModel):
    document_id: Optional[int] = None     # the PO file for this estimate
    no_po: bool = False                   # this estimate has no PO of its own
    clear: bool = False                   # back to the automatic match


@router.post("/job/{key}/estimate/{estimate_qbo_id}/po")
def set_estimate_po(key: str, estimate_qbo_id: str, req: PoLinkIn, user=Depends(require_capability(CAP))):
    """Tie an estimate to its PO file by hand (2026-11-24 owner), or say it has
    no PO of its own, or go back to the automatic match."""
    from . import estimates_list as EL
    with engine.begin() as conn:
        o, d = _one(conn, key)
        eid = o["project_qbo_id"]
        if not eid:
            raise HTTPException(status_code=400, detail="The project isn't in QuickBooks yet")
        if req.clear:
            conn.execute(text("DELETE FROM project_estimate_po_link WHERE entity_id = :e AND estimate_qbo_id = :q"),
                         {"e": eid, "q": estimate_qbo_id})
        else:
            if not req.no_po:
                ok = conn.execute(text("""SELECT 1 FROM documents d WHERE d.id = :d AND d.folder = '5_purchase_orders'
                      AND ((d.entity_type = 'project' AND d.entity_id = :e) OR (d.entity_type = 'opportunity' AND d.entity_id IN
                           (SELECT CAST(id AS CHAR) COLLATE utf8mb4_unicode_ci FROM opportunities WHERE project_qbo_id = :e)))"""),
                                  {"d": req.document_id, "e": eid}).scalar()
                if not ok:
                    raise HTTPException(status_code=400, detail="Pick one of this job's PO files")
            conn.execute(text("""INSERT INTO project_estimate_po_link (entity_id, estimate_qbo_id, document_id, no_po, by_email)
                                 VALUES (:e, :q, :d, :n, :b) ON DUPLICATE KEY UPDATE document_id = VALUES(document_id),
                                 no_po = VALUES(no_po), by_email = VALUES(by_email)"""),
                         {"e": eid, "q": estimate_qbo_id, "d": None if req.no_po else req.document_id,
                          "n": 1 if req.no_po else 0, "b": user.get("email")})
        opp_ids = [r[0] for r in conn.execute(text("SELECT id FROM opportunities WHERE project_qbo_id = :e"), {"e": eid}).all()]
        out = EL.overview(conn, eid, opp_ids or [o["id"]], d.get("reviews", {}).get(str(eid), {}))
    record_audit(user, "setup.estimate_po", "project", eid, o["project_name"] or o["title"],
                 {"estimate": estimate_qbo_id, "document_id": req.document_id, "no_po": req.no_po, "clear": req.clear,
                  "entity_id": eid})
    return out


@router.get("/job/{key}/estimate-draft")
def estimate_draft(key: str, user=Depends(require_capability(CAP))):
    with engine.begin() as conn:     # begin: the PO read is cached on first use
        o, _ = _one(conn, key)
        out = EST.draft(conn, o["id"])
    if out is None:
        raise HTTPException(status_code=404, detail="Opportunity not found")
    return out


class StepMark(BaseModel):
    status: Optional[str] = None      # done | not_needed | confirmed; None clears the mark
    note: Optional[str] = None


@router.post("/job/{key}/step/{step}")
def mark_step(key: str, step: str, req: StepMark, user=Depends(require_capability(CAP))):
    if step not in STEP_KEYS:
        raise HTTPException(status_code=400, detail="Unknown step")
    if req.status is not None and req.status not in MARKS:
        raise HTTPException(status_code=400, detail="status must be done, not_needed or confirmed")
    with engine.begin() as conn:
        o, d = _one(conn, key)
        subject = o["key"]
        if req.status is None:
            conn.execute(text("DELETE FROM project_setup_steps WHERE subject IN (:s, :o) AND step_key = :k"),
                         {"s": subject, "o": f"opp:{o['id']}", "k": step})
        else:
            conn.execute(text("""
                INSERT INTO project_setup_steps (subject, step_key, status, note, by_user_id, by_email)
                VALUES (:s, :k, :st, :n, :u, :e)
                ON DUPLICATE KEY UPDATE status = VALUES(status), note = VALUES(note), by_user_id = VALUES(by_user_id),
                                        by_email = VALUES(by_email), at = CURRENT_TIMESTAMP"""),
                         {"s": subject, "k": step, "st": req.status, "n": (req.note or None),
                          "u": user.get("id"), "e": user.get("email")})
        if req.status and o["project_qbo_id"]:
            RV.resolve(conn, o["project_qbo_id"], step, user.get("email"), req.note)
            if step == "invoice_schedule":
                _confirm_estimates(conn, o["project_qbo_id"], user)
        o2, d2 = _one(conn, key)
        row = _row(o2, d2, date.today())
    record_audit(user, "setup.step", "project", o["project_qbo_id"] or f"opp:{o['id']}", o["project_name"] or o["title"],
                 {"step": step, "status": req.status, "note": req.note, "entity_id": o["project_qbo_id"]})
    return row


def _confirm_estimates(conn, eid, user):
    """Invoice schedule reviewed on Project Setup = every estimate on the job
    has been checked, so clear Billing's 'Needs review' on them (2026-11-16:
    Project Setup is where the office works; Billing's Confirm does one).
    Creates the billing header first for an estimate Billing hasn't seen yet."""
    try:
        from app.billing import routes as BR
        with conn.begin_nested():
            BR._ensure_estimate_billing(conn, str(eid), BR._default_crew_for_project(
                conn, str(eid), BR._project_meta(conn, str(eid)) or {}))
    except Exception:
        pass
    return conn.execute(text("""UPDATE project_estimate_billing SET confirmed = 1, confirmed_at = NOW(),
                                 confirmed_by_user_id = :u WHERE entity_id = :e AND confirmed = 0"""),
                        {"u": user.get("id"), "e": str(eid)}).rowcount


# ── Re-review, notes, date changes, first invoice, hints (2026-11-12) ────────
NOTE_REASONS = {
    "po": [("coming", "PO coming (expected date)"), ("no_po", "Customer doesn't issue POs (signed quote / email)"),
           ("verbal", "Verbal OK, PO to follow"), ("other", "Other")],
    "qbo_estimate": [("waiting_po", "Waiting on the PO"), ("waiting_numbers", "Waiting on final numbers / scope"),
                     ("in_progress", "Being entered now"), ("other", "Other")],
    "first_invoice": [("waiting_po", "Waiting on the PO"), ("terms", "Terms say invoice later (e.g. on start)"),
                      ("customer", "Customer asked to wait"), ("other", "Other")],
}


class ReviewIn(BaseModel):
    note: Optional[str] = None


@router.post("/job/{key}/review/{step}")
def review_done(key: str, step: str, req: ReviewIn, user=Depends(require_capability(CAP))):
    if step not in STEP_KEYS:
        raise HTTPException(status_code=400, detail="Unknown step")
    with engine.begin() as conn:
        o, _ = _one(conn, key)
        if not o["project_qbo_id"]:
            raise HTTPException(status_code=400, detail="Not a project yet")
        if step == "dates":
            left = conn.execute(text("SELECT COUNT(*) FROM schedule_date_changes WHERE entity_id = :e AND answered_at IS NULL"),
                                {"e": o["project_qbo_id"]}).scalar()
            if left:
                raise HTTPException(status_code=400, detail=f"Answer the {left} date change{'s' if left != 1 else ''} first (why it moved, change order?)")
        RV.resolve(conn, o["project_qbo_id"], step, user.get("email"), req.note)
        if step == "invoice_schedule":
            _confirm_estimates(conn, o["project_qbo_id"], user)
        o2, d2 = _one(conn, key)
        row = _row(o2, d2, date.today())
    record_audit(user, "setup.review", "project", o["project_qbo_id"], o["project_name"] or o["title"],
                 {"step": step, "note": req.note, "entity_id": o["project_qbo_id"]})
    return row


class NoteIn(BaseModel):
    step: str
    reason_code: Optional[str] = None
    note: Optional[str] = None
    expected_date: Optional[str] = None


@router.post("/job/{key}/note")
def add_note(key: str, req: NoteIn, user=Depends(require_capability(CAP))):
    """Why a step isn't done yet. Kept as a history; the office hears about it
    (bell, kind setup.note)."""
    if req.step not in NOTE_REASONS:
        raise HTTPException(status_code=400, detail="Notes are for the PO, estimate and first invoice steps")
    if not (req.reason_code or (req.note or "").strip()):
        raise HTTPException(status_code=400, detail="Pick a reason or write a note")
    with engine.begin() as conn:
        o, _ = _one(conn, key)
        conn.execute(text("""INSERT INTO project_setup_notes (subject, step_key, reason_code, note, expected_date, by_user_id, by_email)
                             VALUES (:s, :k, :r, :n, :x, :u, :e)"""),
                     {"s": o["key"], "k": req.step, "r": req.reason_code, "n": (req.note or "").strip() or None,
                      "x": req.expected_date or None, "u": user.get("id"), "e": user.get("email")})
        o2, d2 = _one(conn, key)
        row = _row(o2, d2, date.today())
    label = dict(NOTE_REASONS[req.step]).get(req.reason_code, "")
    what = {"po": "No PO yet", "qbo_estimate": "Estimate not done", "first_invoice": "First invoice not sent"}[req.step]
    body = "\n".join(x for x in (label, (req.note or "").strip(), f"Expected {req.expected_date}" if req.expected_date else None,
                                  f"By {user.get('email')}") if x)
    try:
        from app.help.notify import notify
        from app.help.watch import office_users
        notify([u for u in office_users() if u != user.get("id")], "setup.note", f"{what}: {o['project_name'] or o['title']}",
               body=body, link=f"#/setup?job={o['key']}", subject=o["project_qbo_id"] or o["key"],
               dedupe_key=f"setup.note:{o['key']}:{req.step}:{datetime.utcnow():%Y%m%d%H%M%S}")
    except Exception:
        pass
    record_audit(user, "setup.note", "project", o["project_qbo_id"] or o["key"], o["project_name"] or o["title"],
                 {"step": req.step, "reason": req.reason_code, "note": req.note, "expected": req.expected_date,
                  "entity_id": o["project_qbo_id"]})
    return row


def _catch_up_changes(conn, eid):
    """2026-12-02 (feedback #9): a date just moved shows its "why did it move?"
    form straight away. The change watcher runs at most once a minute (from the
    bell), so when this job has history it hasn't read yet, run it now."""
    try:
        mark = conn.execute(text("SELECT last_id FROM notification_watermark WHERE name = 'setup_history'")).scalar()
        newest = conn.execute(text("""SELECT MAX(h.id) FROM project_schedule_item_history h
            JOIN project_schedule_items s ON s.id = h.schedule_item_id JOIN projects p ON p.id = s.project_id
            JOIN qbo_customers qc ON qc.id = p.qbo_customer_id WHERE qc.qbo_id = :e"""), {"e": eid}).scalar()
        if mark is not None and newest and int(newest) > int(mark):
            conn.rollback()
            from app.help import watch
            watch.run(force=True)
    except Exception:
        pass


@router.get("/job/{key}/dates")
def job_dates(key: str, user=Depends(require_capability(CAP))):
    with engine.connect() as conn:
        o, _ = _one(conn, key)
        if o["project_qbo_id"]:
            _catch_up_changes(conn, o["project_qbo_id"])
    with engine.connect() as conn:
        o, _ = _one(conn, key)
        if not o["project_qbo_id"]:
            return {"changes": [], "lines": [], "reasons": RV.REASONS}
        lines = [{k: (str(v) if isinstance(v, (date, datetime)) else v) for k, v in dict(r).items()} for r in conn.execute(text("""
            SELECT s.id, s.sort_order, s.status, s.start_date, s.end_date, COALESCE(s.overage_days, 0) AS overage_days,
                   DATE_ADD(s.end_date, INTERVAL COALESCE(s.overage_days, 0) DAY) AS last_day, s.non_working
            FROM project_schedule_items s JOIN projects p ON p.id = s.project_id
            JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
            WHERE qc.qbo_id = :e AND s.status <> 'canceled' ORDER BY s.start_date IS NULL, s.start_date, s.id"""),
            {"e": o["project_qbo_id"]}).mappings()]
        return {"changes": RV.date_changes(conn, o["project_qbo_id"]), "lines": lines, "reasons": RV.REASONS,
                "target_start": str(o["target_start_date"]) if o["target_start_date"] else None,
                "target_end": str(o["target_end_date"]) if o["target_end_date"] else None,
                "labor_days": float(o["labor_days"] or 0) or None, "travel_days": float(o["travel_days"] or 0) or None}


class AnswerIn(BaseModel):
    reason_code: str
    co_needed: Optional[str] = None
    note: Optional[str] = None


@router.post("/date-change/{cid}")
def answer_date_change(cid: int, req: AnswerIn, user=Depends(require_capability(CAP))):
    if req.reason_code not in dict(RV.REASONS):
        raise HTTPException(status_code=400, detail="Pick why the dates moved")
    if req.co_needed is not None and req.co_needed not in RV.CO_ANSWERS:
        raise HTTPException(status_code=400, detail="Change order: yes, no or sent")
    if req.reason_code == "other" and not (req.note or "").strip():
        raise HTTPException(status_code=400, detail="Say what happened (Other)")
    with engine.begin() as conn:
        e = RV.answer_change(conn, cid, req.reason_code, req.co_needed, req.note, user.get("email"))
    if not e:
        raise HTTPException(status_code=404, detail="Date change not found")
    record_audit(user, "setup.date_answer", "project", e, None,
                 {"change": cid, "reason": req.reason_code, "co_needed": req.co_needed, "note": req.note, "entity_id": e})
    return {"ok": True, "entity_id": e}


class AnswerManyIn(AnswerIn):
    ids: List[int]


@router.post("/job/{key}/date-changes/answer")
def answer_date_changes(key: str, req: AnswerManyIn, user=Depends(require_capability(CAP))):
    """2026-12-03 (feedback #16): answer several date changes the same way at once."""
    if req.reason_code not in dict(RV.REASONS):
        raise HTTPException(status_code=400, detail="Pick why the dates moved")
    if req.co_needed is not None and req.co_needed not in RV.CO_ANSWERS:
        raise HTTPException(status_code=400, detail="Change order: yes, no or sent")
    if req.reason_code == "other" and not (req.note or "").strip():
        raise HTTPException(status_code=400, detail="Say what happened (Other)")
    if not req.ids:
        raise HTTPException(status_code=400, detail="Pick at least one date change")
    with engine.connect() as conn:
        o, _ = _one(conn, key)
    e = o["project_qbo_id"]
    if not e:
        raise HTTPException(status_code=404, detail="No project for this job yet")
    with engine.begin() as conn:
        done = RV.answer_changes(conn, e, req.ids, req.reason_code, req.co_needed, req.note, user.get("email"))
    if not done:
        raise HTTPException(status_code=404, detail="Those date changes are already answered")
    record_audit(user, "setup.date_answer_many", "project", e, o.get("project_name"),
                 {"changes": done, "reason": req.reason_code, "co_needed": req.co_needed, "note": req.note, "entity_id": e})
    return {"ok": True, "entity_id": e, "answered": done}


@router.get("/job/{key}/first-invoice")
def first_invoice(key: str, user=Depends(require_capability(CAP))):
    """The first invoice: from QuickBooks once sent (number, dates, terms,
    amount, % of contract, status), and the first row of the invoice schedule,
    whose dates (sent / due / expected paid) feed Billing and Cash Flow."""
    with engine.connect() as conn:
        o, _ = _one(conn, key)
        e = o["project_qbo_id"]
        if not e:
            return {"invoice": None, "milestone": None}
        inv = conn.execute(text("""
            SELECT t.qbo_id, t.doc_number, t.txn_date, t.due_date, t.total_amt, t.balance_amt,
                   JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.SalesTermRef.name')) AS terms,
                   JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.EmailStatus')) AS email_status,
                   (SELECT JSON_UNQUOTE(JSON_EXTRACT(lt.value, '$.TxnId')) FROM JSON_TABLE(t.raw_json, '$.LinkedTxn[*]'
                      COLUMNS (value JSON PATH '$')) lt WHERE JSON_UNQUOTE(JSON_EXTRACT(lt.value, '$.TxnType')) = 'Estimate' LIMIT 1) AS est_id
            FROM qbo_transactions t WHERE t.entity_type = 'Invoice' AND t.customer_qbo_id = :e
            ORDER BY t.txn_date, t.id LIMIT 1"""), {"e": e}).mappings().first()
        per_est = FI.by_project(conn, [e], detail=True).get(str(e), [])
        contract = sum(x["total"] for x in per_est)
        est_no = None
        if inv and inv["est_id"]:
            est_no = conn.execute(text("SELECT doc_number FROM qbo_transactions WHERE entity_type = 'Estimate' AND qbo_id = :q LIMIT 1"),
                                  {"q": inv["est_id"]}).scalar()
        ms = conn.execute(text("""
            SELECT m.id, m.label, m.pct, m.amount, m.invoice_date, m.due_date, m.expected_paid_date, m.status,
                   m.qbo_invoice_id, s.terms_note, s.net_days, s.estimate_doc_number
            FROM project_invoice_milestones m JOIN project_invoice_schedules s ON s.id = m.schedule_id
            WHERE s.entity_id = :e ORDER BY (m.qbo_invoice_id = :q) DESC, m.invoice_date IS NULL, m.invoice_date, m.seq LIMIT 1"""),
            {"e": e, "q": inv["qbo_id"] if inv else "-"}).mappings().first()
    iso = lambda v: str(v) if v else None  # noqa: E731
    out = {"contract": round(contract, 2), "invoice": None, "milestone": None, "estimates": per_est}
    if inv:
        amt, bal = float(inv["total_amt"] or 0), float(inv["balance_amt"] or 0)
        out["invoice"] = {"qbo_id": inv["qbo_id"], "doc_number": inv["doc_number"], "date": iso(inv["txn_date"]),
                          "due": iso(inv["due_date"]), "amount": amt, "balance": bal, "terms": inv["terms"],
                          "pct": round(100 * amt / contract, 1) if contract else None, "estimate": est_no,
                          "status": "Paid" if bal <= 0.01 else ("Partly paid" if bal < amt - 0.01 else "Open (sent)"),
                          "emailed": inv["email_status"] == "EmailSent"}
    if ms:
        out["milestone"] = {"id": ms["id"], "label": ms["label"], "pct": float(ms["pct"]) if ms["pct"] is not None else None,
                            "amount": float(ms["amount"] or 0), "invoice_date": iso(ms["invoice_date"]), "due_date": iso(ms["due_date"]),
                            "expected_paid_date": iso(ms["expected_paid_date"]), "status": ms["status"],
                            "is_invoice": bool(ms["qbo_invoice_id"]), "terms": ms["terms_note"], "net_days": ms["net_days"],
                            "estimate": ms["estimate_doc_number"]}
    # 2026-12-03 (feedback #8): when QuickBooks was last read, so an invoice sent
    # since then is explained (and "Sync now" pulls it)
    with engine.connect() as conn:
        last = conn.execute(text("""SELECT finished_at, success, triggered_by FROM qbo_sync_runs
                                    WHERE sync_type = 'transactions' AND finished_at IS NOT NULL
                                    ORDER BY id DESC LIMIT 1""")).mappings().first()
        ok = conn.execute(text("""SELECT MAX(finished_at) FROM qbo_sync_runs
                                  WHERE sync_type = 'transactions' AND success = 1""")).scalar()
    out["qbo_synced"] = {"at": iso(ok), "last_failed": bool(last and not last["success"]),
                         "last_try": iso(last["finished_at"]) if last else None}
    return out


class FirstInvoiceNeed(BaseModel):
    need: Optional[str] = None      # needed | not_needed | None (back to the app's default)
    note: Optional[str] = None


@router.post("/job/{key}/first-invoice/{estimate_qbo_id}/need")
def set_first_invoice_need(key: str, estimate_qbo_id: str, req: FirstInvoiceNeed, user=Depends(require_capability(CAP))):
    """Does this estimate need a first invoice? Set it, or clear back to the default."""
    if req.need not in (None, "needed", "not_needed"):
        raise HTTPException(400, "need must be needed, not_needed or empty")
    with engine.begin() as conn:
        o, _ = _one(conn, key)
        e = o["project_qbo_id"]
        if not e:
            raise HTTPException(400, "The project isn't in QuickBooks yet")
        if req.need is None:
            conn.execute(text("DELETE FROM project_estimate_first_invoice WHERE entity_id = :e AND estimate_qbo_id = :q"),
                         {"e": e, "q": estimate_qbo_id})
        else:
            conn.execute(text("""INSERT INTO project_estimate_first_invoice (entity_id, estimate_qbo_id, need, note, by_email)
                                 VALUES (:e, :q, :n, :t, :u) ON DUPLICATE KEY UPDATE need = VALUES(need), note = VALUES(note),
                                 by_email = VALUES(by_email)"""),
                         {"e": e, "q": estimate_qbo_id, "n": req.need, "t": (req.note or "").strip()[:500] or None, "u": user.get("email")})
        o2, d2 = _one(conn, key)
        row = _row(o2, d2, date.today())
    record_audit(user, "setup.first_invoice_need", "project", e, o["project_name"] or o["title"],
                 {"estimate_qbo_id": estimate_qbo_id, "need": req.need, "note": req.note})
    return row


HINT_WORDS = {
    "wire": ["wire", "wiring", "cable", "electrical", "electric"],
    "travel": ["travel", "per diem", "perdiem", "lodging", "hotel", "mileage", "airfare", "flight"],
    "equipment": ["lift", "forklift", "fork lift", "scissor", "boom", "telehandler", "rental", "equipment", "pallet jack", "manlift"],
}


@router.get("/job/{key}/hints")
def detail_hints(key: str, user=Depends(require_capability(CAP))):
    """Wire / travel / equipment words in the PO (as read) and the project's
    estimate lines, with the sentence around each, to help fill the details."""
    import re
    with engine.begin() as conn:
        o, _ = _one(conn, key)
        texts = []
        if o["id"]:
            try:
                dr = EST.draft(conn, o["id"]) or {}
                if (dr.get("po") or {}).get("snippet"):
                    texts.append(("PO", dr["po"]["snippet"]))
            except Exception:
                pass
        if o["project_qbo_id"]:
            for (raw,) in conn.execute(text("""SELECT raw_json FROM qbo_transactions WHERE entity_type = 'Estimate'
                                               AND customer_qbo_id = :e"""), {"e": o["project_qbo_id"]}).all():
                import json as _j
                d = raw if isinstance(raw, dict) else _j.loads(raw or "{}")
                for ln in d.get("Line") or []:
                    desc = ln.get("Description") or (ln.get("SalesItemLineDetail") or {}).get("ItemRef", {}).get("name")
                    if desc:
                        texts.append((f"Estimate #{d.get('DocNumber') or ''}".strip(), desc))
    out = {k: [] for k in HINT_WORDS}
    seen = set()
    for src, t in texts:
        for kind, words in HINT_WORDS.items():
            for w in words:
                for m in re.finditer(r"\b" + re.escape(w) + r"\b", t, re.I):
                    a, b = max(0, m.start() - 60), min(len(t), m.end() + 60)
                    ctx = " ".join(t[a:b].split())
                    sig = (kind, ctx[:80])
                    if sig in seen:
                        continue
                    seen.add(sig)
                    out[kind].append({"word": w, "source": src, "text": ("…" if a else "") + ctx + ("…" if b < len(t) else "")})
    return {k: v[:6] for k, v in out.items()}


# ── Comments on the project and on each step (2026-11-15) ────────────────────
class CommentIn(BaseModel):
    step_key: Optional[str] = None    # None = on the project itself
    body: str
    notify: bool = False


def _comments(conn, o, step=None, all_steps=False):
    subj = list(dict.fromkeys(_comment_subjects(o)))
    where = "" if all_steps else ("AND step_key = :k" if step else "AND step_key IS NULL")
    rows = conn.execute(text(f"""SELECT id, step_key, body, by_email, created_at FROM project_comments
                                 WHERE subject IN :s {where} ORDER BY created_at DESC, id DESC LIMIT 300""")
                        .bindparams(bindparam("s", expanding=True)), {"s": subj, "k": step}).mappings().all()
    return [{"id": r["id"], "step_key": r["step_key"], "body": r["body"], "by": r["by_email"],
             "at": str(r["created_at"])} for r in rows]


@router.get("/job/{key}/comments")
def list_comments(key: str, step: Optional[str] = None, all: int = 0, user=Depends(require_capability(CAP))):
    """The project's comments (step omitted), one step's (step=po), or every
    comment on the job (all=1)."""
    if step and step not in STEP_KEYS:
        raise HTTPException(status_code=400, detail="Unknown step")
    with engine.connect() as conn:
        o, _ = _one(conn, key)
        return {"comments": _comments(conn, o, step, bool(all)),
                "labels": {k: l for k, _s, l, _h in STEPS}}


@router.post("/job/{key}/comments")
def add_comment(key: str, req: CommentIn, user=Depends(require_capability(CAP))):
    body = (req.body or "").strip()
    if not body:
        raise HTTPException(status_code=400, detail="Write a comment first")
    if req.step_key and req.step_key not in STEP_KEYS:
        raise HTTPException(status_code=400, detail="Unknown step")
    with engine.begin() as conn:
        o, _ = _one(conn, key)
        conn.execute(text("""INSERT INTO project_comments (subject, step_key, body, by_user_id, by_email)
                             VALUES (:s, :k, :b, :u, :e)"""),
                     {"s": o["key"], "k": req.step_key or None, "b": body[:5000], "u": user.get("id"), "e": user.get("email")})
        out = _comments(conn, o, req.step_key)
    name = o["project_name"] or o["title"]
    where = next((l for k, _s, l, _h in STEPS if k == req.step_key), None) if req.step_key else None
    if req.notify:
        try:
            from app.help.notify import notify
            from app.help.watch import office_users
            notify([u for u in office_users() if u != user.get("id")], "setup.note",
                   f"Comment on {name}" + (f" ({where})" if where else ""),
                   body=f"{body[:600]}\nBy {user.get('email')}", link=f"#/setup?job={o['key']}",
                   subject=o["project_qbo_id"] or o["key"],
                   dedupe_key=f"setup.comment:{o['key']}:{datetime.utcnow():%Y%m%d%H%M%S%f}")
        except Exception:
            pass
    record_audit(user, "setup.comment", "project", o["project_qbo_id"] or o["key"], name,
                 {"step": req.step_key, "body": body[:500], "notify": req.notify, "entity_id": o["project_qbo_id"]})
    return {"comments": out}


# 2026-12-03 (feedback #17): one estimate, line by line, for the right-hand panel
# that opens from an estimate in Start and end dates / Estimates. Read straight
# from the synced QuickBooks estimate: its sections (groups) with their lines,
# loose lines and notes, in QuickBooks order.
@router.get("/estimate/{qbo_id}/layout")
def estimate_layout(qbo_id: str, user=Depends(require_capability(CAP))):
    import json as _json
    with engine.connect() as conn:
        t = conn.execute(text("""
            SELECT t.id, t.qbo_id, t.doc_number, t.txn_date, t.total_amt, t.customer_qbo_id, t.raw_json,
                   qc.display_name AS project
            FROM qbo_transactions t LEFT JOIN qbo_customers qc ON qc.qbo_id = t.customer_qbo_id
            WHERE t.entity_type = 'Estimate' AND t.qbo_id = :q ORDER BY t.id DESC LIMIT 1"""), {"q": qbo_id}).mappings().first()
        if not t:
            raise HTTPException(status_code=404, detail="Estimate not found")
        rows = conn.execute(text("""
            SELECT line_num, line_key, parent_line_key, line_level, detail_type, description, group_item_name,
                   item_name, qty, unit_price, amount, cost_amount
            FROM qbo_sales_transaction_lines WHERE transaction_id = :t
            ORDER BY line_num IS NULL, line_num, id"""), {"t": t["id"]}).mappings().all()
    try:
        raw = _json.loads(t["raw_json"]) if isinstance(t["raw_json"], str) else (t["raw_json"] or {})
    except ValueError:
        raw = {}
    num = lambda v: float(v) if v is not None else None
    kids = {}
    for r in rows:
        if r["line_level"] == "child":
            kids.setdefault(str(r["parent_line_key"]), []).append(r)
    out, subtotal = [], None
    # Our cost per line (QuickBooks line cost = what OPI expects to pay, e.g. the
    # crew offer) next to the customer price. Ashley feedback #41, 2026-12-08.
    cost_total, priced_with_cost, priced_total = 0.0, 0.0, 0.0

    def _cost(r):
        nonlocal cost_total, priced_with_cost, priced_total
        c = num(r["cost_amount"])
        a = num(r["amount"]) or 0
        priced_total += a
        if c is not None:
            cost_total += c
            priced_with_cost += a
        return c
    for r in rows:
        if r["line_level"] == "child":
            continue
        dt = r["detail_type"]
        if dt == "SubTotalLineDetail":
            subtotal = num(r["amount"])
            continue
        if dt == "GroupLineDetail":
            lines = [{"item": k["item_name"], "description": k["description"], "qty": num(k["qty"]),
                      "rate": num(k["unit_price"]), "amount": num(k["amount"]) or 0, "cost": _cost(k)}
                     for k in kids.get(str(r["line_key"]), [])]
            kc = [l["cost"] for l in lines if l["cost"] is not None]
            out.append({"kind": "group", "name": r["group_item_name"] or "Section", "description": r["description"],
                        "qty": num(r["qty"]), "amount": num(r["amount"]) or 0,
                        "cost": round(sum(kc), 2) if kc else None, "lines": lines})
        elif dt == "DescriptionOnly":
            if (r["description"] or "").strip():
                out.append({"kind": "note", "description": r["description"]})
        else:
            out.append({"kind": "line", "item": r["item_name"], "description": r["description"], "qty": num(r["qty"]),
                        "rate": num(r["unit_price"]), "amount": num(r["amount"]) or 0, "cost": _cost(r)})
    tax = (raw.get("TxnTaxDetail") or {}).get("TotalTax")
    return {
        "qbo_id": t["qbo_id"], "doc": t["doc_number"], "project": t["project"], "project_qbo_id": t["customer_qbo_id"],
        "date": str(t["txn_date"]) if t["txn_date"] else None, "total": num(t["total_amt"]) or 0,
        "status": raw.get("TxnStatus") or "", "accepted_date": raw.get("AcceptedDate"), "accepted_by": raw.get("AcceptedBy"),
        "expires": raw.get("ExpirationDate"), "po": next((f.get("StringValue") for f in raw.get("CustomField") or []
                                                          if "po" in str(f.get("Name") or "").lower() and f.get("StringValue")), None),
        "memo": (raw.get("CustomerMemo") or {}).get("value"), "subtotal": subtotal, "tax": num(tax) if tax else None,
        "sections": out,
        # Cost only counts lines that carry a QuickBooks cost; "cost_coverage"
        # is the share of the price those lines make up, so a partial cost
        # never reads as a fat profit.
        "cost_total": round(cost_total, 2) if priced_with_cost or cost_total else None,
        "est_profit": round(priced_with_cost - cost_total, 2) if priced_with_cost else None,
        "cost_coverage": round(priced_with_cost / priced_total, 4) if priced_total else None,
    }


class PassThroughIn(BaseModel):
    on: bool


@router.post("/job/{key}/estimate/{estimate_qbo_id}/pass-through")
def set_pass_through(key: str, estimate_qbo_id: str, req: PassThroughIn, user=Depends(require_capability(CAP))):
    """Mark an accepted estimate pass-through, or clear it (2026-12-04, owner
    feedback #38). See billing/passthrough.py for what the mark changes."""
    from . import estimates_list as EL
    from app.billing import passthrough as PT
    with engine.begin() as conn:
        o, d = _one(conn, key)
        eid = o["project_qbo_id"]
        if not eid:
            raise HTTPException(status_code=400, detail="The project isn't in QuickBooks yet")
        res = PT.set_mark(conn, eid, estimate_qbo_id, req.on, user.get("email"))
        if res is None:
            raise HTTPException(status_code=404, detail="That estimate isn't on this project")
        opp_ids = [r[0] for r in conn.execute(text("SELECT id FROM opportunities WHERE project_qbo_id = :e"), {"e": eid}).all()]
        out = EL.overview(conn, eid, opp_ids or [o["id"]], d.get("reviews", {}).get(str(eid), {}))
    record_audit(user, "setup.pass_through", "project", eid, o["project_name"] or o["title"],
                 {"estimate": estimate_qbo_id, "doc": res["doc"], "on": req.on,
                  "planned_expense_rows_dropped": res["dropped_expense_rows"], "entity_id": eid})
    try:
        from app.cashflow import schedule_forecast as SF
        SF.touch_dirty()
    except Exception:
        pass
    return out
