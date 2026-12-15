"""Customer portal updates (12/14, owner): customers are told about issues, date
changes and anything waiting on them, but only what OPI chooses to show.

Two kinds of update (table customer_portal_notices, migration 0164):
  * told by OPI     a PM flag shared with a customer-facing message (Tell the
                    customer, app/pm/flags.py or the office's Customer Portal page),
                    a date change the office passes on, or a note from the office.
                    The internal flag reason/note is never shown, only the message.
  * automatic       about things the portal already shows them: a change order
                    waiting on them, an invoice coming due or past due, new photos.
                    Made when the customer's dashboard loads (sync_auto).

Each portal login has its own read state (customer_portal_notice_state) and its own
"Email me updates" switch (customer_portal_access.email_alerts, OFF by default).
Email goes out only through app.mailer when it is set up (not yet on prod) and the
customer switched it on; nothing is sent otherwise.

  Customer session
    GET  /api/customer-portal/notices               updates + unread count + email switch
    POST /api/customer-portal/notices/read          {ids: [...]} or {all: true}
    POST /api/customer-portal/settings              {email_alerts: bool}
  Staff (page.customers)
    GET  /api/customer-portal/updates               things to tell customers (open flags, date
                                                    changes) + what was told lately
    POST /api/customer-portal/notices               {project_qbo_id, kind, title, body, source_type, source_id}
    POST /api/customer-portal/notices/{id}/hide
"""
import threading
from datetime import datetime, timedelta
from typing import List, Optional

from fastapi import Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app import mailer
from app.audit import record_audit
from app.auth import require_capability
from app.db import engine
from app.custportal.routes import router, customer, STAFF, X, _project_ids

TOLD = ("issue", "issue_resolved", "schedule", "message")
AUTO = ("change_order", "invoice_due", "invoice_overdue", "photos")
KINDS = TOLD + AUTO
NEW_LOGIN_GRACE_DAYS = 14          # older updates count as read for a brand-new login
DUE_SOON_DAYS = 7
PHOTO_DAYS = 14


def _ins(conn, **v):
    """Store one update once (dedupe_key). With conn.info["cpn_have"] (keys already
    stored), a known key costs no query."""
    have = conn.info.get("cpn_have")
    if have is not None and v.get("dedupe_key") in have:
        return None
    v.setdefault("customer_qbo_id", None)
    v.setdefault("body", None)
    v.setdefault("link", None)
    v.setdefault("source_type", None)
    v.setdefault("source_id", None)
    v.setdefault("event_at", datetime.utcnow())
    v.setdefault("created_by", "auto")
    r = conn.execute(text("""
        INSERT IGNORE INTO customer_portal_notices (customer_qbo_id, project_qbo_id, kind, title, body, link,
                                                    source_type, source_id, dedupe_key, event_at, created_by)
        VALUES (:customer_qbo_id, :project_qbo_id, :kind, :title, :body, :link, :source_type, :source_id,
                :dedupe_key, :event_at, :created_by)"""), v)
    return r.lastrowid if r.rowcount else None


def _m(v):
    return f"${float(v or 0):,.0f}"


def _md(d):
    d = d if not isinstance(d, str) else datetime.fromisoformat(d[:10]).date()
    return f"{d.month:02d}/{d.day:02d}/{d.year % 100:02d}"


# ---------------------------------------------------------------- automatic updates
def sync_auto(projs, inv, waiting, photos, today, dry=False):
    """Make the automatic updates for one customer's projects (idempotent).
    projs/inv/waiting/photos are what the dashboard just built.
    dry=True (12/14, staff preview): store nothing; return the updates that would
    be made now (the ones not stored yet), so the preview shows what the customer
    will see."""
    made, would = 0, []
    try:
        with (engine.connect() if dry else engine.begin()) as conn:
            ids = list(projs) or ["-"]
            conn.info["cpn_have"] = {r[0] for r in conn.execute(X("""
                SELECT dedupe_key FROM customer_portal_notices WHERE project_qbo_id IN :i AND kind IN :k
                  AND dedupe_key IS NOT NULL""", "i", "k"), {"i": ids, "k": list(AUTO)}).all()}

            def add(**v):
                if not dry:
                    return bool(_ins(conn, **v))
                if v["dedupe_key"] not in conn.info["cpn_have"]:
                    conn.info["cpn_have"].add(v["dedupe_key"])
                    would.append(v)
                return False
            for w in waiting:
                p = projs.get(w["project"])
                if not p:
                    continue
                made += add(project_qbo_id=w["project"], kind="change_order",
                            title=f"Change order to review: {w['title']}",
                            body=f"{_m(w['amount'])}. Review it and approve or decline.",
                            link=f"#/client/project/{w['project']}?co=1", source_type="change_order",
                            source_id=str(w["id"]), dedupe_key=f"co:{w['id']}")
            for i in inv:
                bal = float(i["balance_amt"] or 0)
                due = i["due_date"]
                if bal <= 0.005 or not due or str(i["customer_qbo_id"]) not in projs:
                    continue
                due = due if not isinstance(due, datetime) else due.date()
                if i["txn_date"] and (today - (i["txn_date"] if not isinstance(i["txn_date"], datetime) else i["txn_date"].date())).days > 365:
                    continue
                link = f"#/client/project/{i['customer_qbo_id']}?inv={i['qbo_id']}"
                if due < today:
                    made += add(project_qbo_id=str(i["customer_qbo_id"]), kind="invoice_overdue",
                                title=f"Invoice #{i['doc_number']} is past due",
                                body=f"{_m(bal)} was due {_md(due)}.", link=link, source_type="invoice",
                                source_id=str(i["qbo_id"]), dedupe_key=f"inv_late:{i['qbo_id']}",
                                event_at=datetime.combine(due + timedelta(days=1), datetime.min.time()))
                elif (due - today).days <= DUE_SOON_DAYS:
                    made += add(project_qbo_id=str(i["customer_qbo_id"]), kind="invoice_due",
                                title=f"Invoice #{i['doc_number']} is due {_md(due)}",
                                body=f"{_m(bal)} open.", link=link, source_type="invoice",
                                source_id=str(i["qbo_id"]), dedupe_key=f"inv_due:{i['qbo_id']}")
            by_day = {}
            for ph in photos:
                if not ph["date"] or (today - datetime.fromisoformat(ph["date"]).date()).days > PHOTO_DAYS:
                    continue
                k = (ph["project"], ph["date"])
                by_day[k] = by_day.get(k, 0) + 1
            for (pid, d), n in by_day.items():
                if pid not in projs:
                    continue
                made += add(project_qbo_id=pid, kind="photos",
                            title=f"{n} new photo{'s' if n != 1 else ''} from the site",
                            body=None, link=f"#/client/project/{pid}?photos=all",
                            source_type="photos", source_id=f"{pid}:{d}", dedupe_key=f"photos:{pid}:{d}",
                            event_at=datetime.fromisoformat(d))
    except Exception:
        return [] if dry else 0
    if dry:
        return would
    if made:
        deliver_emails_later()
    return made


# 12/14: a staff preview's would-be automatic updates (per customer) for its Updates list.
# Nothing is stored for a preview; these show until the customer's own visit makes them.
_preview_auto = {}


def remember_preview(cq, items):
    _preview_auto[str(cq)] = (datetime.utcnow(), items or [])


def _preview_items(conn, c, project=None):
    """The preview's would-be automatic updates not stored since, shaped like _list's rows."""
    at, items = _preview_auto.get(str(c["customer_qbo_id"]), (None, []))
    if not items or at < datetime.utcnow() - timedelta(hours=2):
        return []
    items = [v for v in items if project is None or v["project_qbo_id"] == project]
    if not items:
        return []
    have = {r[0] for r in conn.execute(X("SELECT dedupe_key FROM customer_portal_notices WHERE dedupe_key IN :k", "k"),
                                       {"k": [v["dedupe_key"] for v in items]}).all()}
    names = dict(conn.execute(X("SELECT qbo_id, display_name FROM qbo_customers WHERE qbo_id IN :i", "i"),
                              {"i": list({v["project_qbo_id"] for v in items})}).all())
    out = []
    for n, v in enumerate(items):
        if v["dedupe_key"] in have:
            continue
        ev = v.get("event_at") or at
        out.append({"id": -(n + 1), "project": v["project_qbo_id"], "project_name": names.get(v["project_qbo_id"]),
                    "kind": v["kind"], "title": v["title"], "body": v.get("body"), "link": v.get("link"),
                    "at": ev.isoformat(timespec="minutes"), "unread": False})
    return out


# ---------------------------------------------------------------- reading them
def _scope(conn, c):
    ids = _project_ids(conn, c["customer_qbo_id"])
    return list(ids) or ["-"], str(c["customer_qbo_id"])


def _list(conn, c, project=None, limit=150):
    ids, cq = _scope(conn, c)
    if project is not None:
        ids = [project] if project in ids else ["-"]
    aid = c.get("id") or 0
    rows = conn.execute(text(f"""
        SELECT n.id, n.project_qbo_id, n.kind, n.title, n.body, n.link, n.source_type, n.source_id, n.event_at,
               s.read_at, qc.display_name project_name
        FROM customer_portal_notices n
        LEFT JOIN customer_portal_notice_state s ON s.notice_id = n.id AND s.access_id = :a
        LEFT JOIN qbo_customers qc ON qc.qbo_id = n.project_qbo_id
        WHERE n.hidden_at IS NULL AND n.event_at <= UTC_TIMESTAMP() + INTERVAL 1 DAY
          AND (n.project_qbo_id IN :ids {"" if project is not None else "OR n.customer_qbo_id = :cq"})
        ORDER BY n.event_at DESC, n.id DESC LIMIT {int(limit)}""").bindparams(bindparam("ids", expanding=True)),
        {"a": aid, "ids": ids, "cq": cq}).mappings().all()
    since = None
    if c.get("id"):
        made = conn.execute(text("SELECT created_at FROM customer_portal_access WHERE id = :i"), {"i": aid}).scalar()
        since = (made or datetime.utcnow()) - timedelta(days=NEW_LOGIN_GRACE_DAYS)
    flags = {}
    fids = [r["source_id"] for r in rows if r["source_type"] == "flag" and r["source_id"]]
    if fids:
        flags = {str(r[0]): r[1] for r in conn.execute(X("SELECT id, resolved_at FROM project_flags WHERE id IN :i", "i"),
                                                       {"i": fids}).all()}
    out = []
    for r in rows:
        unread = bool(c.get("id")) and r["read_at"] is None and (since is None or r["event_at"] >= since)
        x = {"id": r["id"], "project": r["project_qbo_id"], "project_name": r["project_name"], "kind": r["kind"],
             "title": r["title"], "body": r["body"], "link": r["link"], "at": r["event_at"].isoformat(timespec="minutes"),
             "unread": unread}
        if r["source_type"] == "flag" and r["kind"] == "issue":
            res = flags.get(str(r["source_id"]))
            x["status"] = "resolved" if res else "open"
            x["resolved_at"] = res.isoformat(timespec="minutes") if res else None
        out.append(x)
    return out


def unread_counts(c):
    """{"total": n, "by_project": {qbo_id: n}} for the header badge and the project cards."""
    if not c.get("id"):
        return {"total": 0, "by_project": {}}
    with engine.connect() as conn:
        L = _list(conn, c, limit=400)
    by = {}
    for x in L:
        if x["unread"] and x["project"]:
            by[x["project"]] = by.get(x["project"], 0) + 1
    return {"total": sum(1 for x in L if x["unread"]), "by_project": by}


def project_issues(conn, c, qbo_id):
    """(What OPI told the customer about this project: issues, date changes, notes;
    ids of every update on it this login hasn't read)."""
    L = _list(conn, c, project=str(qbo_id), limit=120)
    return [x for x in L if x["kind"] in TOLD][:60], [x["id"] for x in L if x["unread"]]


@router.get("/notices")
def notices(c=Depends(customer)):
    with engine.connect() as conn:
        L = _list(conn, c)
        if c.get("preview"):          # 12/14: plus the automatic ones the customer's next visit makes
            L = sorted(L + _preview_items(conn, c), key=lambda x: x["at"], reverse=True)
        ea = conn.execute(text("SELECT email_alerts FROM customer_portal_access WHERE id = :i"), {"i": c.get("id") or 0}).scalar()
    return {"items": L, "unread": sum(1 for x in L if x["unread"]), "email_alerts": bool(ea),
            "email": c.get("email"), "preview": bool(c.get("preview")), "login": bool(c.get("id"))}


class ReadIn(BaseModel):
    ids: Optional[List[int]] = None
    all: bool = False


@router.post("/notices/read")
def mark_read(body: ReadIn, c=Depends(customer)):
    if c.get("preview"):
        return {"ok": True, "marked": 0}            # a staff preview never changes the customer's state
    with engine.begin() as conn:
        mine = {x["id"] for x in _list(conn, c, limit=400) if x["unread"]}
        ids = mine if body.all else (mine & set(body.ids or []))
        for i in ids:
            conn.execute(text("""INSERT INTO customer_portal_notice_state (access_id, notice_id, read_at) VALUES (:a, :n, NOW())
                                 ON DUPLICATE KEY UPDATE read_at = COALESCE(read_at, NOW())"""), {"a": c["id"], "n": i})
    if ids:
        record_audit({"id": None, "email": f"customer:{c.get('name') or c['id']}"}, "customer_portal.updates_read",
                     "customer_portal_access", c["id"], c.get("display_name"), {"n": len(ids), "all": body.all})
    return {"ok": True, "marked": len(ids)}


class SettingsIn(BaseModel):
    email_alerts: bool


@router.post("/settings")
def settings(body: SettingsIn, c=Depends(customer)):
    if c.get("preview"):
        raise HTTPException(403, "This is a staff preview: only the customer can change their settings.")
    with engine.begin() as conn:
        conn.execute(text("UPDATE customer_portal_access SET email_alerts = :e WHERE id = :i"),
                     {"e": 1 if body.email_alerts else 0, "i": c["id"]})
    record_audit({"id": None, "email": f"customer:{c.get('name') or c['id']}"}, "customer_portal.email_alerts",
                 "customer_portal_access", c["id"], c.get("display_name"), {"on": body.email_alerts})
    return {"ok": True, "email_alerts": body.email_alerts, "email_ready": mailer.is_configured()}


# ---------------------------------------------------------------- email (behind the mailer)
def deliver_emails(access_ids=None):
    """One email per login that switched "Email me updates" on, listing its new unread
    updates. Does nothing until the app's mail server is set up. Returns emails sent."""
    if not mailer.is_configured():
        return 0
    sent = 0
    with engine.connect() as conn:
        q = """SELECT a.id, a.customer_qbo_id, a.name, a.email, a.created_at, c.display_name
               FROM customer_portal_access a LEFT JOIN qbo_customers c ON c.qbo_id = a.customer_qbo_id
               WHERE a.active = 1 AND a.email_alerts = 1 AND a.email IS NOT NULL AND a.email <> ''
                 AND (a.expires_at IS NULL OR a.expires_at > UTC_TIMESTAMP())"""
        rows = conn.execute(text(q)).mappings().all()
    for a in rows:
        if access_ids and a["id"] not in access_ids:
            continue
        c = {"id": a["id"], "customer_qbo_id": a["customer_qbo_id"], "name": a["name"]}
        with engine.connect() as conn:
            L = [x for x in _list(conn, c, limit=60) if x["unread"]]
            done = {r[0] for r in conn.execute(text("""SELECT notice_id FROM customer_portal_notice_state
                                                       WHERE access_id = :a AND emailed_at IS NOT NULL"""), {"a": a["id"]}).all()}
        L = [x for x in L if x["id"] not in done and x["at"] >= (datetime.utcnow() - timedelta(days=3)).isoformat()]
        if not L:
            continue
        from html import escape
        url = f"{mailer.app_base_url()}/#/client"
        body = "<br>".join(f"<b>{escape(x['title'])}</b><br>{escape(x['body'] or '')}<br>" for x in L[:12])
        html = mailer._shell(f"Updates on your projects with OnPoint Installers", body, "Open my projects", url)
        ok = mailer.send_email(a["email"], f"{len(L)} update{'s' if len(L) != 1 else ''} on your OnPoint Installers projects",
                               html, "\n\n".join(f"{x['title']}\n{x['body'] or ''}" for x in L[:12]) + f"\n\n{url}")
        if ok:
            sent += 1
            with engine.begin() as conn:
                for x in L:
                    conn.execute(text("""INSERT INTO customer_portal_notice_state (access_id, notice_id, emailed_at) VALUES (:a, :n, NOW())
                                         ON DUPLICATE KEY UPDATE emailed_at = NOW()"""), {"a": a["id"], "n": x["id"]})
    return sent


def deliver_emails_later():
    if mailer.is_configured():
        threading.Thread(target=lambda: _safe(deliver_emails), daemon=True).start()


def _safe(fn):
    try:
        fn()
    except Exception:
        pass


# ---------------------------------------------------------------- staff: tell the customer
def _roots(conn, qbo_ids):
    """{project qbo id: (root customer qbo id, root name)} walking up three levels."""
    par, name = {}, {}
    todo = {str(i) for i in qbo_ids}
    for _ in range(4):
        todo -= set(par)
        if not todo:
            break
        rows = conn.execute(X("SELECT qbo_id, parent_qbo_id, display_name FROM qbo_customers WHERE qbo_id IN :i", "i"),
                            {"i": list(todo)}).all()
        todo = set()
        for q, p, n in rows:
            par[str(q)], name[str(q)] = (str(p) if p else None), n
            if p and str(p) not in par:
                todo.add(str(p))
    out = {}
    for i in qbo_ids:
        cur, hops = str(i), 0
        while par.get(cur) and hops < 5:
            cur, hops = par[cur], hops + 1
        out[str(i)] = (cur, name.get(cur))
    return out


def share_flag(flag_id, qbo_id, kind, message, user):
    """Tell the customer about a PM flag in the PM's own words (the internal reason and
    note stay internal). kind: issue (raised) or issue_resolved."""
    msg = (message or "").strip()[:2000]
    if not msg:
        return None
    kind = "issue_resolved" if kind == "issue_resolved" else "issue"
    with engine.begin() as conn:
        name = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :q"), {"q": str(qbo_id)}).scalar()
        nid = _ins(conn, project_qbo_id=str(qbo_id), kind=kind,
                   title=("Update: resolved" if kind == "issue_resolved" else "Something to know about your project"),
                   body=msg, link=f"#/client/project/{qbo_id}?updates=1", source_type="flag", source_id=str(flag_id),
                   dedupe_key=f"flag:{flag_id}:{kind}", created_by=user.get("email"))
    if nid:
        record_audit(user, "customer_portal.told", "project", str(qbo_id), name,
                     {"kind": kind, "flag_id": flag_id, "message": msg, "notice_id": nid})
        deliver_emails_later()
    return nid


@router.get("/updates")
def staff_updates(user=Depends(require_capability(STAFF))):
    """Things the office may want to tell customers, and what was told in the last 60 days."""
    with engine.connect() as conn:
        access = {str(r[0]): int(r[1]) for r in conn.execute(text(
            "SELECT customer_qbo_id, COUNT(*) FROM customer_portal_access WHERE active = 1 GROUP BY customer_qbo_id")).all()}
        told = conn.execute(text("""
            SELECT n.id, n.project_qbo_id, n.customer_qbo_id, n.kind, n.title, n.body, n.source_type, n.source_id,
                   n.event_at, n.created_by, n.hidden_at, qc.display_name project_name,
                   (SELECT COUNT(*) FROM customer_portal_notice_state s WHERE s.notice_id = n.id AND s.read_at IS NOT NULL) n_reads
            FROM customer_portal_notices n LEFT JOIN qbo_customers qc ON qc.qbo_id = n.project_qbo_id
            WHERE n.kind IN :k AND n.created_at >= UTC_TIMESTAMP() - INTERVAL 60 DAY
            ORDER BY n.created_at DESC LIMIT 200""").bindparams(bindparam("k", expanding=True)), {"k": list(TOLD)}).mappings().all()
        shared = {(r["source_type"], str(r["source_id"]), r["kind"]) for r in conn.execute(text(
            "SELECT source_type, source_id, kind FROM customer_portal_notices WHERE source_type IN ('flag', 'schedule_change')")).mappings()}
        flags = conn.execute(text("""
            SELECT f.id, f.entity_id, f.kind, f.reason, f.note, f.raised_by, f.raised_at, f.resolved_at, f.resolve_note,
                   qc.display_name job
            FROM project_flags f LEFT JOIN qbo_customers qc ON qc.qbo_id = f.entity_id
            WHERE f.resolved_at IS NULL OR f.resolved_at >= UTC_TIMESTAMP() - INTERVAL 14 DAY
            ORDER BY f.raised_at DESC LIMIT 100""")).mappings().all()
        dates = conn.execute(text("""
            SELECT d.id, d.entity_id, d.action, d.old_start, d.new_start, d.old_end, d.new_end, d.old_overage, d.new_overage,
                   d.changed_by, d.changed_at, qc.display_name job
            FROM schedule_date_changes d LEFT JOIN qbo_customers qc ON qc.qbo_id = d.entity_id
            WHERE d.changed_at >= UTC_TIMESTAMP() - INTERVAL 21 DAY ORDER BY d.changed_at DESC LIMIT 100""")).mappings().all()
        roots = _roots(conn, {str(r["entity_id"]) for r in list(flags) + list(dates)} |
                       {str(r["project_qbo_id"]) for r in told if r["project_qbo_id"]})
    sug = []
    for f in flags:
        e = str(f["entity_id"])
        root, rname = roots.get(e, (None, None))
        if not f["resolved_at"] and ("flag", str(f["id"]), "issue") not in shared:
            sug.append({"type": "flag", "source_id": f["id"], "kind": "issue", "project": e, "project_name": f["job"],
                        "customer": rname, "customer_qbo_id": root, "has_login": bool(access.get(root)),
                        "internal": f"{f['reason']}" + (f": {f['note']}" if f["note"] else ""),
                        "by": f["raised_by"], "at": f["raised_at"].isoformat(timespec="minutes"),
                        "title": "Something to know about your project", "body": ""})
        elif f["resolved_at"] and ("flag", str(f["id"]), "issue") in shared and ("flag", str(f["id"]), "issue_resolved") not in shared:
            sug.append({"type": "flag", "source_id": f["id"], "kind": "issue_resolved", "project": e, "project_name": f["job"],
                        "customer": rname, "customer_qbo_id": root, "has_login": bool(access.get(root)),
                        "internal": f"Resolved: {f['reason']}" + (f": {f['resolve_note']}" if f["resolve_note"] else ""),
                        "by": f["raised_by"], "at": f["resolved_at"].isoformat(timespec="minutes"),
                        "title": "Update: resolved", "body": ""})
    for d in dates:
        e = str(d["entity_id"])
        if ("schedule_change", str(d["id"]), "schedule") in shared:
            continue
        root, rname = roots.get(e, (None, None))
        ns = d["new_start"]
        ne = d["new_end"] + timedelta(days=int(d["new_overage"] or 0)) if d["new_end"] else None
        os_ = d["old_start"]
        oe = d["old_end"] + timedelta(days=int(d["old_overage"] or 0)) if d["old_end"] else None
        if d["action"] == "deleted":
            body = f"A visit planned for {_md(os_)} to {_md(oe)} is off the schedule. Your project manager will confirm the new dates."
        elif d["action"] == "created" or not os_:
            body = f"Your crew is scheduled {_md(ns)} to {_md(ne)}." if ns and ne else "New dates are set."
        else:
            body = f"New dates: {_md(ns)} to {_md(ne)} (was {_md(os_)} to {_md(oe)})." if ns and ne and os_ and oe else "Your dates changed."
        sug.append({"type": "schedule_change", "source_id": d["id"], "kind": "schedule", "project": e, "project_name": d["job"],
                    "customer": rname, "customer_qbo_id": root, "has_login": bool(access.get(root)),
                    "internal": f"Dates changed by {d['changed_by'] or 'the app'}", "by": d["changed_by"],
                    "at": d["changed_at"].isoformat(timespec="minutes"), "title": "Your dates changed", "body": body})
    sug.sort(key=lambda x: x["at"], reverse=True)
    sug.sort(key=lambda x: not x["has_login"])
    out_told = []
    for r in told:
        root, rname = roots.get(str(r["project_qbo_id"]), (r["customer_qbo_id"], None))
        out_told.append({"id": r["id"], "project": r["project_qbo_id"], "project_name": r["project_name"], "customer": rname,
                         "kind": r["kind"], "title": r["title"], "body": r["body"], "by": r["created_by"],
                         "at": r["event_at"].isoformat(timespec="minutes"), "hidden": bool(r["hidden_at"]),
                         "reads": int(r["n_reads"] or 0), "has_login": bool(access.get(root))})
    return {"suggestions": sug, "told": out_told, "email_configured": mailer.is_configured()}


class NoticeIn(BaseModel):
    project_qbo_id: str
    kind: str = "message"
    title: Optional[str] = None
    body: str
    source_type: Optional[str] = None
    source_id: Optional[str] = None


@router.post("/notices")
def tell_customer(body: NoticeIn, user=Depends(require_capability(STAFF))):
    kind = body.kind if body.kind in TOLD else "message"
    msg = (body.body or "").strip()[:2000]
    if len(msg) < 3:
        raise HTTPException(400, "Write the message the customer will see.")
    st = body.source_type if body.source_type in ("flag", "schedule_change") else "office"
    sid = str(body.source_id)[:64] if body.source_id and st != "office" else None
    if st == "flag":
        return {"ok": True, "id": share_flag(int(sid), body.project_qbo_id, kind, msg, user)}
    title = (body.title or "").strip()[:200] or {"schedule": "Your dates changed", "issue": "Something to know about your project",
                                                 "issue_resolved": "Update: resolved"}.get(kind, "A note from OnPoint Installers")
    with engine.begin() as conn:
        name = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :q"), {"q": body.project_qbo_id}).scalar()
        if not name:
            raise HTTPException(404, "Project not found")
        nid = _ins(conn, project_qbo_id=body.project_qbo_id, kind=kind, title=title, body=msg,
                   link=f"#/client/project/{body.project_qbo_id}?updates=1", source_type=st, source_id=sid,
                   dedupe_key=(f"{st}:{sid}:{kind}" if sid else None), created_by=user.get("email"))
    if not nid:
        raise HTTPException(409, "The customer was already told about this.")
    record_audit(user, "customer_portal.told", "project", body.project_qbo_id, name,
                 {"kind": kind, "title": title, "message": msg, "source": st, "source_id": sid, "notice_id": nid})
    deliver_emails_later()
    return {"ok": True, "id": nid}


@router.post("/notices/{nid}/hide")
def hide_notice(nid: int, user=Depends(require_capability(STAFF))):
    with engine.begin() as conn:
        r = conn.execute(text("SELECT project_qbo_id, title FROM customer_portal_notices WHERE id = :i"), {"i": nid}).mappings().first()
        if not r:
            raise HTTPException(404, "Update not found")
        conn.execute(text("UPDATE customer_portal_notices SET hidden_at = NOW(), hidden_by = :b WHERE id = :i AND hidden_at IS NULL"),
                     {"b": user.get("email"), "i": nid})
    record_audit(user, "customer_portal.untold", "customer_portal_notice", nid, r["title"], {"project_qbo_id": r["project_qbo_id"]})
    return {"ok": True}


# projects a staff user can tell a customer about (search), for the "Write to a customer" box
@router.get("/projects-search")
def projects_search(q: str = "", user=Depends(require_capability(STAFF))):
    like = f"%{q.strip()}%"
    if len(q.strip()) < 2:
        return {"items": []}
    with engine.connect() as conn:
        rows = conn.execute(text("""SELECT qc.qbo_id, qc.display_name FROM qbo_customers qc JOIN projects p ON p.qbo_customer_id = qc.id
                                    WHERE qc.display_name LIKE :q ORDER BY (p.status = 'completed'), qc.display_name LIMIT 15"""),
                            {"q": like}).mappings().all()
        roots = _roots(conn, [r["qbo_id"] for r in rows])
        access = {str(r[0]) for r in conn.execute(text("SELECT DISTINCT customer_qbo_id FROM customer_portal_access WHERE active = 1")).all()}
    return {"items": [{"qbo_id": r["qbo_id"], "name": r["display_name"], "customer": roots[str(r["qbo_id"])][1],
                       "has_login": roots[str(r["qbo_id"])][0] in access} for r in rows]}

