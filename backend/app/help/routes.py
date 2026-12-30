"""
Help, tours, feedback, what's new, and the notification bell.

  Tours
  GET  /api/help/tours                     which tours I've finished / skipped
  POST /api/help/tours/{key}               {status: done|skipped|null}

  Feedback (anyone signed in sends; staff with users.manage triage)
  POST  /api/help/feedback                 {kind, message, page, page_title, browser, viewport}
  POST  /api/help/feedback/{id}/attachments   multipart `file`: a screenshot (png/jpeg/webp, 5 MB max)
  GET   /api/help/feedback/{id}/attachments   the sender or staff: [{id, url, content_type, ...}]
  GET   /api/help/feedback/mine            what I've sent, with replies
  GET   /api/help/feedback?status=         staff: everything
  PATCH /api/help/feedback/{id}            staff: {status, staff_note, reply}

  What's new
  GET    /api/help/whats-new               published notes I haven't seen
  POST   /api/help/whats-new/{id}          {action: seen|skipped|later}
  GET    /api/help/notes                   staff: every note, with how many have seen it
  POST   /api/help/notes                   staff: create
  PATCH  /api/help/notes/{id}              staff: edit / publish / unpublish
  DELETE /api/help/notes/{id}              staff: delete a draft

  Notifications
  GET  /api/notifications?unread=1&limit=  my notifications + unread count
  POST /api/notifications/{id}/read
  POST /api/notifications/read-all
  GET  /api/notifications/prefs            my per-kind settings
  PUT  /api/notifications/prefs            [{kind, in_app, email}]
"""
import base64
import os
import re
import uuid
from datetime import datetime
from pathlib import Path
from typing import List, Optional

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app import mailer
from app.audit import record_audit
from app.auth import get_current_user, require_capability
from app.db import engine
from .notify import notify, users_with_capability

router = APIRouter(prefix="/api/help", tags=["help"])
notif_router = APIRouter(prefix="/api/notifications", tags=["notifications"])
STAFF = "users.manage"

KINDS = ("bug", "idea", "question")
FB_STATUSES = ("new", "in_progress", "answered", "closed")

def feedback_triagers():
    """Who hears about new feedback: staff (users.manage) who have answered
    feedback before, or switched "New feedback sent" on. Everyone is an admin, so
    all staff was 14 people per message."""
    with engine.connect() as conn:
        prefs = dict(conn.execute(text("SELECT user_id, in_app FROM notification_prefs WHERE kind = 'feedback.new'")).all())
        repliers = {r[0] for r in conn.execute(text(
            "SELECT DISTINCT u.id FROM feedback f JOIN users u ON u.email = f.replied_by")).all()}
    return [u for u in users_with_capability(STAFF)
            if (prefs[u] if u in prefs else u in repliers)]


# Notification kinds a person can switch on/off (label shown on the settings card).
NOTIFICATION_KINDS = [
    ("watch.all_projects", "Alerts for every project, not only the ones I'm PM on (dates, crews, schedules, Setup, Job Schedule and crew-paid checks)"),
    ("setup.review", "A project went back to Project Setup (dates, change order, crew or contract changed)"),
    ("setup.note", "Setup notes: no PO yet, estimate not done, first invoice not sent"),
    ("feedback.reply", "Replies to my feedback"),
    ("feedback.new", "New feedback sent (staff)"),
    ("change.dates", "Project dates changed"),
    ("change.crew", "Crew or PM changed on a project"),
    ("change.order", "Change orders added or approved"),
    ("change.billing", "Invoice or crew-pay schedule changed"),
    ("schedule.overdue", "Invoices or crew pay overdue"),
    ("pm.assigned", "A job was assigned to me as PM"),
    ("pm.daily", "Crew Daily Update reminders: due 7 PM, missed at 9 PM, yesterday's misses at 7 AM (my jobs; every job if alerts for every project is on)"),
    ("portal.message", "Messages from crews and customers on my jobs"),
    ("closeout.ready", "Jobs ready to close out"),
    ("quote.clash", "A quote number used twice, once in the app and once on the B151"),
    ("jobcost.alert", "Job cost alerts: a cost category at 90% or over its estimate, crew pay scheduled over the estimate, a job's margin when it ends and when it's ready to sign off (my jobs; every job for execs)"),
    ("jobcost.exec", "Execs: every job's cost alerts, not only mine, plus the daily summary"),
    ("jobcost.daily", "Execs: daily job cost summary (needs the switch above)"),
]


def _iso(v):
    return v.isoformat() if isinstance(v, datetime) else v


def _row(r):
    return {k: _iso(v) for k, v in dict(r).items()}


# ---------------------------------------------------------------- tours
@router.get("/tours")
def my_tours(user=Depends(get_current_user)):
    with engine.connect() as conn:
        rows = conn.execute(text("SELECT tour_key, status FROM help_tour_progress WHERE user_id = :u"),
                            {"u": user["id"]}).all()
    return {"tours": {r[0]: r[1] for r in rows}}


class TourIn(BaseModel):
    status: Optional[str] = None


@router.post("/tours/{key:path}")
def mark_tour(key: str, body: TourIn, user=Depends(get_current_user)):
    with engine.begin() as conn:
        if body.status in ("done", "skipped"):
            conn.execute(text(
                "INSERT INTO help_tour_progress (user_id, tour_key, status) VALUES (:u, :k, :s) "
                "ON DUPLICATE KEY UPDATE status = VALUES(status), at = NOW()"
            ), {"u": user["id"], "k": key[:60], "s": body.status})
        else:
            conn.execute(text("DELETE FROM help_tour_progress WHERE user_id = :u AND tour_key = :k"),
                         {"u": user["id"], "k": key[:60]})
    return {"ok": True}


# ---------------------------------------------------------------- feedback
class FeedbackIn(BaseModel):
    kind: str
    message: str
    page: Optional[str] = None
    page_title: Optional[str] = None
    browser: Optional[str] = None
    viewport: Optional[str] = None


@router.post("/feedback")
def send_feedback(body: FeedbackIn, user=Depends(get_current_user)):
    kind = body.kind if body.kind in KINDS else "question"
    msg = (body.message or "").strip()
    if not msg:
        raise HTTPException(400, "Write a message first.")
    with engine.begin() as conn:
        res = conn.execute(text(
            "INSERT INTO feedback (user_id, user_email, kind, message, page, page_title, browser, viewport) "
            "VALUES (:u, :e, :k, :m, :p, :pt, :b, :v)"
        ), {"u": user["id"], "e": user["email"], "k": kind, "m": msg[:8000], "p": (body.page or "")[:255],
            "pt": (body.page_title or "")[:255], "b": (body.browser or "")[:500], "v": (body.viewport or "")[:40]})
        fid = res.lastrowid
    label = {"bug": "Bug report", "idea": "Idea", "question": "Question"}[kind]
    staff = [u for u in feedback_triagers() if u != user["id"]]
    notify(staff, "feedback.new", f"{label} from {user['email']}", body=msg[:300],
           link="#/help-admin", subject=f"feedback:{fid}", dedupe_key=f"feedback.new:{fid}")
    return {"ok": True, "id": fid}


@router.get("/feedback/mine")
def my_feedback(user=Depends(get_current_user)):
    with engine.connect() as conn:
        rows = conn.execute(text(
            "SELECT id, kind, message, page, page_title, status, reply, replied_at, replied_by, created_at "
            "FROM feedback WHERE user_id = :u ORDER BY created_at DESC LIMIT 200"
        ), {"u": user["id"]}).mappings().all()
        att = _attachments_for(conn, [r["id"] for r in rows])
    return {"items": [{**_row(r), "attachments": att.get(r["id"], [])} for r in rows]}


@router.get("/feedback")
def all_feedback(status: Optional[str] = None, user=Depends(require_capability(STAFF))):
    where, params = "", {}
    if status in FB_STATUSES:
        where, params = "WHERE status = :s", {"s": status}
    with engine.connect() as conn:
        rows = conn.execute(text(
            f"SELECT * FROM feedback {where} ORDER BY FIELD(status,'new','in_progress','answered','closed'), "
            "created_at DESC LIMIT 500"
        ), params).mappings().all()
        counts = dict(conn.execute(text("SELECT status, COUNT(*) FROM feedback GROUP BY status")).all())
        att = _attachments_for(conn, [r["id"] for r in rows])
    return {"items": [{**_row(r), "attachments": att.get(r["id"], [])} for r in rows],
            "counts": {s: int(counts.get(s, 0)) for s in FB_STATUSES}}


class FeedbackPatch(BaseModel):
    status: Optional[str] = None
    staff_note: Optional[str] = None
    reply: Optional[str] = None


@router.patch("/feedback/{fid}")
def triage_feedback(fid: int, body: FeedbackPatch, user=Depends(require_capability(STAFF))):
    with engine.begin() as conn:
        cur = conn.execute(text("SELECT * FROM feedback WHERE id = :i"), {"i": fid}).mappings().first()
        if not cur:
            raise HTTPException(404, "Not found")
        sets, params = [], {"i": fid}
        if body.staff_note is not None:
            sets.append("staff_note = :n"); params["n"] = body.staff_note
        new_reply = (body.reply or "").strip()
        if new_reply:
            sets += ["reply = :r", "replied_at = NOW()", "replied_by = :rb"]
            params.update(r=new_reply, rb=user["email"])
            if not body.status:
                body.status = "answered"
        if body.status in FB_STATUSES:
            sets.append("status = :s"); params["s"] = body.status
        if sets:
            conn.execute(text(f"UPDATE feedback SET {', '.join(sets)} WHERE id = :i"), params)
    record_audit(user, "feedback.update", "feedback", fid, (cur["message"] or "")[:60],
                 {"status": body.status, "replied": bool(new_reply)})
    if new_reply and cur["user_id"]:
        notify([cur["user_id"]], "feedback.reply", "Reply to your feedback",
               body=f"You wrote: {cur['message'][:200]}\n\nReply from {user['email']}:\n{new_reply}",
               link="#/help-mine", subject=f"feedback:{fid}",
               dedupe_key=f"feedback.reply:{fid}:{datetime.utcnow():%Y%m%d%H%M%S}")
    return {"ok": True, "email_sent": bool(new_reply) and mailer.is_configured()}


# ---------------------------------------------------------------- feedback screenshots
# Images go to S3 under <S3_PREFIX>/feedback/<feedback id>/. Dev and the sandbox
# share PROD's bucket (S3_SHARED_READONLY=1), so there they're kept on local disk
# instead and served back as data: URLs: a test screenshot never lands in prod's
# bucket. FEEDBACK_ATTACH_LOCAL_DIR forces local storage anywhere.
ATTACH_TYPES = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp"}
ATTACH_MAX_BYTES = 5 * 1024 * 1024
ATTACH_MAX_PER_FEEDBACK = 6
_LOCAL_PREFIX = "local:"


def _local_dir():
    d = os.getenv("FEEDBACK_ATTACH_LOCAL_DIR", "").strip()
    if d:
        return Path(d)
    if os.getenv("S3_SHARED_READONLY", "").strip().lower() in ("1", "true", "yes"):
        return Path("/tmp/feedback_attachments")
    return None


def _sniff(body):
    """The real image type from the file's first bytes (never trust the header)."""
    if body[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if body[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if body[:4] == b"RIFF" and body[8:12] == b"WEBP":
        return "image/webp"
    return None


def _store_attachment(fid, body, ctype):
    """Save the bytes; returns the stored key (an S3 key, or local:<path>)."""
    name = f"{uuid.uuid4()}{ATTACH_TYPES[ctype]}"
    local = _local_dir()
    if local is not None:
        folder = local / str(fid)
        folder.mkdir(parents=True, exist_ok=True)
        (folder / name).write_bytes(body)
        return _LOCAL_PREFIX + str(folder / name)
    from app.s3 import s3_client, AWS_BUCKET, S3_PREFIX
    key = f"{S3_PREFIX}/feedback/{fid}/{name}"
    s3_client.put_object(Bucket=AWS_BUCKET, Key=key, Body=body, ContentType=ctype)
    return key


def _attachment_url(key, ctype):
    if key.startswith(_LOCAL_PREFIX):
        try:
            data = Path(key[len(_LOCAL_PREFIX):]).read_bytes()
        except OSError:
            return None
        return f"data:{ctype};base64,{base64.b64encode(data).decode()}"
    from app.s3 import signed_file_url
    return signed_file_url(key, expires_in=6 * 3600, disposition="inline", content_type=ctype)


def _attachments_for(conn, fids):
    """{feedback id: [{id, url, content_type, size_bytes, filename}]} for these rows."""
    if not fids:
        return {}
    try:
        rows = conn.execute(text(
            "SELECT id, feedback_id, s3_key, content_type, size_bytes, filename FROM feedback_attachments "
            "WHERE feedback_id IN :f ORDER BY id").bindparams(bindparam("f", expanding=True)),
            {"f": list(fids)}).mappings().all()
    except Exception:          # table not migrated yet: feedback still loads
        return {}
    out = {}
    for r in rows:
        try:
            url = _attachment_url(r["s3_key"], r["content_type"])
        except Exception:
            url = None
        out.setdefault(r["feedback_id"], []).append({
            "id": r["id"], "url": url, "content_type": r["content_type"],
            "size_bytes": r["size_bytes"], "filename": r["filename"]})
    return out


def _feedback_for(conn, fid, user):
    """The feedback row if this person sent it or is staff; else 403/404."""
    cur = conn.execute(text("SELECT id, user_id FROM feedback WHERE id = :i"), {"i": fid}).mappings().first()
    if not cur:
        raise HTTPException(404, "Not found")
    if cur["user_id"] != user["id"] and STAFF not in (user.get("capabilities") or set()):
        raise HTTPException(403, "Not your feedback")
    return cur


@router.post("/feedback/{fid}/attachments")
async def add_feedback_attachment(fid: int, file: UploadFile = File(...), user=Depends(get_current_user)):
    body = await file.read(ATTACH_MAX_BYTES + 1)
    if len(body) > ATTACH_MAX_BYTES:
        raise HTTPException(400, "Screenshots can be up to 5 MB.")
    ctype = _sniff(body)
    if not ctype:
        raise HTTPException(400, "Attach a PNG, JPEG or WebP image.")
    with engine.connect() as conn:
        _feedback_for(conn, fid, user)
        n = conn.execute(text("SELECT COUNT(*) FROM feedback_attachments WHERE feedback_id = :i"), {"i": fid}).scalar() or 0
    if n >= ATTACH_MAX_PER_FEEDBACK:
        raise HTTPException(400, f"Up to {ATTACH_MAX_PER_FEEDBACK} screenshots per message.")
    key = _store_attachment(fid, body, ctype)
    with engine.begin() as conn:
        aid = conn.execute(text(
            "INSERT INTO feedback_attachments (feedback_id, s3_key, content_type, size_bytes, filename, uploaded_by) "
            "VALUES (:f, :k, :c, :s, :n, :u)"),
            {"f": fid, "k": key, "c": ctype, "s": len(body), "n": (file.filename or "")[:255] or None,
             "u": user["id"]}).lastrowid
    return {"ok": True, "id": aid}


@router.get("/feedback/{fid}/attachments")
def list_feedback_attachments(fid: int, user=Depends(get_current_user)):
    with engine.connect() as conn:
        _feedback_for(conn, fid, user)
        return {"attachments": _attachments_for(conn, [fid]).get(fid, [])}


# ---------------------------------------------------------------- what's new
@router.get("/whats-new")
def whats_new(user=Depends(get_current_user)):
    caps = user.get("capabilities") or set()
    with engine.connect() as conn:
        rows = conn.execute(text("""
            SELECT n.id, n.title, n.body, n.page, n.tour_key, n.capability, n.published_at
            FROM release_notes n
            LEFT JOIN release_note_seen s ON s.note_id = n.id AND s.user_id = :u
            WHERE n.published_at IS NOT NULL AND n.published_at <= NOW()
              AND (s.action IS NULL OR (s.action = 'later' AND s.at < NOW() - INTERVAL 12 HOUR))
            ORDER BY n.published_at DESC LIMIT 20
        """), {"u": user["id"]}).mappings().all()
        recent = conn.execute(text("""
            SELECT id, title, body, page, tour_key, capability, published_at FROM release_notes
            WHERE published_at IS NOT NULL AND published_at <= NOW()
            ORDER BY published_at DESC LIMIT 30
        """)).mappings().all()
    ok = lambda r: not r["capability"] or r["capability"] in caps
    return {"unseen": [_row(r) for r in rows if ok(r)], "recent": [_row(r) for r in recent if ok(r)]}


class SeenIn(BaseModel):
    action: str


@router.post("/whats-new/{nid}")
def mark_note(nid: int, body: SeenIn, user=Depends(get_current_user)):
    action = body.action if body.action in ("seen", "skipped", "later") else "seen"
    with engine.begin() as conn:
        conn.execute(text(
            "INSERT INTO release_note_seen (user_id, note_id, action) VALUES (:u, :n, :a) "
            "ON DUPLICATE KEY UPDATE action = VALUES(action), at = NOW()"
        ), {"u": user["id"], "n": nid, "a": action})
    return {"ok": True}


@router.get("/notes")
def list_notes(user=Depends(require_capability(STAFF))):
    with engine.connect() as conn:
        rows = conn.execute(text("""
            SELECT n.*, (SELECT COUNT(*) FROM release_note_seen s WHERE s.note_id = n.id AND s.action <> 'later') AS seen_by
            FROM release_notes n ORDER BY COALESCE(n.published_at, n.created_at) DESC
        """)).mappings().all()
    return {"items": [_row(r) for r in rows]}


class NoteIn(BaseModel):
    title: Optional[str] = None
    body: Optional[str] = None
    page: Optional[str] = None
    tour_key: Optional[str] = None
    capability: Optional[str] = None
    publish: Optional[bool] = None


@router.post("/notes")
def create_note(body: NoteIn, user=Depends(require_capability(STAFF))):
    if not (body.title or "").strip() or not (body.body or "").strip():
        raise HTTPException(400, "A note needs a title and some text.")
    with engine.begin() as conn:
        res = conn.execute(text(
            "INSERT INTO release_notes (title, body, page, tour_key, capability, published_at, created_by) "
            "VALUES (:t, :b, :p, :k, :c, :pub, :by)"
        ), {"t": body.title.strip()[:200], "b": body.body.strip(), "p": body.page or None,
            "k": body.tour_key or None, "c": body.capability or None,
            "pub": datetime.utcnow() if body.publish else None, "by": user["email"]})
    record_audit(user, "release_note.create", "release_note", res.lastrowid, body.title[:60])
    return {"ok": True, "id": res.lastrowid}


@router.patch("/notes/{nid}")
def edit_note(nid: int, body: NoteIn, user=Depends(require_capability(STAFF))):
    sets, params = [], {"i": nid}
    for col in ("title", "body", "page", "tour_key", "capability"):
        v = getattr(body, col)
        if v is not None:
            sets.append(f"{col} = :{col}"); params[col] = v.strip() or None if col != "title" else v.strip()
    if body.publish is True:
        sets.append("published_at = COALESCE(published_at, NOW())")
    elif body.publish is False:
        sets.append("published_at = NULL")
    if sets:
        with engine.begin() as conn:
            conn.execute(text(f"UPDATE release_notes SET {', '.join(sets)} WHERE id = :i"), params)
    record_audit(user, "release_note.update", "release_note", nid, None, {"publish": body.publish})
    return {"ok": True}


@router.delete("/notes/{nid}")
def delete_note(nid: int, user=Depends(require_capability(STAFF))):
    with engine.begin() as conn:
        conn.execute(text("DELETE FROM release_note_seen WHERE note_id = :i"), {"i": nid})
        conn.execute(text("DELETE FROM release_notes WHERE id = :i"), {"i": nid})
    record_audit(user, "release_note.delete", "release_note", nid)
    return {"ok": True}


# ---------------------------------------------------------------- notifications
# Short labels for the bell's one-line-per-project view.
KIND_TAG = {
    "change.dates": "Dates", "change.crew": "Crew / PM", "change.order": "Change order",
    "setup.review": "Back to Setup", "setup.note": "Setup note", "jobschedule.differs": "Job Schedule differs",
    "crew.paid_differs": "Crew paid differs", "schedule.overdue": "Overdue", "closeout.ready": "Closeout",
    "pm.complete": "PM complete", "pm.reopen": "PM reopened", "pm.daily": "Daily Update", "pm.assigned": "New job",
}
_ACTOR = re.compile(r"^(?:By |Changed in |Re-check the steps|Open (?:Crew payments|the job's dates))", re.I)
_FIELD = re.compile(r"^(.{1,60}?): (.*?) → (.*)$")


def _tag(kind, title):
    if kind == "change.billing":
        return "Crew pay" if title.lower().startswith("crew pay") else "Invoice schedule"
    if kind.startswith("feedback."):
        return "Feedback"
    return KIND_TAG.get(kind) or kind.split(".")[-1].replace("_", " ").capitalize()


def _group_key(r):
    if r["kind"] == "feedback.new":
        return "feedback.new"
    if r["subject"] and not r["kind"].startswith("feedback."):
        return f"s:{r['subject']}"
    return f"n:{r['id']}"


def _group(rows):
    """Notifications -> one entry per project (or per feedback reply; new feedback
    together). Field lines are merged ("End: 12/4 → 12/9" then "End: 12/9 → 12/18"
    reads "End: 12/4 → 12/18"), and "By …" lines become the who."""
    groups = {}
    for r in sorted(rows, key=lambda x: (x["created_at"], x["id"])):     # oldest first, so merges keep the first "from"
        g = groups.setdefault(_group_key(r), {"ids": [], "tags": [], "lines": {}, "who": [], "unread": 0, "n": 0,
                                              "name": None, "link": None, "created_at": None, "kind": r["kind"]})
        g["ids"].append(r["id"]); g["n"] += 1
        g["unread"] += r["read_at"] is None
        g["created_at"] = r["created_at"]; g["link"] = r["link"] or g["link"]
        tag = _tag(r["kind"], r["title"] or "")
        if tag not in g["tags"]:
            g["tags"].append(tag)
        title = r["title"] or ""
        if r["kind"] == "feedback.new":
            g["name"] = "New feedback"
            g["lines"].setdefault(f"fb{r['id']}", [title.replace("Bug report from ", "").replace("Idea from ", "").replace("Question from ", "") + ": " + (r["body"] or "")[:120]])
            continue
        g["name"] = title.split(": ", 1)[1] if ": " in title else (g["name"] or title)
        ctx = None
        for i, line in enumerate((r["body"] or "").split("\n")):
            line = line.strip()
            if not line:
                continue
            if r["kind"] == "jobschedule.differs":
                m = re.match(r"(\d+) date range", line)
                if m:
                    k = int(m.group(1))
                    g["lines"]["jsd"] = ["=", f"Job Schedule sheet differs on {k} date range{'s' if k != 1 else ''}: pick one in Setup"]
                continue
            if _ACTOR.match(line):
                who = line[3:].rstrip(".") if line.startswith("By ") else None
                if who and who not in g["who"]:
                    g["who"].append(who)
                continue
            m = _FIELD.match(line)
            if m:
                key = f"{ctx} · {m.group(1)}" if ctx else m.group(1)
                cur = g["lines"].get(key)
                g["lines"][key] = [cur[0] if cur else m.group(2), m.group(3)]
            elif i == 0 and r["kind"] == "change.billing":
                ctx = line                     # "Balance to bill": the milestone the next lines belong to
            else:
                g["lines"].setdefault(line, None)
        if not (r["body"] or "").strip() and r["kind"] not in ("change.dates", "change.crew"):
            g["lines"].setdefault(title.split(": ", 1)[0], None)
    out = []
    for k, g in groups.items():
        lines = []
        for key, v in g["lines"].items():
            if isinstance(v, list) and v[0] == "=":
                lines.append(v[1])
            elif isinstance(v, list) and len(v) == 2:
                if v[0] != v[1]:
                    lines.append(f"{key}: {v[0]} → {v[1]}")
            else:
                lines.append(key if v is None else v[0])
        out.append({"key": k, "ids": g["ids"], "kind": g["kind"], "title": g["name"] or "Notification", "tags": g["tags"],
                    "lines": lines, "who": g["who"], "n": g["n"], "unread": g["unread"], "link": g["link"],
                    "created_at": _iso(g["created_at"]), "read_at": None if g["unread"] else "read"})
    out.sort(key=lambda x: x["created_at"] or "", reverse=True)
    return out


@notif_router.get("")
def my_notifications(unread: int = 0, limit: int = 40, user=Depends(get_current_user)):
    """The bell. Grouped: one entry per project (all its unread changes together),
    `unread` counts entries, not rows."""
    limit = max(1, min(limit, 200))
    try:   # announce new project changes (cheap; at most once a minute per worker)
        from . import watch
        watch.run()
    except Exception:
        pass
    with engine.connect() as conn:
        n = conn.execute(text(
            "SELECT COUNT(DISTINCT CASE WHEN kind = 'feedback.new' THEN 'fb' WHEN subject IS NOT NULL AND kind NOT LIKE 'feedback.%' "
            "THEN CONCAT('s:', subject) ELSE CONCAT('n:', id) END) FROM notifications WHERE user_id = :u AND read_at IS NULL"),
            {"u": user["id"]}).scalar()
        if unread and limit == 1:      # the badge poll
            return {"items": [], "unread": int(n or 0)}
        where = "AND read_at IS NULL" if unread else ""
        rows = conn.execute(text(
            f"SELECT id, kind, title, body, link, subject, created_at, read_at FROM notifications "
            f"WHERE user_id = :u {where} AND (read_at IS NULL OR read_at > '1970-01-03') "
            f"ORDER BY created_at DESC, id DESC LIMIT 400"
        ), {"u": user["id"]}).mappings().all()
    unread_rows = [r for r in rows if r["read_at"] is None]
    read_rows = [r for r in rows if r["read_at"] is not None]
    items = _group(unread_rows) + _group(read_rows)       # unread projects first, then what's been read
    return {"items": items[:limit], "unread": int(n or 0)}


class ReadIn(BaseModel):
    ids: Optional[List[int]] = None
    key: Optional[str] = None


@notif_router.post("/read")
def read_group(body: ReadIn, user=Depends(get_current_user)):
    """Mark one bell entry read: its ids, plus anything older in the same group."""
    with engine.begin() as conn:
        if body.key and body.key.startswith("s:"):
            conn.execute(text("UPDATE notifications SET read_at = NOW() WHERE user_id = :u AND read_at IS NULL "
                              "AND subject = :s AND kind NOT LIKE 'feedback.%'"), {"u": user["id"], "s": body.key[2:]})
        elif body.key == "feedback.new":
            conn.execute(text("UPDATE notifications SET read_at = NOW() WHERE user_id = :u AND read_at IS NULL "
                              "AND kind = 'feedback.new'"), {"u": user["id"]})
        if body.ids:
            conn.execute(text("UPDATE notifications SET read_at = NOW() WHERE user_id = :u AND read_at IS NULL AND id IN :i")
                         .bindparams(bindparam("i", expanding=True)), {"u": user["id"], "i": [int(i) for i in body.ids][:500]})
    return {"ok": True}


@notif_router.post("/read-all")
def read_all(user=Depends(get_current_user)):
    with engine.begin() as conn:
        conn.execute(text("UPDATE notifications SET read_at = NOW() WHERE user_id = :u AND read_at IS NULL"),
                     {"u": user["id"]})
    return {"ok": True}


@notif_router.post("/{nid}/read")
def read_one(nid: int, user=Depends(get_current_user)):
    with engine.begin() as conn:
        conn.execute(text("UPDATE notifications SET read_at = NOW() WHERE id = :i AND user_id = :u AND read_at IS NULL"),
                     {"i": nid, "u": user["id"]})
    return {"ok": True}


@notif_router.get("/prefs")
def get_prefs(user=Depends(get_current_user)):
    with engine.connect() as conn:
        rows = conn.execute(text("SELECT kind, in_app, email FROM notification_prefs WHERE user_id = :u"),
                            {"u": user["id"]}).all()
    saved = {r[0]: (bool(r[1]), bool(r[2])) for r in rows}
    triager = user["id"] in feedback_triagers()
    dflt = lambda k: (False, False) if k in ("watch.all_projects", "jobcost.exec") else ((triager, triager) if k == "feedback.new" else (True, True))   # opt-in
    return {"email_configured": mailer.is_configured(),
            "kinds": [{"kind": k, "label": lbl, "in_app": saved.get(k, dflt(k))[0],
                       "email": saved.get(k, dflt(k))[1]} for k, lbl in NOTIFICATION_KINDS]}


class PrefIn(BaseModel):
    kind: str
    in_app: bool = True
    email: bool = True


@notif_router.put("/prefs")
def put_prefs(body: List[PrefIn], user=Depends(get_current_user)):
    known = {k for k, _ in NOTIFICATION_KINDS} | {"*"}
    with engine.begin() as conn:
        for p in body:
            if p.kind not in known:
                continue
            conn.execute(text(
                "INSERT INTO notification_prefs (user_id, kind, in_app, email) VALUES (:u, :k, :a, :e) "
                "ON DUPLICATE KEY UPDATE in_app = VALUES(in_app), email = VALUES(email)"
            ), {"u": user["id"], "k": p.kind, "a": int(p.in_app), "e": int(p.email)})
    return {"ok": True}
