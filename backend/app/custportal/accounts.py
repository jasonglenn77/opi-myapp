"""Customer portal (12/14, owner): give every customer company portal access, fast.

  Staff (page.customers)
    GET  /api/customer-portal/candidates?recent_days=365   every customer company with active or
                                                           recent projects, the emails we have for its
                                                           people, and who already has a login
    POST /api/customer-portal/access/bulk                  {items: [{customer_qbo_id, name, email, contact_id}]}
                                                           -> a login per row. NO email is sent: the
                                                           customer signs in with their email on the
                                                           website's Customer login (the office can also
                                                           copy each private link once)

A login is a customer_portal_access row (routes.py): the customer types its email on
#/client and gets a sign-in link (emailed once the mail server is set up; until then
the office is told and passes it on).
"""
import secrets
from collections import defaultdict
from datetime import date, datetime, timedelta
from typing import List, Optional

from fastapi import Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import text

from app import mailer
from app.audit import record_audit
from app.auth import require_capability
from app.db import engine
from app.custportal.routes import router, STAFF, X, _h


def _root_map(conn):
    """{qbo_id: root qbo_id} plus the customer rows, from one read of qbo_customers."""
    rows = conn.execute(text("SELECT id, qbo_id, parent_qbo_id, display_name, email, is_project FROM qbo_customers")).mappings().all()
    by = {str(r["qbo_id"]): r for r in rows}
    root = {}
    for q in by:
        cur, hops = q, 0
        while by.get(cur) and by[cur]["parent_qbo_id"] and str(by[cur]["parent_qbo_id"]) in by and hops < 6:
            cur, hops = str(by[cur]["parent_qbo_id"]), hops + 1
        root[q] = cur
    return by, root


@router.get("/candidates")
def candidates(recent_days: int = 365, user=Depends(require_capability(STAFF))):
    recent_days = max(30, min(int(recent_days or 365), 3650))
    since = date.today() - timedelta(days=recent_days)
    with engine.connect() as conn:
        by, root = _root_map(conn)
        projs = conn.execute(text("""
            SELECT qc.qbo_id, p.status,
                   (SELECT MAX(COALESCE(DATE_ADD(psi.end_date, INTERVAL COALESCE(psi.overage_days, 0) DAY), psi.start_date))
                    FROM project_schedule_items psi WHERE psi.project_id = p.id AND COALESCE(psi.status, '') <> 'canceled') last_day
            FROM qbo_customers qc JOIN projects p ON p.qbo_customer_id = qc.id
            WHERE COALESCE(p.status, '') <> 'canceled'""")).mappings().all()
        last_inv = {str(r[0]): r[1] for r in conn.execute(text("""
            SELECT customer_qbo_id, MAX(txn_date) FROM qbo_transactions WHERE entity_type = 'Invoice' GROUP BY customer_qbo_id""")).all()}
        contacts = conn.execute(text("""SELECT id, qbo_customer_id, full_name, first_name, last_name, email, title, is_primary
                                        FROM contacts WHERE active = 1 AND email IS NOT NULL AND email LIKE '%@%'""")).mappings().all()
        mains = {int(r[0]) for r in conn.execute(text("SELECT contact_id FROM project_main_contacts")).all()}
        logins = conn.execute(text("""SELECT id, customer_qbo_id, name, email, active, last_used_at, created_at
                                      FROM customer_portal_access WHERE active = 1 AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP())""")).mappings().all()
    pk_to_q = {r["id"]: q for q, r in by.items()}
    co = defaultdict(lambda: {"active": 0, "recent": 0, "total": 0, "last": None})
    for p in projs:
        q = str(p["qbo_id"])
        r = root.get(q)
        if not r:
            continue
        x = co[r]
        x["total"] += 1
        ds = [d.date() if isinstance(d, datetime) else (date.fromisoformat(str(d)[:10]) if isinstance(d, str) else d)
              for d in (p["last_day"], last_inv.get(q)) if d]
        last = max(ds) if ds else None
        if p["status"] in ("not_started", "in_progress"):
            x["active"] += 1
        elif last and last >= since:
            x["recent"] += 1
        if last and (x["last"] is None or last > x["last"]):
            x["last"] = last
    people = defaultdict(dict)
    for c in contacts:
        q = pk_to_q.get(c["qbo_customer_id"])
        r = root.get(q) if q else None
        if not r:
            continue
        em = c["email"].strip().lower()
        nm = (c["full_name"] or f"{c['first_name'] or ''} {c['last_name'] or ''}").strip() or None
        src = "Main contact on a job" if c["id"] in mains else ("Contact" if q == r else "Site contact on a job")
        rank = 0 if c["id"] in mains else (1 if q == r else 2)
        cur = people[r].get(em)
        if not cur or rank < cur["rank"]:
            people[r][em] = {"email": c["email"].strip(), "name": nm, "title": c["title"], "source": src, "contact_id": c["id"], "rank": rank}
    have = defaultdict(list)
    for a in logins:
        r = root.get(str(a["customer_qbo_id"]), str(a["customer_qbo_id"]))
        have[r].append({"id": a["id"], "name": a["name"], "email": a["email"],
                        "last_used": str(a["last_used_at"])[:10] if a["last_used_at"] else None})
    out = []
    for r, x in co.items():
        if not (x["active"] or x["recent"]):
            continue
        row = by.get(r)
        if not row:
            continue
        ems = sorted(people[r].values(), key=lambda e: (e["rank"], e["name"] or e["email"]))
        qb = (row["email"] or "").strip()
        if qb and "@" in qb and qb.lower() not in people[r]:
            for one in [e.strip() for e in qb.replace(";", ",").split(",") if "@" in e][:2]:
                ems.append({"email": one, "name": None, "title": None, "source": "QuickBooks billing email", "contact_id": None, "rank": 3})
        login_emails = {(h["email"] or "").lower() for h in have.get(r, [])}
        out.append({"qbo_id": r, "name": row["display_name"], "active": x["active"], "recent": x["recent"], "projects": x["total"],
                    "last": str(x["last"]) if x["last"] else None,
                    "emails": [{k: v for k, v in e.items() if k != "rank"} | {"has_login": e["email"].lower() in login_emails} for e in ems[:8]],
                    "logins": have.get(r, [])})
    out.sort(key=lambda c: (bool(c["logins"]), -c["active"], -(c["recent"]), c["name"] or ""))
    summary = {"customers": len(out), "with_login": sum(1 for c in out if c["logins"]),
               "without_login": sum(1 for c in out if not c["logins"]),
               "no_email": sum(1 for c in out if not c["emails"]),
               "only_billing_email": sum(1 for c in out if c["emails"] and all(e["source"] == "QuickBooks billing email" for e in c["emails"]))}
    return {"items": out, "summary": summary, "recent_days": recent_days, "email_configured": mailer.is_configured()}


class BulkItem(BaseModel):
    customer_qbo_id: str
    name: Optional[str] = None
    email: str
    contact_id: Optional[int] = None


class BulkIn(BaseModel):
    items: List[BulkItem]
    days: Optional[int] = 365


@router.post("/access/bulk")
def bulk_access(body: BulkIn, user=Depends(require_capability(STAFF))):
    if not body.items:
        raise HTTPException(400, "Pick at least one person.")
    if len(body.items) > 200:
        raise HTTPException(400, "Up to 200 at a time.")
    exp = datetime.utcnow() + timedelta(days=max(1, min(body.days or 365, 730)))
    made, skipped = [], []
    with engine.begin() as conn:
        for it in body.items:
            em = (it.email or "").strip()
            if "@" not in em or "." not in em.split("@")[-1]:
                skipped.append({"customer_qbo_id": it.customer_qbo_id, "email": em, "why": "Not an email address"})
                continue
            cust = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :q"), {"q": it.customer_qbo_id}).scalar()
            if not cust:
                skipped.append({"customer_qbo_id": it.customer_qbo_id, "email": em, "why": "Customer not found"})
                continue
            dup = conn.execute(text("""SELECT id FROM customer_portal_access WHERE customer_qbo_id = :c AND LOWER(email) = :e
                                       AND active = 1 AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP())"""),
                               {"c": it.customer_qbo_id, "e": em.lower()}).scalar()
            if dup:
                skipped.append({"customer_qbo_id": it.customer_qbo_id, "customer": cust, "email": em, "why": "Already has a login"})
                continue
            tok = secrets.token_urlsafe(32)
            res = conn.execute(text("""
                INSERT INTO customer_portal_access (customer_qbo_id, contact_id, name, email, token_hash, expires_at, created_by)
                VALUES (:c, :ct, :n, :e, :h, :x, :by)"""), {"c": it.customer_qbo_id, "ct": it.contact_id, "n": (it.name or "").strip()[:160] or None,
                                                          "e": em, "h": _h(tok), "x": exp, "by": user["email"]})
            made.append({"id": res.lastrowid, "customer_qbo_id": it.customer_qbo_id, "customer": cust, "name": it.name, "email": em,
                         "link": f"{mailer.app_base_url()}/#/client?k={tok}"})
    for m in made:
        record_audit(user, "customer_portal.create", "customer_portal_access", m["id"], m["customer"],
                     {"name": m["name"], "email": m["email"], "via": "bulk", "emailed": False})
    return {"ok": True, "made": made, "skipped": skipped}
