"""
The crews' work days, kept in the app (owner, 2026-11-25): after the office sets
a job up, the PM sets up how it's managed (which days each crew works, weekend
work, days off), then confirms each day as worked or not worked as the job runs.
This record is what replaces Ashley's Job Schedule sheet for running jobs: crew-days
used, extra days and (later) crew pay come from it. The sheet stays a check only.

Plan for one crew line (an active project_schedule_item_work_crews row):
  its schedule line's dates (the job's last line runs through its overage days),
  every day, weekends included unless the job or the date range has weekends off,
  less the line's days off (non_working) and the crew's time off (crew_time_off),
  then the PM's changes (project_crew_days.planned: 1 added, 0 taken off).
Worked: project_crew_days.worked (PM, 1/0 with a reason), else a Daily Update the
crew sent that day, else unconfirmed (a past planned day counts as used until the
PM says the crew didn't work it).

A day the PM adds outside the crew line's dates is a date change: it goes to
Project Setup's re-review queue and the office is alerted, so the schedule, crew
pay and Cash Flow are updated by the office (never silently).

  GET  /api/pm/project/{e}/workdays
  POST /api/pm/project/{e}/workdays          {changes: [{row, day, planned?, worked?, reason?, note?}], weekends?}
  POST /api/pm/project/{e}/workdays/confirm  management setup done (work days and forms set)
  GET  /api/pm/project/{e}/changes           changes the office made to the job
  POST /api/pm/project/{e}/complete          {note}: the PM marks the job complete -> Closeout
  DELETE /api/pm/project/{e}/complete        reopen (until Closeout closes the job)
"""
import json
from collections import defaultdict
from datetime import date, timedelta
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app.audit import record_audit
from app.auth import require_capability
from app.db import engine
from app.permissions import PAGE_PM_PORTAL

router = APIRouter(prefix="/api/pm", tags=["pm-workdays"])

REASONS = [
    ("weather", "Weather"),
    ("customer_delay", "Customer delay or site not ready"),
    ("material", "Material late, short or damaged"),
    ("equipment", "Equipment down"),
    ("crew_pulled", "Crew pulled to another job"),
    ("crew_unavailable", "Crew unavailable"),
    ("holiday", "Holiday"),
    ("other", "Other"),
]
REASON_LABEL = dict(REASONS)


def _q(sql, *names):
    return text(sql).bindparams(*[bindparam(n, expanding=True) for n in names])


def _d(v):
    if v is None:
        return None
    if isinstance(v, date):
        return v
    try:
        return date.fromisoformat(str(v)[:10])
    except ValueError:
        return None


def _today():
    from app.pm.lifecycle import today_local
    return today_local()


# Days before the app tracked crew days count as worked from the schedule
# (nobody confirms history); from this date on, a past day needs confirming.
from app.pm.lifecycle import TRACK_FROM  # noqa: E402


# ── reading ─────────────────────────────────────────────────────────────────
def pm_status(conn, eids):
    out = {}
    for r in conn.execute(_q("SELECT * FROM project_pm_status WHERE entity_id IN :e", "e"), {"e": list(eids)}).mappings():
        out[str(r["entity_id"])] = dict(r)
    return out


def crew_lines(conn, eids):
    """{eid: [crew line]}: active crew rows on live schedule lines, with the line's
    dates and days off. The job's last line runs through its overage days."""
    from app.projects.service import _parse_non_working
    rows = conn.execute(_q("""
        SELECT qc.qbo_id AS e, psi.id AS item_id, psi.start_date, psi.end_date, psi.overage_days, psi.non_working,
               swc.id AS row_id, swc.work_crew_id, swc.company_id, swc.lead_crew_id, swc.slot_code, swc.is_primary
        FROM qbo_customers qc JOIN projects p ON p.qbo_customer_id = qc.id
        JOIN project_schedule_items psi ON psi.project_id = p.id
        JOIN project_schedule_item_work_crews swc ON swc.schedule_item_id = psi.id AND swc.unassigned_at IS NULL
        WHERE qc.qbo_id IN :e AND COALESCE(psi.status, '') <> 'canceled'
          AND psi.start_date IS NOT NULL AND psi.end_date IS NOT NULL
        ORDER BY psi.start_date, psi.id, swc.is_primary DESC, swc.id""", "e"), {"e": list(eids)}).mappings().all()
    crews = {int(r["id"]): dict(r) for r in conn.execute(text(
        "SELECT id, name, parent_id, boss_name FROM work_crews")).mappings()}
    last_end = {}
    for r in rows:
        e = str(r["e"])
        if e not in last_end or (r["end_date"], r["item_id"]) > last_end[e][:2]:
            last_end[e] = (r["end_date"], r["item_id"], int(r["overage_days"] or 0))
    out = defaultdict(list)
    for r in rows:
        e = str(r["e"])
        co, lead = r["company_id"], r["lead_crew_id"]
        wc = crews.get(int(r["work_crew_id"])) if r["work_crew_id"] else None
        if co is None and wc:
            co, lead = (wc["parent_id"], wc["id"]) if wc["parent_id"] else (wc["id"], None)
        cname = (crews.get(int(co)) or {}).get("name") if co else None
        lname = (crews.get(int(lead)) or {}).get("name") if lead else None
        end = r["end_date"]
        if last_end[e][1] == r["item_id"]:
            end = end + timedelta(days=last_end[e][2])
        nw = _parse_non_working(r["non_working"]) or {}
        out[e].append({"row": int(r["row_id"]), "item_id": r["item_id"], "company_id": int(co) if co else None,
                       "lead_id": int(lead) if lead else None, "company": cname or "Crew", "lead": lname,
                       "slot": r["slot_code"], "start": r["start_date"], "end": end, "planned_end": r["end_date"],
                       "days_off": set(nw.get("dates") or []), "weekends_off": bool(nw.get("weekends_off"))})
    return out


def _time_off(conn, company_ids):
    if not company_ids:
        return []
    rows = conn.execute(_q("""SELECT company_id, crew_id, lead_ids, start_date, end_date FROM crew_time_off
                              WHERE company_id IN :c OR crew_id IN :c""", "c"), {"c": list(company_ids)}).mappings().all()
    out = []
    for r in rows:
        leads = r["lead_ids"]
        if isinstance(leads, (bytes, str)):
            try:
                leads = json.loads(leads)
            except ValueError:
                leads = None
        out.append({"company": r["company_id"] or r["crew_id"], "leads": set(int(x) for x in (leads or [])),
                    "start": _d(r["start_date"]), "end": _d(r["end_date"])})
    return out


def _off(t_off, line, d):
    for t in t_off:
        if t["company"] == line["company_id"] and t["start"] and t["end"] and t["start"] <= d <= t["end"]:
            if not t["leads"] or (line["lead_id"] and line["lead_id"] in t["leads"]):
                return True
    return False


def _daily_by_crew(conn, eids):
    """{(eid, lead_or_company_id, day)} from crew Daily Updates that say which crew sent them."""
    out = set()
    for r in conn.execute(_q("""SELECT project_qbo_id, crew_context, COALESCE(report_date, DATE(submitted_at)) AS d
                                FROM form_submissions WHERE project_qbo_id IN :e AND form_code = 'daily_update'""", "e"),
                          {"e": list(eids)}).mappings():
        ctx = r["crew_context"]
        try:
            ctx = json.loads(ctx) if isinstance(ctx, (str, bytes)) else (ctx or {})
        except ValueError:
            ctx = {}
        for k in ("crew_id", "lead_id", "company_id", "work_crew_id"):
            if ctx.get(k):
                out.add((str(r["project_qbo_id"]), int(ctx[k]), _d(r["d"])))
    return out


def calendars(conn, eids, today=None):
    """{eid: {"lines": [...], "cells": {row: {iso: cell}}, "totals": {...}}} for the jobs."""
    today = today or _today()
    eids = [str(e) for e in eids]
    lines = crew_lines(conn, eids)
    st = pm_status(conn, eids)
    ov = defaultdict(dict)
    for r in conn.execute(_q("""SELECT entity_id, crew_row_id, day, planned, worked, reason, note, source, updated_by_email, updated_at
                                FROM project_crew_days WHERE entity_id IN :e""", "e"), {"e": eids}).mappings():
        ov[str(r["entity_id"])][(int(r["crew_row_id"]), r["day"])] = dict(r)
    t_off = _time_off(conn, {l["company_id"] for ls in lines.values() for l in ls if l["company_id"]})
    sent = _daily_by_crew(conn, eids)
    out = {}
    for e in eids:
        # 12/11 decision (owner + Ashley): weekends count as work days on every job
        # unless marked off: per job by the PM's switch, per date range by Setup's
        # "weekends off". No row yet = weekends on.
        ww = (st.get(e) or {}).get("work_weekends")
        weekends = True if ww is None else bool(ww)
        ls = lines.get(e, [])
        cells, tot = {}, {"planned": 0, "planned_left": 0, "worked": 0, "not_worked": 0, "unconfirmed": 0,
                          "assumed": 0, "extra": 0, "outside": 0, "used": 0}
        for l in ls:
            c, lt = {}, {"planned": 0, "worked": 0, "not_worked": 0, "unconfirmed": 0, "assumed": 0, "left": 0}
            days = set()
            d = l["start"]
            while d <= l["end"]:
                days.add(d)
                d += timedelta(days=1)
            days |= {k[1] for k in ov[e] if k[0] == l["row"]}
            for d in sorted(days):
                o = ov[e].get((l["row"], d)) or {}
                in_range = l["start"] <= d <= l["end"]
                default = (in_range and (d.weekday() < 5 or (weekends and not l["weekends_off"]))
                           and d.isoformat() not in l["days_off"]
                           and not _off(t_off, l, d))
                planned = default if o.get("planned") is None else bool(o["planned"])
                w = o.get("worked")
                src = o.get("source") if w is not None else None
                if w is None and ((e, l["lead_id"] or -1, d) in sent or (e, l["company_id"] or -1, d) in sent):
                    w, src = 1, "daily_update"
                if planned and w == 1:
                    state = "worked"
                elif planned and w == 0:
                    state = "not_worked"
                elif planned and d < today and d < TRACK_FROM:
                    state = "assumed"         # before the app tracked days: counts as worked
                elif planned and d < today:
                    state = "unconfirmed"
                elif planned:
                    state = "planned"
                elif w == 1:
                    state = "extra"
                else:
                    state = "off"
                if state == "off" and not o:
                    continue
                cell = {"state": state, "planned": planned, "default": default, "added": bool(o.get("planned") == 1 and not default),
                        "removed": bool(o.get("planned") == 0 and default), "outside": (planned or w == 1) and not in_range,
                        "reason": o.get("reason"), "note": o.get("note"), "source": src, "by": o.get("updated_by_email")}
                c[d.isoformat()] = cell
                if planned:
                    lt["planned"] += 1
                    if d >= today and state == "planned":
                        lt["left"] += 1
                if state == "assumed":
                    lt["assumed"] += 1
                if state in ("worked", "extra"):
                    lt["worked"] += 1
                elif state == "not_worked":
                    lt["not_worked"] += 1
                elif state == "unconfirmed":
                    lt["unconfirmed"] += 1
                if state == "extra":
                    tot["extra"] += 1
                if cell["outside"]:
                    tot["outside"] += 1
            l["totals"] = lt
            cells[l["row"]] = c
            tot["planned"] += lt["planned"]
            tot["planned_left"] += lt["left"]
            tot["worked"] += lt["worked"]
            tot["not_worked"] += lt["not_worked"]
            tot["unconfirmed"] += lt["unconfirmed"]
            tot["assumed"] += lt["assumed"]
        tot["used"] = tot["worked"] + tot["unconfirmed"] + tot["assumed"]
        out[e] = {"lines": ls, "cells": cells, "totals": tot, "work_weekends": weekends,
                  "setup_done_at": str((st.get(e) or {}).get("setup_done_at") or "") or None,
                  "setup_done_by": (st.get(e) or {}).get("setup_done_by")}
    return out


def day_counts(conn, eids, today=None):
    """The one job day count (2026-11-30): crew-days from the PM's work-day
    calendar (Setup's dates per crew, weekends, days off, the PM's confirmed
    days). {eid: {planned, used, left, unconfirmed}}; a job with no crew on a
    dated line has planned 0. Ashley's Tracker, Running Jobs and the PM Portal
    all show these."""
    eids = [str(e) for e in eids]
    if not eids:
        return {}
    cals = calendars(conn, eids, today)
    out = {}
    for e in eids:
        t = (cals.get(e) or {}).get("totals") or {}
        out[e] = {"planned": t.get("planned", 0), "used": t.get("used", 0),
                  "left": t.get("planned_left", 0), "unconfirmed": t.get("unconfirmed", 0)}
    return out


def off_dates(conn, eid):
    """Days the PM marked so that no crew works (every crew off or not worked):
    the crew's forms aren't due those days (forms engine skip list)."""
    if not conn.execute(text("SELECT 1 FROM project_crew_days WHERE entity_id = :e LIMIT 1"), {"e": str(eid)}).scalar():
        return set()
    cal = calendars(conn, [eid])[str(eid)]
    touched = {r[0] for r in conn.execute(text("SELECT DISTINCT day FROM project_crew_days WHERE entity_id = :e"), {"e": str(eid)}).all()}
    out = set()
    for d in touched:
        iso = d.isoformat()
        cs = [cal["cells"][l["row"]].get(iso) for l in cal["lines"]]
        if not any(c and c["state"] in ("worked", "extra", "planned", "unconfirmed", "assumed") for c in cs):
            out.add(iso)
    return out


def _line_json(l):
    return {"row": l["row"], "company": l["company"], "lead": l["lead"], "slot": l["slot"], "company_id": l["company_id"],
            "start": str(l["start"]), "end": str(l["end"]), "planned_end": str(l["planned_end"]), "totals": l.get("totals")}


@router.get("/project/{eid}/workdays")
def get_workdays(eid: str, user=Depends(require_capability(PAGE_PM_PORTAL))):
    from app.pm.lifecycle import crew_days, _meta
    today = _today()
    with engine.connect() as conn:
        cal = calendars(conn, [eid], today)[eid]
        meta = _meta(conn, [eid])
        quoted = crew_days(conn, [eid], meta, today).get(eid) if eid in meta else None
        sheet = sheet_days(conn, eid, meta.get(eid, {}).get("name"), today)
        try:
            from app.forms.daily import forms_by_cell
            forms = forms_by_cell(conn, eid, cal, today)
        except Exception:      # the badges are a nice-to-have; never break the tab
            forms = {}
    return {"forms": forms, "today": str(today), "lines": [_line_json(l) for l in cal["lines"]], "cells": {str(k): v for k, v in cal["cells"].items()},
            "totals": cal["totals"], "work_weekends": cal["work_weekends"], "setup_done_at": cal["setup_done_at"],
            "setup_done_by": cal["setup_done_by"], "quoted": (quoted or {}).get("quoted"),
            "quoted_estimated": (quoted or {}).get("estimated"), "sheet": sheet,
            "reasons": [{"key": k, "label": v} for k, v in REASONS]}


def sheet_days(conn, eid, name, today):
    """Ashley's Job Schedule for the same job, as a check only: crew-days on the
    sheet so far and in all, or None when the job isn't on it."""
    import re
    from app.gsync.review import _kind
    m = re.match(r"\s*(\d{4})\b", name or "")
    if not m:
        return None
    rx = re.compile(rf"\b{m.group(1)}\b")
    rows = conn.execute(text("""SELECT day, crew, job, descr, extra FROM gsync_schedule_days
                                WHERE job LIKE :j AND day >= :s"""),
                        {"j": f"%{m.group(1)}%", "s": today - timedelta(days=500)}).mappings().all()
    work = {(r["day"], (r["crew"] or "").strip()) for r in rows if rx.search(r["job"] or "") and _kind(r["descr"] or r["extra"]) == "work"}
    if not work:
        return None
    return {"used": sum(1 for d, _ in work if d <= today), "planned": len(work)}


class DayChange(BaseModel):
    row: int
    day: str
    planned: Optional[int] = None       # 1 add, 0 take off, -1 back to plan
    worked: Optional[int] = None        # 1 worked, 0 didn't work, -1 not confirmed
    reason: Optional[str] = None
    note: Optional[str] = None


class DaysIn(BaseModel):
    changes: List[DayChange] = []
    weekends: Optional[bool] = None


@router.post("/project/{eid}/workdays")
def set_workdays(eid: str, body: DaysIn, user=Depends(require_capability(PAGE_PM_PORTAL))):
    from app.setup import reviews as RV
    today = _today()
    outside, summary = [], []
    with engine.begin() as conn:
        lines = {l["row"]: l for l in crew_lines(conn, [eid]).get(eid, [])}
        if body.weekends is not None:
            conn.execute(text("""INSERT INTO project_pm_status (entity_id, work_weekends) VALUES (:e, :w)
                                 ON DUPLICATE KEY UPDATE work_weekends = VALUES(work_weekends)"""), {"e": eid, "w": 1 if body.weekends else 0})
            summary.append(f"weekend work {'on' if body.weekends else 'off'}")
        for ch in body.changes:
            l = lines.get(ch.row)
            d = _d(ch.day)
            if not l or not d:
                raise HTTPException(400, "That crew line isn't on this job")
            if ch.reason and ch.reason not in REASON_LABEL:
                raise HTTPException(400, "Unknown reason")
            if ch.worked == 1 and d > today:
                raise HTTPException(400, "A day can't be confirmed as worked before it happens")
            cur = conn.execute(text("SELECT planned, worked, reason, note FROM project_crew_days WHERE entity_id = :e AND crew_row_id = :r AND day = :d"),
                               {"e": eid, "r": ch.row, "d": d}).mappings().first() or {}
            planned = cur.get("planned") if ch.planned is None else (None if ch.planned == -1 else int(ch.planned))
            worked = cur.get("worked") if ch.worked is None else (None if ch.worked == -1 else int(ch.worked))
            reason = (ch.reason or None) if ch.worked is not None or ch.reason is not None else cur.get("reason")
            note = (ch.note or "").strip()[:255] or None if ch.note is not None else cur.get("note")
            if worked != 0:
                reason = None
            if planned is None and worked is None and not reason and not note:
                conn.execute(text("DELETE FROM project_crew_days WHERE entity_id = :e AND crew_row_id = :r AND day = :d"),
                             {"e": eid, "r": ch.row, "d": d})
            else:
                conn.execute(text("""
                    INSERT INTO project_crew_days (entity_id, crew_row_id, company_id, day, planned, worked, reason, note, source,
                                                   updated_by_user_id, updated_by_email)
                    VALUES (:e, :r, :c, :d, :p, :w, :rs, :n, 'pm', :u, :m)
                    ON DUPLICATE KEY UPDATE planned = VALUES(planned), worked = VALUES(worked), reason = VALUES(reason),
                        note = VALUES(note), source = 'pm', updated_by_user_id = VALUES(updated_by_user_id),
                        updated_by_email = VALUES(updated_by_email)"""),
                    {"e": eid, "r": ch.row, "c": l["company_id"], "d": d, "p": planned, "w": worked, "rs": reason, "n": note,
                     "u": user.get("id"), "m": user.get("email")})
            who = l["company"] + (f" · {l['lead']}" if l["lead"] else "")
            if (planned == 1 or worked == 1) and not (l["start"] <= d <= l["end"]):
                outside.append(f"{who} on {d:%a %m/%d}")
            if ch.worked is not None:
                summary.append(f"{who} {d:%m/%d}: " + ({1: "worked", 0: f"didn't work ({REASON_LABEL.get(reason, 'no reason')})"}.get(worked, "not confirmed")))
            elif ch.planned is not None:
                summary.append(f"{who} {d:%m/%d}: " + ({1: "added", 0: "taken off"}.get(planned, "back to plan")))
        if outside:
            # A day outside the crew line's dates is a date change: the office updates
            # the schedule, crew pay and Cash Flow from Project Setup's re-review.
            RV.add(conn, eid, "dates", f"PM added crew days outside the scheduled dates: {', '.join(outside[:6])}"
                   + (f" and {len(outside) - 6} more" if len(outside) > 6 else ""), by=user.get("email"),
                   steps=["dates", "crew_schedule"])
    if summary:
        record_audit(user, "pm.workdays", "project", eid, None, {"changes": summary[:40], "outside": outside[:20]})
    if outside:
        _tell_office(eid, "pm.days_outside", "Crew days added outside the scheduled dates",
                     "; ".join(outside[:6]), user)
    return {"ok": True, "outside": outside}


@router.post("/project/{eid}/workdays/confirm")
def confirm_setup(eid: str, user=Depends(require_capability(PAGE_PM_PORTAL))):
    with engine.begin() as conn:
        conn.execute(text("""INSERT INTO project_pm_status (entity_id, setup_done_at, setup_done_by) VALUES (:e, NOW(), :b)
                             ON DUPLICATE KEY UPDATE setup_done_at = NOW(), setup_done_by = VALUES(setup_done_by)"""),
                     {"e": eid, "b": user.get("email")})
    record_audit(user, "pm.setup_done", "project", eid, None, {})
    return {"ok": True}


# ── the office's changes, for the PM ────────────────────────────────────────
QUIET_ACTIONS = ("billing.milestone_align", "billing.schedule_align", "billing.milestone_align_delete", "billing.milestone_align_add",
                 "billing.invoice_redate", "crew_payment.sheet_import", "opportunity.b151_mirror", "opportunity.qbo_sync",
                 "auth.", "pm.", "running.", "schedule.job_schedule_import", "crew.capacity_from_job_schedule")
ACTION_LABEL = {
    "setup.review": "Setup step re-checked", "setup.comment": "Setup comment", "setup.estimate_po": "PO tied to an estimate",
    "closeout.step": "Closeout step", "billing.milestone_update": "Invoice schedule changed", "packages.pm": "PM changed",
    "crew_payment.update": "Crew pay schedule changed", "change_order.create": "Change order added",
    "change_order.update": "Change order changed", "estimate.retire_orphan": "Estimate removed",
}


@router.get("/project/{eid}/changes")
def office_changes(eid: str, days: int = 60, user=Depends(require_capability(PAGE_PM_PORTAL))):
    from app.setup.reviews import describe, REASONS as DREASONS
    since = _today() - timedelta(days=max(7, min(days, 365)))
    rl = dict(DREASONS)
    out = []
    with engine.connect() as conn:
        for r in conn.execute(text("""SELECT * FROM schedule_date_changes WHERE entity_id = :e AND changed_at >= :s
                                      ORDER BY changed_at DESC LIMIT 60"""), {"e": eid, "s": since}).mappings():
            why = rl.get(r["reason_code"]) if r["reason_code"] else None
            out.append({"at": str(r["changed_at"]), "who": _who(r["changed_by"] or r["source"]), "what": "Dates",
                        "text": describe(r) + (f" · why: {why}" if why else " · reason not answered yet")
                        + (f" · {r['note']}" if r["note"] else ""), "kind": "dates"})
        for r in conn.execute(text("""
            SELECT h.changes, h.changed_at, h.action, u.email FROM project_schedule_item_history h
            JOIN project_schedule_items psi ON psi.id = h.schedule_item_id JOIN projects p ON p.id = psi.project_id
            JOIN qbo_customers qc ON qc.id = p.qbo_customer_id LEFT JOIN users u ON u.id = h.changed_by_user_id
            WHERE qc.qbo_id = :e AND h.changed_at >= :s ORDER BY h.changed_at DESC LIMIT 80"""), {"e": eid, "s": since}).mappings():
            try:
                ch = json.loads(r["changes"]) if isinstance(r["changes"], (str, bytes)) else (r["changes"] or {})
            except ValueError:
                ch = {}
            for k, v in ch.items():
                if k in ("start_date", "end_date", "overage_days"):
                    continue          # in schedule_date_changes above, with the reason
                label = {"project_managers": "PM", "work_crews": "Crew", "crews": "Crew", "status": "Status",
                         "notes": "Notes", "travel_days": "Travel days", "wire_guidance": "Wire guidance",
                         "non_working": "Days off"}.get(k, k.replace("_", " ").capitalize())
                fmt = lambda x: ", ".join(map(str, x)) if isinstance(x, list) else ("—" if x in (None, "") else str(x))
                txt = f"{fmt(v[0])} → {fmt(v[1])}" if isinstance(v, list) and len(v) == 2 else fmt(v)
                out.append({"at": str(r["changed_at"]), "who": _who(r["email"]), "what": label, "text": txt, "kind": k})
        for r in conn.execute(text("""SELECT action, actor_email, target_label, detail, created_at FROM audit_log
                                      WHERE target_type = 'project' AND target_id = :e AND created_at >= :s
                                      ORDER BY created_at DESC LIMIT 80"""), {"e": eid, "s": since}).mappings():
            if any(r["action"].startswith(a) for a in QUIET_ACTIONS):
                continue
            try:
                det = json.loads(r["detail"]) if isinstance(r["detail"], (str, bytes)) else (r["detail"] or {})
            except ValueError:
                det = {}
            bits = [str(det.get(k)) for k in ("step", "note", "status") if det.get(k)]
            out.append({"at": str(r["created_at"]), "who": r["actor_email"] or "the app",
                        "what": ACTION_LABEL.get(r["action"], r["action"].split(".")[0].replace("_", " ").capitalize()),
                        "text": " · ".join(bits) or (r["target_label"] or ""), "kind": r["action"]})
    me = (user.get("email") or "").lower()
    out = [x for x in out if (x["who"] or "").lower() != me]
    out.sort(key=lambda x: x["at"], reverse=True)
    return {"since": str(since), "changes": out[:80]}


def _who(v):
    v = (v or "").strip()
    if not v:
        return "the app"
    if v.startswith("job-schedule@") or v == "job_schedule":
        return "Job Schedule import"
    return v


# ── the PM marks the job complete ───────────────────────────────────────────
def completion_check(conn, eid, today=None):
    """What should be done before the PM marks a job complete."""
    from app.pm.lifecycle import _job_bundle, steps_for
    today = today or _today()
    m, fx = _job_bundle(conn, eid)
    st = {s["key"]: s for s in steps_for(m, fx, today)}
    cal = calendars(conn, [eid], today)[eid]
    missing = []
    if st.get("completion_media", {}).get("state") not in ("done", "not_needed"):
        missing.append("The signed completion form (or completion photos) isn't on file")
    if cal["totals"]["unconfirmed"]:
        missing.append(f"{cal['totals']['unconfirmed']} past crew-day{'s' if cal['totals']['unconfirmed'] != 1 else ''} not confirmed as worked or not worked")
    if st.get("off_rent", {}).get("state") not in ("done", "not_needed"):
        missing.append("Equipment off-rent and lodging release isn't ticked")
    if cal["totals"]["planned_left"]:
        missing.append(f"{cal['totals']['planned_left']} planned crew-day{'s' if cal['totals']['planned_left'] != 1 else ''} still ahead")
    return missing


@router.get("/project/{eid}/complete")
def get_complete(eid: str, user=Depends(require_capability(PAGE_PM_PORTAL))):
    with engine.connect() as conn:
        st = pm_status(conn, [eid]).get(eid) or {}
        missing = completion_check(conn, eid)
        closed = bool(conn.execute(text("""SELECT 1 FROM project_closeout_steps WHERE entity_id = :e AND step_key = 'margin'
                                            AND status = 'done'"""), {"e": eid}).scalar())
    return {"completed_on": str(st["completed_on"]) if st.get("completed_on") else None, "completed_by": st.get("completed_by"),
            "note": st.get("complete_note"), "missing": missing, "closed_out": closed}


class CompleteIn(BaseModel):
    note: Optional[str] = None
    on: Optional[str] = None            # the last work day (default today)


@router.post("/project/{eid}/complete")
def mark_complete(eid: str, body: CompleteIn, user=Depends(require_capability(PAGE_PM_PORTAL))):
    note = (body.note or "").strip()
    on = _d(body.on) or _today()
    with engine.begin() as conn:
        missing = completion_check(conn, eid)
        if missing and not note:
            raise HTTPException(400, "Still open: " + "; ".join(missing) + ". Finish these, or add a note saying why it's complete anyway.")
        name = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :e"), {"e": eid}).scalar()
        conn.execute(text("""INSERT INTO project_pm_status (entity_id, completed_on, completed_at, completed_by_user_id, completed_by,
                                                            complete_note, complete_missing)
                             VALUES (:e, :on, NOW(), :u, :b, :n, :m)
                             ON DUPLICATE KEY UPDATE completed_on = VALUES(completed_on), completed_at = NOW(),
                               completed_by_user_id = VALUES(completed_by_user_id), completed_by = VALUES(completed_by),
                               complete_note = VALUES(complete_note), complete_missing = VALUES(complete_missing)"""),
                     {"e": eid, "on": on, "u": user.get("id"), "b": user.get("email"), "n": note or None,
                      "m": json.dumps(missing) if missing else None})
    record_audit(user, "pm.complete", "project", eid, name, {"on": str(on), "note": note or None, "missing": missing})
    _tell_office(eid, "pm.complete", f"PM marked complete: {name}",
                 (f"Last work day {on:%m/%d}. " + (f"Completed with open items: {'; '.join(missing)}. Note: {note}" if missing else "Ready for Closeout.")),
                 user, link="#/closeout")
    _closeout_dirty(eid)
    return {"ok": True, "missing": missing}


@router.delete("/project/{eid}/complete")
def reopen(eid: str, user=Depends(require_capability(PAGE_PM_PORTAL))):
    with engine.begin() as conn:
        if conn.execute(text("""SELECT 1 FROM project_closeout_steps WHERE entity_id = :e AND step_key = 'margin' AND status = 'done'"""),
                        {"e": eid}).scalar():
            raise HTTPException(400, "The office has closed this job out. Ask them to reopen it in Closeout first.")
        conn.execute(text("""UPDATE project_pm_status SET completed_on = NULL, completed_at = NULL, completed_by_user_id = NULL,
                             completed_by = NULL, complete_note = NULL, complete_missing = NULL WHERE entity_id = :e"""), {"e": eid})
        name = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :e"), {"e": eid}).scalar()
    record_audit(user, "pm.reopen", "project", eid, name, {})
    _tell_office(eid, "pm.complete", f"PM reopened: {name}", "The PM took back the complete mark.", user, link="#/closeout")
    _closeout_dirty(eid)
    return {"ok": True}


def _closeout_dirty(eid):
    """Put the job's Closeout row in (or take it out of) the saved queue now."""
    try:
        from app.closeout.routes import _patch_snapshot
        _patch_snapshot([eid])
    except Exception:
        pass


def _tell_office(eid, kind, title, body, user, link=None):
    """Bell (and email once the mail server is set up) to the office users."""
    try:
        from app.help.notify import notify
        from app.help.watch import office_users
        ids = [u for u in office_users() if u != user.get("id")]
        if ids:
            notify(ids, kind, title, body=body, link=link or f"#/setup?job={eid}", subject=str(eid))
    except Exception:
        pass
