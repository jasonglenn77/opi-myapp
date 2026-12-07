"""
PM Portal v2, Phase 1 (2026-11-24): one lifecycle per job, the PM home board,
the email composer and the kickoff checklist PDFs.

Built from Leo's Project Lifecycle (the 13 kickoff milestones and his email
templates) plus what 167 real 2026 jobs show (see the PM & Crew Portal Plan
artifact). Nothing here edits schedules, estimates or money; it reads them.

The lifecycle: each step has a stage, who does it, and a due date worked out
from the job (PM assignment, the kickoff calls' dates, the start and end).
A step is done when any of these say so:
  * the PM ticks it                           project_milestones (same table as
                                              Leo's 13 milestones; same keys)
  * its email was sent from the composer      project_comms (shared with Running
                                              Jobs, so updates recorded there count)
  * the job's own evidence                    a kickoff call date on the checklist,
                                              an accepted crew offer, crew forms,
                                              or files in the job's Drive folders
Short jobs (5 work days or fewer; a quarter of OPI's jobs) mark the optional
steps as optional instead of due. Jobs that started before the app tracked
these steps show "not recorded" instead of overdue.

  GET  /api/pm/board                         the PM's jobs with stage, next step,
                                             crew-days used vs quoted, spend vs budget,
                                             today's chips, and a Today summary
  GET  /api/pm/project/{e}/lifecycle         one job's steps by stage + facts
  POST /api/pm/project/{e}/step              {key, state: done|not_needed|open, note}
  GET  /api/pm/project/{e}/email/{kind}      a ready-to-send email from the job
  POST /api/pm/project/{e}/email/{kind}      record it sent (or not needed) and
                                             file a copy to "7 Notes"
  GET  /api/pm/project/{e}/checklist/{form}.pdf   the kickoff checklist as a PDF
"""
import io
import re
from collections import defaultdict
from datetime import date, datetime, timedelta
from email.message import EmailMessage
from typing import Optional
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app.audit import record_audit
from app.auth import require_capability
from app.db import engine
from app.permissions import PAGE_PM_PORTAL

router = APIRouter(prefix="/api/pm", tags=["pm-lifecycle"])

TZ = ZoneInfo("America/Chicago")      # OPI is in Texas; the server runs in UTC
DAILY_DEADLINE_HOUR = 19              # Leo: the crew's daily update is due by 7 PM
SHORT_JOB_DAYS = 5                    # a quarter of 2026 jobs ran 5 work days or fewer
GRACE_DAYS = 7                        # older jobs: pre-start steps weren't tracked here
SOON_DAYS = 3
# Steps that fell due before the lifecycle went live were never recorded in the
# app; they show "not recorded" instead of overdue (set to the deploy date).
TRACK_FROM = date(2026, 12, 1)
DEFAULT_RATE = 1600.0                 # crew-day rate when the quote has no labor days


def today_local():
    return datetime.now(TZ).date()


def now_local():
    return datetime.now(TZ)


def _q(sql, *names):
    return text(sql).bindparams(*[bindparam(n, expanding=True) for n in names])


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


def _weekdays(a, b):
    if not a or not b or b < a:
        return 0
    n, d = 0, a
    while d <= b:
        n += d.weekday() < 5
        d += timedelta(days=1)
    return n


# ── the steps ───────────────────────────────────────────────────────────────
STAGES = [
    ("handoff", "Won and handed off", "PO → PM assigned"),
    ("pm_setup", "Management setup", "the PM sets up how the job is run"),
    ("precon", "Pre-construction", "assignment → day before start"),
    ("day1", "Day 1", "first work day"),
    ("daily", "Every work day", "the daily loop"),
    ("completion", "Completion", "last day → PM marks complete → Closeout"),
]
STAGE_LABEL = {k: l for k, l, _ in STAGES}

# key: Leo's milestone keys are kept as-is (project_milestones rows carry over).
# anchor/offset: due date. comm: project_comms kinds that complete it.
# email: composer template. form: kickoff checklist. pdf: checklist to attach.
# auto: evidence that completes it. short=False: optional on short jobs.
STEPS = [
    {"key": "setup_ready", "stage": "handoff", "who": "office", "anchor": "assigned", "offset": 0, "live": True,
     "label": "Project Setup finished by the office",
     "hint": "Estimates, POs, dates per estimate, PM, crews, and the invoice and crew pay schedules.", "auto": "setup_ready"},
    {"key": "order_ack", "stage": "handoff", "who": "office", "anchor": "assigned", "offset": 0,
     "label": "Order acknowledgment sent to the customer",
     "hint": "Confirms the address, start, site contact, who supplies anchors and lifts, and introduces the PM.",
     "comm": ("order_ack",)},
    {"key": "crew_offer", "stage": "handoff", "who": "crew", "anchor": "assigned", "offset": 1,
     "label": "Crew boss accepted the job offer", "hint": "Within 24 hours of the offer. The crew boss accepts in their portal and the office approves it, or the office records an acceptance by phone or email in Project Setup.", "auto": "offer"},
    {"key": "workdays_set", "stage": "pm_setup", "who": "pm", "anchor": "start", "offset": -7, "live": True,
     "label": "Crew work days set: which days each crew works, weekends, days off",
     "hint": "The plan the crew-days used and crew pay are checked against.", "auto": "pm_setup", "tab": "schedule"},
    {"key": "forms_set", "stage": "pm_setup", "who": "pm", "anchor": "start", "offset": -7, "live": True,
     "label": "Crew forms set: which forms, which days, days to skip",
     "hint": "Daily Update, Truck Unloading, JHA, Anchoring, Wire Guidance…", "auto": "pm_setup", "tab": "forms"},
    {"key": "kickoff_email", "stage": "precon", "who": "pm", "anchor": "assigned", "offset": 1,
     "label": "Kickoff call scheduling email", "hint": "Within 24 hours of assignment.",
     "comm": ("kickoff_schedule",), "email": "kickoff_schedule"},
    {"key": "precall_planning", "stage": "precon", "who": "pm", "anchor": "assigned", "offset": 7, "short": False,
     "label": "Pre-call planning: quote, PO, drawings and BOM reviewed", "hint": "Within a week of assignment."},
    {"key": "customer_kickoff", "stage": "precon", "who": "pm", "anchor": "start", "offset": -10,
     "label": "Customer kickoff call, filled in on the Customer Kickoff Checklist",
     "hint": "Enter the call date on the checklist; it starts the recap's 24 hours.",
     "form": "customer", "auto": "customer_held"},
    {"key": "checklist_sent", "stage": "precon", "who": "pm", "anchor": "customer_held", "offset": 1,
     "label": "Recap email with the checklist PDF and the open items", "hint": "Within 24 hours of the customer kickoff.",
     "comm": ("customer_kickoff",), "email": "customer_kickoff", "pdf": "customer"},
    {"key": "cost_findings", "stage": "precon", "who": "pm", "anchor": "customer_held", "offset": 1,
     "label": "Kickoff findings that cost money are covered",
     "hint": "Each one is in the quote, or becomes a change order or an approved cost.", "auto": "cost_findings"},
    {"key": "procurement_check", "stage": "precon", "who": "office", "anchor": "customer_held", "offset": 1,
     "label": "Materials and equipment procurement check (Ops)", "hint": "Within 24 hours of the customer kickoff."},
    {"key": "start_confirm", "stage": "precon", "who": "pm", "anchor": "start", "offset": -7,
     "label": "Start date and material delivery confirmed with the customer",
     "hint": "The week before. A new date goes to the office as a date change.",
     "comm": ("start_confirm",), "email": "start_confirm"},
    {"key": "crew_kickoff", "stage": "precon", "who": "pm", "anchor": "start", "offset": -7,
     "label": "Crew kickoff call, filled in on the Crew Kickoff Checklist", "hint": "7 days before the start.",
     "form": "crew", "auto": "crew_held"},
    {"key": "crew_email", "stage": "precon", "who": "pm", "anchor": "crew_held", "offset": 1,
     "label": "Crew boss email: the checklist and the Crew Expectations sheet",
     "hint": "Within 24 hours of the crew kickoff.", "comm": ("crew_kickoff",), "email": "crew_kickoff", "pdf": "crew"},
    {"key": "crew_setup", "stage": "pm_setup", "who": "pm", "anchor": "start", "offset": -1,
     "label": "Crew's job set up: crew lead, forms, drawings, passcode", "hint": "The day before the start.",
     "auto": "crew_lead", "tab": "crew"},
    {"key": "text_threads", "stage": "precon", "who": "pm", "anchor": "start", "offset": -1, "short": False,
     "label": "Customer and crew text threads started", "hint": "24 hours before the start.",
     "comm": ("client_thread", "crew_thread")},
    {"key": "before_photos", "stage": "day1", "who": "crew", "anchor": "start", "offset": 0,
     "label": "Before photos and BOLs filed (Project Kickoff Update)", "hint": "Day 1.", "auto": "before"},
    {"key": "day1_email", "stage": "day1", "who": "pm", "anchor": "start", "offset": 0,
     "label": "Day 1 email to the customer with the before-photos link", "hint": "Day 1.",
     "comm": ("day1",), "email": "day1"},
    {"key": "day1_kickoff", "stage": "day1", "who": "pm", "anchor": "start", "offset": 1,
     "label": "Layout confirmed and roadblocks identified", "hint": "Within 24 hours of the start."},
    {"key": "completion_media", "stage": "completion", "who": "crew", "anchor": "end", "offset": 0,
     "label": "Completion form signed; photos, leftover material and videos filed",
     "hint": "The last day. 15% of 2026 jobs never filed one.", "auto": "completion"},
    {"key": "completion_email", "stage": "completion", "who": "pm", "anchor": "end", "offset": 0,
     "label": "Completion email with the signed form", "hint": "Starts the final invoice and Closeout.",
     "comm": ("completion",), "email": "completion"},
    {"key": "off_rent", "stage": "completion", "who": "pm", "anchor": "end", "offset": 0,
     "label": "Equipment off-rented and lodging released", "hint": "Every extra day is billed to OPI."},
    {"key": "pm_complete", "stage": "completion", "who": "pm", "anchor": "end", "offset": 1, "live": True,
     "label": "Marked complete by the PM", "hint": "Hands the job to the office's Closeout.", "auto": "pm_complete"},
    {"key": "marketing_videos", "stage": "completion", "who": "crew", "anchor": "end", "offset": 3, "short": False,
     "label": "Marketing videos filed", "hint": "Within 72 hours of the end."},
]
STEP_BY_KEY = {s["key"]: s for s in STEPS}
EMAIL_KINDS = {s["email"]: s for s in STEPS if s.get("email")}
EMAIL_KINDS["daily"] = {"key": "daily", "label": "Customer progress update"}

# Kickoff checklist answers that usually cost money (real jobs: Encore Oil had
# no power, so a generator; socks and diapers are $350 a machine).
COST_RULES = [
    ("lights_power", "N", "No lights or power: a generator or lights are needed"),
    ("bathrooms", "N", "No bathrooms: a portable toilet is needed"),
    ("propane_allowed", "N", "No propane or gas in the building: electric equipment only"),
    ("electric_only", "Y", "Electric-only equipment required"),
    ("socks_diapers", "N", "Socks, diapers and non-marking tires aren't included: $350 a machine"),
    ("opi_rentals", "Y", "On Point is providing the rentals"),
    ("opi_dumpsters", "Y", "On Point is providing dumpsters"),
    ("opi_slurry_pan", "Y", "On Point is providing a slurry pan"),
    ("opi_materials", "Y", "On Point is providing materials"),
    ("pallet_jack", "N", "No pallet jack provided for unloading"),
    ("safety_orientations", "Y", "Site safety orientation: crew time, badges or a contractor portal"),
    ("active_warehouse", "Y", "Active warehouse: working around operations can slow the crew"),
    ("active_construction", "Y", "Active construction site: GC coordination"),
    ("work_hours", "N", "Work hours aren't 7 days, 7 AM to 7 PM: check the days quoted"),
    ("building_open", "N", "Building isn't open and accessible"),
    ("site_clean", "N", "Site isn't clean and clear"),
]
_CONFIRM = re.compile(r"\?|\btbd\b|\bconfirm|\bpending\b|\bunknown\b|\bnot sure\b|\bwaiting\b", re.I)
# checklist fields that are only asked when the job has wire guidance
_WG = re.compile(r"^wg_|^wire_guidance$")


# ── facts for many jobs at once ─────────────────────────────────────────────
def _meta(conn, eids):
    """{eid: {name, start, end, assigned_at, project_pk, status}} for the jobs."""
    out = {}
    for r in conn.execute(_q("""
        SELECT qc.qbo_id AS e, qc.display_name AS name, p.id AS pid,
               COALESCE(p.start_date, MIN(psi.start_date)) AS s,
               COALESCE(p.end_date, MAX(psi.end_date)) AS en
        FROM qbo_customers qc JOIN projects p ON p.qbo_customer_id = qc.id
        LEFT JOIN project_schedule_items psi ON psi.project_id = p.id AND COALESCE(psi.status, '') <> 'canceled'
        WHERE qc.qbo_id IN :ids GROUP BY qc.qbo_id, qc.display_name, p.id""", "ids"), {"ids": eids}).mappings():
        out[str(r["e"])] = {"name": r["name"], "pid": r["pid"], "start": _d(r["s"]), "end": _d(r["en"]),
                            "assigned_at": None, "overage": 0}
    pids = {m["pid"]: e for e, m in out.items()}
    if pids:
        for r in conn.execute(_q("""
            SELECT psi.project_id, MIN(spm.created_at) AS a FROM project_schedule_items psi
            JOIN project_schedule_item_project_managers spm ON spm.schedule_item_id = psi.id AND spm.unassigned_at IS NULL
            WHERE psi.project_id IN :ids GROUP BY psi.project_id""", "ids"), {"ids": list(pids)}).all():
            out[pids[r[0]]]["assigned_at"] = _d(r[1])
        # overage days sit on the job's last line (packages.timeline)
        for r in conn.execute(_q("""
            SELECT project_id, overage_days FROM (
              SELECT psi.project_id, psi.overage_days,
                     ROW_NUMBER() OVER (PARTITION BY psi.project_id ORDER BY psi.end_date DESC, psi.id DESC) rn
              FROM project_schedule_items psi
              WHERE psi.project_id IN :ids AND psi.end_date IS NOT NULL AND COALESCE(psi.status, '') <> 'canceled') x
            WHERE rn = 1""", "ids"), {"ids": list(pids)}).all():
            out[pids[r[0]]]["overage"] = int(r[1] or 0)
    for m in out.values():
        m["finish"] = (m["end"] + timedelta(days=m["overage"])) if m["end"] else None
        m["work_days"] = _weekdays(m["start"], m["finish"])
        m["short"] = 0 < m["work_days"] <= SHORT_JOB_DAYS
    return out


def _facts(conn, eids, meta):
    """Everything the step engine needs, loaded once for all the jobs."""
    f = {e: {"ms": {}, "comms": defaultdict(list), "held": {}, "offer": None, "subs": defaultdict(list),
             "docs": defaultdict(list), "lead_tbd": 0, "crews": 0, "answers": {}} for e in eids}
    for r in conn.execute(_q("""
        SELECT m.entity_id, m.milestone_key, m.done, m.not_needed, m.note, m.done_at,
               TRIM(CONCAT(COALESCE(u.first_name,''),' ',COALESCE(u.last_name,''))) AS by_name
        FROM project_milestones m LEFT JOIN users u ON u.id = m.done_by_user_id
        WHERE m.entity_id IN :ids""", "ids"), {"ids": eids}).mappings():
        f[r["entity_id"]]["ms"][r["milestone_key"]] = dict(r)
    for r in conn.execute(_q("""
        SELECT id, entity_id, kind, status, to_addr, subject, note, by_email, at FROM project_comms
        WHERE entity_id IN :ids ORDER BY at""", "ids"), {"ids": eids}).mappings():
        f[r["entity_id"]]["comms"][r["kind"]].append(dict(r))
    for r in conn.execute(_q("""
        SELECT entity_id, form_key, field_key, value FROM project_kickoff_responses
        WHERE entity_id IN :ids AND form_key IN ('customer', 'crew', 'shared')""", "ids"), {"ids": eids}).mappings():
        if r["field_key"] == "_held_date":
            f[r["entity_id"]]["held"][r["form_key"]] = _d(r["value"])
        else:
            f[r["entity_id"]]["answers"][(r["form_key"], r["field_key"])] = r["value"]
    for r in conn.execute(_q("""
        SELECT entity_id, status, sent_at, responded_at FROM work_offers
        WHERE entity_id IN :ids AND status <> 'withdrawn' ORDER BY id""", "ids"), {"ids": eids}).mappings():
        cur = f[r["entity_id"]]["offer"]
        rank = {"accepted": 3, "crew_accepted": 2, "sent": 1}   # the most advanced offer counts
        if cur is None or rank.get(r["status"], 0) >= rank.get(cur["status"], 0):
            f[r["entity_id"]]["offer"] = dict(r)
    for r in conn.execute(_q("""
        SELECT id, project_qbo_id AS e, form_code, COALESCE(report_date, DATE(submitted_at)) AS d,
               submitted_at, status, red_flag, crew_row_id, crew_context
        FROM form_submissions WHERE project_qbo_id IN :ids""", "ids"), {"ids": eids}).mappings():
        f[r["e"]]["subs"][r["form_code"]].append(dict(r))
    for r in conn.execute(_q("""
        SELECT entity_id, folder, DATE(COALESCE(drive_modified, created_at)) AS d
        FROM documents WHERE entity_type = 'project' AND entity_id IN :ids AND drive_removed_at IS NULL
          AND (folder LIKE '6_project_management%%' OR folder = '9_marketing')""", "ids"), {"ids": eids}).all():
        f[r[0]]["docs"][r[1]].append(_d(r[2]))
    from app.pm.workdays import pm_status
    from app.projects.lifecycle import statuses
    pst = pm_status(conn, eids)
    try:
        sts = statuses(conn, eids)
    except Exception:
        sts = {}
    for e in eids:
        f[e]["pm"] = pst.get(e) or {}
        f[e]["status"] = sts.get(e) or {}
    pids = {m["pid"]: e for e, m in meta.items() if m.get("pid")}
    if pids:
        for r in conn.execute(_q("""
            SELECT psi.project_id, COUNT(*) AS n,
                   SUM(swc.lead_crew_id IS NULL AND (swc.company_id IS NOT NULL OR wc.parent_id IS NULL)) AS tbd
            FROM project_schedule_item_work_crews swc
            JOIN project_schedule_items psi ON psi.id = swc.schedule_item_id
            LEFT JOIN work_crews wc ON wc.id = swc.work_crew_id
            WHERE swc.unassigned_at IS NULL AND psi.project_id IN :ids AND COALESCE(psi.status, '') <> 'canceled'
            GROUP BY psi.project_id""", "ids"), {"ids": list(pids)}).all():
            f[pids[r[0]]]["crews"] = int(r[1] or 0)
            f[pids[r[0]]]["lead_tbd"] = int(r[2] or 0)
    return f


def _answer(fx, form, key):
    a = fx["answers"]
    v = a.get(("shared", key))
    if v is None:
        v = a.get((form, key))
    return (v or "").strip() or None


def kickoff_review(fx, form="customer"):
    """From a kickoff checklist's answers: the items that usually cost money and
    the items still open (unanswered, or noted as to-be-confirmed)."""
    from app.kickoff.routes import FORMS
    cost, open_items = [], []
    answered = any(k[0] in (form, "shared") for k in fx["answers"])
    if not answered:
        return {"answered": False, "cost": [], "open": []}
    for key, val, msg in COST_RULES:
        v = _answer(fx, form, key)
        if v and v.upper().startswith(val):
            note = _answer(fx, form, f"{key}__note")
            cost.append({"key": key, "text": msg, "note": note})
    temp = _answer(fx, form, "temperatures")
    if temp and temp.lower() != "ambient":
        cost.append({"key": "temperatures", "text": f"{temp} environment: slower work and cold-weather gear", "note": None})
    wg = (_answer(fx, form, "wire_guidance") or "").upper().startswith("Y")
    for sec in FORMS[form]["sections"]:
        for fd in sec["fields"]:
            k = fd["key"]
            if fd["type"] == "label" or k in ("notes", "project_name", "address", "start_date"):
                continue
            if _WG.match(k) and not wg:
                continue
            v = _answer(fx, form, k)
            note = _answer(fx, form, f"{k}__note")
            label = fd["label"]
            if label in ("Phone #", "Email") and sec.get("title"):
                label = f"{label} ({sec['title']})"
            if v is None:
                open_items.append({"key": k, "text": f"{label}: not answered yet", "kind": "blank"})
            elif _CONFIRM.search(v) or (note and _CONFIRM.search(note)):
                shown = {"Y": "Yes", "N": "No"}.get(v.upper(), v)
                open_items.append({"key": k, "text": f"{label}: {shown}{f' ({note})' if note else ''}", "kind": "confirm"})
    return {"answered": True, "cost": cost, "open": open_items}


def _evidence(step, m, fx, today):
    """(done, when, how) from the job's own data, or (False, None, None)."""
    a = step.get("auto")
    docs = fx["docs"]
    if a == "setup_ready":
        su = fx.get("setup")
        if su is not None:
            # one job's page (12/6): done only when Project Setup's own steps are
            # all done or not needed, not merely because the job has started
            if su["open"]:
                return False, None, None
            return True, None, "Every Project Setup step done" + (" (a re-review is open)" if su.get("review") else "")
        st = fx.get("status") or {}
        if st.get("status") and st["status"] != "setup":
            return True, None, "Project Setup finished" + (" (a re-review is open)" if st.get("needs_review") else "")
        return False, None, None
    if a == "pm_setup" and (fx.get("pm") or {}).get("setup_done_at"):
        return True, _d(fx["pm"]["setup_done_at"]), "Management setup confirmed"
    if a == "pm_complete" and (fx.get("pm") or {}).get("completed_on"):
        return True, _d(fx["pm"]["completed_on"]), "Marked complete" + (" with open items" if fx["pm"].get("complete_missing") else "")
    if a == "customer_held" and fx["held"].get("customer"):
        return True, fx["held"]["customer"], "Call date entered on the checklist"
    if a == "customer_held" and docs.get("6_project_management/1_kickoff"):
        return True, min(d for d in docs["6_project_management/1_kickoff"] if d), "Kickoff files in the job's folder"
    if a == "crew_held" and fx["held"].get("crew"):
        return True, fx["held"]["crew"], "Call date entered on the checklist"
    if a == "offer" and fx["offer"] and fx["offer"]["status"] == "accepted":
        return True, _d(fx["offer"]["responded_at"]), "Offer accepted"
    # 12/6 (owner): the step is done when the crew boss accepts the offer, or the
    # office records it as accepted (Setup → Schedules → Crew payments: "sent
    # outside the app"). A crew merely assigned counts only for jobs that started
    # before the app tracked offers.
    if a == "offer" and fx["crews"] and m.get("start") and m["start"] < TRACK_FROM:
        return True, None, "Crew assigned in Project Setup (before the app tracked offers)"
    if a == "crew_lead" and fx["crews"] and not fx["lead_tbd"]:
        return True, None, "Every crew line has a lead"
    if a == "before":
        if fx["subs"].get("kickoff_update"):
            return True, min(s["d"] for s in fx["subs"]["kickoff_update"]), "Crew sent the Project Kickoff Update"
        ds = [d for d in docs.get("6_project_management/2_construction/1_before_pictures", []) if d]
        if ds:
            return True, min(ds), f"{len(ds)} before photos filed"
    if a == "completion":
        if fx["subs"].get("completion"):
            return True, min(s["d"] for s in fx["subs"]["completion"]), "Crew sent the completion form"
        ds = [d for d in docs.get("6_project_management/2_construction/6_project_completion", []) if d]
        if ds and m["start"] and max(ds) >= m["start"]:
            return True, min(d for d in ds if d >= m["start"]), f"{len(ds)} completion files filed"
    if a == "cost_findings" and fx["held"].get("customer"):
        rv = kickoff_review(fx, "customer")
        if rv["answered"] and not rv["cost"]:
            return True, fx["held"]["customer"], "Nothing on the checklist that usually costs money"
    return False, None, None


def _held(fx, form):
    """The kickoff call's date: entered on the checklist, else (customer call)
    the first kickoff file in the job's folder."""
    d = fx["held"].get(form)
    if not d and form == "customer":
        ds = [x for x in fx["docs"].get("6_project_management/1_kickoff", []) if x]
        d = min(ds) if ds else None
    return d


def _due(step, m, fx):
    base = {"assigned": m.get("assigned_at"), "start": m.get("start"), "end": m.get("finish") or m.get("end"),
            "customer_held": _held(fx, "customer"), "crew_held": _held(fx, "crew")}.get(step["anchor"])
    if not base:
        return None
    d = base + timedelta(days=step["offset"])
    # nothing pre-start is due before the PM was assigned
    if step["anchor"] == "start" and m.get("assigned_at") and d < m["assigned_at"]:
        d = m["assigned_at"]
    return d


def steps_for(m, fx, today):
    """Every step's state for one job."""
    out = []
    started_long_ago = bool(m["start"] and (today - m["start"]).days > GRACE_DAYS)
    for s in STEPS:
        ms = fx["ms"].get(s["key"])
        comms = [c for k in s.get("comm", ()) for c in fx["comms"].get(k, [])]
        last = comms[-1] if comms else None
        due = _due(s, m, fx)
        st, when, how, by = None, None, None, None
        if ms and ms.get("not_needed"):
            st, when, how, by = "not_needed", _d(ms["done_at"]), ms.get("note") or "Marked not needed", ms.get("by_name")
        elif ms and ms["done"]:
            st, when, how, by = "done", _d(ms["done_at"]), ms.get("note") or "Ticked", ms.get("by_name")
        elif last:
            st = "done" if last["status"] == "sent" else "not_needed"
            when, how, by = _d(last["at"]), ("Email sent" if last["status"] == "sent" else "Marked not needed"), last["by_email"]
        else:
            ok, when, how = _evidence(s, m, fx, today)
            if ok:
                st = "done"
        if st is None:
            if m["short"] and s.get("short") is False:
                st, how = "optional", "Optional on short jobs"
            elif s["key"] == "crew_offer" and fx["offer"] and fx["offer"]["status"] == "sent":
                st, how = "waiting", "Offer sent: waiting for the crew boss to accept"
            elif s["key"] == "crew_offer" and fx["offer"] and fx["offer"]["status"] == "crew_accepted":
                st, how = "waiting", "The crew boss accepted: waiting for the office to approve it in Project Setup"
            elif s["key"] == "setup_ready":
                st, how = "waiting", "Setup not finished: " + ((fx.get("status") or {}).get("why") or "steps still open")
            elif s.get("live") and s["stage"] == "pm_setup" and m["start"] and today > m["start"] + timedelta(days=GRACE_DAYS):
                st, how = "not_recorded", "Not recorded here (the job started before the app tracked it)"
            elif started_long_ago and s["stage"] in ("handoff", "precon", "day1") and not s.get("live"):
                st, how = "not_recorded", "Not recorded here (the job started before the app tracked it)"
            elif due is not None and due < TRACK_FROM and not (s.get("live") and s["stage"] == "pm_setup"):
                st, how = "not_recorded", "Not recorded here (it was due before the app tracked these steps)"
            elif due is None:
                st = "waiting"
                how = {"customer_held": "After the customer kickoff call", "crew_held": "After the crew kickoff call",
                       "assigned": "After a PM is assigned", "start": "When the job has dates",
                       "end": "When the job has dates"}.get(s["anchor"], "")
            elif due < today:
                st = "overdue"
            elif due == today:
                st = "due_today"
            elif due <= today + timedelta(days=SOON_DAYS):
                st = "due_soon"
            else:
                st = "later"
        out.append({"key": s["key"], "stage": s["stage"], "who": s["who"], "label": s["label"], "hint": s.get("hint"),
                    "due": str(due) if due else None, "state": st, "when": str(when) if when else None,
                    "how": how, "by": (by or "").strip() or None, "note": (ms or {}).get("note"),
                    "email": s.get("email"), "form": s.get("form"), "pdf": s.get("pdf"), "tab": s.get("tab"),
                    "ticked": bool(ms and (ms["done"] or ms.get("not_needed")))})
    return out


OPEN_STATES = ("overdue", "due_today", "due_soon", "later")
RANK = {"overdue": 0, "due_today": 1, "due_soon": 2, "later": 3}


def next_step(steps):
    """The PM's next open step (office steps are shown, not chased here)."""
    cand = [s for s in steps if s["state"] in OPEN_STATES and s["who"] != "office"]
    if not cand:
        return None
    return min(cand, key=lambda s: (RANK[s["state"]], s["due"] or "9999"))


def stage_of(m, steps, today, status):
    if (status or "") in ("completed", "canceled"):
        return "done"
    if any(s["key"] == "pm_complete" and s["state"] == "done" for s in steps):
        return "done"
    if not m["start"] or today < m["start"]:
        return "precon"
    fin = m["finish"] or m["end"]
    done_keys = {s["key"] for s in steps if s["state"] in ("done", "not_needed")}
    if "completion_email" in done_keys:
        return "done"
    if fin and (fin - today).days <= 2:
        return "finishing"
    return "active"


# ── crew-days: quoted vs used ───────────────────────────────────────────────
def crew_days(conn, eids, meta, today, cals=None):
    """{eid: {quoted, used, planned, worked, unconfirmed, left, sheet}}. Quoted =
    each accepted estimate's labor days from the pipeline, else its contract
    labor (less mobilization) at $1,600 a crew-day. Used / planned = the crew
    work days kept in the app (worked + past days not confirmed yet). sheet =
    Ashley's Job Schedule for the same job, a check only."""
    from app.gsync.review import _kind
    out = {e: {"quoted": 0.0, "used": 0, "planned": 0, "source": None, "estimated": False} for e in eids}
    ests = conn.execute(_q("""
        WITH latest AS (
          SELECT t.id, t.qbo_id, t.doc_number, t.customer_qbo_id, t.txn_date, t.raw_json,
                 ROW_NUMBER() OVER (PARTITION BY t.customer_qbo_id, COALESCE(t.doc_number, t.qbo_id) ORDER BY t.id DESC) rn
          FROM qbo_transactions t WHERE t.entity_type = 'Estimate' AND t.customer_qbo_id IN :ids)
        SELECT id, doc_number, customer_qbo_id AS e, txn_date FROM latest
        WHERE rn = 1 AND JSON_UNQUOTE(JSON_EXTRACT(raw_json, '$.TxnStatus')) IN ('Accepted', 'Converted', 'Closed')""", "ids"),
        {"ids": eids}).mappings().all()
    opp_days = {}
    for r in conn.execute(_q("""SELECT project_qbo_id, quote_number, labor_days FROM opportunities
                                WHERE project_qbo_id IN :ids AND labor_days > 0""", "ids"), {"ids": eids}).all():
        opp_days[(str(r[0]), str(r[1] or "").strip())] = float(r[2])
    labor = defaultdict(float)
    if ests:
        rows = conn.execute(_q("""
            SELECT transaction_id, line_level, line_key, parent_line_key, group_item_name, item_name, description,
                   COALESCE(cost_amount, amount) AS amt
            FROM qbo_sales_transaction_lines WHERE transaction_id IN :ids ORDER BY id""", "ids"),
            {"ids": [r["id"] for r in ests]}).mappings().all()
        groups = {}
        for r in rows:
            if r["line_level"] == "parent" and r["group_item_name"]:
                groups[(r["transaction_id"], r["line_key"])] = f"{r['group_item_name']} {r['description'] or ''}"
        for r in rows:
            if not (r["item_name"] or "").startswith("Contract Labor"):
                continue
            g = groups.get((r["transaction_id"], r["parent_line_key"])) if r["line_level"] == "child" else None
            txt = (g or f"{r['item_name']} {r['description'] or ''}").strip().lower()
            if txt.startswith("mobili") or " mobiliz" in txt[:40]:
                continue
            labor[r["transaction_id"]] += float(r["amt"] or 0)
    first = {}
    for r in ests:
        e = str(r["e"])
        days = opp_days.get((e, str(r["doc_number"] or "").strip()))
        if days:
            out[e]["quoted"] += days
        elif labor.get(r["id"]):
            out[e]["quoted"] += labor[r["id"]] / DEFAULT_RATE
            out[e]["estimated"] = True
        d = _d(r["txn_date"])
        if d and (e not in first or d < first[e]):
            first[e] = d
    # Used / planned come from the app (owner, 2026-11-25): the crew work days the
    # PM keeps (pm/workdays.py). Ashley's Job Schedule is shown as a check only.
    from app.pm.workdays import calendars
    cals = cals or calendars(conn, eids, today)
    for e in eids:
        t = cals[e]["totals"]
        out[e].update(used=t["used"], planned=t["planned"], worked=t["worked"], not_worked=t["not_worked"],
                      unconfirmed=t["unconfirmed"], left=t["planned_left"], extra=t["extra"],
                      source="the PM's work days" if (cals[e].get("setup_done_at") or t["worked"] or t["not_worked"])
                      else "the scheduled dates (the PM hasn't set the work days yet)")
    nums = {}
    for e, m in meta.items():
        mm = re.match(r"\s*(\d{4})\b", m.get("name") or "")
        if mm:
            nums[e] = mm.group(1)
    since = min([d for d in first.values()] + [today - timedelta(days=400)]) - timedelta(days=30)
    cells = conn.execute(text("""SELECT day, crew, job, descr, extra FROM gsync_schedule_days WHERE day >= :s"""),
                         {"s": since}).mappings().all()
    by_num = defaultdict(list)
    for c in cells:
        for n in re.findall(r"\b(\d{4})\b", c["job"] or ""):
            by_num[n].append(c)
    for e, n in nums.items():
        start = first.get(e, (meta[e]["start"] or today) - timedelta(days=60)) - timedelta(days=30)
        work = {(c["day"], (c["crew"] or "").strip()) for c in by_num.get(n, [])
                if c["day"] >= start and _kind(c["descr"] or c["extra"]) == "work"}
        if work:
            out[e]["sheet"] = {"used": sum(1 for d, _ in work if d <= today), "planned": len(work)}
    for v in out.values():
        v["quoted"] = round(v["quoted"], 1)
    return out


def _spend(eids):
    """{eid: {known, budget, pct}} from the progress snapshot (receipts and card
    entries waiting on QuickBooks count as spent)."""
    try:
        from app.progress import service as PS
        d = PS.dataset()
    except Exception:
        return {}
    want, out = set(eids), {}
    for j in d["jobs"]:
        if j["id"] in want:
            known = sum(b["known"] for b in j["buckets"])
            budget = sum(b["budget"] + b["pending"] for b in j["buckets"])
            worst = max(((b["known"] / (b["budget"] + b["pending"]), b["bucket"]) for b in j["buckets"]
                         if b["budget"] + b["pending"] > 0), default=(None, None))
            out[j["id"]] = {"known": round(known, 2), "budget": round(budget, 2),
                            "pct": round(known / budget, 3) if budget else None,
                            "lines": [{"bucket": b["bucket"], "budget": round(b["budget"] + b["pending"], 2),
                                       "spent": round(b["known"], 2), "waiting": round(b["entries"], 2),
                                       "status": b["status"], "confidence": b["confidence"]} for b in j["buckets"]],
                            "contract": round(j.get("contract") or 0, 2), "pending_contract": round(j.get("pending_contract") or 0, 2),
                            "invoiced": round(j.get("invoiced") or 0, 2), "open_ar": round(j.get("open_ar") or 0, 2),
                            "worst_line": ({"bucket": worst[1], "pct": round(worst[0], 3)} if worst[0] is not None else None)}
    return out


def _today(m, fx, today, now):
    """Today's chips for one job."""
    out = {"work_day": False, "daily": None, "customer_update": None, "receipts": 0, "flags": 0, "to_review": 0}
    for subs in fx["subs"].values():
        for s in subs:
            if s["status"] == "submitted":
                out["to_review"] += 1
                if s["red_flag"]:
                    out["flags"] += 1
    cal = fx.get("cal") or {}
    tiso = today.isoformat()
    crews_today = [c.get(tiso) for c in (cal.get("cells") or {}).values()]
    crews_today = [c for c in crews_today if c and c["state"] in ("planned", "worked", "not_worked", "extra")]
    out["crews_today"] = len([c for c in crews_today if c["state"] != "not_worked"])
    out["to_confirm"] = (cal.get("totals") or {}).get("unconfirmed", 0)
    fin = m["finish"] or m["end"]
    planned_today = bool(crews_today) if cal.get("lines") else (today.weekday() < 5)
    if m["start"] and fin and m["start"] <= today <= fin and planned_today and out["crews_today"]:
        out["work_day"] = True
        # 12/6: one Daily Update per crew line working today (app/forms/daily.py)
        from app.forms.daily import working_lines, daily_by_line
        lines = working_lines(cal, tiso) if cal.get("lines") else []
        subs_today = [s for s in fx["subs"].get("daily_update", []) if s["d"] == today]
        if lines:
            byl = daily_by_line(subs_today, lines)
            n_in = sum(1 for v in byl.values() if v)
            got = n_in == len(lines)
            out["daily_lines"] = {"in": n_in, "of": len(lines)}
        else:
            got = bool(subs_today)
        photos = sum(1 for k in ("6_project_management/2_construction/2_active_pictures",
                                 "6_project_management/2_construction/4_drawing_updates")
                     for d in fx["docs"].get(k, []) if d == today)
        out["photos"] = photos
        out["daily"] = "in" if got else ("photos" if photos else ("missing" if now.hour >= DAILY_DEADLINE_HOUR else "due"))
        sent = any(_d(c["at"]) == today and c["status"] == "sent" for c in fx["comms"].get("daily", []))
        out["customer_update"] = "sent" if sent else "due"
    return out


def _receipts_today(conn, eids, today):
    return {str(r[0]): int(r[1]) for r in conn.execute(_q("""
        SELECT project_qbo_id, COUNT(*) FROM receipts WHERE project_qbo_id IN :ids AND DATE(created_at) >= :d
        GROUP BY project_qbo_id""", "ids"), {"ids": eids, "d": today - timedelta(days=1)}).all()}


# ── board ───────────────────────────────────────────────────────────────────
@router.get("/board")
def board(all: int = 0, user=Depends(require_capability(PAGE_PM_PORTAL))):
    from app.pm.routes import pm_projects
    lst = pm_projects(all=all, user=user)
    items = lst["active"] + lst["upcoming"]
    eids = [p["qbo_id"] for p in items]
    today, now = today_local(), now_local()
    jobs = []
    done_n = 0
    if eids:
        with engine.connect() as conn:
            meta = _meta(conn, eids)
            fx = _facts(conn, eids, meta)
            from app.pm.workdays import calendars
            cals = calendars(conn, eids, today)
            for e in eids:
                fx[e]["cal"] = cals.get(e)
            days = crew_days(conn, eids, meta, today, cals)
            rec = _receipts_today(conn, eids, today)
        spend = _spend(eids)
        for p in items:
            e = p["qbo_id"]
            m = meta.get(e)
            if not m:
                continue
            st = steps_for(m, fx[e], today)
            stage = stage_of(m, st, today, p["status"])
            if stage == "done":
                done_n += 1       # the PM marked it complete: it's the office's Closeout now
                continue
            nx = next_step(st)
            td = _today(m, fx[e], today, now)
            td["receipts"] = rec.get(e, 0)
            cd = days.get(e) or {}
            overdue = sum(1 for s in st if s["state"] == "overdue" and s["who"] != "office")
            due_today = sum(1 for s in st if s["state"] == "due_today" and s["who"] != "office")
            alerts = []
            if cd.get("quoted") and cd["used"] > cd["quoted"]:
                alerts.append({"sev": "bad", "text": f"{cd['used']} crew-days used, {cd['quoted']:g} quoted"})
            elif cd.get("quoted") and cd["used"] >= 0.9 * cd["quoted"] and stage != "precon":
                alerts.append({"sev": "warn", "text": f"{cd['used']} of {cd['quoted']:g} quoted crew-days used"})
            sp = spend.get(e)
            if sp and sp.get("worst_line") and sp["worst_line"]["pct"] >= 0.8 and stage != "precon":
                alerts.append({"sev": "bad" if sp["worst_line"]["pct"] > 1 else "warn",
                               "text": f"{sp['worst_line']['bucket']} at {round(sp['worst_line']['pct'] * 100)}% of budget"})
            if m["finish"] and today > m["finish"]:
                alerts.append({"sev": "bad", "text": "Past the last day: mark it complete, or add days"})
            if td.get("to_confirm", 0) >= 3 and stage != "precon":
                alerts.append({"sev": "warn", "text": f"{td['to_confirm']} crew-days to confirm"})
            sst = fx[e].get("status") or {}
            setup_open = (sst.get("why") or "Setup not finished") if sst.get("status") == "setup" else None
            score = overdue * 3 + due_today * 2 + td["flags"] * 5 + (3 if td["daily"] == "missing" else 0) + \
                sum(4 if a["sev"] == "bad" else 2 for a in alerts)
            jobs.append({**p, "stage": stage, "next": nx, "overdue": overdue, "due_today": due_today,
                         "work_days": m["work_days"], "short": m["short"], "finish": str(m["finish"]) if m["finish"] else None,
                         "crew_days": cd, "spend": sp, "today": td, "alerts": alerts, "attention": score,
                         "setup_open": setup_open, "needs_review": bool(sst.get("needs_review")),
                         "steps_done": sum(1 for s in st if s["state"] in ("done", "not_needed")),
                         "steps_total": sum(1 for s in st if s["state"] not in ("optional", "not_recorded"))})
    order = {"active": 0, "finishing": 1, "precon": 2, "done": 3}
    jobs.sort(key=lambda j: (-j["attention"], order.get(j["stage"], 9), j["start_date"] or "9999"))
    summary = {
        "overdue": sum(j["overdue"] for j in jobs),
        "due_today": sum(j["due_today"] for j in jobs),
        "emails_due": sum(1 for j in jobs if j["next"] and j["next"].get("email") and j["next"]["state"] in ("overdue", "due_today")),
        "daily_missing": sum(1 for j in jobs if j["today"]["daily"] == "missing"),
        "to_review": sum(j["today"]["to_review"] for j in jobs),
        "flags": sum(j["today"]["flags"] for j in jobs),
        "alerts": sum(len(j["alerts"]) for j in jobs),
        "updates_due": sum(1 for j in jobs if j["today"]["customer_update"] == "due"),
        "to_confirm": sum(j["today"].get("to_confirm", 0) for j in jobs if j["stage"] != "precon"),
        "not_ready": sum(1 for j in jobs if j["setup_open"]),
        "completed": done_n,
    }
    counts = {k: sum(1 for j in jobs if j["stage"] == k) for k in ("precon", "active", "finishing")}
    return {"pm": lst["pm"], "scope": lst["scope"], "today": str(today), "now": now.strftime("%H:%M"),
            "deadline_hour": DAILY_DEADLINE_HOUR, "jobs": jobs, "summary": summary, "counts": counts}


# ── one job ─────────────────────────────────────────────────────────────────
def _job_bundle(conn, eid):
    meta = _meta(conn, [eid])
    if eid not in meta:
        raise HTTPException(status_code=404, detail="Project not found")
    fx = _facts(conn, [eid], meta)
    return meta[eid], fx[eid]


def pm_summary(conn, eid):
    """One job's project-management status for office pages (All Projects card):
    stage, steps done / counted, overdue, next PM step, PM-complete date."""
    from app.billing.routes import _canonical_status
    meta = _meta(conn, [eid])
    if eid not in meta:
        return None
    today = today_local()
    m = meta[eid]
    fx = _facts(conn, [eid], meta)[eid]
    st = steps_for(m, fx, today)
    counted = [s for s in st if s["state"] not in ("optional", "not_recorded")]
    nxt = next_step(st)
    stage = stage_of(m, st, today, _canonical_status(conn, eid))
    return {"stage": stage, "stage_label": {"precon": "Pre-con", "active": "Active", "finishing": "Finishing", "done": "Done"}.get(stage, stage),
            "done": sum(1 for s in counted if s["state"] in ("done", "not_needed")), "total": len(counted),
            "overdue": sum(1 for s in st if s["state"] == "overdue"),
            "next": nxt["label"] if nxt else None,
            "completed_on": str(fx["pm"].get("completed_on") or "") or None}


def _setup_state(conn, eid):
    """Project Setup's steps for one job (the same rows Setup shows): what's still
    open and Setup's flags (e.g. the Job Schedule shows a different crew). None if
    Setup can't place the job (then the board's rule applies)."""
    from datetime import date as _date
    from fastapi import HTTPException as _HE
    from app.setup import routes as SR
    try:
        o, d = SR._one(conn, eid)
        r = SR._row(o, d, _date.today())
    except _HE:
        return None
    open_ = [{"key": x["key"], "label": x["label"], "state": x["state"]} for x in r["steps"] if x["state"] in ("todo", "waiting", "review")]
    return {"key": r["key"], "done": r["done"], "total": r["total"], "open": open_,
            "review": any(x["state"] == "review" for x in r["steps"]),
            "flags": [{"tone": f["tone"], "text": f["text"]} for f in r.get("flags") or []]}


@router.get("/project/{eid}/lifecycle")
def lifecycle(eid: str, user=Depends(require_capability(PAGE_PM_PORTAL))):
    from app.billing.routes import _canonical_status
    today, now = today_local(), now_local()
    with engine.connect() as conn:
        m, fx = _job_bundle(conn, eid)
        status = _canonical_status(conn, eid)
        from app.pm.workdays import calendars
        cal = calendars(conn, [eid], today)[eid]
        fx["cal"] = cal
        fx["setup"] = _setup_state(conn, eid)
        cd = crew_days(conn, [eid], {eid: m}, today, {eid: cal})[eid]
        rec = _receipts_today(conn, [eid], today).get(eid, 0)
        msgs = conn.execute(text("""SELECT id, kind, status, to_addr, subject, note, by_email, at FROM project_comms
                                    WHERE entity_id = :e ORDER BY at DESC LIMIT 60"""), {"e": eid}).mappings().all()
        ranges = conn.execute(text("""
            SELECT psi.id, psi.start_date, psi.end_date, psi.overage_days, psi.status, ph.name AS package, ph.seq
            FROM project_schedule_items psi JOIN projects p ON p.id = psi.project_id
            JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
            LEFT JOIN project_phases ph ON ph.id = psi.package_id
            WHERE qc.qbo_id = :e AND COALESCE(psi.status, '') <> 'canceled' AND psi.start_date IS NOT NULL
            ORDER BY psi.start_date, psi.id"""), {"e": eid}).mappings().all()
        ests = conn.execute(text("""
            WITH latest AS (
              SELECT t.*, ROW_NUMBER() OVER (PARTITION BY COALESCE(t.doc_number, t.qbo_id) ORDER BY t.id DESC) rn
              FROM qbo_transactions t WHERE t.entity_type = 'Estimate' AND t.customer_qbo_id = :e)
            SELECT qbo_id, doc_number, total_amt, txn_date, JSON_UNQUOTE(JSON_EXTRACT(raw_json, '$.TxnStatus')) AS st
            FROM latest WHERE rn = 1 ORDER BY txn_date, id"""), {"e": eid}).mappings().all()
        # change orders for the PM (phase 2): Setup's rule for which estimate is the
        # original, Billing's rule for invoiced (an invoice line links to it), and the
        # estimate's own package dates
        import json as _json
        from app.billing.invoice_dates import change_order_ids
        from app.packages.service import dates_by_estimate
        co_ids = change_order_ids(conn, eid)
        invoiced = set()
        for (raw,) in conn.execute(text("""SELECT raw_json FROM qbo_transactions
                                        WHERE entity_type = 'Invoice' AND customer_qbo_id = :e"""), {"e": eid}).all():
            try:
                inv = _json.loads(raw) if isinstance(raw, str) else (raw or {})
            except ValueError:
                continue
            for ln in inv.get("Line") or []:
                for lt in ln.get("LinkedTxn") or []:
                    if lt.get("TxnType") == "Estimate":
                        invoiced.add(str(lt.get("TxnId")))
            for lt in inv.get("LinkedTxn") or []:
                if lt.get("TxnType") == "Estimate":
                    invoiced.add(str(lt.get("TxnId")))
        est_dates = dates_by_estimate(conn, [eid])
    st = steps_for(m, fx, today)
    td = _today(m, fx, today, now)
    td["receipts"] = rec
    stages = []
    for k, label, when in STAGES:
        ss = [s for s in st if s["stage"] == k]
        stages.append({"key": k, "label": label, "when": when, "steps": ss})
    return {
        "job": {"id": eid, "name": m["name"], "status": status, "start": str(m["start"]) if m["start"] else None,
                "end": str(m["end"]) if m["end"] else None, "finish": str(m["finish"]) if m["finish"] else None,
                "overage": m["overage"], "work_days": m["work_days"], "short": m["short"],
                "assigned_at": str(m["assigned_at"]) if m["assigned_at"] else None,
                "stage": stage_of(m, st, today, status)},
        "today_date": str(today), "deadline_hour": DAILY_DEADLINE_HOUR,
        "stages": stages, "next": next_step(st),
        "crew_days": cd, "spend": _spend([eid]).get(eid), "today": td,
        "setup": fx.get("setup"),
        "ready": {"status": (fx.get("status") or {}).get("status"), "why": (fx.get("status") or {}).get("why"),
                  "needs_review": bool((fx.get("status") or {}).get("needs_review"))},
        "pm": {"setup_done_at": str(fx["pm"].get("setup_done_at") or "") or None,
               "completed_on": str(fx["pm"].get("completed_on") or "") or None, "completed_by": fx["pm"].get("completed_by"),
               "complete_note": fx["pm"].get("complete_note")},
        "ranges": [{"start": str(r["start_date"]), "end": str(r["end_date"]), "overage": int(r["overage_days"] or 0),
                    "package": r["package"] or (f"Package {r['seq']}" if r["seq"] else None)} for r in ranges],
        "estimates": [{"doc": r["doc_number"], "total": float(r["total_amt"] or 0), "date": str(r["txn_date"]) if r["txn_date"] else None,
                       "status": r["st"] or "", "co": str(r["qbo_id"]) in co_ids, "invoiced": str(r["qbo_id"]) in invoiced,
                       "work": {k: (str(v) if v else None) for k, v in (est_dates.get((eid, str(r["qbo_id"]))) or {}).items()
                                if k in ("start", "end", "finish")} or None} for r in ests],
        "customer_review": kickoff_review(fx, "customer"), "crew_review": kickoff_review(fx, "crew"),
        "messages": [{**dict(r), "at": str(r["at"]),
                      "label": (EMAIL_KINDS.get(r["kind"]) or {}).get("label") or r["kind"].replace("_", " ")} for r in msgs],
    }


class StepIn(BaseModel):
    key: str
    state: str                  # done | not_needed | open
    note: Optional[str] = None


@router.post("/project/{eid}/step")
def set_step(eid: str, body: StepIn, user=Depends(require_capability(PAGE_PM_PORTAL))):
    if body.key not in STEP_BY_KEY:
        raise HTTPException(status_code=400, detail="Unknown step")
    if body.state not in ("done", "not_needed", "open"):
        raise HTTPException(status_code=400, detail="state must be done, not_needed or open")
    uid = user.get("id")
    done = 1 if body.state == "done" else 0
    nn = 1 if body.state == "not_needed" else 0
    stamp = "NOW()" if body.state != "open" else "NULL"
    note = (body.note or "").strip()[:500] or None
    with engine.begin() as conn:
        if not conn.execute(text("SELECT 1 FROM qbo_customers WHERE qbo_id = :e"), {"e": eid}).scalar():
            raise HTTPException(status_code=404, detail="Project not found")
        old = conn.execute(text("SELECT done, not_needed, note FROM project_milestones WHERE entity_id = :e AND milestone_key = :k"),
                           {"e": eid, "k": body.key}).mappings().first()
        if old:
            conn.execute(text(f"""UPDATE project_milestones SET done = :d, not_needed = :n, note = :note,
                                  done_by_user_id = :u, done_at = {stamp} WHERE entity_id = :e AND milestone_key = :k"""),
                         {"d": done, "n": nn, "note": note, "u": uid if body.state != "open" else None, "e": eid, "k": body.key})
        else:
            conn.execute(text(f"""INSERT INTO project_milestones (entity_id, milestone_key, done, not_needed, done_by_user_id, done_at, note)
                                  VALUES (:e, :k, :d, :n, :u, {stamp}, :note)"""),
                         {"e": eid, "k": body.key, "d": done, "n": nn, "u": uid if body.state != "open" else None, "note": note})
    record_audit(user, "pm.lifecycle_step", "project", eid, STEP_BY_KEY[body.key]["label"],
                 {"key": body.key, "state": body.state, "note": note,
                  "was": ({"done": bool(old["done"]), "not_needed": bool(old["not_needed"])} if old else None)})
    from app.pm.dashboard import bust
    bust()
    return {"ok": True}


# ── email composer ──────────────────────────────────────────────────────────
def _bullets(items, empty="   - "):
    return "\n".join(f"   - {i}" for i in items) if items else empty


def compose(conn, eid, kind):
    """A ready-to-send email: Leo's templates (shared with Running Jobs) filled
    from the job, the kickoff checklists and the contacts."""
    from app.running.routes import _crews, _comms, _folders, _people, _parts, _templates
    m, fx = _job_bundle(conn, eid)
    crews = _crews(conn, [eid]).get(eid, [])
    comms = _comms(conn, [eid]).get(eid, [])
    # Photo links go to the customer portal, not Drive (owner, 2026-11-25).
    portal = portal_link(conn, eid)
    folders = {k: f"{portal['url']}&photos={k}" for k in ("progress", "before", "completion")}
    opp, proj, pm, signer = _people(conn, eid)
    j = {"name": m["name"]}
    tpl = _templates(j, opp, proj, pm, signer, crews, folders, comms)
    num, company, place = _parts(m["name"], opp)
    head = f"{company} - {place}" if place else company
    q = f" Quote #{num}" if num else ""
    client = (opp or {}).get("first_name") or ((opp or {}).get("full_name") or "").split(" ")[0] or "[client name]"
    sig = f"\n\n{pm['first_name']} {pm['last_name']}\nOnPoint Installers" if pm else "\n\nOnPoint Installers"
    out = None
    if kind == "customer_kickoff":
        rv = kickoff_review(fx, "customer")
        items = [o["text"] for o in rv["open"] if o["kind"] == "confirm"] + \
                [o["text"].replace(": not answered yet", ": please confirm") for o in rv["open"] if o["kind"] == "blank"][:8]
        out = dict(tpl["customer_kickoff"])
        out["body"] = (f"Hello, {client},\n\nThank you for taking the time to go over the {head} project. Please see the attached "
                       f"kickoff checklist filled out on the call. We just need confirmation for the following:\n{_bullets(items)}\n\n"
                       "Feel free to call or text me with any questions or concerns.\n\nThank you," + sig)
        out["open_items"] = rv["open"]
        out["cost"] = rv["cost"]
    elif kind == "crew_kickoff":
        notes = []
        for key, label in (("work_hours", "Work hours"), ("propane_allowed", "Propane & gas allowed"),
                           ("temperatures", "Temperature"), ("safety_orientations", "Site safety orientation"),
                           ("ear_eye_protection", "Ear or eye protection"), ("anchor_size", "Anchor size"),
                           ("anchors_per_baseplate", "Anchors per baseplate"), ("anchor_ft_lbs", "Anchor torque (ft-lbs)"),
                           ("dock_door_number", "Dock door #"), ("onsite_contact", "Onsite contact")):
            v = _answer(fx, "crew", key)
            if v:
                note = _answer(fx, "crew", f"{key}__note")
                shown = {"Y": "Yes", "N": "No"}.get(v.upper(), v)
                notes.append(f"{label}: {shown}{f' ({note})' if note else ''}")
        out = dict(tpl["crew_kickoff"])
        boss = ", ".join(c["boss"] for c in crews if c.get("boss")) or "[crew boss]"
        out["body"] = (f"Hello, {boss},\n\nThank you for taking the time to go over the {head} project. Please see the attached "
                       "kickoff checklist and the Crew Expectations sheet. Make sure we pay attention to the following:\n"
                       f"{_bullets(notes)}\n\nFeel free to call or text me with any questions or concerns.\n\nThank you," + sig)
        out["attach"] = "Crew Kickoff checklist (PDF) + Crew Expectations sheet"
    elif kind == "start_confirm":
        start = m["start"].strftime("%A, %B %-d") if m["start"] else "[start date]"
        out = {"to": (opp or {}).get("email") or "", "subject": f"Start Confirmation: {head}{q}", "body":
               f"Hello, {client},\n\nI'm confirming the {head} project start on {start}. Please confirm:\n"
               "   - The start date still works and the work area will be clear\n"
               "   - The material delivery date (and how many trucks)\n"
               "   - The onsite contact for the first day\n\n"
               "If anything has changed, please let me know as soon as possible so we can adjust the crew's schedule.\n\n"
               "Thank you," + sig}
    elif kind in tpl:
        out = dict(tpl[kind])
    if out is None:
        raise HTTPException(status_code=400, detail="Unknown email")
    # who to send it to: the job's contacts and its crew bosses
    from app.pm.contacts import _contacts, _crews as _crew_contacts, main_ids
    p = conn.execute(text("SELECT id, email, parent_qbo_id FROM qbo_customers WHERE qbo_id = :e"), {"e": eid}).mappings().first()
    people = []
    main = main_ids(conn, eid)
    if p:
        people += [{"name": c["name"], "email": c["email"], "role": c["title"] or "Site contact", "main": c["id"] in main}
                   for c in _contacts(conn, p["id"]) if c["email"]]
        if p["parent_qbo_id"]:
            par = conn.execute(text("SELECT id FROM qbo_customers WHERE qbo_id = :e"), {"e": p["parent_qbo_id"]}).scalar()
            if par:
                people += [{"name": c["name"], "email": c["email"], "role": c["title"] or "Customer", "main": c["id"] in main}
                           for c in _contacts(conn, par) if c["email"]]
        for g in _crew_contacts(conn, p["id"], eid):
            if g["boss"].get("email"):
                people.append({"name": g["boss"]["name"], "email": g["boss"]["email"], "role": f"Crew boss · {g['company']}"})
    if opp and opp.get("email") and not any(x["email"] == opp["email"] for x in people):
        people.insert(0, {"name": opp.get("full_name") or opp["email"], "email": opp["email"], "role": "Quote contact"})
    # 12/6: customer emails go to the job's main contact(s) when the PM picked any
    if kind != "crew_kickoff" and any(x.get("main") for x in people):
        out["to"] = ", ".join(x["email"] for x in people if x.get("main"))
    people.sort(key=lambda x: not x.get("main"))
    if kind == "crew_kickoff" and not out.get("to"):
        bosses = [x["email"] for x in people if x["role"].startswith("Crew boss")]
        out["to"] = ", ".join(bosses)
    step = EMAIL_KINDS.get(kind) or {}
    last = next((c for c in reversed(comms) if c["kind"] == kind and c["status"] == "sent"), None)
    return {**out, "kind": kind, "label": step.get("label"), "pdf": step.get("pdf"), "people": people, "portal": portal,
            "last_sent": ({"at": last["at"], "by": last["by_email"], "to": last["to_addr"]} if last else None),
            "job": {"id": eid, "name": m["name"]}}


def portal_link(conn, eid):
    """The customer portal link for the job's photos and whether the customer
    has portal access yet (a private link made on the Customer Portal page)."""
    from app import mailer
    chain, pq, guard = [], eid, 0
    while pq and guard < 10:
        chain.append(str(pq))
        pq = conn.execute(text("SELECT parent_qbo_id FROM qbo_customers WHERE qbo_id = :e"), {"e": pq}).scalar()
        guard += 1
    n = 0
    if len(chain) > 1:
        n = conn.execute(text("""SELECT COUNT(*) FROM customer_portal_access WHERE active = 1
                                 AND (expires_at IS NULL OR expires_at > NOW()) AND customer_qbo_id IN :c""").bindparams(
            bindparam("c", expanding=True)), {"c": chain[1:]}).scalar() or 0
    return {"url": f"{mailer.app_base_url()}/#/client?p={eid}", "has_access": n > 0, "links": int(n)}


@router.get("/project/{eid}/email/{kind}")
def get_email(eid: str, kind: str, user=Depends(require_capability(PAGE_PM_PORTAL))):
    if kind not in EMAIL_KINDS:
        raise HTTPException(status_code=400, detail="Unknown email")
    with engine.connect() as conn:
        return compose(conn, eid, kind)


class EmailIn(BaseModel):
    status: str = "sent"            # sent | not_needed
    to: Optional[str] = None
    cc: Optional[str] = None
    subject: Optional[str] = None
    body: Optional[str] = None
    note: Optional[str] = None
    file_pdf: bool = True


def _safe(s):
    return re.sub(r"[^A-Za-z0-9 ._-]+", "", s or "").strip()[:80] or "email"


@router.post("/project/{eid}/email/{kind}")
def record_email(eid: str, kind: str, body: EmailIn, user=Depends(require_capability(PAGE_PM_PORTAL))):
    """Record the email as sent (from the PM's own email app) or not needed. A
    sent email is filed to the job's '7 Notes' folder as an .eml; a kickoff
    recap also files the checklist PDF to '1 Kickoff'."""
    if kind not in EMAIL_KINDS:
        raise HTTPException(status_code=400, detail="Unknown email")
    if body.status not in ("sent", "not_needed"):
        raise HTTPException(status_code=400, detail="status must be sent or not_needed")
    note = (body.note or "").strip()
    if body.cc:
        note = (f"CC: {body.cc.strip()}" + (f" · {note}" if note else ""))
    with engine.begin() as conn:
        if not conn.execute(text("SELECT 1 FROM qbo_customers WHERE qbo_id = :e"), {"e": eid}).scalar():
            raise HTTPException(status_code=404, detail="Project not found")
        new_id = conn.execute(text("""INSERT INTO project_comms (entity_id, kind, status, to_addr, subject, body, note, by_user_id, by_email)
                                      VALUES (:e, :k, :s, :t, :sub, :b, :n, :u, :em)"""),
                              {"e": eid, "k": kind, "s": body.status, "t": (body.to or None), "sub": (body.subject or None),
                               "b": (body.body or None), "n": (note[:512] or None), "u": user.get("id"),
                               "em": user.get("email")}).lastrowid
    filed = []
    if body.status == "sent":
        from app.documents.routes import store_document_bytes
        try:
            msg = EmailMessage()
            msg["From"] = user.get("email") or "OnPoint Installers"
            msg["To"] = body.to or ""
            if body.cc:
                msg["Cc"] = body.cc
            msg["Subject"] = body.subject or ""
            msg["Date"] = now_local().strftime("%a, %d %b %Y %H:%M:%S %z")
            msg.set_content(body.body or "")
            fn = f"{today_local():%Y-%m-%d} {_safe(body.subject or kind)}.eml"
            filed.append({"folder": "7 Notes", "id": store_document_bytes(
                "project", eid, "7_notes", fn, bytes(msg), "message/rfc822", user.get("id"))})
        except Exception as ex:      # filing is a convenience; the record above is what counts
            filed.append({"error": f"Couldn't file the copy: {ex}"})
        form = (EMAIL_KINDS.get(kind) or {}).get("pdf")
        if form and body.file_pdf:
            try:
                pdf, name = checklist_pdf_bytes(eid, form, user)
                filed.append({"folder": "1 Kickoff", "id": store_document_bytes(
                    "project", eid, "6_project_management/1_kickoff", name, pdf, "application/pdf", user.get("id"))})
            except Exception as ex:
                filed.append({"error": f"Couldn't file the checklist PDF: {ex}"})
    record_audit(user, "pm.email", "project", eid, body.subject,
                 {"kind": kind, "status": body.status, "to": body.to, "cc": body.cc, "comm_id": new_id})
    return {"ok": True, "id": new_id, "filed": filed}


# ── kickoff checklist PDF ───────────────────────────────────────────────────
def _h(s):
    return (str(s or "").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;"))


def checklist_pdf_bytes(eid, form, user):
    from xhtml2pdf import pisa
    from app.kickoff.routes import get_form
    d = get_form(eid, form, user)
    resp, held = d["responses"], d.get("held_date")
    rows = []
    for sec in d["form"]["sections"]:
        if sec.get("title"):
            rows.append(f'<tr><td colspan="2" class="sec">{_h(sec["title"])}</td></tr>')
        for f in sec["fields"]:
            if f["type"] == "label":
                rows.append(f'<tr><td colspan="2" class="sub">{_h(f["label"])}</td></tr>')
                continue
            v = resp.get(f["key"])
            if v is None and f["key"] in d.get("suggestions", {}):
                v = d["suggestions"][f["key"]]["value"]
            shown = {"Y": "Yes", "N": "No"}.get(str(v or "").upper(), v or "")
            note = resp.get(f"{f['key']}__note")
            if note:
                shown = f"{shown} · {note}" if shown else note
            cls = ' class="no"' if str(v or "").upper() == "N" else ""
            label = _h(f["label"]) + (f'<br/><span class="hint">{_h(f["hint"])}</span>' if f.get("hint") else "")
            rows.append(f'<tr><td class="q">{label}</td><td{cls}>{_h(shown) or "&nbsp;"}</td></tr>')
    title = d["form"]["label"]
    html = f"""<html><head><meta charset="utf-8"/><style>
      @page {{ size: letter; margin: 1.6cm 1.5cm; }}
      body {{ font-family: Helvetica; font-size: 9.5pt; color: #111827; }}
      h1 {{ font-size: 15pt; margin: 0 0 2pt 0; color: #2f5a41; }}
      .meta {{ color: #555; font-size: 9pt; margin-bottom: 8pt; }}
      table {{ width: 100%; border-collapse: collapse; }}
      td {{ border-bottom: 0.5pt solid #d4d8dd; padding: 3pt 4pt; vertical-align: top; }}
      td.q {{ width: 55%; color: #333; }}
      td.sec {{ background: #e8efe9; font-weight: bold; color: #2f5a41; padding-top: 5pt; }}
      td.sub {{ font-weight: bold; color: #555; }}
      td.no {{ color: #b91c1c; font-weight: bold; }}
      .hint {{ color: #888; font-size: 8pt; }}
    </style></head><body>
      <h1>{_h(title)}</h1>
      <div class="meta">{_h(d["entity"]["name"])} · {_h(d["entity"].get("customer_name") or "")}
        {f" · Call held {_h(held)}" if held else ""} · Printed {today_local():%b %-d, %Y}</div>
      <table>{"".join(rows)}</table>
      <div class="meta" style="margin-top:10pt">OnPoint Installers</div>
    </body></html>"""
    out = io.BytesIO()
    res = pisa.CreatePDF(src=html, dest=out, encoding="utf-8")
    if res.err:
        raise HTTPException(status_code=500, detail="Couldn't make the PDF")
    num = re.match(r"\s*(\d{3,6})", d["entity"]["name"] or "")
    name = f"{num.group(1) + ' ' if num else ''}{title} {today_local():%Y-%m-%d}.pdf"
    return out.getvalue(), name


@router.get("/project/{eid}/checklist/{form}.pdf")
def checklist_pdf(eid: str, form: str, user=Depends(require_capability(PAGE_PM_PORTAL))):
    if form not in ("customer", "crew"):
        raise HTTPException(status_code=400, detail="Unknown checklist")
    pdf, name = checklist_pdf_bytes(eid, form, user)
    return Response(content=pdf, media_type="application/pdf",
                    headers={"Content-Disposition": f'inline; filename="{name}"'})
