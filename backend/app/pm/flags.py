"""Flag / Ask for help on a job (12/6).

A PM (or anyone working the job) raises a flag with a reason and a note. The
office and the job's PMs get a bell alert, and the Projects dashboard shows a
red banner until someone resolves it with a note. Nothing here changes dates,
money or the forecast: it's a signal, not the office hold tool.

The reasons are a starter list; OPI will decide what counts as a red flag.
"""
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import text

from app.audit import record_audit
from app.auth import require_capability
from app.db import engine
from app.permissions import PAGE_PM_PORTAL

router = APIRouter(prefix="/api/pm", tags=["pm-flags"])

REASONS = [
    "Site not ready or no access",
    "Material missing, short or damaged",
    "Crew short or didn't show",
    "Customer issue or change request",
    "Safety concern",
    "Schedule at risk",
    "Paperwork or payment",
    "Other",
]
KIND_LABEL = {"flag": "Flag", "help": "Help needed"}


class FlagIn(BaseModel):
    kind: str = "flag"
    reason: str
    note: Optional[str] = None
    customer_message: Optional[str] = None   # 12/14: "Tell the customer" (customer portal), in plain words


class ResolveIn(BaseModel):
    note: Optional[str] = None
    customer_message: Optional[str] = None   # 12/14: tell the customer it's resolved


def _row(r):
    d = dict(r)
    for k in ("raised_at", "resolved_at"):
        if d.get(k):
            d[k] = d[k].isoformat(timespec="minutes")
    d["kind_label"] = KIND_LABEL.get(d["kind"], "Flag")
    return d


def _recipients(conn, qbo_id, exclude_id=None):
    from app.help.notify import users_with_capability
    from app.help.watch import _project_people
    people, _ = _project_people(conn, qbo_ids={qbo_id})
    pms = set((people.get(qbo_id) or (None, []))[1])
    ids = set(users_with_capability("page.assignment")) | pms
    ids.discard(exclude_id)
    return ids


@router.get("/flags")
def active_flags(user=Depends(require_capability(PAGE_PM_PORTAL))):
    """Every open flag, newest first, for the dashboard banner."""
    with engine.connect() as conn:
        rows = conn.execute(text("""
            SELECT f.*, qc.display_name AS job_name FROM project_flags f
            LEFT JOIN qbo_customers qc ON qc.qbo_id = f.entity_id
            WHERE f.resolved_at IS NULL ORDER BY f.raised_at DESC""")).mappings().all()
        # 12/7 (owner): a job keeps a record that it HAD issues once they're resolved
        past = {str(r[0]): int(r[1]) for r in conn.execute(text("""
            SELECT entity_id, COUNT(*) FROM project_flags WHERE resolved_at IS NOT NULL GROUP BY entity_id""")).all()}
    return {"flags": [_row(r) for r in rows], "reasons": REASONS, "past": past}


@router.get("/project/{qbo_id}/flags")
def project_flags(qbo_id: str, user=Depends(require_capability(PAGE_PM_PORTAL))):
    """Every flag on the job, open first, then the resolved history newest first."""
    with engine.connect() as conn:
        rows = conn.execute(text("""
            SELECT * FROM project_flags WHERE entity_id = :e
            ORDER BY resolved_at IS NULL DESC, raised_at DESC LIMIT 200"""), {"e": qbo_id}).mappings().all()
    return {"flags": [_row(r) for r in rows], "reasons": REASONS}


@router.post("/project/{qbo_id}/flags")
def raise_flag(qbo_id: str, body: FlagIn, user=Depends(require_capability(PAGE_PM_PORTAL))):
    kind = body.kind if body.kind in KIND_LABEL else "flag"
    reason = (body.reason or "").strip()[:80]
    note = (body.note or "").strip()[:4000] or None
    if not reason:
        raise HTTPException(400, "Pick a reason.")
    if reason == "Other" and not note:
        raise HTTPException(400, "Add a note saying what's wrong.")
    with engine.begin() as conn:
        name = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :q"), {"q": qbo_id}).scalar()
        if not name:
            raise HTTPException(404, "Project not found")
        fid = conn.execute(text("""
            INSERT INTO project_flags (entity_id, kind, reason, note, raised_by, raised_by_id)
            VALUES (:e, :k, :r, :n, :b, :bi)"""),
            {"e": qbo_id, "k": kind, "r": reason, "n": note, "b": user.get("email"), "bi": user.get("id")}).lastrowid
        to = _recipients(conn, qbo_id, exclude_id=user.get("id"))
    record_audit(user, f"project.{kind}_raised", "project", qbo_id, name, {"reason": reason, "note": note, "flag_id": fid})
    try:
        from app.help.notify import notify
        notify(to, f"project.{kind}", f"{KIND_LABEL[kind]}: {name}",
               body=f"{reason}" + (f"\n{note}" if note else "") + f"\nRaised by {user.get('email')}",
               link=f"#/pm/project/{qbo_id}", subject=qbo_id, dedupe_key=f"project.flag:{fid}")
    except Exception:
        pass
    if (body.customer_message or "").strip():     # 12/14: only this message reaches the customer portal
        from app.custportal.alerts import share_flag
        share_flag(fid, qbo_id, "issue", body.customer_message, user)
    return project_flags(qbo_id, user)


@router.post("/flags/{fid}/resolve")
def resolve_flag(fid: int, body: ResolveIn, user=Depends(require_capability(PAGE_PM_PORTAL))):
    with engine.begin() as conn:
        f = conn.execute(text("""SELECT f.*, qc.display_name AS job_name FROM project_flags f
                                 LEFT JOIN qbo_customers qc ON qc.qbo_id = f.entity_id WHERE f.id = :i"""),
                         {"i": fid}).mappings().first()
        if not f:
            raise HTTPException(404, "Flag not found")
        if f["resolved_at"]:
            return project_flags(f["entity_id"], user)
        note = (body.note or "").strip()[:4000] or None
        conn.execute(text("UPDATE project_flags SET resolved_at = NOW(), resolved_by = :b, resolve_note = :n WHERE id = :i"),
                     {"b": user.get("email"), "n": note, "i": fid})
    record_audit(user, f"project.{f['kind']}_resolved", "project", f["entity_id"], f["job_name"],
                 {"reason": f["reason"], "note": note, "flag_id": fid})
    try:
        if f["raised_by_id"] and f["raised_by_id"] != user.get("id"):
            from app.help.notify import notify
            notify([f["raised_by_id"]], "project.flag_resolved", f"Resolved: {f['reason']} on {f['job_name']}",
                   body=(note or "") + f"\nResolved by {user.get('email')}", link=f"#/pm/project/{f['entity_id']}",
                   subject=f["entity_id"], dedupe_key=f"project.flag_resolved:{fid}")
    except Exception:
        pass
    if (body.customer_message or "").strip():     # 12/14: tell the customer it's resolved
        from app.custportal.alerts import share_flag
        share_flag(fid, f["entity_id"], "issue_resolved", body.customer_message, user)
    return project_flags(f["entity_id"], user)
