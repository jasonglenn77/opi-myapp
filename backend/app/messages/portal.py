"""Messages between a portal (a crew or a customer) and the job's PM (2026-12-29, owner).

  Customer portal
    GET  /api/customer-portal/messages              {unread: {project: n}, total}
    GET  /api/customer-portal/messages/{qbo_id}     the job's conversation (marks it read)
    POST /api/customer-portal/messages/{qbo_id}     {body}
  Crew portal: the same three under /api/crew-portal/messages
  Staff
    GET  /api/messages/portal/{qbo_id}              who on this job can be written to
    POST /api/messages/portal                       {project_qbo_id, portal, key, body}
    (staff read and answer in Messages: messages/routes.py)

Rules
-----
* One conversation per job with each crew login (a company or a lead) and with the
  customer. A portal only ever reads threads with its own portal + key, so staff
  conversations, other crews' and other customers' can't show there.
* It goes to the job's PMs. With no PM who has a login, to the office.
* It's kept in the job's Notes & office changes. Any staff who can open the job can
  read it and answer, so a crew isn't stuck when the PM is away.
* Emails (a receipt to the writer, a copy to the PM, a copy of the answer to the crew
  or customer) go out once the app's mailbox is set up. Until then nothing says
  "emailed": the answer from the API carries `emailed`.
* A staff preview of a portal can look, never write or mark read.
"""
import threading
from html import escape
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app import mailer
from app.audit import record_audit
from app.crewauth.routes import actor_for_audit, get_crew_session, is_preview, refuse_preview, require_crew_project
from app.custportal.routes import _own, customer
from app.db import engine
from app.messages.routes import NAME, _body, _iso, staff

router = APIRouter(tags=["portal-messages"])
PER_HOUR = 30          # one portal login writing more than this in an hour is refused
LIVE = "a.active = 1 AND (a.expires_at IS NULL OR a.expires_at > UTC_TIMESTAMP())"


# ------------------------------------------------------------------ who's who
def _job(conn, qbo_id):
    n = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :q"), {"q": str(qbo_id)}).scalar()
    if not n:
        raise HTTPException(404, "Project not found")
    return n


def _recipients(conn, qbo_id):
    """The job's PMs who have a login, else the office."""
    from app.help.watch import _project_people
    ids = set((_project_people(conn, qbo_ids={str(qbo_id)})[0].get(str(qbo_id)) or (None, []))[1])
    if ids:
        return ids, True
    from app.closeout.ready import _office_and_execs
    return _office_and_execs(), False


def _crew_side(sess):
    return {"portal": "crew", "key": str(sess["crew_id"]), "name": sess.get("crew_name") or sess.get("label") or "Crew",
            "sender": sess.get("label") or sess.get("crew_name") or "Crew", "reader": f"crew:{sess['crew_id']}",
            "preview": is_preview(sess), "actor": actor_for_audit(sess)}


def _crew_email(conn, crew_id):
    return (conn.execute(text("SELECT email FROM work_crews WHERE id = :i"), {"i": crew_id}).scalar() or "").strip() or None


def _cust_side(c):
    return {"portal": "customer", "key": str(c["customer_qbo_id"]), "name": c["display_name"] or "Customer",
            "sender": c["name"] or c["display_name"] or "Customer", "reader": f"cust:{c['id']}", "email": c["email"],
            "preview": bool(c.get("preview")), "actor": {"id": None, "email": f"customer:{c['name'] or c['id']}"}}


# ------------------------------------------------------------------ the conversation
def _find(conn, side, qbo_id):
    return conn.execute(text("""SELECT id FROM staff_message_threads
                                WHERE project_qbo_id = :q AND portal = :p AND portal_key = :k"""),
                        {"q": str(qbo_id), "p": side["portal"], "k": side["key"]}).scalar()


def _make(conn, side, qbo_id, job, created_by=0):
    conn.execute(text("""INSERT INTO staff_message_threads (subject, project_qbo_id, project_name, on_job, created_by, portal, portal_key, portal_name)
                         VALUES (:s, :q, :n, 1, :c, :p, :k, :w) ON DUPLICATE KEY UPDATE portal_name = VALUES(portal_name)"""),
                 {"s": job[:200], "q": str(qbo_id), "n": job, "c": created_by, "p": side["portal"], "k": side["key"], "w": side["name"][:255]})
    return _find(conn, side, qbo_id)


def _join(conn, tid, user_ids):
    for u in user_ids:
        conn.execute(text("INSERT IGNORE INTO staff_message_people (thread_id, user_id) VALUES (:t, :u)"), {"t": tid, "u": u})


def _read(side, qbo_id):
    with engine.begin() as conn:
        tid = _find(conn, side, qbo_id)
        rows = conn.execute(text(f"""SELECT m.id, m.body, m.created_at, m.sender_id, COALESCE(m.portal_sender, {NAME}) AS sender
                                     FROM staff_messages m LEFT JOIN users u ON u.id = m.sender_id
                                     WHERE m.thread_id = :t ORDER BY m.id DESC LIMIT 200"""), {"t": tid}).mappings().all()[::-1] if tid else []
        if rows and not side["preview"]:
            conn.execute(text("""INSERT INTO portal_message_reads (thread_id, reader, last_read_id) VALUES (:t, :r, :m)
                                 ON DUPLICATE KEY UPDATE last_read_id = GREATEST(last_read_id, VALUES(last_read_id))"""),
                         {"t": tid, "r": side["reader"], "m": rows[-1]["id"]})
    return {"messages": [{"id": r["id"], "body": r["body"], "at": _iso(r["created_at"]), "sender": r["sender"],
                          "mine": not r["sender_id"]} for r in rows],
            "email": bool(side.get("email")) and mailer.is_configured(), "preview": side["preview"]}


def _unread(side):
    with engine.connect() as conn:
        rows = conn.execute(text("""
            SELECT t.project_qbo_id, t.project_name, COUNT(*) FROM staff_message_threads t
            JOIN staff_messages m ON m.thread_id = t.id AND m.sender_id <> 0
            LEFT JOIN portal_message_reads r ON r.thread_id = t.id AND r.reader = :r
            WHERE t.portal = :p AND t.portal_key = :k AND m.id > COALESCE(r.last_read_id, 0)
            GROUP BY t.project_qbo_id, t.project_name ORDER BY MAX(m.id) DESC"""),
                            {"r": side["reader"], "p": side["portal"], "k": side["key"]}).all()
    return {"jobs": [{"id": str(q), "name": n, "n": int(c)} for q, n, c in rows], "total": sum(int(r[2]) for r in rows)}


def _write(side, qbo_id, raw):
    if side["preview"]:
        raise HTTPException(403, "This is a staff preview: messages can't be sent from it.")
    body = _body(raw)
    with engine.begin() as conn:
        job = _job(conn, qbo_id)
        recent = conn.execute(text("""SELECT COUNT(*) FROM staff_messages m JOIN staff_message_threads t ON t.id = m.thread_id
                                      WHERE t.portal = :p AND t.portal_key = :k AND m.sender_id = 0
                                        AND m.created_at > DATE_SUB(NOW(), INTERVAL 1 HOUR)"""),
                              {"p": side["portal"], "k": side["key"]}).scalar()
        if recent >= PER_HOUR:
            raise HTTPException(429, "That's a lot of messages in one hour. Please call instead, or try again later.")
        to, is_pm = _recipients(conn, qbo_id)
        tid = _make(conn, side, qbo_id, job)
        _join(conn, tid, to)
        mid = conn.execute(text("""INSERT INTO staff_messages (thread_id, sender_id, body, portal_sender, portal_email)
                                   VALUES (:t, 0, :b, :s, :e)"""),
                           {"t": tid, "b": body, "s": side["sender"][:255], "e": side.get("email")}).lastrowid
        conn.execute(text("""INSERT INTO portal_message_reads (thread_id, reader, last_read_id) VALUES (:t, :r, :m)
                             ON DUPLICATE KEY UPDATE last_read_id = VALUES(last_read_id)"""), {"t": tid, "r": side["reader"], "m": mid})
    record_audit(side["actor"], "message.portal", "message_thread", tid, job, {"portal": side["portal"], "project": str(qbo_id)})
    who = side["sender"] if side["sender"] == side["name"] else f"{side['sender']} ({side['name']})"
    try:       # the bell, and an email copy once the mailbox is set up
        from app.help.notify import notify
        notify(to, "portal.message", f"{'Crew' if side['portal'] == 'crew' else 'Customer'} message from {who}: {job}", body=body[:600],
               link=f"#/messages?id={tid}", subject=str(qbo_id), dedupe_key=f"portal.message:{mid}")
    except Exception:  # noqa: BLE001 - the message is saved either way
        pass
    emailed = bool(side.get("email")) and mailer.is_configured()
    if emailed:
        _later(_mail, side["email"], f"We got your message: {job}",
               "OnPoint Installers has your message. We'll answer in the portal and email you a copy.", body, _portal_url(side, qbo_id), "Open the conversation")
    return {"ok": True, "emailed": emailed, "to_pm": is_pm}


# ------------------------------------------------------------------ email copies
def _portal_url(side, qbo_id):
    return f"{mailer.app_base_url()}/#/" + (f"field?p={qbo_id}&msg=1" if side["portal"] == "crew" else f"client/project/{qbo_id}?msg=1")


def _later(fn, *a):
    threading.Thread(target=lambda: _quiet(fn, *a), daemon=True).start()


def _quiet(fn, *a):
    try:
        fn(*a)
    except Exception:  # noqa: BLE001
        pass


def _mail(to, subject, intro, body, url, cta):
    html = mailer._shell(escape(subject), f"{escape(intro)}<br><br><div style=\"border-left:3px solid #cbd5e1;padding-left:12px;white-space:pre-wrap;color:#1a2230\">{escape(body)}</div>",
                         cta, url).replace("· Internal Ops Portal", "")
    return mailer.send_email(to, subject, html, f"{intro}\n\n{body}\n\n{url}\n")


def _outside_emails(conn, t):
    """Where a copy of OPI's answer goes: whoever wrote from the portal and still has a
    login; before they've written, that crew's address or the customer's logins."""
    if t["portal"] == "crew":
        e = _crew_email(conn, t["portal_key"])
        return [e] if e else []
    live = conn.execute(text(f"""SELECT DISTINCT LOWER(a.email) FROM customer_portal_access a
                                 WHERE a.customer_qbo_id = :c AND {LIVE} AND COALESCE(a.email, '') <> ''"""), {"c": t["portal_key"]}).scalars().all()
    wrote = set(conn.execute(text("SELECT DISTINCT LOWER(portal_email) FROM staff_messages WHERE thread_id = :t AND portal_email IS NOT NULL"),
                             {"t": t["id"]}).scalars().all())
    return [e for e in live if e in wrote] or list(live)


def copy_to_portal(t, sender, body):
    """Staff wrote in a portal conversation: email the other side. Returns whether it will."""
    if not mailer.is_configured():
        return False
    with engine.connect() as conn:
        to = _outside_emails(conn, t)
    side = {"portal": t["portal"]}
    for e in to:
        _later(_mail, e, f"Message from {sender} at OnPoint Installers: {t['project_name']}",
               f"{sender} wrote to you about {t['project_name']}. Please answer in the portal.", body,
               _portal_url(side, t["project_qbo_id"]), "Read and reply")
    return bool(to)


# ------------------------------------------------------------------ endpoints: portals
class BodyIn(BaseModel):
    body: str


@router.get("/api/customer-portal/messages")
def cust_unread(c=Depends(customer)):
    return _unread(_cust_side(c)) if c["id"] else {"jobs": [], "total": 0}


@router.get("/api/customer-portal/messages/{qbo_id}")
def cust_read(qbo_id: str, c=Depends(customer)):
    with engine.connect() as conn:
        _own(conn, c, qbo_id)
    return _read(_cust_side(c), qbo_id)


@router.post("/api/customer-portal/messages/{qbo_id}")
def cust_write(qbo_id: str, req: BodyIn, c=Depends(customer)):
    with engine.connect() as conn:
        _own(conn, c, qbo_id)
    return _write(_cust_side(c), qbo_id, req.body)


def _crew(sess, qbo_id):
    with engine.connect() as conn:
        require_crew_project(conn, sess, qbo_id)
        return {**_crew_side(sess), "email": sess.get("email") or _crew_email(conn, sess["crew_id"])}


@router.get("/api/crew-portal/messages")
def crew_unread(sess=Depends(get_crew_session)):
    return _unread(_crew_side(sess))


@router.get("/api/crew-portal/messages/{qbo_id}")
def crew_read(qbo_id: str, sess=Depends(get_crew_session)):
    return _read(_crew(sess, qbo_id), qbo_id)


@router.post("/api/crew-portal/messages/{qbo_id}")
def crew_write(qbo_id: str, req: BodyIn, sess=Depends(get_crew_session)):
    refuse_preview(sess)
    return _write(_crew(sess, qbo_id), qbo_id, req.body)


# ------------------------------------------------------------------ endpoints: staff
def _options(conn, qbo_id):
    """The crews on the job and its customer, with whether each can read a message."""
    from app.custportal.alerts import _roots
    out = []
    chain, cur = [], str(qbo_id)
    for _ in range(4):
        p = conn.execute(text("SELECT parent_qbo_id FROM qbo_customers WHERE qbo_id = :q"), {"q": cur}).scalar()
        if not p:
            break
        chain.append(str(p)); cur = str(p)
    logins = {str(q): n for q, n in conn.execute(text(f"""SELECT a.customer_qbo_id, COUNT(*) FROM customer_portal_access a
                 WHERE {LIVE} AND a.customer_qbo_id IN :c GROUP BY 1""").bindparams(bindparam("c", expanding=True)), {"c": chain or ["-"]}).all()}
    root = (_roots(conn, [str(qbo_id)]).get(str(qbo_id)) or (None, None))
    for k in ([x for x in chain if x in logins] or [root[0]]):
        nm = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :q"), {"q": k}).scalar()
        out.append({"portal": "customer", "key": k, "name": nm or "Customer", "role": "Customer", "ready": bool(logins.get(k)),
                    "why": None if logins.get(k) else "No customer portal login yet. Give access on the Customer Portal page."})
    for r in conn.execute(text("""
            SELECT w.id, w.name, w.parent_id, w.email, c.name AS company,
                   (SELECT COUNT(*) FROM crew_passcodes cp WHERE cp.crew_id = w.id AND cp.active = 1) AS codes
            FROM work_crews w LEFT JOIN work_crews c ON c.id = w.parent_id
            WHERE COALESCE(w.is_active, 1) = 1 AND w.id IN (
              SELECT x.id FROM projects p JOIN qbo_customers qc ON qc.id = p.qbo_customer_id AND qc.qbo_id = :q
              JOIN project_schedule_items psi ON psi.project_id = p.id
              JOIN project_schedule_item_work_crews s ON s.schedule_item_id = psi.id AND s.unassigned_at IS NULL
              JOIN work_crews x ON x.id IN (s.company_id, s.lead_crew_id, s.work_crew_id))
            ORDER BY w.parent_id IS NOT NULL, w.name"""), {"q": str(qbo_id)}).mappings():
        ok = bool(r["codes"]) or (bool(r["email"]) and mailer.is_configured())
        out.append({"portal": "crew", "key": str(r["id"]), "name": r["name"], "role": f"Crew lead, {r['company']}" if r["parent_id"] else "Crew boss",
                    "ready": ok, "why": None if ok else "No crew portal code yet. Set one on Team Management."})
    return out


def _can_open(user, qbo_id):
    from app.permissions import visible_project_qbo_ids
    allowed = visible_project_qbo_ids(user)
    if allowed is not None and str(qbo_id) not in allowed:
        raise HTTPException(404, "Project not found")


@router.get("/api/messages/portal/{qbo_id}")
def options(qbo_id: str, user=Depends(staff)):
    _can_open(user, qbo_id)
    with engine.connect() as conn:
        return {"project": _job(conn, qbo_id), "options": _options(conn, qbo_id), "email": mailer.is_configured()}


class PortalNew(BaseModel):
    project_qbo_id: str
    portal: str
    key: str
    body: str


@router.post("/api/messages/portal")
def start(req: PortalNew, user=Depends(staff)):
    from app.messages.routes import _post, my_name
    _can_open(user, req.project_qbo_id)
    body = _body(req.body)
    with engine.begin() as conn:
        job = _job(conn, req.project_qbo_id)
        o = next((x for x in _options(conn, req.project_qbo_id) if x["portal"] == req.portal and x["key"] == req.key), None)
        if not o:
            raise HTTPException(400, "They aren't on this job.")
        if not o["ready"]:
            raise HTTPException(400, o["why"])
        tid = _make(conn, o, req.project_qbo_id, job, user["id"])
        to, is_pm = _recipients(conn, req.project_qbo_id)
        _join(conn, tid, (to if is_pm else set()) | {user["id"]})
        _post(conn, tid, user["id"], body)
        t = conn.execute(text("SELECT * FROM staff_message_threads WHERE id = :t"), {"t": tid}).mappings().first()
        me = my_name(conn, user["id"])
    record_audit(user, "message.send", "message_thread", tid, job, {"to": f"{req.portal}:{o['name']}", "project": req.project_qbo_id})
    return {"id": tid, "emailed": copy_to_portal(t, me, body)}
