"""The PM's "Ready for closeout" (owner 12/11, approved again 12/14).

Jobs stay Underway past their end date. A job joins the office's Closeout list
("Ready for closeout") when its PM ticks Ready for closeout with a short
checklist; the office and the execs get a bell. The office can send it back to
the PM with a note (the PM gets a bell). Table: project_closeout_ready (0163).

  GET  /api/closeout/job/{id}/ready            the hand-off, the checklist and what the app already knows
  POST /api/closeout/job/{id}/ready            {items: [{key, status, note}], note}   (PM portal or office)
  POST /api/closeout/job/{id}/ready/withdraw   {note}                                 (PM takes it back)
  POST /api/closeout/job/{id}/ready/send-back  {note}                                 (office, page.assignment)

A PM's older "Mark complete" (project_pm_status.completed_on) also counts as
ready, so no job handed over the old way drops out of the Ready list.
"""
import json
from datetime import date, datetime
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app.audit import record_audit
from app.auth import get_current_user
from app.db import engine
from app.permissions import PAGE_PM_PORTAL, has_capability

router = APIRouter()
OFFICE_CAP = "page.assignment"

# The PM's checklist (starter list from the approved mock; OPI can change it).
CHECKLIST = [
    ("completion_form", "Completion form signed by the customer"),
    ("crew_days", "Crew days confirmed (worked / not worked)"),
    ("off_rent", "Equipment off-rented, lodging released"),
    ("completion_email", "Completion email sent to the customer"),
    ("marketing_videos", "Marketing videos filed (or on the way)"),
    ("customer_docs", "Customer documents chosen for the customer portal"),
]
CHECK_KEYS = {k for k, _ in CHECKLIST}
ANSWERS = {"done": "Done", "not_yet": "Not yet", "na": "N/A"}
VIDEO = {"mp4", "mov", "webm", "m4v", "avi", "wmv", "mkv"}
IMAGE = {"jpg", "jpeg", "png", "gif", "webp", "bmp", "heic", "heif"}


def _q(sql, *names):
    t = text(sql)
    return t.bindparams(*[bindparam(n, expanding=True) for n in names]) if names else t


def _iso(v):
    return v.isoformat(timespec="minutes") if isinstance(v, datetime) else (v.isoformat() if isinstance(v, date) else v)


def _mdy(v):
    v = str(v or "")[:10]
    return f"{v[5:7]}/{v[8:10]}/{v[2:4]}" if len(v) == 10 else v


def _row(r):
    if not r:
        return None
    d = {k: _iso(v) for k, v in dict(r).items()}
    cl = d.get("checklist")
    if isinstance(cl, (str, bytes, bytearray)):
        try:
            cl = json.loads(cl)
        except ValueError:
            cl = []
    d["checklist"] = cl or []
    return d


def ready_rows(conn, ids=None):
    """{entity_id: hand-off row} (any status). Missing table -> {}."""
    try:
        if ids is not None:
            if not ids:
                return {}
            rows = conn.execute(_q("SELECT * FROM project_closeout_ready WHERE entity_id IN :ids", "ids"), {"ids": list(ids)}).mappings().all()
        else:
            rows = conn.execute(text("SELECT * FROM project_closeout_ready")).mappings().all()
    except Exception:
        conn.rollback()
        return {}
    return {str(r["entity_id"]): _row(r) for r in rows}


def ready_ids(conn):
    """Jobs the PM marked ready (status ready) or marked complete the older way."""
    out = {e for e, r in ready_rows(conn).items() if r["status"] == "ready"}
    try:
        out |= {str(r[0]) for r in conn.execute(text(
            "SELECT entity_id FROM project_pm_status WHERE completed_on IS NOT NULL")).all()}
    except Exception:
        conn.rollback()
    return out


def media_counts(conn, ids):
    """{entity_id: {photos, videos, marketing}}: photos in the construction photo
    folders, videos anywhere on the job, files in 9 Marketing, and Marketing-page
    items that name the job (marketing_items.job_ref holds the job number)."""
    from app.custportal.sharing import PHOTO
    out = {str(e): {"photos": 0, "videos": 0, "marketing": 0} for e in ids}
    if not ids:
        return out
    for e, folder, ext, n in conn.execute(_q("""
        SELECT entity_id, folder, LOWER(SUBSTRING_INDEX(original_filename, '.', -1)) AS ext, COUNT(*)
        FROM documents WHERE entity_type = 'project' AND entity_id IN :ids AND drive_removed_at IS NULL
        GROUP BY entity_id, folder, ext""", "ids"), {"ids": list(ids)}).all():
        c = out.get(str(e))
        if c is None:
            continue
        f = folder or ""
        if ext in VIDEO:
            c["videos"] += int(n)
        elif ext in IMAGE and (f in PHOTO or f.startswith("6_project_management/2_construction")):
            c["photos"] += int(n)
        if f.startswith("9_marketing"):
            c["marketing"] += int(n)
    try:   # the Marketing page (12/9): items whose job reference is this job's number
        nums = {}
        for e, name in conn.execute(_q("SELECT qbo_id, display_name FROM qbo_customers WHERE qbo_id IN :ids", "ids"),
                                    {"ids": list(ids)}).all():
            num = (name or "").split(" ")[0].strip()
            if num[:1].isdigit():
                nums[num] = str(e)
        if nums:
            for ref, n in conn.execute(text("""SELECT job_ref, COUNT(*) FROM marketing_items
                                               WHERE job_ref IS NOT NULL AND job_ref <> '' GROUP BY job_ref""")).all():
                num = str(ref).strip().split(" ")[0].lstrip("#")
                if num in nums:
                    out[nums[num]]["marketing"] += int(n)
    except Exception:
        conn.rollback()
    return out


def _app_hints(conn, eid):
    """What the app already knows for each checklist item: {key: (status, text)}."""
    hints = {}
    try:
        from app.pm.lifecycle import _job_bundle, steps_for, today_local
        m, fx = _job_bundle(conn, eid)
        st = {s["key"]: s for s in steps_for(m, fx, today_local())}
        for key, step in (("completion_form", "completion_media"), ("completion_email", "completion_email"),
                          ("off_rent", "off_rent"), ("marketing_videos", "marketing_videos")):
            s = st.get(step) or {}
            if s.get("state") in ("done", "not_needed"):
                hints[key] = ("done" if s["state"] == "done" else "na",
                              "Done on the PM steps" + (f" ({_mdy(s.get('when'))})" if s.get("when") else ""))
            elif s:
                hints[key] = (None, "Not ticked on the PM steps yet")
    except Exception:
        conn.rollback()
    try:
        from app.pm.workdays import calendars
        tot = (calendars(conn, [eid]).get(eid) or {}).get("totals") or {}
        n = int(tot.get("unconfirmed") or 0)
        hints["crew_days"] = ("done", "Every past crew-day is confirmed") if not n else \
            (None, f"{n} past crew-day{'s' if n != 1 else ''} not confirmed on Work days")
    except Exception:
        conn.rollback()
    mc = media_counts(conn, [eid]).get(eid) or {}
    if mc.get("videos") or mc.get("marketing"):
        hints.setdefault("marketing_videos", ("done", ""))
        hints["marketing_videos"] = ("done", f"{mc.get('videos', 0)} video{'s' if mc.get('videos') != 1 else ''} on the job"
                                     + (f", {mc['marketing']} marketing item{'s' if mc['marketing'] != 1 else ''}" if mc.get("marketing") else ""))
    else:
        hints["marketing_videos"] = (hints.get("marketing_videos", (None, ""))[0], "No videos on the job yet")
    try:
        from app.custportal.sharing import shared
        n = sum(1 for f, name, ch in conn.execute(text("""
            SELECT folder, original_filename, customer_share FROM documents
            WHERE entity_type = 'project' AND entity_id = :e AND drive_removed_at IS NULL"""), {"e": eid}).all()
            if shared(f or "", name, ch))
        hints["customer_docs"] = (None, f"{n} file{'s' if n != 1 else ''} the customer will see (Documents tab: Customer sees it)")
    except Exception:
        conn.rollback()
    return {k: {"suggest": v[0], "text": v[1]} for k, v in hints.items()}


def _job_name(conn, eid):
    return conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :e AND is_project = 1"), {"e": eid}).scalar()


def _closed(conn, eid):
    return bool(conn.execute(text("""SELECT 1 FROM project_closeout_steps WHERE entity_id = :e AND step_key = 'margin'
                                     AND status = 'done'"""), {"e": eid}).scalar())


def _can_pm(user):
    return has_capability(user, PAGE_PM_PORTAL) or has_capability(user, OFFICE_CAP)


def _office_and_execs(exclude=None):
    """The office (page.assignment, not PMs) and the execs (admins)."""
    from app.help.notify import users_with_capability
    with engine.connect() as conn:
        roles = {r[0]: r[1] for r in conn.execute(text("SELECT id, role FROM users WHERE is_active = 1")).all()}
    ids = {u for u in users_with_capability(OFFICE_CAP) if roles.get(u) != "pm"} | {u for u, r in roles.items() if r == "admin"}
    ids.discard(exclude)
    return ids


def _job_pms(conn, eid, exclude=None):
    from app.help.watch import _project_people
    people, _ = _project_people(conn, qbo_ids={eid})
    ids = set((people.get(eid) or (None, []))[1])
    ids.discard(exclude)
    return ids


def _patch(eid):
    try:
        from app.closeout.routes import _patch_snapshot
        _patch_snapshot([eid])
    except Exception:
        pass


@router.get("/job/{entity_id}/ready")
def get_ready(entity_id: str, user=Depends(get_current_user)):
    if not _can_pm(user):
        raise HTTPException(403, "Insufficient permissions")
    with engine.connect() as conn:
        name = _job_name(conn, entity_id)
        if not name:
            raise HTTPException(404, "Project not found")
        r = ready_rows(conn, [entity_id]).get(entity_id)
        pm = conn.execute(text("""SELECT completed_on, completed_by, complete_note FROM project_pm_status
                                  WHERE entity_id = :e AND completed_on IS NOT NULL"""), {"e": entity_id}).mappings().first()
        started = conn.execute(text("""
            SELECT MIN(psi.start_date) FROM qbo_customers qc JOIN projects p ON p.qbo_customer_id = qc.id
            JOIN project_schedule_items psi ON psi.project_id = p.id AND psi.status <> 'canceled'
            WHERE qc.qbo_id = :e"""), {"e": entity_id}).scalar()
        last = conn.execute(text("""
            SELECT MAX(DATE_ADD(psi.end_date, INTERVAL COALESCE(psi.overage_days, 0) DAY))
            FROM qbo_customers qc JOIN projects p ON p.qbo_customer_id = qc.id
            JOIN project_schedule_items psi ON psi.project_id = p.id AND psi.status <> 'canceled'
            WHERE qc.qbo_id = :e"""), {"e": entity_id}).scalar()
        closed = _closed(conn, entity_id)
        hints = _app_hints(conn, entity_id)
    return {"entity_id": entity_id, "name": name, "ready": r, "closed": closed,
            "pm_complete": {k: _iso(v) for k, v in dict(pm).items()} if pm else None,
            "started": bool(started and started <= date.today()),
            "last_day": _iso(last), "near_end": bool(last and (last - date.today()).days <= 14),
            "items": [{"key": k, "label": l} for k, l in CHECKLIST], "answers": ANSWERS, "hints": hints,
            "can_send_back": has_capability(user, OFFICE_CAP)}


class ItemIn(BaseModel):
    key: str
    status: Optional[str] = None
    note: Optional[str] = None


class ReadyIn(BaseModel):
    items: List[ItemIn] = []
    note: Optional[str] = None


@router.post("/job/{entity_id}/ready")
def mark_ready(entity_id: str, body: ReadyIn, user=Depends(get_current_user)):
    if not _can_pm(user):
        raise HTTPException(403, "Insufficient permissions")
    got = {i.key: i for i in body.items if i.key in CHECK_KEYS}
    missing = [l for k, l in CHECKLIST if k not in got or got[k].status not in ANSWERS]
    if missing:
        raise HTTPException(400, "Answer every item (Done, Not yet or N/A): " + "; ".join(missing))
    items = [{"key": k, "label": l, "status": got[k].status, "note": (got[k].note or "").strip()[:300] or None} for k, l in CHECKLIST]
    note = (body.note or "").strip()[:1000] or None
    with engine.begin() as conn:
        name = _job_name(conn, entity_id)
        if not name:
            raise HTTPException(404, "Project not found")
        if _closed(conn, entity_id):
            raise HTTPException(409, "The office has already closed the books on this job.")
        conn.execute(text("""
            INSERT INTO project_closeout_ready (entity_id, status, ready_by_user_id, ready_by, ready_at, checklist, note,
                                                cleared_by_user_id, cleared_by, cleared_at, cleared_note)
            VALUES (:e, 'ready', :u, :b, NOW(), :c, :n, NULL, NULL, NULL, NULL)
            ON DUPLICATE KEY UPDATE status = 'ready', ready_by_user_id = VALUES(ready_by_user_id), ready_by = VALUES(ready_by),
                ready_at = NOW(), checklist = VALUES(checklist), note = VALUES(note),
                cleared_by_user_id = NULL, cleared_by = NULL, cleared_at = NULL, cleared_note = NULL"""),
            {"e": entity_id, "u": user.get("id"), "b": user.get("email"), "c": json.dumps(items), "n": note})
    not_yet = [i["label"] for i in items if i["status"] == "not_yet"]
    record_audit(user, "closeout.ready", "project", entity_id, name, {"items": items, "note": note})
    try:
        from app.help.notify import notify
        notify(_office_and_execs(exclude=user.get("id")), "closeout.ready", f"Ready for closeout: {name}",
               body=f"{user.get('email')} marked it ready for closeout."
                    + (f" Not yet: {'; '.join(not_yet)}." if not_yet else " Every checklist item done or N/A.")
                    + (f"\nNote: {note}" if note else ""),
               link=f"#/closeout?job={entity_id}", subject=str(entity_id),
               dedupe_key=f"closeout.ready:{entity_id}:{datetime.now():%Y%m%d%H%M%S}")
    except Exception:
        pass
    _patch(entity_id)
    return get_ready(entity_id, user)


class NoteIn(BaseModel):
    note: Optional[str] = None


@router.post("/job/{entity_id}/ready/withdraw")
def withdraw_ready(entity_id: str, body: NoteIn, user=Depends(get_current_user)):
    if not _can_pm(user):
        raise HTTPException(403, "Insufficient permissions")
    note = (body.note or "").strip()[:1000] or None
    with engine.begin() as conn:
        name = _job_name(conn, entity_id)
        r = ready_rows(conn, [entity_id]).get(entity_id)
        if not r or r["status"] != "ready":
            raise HTTPException(409, "This job isn't marked ready for closeout.")
        if _closed(conn, entity_id):
            raise HTTPException(409, "The office has already closed the books on this job.")
        conn.execute(text("""UPDATE project_closeout_ready SET status = 'withdrawn', cleared_by_user_id = :u, cleared_by = :b,
                             cleared_at = NOW(), cleared_note = :n WHERE entity_id = :e"""),
                     {"e": entity_id, "u": user.get("id"), "b": user.get("email"), "n": note})
    record_audit(user, "closeout.ready_withdrawn", "project", entity_id, name, {"note": note})
    try:
        from app.help.notify import notify
        notify(_office_and_execs(exclude=user.get("id")), "closeout.ready", f"No longer ready for closeout: {name}",
               body=f"{user.get('email')} took back the Ready for closeout mark." + (f"\nNote: {note}" if note else ""),
               link=f"#/closeout?job={entity_id}", subject=str(entity_id),
               dedupe_key=f"closeout.withdraw:{entity_id}:{datetime.now():%Y%m%d%H%M%S}")
    except Exception:
        pass
    _patch(entity_id)
    return get_ready(entity_id, user)


@router.post("/job/{entity_id}/ready/send-back")
def send_back(entity_id: str, body: NoteIn, user=Depends(get_current_user)):
    """The office sends the job back to its PM with a note (something's missing)."""
    if not has_capability(user, OFFICE_CAP):
        raise HTTPException(403, "Insufficient permissions")
    note = (body.note or "").strip()[:1000]
    if not note:
        raise HTTPException(400, "Say what the PM still needs to do (they get it as an alert).")
    with engine.begin() as conn:
        name = _job_name(conn, entity_id)
        r = ready_rows(conn, [entity_id]).get(entity_id)
        if not r or r["status"] != "ready":
            raise HTTPException(409, "Only a job the PM marked ready (with the checklist) can be sent back.")
        if _closed(conn, entity_id):
            raise HTTPException(409, "The books are closed on this job. Reopen it first.")
        conn.execute(text("""UPDATE project_closeout_ready SET status = 'sent_back', cleared_by_user_id = :u, cleared_by = :b,
                             cleared_at = NOW(), cleared_note = :n WHERE entity_id = :e"""),
                     {"e": entity_id, "u": user.get("id"), "b": user.get("email"), "n": note})
        to = _job_pms(conn, entity_id, exclude=user.get("id"))
    if r.get("ready_by_user_id") and r["ready_by_user_id"] != user.get("id"):
        to.add(r["ready_by_user_id"])
    record_audit(user, "closeout.sent_back", "project", entity_id, name, {"note": note, "ready_by": r.get("ready_by")})
    try:
        from app.help.notify import notify
        notify(to, "closeout.sent_back", f"Sent back from Closeout: {name}",
               body=f"{note}\nSent back by {user.get('email')}. Fix it, then mark it ready for closeout again.",
               link=f"#/pm/project/{entity_id}", subject=str(entity_id),
               dedupe_key=f"closeout.sent_back:{entity_id}:{datetime.now():%Y%m%d%H%M%S}")
    except Exception:
        pass
    _patch(entity_id)
    return {"ok": True, "notified": len(to)}
