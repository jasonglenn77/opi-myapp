"""
Customer portal: a customer (or dealer) sees their own projects with no app
account: status and schedule, invoices and balances, documents, and change
orders to approve or decline.

Access is a private link staff create for a customer contact (like the crew
passcodes): the link's token is shown once, only its hash is kept, and it can be
revoked. Opening it gives a 30-day customer session that can only call the
customer endpoints below and only for that customer's projects.

  Staff (page.customers)
    GET  /api/customer-portal/customers?q=          customers to give access to
    GET  /api/customer-portal/access                every link, who it's for, last used
    POST /api/customer-portal/access                {customer_qbo_id, name, email, contact_id, days} -> {link}
    POST /api/customer-portal/access/{id}/revoke
    POST /api/customer-portal/preview               {customer_qbo_id} or {access_id} -> 2-hour read-only preview session
    GET  /api/customer-portal/preview/options?q=    customers, logins and projects to preview (preview.py)
  Public
    POST /api/customer-portal/login                 {token} -> customer session
    POST /api/customer-portal/request-link          {email} -> same answer whatever the email (12/9)
    POST /api/customer-portal/login-link            {token} -> customer session from a sign-in link
  Customer session
    GET  /api/customer-portal/me
    GET  /api/customer-portal/projects
    GET  /api/customer-portal/project/{qbo_id}      schedule, invoices, documents, change orders
    GET  /api/customer-portal/file/{doc_id}         signed link to one of their documents
    POST /api/customer-portal/change-order/{co_id}/respond   {decision, name, note}
"""
import hashlib
import secrets
from html import escape as _he
from datetime import datetime, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from jose import JWTError, jwt
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app import mailer
from app.audit import record_audit
from app.auth import JWT_ALG, JWT_SECRET, require_capability
from app.db import engine
from app.s3 import signed_file_url

router = APIRouter(prefix="/api/customer-portal", tags=["customer-portal"])
STAFF = "page.customer_portal"
SESSION_DAYS = 30
DOC_FOLDERS = {"5_purchase_orders": "Purchase orders", "4_quotes": "Quotes & estimates",
               # 2026-11-25: the PM's emails link here for photos instead of Drive
               "6_project_management/2_construction/1_before_pictures": "Before photos",
               "6_project_management/2_construction/2_active_pictures": "Progress photos",
               "6_project_management/2_construction/4_drawing_updates": "Progress drawings",
               "6_project_management/2_construction/6_project_completion": "Completion"}
# 12/6: any file the office shares (app/custportal/sharing.py) shows under its folder's name
DOC_GROUPS = {**DOC_FOLDERS, "1_request_for_quote": "Request for quote", "2_drawings_calcs": "Drawings",
              "3_bill_of_materials": "Bill of materials", "6_project_management/1_kickoff": "Kickoff",
              "6_project_management/2_construction/3_bols": "Bills of lading",
              "6_project_management/2_construction/5_anchor_installation": "Anchor installation",
              "7_notes": "Notes", "9_marketing": "Photos", "10_crew_documents": "Documents"}


def _doc_rows(conn, qbo_id):
    """The project's files plus its Pipeline row's (quotes and POs are filed on
    the opportunity once it's linked), with the office's share choice."""
    opp = conn.execute(text("SELECT id FROM opportunities WHERE project_qbo_id = :p ORDER BY id DESC LIMIT 1"),
                       {"p": qbo_id}).scalar()
    # 12/9: two indexed lookups (the OR form scanned the whole table: 1.2 s on a big job)
    return conn.execute(text("""SELECT * FROM (
                                  SELECT id, entity_type, folder, original_filename, content_type, created_at, customer_share
                                  FROM documents WHERE entity_type = 'project' AND entity_id = :e
                                    AND drive_removed_at IS NULL AND s3_key IS NOT NULL
                                  UNION ALL
                                  SELECT id, entity_type, folder, original_filename, content_type, created_at, customer_share
                                  FROM documents WHERE entity_type = 'opportunity' AND entity_id = :o
                                    AND drive_removed_at IS NULL AND s3_key IS NOT NULL) d
                                ORDER BY folder, created_at DESC"""), {"e": qbo_id, "o": str(opp) if opp else "-"}).mappings().all()


def _doc_for_customer(conn, c, doc_id):
    """The document if this customer may open it, else 404."""
    from app.custportal.sharing import shared
    d = conn.execute(text("""SELECT entity_type, entity_id, folder, s3_key, original_filename, customer_share
                             FROM documents WHERE id = :i AND drive_removed_at IS NULL"""), {"i": doc_id}).mappings().first()
    if not d or not d["s3_key"] or not shared(d["folder"], d["original_filename"], d["customer_share"]):
        raise HTTPException(404, "Document not found")
    pid = d["entity_id"]
    if d["entity_type"] == "opportunity":
        pid = conn.execute(text("SELECT project_qbo_id FROM opportunities WHERE id = :i"), {"i": d["entity_id"]}).scalar()
    elif d["entity_type"] != "project":
        pid = None
    if not pid:
        raise HTTPException(404, "Document not found")
    _own(conn, c, str(pid))
    return d
STATUS = {"not_started": "Scheduled", "in_progress": "In progress", "completed": "Complete", "on_hold": "On hold",
          "pending": "Being scheduled", "needs_attention": "Being scheduled", "canceled": "Canceled"}


def _h(tok):
    return hashlib.sha256(tok.encode()).hexdigest()


# ---------------------------------------------------------------- staff
@router.get("/customers")
def customers(q: str = "", user=Depends(require_capability(STAFF))):
    like = f"%{q.strip()}%"
    with engine.connect() as conn:
        rows = conn.execute(text("""
            SELECT c.qbo_id, c.display_name, c.email,
                   (SELECT COUNT(*) FROM qbo_customers p WHERE p.is_project = 1 AND (p.parent_qbo_id = c.qbo_id
                      OR p.parent_qbo_id IN (SELECT m.qbo_id FROM qbo_customers m WHERE m.parent_qbo_id = c.qbo_id))) AS projects
            FROM qbo_customers c WHERE c.is_project = 0 AND c.display_name LIKE :q
            ORDER BY projects DESC, c.display_name LIMIT 25"""), {"q": like}).mappings().all()
    return {"items": [dict(r) for r in rows if r["projects"]]}


@router.get("/access")
def list_access(user=Depends(require_capability(STAFF))):
    with engine.connect() as conn:
        rows = conn.execute(text("""
            SELECT a.id, a.customer_qbo_id, c.display_name AS customer, a.name, a.email, a.active, a.expires_at,
                   a.created_by, a.created_at, a.last_used_at
            FROM customer_portal_access a LEFT JOIN qbo_customers c ON c.qbo_id = a.customer_qbo_id
            ORDER BY a.active DESC, a.created_at DESC""")).mappings().all()
    return {"items": [{k: (str(v) if isinstance(v, datetime) else v) for k, v in dict(r).items()} for r in rows],
            "email_configured": mailer.is_configured()}


class AccessIn(BaseModel):
    customer_qbo_id: str
    name: Optional[str] = None
    email: Optional[str] = None
    contact_id: Optional[int] = None
    days: Optional[int] = 365


@router.post("/access")
def create_access(body: AccessIn, user=Depends(require_capability(STAFF))):
    tok = secrets.token_urlsafe(32)
    exp = datetime.utcnow() + timedelta(days=max(1, min(body.days or 365, 730)))
    with engine.begin() as conn:
        cust = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :q"), {"q": body.customer_qbo_id}).scalar()
        if not cust:
            raise HTTPException(404, "Customer not found")
        res = conn.execute(text("""
            INSERT INTO customer_portal_access (customer_qbo_id, contact_id, name, email, token_hash, expires_at, created_by)
            VALUES (:c, :ct, :n, :e, :h, :x, :by)"""), {"c": body.customer_qbo_id, "ct": body.contact_id, "n": (body.name or "").strip() or None,
                                                      "e": (body.email or "").strip() or None, "h": _h(tok), "x": exp, "by": user["email"]})
    link = f"{mailer.app_base_url()}/#/client?k={tok}"
    record_audit(user, "customer_portal.create", "customer_portal_access", res.lastrowid, cust, {"name": body.name, "email": body.email})
    sent = False
    if body.email and mailer.is_configured():
        html = mailer._shell(f"Your projects with OnPoint Installers",
                             f"Hi{(' ' + body.name.split()[0]) if body.name else ''},<br><br>Here's your private link to follow your projects with "
                             "OnPoint Installers: status and dates, invoices, documents, and change orders to approve.", "Open my projects", link)
        sent = mailer.send_email(body.email, "Your OnPoint Installers project portal", html, f"Your projects: {link}")
    return {"ok": True, "id": res.lastrowid, "link": link, "emailed": sent}


class PreviewIn(BaseModel):
    customer_qbo_id: Optional[str] = None
    access_id: Optional[int] = None       # 12/14: preview one login (its name and read marks)


PREVIEW_HOURS = 2


@router.post("/preview")
def preview(body: PreviewIn, user=Depends(require_capability(STAFF))):
    """12/7 (owner): staff (page.customers) see the portal exactly as this customer
    does, read-only: a 2-hour preview session, no link made, nothing written to the
    customer's access rows. Approve/Decline refuse preview sessions.
    12/14: by QuickBooks customer (with or without a login) or by one login
    (access_id). Every request made with the session checks again that the staff
    user is active and still has page.customers (customer() below)."""
    aid, login = None, None
    with engine.connect() as conn:
        if body.access_id:
            login = conn.execute(text("SELECT id, customer_qbo_id, name, email FROM customer_portal_access WHERE id = :i"),
                                 {"i": body.access_id}).mappings().first()
            if not login:
                raise HTTPException(404, "Login not found")
            aid, cq = login["id"], str(login["customer_qbo_id"])
        elif body.customer_qbo_id:
            cq = str(body.customer_qbo_id)
        else:
            raise HTTPException(400, "Pick a customer or a login")
        cust = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :q"), {"q": cq}).scalar()
    if not cust:
        raise HTTPException(404, "Customer not found")
    claims = {"cust_session": True, "preview": True, "cq": cq, "by": user.get("email"),
              "exp": datetime.utcnow() + timedelta(hours=PREVIEW_HOURS)}
    if aid:
        claims["aid"] = aid
    tok = jwt.encode(claims, JWT_SECRET, algorithm=JWT_ALG)
    record_audit(user, "custportal.preview", "customer", cq, cust,
                 {"access_id": aid, "login": (login["email"] or login["name"]) if login else None})
    return {"session": tok, "customer": cust, "hours": PREVIEW_HOURS, "access_id": aid,
            "login": {"name": login["name"], "email": login["email"]} if login else None}


@router.post("/access/{aid}/revoke")
def revoke(aid: int, user=Depends(require_capability(STAFF))):
    with engine.begin() as conn:
        conn.execute(text("UPDATE customer_portal_access SET active = 0 WHERE id = :i"), {"i": aid})
    record_audit(user, "customer_portal.revoke", "customer_portal_access", aid)
    return {"ok": True}


# ---------------------------------------------------------------- customer session
class LoginIn(BaseModel):
    token: str


@router.post("/login")
def login(body: LoginIn):
    with engine.begin() as conn:
        a = conn.execute(text("""SELECT a.id, a.customer_qbo_id, a.name, a.active, a.expires_at, c.display_name
                                 FROM customer_portal_access a LEFT JOIN qbo_customers c ON c.qbo_id = a.customer_qbo_id
                                 WHERE a.token_hash = :h"""), {"h": _h(body.token or "")}).mappings().first()
        if not a or not a["active"] or (a["expires_at"] and a["expires_at"] < datetime.utcnow()):
            raise HTTPException(401, "This link isn't valid any more. Ask OnPoint Installers for a new one.")
        conn.execute(text("UPDATE customer_portal_access SET last_used_at = NOW() WHERE id = :i"), {"i": a["id"]})
    tok = jwt.encode({"cust_session": True, "aid": a["id"], "exp": datetime.utcnow() + timedelta(days=SESSION_DAYS)},
                     JWT_SECRET, algorithm=JWT_ALG)
    return {"session": tok, "customer": a["display_name"], "name": a["name"]}


# ---------------------------------------------------------------- sign in by email (12/9)
# The website's "Customer Login" opens #/client. A customer with no session types
# their email; when it's on an active portal access row we make a sign-in link
# (a signed token, not stored) and email it. The answer never says whether the
# email was found. Until the app can send email (no SMTP on prod yet; never in the
# sandbox) the request goes to the office bell instead, with the link to pass on.
LINK_HOURS_EMAIL = 1        # a link we email works for an hour
LINK_HOURS_STAFF = 24       # one the office passes on (text, phone) for a day
_rl = {}                    # key -> [epoch, ...]  (per process; enough to stop a flood)


def _limited(key, n, window_s):
    import time as _t
    now = _t.time()
    hits = [t for t in _rl.get(key, []) if now - t < window_s]
    if len(hits) >= n:
        _rl[key] = hits
        return True
    hits.append(now)
    _rl[key] = hits
    return False


class LinkRequestIn(BaseModel):
    email: str


@router.post("/request-link")
def request_link(body: LinkRequestIn, request: Request):
    from app.help.notify import notify, users_with_capability
    email = (body.email or "").strip().lower()[:200]
    ip = (request.headers.get("x-forwarded-for") or (request.client.host if request.client else "") or "").split(",")[0].strip()
    emailing = mailer.is_configured()
    answer = {"ok": True, "emailed": emailing}
    if "@" not in email or "." not in email.split("@")[-1]:
        raise HTTPException(400, "Enter the email address OnPoint Installers has for you.")
    if _limited(f"ip:{ip}", 8, 900) or _limited(f"em:{email}", 3, 3600):
        return answer          # same answer: a flood learns nothing and sends nothing
    with engine.connect() as conn:
        rows = conn.execute(text("""
            SELECT a.id, a.customer_qbo_id, a.name, a.created_by, c.display_name
            FROM customer_portal_access a LEFT JOIN qbo_customers c ON c.qbo_id = a.customer_qbo_id
            WHERE LOWER(a.email) = :e AND a.active = 1 AND (a.expires_at IS NULL OR a.expires_at > UTC_TIMESTAMP())
            ORDER BY a.id DESC"""), {"e": email}).mappings().all()
        seen, picks = set(), []
        for r in rows:                      # one link per customer they can see
            if r["customer_qbo_id"] not in seen:
                seen.add(r["customer_qbo_id"])
                picks.append(r)
        makers = {r[0] for r in conn.execute(text("SELECT id FROM users WHERE LOWER(email) IN :m AND is_active = 1")
                                             .bindparams(bindparam("m", expanding=True)),
                                             {"m": [str(r["created_by"] or "").lower() for r in picks] or ["-"]}).all()}
    hours = LINK_HOURS_EMAIL if emailing else LINK_HOURS_STAFF

    def link_for(r):
        tok = jwt.encode({"cust_link": True, "aid": r["id"], "exp": datetime.utcnow() + timedelta(hours=hours)},
                         JWT_SECRET, algorithm=JWT_ALG)
        return f"{mailer.app_base_url()}/#/client?s={tok}"

    sent = False
    if picks and emailing:
        first = picks[0]
        html = mailer._shell("Sign in to your OnPoint Installers projects",
                             f"Here's your sign-in link{'s' if len(picks) > 1 else ''}. "
                             f"{'Each works' if len(picks) > 1 else 'It works'} for {hours} hour{'s' if hours != 1 else ''}."
                             + "".join(f"<br><br><b>{_he(r['display_name'] or 'Your projects')}</b>: <a href=\"{link_for(r)}\">open</a>" for r in picks[1:])
                             + "<br><br>Didn't ask for this? You can ignore this email.",
                             f"Open {first['display_name'] or 'my projects'}", link_for(first))
        sent = mailer.send_email(email, "Your OnPoint Installers sign-in link", html,
                                 "\n".join(f"{r['display_name']}: {link_for(r)}" for r in picks))
    if not sent:
        # The office passes it on. Admins always; the person who gave that customer access too.
        to = set(users_with_capability("users.manage")) | makers
        if picks:
            for r in picks:
                notify(to, "customer_portal.link_request",
                       f"{r['name'] or email} at {r['display_name'] or 'a customer'} asked to sign in to the customer portal",
                       body=(f"{email} asked for a sign-in link on the customer portal. The app can't send email yet, "
                             f"so send them this link (works for {hours} hours):\n{link_for(r)}"),
                       link="#/customer-portal", subject=str(r["customer_qbo_id"]), email=False)
        else:
            notify(to, "customer_portal.link_request",
                   f"Someone asked to sign in to the customer portal as {email}",
                   body=f"{email} has no portal access. If they're a customer, give them access in Customer Portal.",
                   link="#/customer-portal", dedupe_key=f"cpl:{email}:{datetime.utcnow():%Y-%m-%d}", email=False)
    record_audit({"id": None, "email": f"customer:{email}"}, "customer_portal.link_request", "customer_portal_access",
                 picks[0]["id"] if picks else None, picks[0]["display_name"] if picks else None,
                 {"matched": len(picks), "emailed": sent, "ip": ip})
    return answer


class LinkLoginIn(BaseModel):
    token: str


@router.post("/login-link")
def login_link(body: LinkLoginIn):
    bad = "This sign-in link has expired. Ask for a new one below."
    try:
        p = jwt.decode(body.token or "", JWT_SECRET, algorithms=[JWT_ALG])
    except JWTError:
        raise HTTPException(401, bad)
    if not p.get("cust_link") or not p.get("aid"):
        raise HTTPException(401, bad)
    with engine.begin() as conn:
        a = conn.execute(text("""SELECT a.id, a.name, a.active, a.expires_at, c.display_name
                                 FROM customer_portal_access a LEFT JOIN qbo_customers c ON c.qbo_id = a.customer_qbo_id
                                 WHERE a.id = :i"""), {"i": p["aid"]}).mappings().first()
        if not a or not a["active"] or (a["expires_at"] and a["expires_at"] < datetime.utcnow()):
            raise HTTPException(401, "Your portal access has ended. Ask OnPoint Installers for a new link.")
        conn.execute(text("UPDATE customer_portal_access SET last_used_at = NOW() WHERE id = :i"), {"i": a["id"]})
    tok = jwt.encode({"cust_session": True, "aid": a["id"], "exp": datetime.utcnow() + timedelta(days=SESSION_DAYS)},
                     JWT_SECRET, algorithm=JWT_ALG)
    record_audit({"id": None, "email": f"customer:{a['name'] or a['id']}"}, "customer_portal.sign_in",
                 "customer_portal_access", a["id"], a["display_name"], {"via": "sign-in link"})
    return {"session": tok, "customer": a["display_name"], "name": a["name"]}


def customer(authorization: str = Header(default="")):
    if not authorization.startswith("Bearer "):
        raise HTTPException(401, "Sign in with your link")
    try:
        p = jwt.decode(authorization.removeprefix("Bearer ").strip(), JWT_SECRET, algorithms=[JWT_ALG])
    except JWTError:
        raise HTTPException(401, "Your session ended. Open your link again.")
    if not p.get("cust_session"):
        raise HTTPException(401, "Customer session required")
    if p.get("preview"):
        # 12/7: a staff preview (POST /preview): what this customer sees, read-only.
        # Nothing is written to the customer's links, last-used or read marks.
        # 12/14: the staff user who opened it must still be active with page.customers.
        from app.permissions import load_capabilities
        with engine.connect() as conn:
            u = conn.execute(text("SELECT id, role, is_active FROM users WHERE email = :e LIMIT 1"),
                             {"e": str(p.get("by") or "").lower()}).mappings().first()
            name = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :q"),
                                {"q": str(p.get("cq") or "")}).scalar()
            a = conn.execute(text("""SELECT id, customer_qbo_id, name, email, active, expires_at FROM customer_portal_access
                                     WHERE id = :i"""), {"i": p["aid"]}).mappings().first() if p.get("aid") else None
        if not u or int(u["is_active"] or 0) != 1 or STAFF not in load_capabilities(u["id"], u["role"]):
            raise HTTPException(401, "Preview ended. Open it again from Customer Portal.")
        if not name or (p.get("aid") and (not a or str(a["customer_qbo_id"]) != str(p["cq"]))):
            raise HTTPException(401, "Preview ended. Open it again from Customer Portal.")
        if a:          # one login: its name and read marks show (read-only)
            return {**dict(a), "customer_qbo_id": str(p["cq"]), "display_name": name, "preview": True,
                    "preview_by": p.get("by")}
        return {"id": None, "customer_qbo_id": str(p["cq"]), "name": None, "email": None, "active": 1,
                "expires_at": None, "display_name": name, "preview": True, "preview_by": p.get("by")}
    with engine.connect() as conn:
        a = conn.execute(text("""SELECT a.id, a.customer_qbo_id, a.name, a.email, a.active, a.expires_at, c.display_name
                                 FROM customer_portal_access a LEFT JOIN qbo_customers c ON c.qbo_id = a.customer_qbo_id
                                 WHERE a.id = :i"""), {"i": p.get("aid")}).mappings().first()
    if not a or not a["active"] or (a["expires_at"] and a["expires_at"] < datetime.utcnow()):
        raise HTTPException(401, "This link isn't valid any more. Ask OnPoint Installers for a new one.")
    return dict(a)


def _project_ids(conn, cq):
    """Every project under the customer (up to three levels down)."""
    ids, frontier = set(), {str(cq)}
    for _ in range(3):
        if not frontier:
            break
        rows = conn.execute(text("SELECT qbo_id, is_project FROM qbo_customers WHERE parent_qbo_id IN :f")
                            .bindparams(bindparam("f", expanding=True)), {"f": list(frontier)}).all()
        frontier = set()
        for q, is_p in rows:
            (ids if is_p else frontier).add(str(q))
            frontier.add(str(q))
    return ids


def _legacy_ids(conn, cq, exclude=None):
    """12/14: QuickBooks-era records under the customer: sub-customers in the tree
    that aren't app projects (old ones named for the customer's people, e.g. a buyer)
    but carry invoices, plus invoices billed to the company itself. Shown with the
    finished work so the customer sees ALL their history."""
    tree = _tree_ids(conn, cq)
    with_app = {str(r[0]) for r in conn.execute(X("""
        SELECT qc.qbo_id FROM qbo_customers qc JOIN projects p ON p.qbo_customer_id = qc.id
        WHERE qc.qbo_id IN :i""", "i"), {"i": list(tree)}).all()}
    rest = [i for i in tree if i not in with_app and i not in (exclude or set())]
    if not rest:
        return set()
    return {str(r[0]) for r in conn.execute(X("""SELECT DISTINCT customer_qbo_id FROM qbo_transactions
                                                WHERE entity_type = 'Invoice' AND customer_qbo_id IN :i""", "i"), {"i": rest}).all()}


def _own(conn, c, qbo_id):
    if str(qbo_id) not in _project_ids(conn, c["customer_qbo_id"]) and str(qbo_id) not in _legacy_ids(conn, c["customer_qbo_id"]):
        raise HTTPException(404, "Project not found")


@router.get("/me")
def me(c=Depends(customer)):
    from app.custportal.alerts import unread_counts
    return {"customer": c["display_name"], "name": c["name"], "email": c["email"], "preview": bool(c.get("preview")),
            "unread": unread_counts(c)["total"]}


def _sched(conn, ids):
    if not ids:
        return {}
    rows = conn.execute(text("""
        SELECT qc.qbo_id, qc.display_name, MIN(psi.start_date) s, MAX(psi.end_date) e,
               (SELECT psi2.status FROM project_schedule_items psi2 WHERE psi2.project_id = p.id
                ORDER BY psi2.start_date IS NULL, psi2.start_date DESC, psi2.sort_order DESC, psi2.id DESC LIMIT 1) st,
               (SELECT GROUP_CONCAT(DISTINCT TRIM(CONCAT(COALESCE(pm.first_name,''),' ',COALESCE(pm.last_name,''))) SEPARATOR ', ')
                FROM project_schedule_items s3 JOIN project_schedule_item_project_managers spm ON spm.schedule_item_id = s3.id AND spm.unassigned_at IS NULL
                JOIN project_managers pm ON pm.id = spm.project_manager_id WHERE s3.project_id = p.id) pms
        FROM qbo_customers qc JOIN projects p ON p.qbo_customer_id = qc.id
        LEFT JOIN project_schedule_items psi ON psi.project_id = p.id
        WHERE qc.qbo_id IN :ids GROUP BY qc.qbo_id, qc.display_name, p.id""").bindparams(bindparam("ids", expanding=True)),
        {"ids": list(ids)}).mappings().all()
    return {str(r["qbo_id"]): r for r in rows}


def _invoices(conn, ids):
    if not ids:
        return []
    return conn.execute(text("""
        SELECT customer_qbo_id, qbo_id, doc_number, txn_date, due_date, total_amt, balance_amt FROM (
          SELECT t.*, ROW_NUMBER() OVER (PARTITION BY t.qbo_id ORDER BY t.id DESC) rn
          FROM qbo_transactions t WHERE t.entity_type = 'Invoice' AND t.customer_qbo_id IN :ids) x
        WHERE rn = 1 ORDER BY txn_date DESC""").bindparams(bindparam("ids", expanding=True)), {"ids": list(ids)}).mappings().all()


def _cos(conn, qbo_id):
    """Change orders on a project the customer should see: QuickBooks estimates on
    the project after the original (Pending = waiting on them), plus change orders
    made in the app and sent. Keys: 'q<estimate qbo id>' or 'a<app id>'."""
    from app.change_orders.routes import _project_estimates, _derive_status, _overlays
    ests = _project_estimates(conn, qbo_id)
    ov = _overlays(conn, qbo_id)
    by_q = {str(o["qbo_estimate_id"]): o for o in ov if o["qbo_estimate_id"]}
    ids = [o["id"] for o in ov]
    resp = {}
    if ids:
        for r in conn.execute(text("SELECT co_id, decision, signer_name, note, at FROM change_order_responses WHERE co_id IN :i ORDER BY at")
                              .bindparams(bindparam("i", expanding=True)), {"i": ids}).mappings():
            resp[r["co_id"]] = {"decision": r["decision"], "by": r["signer_name"], "note": r["note"], "at": str(r["at"])[:16]}
    # 12/14 (owner): only what the change-order PDF shows: title, amount, status, date
    # and its lines (_co_details). The internal "reason" (and scope note) stay in the app.
    made = {}
    app_ids = [o["id"] for o in ov if not o["qbo_estimate_id"] and o["kind"] == "change_order"]
    if app_ids:
        for r in conn.execute(text("""SELECT id, created_at, JSON_UNQUOTE(JSON_EXTRACT(pdf_model, '$.quote_date')) qd
                                      FROM project_change_orders WHERE id IN :i""").bindparams(bindparam("i", expanding=True)),
                              {"i": app_ids}).mappings():
            made[r["id"]] = (r["qd"] if r["qd"] and r["qd"] != "null" else None) or (str(r["created_at"])[:10] if r["created_at"] else None)
    out = []
    for e in ests[1:]:   # the oldest estimate is the original contract
        o = by_q.get(str(e["qbo_id"]))
        st = (o["status"] if o and o["status"] in ("approved", "rejected") else None) or _derive_status(e["qbo_status"])
        if st == "draft":
            continue
        out.append({"id": f"q{e['qbo_id']}", "number": e["doc_number"], "title": (o and o["title"]) or f"Estimate {e['doc_number']}",
                    "amount": float(e["amount"] or 0),
                    "status": st, "date": str(e["txn_date"]) if e["txn_date"] else None, "response": resp.get(o["id"]) if o else None})
    for o in ov:
        if o["qbo_estimate_id"] or o["kind"] != "change_order" or o["status"] not in ("sent", "approved", "rejected"):
            continue
        out.append({"id": f"a{o['id']}", "number": o["co_number"], "title": o["title"] or "Change order",
                    "amount": float(o["amount"] or 0), "status": o["status"], "date": made.get(o["id"]),
                    "response": resp.get(o["id"])})
    out.sort(key=lambda x: (x["status"] != "sent", x["date"] or ""))
    return out


def _co_details(conn, qbo_id, cos, docs):
    """2026-12-07 (test plan 6.6): what each change order changes, so the customer
    can read it before answering. Adds to every CO: lines (the customer-facing
    lines of the estimate: bundle descriptions and prices, never the cost split
    underneath), notes (terms and remarks on it), doc_id (its PDF, when one is
    filed and shared with the customer) and contract figures (the original
    contract, approved changes so far, and the total if this one is approved)."""
    import re
    from app.custportal.sharing import shared
    from app.change_orders.routes import _project_estimates
    if not cos:
        return cos
    ests = _project_estimates(conn, qbo_id)
    original = float(ests[0]["amount"] or 0) if ests else None
    approved = round(sum(x["amount"] for x in cos if x["status"] == "approved"), 2)
    q_ids = [x["id"][1:] for x in cos if x["id"].startswith("q")]
    a_ids = [int(x["id"][1:]) for x in cos if x["id"].startswith("a")]
    qlines, alines = {}, {}
    if q_ids:
        for r in conn.execute(text("""
                SELECT STRAIGHT_JOIN t.qbo_id, sl.line_num, sl.detail_type, sl.description, sl.amount
                FROM qbo_transactions t JOIN qbo_sales_transaction_lines sl ON sl.transaction_id = t.id
                WHERE t.entity_type = 'Estimate' AND t.qbo_id IN :q   -- 12/9: estimates first (it read all 175K lines)
                  AND (sl.line_level = 'parent' OR sl.parent_line_key IS NULL)
                  AND sl.detail_type <> 'SubTotalLineDetail'
                ORDER BY t.qbo_id, sl.line_num""").bindparams(bindparam("q", expanding=True)), {"q": q_ids}).mappings():
            qlines.setdefault(str(r["qbo_id"]), []).append(r)
    if a_ids:
        for r in conn.execute(text("""SELECT co_id, description, item, qty, rate, amount FROM project_change_order_lines
                                      WHERE co_id IN :a ORDER BY co_id, seq, id""").bindparams(bindparam("a", expanding=True)),
                              {"a": a_ids}).mappings():
            alines.setdefault(r["co_id"], []).append(r)
    pdfs = [d for d in docs if d["folder"] == "4_quotes" and (d["original_filename"] or "").lower().endswith(".pdf")
            and shared(d["folder"], d["original_filename"], d["customer_share"])]

    def _doc(pat):
        rx = re.compile(pat, re.I)
        hit = next((d for d in pdfs if rx.search(d["original_filename"] or "")), None)
        return hit["id"] if hit else None

    for x in cos:
        lines, notes = [], []
        if x["id"].startswith("q"):
            for r in qlines.get(x["id"][1:], []):
                d = (r["description"] or "").strip()
                amt = float(r["amount"] or 0)
                if amt:
                    lines.append({"d": d[:1500] or "Item", "a": round(amt, 2)})
                elif d and not d.upper().startswith("PO #"):
                    notes.append(d[:600])          # terms and remarks; skip the bill-to block
            x["doc_id"] = _doc(rf"estimate[\s_#-]*{re.escape(str(x['number'] or '-'))}(?!\d)") if x.get("number") else None
        else:
            for r in alines.get(int(x["id"][1:]), []):
                d = (r["description"] or r["item"] or "").strip()
                lines.append({"d": d[:1500] or "Item", "q": float(r["qty"]) if r["qty"] is not None else None,
                              "r": float(r["rate"]) if r["rate"] is not None else None, "a": round(float(r["amount"] or 0), 2)})
            safe = "".join(ch for ch in (x["title"] or "") if ch.isalnum() or ch in " -_")[:60].strip()
            x["doc_id"] = _doc(rf"^changeorder-{re.escape(safe)}(?:\.pdf|-)") if safe else None
        x["lines"], x["notes"] = lines[:40], notes[:6]
        if original is not None:
            x["contract"] = {"original": round(original, 2), "approved": approved,
                             "if_approved": round(original + approved + (x["amount"] if x["status"] == "sent" else 0), 2)}
    return cos


@router.get("/projects")
def projects(c=Depends(customer)):
    with engine.connect() as conn:
        ids = _project_ids(conn, c["customer_qbo_id"])
        sc = _sched(conn, ids)
        inv = _invoices(conn, ids)
        cos = {e: sum(1 for x in _cos(conn, e) if x["status"] == "sent") for e in ids if e in sc}
    by = {}
    for i in inv:
        b = by.setdefault(str(i["customer_qbo_id"]), [0.0, 0.0])
        b[0] += float(i["total_amt"] or 0)
        b[1] += float(i["balance_amt"] or 0)
    out = []
    for e, r in sc.items():
        if r["st"] == "canceled":
            continue
        out.append({"qbo_id": e, "name": r["display_name"], "status": STATUS.get(r["st"] or "pending", "Being scheduled"),
                    "start": str(r["s"]) if r["s"] else None, "end": str(r["e"]) if r["e"] else None, "pm": r["pms"],
                    "invoiced": round(by.get(e, [0, 0])[0], 2), "balance": round(by.get(e, [0, 0])[1], 2),
                    "change_orders_waiting": int(cos.get(e, 0))})
    rank = {"In progress": 0, "Scheduled": 1, "Being scheduled": 2, "On hold": 3, "Complete": 4}
    out.sort(key=lambda p: (rank.get(p["status"], 5), p["start"] or "9999"))
    return {"customer": c["display_name"], "projects": out,
            "balance": round(sum(p["balance"] for p in out), 2)}


@router.get("/project/{qbo_id}")
def project(qbo_id: str, c=Depends(customer)):
    with engine.connect() as conn:
        _own(conn, c, qbo_id)
        sc = _sched(conn, {qbo_id}).get(qbo_id)
        inv = _invoices(conn, {qbo_id})
        docs = _doc_rows(conn, qbo_id)
        cos = _co_details(conn, qbo_id, _cos(conn, qbo_id), docs)
    from app.custportal.sharing import shared
    if not sc:
        raise HTTPException(404, "Project not found")
    return {
        "qbo_id": qbo_id, "name": sc["display_name"], "status": STATUS.get(sc["st"] or "pending", "Being scheduled"),
        "start": str(sc["s"]) if sc["s"] else None, "end": str(sc["e"]) if sc["e"] else None, "pm": sc["pms"],
        "invoices": [{"doc": i["doc_number"], "date": str(i["txn_date"]) if i["txn_date"] else None,
                      "due": str(i["due_date"]) if i["due_date"] else None, "amount": float(i["total_amt"] or 0),
                      "balance": float(i["balance_amt"] or 0)} for i in inv],
        "documents": [{"id": d["id"], "group": DOC_GROUPS.get(d["folder"], "Documents"), "name": d["original_filename"],
                       "date": str(d["created_at"])[:10] if d["created_at"] else None} for d in docs
                      if shared(d["folder"], d["original_filename"], d["customer_share"])],
        "change_orders": cos,
    }


@router.get("/file/{doc_id}")
def file(doc_id: int, c=Depends(customer)):
    with engine.connect() as conn:
        d = _doc_for_customer(conn, c, doc_id)
    return {"url": signed_file_url(d["s3_key"]), "name": d["original_filename"]}


class RespondIn(BaseModel):
    decision: str
    name: str
    note: Optional[str] = None


@router.post("/change-order/{key}/respond")
def respond(key: str, body: RespondIn, request: Request, c=Depends(customer)):
    """key: 'q<QuickBooks estimate id>' (a Pending estimate on the project) or 'a<app change order id>'."""
    if c.get("preview"):
        raise HTTPException(403, "This is a staff preview: approving or declining is turned off. Only the customer can answer.")
    if body.decision not in ("approved", "declined"):
        raise HTTPException(400, "Approve or decline")
    if len((body.name or "").strip()) < 2:
        raise HTTPException(400, "Type your full name to sign")
    status = "approved" if body.decision == "approved" else "rejected"
    with engine.begin() as conn:
        if key.startswith("q"):
            est = conn.execute(text("""SELECT t.qbo_id, t.doc_number, MAX(t.total_amt) amt, MAX(sl.project_customer_qbo_id) pid,
                                              MAX(JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus'))) st
                                       FROM qbo_transactions t JOIN qbo_sales_transaction_lines sl ON sl.transaction_id = t.id
                                       WHERE t.entity_type = 'Estimate' AND t.qbo_id = :q GROUP BY t.qbo_id, t.doc_number"""),
                               {"q": key[1:]}).mappings().first()
            if not est or not est["pid"]:
                raise HTTPException(404, "Change order not found")
            pid = str(est["pid"])
            _own(conn, c, pid)
            co = conn.execute(text("SELECT id, title, status FROM project_change_orders WHERE project_qbo_id = :p AND qbo_estimate_id = :q"),
                              {"p": pid, "q": key[1:]}).mappings().first()
            if (co and co["status"] in ("approved", "rejected")) or est["st"] != "Pending":
                raise HTTPException(409, "This change order has already been answered")
            title, amount = (co and co["title"]) or f"Estimate {est['doc_number']}", float(est["amt"] or 0)
            if not co:
                res = conn.execute(text("""INSERT INTO project_change_orders (project_qbo_id, qbo_estimate_id, kind, title, amount, status)
                                           VALUES (:p, :q, 'change_order', :t, :a, :s)"""),
                                   {"p": pid, "q": key[1:], "t": title, "a": amount, "s": status})
                co_id = res.lastrowid
            else:
                conn.execute(text("UPDATE project_change_orders SET status = :s WHERE id = :i"), {"s": status, "i": co["id"]})
                co_id = co["id"]
        else:
            co = conn.execute(text("SELECT id, project_qbo_id, title, amount, status FROM project_change_orders WHERE id = :i AND kind = 'change_order'"),
                              {"i": int(key.lstrip("a") or 0)}).mappings().first()
            if not co:
                raise HTTPException(404, "Change order not found")
            pid = str(co["project_qbo_id"])
            _own(conn, c, pid)
            if co["status"] != "sent":
                raise HTTPException(409, "This change order has already been answered")
            conn.execute(text("UPDATE project_change_orders SET status = :s WHERE id = :i"), {"s": status, "i": co["id"]})
            co_id, title, amount = co["id"], co["title"] or "Change order", float(co["amount"] or 0)
        conn.execute(text("""INSERT INTO change_order_responses (co_id, decision, signer_name, note, access_id, ip)
                             VALUES (:c, :d, :n, :t, :a, :ip)"""),
                     {"c": co_id, "d": body.decision, "n": body.name.strip()[:160], "t": (body.note or "").strip() or None,
                      "a": c["id"], "ip": (request.client.host if request.client else None)})
        name = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :q"), {"q": pid}).scalar()
    actor = {"id": None, "email": f"customer:{body.name.strip()[:60]}"}
    record_audit(actor, "change_order.customer_" + body.decision, "change_order", co_id, title,
                 {"project_qbo_id": pid, "amount": amount, "note": body.note, "via": "customer portal"})
    try:   # tell the PM and the owners watching every project
        from app.help.notify import notify
        from app.help.watch import _project_people, WATCH_ALL
        with engine.connect() as conn:
            people, _ = _project_people(conn, qbo_ids={pid})
            watchers = [r[0] for r in conn.execute(text("SELECT user_id FROM notification_prefs WHERE kind = :k AND in_app = 1"),
                                                   {"k": WATCH_ALL}).all()]
        pms = (people.get(pid) or (None, []))[1]
        lines = [f"{title} · ${amount:,.0f}", f"Signed by {body.name.strip()}"]
        if body.note:
            lines.append(f'"{body.note.strip()}"')
        if key.startswith("q") and body.decision == "approved":
            lines.append("Mark the estimate Accepted in QuickBooks.")
        notify(set(pms) | set(watchers), "change.order",
               f"Customer {'approved' if body.decision == 'approved' else 'declined'} a change order: {name}",
               body="\n".join(lines), link=f"#/entity/project/{pid}?tab=changeorders", subject=pid,
               dedupe_key=f"co.response:{co_id}")
    except Exception:
        pass
    return {"ok": True}


# ---------------------------------------------------------------- dashboard (12/5 redesign)
# The customer dashboard and project page (frontend pages/client.js) read
#   GET /api/customer-portal/dashboard          every project with status, dates, money, PM;
#                                               invoices, payments by month, recent activity
#   GET /api/customer-portal/project/{qbo_id}   (above, extended) + PM contacts, date ranges,
#                                               work days, photos, invoice lines + paid dates
#   GET /api/customer-portal/img/{doc_id}?w=&x=&s=   a photo as a resized JPEG (HEIC too);
#                                               a signed URL so <img> works without a header
# Only customer-facing data: what they agreed to (accepted estimates), what was invoiced
# and paid, dates, the PM's contact, photos and shared documents. Never costs, profit,
# crew names or pay, internal notes, red flags or other customers' projects.
import hmac
import json
import os
import re
import tempfile
import threading
import time as _time
from collections import deque
from datetime import date as _date

from fastapi.responses import Response

PHOTO_FOLDERS = {"6_project_management/2_construction/1_before_pictures": "before",
                 "6_project_management/2_construction/2_active_pictures": "progress",
                 "6_project_management/2_construction/6_project_completion": "completion"}
IMG_EXT = {"jpg", "jpeg", "png", "gif", "webp", "bmp", "heic", "heif"}
VID_EXT = {"mp4", "mov", "webm", "m4v"}
IMG_W = (360, 800, 1600)
IMG_MAX_BYTES = 60 * 1024 * 1024
# 12/14: CPX_IMG_DIR can point at a kept volume so thumbnails survive a deploy
_IMG_DIR = os.getenv("CPX_IMG_DIR") or os.path.join(tempfile.gettempdir(), "cpx_img")
_dash_cache, _dash_lock = {}, threading.Lock()
DASH_TTL = 60


def _ext(name):
    n = (name or "").lower().rsplit(".", 1)
    return n[1] if len(n) == 2 else ""


def _media_kind(name, ctype):
    e, ct = _ext(name), (ctype or "").lower()
    if e in IMG_EXT or (ct.startswith("image/") and ct != "image/vnd.dwg"):
        return "image"
    if e in VID_EXT or ct.startswith("video/"):
        return "video"
    return None


def _sig(doc_id, exp):
    return hmac.new(JWT_SECRET.encode(), f"cpx-img:{doc_id}:{exp}".encode(), hashlib.sha256).hexdigest()[:32]


IMG_URL_WEEK = 7 * 86400


def _img_url(doc_id, w=360):
    # 12/14: the same URL for a whole week (it was a day), so the browser keeps the
    # photo in its cache across visits; valid for one more week after that.
    exp = (int(_time.time()) // IMG_URL_WEEK + 2) * IMG_URL_WEEK
    return f"/api/customer-portal/img/{doc_id}?w={w}&x={exp}&s={_sig(doc_id, exp)}"


def _tree_ids(conn, cq):
    """The customer and every sub-customer under it (projects and groups), three levels down."""
    ids, frontier = {str(cq)}, {str(cq)}
    for _ in range(3):
        if not frontier:
            break
        rows = conn.execute(text("SELECT qbo_id FROM qbo_customers WHERE parent_qbo_id IN :f")
                            .bindparams(bindparam("f", expanding=True)), {"f": list(frontier)}).all()
        frontier = {str(r[0]) for r in rows} - ids
        ids |= frontier
    return ids


def _d(v):
    if v is None:
        return None
    if isinstance(v, datetime):
        return v.date()
    if isinstance(v, _date):
        return v
    try:
        return _date.fromisoformat(str(v)[:10])
    except ValueError:
        return None


def _work_days(ranges, nw_dates, weekends_off, upto=None):
    """Distinct work days across the ranges (overage days extend a range), up to `upto` if given."""
    seen = set()
    for r in ranges:
        a, b = r["_s"], r["_e"]
        if upto is not None:
            b = min(b, upto)
        d = a
        while d <= b:
            if d.isoformat() not in nw_dates and not (weekends_off and d.weekday() >= 5):
                seen.add(d)
            d += timedelta(days=1)
            if len(seen) > 2000:
                break
    return len(seen)


def X(sql, *names):
    t = text(sql)
    for n in names:
        t = t.bindparams(bindparam(n, expanding=True))
    return t


def _portfolio(conn, cq, only=None):
    """Every non-canceled project of the customer (or just `only`), with status,
    dates, work days, PMs and money. Returns (today, {qbo_id: project}, invoices)."""
    from app.pm.lifecycle import today_local
    today = today_local()
    pids = _project_ids(conn, cq)
    legacy = _legacy_ids(conn, cq)            # 12/14: QuickBooks-era records, with the history
    if only is not None:
        pids = {only} & pids
        legacy = {only} & legacy
    if not pids and not legacy:
        return today, {}, []
    base = conn.execute(X("""
        SELECT qc.qbo_id, qc.display_name, p.id pid, p.status pst,
               (SELECT psi2.status FROM project_schedule_items psi2 WHERE psi2.project_id = p.id
                ORDER BY psi2.start_date IS NULL, psi2.start_date DESC, psi2.sort_order DESC, psi2.id DESC LIMIT 1) st,
               pfs.estimate_line_amt contract
        FROM qbo_customers qc JOIN projects p ON p.qbo_customer_id = qc.id
        LEFT JOIN project_financial_summary pfs ON pfs.qbo_customer_id = qc.id
        WHERE qc.qbo_id IN :ids""", "ids"), {"ids": list(pids) or ["-"]}).mappings().all()
    projs = {}
    for r in base:
        if r["st"] == "canceled" or r["pst"] == "canceled":
            continue
        projs[str(r["qbo_id"])] = {"id": str(r["qbo_id"]), "name": r["display_name"], "_pid": r["pid"], "_st": r["st"], "_pst": r["pst"],
                                  "contract": float(r["contract"] or 0), "ranges": [], "pms": [],
                                  "_nw": set(), "_wo": False}
    # 12/14: the contract = what they agreed to (accepted estimates + approved change
    # orders), not every estimate line on file. Falls back to the summary when the
    # project has no QuickBooks estimate.
    from app.custportal.detail import contracts as _contracts
    for e, k in _contracts(conn, list(projs)).items():
        if k["contract"] > 0:
            projs[e]["contract"] = k["contract"]
        projs[e]["_k"] = k
    if legacy:
        for r in conn.execute(X("SELECT qbo_id, display_name, is_project FROM qbo_customers WHERE qbo_id IN :i", "i"),
                              {"i": list(legacy)}).mappings():
            projs[str(r["qbo_id"])] = {"id": str(r["qbo_id"]), "name": r["display_name"], "_pid": None, "_st": "completed",
                                      "_pst": "completed", "contract": 0.0, "ranges": [], "pms": [], "_nw": set(), "_wo": False,
                                      "legacy": True, "company": str(r["qbo_id"]) == str(cq)}
    if not projs:
        return today, {}, []
    by_pid = {p["_pid"]: p for p in projs.values() if p["_pid"] is not None}
    items = conn.execute(X("""
        SELECT psi.id, psi.project_id, psi.start_date, psi.end_date, psi.overage_days, psi.status, psi.non_working,
               ph.name pk, ph.seq
        FROM project_schedule_items psi LEFT JOIN project_phases ph ON ph.id = psi.package_id
        WHERE psi.project_id IN :p ORDER BY psi.start_date, psi.id""", "p"), {"p": list(by_pid)}).mappings().all()
    sids = []
    for it in items:
        p = by_pid[it["project_id"]]
        sids.append(it["id"])
        try:
            nw = json.loads(it["non_working"]) if isinstance(it["non_working"], str) else (it["non_working"] or {})
        except ValueError:
            nw = {}
        p["_nw"] |= set(nw.get("dates") or [])
        p["_wo"] = p["_wo"] or bool(nw.get("weekends_off"))
        if it["start_date"] and it["end_date"] and (it["status"] or "") != "canceled":
            s, e = _d(it["start_date"]), _d(it["end_date"])
            ov = int(it["overage_days"] or 0)
            p["ranges"].append({"s": str(s), "e": str(e), "ov": ov, "_s": s, "_e": e + timedelta(days=ov),
                                "pk": it["pk"] or (f"Package {it['seq']}" if it["seq"] else None)})
    if sids:
        for r in conn.execute(X("""
            SELECT psi.project_id, pm.id, TRIM(CONCAT(COALESCE(pm.first_name,''),' ',COALESCE(pm.last_name,''))) name,
                   pm.email, pm.phone, MAX(spm.is_primary) prim
            FROM project_schedule_item_project_managers spm JOIN project_schedule_items psi ON psi.id = spm.schedule_item_id
            JOIN project_managers pm ON pm.id = spm.project_manager_id
            WHERE spm.schedule_item_id IN :s AND spm.unassigned_at IS NULL
            GROUP BY psi.project_id, pm.id, name, pm.email, pm.phone ORDER BY prim DESC, pm.id""", "s"), {"s": sids}).mappings():
            p = by_pid[r["project_id"]]
            if r["name"] and not any(x["name"] == r["name"] for x in p["pms"]):
                p["pms"].append({"name": r["name"], "email": r["email"], "phone": r["phone"]})

    # invoices (latest copy of each) and the payments applied to them
    inv = [dict(r) for r in conn.execute(X("""
        SELECT customer_qbo_id, qbo_id, doc_number, txn_date, due_date, total_amt, balance_amt,
               JSON_UNQUOTE(JSON_EXTRACT(raw_json, '$.DeliveryInfo.DeliveryTime')) sent_at FROM (
          SELECT t.*, ROW_NUMBER() OVER (PARTITION BY t.qbo_id ORDER BY t.id DESC) rn
          FROM qbo_transactions t WHERE t.entity_type = 'Invoice' AND t.customer_qbo_id IN :ids) x
        WHERE rn = 1 ORDER BY txn_date DESC, doc_number DESC""", "ids"), {"ids": list(projs)}).mappings()]
    by_inv = {str(i["qbo_id"]): i for i in inv}
    for i in inv:
        i["paid_on"], i["payments"] = None, []
    if inv:
        tree = _tree_ids(conn, cq)
        pays = conn.execute(X("""
            SELECT qbo_id, txn_date, total_amt, raw_json FROM (
              SELECT t.*, ROW_NUMBER() OVER (PARTITION BY t.qbo_id ORDER BY t.id DESC) rn
              FROM qbo_transactions t WHERE t.entity_type = 'Payment' AND t.customer_qbo_id IN :c) x
            WHERE rn = 1""", "c"), {"c": list(tree)}).mappings().all()
        for pr in pays:
            try:
                lines = (json.loads(pr["raw_json"]) or {}).get("Line") or []
            except ValueError:
                continue
            for ln in lines:
                for lt in ln.get("LinkedTxn") or []:
                    i = by_inv.get(str(lt.get("TxnId"))) if lt.get("TxnType") == "Invoice" else None
                    if i is not None:
                        i["payments"].append({"date": str(pr["txn_date"]), "amount": float(ln.get("Amount") or 0), "pid": str(pr["qbo_id"])})
        for i in inv:
            if float(i["balance_amt"] or 0) <= 0.005 and i["payments"]:
                i["paid_on"] = max(x["date"] for x in i["payments"])

    for p in projs.values():
        rs = p["ranges"]
        P = [i for i in inv if str(i["customer_qbo_id"]) == p["id"]]
        p["invoiced"] = round(sum(float(i["total_amt"] or 0) for i in P), 2)
        p["open"] = round(sum(float(i["balance_amt"] or 0) for i in P), 2)
        p["paid"] = round(p["invoiced"] - p["open"], 2)
        p["past_due"] = round(sum(float(i["balance_amt"] or 0) for i in P
                                  if float(i["balance_amt"] or 0) > 0 and _d(i["due_date"]) and _d(i["due_date"]) < today), 2)
        p["contract"] = round(max(p["contract"], p["invoiced"]), 2)
        p["n_invoices"] = len(P)
        first = min((r["_s"] for r in rs), default=None)
        last = max((r["_e"] for r in rs), default=None)
        p["start"], p["end"] = (str(first) if first else None), (str(last) if last else None)
        st = p["_st"]
        on = any(r["_s"] <= today <= r["_e"] for r in rs)
        if st == "completed" or p["_pst"] == "completed":
            g, label = "done", "Complete"
        elif on:
            g, label = "onsite", "On site now"
        elif last and last < today:
            g, label = (("onsite", "Finishing up") if (today - last).days <= 14 or st == "in_progress" else ("done", "Complete"))
        elif first and first > today:
            g, label = ("soon", "Starting soon") if (first - today).days <= 30 else ("sched", "Scheduled")
        elif first:
            g, label = "onsite", "In progress"          # between two visits
        elif st == "in_progress":
            g, label = "onsite", "In progress"
        else:
            g, label = "sched", "Dates being set"
        if st == "on_hold" and g != "done":
            g, label = "sched", "On hold"
        p["group"], p["status"] = g, label
        p["wd_total"] = _work_days(rs, p["_nw"], p["_wo"])
        p["wd_done"] = _work_days(rs, p["_nw"], p["_wo"], upto=today) if first and first <= today else 0
        if g == "done":
            p["wd_done"] = p["wd_total"]
        p["ranges"] = [{k: r[k] for k in ("s", "e", "ov", "pk")} for r in rs]
        k = p.pop("_k", None)
        if k:
            p["contract_parts"] = {"original": k["original"], "approved": k["approved"], "pending": k["pending"],
                                   "n_approved": k["n_approved"], "n_pending": k["n_pending"]}
        if p.get("legacy"):          # QuickBooks-era record: its invoices are its history
            ds = sorted(str(i["txn_date"]) for i in P if i["txn_date"])
            p["start"], p["end"] = (ds[0] if ds else None), (ds[-1] if ds else None)
            p["group"], p["status"], p["wd_total"], p["wd_done"] = "done", "Complete", 0, 0
        for k in ("_pid", "_st", "_pst", "_nw", "_wo"):
            p.pop(k, None)
    return today, projs, inv


def _inv_out(i, today):
    bal = float(i["balance_amt"] or 0)
    due = _d(i["due_date"])
    st = "paid" if bal <= 0.005 else ("past_due" if due and due < today else "open")
    return {"id": str(i["qbo_id"]), "project": str(i["customer_qbo_id"]), "doc": i["doc_number"],
            "date": str(i["txn_date"]) if i["txn_date"] else None, "due": str(due) if due else None,
            "amount": float(i["total_amt"] or 0), "balance": bal, "status": st,
            "days_late": (today - due).days if st == "past_due" else 0,
            "sent": (i["sent_at"] or "")[:10] or None, "paid_on": i["paid_on"]}


def _photo_rows(conn, ids, since=None, limit=None):
    if not ids:
        return []
    q = """SELECT id, entity_id, folder, original_filename, content_type, size_bytes, created_at, drive_modified
           FROM documents WHERE entity_type = 'project' AND entity_id IN :e AND folder IN :f
             AND drive_removed_at IS NULL AND s3_key IS NOT NULL AND COALESCE(customer_share, 1) = 1"""
    if since:
        q += " AND created_at >= :since"
    q += " ORDER BY COALESCE(drive_modified, created_at) DESC, id DESC"
    if limit:
        q += f" LIMIT {int(limit)}"
    rows = conn.execute(text(q).bindparams(bindparam("e", expanding=True), bindparam("f", expanding=True)),
                        {"e": list(ids), "f": list(PHOTO_FOLDERS), "since": since}).mappings().all()
    out = []
    for r in rows:
        k = _media_kind(r["original_filename"], r["content_type"])
        if not k:
            continue
        taken = (r["drive_modified"] or "")[:10] or (str(r["created_at"])[:10] if r["created_at"] else None)
        out.append({"id": r["id"], "project": str(r["entity_id"]), "set": PHOTO_FOLDERS[r["folder"]], "kind": k,
                    "name": r["original_filename"], "date": taken,
                    "thumb": _img_url(r["id"], 360) if k == "image" else None,
                    "full": _img_url(r["id"], 1600) if k == "image" else None})
    return out


def _build_dashboard(c):
    with engine.connect() as conn:
        today, projs, inv = _portfolio(conn, c["customer_qbo_id"])
        ids = list(projs)
        # photo counts per project and set, and the latest photos for "recent activity"
        counts = {}
        if ids:
            for r in conn.execute(text("""SELECT entity_id, folder, COUNT(*) n FROM documents
                                          WHERE entity_type = 'project' AND entity_id IN :e AND folder IN :f
                                            AND drive_removed_at IS NULL AND s3_key IS NOT NULL AND COALESCE(customer_share, 1) = 1
                                          GROUP BY entity_id, folder""").bindparams(bindparam("e", expanding=True), bindparam("f", expanding=True)),
                                  {"e": ids, "f": list(PHOTO_FOLDERS)}).mappings():
                counts.setdefault(str(r["entity_id"]), {})[PHOTO_FOLDERS[r["folder"]]] = int(r["n"])
        recent = _photo_rows(conn, ids, since=datetime.utcnow() - timedelta(days=90), limit=400)
        cover, warm, ahead, per = {}, [], [], {}
        for ph in _photo_rows(conn, [p for p in ids if projs[p]["group"] != "done"], limit=600):
            if ph["kind"] == "image" and ph["project"] not in cover:
                cover[ph["project"]] = ph["thumb"]
                warm.append(ph["id"])
            elif ph["kind"] == "image" and per.get(ph["project"], 0) < 36:
                per[ph["project"]] = per.get(ph["project"], 0) + 1      # 12/14: an active project's newest
                ahead.append(ph["id"])                                   # photos, ready before it's opened
        waiting = []
        for e in ids:
            if projs[e]["group"] == "done" and not projs[e]["open"]:
                continue
            try:
                for co in _cos(conn, e):
                    if co["status"] == "sent":
                        waiting.append({"project": e, "id": co["id"], "title": co["title"], "amount": co["amount"]})
            except Exception:
                pass
    for e, p in projs.items():
        p["photos"] = counts.get(e, {})
        p["cover"] = cover.get(e)
        p["cos_waiting"] = sum(1 for w in waiting if w["project"] == e)

    # billed and paid by month, last 12 months
    months = []
    y, m = today.year, today.month
    for _ in range(12):
        months.append(f"{y:04d}-{m:02d}")
        y, m = (y - 1, 12) if m == 1 else (y, m - 1)
    months.reverse()
    billed = {k: 0.0 for k in months}
    paid = {k: 0.0 for k in months}
    acts = []
    for i in inv:
        ym = str(i["txn_date"])[:7] if i["txn_date"] else None
        if ym in billed:
            billed[ym] += float(i["total_amt"] or 0)
        for pmt in i["payments"]:
            if pmt["date"][:7] in paid:
                paid[pmt["date"][:7]] += pmt["amount"]
        if i["txn_date"] and (today - _d(i["txn_date"])).days <= 120:
            acts.append({"kind": "invoice", "date": str(i["txn_date"]), "project": str(i["customer_qbo_id"]),
                         "doc": i["doc_number"], "amount": float(i["total_amt"] or 0)})
    # payments: one entry per payment received (it can cover invoices on several projects)
    pays = {}
    for i in inv:
        for pmt in i["payments"]:
            if (today - _d(pmt["date"])).days <= 120 and pmt["amount"]:
                x = pays.setdefault(pmt["pid"], {"kind": "payment", "date": pmt["date"], "project": str(i["customer_qbo_id"]),
                                                 "projects": [], "amount": 0.0, "docs": []})
                x["amount"] = round(x["amount"] + pmt["amount"], 2)
                x["docs"].append(i["doc_number"])
                if str(i["customer_qbo_id"]) not in x["projects"]:
                    x["projects"].append(str(i["customer_qbo_id"]))
    acts += list(pays.values())
    grp = {}
    for ph in recent:
        k = (ph["date"], ph["project"], ph["set"])
        x = grp.setdefault(k, {"kind": "photos", "date": ph["date"], "project": ph["project"], "set": ph["set"], "n": 0, "thumbs": []})
        x["n"] += 1
        if ph["kind"] == "image" and len(x["thumbs"]) < 4:
            x["thumbs"].append(ph["thumb"])
            warm.append(ph["id"])
    acts += list(grp.values())
    acts.sort(key=lambda a: (a["date"] or "", a["kind"] == "photos"), reverse=True)
    _warm(list(dict.fromkeys(warm[:80] + ahead[:240])))
    from app.custportal.alerts import sync_auto, remember_preview      # 12/14: automatic customer updates
    if c.get("preview"):           # a staff preview writes nothing: it shows the ones not made yet
        remember_preview(c["customer_qbo_id"], sync_auto(projs, inv, waiting, recent, today, dry=True))
    else:
        sync_auto(projs, inv, waiting, recent, today)

    return {"customer": c["display_name"], "name": c["name"], "today": str(today),
            "projects": sorted(projs.values(), key=lambda p: (["onsite", "soon", "sched", "done"].index(p["group"]),
                                                              (p["start"] or "9999") if p["group"] != "done" else "",
                                                              "" if p["group"] != "done" else str(9999 - int((p["end"] or "0000")[:4])) + (p["end"] or ""))),
            "invoices": [_inv_out(i, today) for i in inv],
            "months": [{"ym": k, "billed": round(billed[k], 2), "paid": round(paid[k], 2)} for k in months],
            "activity": acts[:24], "waiting": waiting}


@router.get("/dashboard")
def dashboard(fresh: int = 0, c=Depends(customer)):
    key = c["customer_qbo_id"]
    hit = _dash_cache.get(key)
    if hit and not fresh and _time.time() - hit[0] < DASH_TTL:
        out = hit[1]
    else:
        out = _build_dashboard(c)
        if not c.get("preview"):       # 12/14: a preview's build (no automatic updates made) isn't shared
            with _dash_lock:
                _dash_cache[key] = (_time.time(), out)
    from app.custportal.alerts import unread_counts
    return {**out, "name": c["name"], "unread": unread_counts(c), "preview": bool(c.get("preview")),
            **({"preview_login": {"name": c.get("name"), "email": c.get("email")} if c.get("id") else None}
               if c.get("preview") else {})}


def _invoice_lines(conn, qbo_ids):
    """What's printed on each invoice: the priced lines (first line of the description) and any PO number."""
    if not qbo_ids:
        return {}
    out = {}
    for r in conn.execute(text("""SELECT qbo_id, raw_json FROM (SELECT t.qbo_id, t.raw_json, ROW_NUMBER() OVER (PARTITION BY t.qbo_id ORDER BY t.id DESC) rn
                                  FROM qbo_transactions t WHERE t.entity_type = 'Invoice' AND t.qbo_id IN :q) x WHERE rn = 1""")
                          .bindparams(bindparam("q", expanding=True)), {"q": list(qbo_ids)}).mappings():
        try:
            d = json.loads(r["raw_json"]) or {}
        except ValueError:
            continue
        lines, po = [], None
        for ln in d.get("Line") or []:
            desc = (ln.get("Description") or "").strip()
            if not po:
                m = re.search(r"\bP\.?O\.?\s*(?:#|No\.?|Number)?\s*:?\s*([A-Za-z0-9][A-Za-z0-9\-_/]{2,})", desc)
                if m:
                    po = m.group(1)
            if ln.get("DetailType") in ("GroupLineDetail", "SalesItemLineDetail") and abs(float(ln.get("Amount") or 0)) >= 0.005:
                lines.append({"d": (desc.splitlines() or ["Item"])[0][:140] or "Item", "a": float(ln.get("Amount") or 0)})
        memo = ((d.get("CustomerMemo") or {}).get("value") or "").strip()
        out[str(r["qbo_id"])] = {"lines": lines[:30], "po": po, "terms": (d.get("SalesTermRef") or {}).get("name"),
                                 "memo": memo[:300] if memo and "appreciate your business" not in memo.lower() else None}
    return out


@router.get("/project/{qbo_id}/detail")
def project_detail(qbo_id: str, c=Depends(customer)):
    """Everything the project page shows (the dashboard's project plus contacts, photos,
    invoice lines, documents and change orders)."""
    with engine.connect() as conn:
        _own(conn, c, qbo_id)
        today, projs, inv = _portfolio(conn, c["customer_qbo_id"], only=str(qbo_id))
        p = projs.get(str(qbo_id))
        if not p:
            raise HTTPException(404, "Project not found")
        photos = _photo_rows(conn, [qbo_id])
        _warm([x["id"] for x in photos if x["kind"] == "image"][:400])     # 12/14: the whole gallery, newest first
        lines = _invoice_lines(conn, [i["qbo_id"] for i in inv])
        docs = _doc_rows(conn, qbo_id)
        cos = _co_details(conn, qbo_id, _cos(conn, qbo_id), docs)
    from app.custportal.sharing import shared as _is_shared
    shared = []
    for d in docs:
        if d["folder"] in PHOTO_FOLDERS and _media_kind(d["original_filename"], d["content_type"]):
            continue                      # photos and videos are in the gallery
        if not _is_shared(d["folder"], d["original_filename"], d["customer_share"]):
            continue                      # 12/6 owner rule: only what OPI shares or the customer sent
        shared.append({"id": d["id"], "group": DOC_GROUPS.get(d["folder"], "Documents"), "name": d["original_filename"],
                       "date": str(d["created_at"])[:10] if d["created_at"] else None, "ext": _ext(d["original_filename"])})
    invs = []
    for i in inv:
        o = _inv_out(i, today)
        o.update(lines.get(o["id"], {}))
        o["payments"] = sorted(({"date": x["date"], "amount": x["amount"]} for x in i["payments"]), key=lambda x: x["date"])
        invs.append(o)
    # 12/14: where it is (four steps), the crew's days on site (no names), what OPI told them
    from app.custportal.detail import stages, crew_days
    from app.custportal.alerts import project_issues
    with engine.connect() as conn:
        days = crew_days(conn, qbo_id, today) if not p.get("legacy") else {"days": [], "done": 0, "planned": 0}
        issues, unread = project_issues(conn, c, str(qbo_id))
    return {**p, "today": str(today), "customer": c["display_name"], "photos": photos, "invoices": invs,
            "documents": shared, "change_orders": cos, "stages": stages(p, today), "crew_days": days, "updates": issues,
            "unread_ids": unread}


@router.get("/img/{doc_id}")
def image(doc_id: int, w: int = 360, x: int = 0, s: str = ""):
    """A project photo as a JPEG at width w (HEIC converted). Signed URL instead of a
    session header so <img> tags work; the signature is made by the endpoints above,
    which have already checked the photo is on one of the customer's projects."""
    if x < _time.time() or not hmac.compare_digest(s or "", _sig(doc_id, x)):
        raise HTTPException(403, "This photo link has expired. Reload the page.")
    w = min(IMG_W, key=lambda v: abs(v - w))
    # 12/14: the bytes behind a signed URL never change: cache until the link expires
    age = max(60, min(int(x - _time.time()), 14 * 86400))
    global _asking
    with _ask_lock:
        _asking += 1               # 12/14: photos on the customer's screen go before background warming
    try:
        body = _render(doc_id, w)
    finally:
        with _ask_lock:
            _asking -= 1
    return Response(content=body, media_type="image/jpeg",
                    headers={"Cache-Control": f"private, max-age={age}, immutable"})


def _render(doc_id, w, quiet=False):
    """The photo as a JPEG at width w, from the disk cache or made from the S3 original."""
    path = os.path.join(_IMG_DIR, f"{doc_id}_{w}.jpg")
    if os.path.exists(path):
        with open(path, "rb") as fh:
            return fh.read()
    with engine.connect() as conn:
        d = conn.execute(text("SELECT folder, s3_key, original_filename, content_type, size_bytes, customer_share FROM documents WHERE id = :i"),
                         {"i": doc_id}).mappings().first()
    if not d or d["customer_share"] == 0 or d["folder"] not in PHOTO_FOLDERS or not d["s3_key"] or _media_kind(d["original_filename"], d["content_type"]) != "image":
        raise HTTPException(404, "Photo not found")
    if (d["size_bytes"] or 0) > IMG_MAX_BYTES:
        raise HTTPException(413, "Photo too large")
    with _render_sem:          # 12/14: a few at a time (memory on a small server; S3 TLS under load)
        if os.path.exists(path):          # made by another request while this one waited
            with open(path, "rb") as fh:
                return fh.read()
        return _render_now(d, w, path)


def _heif():
    global _heif_ok
    with _heif_lock:          # register the HEIC reader once, not per photo from many threads
        if _heif_ok is None:
            try:
                import pillow_heif
                pillow_heif.register_heif_opener()
                _heif_ok = True
            except Exception:
                _heif_ok = False
    return _heif_ok


def _render_now(d, w, path):
    import io
    from PIL import Image, ImageOps
    from app.s3 import AWS_BUCKET, s3_client
    with _s3_lock:          # 12/15: one S3 download at a time; parallel TLS handshakes segfaulted the worker
        data = s3_client.get_object(Bucket=AWS_BUCKET, Key=d["s3_key"])["Body"].read()
    try:
        if _ext(d["original_filename"]) in ("heic", "heif") or "hei" in (d["content_type"] or ""):
            _heif()
        im = Image.open(io.BytesIO(data))
        if im.format == "JPEG":
            im.draft("RGB", (w * 2, w * 2))      # 12/14: decode a big camera JPEG at 1/2-1/8 size (much faster)
        im = ImageOps.exif_transpose(im).convert("RGB")
        im.thumbnail((w, w * 2) if w < 1600 else (w, w))
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=74 if w < 800 else 80 if w < 1600 else 85, optimize=True, progressive=True)
        out = buf.getvalue()
    except Exception:
        raise HTTPException(415, "This photo can't be shown in the browser")
    try:
        os.makedirs(_IMG_DIR, exist_ok=True)
        tmp = path + f".{os.getpid()}.{threading.get_ident()}.tmp"
        with open(tmp, "wb") as fh:
            fh.write(out)
        os.replace(tmp, path)
    except OSError:
        pass
    return out


_warm_lock = threading.Lock()
_warming = set()
_warm_q = deque()
_warm_workers = []
WARM_WORKERS, WARM_MAX = 2, 3000
_asking, _ask_lock = 0, threading.Lock()     # photo requests being answered right now
_render_sem = threading.BoundedSemaphore(int(os.getenv("CPX_RENDER_MAX", "4")))
_heif_lock, _heif_ok = threading.Lock(), None
_s3_lock = threading.Lock()


def _warm(doc_ids, w=360):
    """Make a gallery's thumbnails in the background so its photos appear quickly the
    first time anyone opens the project. 12/14: one shared queue and two workers for
    the whole app (was a new pool per page view); the latest page's photos go first,
    and photos someone is looking at right now go before any of them."""
    todo = [i for i in doc_ids if not os.path.exists(os.path.join(_IMG_DIR, f"{i}_{w}.jpg"))]
    with _warm_lock:
        todo = [i for i in todo if i not in _warming]
        _warming.update(todo)
        for i in reversed(todo):
            _warm_q.appendleft((i, w))
        while len(_warm_q) > WARM_MAX:
            _warming.discard(_warm_q.pop()[0])
        while todo and len(_warm_workers) < WARM_WORKERS:
            t = threading.Thread(target=_warm_worker, daemon=True)
            _warm_workers.append(t)
            t.start()


def _warm_worker():
    while True:
        with _warm_lock:
            job = _warm_q.popleft() if _warm_q else None
            if job is None:
                _warm_workers.remove(threading.current_thread())
                return
        i, w = job
        try:
            for _ in range(200):          # let the photos someone is looking at go first (up to 10 s)
                if _asking <= 0:
                    break
                _time.sleep(0.05)
            _render(i, w)
        except Exception:
            pass
        finally:
            with _warm_lock:
                _warming.discard(i)


@router.get("/file/{doc_id}/view")
def file_view(doc_id: int, c=Depends(customer)):
    """A signed link that opens in the browser (videos in the lightbox, PDFs in a tab)."""
    from app.documents.preview import MIME
    with engine.connect() as conn:
        d = _doc_for_customer(conn, c, doc_id)
    return {"url": signed_file_url(d["s3_key"], disposition="inline", content_type=MIME.get(_ext(d["original_filename"]))),
            "name": d["original_filename"]}


# 12/14: customer updates (alerts.py) and access for every customer (accounts.py)
# add their endpoints to this router.
from app.custportal import alerts as _alerts, accounts as _accounts  # noqa: E402,F401
from app.custportal import preview as _preview  # noqa: E402,F401  (12/14: View as customer)
