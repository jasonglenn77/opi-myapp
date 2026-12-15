"""PM start-up steps (owner, 2026-12-14): the order a PM gets a job ready, then
the daily loop while it runs. Shown at the top of the job's working page
(#/pm/project/<id>) and summed up on the Projects dashboard ("Start-up 5 of 8",
"Running", a red chip when a step is late).

The owner's order, after Ashley assigns a PM in Project Setup:

  1 assigned      the PM is on the job and was told (bell; email too once the
                  app can send mail, through help/notify.py and the mailer)
  2 customer_call the customer kickoff call is scheduled (date/time) and the
                  Customer Kickoff Checklist filled (its call date entered)
  3 review        the PM reviewed the whole job: schedule dates, estimated dates,
                  crew company, BOM, financials (five ticks, each opens where it's shown)
  4 crew_lead     every crew line has a lead, or "not known yet"
  5 workdays      crew work days checked on the calendar (Work days tab)
  6 crew_call     the crew kickoff call is scheduled (date/time), or held
  7 forms         the crew forms set for the right days (Forms tab)
  8 ready         "Ready to start": the PM confirms 1-7 (an item can be "not
                  needed" with a note saying why)

Done-ness comes from the job's own data where it exists (the kickoff checklists'
call dates, the crew leads on the schedule, the PM's Management setup), else from
what was ticked here (pm_startup_steps, migration 0166) with who and when. The
office or an exec can tick on a PM's behalf (open access); it shows who did.
Ticking both "work days" and "forms" also confirms the PM's Management setup
(project_pm_status.setup_done_at, the same as the Work days tab's button), which
is what starts the crew Daily Update reminders.

After "Ready to start" (or for a job that was already on site before these
steps were tracked) the page shows the running loop: Daily Updates from the crew
(last one, missed days), last customer contact, flags raised to the office,
receipts logged.

  GET  /api/pm/project/{e}/startup   the steps, with who/when and the facts behind them
  POST /api/pm/project/{e}/startup   {key, state: done|not_needed|scheduled|open, scheduled_at?, note?}

summaries(conn, eids) feeds the dashboard rows (dashboard.py "su") and the All
projects list (portfolio.py "su"). assignment_alerts() sends the "new job for
you" bell when a PM is put on a job (called from pm/reminders.run, which the
bell's change watcher runs).
"""
from collections import defaultdict
from datetime import date, datetime, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app.audit import record_audit
from app.auth import require_capability
from app.db import engine
from app.permissions import PAGE_PM_PORTAL

router = APIRouter(prefix="/api/pm", tags=["pm-startup"])

# Jobs already on site before the start-up steps were tracked run as "Running"
# (not "start-up late"). Set to the deploy date.
STARTUP_FROM = date(2026, 12, 15)
ALERT_KIND = "pm.assigned"
WATERMARK = "pm_assigned"

STEPS = [
    {"key": "assigned", "label": "Assigned to you", "who": "office",
     "hint": "The office sets the PM in Project Setup. The PM gets a bell alert right away (and an email once the app can send mail)."},
    {"key": "customer_call", "label": "Customer kickoff call scheduled, kickoff sheet filled",
     "hint": "Contact the customer to set up the kickoff call, then fill in the Customer Kickoff Checklist on the call (enter the call date on it)."},
    {"key": "review", "label": "Project reviewed",
     "hint": "Go through the whole job before the calls: tick each part once you've looked at it."},
    {"key": "crew_lead", "label": "Crew lead assigned",
     "hint": "Pick the crew lead on each crew line if you know it. If not yet, mark it \"not known yet\"."},
    {"key": "workdays", "label": "Crew working days checked on the calendar",
     "hint": "Open Work days: which days each crew works, weekends, days off."},
    {"key": "crew_call", "label": "Crew kickoff call scheduled",
     "hint": "Set up the call with the crew boss, then fill in the Crew Kickoff Checklist on the call."},
    {"key": "forms", "label": "Crew forms set for the right days",
     "hint": "Open Forms: which forms the crew fills in, and on which days (Daily Update, JHA, truck unloading...)."},
    {"key": "ready", "label": "Ready to start",
     "hint": "Confirm everything above is done. Anything not needed must say why."},
]
STEP_BY_KEY = {s["key"]: s for s in STEPS}
REVIEW = [
    ("review_dates", "Schedule dates", "schedule"),
    ("review_est", "Estimated dates (per estimate)", "money"),
    ("review_crew", "Crew company", "crew"),
    ("review_bom", "BOM (Bill of Materials) and drawings", "documents:3_bill_of_materials"),
    ("review_money", "Financials: contract, billing, budget", "money"),
]
REVIEW_KEYS = [k for k, _, _ in REVIEW]
# what POST accepts per key
ALLOWED = {
    "customer_call": ("scheduled", "not_needed", "open"),
    "crew_call": ("scheduled", "not_needed", "open"),
    "crew_lead": ("not_needed", "open"),
    "workdays": ("done", "not_needed", "open"),
    "forms": ("done", "not_needed", "open"),
    "ready": ("done", "open"),
    "review": ("not_needed", "open"),
    **{k: ("done", "not_needed", "open") for k in REVIEW_KEYS},
}
# project_comms kinds that are contact with the customer
CUSTOMER_KINDS = ("kickoff_schedule", "customer_kickoff", "start_confirm", "day1", "daily", "completion", "client_thread")


def _x(sql, *names):
    t = text(sql)
    for n in names:
        t = t.bindparams(bindparam(n, expanding=True))
    return t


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


def _s(v):
    return str(v) if v else None


# ── facts for many jobs ─────────────────────────────────────────────────────
def _facts(conn, eids):
    from app.pm import lifecycle as L
    from app.pm.workdays import pm_status
    eids = [str(e) for e in eids]
    meta = L._meta(conn, eids)
    f = {e: {"pms": [], "assigned_at": None, "assigned_by": None, "held": {}, "answers": defaultdict(int),
             "kick_docs": [], "crews": 0, "lead_tbd": 0, "rows": {}, "pm": {}} for e in eids}
    for r in conn.execute(_x("""
        SELECT qc.qbo_id AS e, spm.project_manager_id AS pm_id,
               (SELECT MIN(o.created_at) FROM project_schedule_item_project_managers o
                JOIN project_schedule_items os ON os.id = o.schedule_item_id
                WHERE os.project_id = p.id AND o.project_manager_id = spm.project_manager_id) AS at,
               TRIM(CONCAT(COALESCE(m.first_name, ''), ' ', COALESCE(m.last_name, ''))) AS name,
               MAX(spm.is_primary) AS prim,
               SUBSTRING_INDEX(GROUP_CONCAT(spm.assigned_by_user_id ORDER BY spm.id), ',', 1) AS by_uid
        FROM qbo_customers qc JOIN projects p ON p.qbo_customer_id = qc.id
        JOIN project_schedule_items psi ON psi.project_id = p.id AND COALESCE(psi.status, '') <> 'canceled'
        JOIN project_schedule_item_project_managers spm ON spm.schedule_item_id = psi.id AND spm.unassigned_at IS NULL
        JOIN project_managers m ON m.id = spm.project_manager_id
        WHERE qc.qbo_id IN :e
        GROUP BY qc.qbo_id, p.id, spm.project_manager_id, m.first_name, m.last_name
        ORDER BY prim DESC, at""", "e"), {"e": eids}).mappings():
        x = f[str(r["e"])]
        x["pms"].append({"pm_id": r["pm_id"], "name": r["name"], "at": r["at"], "by_uid": r["by_uid"]})
        if x["assigned_at"] is None or (r["at"] and r["at"] < x["assigned_at"]):
            x["assigned_at"], x["assigned_by"] = r["at"], r["by_uid"]
    for r in conn.execute(_x("""
        SELECT entity_id, form_key, field_key, value FROM project_kickoff_responses
        WHERE entity_id IN :e AND form_key IN ('customer', 'crew', 'shared')""", "e"), {"e": eids}).mappings():
        x = f[str(r["entity_id"])]
        if r["field_key"] == "_held_date":
            x["held"][r["form_key"]] = _d(r["value"])
        elif (r["value"] or "").strip() and not r["field_key"].endswith("__note"):
            x["answers"][r["form_key"]] += 1
    for e, d in conn.execute(_x("""
        SELECT entity_id, DATE(COALESCE(drive_modified, created_at)) FROM documents
        WHERE entity_type = 'project' AND entity_id IN :e AND drive_removed_at IS NULL
          AND folder = '6_project_management/1_kickoff'""", "e"), {"e": eids}).all():
        if d:
            f[str(e)]["kick_docs"].append(_d(d))
    for r in conn.execute(_x("""
        SELECT qc.qbo_id AS e, COUNT(*) AS n,
               SUM(swc.lead_crew_id IS NULL AND (swc.company_id IS NOT NULL OR wc.parent_id IS NULL)) AS tbd
        FROM project_schedule_item_work_crews swc
        JOIN project_schedule_items psi ON psi.id = swc.schedule_item_id AND COALESCE(psi.status, '') <> 'canceled'
        JOIN projects p ON p.id = psi.project_id JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
        LEFT JOIN work_crews wc ON wc.id = swc.work_crew_id
        WHERE swc.unassigned_at IS NULL AND qc.qbo_id IN :e GROUP BY qc.qbo_id""", "e"), {"e": eids}).mappings():
        f[str(r["e"])]["crews"] = int(r["n"] or 0)
        f[str(r["e"])]["lead_tbd"] = int(r["tbd"] or 0)
    try:
        for r in conn.execute(_x("""SELECT entity_id, step_key, state, scheduled_at, note, by_user_id, by_name, at
                                    FROM pm_startup_steps WHERE entity_id IN :e""", "e"), {"e": eids}).mappings():
            f[str(r["entity_id"])]["rows"][r["step_key"]] = dict(r)
    except Exception:          # before migration 0166: nothing ticked yet
        conn.rollback()
    pst = pm_status(conn, eids)
    for e in eids:
        f[e]["pm"] = pst.get(e) or {}
    return meta, f


def _held(x, form):
    d = x["held"].get(form)
    if not d and form == "customer" and x["kick_docs"]:
        d = min(x["kick_docs"])
    return d


def _row_state(x, key):
    r = x["rows"].get(key)
    return (r or {}).get("state")


def _evaluate(m, x, today):
    """The 8 steps' states for one job: [{key, state, how, at, by, note, due, late}]."""
    rows = x["rows"]
    out = {}

    def put(key, state, how=None, at=None, by=None, note=None, **kw):
        out[key] = {"key": key, "state": state, "how": how, "at": _s(at), "by": by, "note": note, **kw}

    def ticked(key):
        r = rows.get(key)
        return r and r["state"] in ("done", "not_needed")

    def from_row(key, how_done="Ticked"):
        r = rows[key]
        return dict(how=("Not needed" if r["state"] == "not_needed" else how_done), at=r["at"], by=r["by_name"], note=r["note"])

    # 1 assigned
    if x["pms"]:
        put("assigned", "done", "PM: " + ", ".join(p["name"] for p in x["pms"]), at=x["assigned_at"])
    else:
        put("assigned", "open", "No PM on the job yet (set in Project Setup)")
    # 2 customer call
    held = _held(x, "customer")
    r = rows.get("customer_call")
    sched = r["scheduled_at"] if r and r["state"] == "scheduled" else None
    if r and r["state"] == "not_needed":
        put("customer_call", "not_needed", **from_row("customer_call"), scheduled_at=None, held=_s(held))
    elif held:
        how = f"Call held {held:%m/%d/%y}" + (", checklist filled" if x["answers"].get("customer") or x["answers"].get("shared")
                                               else ", kickoff files in the job's folder")
        put("customer_call", "done", how, at=held, by=(r or {}).get("by_name"), scheduled_at=_s(sched), held=_s(held))
    elif sched:
        put("customer_call", "partial", f"Call set for {sched:%m/%d/%y %I:%M %p}".replace(" 0", " "), at=r["at"],
            by=r["by_name"], note=r["note"], scheduled_at=_s(sched), held=None)
    else:
        put("customer_call", "open", "Not scheduled yet", scheduled_at=None, held=None)
    # 3 review (five ticks)
    items = []
    for k, label, link in REVIEW:
        rr = rows.get(k)
        items.append({"key": k, "label": label, "link": link,
                      "state": rr["state"] if rr and rr["state"] in ("done", "not_needed") else "open",
                      "at": _s((rr or {}).get("at")), "by": (rr or {}).get("by_name"), "note": (rr or {}).get("note")})
    n_rev = sum(1 for i in items if i["state"] != "open")
    if _row_state(x, "review") == "not_needed":
        put("review", "not_needed", **from_row("review"), items=items, rev_n=n_rev, rev_of=len(items))
    elif n_rev == len(items):
        last = max(items, key=lambda i: i["at"] or "")
        put("review", "done", "All five parts reviewed", at=last["at"], by=last["by"], items=items, rev_n=n_rev, rev_of=len(items))
    else:
        put("review", "partial" if n_rev else "open", f"{n_rev} of {len(items)} reviewed", items=items, rev_n=n_rev, rev_of=len(items))
    # 4 crew lead
    if x["crews"] and not x["lead_tbd"]:
        put("crew_lead", "done", "Every crew line has a lead")
    elif ticked("crew_lead"):
        put("crew_lead", "not_needed", **{**from_row("crew_lead"), "how": "Not known yet"})
    elif not x["crews"]:
        put("crew_lead", "open", "No crew company on the job yet (the office assigns it in Project Setup)")
    else:
        put("crew_lead", "open", f"{x['lead_tbd']} crew line{'s' if x['lead_tbd'] != 1 else ''} with no lead")
    # 5 work days / 7 forms: ticked here, or the PM's Management setup (ticks both)
    sd = (x["pm"] or {}).get("setup_done_at")
    for k in ("workdays", "forms"):
        if ticked(k):
            put(k, rows[k]["state"], **from_row(k, "Checked"))
        elif sd:
            put(k, "done", "Management setup confirmed", at=sd, by=(x["pm"] or {}).get("setup_done_by"))
        else:
            put(k, "open", "Not checked yet")
    # 6 crew call
    held_c = _held(x, "crew")
    r = rows.get("crew_call")
    sched = r["scheduled_at"] if r and r["state"] == "scheduled" else None
    if r and r["state"] == "not_needed":
        put("crew_call", "not_needed", **from_row("crew_call"), scheduled_at=None, held=_s(held_c))
    elif held_c:
        put("crew_call", "done", f"Call held {held_c:%m/%d/%y}, checklist filled", at=held_c, by=(r or {}).get("by_name"),
            scheduled_at=_s(sched), held=_s(held_c))
    elif sched:
        put("crew_call", "done", f"Call set for {sched:%m/%d/%y %I:%M %p}".replace(" 0", " "), at=r["at"], by=r["by_name"],
            note=r["note"], scheduled_at=_s(sched), held=None)
    else:
        put("crew_call", "open", "Not scheduled yet", scheduled_at=None, held=None)
    # 8 ready
    if _row_state(x, "ready") == "done":
        put("ready", "done", "Confirmed ready", **{k: v for k, v in from_row("ready").items() if k != "how"})
    else:
        put("ready", "open", "Not confirmed yet")

    # due dates and late: the start sets most of them; nothing is due before the
    # PM was assigned (a PM put on a job late gets at least a day)
    start = m.get("start") if m else None
    assigned = _d(x["assigned_at"])
    # steps counted from the assignment: a PM assigned before the steps were
    # tracked gets a few days from the roll-out (start-based ones stay as they are)
    grace = STARTUP_FROM + timedelta(days=3)
    call_by = max(assigned + timedelta(days=2), grace) if assigned else None
    due = {"assigned": None,
           "customer_call": (start - timedelta(days=10)) if start else call_by,
           "review": max(assigned + timedelta(days=7), grace) if assigned else None,
           "crew_lead": (start - timedelta(days=1)) if start else None,
           "workdays": (start - timedelta(days=7)) if start else None,
           "crew_call": (start - timedelta(days=7)) if start else None,
           "forms": (start - timedelta(days=7)) if start else None,
           "ready": (start - timedelta(days=7)) if start else None}
    if start and assigned:
        for k in ("customer_call", "crew_lead", "workdays", "crew_call", "forms", "ready"):
            if due[k] and due[k] < assigned + timedelta(days=1):
                due[k] = assigned + timedelta(days=1)
    res = []
    for i, s in enumerate(STEPS):
        o = out[s["key"]]
        dd = due.get(s["key"]) if assigned else None
        o["due"] = _s(dd)
        o["late"] = bool(dd and o["state"] in ("open", "partial") and today > dd)
        # the customer call: scheduling it is due within 2 days of assignment
        if s["key"] == "customer_call" and o["state"] == "open" and call_by and today > call_by:
            o["late"] = True
            o["due"] = min(o["due"] or _s(call_by), _s(call_by))
        o["n"] = i + 1
        res.append(o)
    return res


def _summary(m, steps, today):
    done = sum(1 for s in steps if s["state"] in ("done", "not_needed"))
    ready = next(s for s in steps if s["key"] == "ready")
    start = m.get("start") if m else None
    legacy = bool(start and start < STARTUP_FROM and start <= today and ready["state"] != "done")
    late = [s for s in steps if s["late"]] if not legacy else []
    nxt = next((s for s in steps if s["state"] in ("open", "partial")), None)
    running = ready["state"] == "done" or legacy
    if ready["state"] == "done":
        label = "Running" if start and start <= today else "Ready to start"
    elif legacy:
        label = "Running"
    else:
        label = f"Start-up {done} of {len(steps)}"
    return {"n": done, "of": len(steps), "ready": ready["state"] == "done", "ready_at": ready.get("at"),
            "ready_by": ready.get("by"), "running": running, "legacy": legacy, "label": label,
            "late": bool(late), "late_n": len(late),
            "late_why": (f"{late[0]['n']}. {STEP_BY_KEY[late[0]['key']]['label']}" + (f" (due {_d(late[0]['due']):%m/%d/%y})" if late[0].get("due") else "")) if late else None,
            "next": (STEP_BY_KEY[nxt["key"]]["label"] if nxt else None) if not running else None,
            "next_key": (nxt["key"] if nxt else None) if not running else None}


def summaries(conn, eids, today=None):
    """{eid: summary} for the dashboard rows: n, of, ready, running, label, late,
    late_n, late_why, next, next_key."""
    from app.pm.lifecycle import today_local
    eids = [str(e) for e in eids if e]
    if not eids:
        return {}
    today = today or today_local()
    meta, f = _facts(conn, eids)
    return {e: _summary(meta.get(e), _evaluate(meta.get(e), f[e], today), today) for e in eids}


# ── one job: the steps plus the facts behind them ──────────────────────────
def _review_facts(conn, eid, m, x):
    """What each review tick is about, in a line or two."""
    from app.packages.service import dates_by_estimate
    out = {}
    rng = conn.execute(text("""
        SELECT psi.start_date, psi.end_date, psi.overage_days, ph.name AS package, ph.seq
        FROM project_schedule_items psi JOIN projects p ON p.id = psi.project_id
        JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
        LEFT JOIN project_phases ph ON ph.id = psi.package_id
        WHERE qc.qbo_id = :e AND COALESCE(psi.status, '') <> 'canceled' AND psi.start_date IS NOT NULL
        ORDER BY psi.start_date, psi.id"""), {"e": eid}).mappings().all()
    def _pk(r):
        return r["package"] or ("Package %s" % r["seq"] if r["seq"] else "Dates")
    out["review_dates"] = [f"{_pk(r)}: {r['start_date']:%m/%d/%y} – {r['end_date']:%m/%d/%y}"
                           + (f" + {r['overage_days']} overage days" if r["overage_days"] else "")
                           for r in rng if r["end_date"]] or ["No dates yet: the office sets them in Project Setup"]
    if m and m.get("work_days"):
        out["review_dates"].append(f"{m['work_days']} work days in all")
    ests = conn.execute(text("""
        WITH latest AS (
          SELECT t.*, ROW_NUMBER() OVER (PARTITION BY COALESCE(t.doc_number, t.qbo_id) ORDER BY t.id DESC) rn
          FROM qbo_transactions t WHERE t.entity_type = 'Estimate' AND t.customer_qbo_id = :e)
        SELECT qbo_id, doc_number, total_amt, txn_status FROM latest WHERE rn = 1 ORDER BY txn_date, id"""), {"e": eid}).mappings().all()
    ed = dates_by_estimate(conn, [eid])
    lines = []
    for r in ests:
        w = ed.get((eid, str(r["qbo_id"]))) or {}
        when = f"{_d(w['start']):%m/%d/%y} – {_d(w.get('finish') or w['end']):%m/%d/%y}" if w.get("start") and (w.get("finish") or w.get("end")) else "no dates"
        lines.append(f"Estimate {r['doc_number'] or r['qbo_id']} (${float(r['total_amt'] or 0):,.0f}, {(r['txn_status'] or 'no status').lower()}): {when}")
    out["review_est"] = lines or ["No estimates found for this job"]
    from app.pm.workdays import crew_lines
    cl = crew_lines(conn, [eid]).get(eid, [])
    cos = []
    for l in cl:
        t = f"{l['company']}{' · lead ' + l['lead'] if l.get('lead') else ' · lead not set'}: {l['start']:%m/%d/%y} – {l['end']:%m/%d/%y}"
        if t not in cos:
            cos.append(t)
    out["review_crew"] = cos or (["A crew company is on the job, with no dated line yet"] if x["crews"] else ["No crew company yet (the office assigns it in Project Setup)"])
    opp_ids = [str(r[0]) for r in conn.execute(text("SELECT id FROM opportunities WHERE project_qbo_id = :e"), {"e": eid}).all()]
    docs = defaultdict(int)
    for folder, n in conn.execute(_x("""
        SELECT folder, COUNT(*) FROM documents
        WHERE drive_removed_at IS NULL AND folder IN ('3_bill_of_materials', '2_drawings_calcs')
          AND ((entity_type = 'project' AND entity_id = :e) OR (entity_type = 'opportunity' AND entity_id IN :o))
        GROUP BY folder""", "o"), {"e": eid, "o": opp_ids or ["-"]}).all():
        docs[folder] = int(n)
    out["review_bom"] = [f"Bill of Materials: {docs['3_bill_of_materials'] or 'no'} file{'s' if docs['3_bill_of_materials'] != 1 else ''}",
                         f"Drawings and calcs: {docs['2_drawings_calcs'] or 'no'} file{'s' if docs['2_drawings_calcs'] != 1 else ''}"]
    pf = conn.execute(text("""
        SELECT pfs.estimate_line_amt contract, pfs.invoice_line_amt invoiced, pfs.open_invoice_total_amt ar
        FROM project_financial_summary pfs JOIN qbo_customers qc ON qc.id = pfs.qbo_customer_id WHERE qc.qbo_id = :e"""),
        {"e": eid}).mappings().first() or {}
    out["review_money"] = [f"Contract ${float(pf.get('contract') or 0):,.0f} · invoiced ${float(pf.get('invoiced') or 0):,.0f}"
                           f" · owed by the customer ${float(pf.get('ar') or 0):,.0f}",
                           "Budget lines and change orders are on the Money tab"]
    return out


def _notified(conn, eid, x):
    """Per PM on the job: their app login (if linked), when the bell told them and
    whether they've opened it."""
    out = []
    for p in x["pms"]:
        u = conn.execute(text("SELECT id, email, last_login_at FROM users WHERE project_manager_id = :p AND is_active = 1"),
                         {"p": p["pm_id"]}).mappings().first()
        n = None
        if u:
            n = conn.execute(text("""
                SELECT kind, created_at, read_at, emailed_at FROM notifications
                WHERE user_id = :u AND subject = :e AND (kind = :k OR (kind = 'change.crew' AND body LIKE 'PM:%%'))
                ORDER BY kind = :k DESC, id LIMIT 1"""), {"u": u["id"], "e": eid, "k": ALERT_KIND}).mappings().first()
        out.append({"name": p["name"], "assigned_at": _s(p["at"]), "login": bool(u),
                    "last_login": _s((u or {}).get("last_login_at")),
                    "notified_at": _s((n or {}).get("created_at")), "seen_at": _s((n or {}).get("read_at")),
                    "emailed_at": _s((n or {}).get("emailed_at"))})
    return out


def _running(conn, eid, today):
    """The daily loop: Daily Updates from the crew, the customer, flags, receipts."""
    from app.pm.workdays import calendars
    out = {}
    last = conn.execute(text("""
        SELECT COALESCE(report_date, DATE(submitted_at)) AS d, submitted_at, crew_context FROM form_submissions
        WHERE project_qbo_id = :e AND form_code = 'daily_update' ORDER BY d DESC, id DESC LIMIT 1"""), {"e": eid}).mappings().first()
    cal = calendars(conn, [eid], today)[eid]
    missed, today_state = [], None
    try:
        from app.forms.daily import forms_by_cell
        cells = forms_by_cell(conn, eid, cal, today)
    except Exception:
        cells = {}
    days = defaultdict(list)
    for row, by_day in cells.items():
        for d, v in by_day.items():
            if any("Daily Update" in t for t in v["due"]):
                days[d].append(any("Daily Update" in t for t in v["missing"]))
    for d in sorted(days):
        if d == str(today):
            today_state = "missing" if any(days[d]) else "in"
        elif any(days[d]) and d >= str(today - timedelta(days=14)):
            missed.append(d)
    t = cal["totals"]
    # the crew is on the app once the PM confirmed Management setup or a Daily
    # Update came in (pm/reminders.py chases the same jobs only)
    on_app = bool(last) or bool(conn.execute(text("SELECT setup_done_at FROM project_pm_status WHERE entity_id = :e"), {"e": eid}).scalar())
    out["daily"] = {"on_app": on_app, "last": _s(last["d"]) if last else None, "missed": missed[-10:], "missed_n": len(missed),
                    "today": today_state, "to_confirm": t.get("unconfirmed", 0), "worked": t.get("worked", 0) + t.get("assumed", 0),
                    "planned": t.get("planned", 0), "left": t.get("planned_left", 0)}
    c = conn.execute(_x("""SELECT kind, subject, by_email, at FROM project_comms
                           WHERE entity_id = :e AND status = 'sent' AND kind IN :k ORDER BY at DESC LIMIT 1""", "k"),
                     {"e": eid, "k": list(CUSTOMER_KINDS)}).mappings().first()
    out["customer"] = {"last": _s(c["at"]) if c else None, "subject": (c or {}).get("subject"), "by": (c or {}).get("by_email"),
                       "days": (today - _d(c["at"])).days if c else None}
    fl = conn.execute(text("""SELECT SUM(resolved_at IS NULL) open_n, COUNT(*) all_n, MAX(raised_at) last_at
                              FROM project_flags WHERE entity_id = :e"""), {"e": eid}).mappings().first() or {}
    lf = conn.execute(text("""SELECT reason, kind, raised_by, raised_at FROM project_flags WHERE entity_id = :e
                              ORDER BY raised_at DESC LIMIT 1"""), {"e": eid}).mappings().first()
    out["flags"] = {"open": int(fl.get("open_n") or 0), "all": int(fl.get("all_n") or 0),
                    "last": {"reason": lf["reason"], "kind": lf["kind"], "by": lf["raised_by"], "at": _s(lf["raised_at"])} if lf else None}
    rc = conn.execute(text("""SELECT COUNT(*) n, SUM(created_at >= :w) n7, MAX(created_at) last_at, SUM(amount) amt
                              FROM receipts WHERE project_qbo_id = :e"""), {"e": eid, "w": today - timedelta(days=7)}).mappings().first() or {}
    out["receipts"] = {"n": int(rc.get("n") or 0), "n7": int(rc.get("n7") or 0), "last": _s(rc.get("last_at")),
                       "amount": round(float(rc.get("amt") or 0), 2)}
    return out


@router.get("/project/{eid}/startup")
def get_startup(eid: str, user=Depends(require_capability(PAGE_PM_PORTAL))):
    from app.pm.lifecycle import today_local
    today = today_local()
    with engine.connect() as conn:
        if not conn.execute(text("SELECT 1 FROM qbo_customers WHERE qbo_id = :e"), {"e": eid}).scalar():
            raise HTTPException(status_code=404, detail="Project not found")
        meta, f = _facts(conn, [eid])
        m, x = meta.get(eid), f[eid]
        steps = _evaluate(m, x, today)
        summ = _summary(m, steps, today)
        facts = _review_facts(conn, eid, m, x)
        for s in steps:
            if s["key"] == "review":
                for it in s["items"]:
                    it["facts"] = facts.get(it["key"], [])
        notified = _notified(conn, eid, x)
        running = _running(conn, eid, today)
        assigner = None
        if x["assigned_by"]:
            assigner = conn.execute(text("""SELECT TRIM(CONCAT(COALESCE(first_name, ''), ' ', COALESCE(last_name, ''))), email
                                            FROM users WHERE id = :u"""), {"u": x["assigned_by"]}).first()
    for s in steps:
        s["label"] = STEP_BY_KEY[s["key"]]["label"]
        s["hint"] = STEP_BY_KEY[s["key"]]["hint"]
        if s["key"] == "assigned":
            s["notified"] = notified
            s["by"] = (assigner[0] or assigner[1]) if assigner else None
    return {"today": str(today), "start": _s((m or {}).get("start")), "steps": steps, "summary": summ, "running": running,
            "can_ready": all(s["state"] in ("done", "not_needed") for s in steps if s["key"] != "ready")}


class StartupIn(BaseModel):
    key: str
    state: str                          # done | not_needed | scheduled | open
    scheduled_at: Optional[str] = None  # YYYY-MM-DDTHH:MM (local time) for the two calls
    note: Optional[str] = None


def _set_row(conn, eid, key, state, sched, note, user, by_name):
    if state == "open":
        conn.execute(text("DELETE FROM pm_startup_steps WHERE entity_id = :e AND step_key = :k"), {"e": eid, "k": key})
        return
    conn.execute(text("""
        INSERT INTO pm_startup_steps (entity_id, step_key, state, scheduled_at, note, by_user_id, by_name, at)
        VALUES (:e, :k, :s, :sa, :n, :u, :b, NOW())
        ON DUPLICATE KEY UPDATE state = VALUES(state), scheduled_at = VALUES(scheduled_at), note = VALUES(note),
                                by_user_id = VALUES(by_user_id), by_name = VALUES(by_name), at = NOW()"""),
                 {"e": eid, "k": key, "s": state, "sa": sched, "n": note, "u": user.get("id"), "b": by_name})


@router.post("/project/{eid}/startup")
def set_startup(eid: str, body: StartupIn, user=Depends(require_capability(PAGE_PM_PORTAL))):
    from app.pm.lifecycle import today_local
    key, state = body.key, body.state
    if key not in ALLOWED:
        raise HTTPException(status_code=400, detail="Unknown step")
    if state not in ALLOWED[key]:
        raise HTTPException(status_code=400, detail=f"That step can't be marked {state.replace('_', ' ')}")
    note = (body.note or "").strip()[:500] or None
    if state == "not_needed" and (not note or len(note) < 3):
        raise HTTPException(status_code=400, detail="Say why it isn't needed (a short note)")
    sched = None
    if state == "scheduled":
        try:
            sched = datetime.fromisoformat((body.scheduled_at or "").strip())
        except ValueError:
            raise HTTPException(status_code=400, detail="Pick the call's date and time")
    today = today_local()
    with engine.begin() as conn:
        if not conn.execute(text("SELECT 1 FROM qbo_customers WHERE qbo_id = :e"), {"e": eid}).scalar():
            raise HTTPException(status_code=404, detail="Project not found")
        meta, f = _facts(conn, [eid])
        x = f[eid]
        if key == "ready" and state == "done":
            open_ = [s for s in _evaluate(meta.get(eid), x, today) if s["key"] != "ready" and s["state"] not in ("done", "not_needed")]
            if open_:
                raise HTTPException(status_code=400, detail="Still open: " + "; ".join(f"{s['n']}. {STEP_BY_KEY[s['key']]['label']}" for s in open_)
                                    + ". Finish them, or mark them not needed with a note.")
        old = x["rows"].get(key)
        by_name = conn.execute(text("""SELECT TRIM(CONCAT(COALESCE(first_name, ''), ' ', COALESCE(last_name, ''))) FROM users WHERE id = :u"""),
                               {"u": user.get("id")}).scalar() or user.get("email")
        _set_row(conn, eid, key, state, sched, note, user, by_name)
        # work days + forms both checked = the PM's Management setup (starts the
        # crew Daily Update reminders), the same as the Work days tab's button
        confirmed = False
        if key in ("workdays", "forms") and state in ("done", "not_needed") and not (x["pm"] or {}).get("setup_done_at"):
            other = "forms" if key == "workdays" else "workdays"
            if (x["rows"].get(other) or {}).get("state") in ("done", "not_needed"):
                conn.execute(text("""INSERT INTO project_pm_status (entity_id, setup_done_at, setup_done_by) VALUES (:e, NOW(), :b)
                                     ON DUPLICATE KEY UPDATE setup_done_at = COALESCE(setup_done_at, NOW()),
                                                             setup_done_by = COALESCE(setup_done_by, VALUES(setup_done_by))"""),
                             {"e": eid, "b": user.get("email")})
                confirmed = True
    label = STEP_BY_KEY[key]["label"] if key in STEP_BY_KEY else next(l for k, l, _ in REVIEW if k == key)
    record_audit(user, "pm.startup_step", "project", eid, label,
                 {"key": key, "state": state, "note": note, "scheduled_at": _s(sched),
                  "was": ({"state": old["state"], "scheduled_at": _s(old["scheduled_at"]), "note": old["note"]} if old else None)})
    if confirmed:
        record_audit(user, "pm.setup_done", "project", eid, None, {"via": "start-up steps"})
    try:
        from app.pm import dashboard, portfolio
        dashboard.bust()
        portfolio.bust()
    except Exception:
        pass
    return {"ok": True, "setup_confirmed": confirmed}


# ── "New job for you" bell on PM assignment ─────────────────────────────────
def assignment_alerts():
    """Bell (and email, once the mailer is set up) to a PM put on a job. Reads new
    PM rows on schedule lines since the last run (notification_watermark
    'pm_assigned'); a row that only re-saves a PM already on the job (lines are
    rewritten when the PM set changes) isn't news. The first run only sets the
    watermark, so existing assignments aren't announced."""
    from app.help.notify import notify
    with engine.begin() as conn:
        w = conn.execute(text("SELECT last_id FROM notification_watermark WHERE name = :n"), {"n": WATERMARK}).scalar()
        top = int(conn.execute(text("SELECT COALESCE(MAX(id), 0) FROM project_schedule_item_project_managers")).scalar() or 0)
        if w is None:
            conn.execute(text("INSERT IGNORE INTO notification_watermark (name, last_id) VALUES (:n, :v)"), {"n": WATERMARK, "v": top})
            return 0
        if top <= int(w):
            return 0
        rows = conn.execute(text("""
            SELECT spm.id, spm.project_manager_id AS pm_id, spm.assigned_by_user_id AS by_uid, spm.created_at,
                   p.id AS pid, qc.qbo_id AS e, qc.display_name AS name,
                   (SELECT MAX(COALESCE(x.end_date, x.start_date)) FROM project_schedule_items x WHERE x.project_id = p.id) AS last_day
            FROM project_schedule_item_project_managers spm
            JOIN project_schedule_items psi ON psi.id = spm.schedule_item_id
            JOIN projects p ON p.id = psi.project_id JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
            WHERE spm.id > :w AND spm.id <= :t AND spm.unassigned_at IS NULL
            ORDER BY spm.id"""), {"w": int(w), "t": top}).mappings().all()
        news = {}
        for r in rows:
            k = (str(r["e"]), int(r["pm_id"]))
            if k in news:
                continue
            was_on = conn.execute(text("""
                SELECT 1 FROM project_schedule_item_project_managers o
                JOIN project_schedule_items s ON s.id = o.schedule_item_id
                WHERE s.project_id = :p AND o.project_manager_id = :pm AND o.id < :id
                  AND (o.unassigned_at IS NULL OR o.unassigned_at >= :at - INTERVAL 1 MINUTE) LIMIT 1"""),
                {"p": r["pid"], "pm": r["pm_id"], "id": r["id"], "at": r["created_at"]}).first()
            if was_on:
                continue
            if r["last_day"] and _d(r["last_day"]) < date.today() - timedelta(days=30):
                continue        # an old job's line re-saved: not a new job for the PM
            news[k] = r
        users = {}
        if news:
            for uid, pm in conn.execute(_x("SELECT id, project_manager_id FROM users WHERE is_active = 1 AND project_manager_id IN :p", "p"),
                                        {"p": list({k[1] for k in news})}).all():
                users[int(pm)] = int(uid)
        conn.execute(text("UPDATE notification_watermark SET last_id = :v WHERE name = :n"), {"n": WATERMARK, "v": top})
    sent = 0
    for (e, pm_id), r in news.items():
        uid = users.get(pm_id)
        if not uid or uid == r["by_uid"]:
            continue            # no app login linked, or the PM put themselves on it
        sent += notify([uid], ALERT_KIND, f"New job for you: {r['name']}",
                       body="You're the PM on this job. First step: contact the customer to schedule the kickoff call.\n"
                            "The start-up steps are at the top of the job's page.",
                       link=f"#/pm/project/{e}", subject=e, dedupe_key=f"{ALERT_KIND}:{e}:{pm_id}")
    return sent
