"""Project Setup: parked jobs and canceled projects (2026-12-08, owner + Ashley).

Parked ("revisit later"): a job Ashley has reviewed but can't schedule yet. It
leaves To do and sits under the Parked tab with a note and an optional revisit
date. On the revisit date (help/watch.py runs release_due) it ends by itself,
the job is back on To do, and whoever parked it gets a bell. Without a date it
stays until someone clicks Unpark. Parking changes no dates, schedules or Cash
Flow: it's only which Setup list the job shows on.

Canceled: the existing Cancel project (POST /api/projects/{id}/status) marks
every schedule line canceled, so the project drops off Setup's lists. canceled()
lists them, with who canceled each, when and why (audit_log project.cancel), so
they can be found and restored.
"""
from datetime import date, datetime

from sqlalchemy import bindparam, text

from app.audit import record_audit


def _subjects(row):
    """The Setup job's keys: its own key plus opp:<id> for each pipeline row (a
    job parked before its project existed is found once it's linked)."""
    ids = [row.get("opportunity_id"), *(row.get("other_opportunities") or [])]
    return [str(row["key"])] + [f"opp:{i}" for i in ids if i]


def open_parks(conn):
    """{subject: park dict} for every job parked right now."""
    out = {}
    for r in conn.execute(text("""SELECT id, subject, note, revisit_on, parked_by, parked_at
                                   FROM project_setup_parked WHERE ended_at IS NULL ORDER BY id""")).mappings():
        out[str(r["subject"])] = {"id": r["id"], "note": r["note"],
                                  "revisit_on": str(r["revisit_on"]) if r["revisit_on"] else None,
                                  "by": r["parked_by"], "at": str(r["parked_at"])}
    return out


def apply(conn, rows):
    """Mark parked rows and take them off To do. A parked job still comes back on
    To do when something new needs an answer: a change sent it back for
    re-review, a date change needs a reason, or a crew accepted an offer."""
    parks = open_parks(conn)
    if not parks:
        return rows
    for r in rows:
        p = next((parks[s] for s in _subjects(r) if s in parks), None)
        if not p:
            continue
        r["parked"] = p
        urgent = r.get("needs_review") or r.get("unanswered_dates") or r.get("offers_to_approve")
        r["in_todo"] = bool(r.get("in_todo") and urgent)
    return rows


def park(conn, row, note, revisit_on, user):
    note = (note or "").strip()
    if not note:
        raise ValueError("Say why it's parked (a short note)")
    rv = None
    if revisit_on:
        try:
            rv = date.fromisoformat(str(revisit_on)[:10])
        except ValueError:
            raise ValueError("Revisit date as YYYY-MM-DD")
    subs = _subjects(row)
    conn.execute(text("""UPDATE project_setup_parked SET ended_at = NOW(), ended_by = :u, ended_how = 'unparked'
                         WHERE ended_at IS NULL AND subject IN :s""").bindparams(bindparam("s", expanding=True)),
                 {"u": user.get("email"), "s": subs})
    conn.execute(text("""INSERT INTO project_setup_parked (subject, note, revisit_on, parked_by_user_id, parked_by)
                         VALUES (:s, :n, :r, :uid, :u)"""),
                 {"s": str(row["key"]), "n": note[:1000], "r": rv, "uid": user.get("id"), "u": user.get("email")})
    record_audit(user, "setup.park", "project", row.get("project_qbo_id") or row["key"],
                 row.get("project_name") or row.get("title"), {"note": note, "revisit_on": str(rv) if rv else None})


def unpark(conn, row, user):
    n = conn.execute(text("""UPDATE project_setup_parked SET ended_at = NOW(), ended_by = :u, ended_how = 'unparked'
                             WHERE ended_at IS NULL AND subject IN :s""").bindparams(bindparam("s", expanding=True)),
                     {"u": user.get("email"), "s": _subjects(row)}).rowcount
    if n:
        record_audit(user, "setup.unpark", "project", row.get("project_qbo_id") or row["key"],
                     row.get("project_name") or row.get("title"), None)
    return n


def release_due(today=None):
    """Parks whose revisit date has come: end them (the job is back on To do) and
    ring the bell of whoever parked it. Called from help/watch.run (about once a
    minute). Returns how many notifications were stored."""
    from app.db import engine
    from app.help.notify import notify
    today = today or date.today()
    with engine.begin() as conn:
        due = conn.execute(text("""SELECT id, subject, note, revisit_on, parked_by_user_id, parked_by
                                   FROM project_setup_parked
                                   WHERE ended_at IS NULL AND revisit_on IS NOT NULL AND revisit_on <= :d"""),
                           {"d": today}).mappings().all()
        if not due:
            return 0
        conn.execute(text("""UPDATE project_setup_parked SET ended_at = NOW(), ended_by = 'revisit date', ended_how = 'revisit'
                             WHERE id IN :ids""").bindparams(bindparam("ids", expanding=True)),
                     {"ids": [r["id"] for r in due]})
        names = {}
        eids = [r["subject"] for r in due if not str(r["subject"]).startswith("opp:")]
        if eids:
            names = {str(a): b for a, b in conn.execute(text(
                "SELECT qbo_id, display_name FROM qbo_customers WHERE qbo_id IN :e").bindparams(bindparam("e", expanding=True)),
                {"e": eids}).all()}
    sent = 0
    for r in due:
        name = names.get(str(r["subject"])) or str(r["subject"])
        record_audit(None, "setup.unpark", "project", r["subject"], name, {"how": "revisit date", "revisit_on": str(r["revisit_on"])})
        if r["parked_by_user_id"]:
            sent += notify([r["parked_by_user_id"]], "setup.parked", f"Back on To do: {name}",
                           body=f"You parked this job until {r['revisit_on']:%m/%d/%y}: {r['note']}",
                           link=f"#/setup?job={r['subject']}", subject=str(r["subject"]),
                           dedupe_key=f"setup.parked:{r['id']}")
    return sent


def canceled(conn):
    """Every canceled project (every schedule line canceled), with who canceled it,
    when and why from the audit log, newest first."""
    from app.projects import lifecycle as LC
    eids = [e for e, v in LC.statuses(conn).items() if v["status"] == "canceled"]
    if not eids:
        return []
    info = {str(r["e"]): r for r in conn.execute(text("""
        SELECT qc.qbo_id AS e, qc.display_name AS name, parent.display_name AS customer
        FROM qbo_customers qc LEFT JOIN qbo_customers parent ON parent.qbo_id = qc.parent_qbo_id
        WHERE qc.qbo_id IN :e""").bindparams(bindparam("e", expanding=True)), {"e": eids}).mappings()}
    who = {}
    for r in conn.execute(text("""SELECT target_id, actor_email, created_at, detail FROM audit_log
                                  WHERE action = 'project.cancel' AND target_id IN :e ORDER BY id""")
                          .bindparams(bindparam("e", expanding=True)), {"e": eids}).mappings():
        who[str(r["target_id"])] = r            # the last cancel wins
    import json
    out = []
    for e in eids:
        a = who.get(str(e))
        det = {}
        if a and a["detail"]:
            try:
                det = json.loads(a["detail"]) if isinstance(a["detail"], str) else dict(a["detail"])
            except Exception:
                det = {}
        i = info.get(str(e)) or {}
        out.append({"key": str(e), "project_qbo_id": str(e), "project_name": i.get("name") or str(e),
                    "customer": i.get("customer"),
                    "canceled_by": a["actor_email"] if a else None,
                    "canceled_at": str(a["created_at"]) if a else None,
                    "reason": det.get("reason") if a else None})
    out.sort(key=lambda r: r["canceled_at"] or "", reverse=True)
    return out
