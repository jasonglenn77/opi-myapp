"""One day on one job (12/6): which crews work it, whether each crew's Daily
Update is in, and which crew forms are expected that day (the PM can switch a
form off for the day).

  GET /api/forms/day?project_qbo_id=&day=YYYY-MM-DD

The Daily Update is one per CREW LINE per day: each crew on the job files its
own (form_submissions.crew_row_id, migration 0134). Every other form is one per
job: any crew on the job can file it, and once one does it's done for that day.
Switching a form off for a day adds the day to that form's skipped_dates in
project_form_settings (the same list the Forms tab edits), so the status engine
stops expecting it.

Matching a Daily Update to a crew line (older ones have no crew_row_id):
  1. its crew_row_id;
  2. else the crew who filed it: a lead's line, or a boss whose company has one
     line working that day;
  3. else, when only one crew line works that day, that line.
"""
import json
from datetime import date

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import text

from app.crewauth.routes import get_user_or_crew, require_crew_project
from app.db import engine

router = APIRouter(prefix="/api/forms", tags=["forms"])

PER_LINE = {"daily_update"}
RECURRING = {"daily", "every_other_day", "weekly"}


def _ctx(v):
    try:
        return json.loads(v) if isinstance(v, (str, bytes)) else (v or {})
    except ValueError:
        return {}


def working_lines(cal, day_iso):
    """The crew lines working (planned or worked) on a day, from the PM's work-day
    calendar (app.pm.workdays.calendars)."""
    out = []
    for l in cal.get("lines") or []:
        c = (cal.get("cells") or {}).get(l["row"], {}).get(day_iso)
        if c and c["state"] in ("planned", "worked", "extra", "unconfirmed", "assumed"):
            out.append(l)
    return out


def line_of(sub, lines):
    """Which of `lines` (working that day) a Daily Update belongs to, or None."""
    rid = sub.get("crew_row_id")
    if rid is not None:
        return next((l for l in lines if l["row"] == int(rid)), None)
    ctx = _ctx(sub.get("crew_context"))
    if ctx.get("kind") == "crew" and ctx.get("crew_id") is not None:
        cid = int(ctx["crew_id"])
        mine = [l for l in lines if l.get("lead_id") == cid] or [l for l in lines if l.get("company_id") == cid]
        if len(mine) == 1:
            return mine[0]
    return lines[0] if len(lines) == 1 else None


def daily_by_line(subs, lines):
    """{row: [submission ids]} for one day's Daily Updates."""
    got = {l["row"]: [] for l in lines}
    for s in subs:
        l = line_of(s, lines)
        if l:
            got[l["row"]].append(s.get("id"))
    return got


def infer_row(conn, actor, project_qbo_id, day, crew_row_id=None):
    """The crew line a Daily Update is for: the one given (checked against the
    job and, for a crew, their own lines), else the filer's only line working
    that day. None when it can't be told (the PM/office files for one crew by
    passing crew_row_id)."""
    from app.pm.workdays import calendars
    cal = calendars(conn, [str(project_qbo_id)], day).get(str(project_qbo_id)) or {}
    lines = cal.get("lines") or []
    if crew_row_id is not None:
        l = next((x for x in lines if x["row"] == int(crew_row_id)), None)
        if not l:
            raise HTTPException(status_code=400, detail="That crew isn't on this job")
        if actor.get("kind") == "crew":
            cid = int(actor.get("crew_id") or 0)
            if cid not in (l.get("lead_id"), l.get("company_id")):
                raise HTTPException(status_code=403, detail="That crew line isn't yours")
        return l["row"]
    today_lines = working_lines(cal, day.isoformat()) or lines
    if actor.get("kind") == "crew":
        cid = int(actor.get("crew_id") or 0)
        mine = [l for l in today_lines if l.get("lead_id") == cid] or [l for l in today_lines if l.get("company_id") == cid]
        if len(mine) == 1:
            return mine[0]["row"]
    return today_lines[0]["row"] if len(today_lines) == 1 else None


@router.get("/day")
def form_day(project_qbo_id: str = Query(...), day: str = Query(...), actor=Depends(get_user_or_crew)):
    from app.forms.routes import _load_settings, _load_templates, _forms_with_defaults
    from app.pm.workdays import calendars
    try:
        d = date.fromisoformat(day[:10])
    except ValueError:
        raise HTTPException(status_code=400, detail="day as YYYY-MM-DD")
    with engine.connect() as conn:
        require_crew_project(conn, actor, project_qbo_id)
        cal = calendars(conn, [project_qbo_id], d).get(project_qbo_id) or {}
        lines = working_lines(cal, d.isoformat())
        _t, _c, forms, _r = _load_settings(conn, project_qbo_id)
        tpls = _load_templates(conn)
        cfg = _forms_with_defaults(forms, [t["code"] for t in tpls])
        subs = [dict(r) for r in conn.execute(text("""
            SELECT id, form_code, crew_context, crew_row_id, status, red_flag
            FROM form_submissions
            WHERE project_qbo_id = :p AND COALESCE(report_date, DATE(submitted_at)) = :d"""),
            {"p": project_qbo_id, "d": d}).mappings()]
    daily = daily_by_line([s for s in subs if s["form_code"] == "daily_update"], lines)
    if actor.get("kind") == "crew":
        # A crew never sees another crew company's lines: a lead gets their own
        # lines, a boss their company's.
        cid = int(actor.get("crew_id") or 0)
        lines = [l for l in lines if l.get("lead_id") == cid] or [l for l in lines if l.get("company_id") == cid]
    out_forms = []
    for t in tpls:
        c = cfg.get(t["code"]) or {}
        if not c.get("required", True) or c.get("cadence") not in RECURRING:
            continue      # one-time and as-needed forms aren't planned per day
        off = "weekday" if d.weekday() in (c.get("exclude_weekdays") or []) else \
              "skipped" if d.isoformat() in (c.get("skipped_dates") or []) else None
        out_forms.append({"code": t["code"], "title": t["title"], "cadence": c.get("cadence"),
                          "per_line": t["code"] in PER_LINE, "off": off,
                          "filed": [s["id"] for s in subs if s["form_code"] == t["code"]]})
    return {"day": d.isoformat(), "work_day": bool(lines),
            "lines": [{"row": l["row"], "company": l["company"], "lead": l.get("lead"), "slot": l.get("slot"),
                       "daily": daily.get(l["row"], [])} for l in lines],
            "forms": out_forms,
            "other": [{"id": s["id"], "code": s["form_code"]} for s in subs
                      if s["form_code"] not in {f["code"] for f in out_forms}],
            "can_edit": actor.get("kind") == "user"}
