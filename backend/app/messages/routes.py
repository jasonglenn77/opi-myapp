"""Messages between staff, inside the app (2026-12-27, owner request): the envelope
next to the bell.

  GET  /api/messages/unread            {unread, latest}: the badge (polled, keep it cheap)
  GET  /api/messages/people            who can be written to
  GET  /api/messages/projects?q=|id=   projects to attach (id: the job on screen)
  GET  /api/messages?box=inbox|sent    my conversations, newest first
  POST /api/messages                   {to: [user ids], everyone, subject, body, project_qbo_id}
  GET  /api/messages/{id}              one conversation; opening it marks it read
  POST /api/messages/{id}/reply        {body}
  GET  /api/messages/project/{qbo_id}  what's in the job's notes

Rules
-----
* Only the people in a conversation can open it, administrators included. The audit
  log records that a message was sent and to whom, never what it says.
* A project attached changes that (12/28, owner): the conversation is also kept in
  the job's "Notes & office changes", where anyone who can open the job reads it.
  The form and the reply box say so. A private answer to a message to everyone
  stays between the two people.
* A reply goes to everyone in the conversation. The exception is a message to
  everyone: a reply to that goes only to its sender, as a separate conversation.
* Crews and customers write from their own portal, in a conversation with that one job
  (12/29, messages/portal.py). Those have t.portal set; the sender_id of what they
  wrote is 0. Any staff who can open the job can read and answer them.
* The sandbox has its own messages: nothing crosses to or from the real app.
"""
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app.audit import record_audit
from app.auth import get_current_user
from app.db import engine

router = APIRouter(prefix="/api/messages", tags=["messages"])

CREW_ROLES = ("crew_lead", "crew_foreman")
MAX_BODY, MAX_SUBJECT = 5000, 200
STAFF = "u.is_active = 1 AND u.role NOT IN ('crew_lead', 'crew_foreman')"
NAME = "COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''), u.email)"


def my_name(conn, uid):
    return conn.execute(text(f"SELECT {NAME} FROM users u WHERE u.id = :u"), {"u": uid}).scalar() or "OnPoint Installers"


def staff(user=Depends(get_current_user)):
    if (user.get("role") or "").lower() in CREW_ROLES:
        raise HTTPException(403, "Messages are for office and project staff.")
    return user


def _body(s):
    s = (s or "").strip()
    if not s:
        raise HTTPException(400, "Write a message first.")
    if len(s) > MAX_BODY:
        raise HTTPException(400, f"That message is too long ({len(s):,} characters, the limit is {MAX_BODY:,}).")
    return s


def _iso(d):
    return d.isoformat() + "Z" if d else None


# ------------------------------------------------------------------ reading
UNREAD = """EXISTS (SELECT 1 FROM staff_messages m WHERE m.thread_id = p.thread_id
                    AND m.id > p.last_read_id AND m.sender_id <> p.user_id)"""


@router.get("/unread")
def unread(user=Depends(staff)):
    with engine.connect() as conn:
        n = conn.execute(text(f"SELECT COUNT(*) FROM staff_message_people p WHERE p.user_id = :u AND {UNREAD}"),
                         {"u": user["id"]}).scalar() or 0
        latest = None
        if n:
            latest = conn.execute(text(f"""
                SELECT m.id, m.thread_id, t.subject, COALESCE(m.portal_sender, {NAME}) AS sender
                FROM staff_message_people p
                JOIN staff_messages m ON m.thread_id = p.thread_id AND m.id > p.last_read_id AND m.sender_id <> p.user_id
                JOIN staff_message_threads t ON t.id = m.thread_id
                LEFT JOIN users u ON u.id = m.sender_id
                WHERE p.user_id = :u ORDER BY m.id DESC LIMIT 1"""), {"u": user["id"]}).mappings().first()
    return {"unread": int(n), "latest": dict(latest) if latest else None}


@router.get("/people")
def people(user=Depends(staff)):
    with engine.connect() as conn:
        rows = conn.execute(text(f"""
            SELECT u.id, {NAME} AS name, COALESCE(r.label, u.role) AS role
            FROM users u LEFT JOIN roles r ON r.name = u.role
            WHERE {STAFF} AND u.id <> :me ORDER BY name"""), {"me": user["id"]}).mappings().all()
    return {"people": [dict(r) for r in rows]}


@router.get("/projects")
def projects(q: str = "", id: str = "", user=Depends(staff)):
    from app.permissions import visible_project_qbo_ids
    q = q.strip()
    if len(q) < 2 and not id:
        return {"items": []}
    allowed = visible_project_qbo_ids(user)
    with engine.connect() as conn:
        rows = conn.execute(text("""
            SELECT qc.qbo_id, qc.display_name AS name FROM qbo_customers qc JOIN projects p ON p.qbo_customer_id = qc.id
            WHERE IF(:i <> '', qc.qbo_id = :i, qc.display_name LIKE :q) ORDER BY (p.status = 'completed'), qc.display_name LIMIT 200"""),
                            {"q": f"%{q}%", "i": id}).mappings().all()
    return {"items": [dict(r) for r in rows if allowed is None or str(r["qbo_id"]) in allowed][:12]}


def _names(conn, thread_ids):
    """{thread: [(user id, name)]}"""
    out = {}
    if thread_ids:
        for t, uid, nm in conn.execute(text(f"""
                SELECT p.thread_id, u.id, {NAME} FROM staff_message_people p JOIN users u ON u.id = p.user_id
                WHERE p.thread_id IN :t ORDER BY 3""").bindparams(bindparam("t", expanding=True)), {"t": thread_ids}).all():
            out.setdefault(t, []).append((uid, nm))
    return out


@router.get("")
def box(box: str = "inbox", limit: int = 100, user=Depends(staff)):
    """Inbox: conversations someone else has written in. Sent: ones I've written in."""
    mine = box == "sent"
    who = "=" if mine else "<>"
    with engine.connect() as conn:
        rows = conn.execute(text(f"""
            SELECT t.id, t.subject, t.to_everyone, t.project_name, t.created_by, t.portal, t.portal_name, x.last_id,
                   m.body, m.created_at, m.sender_id, COALESCE(m.portal_sender, {NAME}) AS sender, x.n, {UNREAD} AS unread
            FROM staff_message_people p
            JOIN (SELECT s.thread_id, COUNT(*) AS n, MAX(CASE WHEN s.sender_id {who} :u THEN s.id END) AS last_id
                  FROM staff_messages s JOIN staff_message_people me ON me.thread_id = s.thread_id AND me.user_id = :u
                  GROUP BY s.thread_id) x ON x.thread_id = p.thread_id AND x.last_id IS NOT NULL
            JOIN staff_message_threads t ON t.id = p.thread_id
            JOIN staff_messages m ON m.id = x.last_id
            LEFT JOIN users u ON u.id = m.sender_id
            WHERE p.user_id = :u ORDER BY x.last_id DESC LIMIT :l"""),
                            {"u": user["id"], "l": max(1, min(limit, 300))}).mappings().all()
        names = _names(conn, [r["id"] for r in rows])
    return {"items": [{
        "id": r["id"], "subject": r["subject"], "everyone": bool(r["to_everyone"]), "project": r["project_name"],
        "snippet": " ".join(r["body"].split())[:140], "at": _iso(r["created_at"]), "n": int(r["n"]),
        "sender": "You" if r["sender_id"] == user["id"] else r["sender"], "unread": bool(r["unread"]),
        "people": ([r["portal_name"]] if r["portal"] else []) + [nm for uid, nm in names.get(r["id"], []) if uid != user["id"]],
        "portal": r["portal"],
    } for r in rows]}


def _thread(conn, tid, user):
    t = conn.execute(text("""SELECT t.* FROM staff_message_threads t JOIN staff_message_people p
                             ON p.thread_id = t.id AND p.user_id = :u WHERE t.id = :t"""),
                     {"t": tid, "u": user["id"]}).mappings().first()
    if not t:      # one with a crew or the customer: anyone who can open the job
        t = conn.execute(text("SELECT * FROM staff_message_threads WHERE id = :t AND portal IS NOT NULL"), {"t": tid}).mappings().first()
        if t:
            from app.permissions import visible_project_qbo_ids
            allowed = visible_project_qbo_ids(user)
            if allowed is not None and str(t["project_qbo_id"]) not in allowed:
                t = None
    if not t:
        raise HTTPException(404, "That conversation isn't yours, or it doesn't exist.")
    return t


@router.get("/project/{qbo_id}")
def on_job(qbo_id: str, user=Depends(staff)):
    from app.permissions import visible_project_qbo_ids
    allowed = visible_project_qbo_ids(user)
    if allowed is not None and qbo_id not in allowed:
        raise HTTPException(404, "Project not found")
    with engine.connect() as conn:
        rows = conn.execute(text(f"""
            SELECT m.id, m.thread_id, m.body, m.created_at, m.sender_id, t.subject, t.to_everyone, t.created_by,
                   t.portal, t.portal_name, m.portal_sender, COALESCE(m.portal_sender, {NAME}) AS sender,
                   m.id = (SELECT MIN(x.id) FROM staff_messages x WHERE x.thread_id = t.id) AS first
            FROM staff_message_threads t JOIN staff_messages m ON m.thread_id = t.id LEFT JOIN users u ON u.id = m.sender_id
            WHERE t.project_qbo_id = :q AND t.on_job = 1 ORDER BY m.id DESC LIMIT 200"""), {"q": qbo_id}).mappings().all()
        names = _names(conn, sorted({r["thread_id"] for r in rows}))
    return {"items": [{
        "id": r["id"], "thread": r["thread_id"], "subject": r["subject"], "body": r["body"], "at": _iso(r["created_at"]),
        "sender": r["sender"], "reply": not r["first"],
        "to": ("Everyone" if r["to_everyone"] else r["portal_name"] if r["portal"] and not r["portal_sender"]
               else ", ".join(nm for uid, nm in names.get(r["thread_id"], []) if uid != r["sender_id"])),
        "portal": r["portal"], "from_portal": bool(r["portal_sender"]),
        "mine": bool(r["portal"]) or any(uid == user["id"] for uid, _ in names.get(r["thread_id"], [])),
    } for r in rows]}


@router.get("/{tid}")
def open_thread(tid: int, user=Depends(staff)):
    with engine.begin() as conn:
        t = _thread(conn, tid, user)
        msgs = conn.execute(text(f"""SELECT m.id, m.body, m.created_at, m.sender_id, COALESCE(m.portal_sender, {NAME}) AS sender
                                     FROM staff_messages m LEFT JOIN users u ON u.id = m.sender_id
                                     WHERE m.thread_id = :t ORDER BY m.id"""), {"t": tid}).mappings().all()
        if msgs:      # only what was sent back: a message landing meanwhile stays unread
            conn.execute(text("""UPDATE staff_message_people SET last_read_id = GREATEST(last_read_id, :m)
                                 WHERE thread_id = :t AND user_id = :u"""), {"m": msgs[-1]["id"], "t": tid, "u": user["id"]})
        names = _names(conn, [tid]).get(tid, [])
        from app.crewpay.runsend import on_thread
        pay_runs = on_thread(conn, tid)
    owner = dict(names).get(t["created_by"], "the sender")
    return {
        "id": tid, "subject": t["subject"], "everyone": bool(t["to_everyone"]),
        "project": {"qbo_id": t["project_qbo_id"], "name": t["project_name"]} if t["project_qbo_id"] else None,
        "people": ([t["portal_name"]] if t["portal"] else []) + [nm for uid, nm in names if uid != user["id"]],
        "on_job": bool(t["on_job"]), "pay_runs": pay_runs,
        "portal": {"kind": t["portal"], "name": t["portal_name"]} if t["portal"] else None,
        # replying to a message to everyone reaches its sender only
        "reply_only_to": owner if t["to_everyone"] and t["created_by"] != user["id"] else None,
        "messages": [{"id": m["id"], "body": m["body"], "at": _iso(m["created_at"]), "sender": m["sender"],
                      "mine": m["sender_id"] == user["id"]} for m in msgs],
    }


# ------------------------------------------------------------------ writing
def _new_thread(conn, me, subject, people_ids, everyone=False, parent=None, project=(None, None)):
    tid = conn.execute(text("""INSERT INTO staff_message_threads (subject, to_everyone, parent_id, project_qbo_id, project_name, on_job, created_by)
                               VALUES (:s, :e, :p, :q, :n, :j, :c)"""),
                       {"s": subject, "e": 1 if everyone else 0, "p": parent, "q": project[0], "n": project[1],
                        "j": 1 if project[0] and parent is None else 0, "c": me}).lastrowid
    conn.execute(text("INSERT INTO staff_message_people (thread_id, user_id) VALUES (:t, :u)"),
                 [{"t": tid, "u": u} for u in sorted(set(people_ids) | {me})])
    return tid


def _post(conn, tid, me, body):
    """Add the message. What I send counts as read for me; older unread ones stay
    unread unless there are none, so sending never hides something I haven't seen."""
    waiting = conn.execute(text(f"SELECT 1 FROM staff_message_people p WHERE p.thread_id = :t AND p.user_id = :u AND {UNREAD}"),
                           {"t": tid, "u": me}).first()
    mid = conn.execute(text("INSERT INTO staff_messages (thread_id, sender_id, body) VALUES (:t, :s, :b)"),
                       {"t": tid, "s": me, "b": body}).lastrowid
    if not waiting:
        conn.execute(text("UPDATE staff_message_people SET last_read_id = :m WHERE thread_id = :t AND user_id = :u"),
                     {"m": mid, "t": tid, "u": me})
    return mid


class NewMessage(BaseModel):
    to: List[int] = []
    everyone: bool = False
    subject: str = ""
    body: str
    project_qbo_id: Optional[str] = None


@router.post("")
def send(req: NewMessage, user=Depends(staff)):
    body = _body(req.body)
    me = user["id"]
    with engine.begin() as conn:
        active = {r[0]: r[1] for r in conn.execute(text(f"SELECT u.id, u.email FROM users u WHERE {STAFF}")).all()}
        to = set(active) - {me} if req.everyone else {int(i) for i in req.to} - {me}
        if not to:
            raise HTTPException(400, "Choose who it's for.")
        if to - set(active):
            raise HTTPException(400, "Someone on the list no longer has an active login. Take them off and send again.")
        project = (None, None)
        if req.project_qbo_id:
            from app.permissions import visible_project_qbo_ids
            allowed = visible_project_qbo_ids(user)
            r = conn.execute(text("SELECT qbo_id, display_name FROM qbo_customers WHERE qbo_id = :q"), {"q": req.project_qbo_id}).first()
            if not r or (allowed is not None and str(r[0]) not in allowed):
                raise HTTPException(400, "That project wasn't found.")
            project = (str(r[0]), r[1])
        subject = " ".join((req.subject or "").split()) or project[1] or " ".join(body.split())[:60]
        tid = _new_thread(conn, me, subject[:MAX_SUBJECT], to, req.everyone, None, project)
        _post(conn, tid, me, body)
    record_audit(user, "message.send", "message_thread", tid, None,
                 {"to": "everyone" if req.everyone else sorted(active[i] for i in to), "project": project[0]})
    return {"id": tid, "sent_to": len(to)}


class Reply(BaseModel):
    body: str


@router.post("/{tid}/reply")
def reply(tid: int, req: Reply, user=Depends(staff)):
    body = _body(req.body)
    me = user["id"]
    with engine.begin() as conn:
        t = _thread(conn, tid, user)
        target = tid
        if t["portal"]:       # answering makes it mine too: the next message reaches me
            conn.execute(text("""INSERT IGNORE INTO staff_message_people (thread_id, user_id, last_read_id)
                                 SELECT :t, :u, COALESCE(MAX(id), 0) FROM staff_messages WHERE thread_id = :t"""), {"t": tid, "u": me})
        if t["to_everyone"] and t["created_by"] != me:
            target = conn.execute(text("SELECT id FROM staff_message_threads WHERE parent_id = :p AND created_by = :c LIMIT 1"),
                                  {"p": tid, "c": me}).scalar()
            if not target:
                subject = t["subject"] if t["subject"].lower().startswith("re:") else f"Re: {t['subject']}"
                target = _new_thread(conn, me, subject[:MAX_SUBJECT], {t["created_by"]}, False, tid,
                                     (t["project_qbo_id"], t["project_name"]))
        others = conn.execute(text(f"""SELECT u.email FROM staff_message_people p JOIN users u ON u.id = p.user_id
                                       WHERE p.thread_id = :t AND u.id <> :me AND {STAFF}"""), {"t": target, "me": me}).scalars().all()
        if not others and not t["portal"]:
            raise HTTPException(400, "Nobody else in this conversation has an active login any more.")
        _post(conn, target, me, body)
        name = my_name(conn, me)
    emailed = False
    if t["portal"]:
        from app.messages.portal import copy_to_portal
        emailed = copy_to_portal(t, name, body)
    record_audit(user, "message.reply", "message_thread", target, None,
                 {"to": sorted(others), **({"portal": f"{t['portal']}:{t['portal_name']}"} if t["portal"] else {})})
    return {"id": target, "moved": target != tid, "emailed": emailed}
