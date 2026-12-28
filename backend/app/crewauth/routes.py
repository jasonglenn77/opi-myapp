"""
Crew passcode auth (PM Portal Phase 2).

Field devices don't get user accounts (Leo's preference): each crew lead gets a
6-digit passcode (4-6 before 12/28), plus a per-COMPANY "boss" code pointing at the PARENT crew
row (Crew Model v2 CR2 — the old global crew_id-NULL master code is RETIRED:
migration 0057 deactivates any such row and login no longer accepts them).
Codes are set/rotated by the office on Teams -> Work Crews (page.teams) and
stored pbkdf2-hashed (same scheme as user passwords). A
successful login returns a 30-day JWT (same jose secret as user tokens but with
a distinct {"crew_session": true} claim, so neither token kind works on the
other's endpoints — crew tokens carry no "sub" email, user tokens carry no
crew_session flag).

get_crew_session / get_user_or_crew are the dependencies crew-facing endpoints
(app/forms) use.
"""
import re
from datetime import datetime, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from jose import jwt, JWTError
from passlib.context import CryptContext
from pydantic import BaseModel
from sqlalchemy import text

from app.db import engine
from app.audit import record_audit
from app.auth import get_current_user, JWT_SECRET, JWT_ALG
from app.permissions import has_capability, PAGE_TEAMS, PAGE_PM_PORTAL, PAGE_CREW_PAY

router = APIRouter(prefix="/api/crew-auth", tags=["crew-auth"])

# Same scheme as the user pwd_context in main.py (defined here to avoid a
# circular import — main.py imports this router).
pwd_context = CryptContext(schemes=["pbkdf2_sha256"], deprecated="auto")

CREW_TOKEN_DAYS = 30          # low-friction field devices: device remembers
CODE_RE = re.compile(r"^\d{4,6}$")       # signing in: codes set before 12/28 may be shorter
NEW_CODE_RE = re.compile(r"^\d{6}$")     # setting a code: 6 digits, too many to guess

# Wrong codes (2026-12-28). A code is all a crew types, so there's no name to count
# tries against: count them per device address, and over every device together, so
# spreading the guesses out doesn't help. Crews already signed in aren't affected.
WRONG_PER_IP, WRONG_IP_MIN = 6, 15
WRONG_ALL, WRONG_ALL_MIN = 40, 60

# 12/7 (owner): the office and PMs want to SEE a crew's code after it's set (the
# Projects Dashboard Crew tab and Teams), not only hear it once. Login still checks
# the pbkdf2 hash; a copy encrypted with a key derived from JWT_SECRET (code_enc,
# migration 0140) is what's shown, only to the people who may manage that code.
# Codes set before this have no copy and show as hidden until a new code is set.
import base64 as _b64
import hashlib as _hl
from cryptography.fernet import Fernet, InvalidToken

_FERNET = Fernet(_b64.urlsafe_b64encode(_hl.sha256(("crew-passcode:" + JWT_SECRET).encode()).digest()))


def _enc_code(code):
    return _FERNET.encrypt(code.encode()).decode()


def _dec_code(v):
    if not v:
        return None
    try:
        return _FERNET.decrypt(v.encode()).decode()
    except (InvalidToken, ValueError):
        return None


# ── session dependencies ────────────────────────────────────────────────────
def _decode(authorization: str):
    if not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing bearer token")
    token = authorization.removeprefix("Bearer ").strip()
    try:
        return jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALG])
    except JWTError:
        raise HTTPException(status_code=401, detail="Invalid/expired token")


def _crew_actor(payload):
    """Build the crew actor dict from a crew_session token, re-checking that the
    passcode is still active (a rotated/deactivated code kills its sessions)."""
    if payload.get("preview"):
        return _preview_crew_actor(payload)
    if payload.get("wc") and not payload.get("pid"):
        return _email_crew_actor(payload)
    pid = payload.get("pid")
    with engine.connect() as conn:
        row = conn.execute(text("""
            SELECT cp.id, cp.crew_id, cp.role, cp.label, cp.active, wc.name AS crew_name
            FROM crew_passcodes cp LEFT JOIN work_crews wc ON wc.id = cp.crew_id
            WHERE cp.id = :id
        """), {"id": pid}).mappings().first()
    # crew_id IS NULL = the retired global master code (CR2): always dead,
    # even if a row somehow stayed active.
    if not row or int(row["active"]) != 1 or row["crew_id"] is None:
        raise HTTPException(status_code=401, detail="Invalid/expired token")
    return {
        "kind": "crew",
        "passcode_id": row["id"],
        "crew_id": row["crew_id"],
        "crew_name": row["crew_name"],
        "role": row["role"],
        "label": row["label"],
    }


def _email_crew_actor(payload):
    """12/15 one login page: a crew boss or lead who signed in with the email the
    office keeps on their crew (Crews page -> Contacts). The session ends when that
    email changes or the crew is made inactive. A company row is the boss (every
    job of the company), a lead row is that lead's jobs: the same scoping as codes."""
    with engine.connect() as conn:
        row = conn.execute(text("""SELECT id, name, parent_id, email, COALESCE(is_active, 1) AS active
                                   FROM work_crews WHERE id = :i"""), {"i": payload.get("wc")}).mappings().first()
    if (not row or int(row["active"]) != 1
            or (row["email"] or "").strip().lower() != (payload.get("em") or "").lower()):
        raise HTTPException(status_code=401, detail="Invalid/expired token")
    return {"kind": "crew", "passcode_id": None, "crew_id": row["id"], "crew_name": row["name"],
            "role": "lead" if row["parent_id"] else "boss", "label": row["name"], "email": row["email"]}


# ── staff preview sessions (12/16, owner: "View as crew boss / crew lead") ──
# Staff who can open the Crews page (page.cashflow) can open the crew portal as one
# crew company (boss) or one crew lead, from the Crews page. The session is a crew
# token ({"crew_session", "preview": True, "wc": crew row, "by": staff email}, 2 h)
# kept in that browser tab only (sessionStorage). It is READ-ONLY: every crew write
# refuses it here, centrally — get_crew_session / get_user_or_crew reject any
# non-GET request made with it (form submit, uploads, file delete, receipts, offer
# answers, and any write added later), and refuse_preview() is there for a write
# path that doesn't come through those dependencies. It has no "sub", so it never
# works on staff endpoints (get_current_user), nor on customer ones (cust_session).
PREVIEW_HOURS = 2
PREVIEW_READONLY = "This is a staff preview of the crew portal: it's read-only, nothing was saved."
_READ_METHODS = ("GET", "HEAD", "OPTIONS")


def _preview_crew_actor(payload):
    """A staff preview: the crew row it shows, re-checked on every request (the staff
    user must still be active with page.cashflow; the crew row must still exist)."""
    from app.permissions import load_capabilities
    by = str(payload.get("by") or "").lower()
    with engine.connect() as conn:
        u = conn.execute(text("SELECT id, role, is_active FROM users WHERE LOWER(email) = :e LIMIT 1"),
                         {"e": by}).mappings().first()
        row = conn.execute(text("SELECT id, name, parent_id FROM work_crews WHERE id = :i"),
                           {"i": payload.get("wc")}).mappings().first()
    if (not u or int(u["is_active"] or 0) != 1 or PAGE_CREW_PAY not in load_capabilities(u["id"], u["role"])
            or not row):
        raise HTTPException(status_code=401, detail="The preview ended. Open it again from the Crews page.")
    return {"kind": "crew", "passcode_id": None, "crew_id": row["id"], "crew_name": row["name"],
            "role": "lead" if row["parent_id"] else "boss", "label": row["name"],
            "preview": True, "preview_by": by}


def is_preview(actor):
    return bool(actor and actor.get("preview"))


def refuse_preview(actor):
    """Write paths: a staff preview session may look, never change anything."""
    if is_preview(actor):
        raise HTTPException(status_code=403, detail=PREVIEW_READONLY)


def _read_only_guard(request, actor):
    if is_preview(actor) and (request is None or request.method.upper() not in _READ_METHODS):
        raise HTTPException(status_code=403, detail=PREVIEW_READONLY)
    return actor


def get_crew_session(request: Request, authorization: str = Header(default="")):
    """Crew-only endpoints: require a crew_session token. A staff preview session
    passes for reads only (see _read_only_guard)."""
    payload = _decode(authorization)
    if not payload.get("crew_session"):
        raise HTTPException(status_code=401, detail="Crew session required")
    return _read_only_guard(request, _crew_actor(payload))


def get_user_or_crew(request: Request, authorization: str = Header(default="")):
    """Crew-facing endpoints the office can also hit: accepts EITHER a normal
    logged-in user token OR a crew passcode session. Returns
    {"kind": "crew", ...} or {"kind": "user", "user": <get_current_user dict>}.
    A staff preview session passes for reads only."""
    payload = _decode(authorization)
    if payload.get("crew_session"):
        return _read_only_guard(request, _crew_actor(payload))
    return {"kind": "user", "user": get_current_user(authorization)}


def actor_for_audit(actor):
    """Map a user-or-crew actor onto record_audit's {id, email} shape without
    ever logging a passcode."""
    if actor.get("kind") == "user":
        u = actor["user"]
        return {"id": u.get("id"), "email": u.get("email")}
    if is_preview(actor):
        return {"id": None, "email": f"preview:{actor.get('preview_by')} as crew:{actor.get('label') or 'unknown'}"}
    return {"id": None, "email": f"crew:{actor.get('label') or actor.get('crew_name') or 'unknown'}"}


# ── crew project scoping (Crew Portal design 2026-09-22, Crew Model v2 CR2) ─
# One passcode = all of that crew's ASSIGNED projects; a company BOSS code
# (crew_id = PARENT crew, role 'boss') = every project of that company,
# lead-less lines included. Enforced server-side on every crew-token path
# (forms templates/submit/upload + the crew-portal endpoints). Past projects
# (completed/canceled) are READ-ONLY.
CREW_PAST_STATUSES = ("completed", "canceled")


def crew_scope_clause(conn, actor, alias="swc"):
    """(sql_clause, params) restricting assignment rows to this crew actor —
    the ONE place crew-portal project scoping is defined (Crew Model v2 CR1).

      * passcode pointing at a PARENT crew (a company — the CR2 "boss code"):
        the company-wide set, INCLUDING lead-less assignments — company_id =
        parent, plus the legacy work_crew_id chain (the parent itself or any
        of its children) for rows that pre-date the v2 columns.
      * lead (child crew) code: rows where they are the lead —
        lead_crew_id = them OR legacy work_crew_id = them.
      * crew_id NULL (the retired global master): matches nothing. Login and
        _crew_actor already reject these; this is defense in depth.
    """
    if actor.get("crew_id") is None:
        return " AND 1 = 0", {}   # retired global master code (CR2)
    crew_id = int(actor.get("crew_id"))
    is_parent = conn.execute(text(
        "SELECT parent_id IS NULL FROM work_crews WHERE id = :c"
    ), {"c": crew_id}).scalar()
    if is_parent:
        return (f" AND ({alias}.company_id = :crew OR {alias}.work_crew_id = :crew"
                f" OR {alias}.work_crew_id IN"
                f" (SELECT id FROM work_crews WHERE parent_id = :crew))",
                {"crew": crew_id})
    return (f" AND ({alias}.lead_crew_id = :crew OR {alias}.work_crew_id = :crew)",
            {"crew": crew_id})


def crew_project_ids(conn, actor):
    """QBO project ids actively assigned to this crew actor via the assignment
    chain (project_schedule_item_work_crews, unassigned_at IS NULL — the same
    chain pm/routes.py joins). Scope rules: see crew_scope_clause."""
    crew_clause, params = crew_scope_clause(conn, actor)
    rows = conn.execute(text(f"""
        SELECT DISTINCT qc.qbo_id
        FROM projects p
        JOIN project_schedule_items psi ON psi.project_id = p.id
        JOIN project_schedule_item_work_crews swc ON swc.schedule_item_id = psi.id
        JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
        WHERE swc.unassigned_at IS NULL{crew_clause}
    """), params).scalars().all()
    return {str(r) for r in rows}


def require_crew_project(conn, actor, project_qbo_id, write=False):
    """Server-side crew scoping. No-op for user actors (office/PM tokens keep
    their own gates). For crew actors: 403 unless the project is assigned to
    their crew; with write=True a past project (completed/canceled — the
    canonical final-assignment-row status) also 403s: past = read-only."""
    if actor.get("kind") != "crew":
        return
    if str(project_qbo_id) not in crew_project_ids(conn, actor):
        raise HTTPException(status_code=403, detail="Not assigned to this project")
    if write:
        from app.projects.routes import _latest_status  # local: avoid cycles
        from app.crewportal.home import _listed_status
        # 12/7: finished by either rule (the derived status, or the status the crew's
        # job list sorts by), the same as the crew portal's job view.
        if ((_latest_status(conn, project_qbo_id) or "").lower() in CREW_PAST_STATUSES
                or _listed_status(conn, project_qbo_id) in CREW_PAST_STATUSES):
            raise HTTPException(
                status_code=403,
                detail="This project is completed — forms are view-only")


# ── crew login ──────────────────────────────────────────────────────────────
class CrewLoginRequest(BaseModel):
    code: str


def _client_ip(request):
    return (request.headers.get("x-forwarded-for") or (request.client.host if request.client else "") or "").split(",")[0].strip()[:64]


def _refuse_if_guessing(ip):
    """429 after too many wrong codes, before the code is even looked at."""
    with engine.connect() as conn:
        n = conn.execute(text(f"""
            SELECT COALESCE(SUM(JSON_UNQUOTE(JSON_EXTRACT(detail, '$.ip')) = :ip AND created_at > NOW() - INTERVAL {WRONG_IP_MIN} MINUTE), 0) AS mine,
                   COUNT(*) AS everyone
            FROM audit_log WHERE action = 'crew.login_failed' AND created_at > NOW() - INTERVAL {WRONG_ALL_MIN} MINUTE"""),
                         {"ip": ip}).mappings().first()
    if int(n["mine"]) >= WRONG_PER_IP:
        raise HTTPException(429, f"Too many wrong codes. Wait {WRONG_IP_MIN} minutes, or call the OPI office for your code.")
    if int(n["everyone"]) >= WRONG_ALL:
        from app.help.notify import notify, users_with_capability
        notify(set(users_with_capability("users.manage")), "crew.code_guessing", "Crew code sign-in is paused",
               body=(f"There were {int(n['everyone'])} wrong crew codes in the last hour. Someone may be guessing. "
                     "New sign-ins with a code are refused until it slows down; crews already signed in aren't affected."),
               link="#/crew-payments?v=crews", dedupe_key=f"crew-guess:{datetime.utcnow():%Y-%m-%d-%H}", email=False)
        raise HTTPException(429, "Crew code sign-in is paused for a little while. Call the OPI office if you need in now.")


@router.post("/login")
def crew_login(req: CrewLoginRequest, request: Request):
    """Verify a passcode against all active rows; issue a 30-day crew_session JWT.
    Returns the crew (null for the boss master code) + role. Wrong codes are limited."""
    code = (req.code or "").strip()
    ip = _client_ip(request)
    _refuse_if_guessing(ip)
    if not CODE_RE.fullmatch(code):
        raise HTTPException(status_code=401, detail="Invalid code")

    # crew_id IS NOT NULL: the global master code is retired (CR2) — a
    # NULL-crew row is dead even if still flagged active.
    with engine.connect() as conn:
        rows = conn.execute(text("""
            SELECT cp.id, cp.crew_id, cp.role, cp.label, cp.code_hash, wc.name AS crew_name
            FROM crew_passcodes cp JOIN work_crews wc ON wc.id = cp.crew_id
            WHERE cp.active = 1
            ORDER BY cp.id
        """)).mappings().all()

    match = None
    for r in rows:
        try:
            if pwd_context.verify(code, r["code_hash"]):
                match = r
                break
        except Exception:
            continue
    if not match:
        record_audit(None, "crew.login_failed", "crew_passcode", None, None,
                     {"why": "no active passcode matched", "ip": ip})
        raise HTTPException(status_code=401, detail="Invalid code")

    with engine.begin() as conn:
        conn.execute(text("UPDATE crew_passcodes SET last_used_at = NOW() WHERE id = :id"),
                     {"id": match["id"]})

    payload = {
        "crew_session": True,
        "pid": match["id"],
        "crew_id": match["crew_id"],
        "crew_role": match["role"],
        "label": match["label"],
        "exp": datetime.utcnow() + timedelta(days=CREW_TOKEN_DAYS),
    }
    token = jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALG)
    record_audit({"id": None, "email": f"crew:{match['label']}"}, "crew.login",
                 "crew_passcode", match["id"], match["label"],
                 {"crew_id": match["crew_id"], "role": match["role"]})
    return {
        "token": token,
        "crew": ({"id": match["crew_id"], "name": match["crew_name"]}
                 if match["crew_id"] is not None else None),
        "role": match["role"],
        "label": match["label"],
    }


@router.get("/session")
def crew_session_info(sess=Depends(get_crew_session)):
    """Lets a remembered device confirm its token still works."""
    return {"crew": ({"id": sess["crew_id"], "name": sess["crew_name"]}
                     if sess["crew_id"] is not None else None),
            "role": sess["role"], "label": sess["label"],
            **(_preview_extra() if is_preview(sess) else {})}


def _preview_extra():
    from app.crewportal.boss import crews_can_see   # local: boss.py imports this module
    return {"preview": True, "enabled": crews_can_see()}


# ── office + PM passcode management ─────────────────────────────────────────
# Codes are managed from Teams -> Work Crews (page.teams, office) AND from the
# PM portal's per-project Crew tab (page.pm_portal, Crew Portal step 3). A
# non-admin pm_portal-only user may ONLY manage codes for crews assigned to one
# of THEIR projects (users.project_manager_id -> the same assignment chain
# pm/routes.py scopes by) — lead codes AND, since CR2, the per-company BOSS
# code of those crews' parent companies; admins and page.teams holders are
# unrestricted. Audited exactly as before — the code itself is never logged.
def get_passcode_manager(user=Depends(get_current_user)):
    if has_capability(user, PAGE_TEAMS) or has_capability(user, PAGE_PM_PORTAL):
        return user
    raise HTTPException(status_code=403, detail="Insufficient permissions")


def _manageable_crew_ids(conn, user):
    """None = unrestricted (admin role or page.teams). Otherwise the set of
    work_crew ids a pm_portal-scoped user may list/set/rotate/deactivate codes
    for: crews actively assigned to THEIR projects PLUS (Crew Model v2 CR2)
    those crews' PARENT companies — so a PM can set the per-company BOSS code
    for companies working their projects, whether the assignment points at a
    child lead (legacy or lead_crew_id) or directly at the parent
    (company_id, lead-less line)."""
    if (user.get("role") or "").lower() == "admin" or has_capability(user, PAGE_TEAMS):
        return None
    pm_id = user.get("project_manager_id") or -1
    # Project-level scope (same as the PM pages): PM on ANY item of a project
    # -> every crew actively assigned to ANY item of that project, plus each
    # crew's company (its parent, or itself when company_id points at it).
    rows = conn.execute(text("""
        SELECT DISTINCT swc.work_crew_id, swc.company_id, swc.lead_crew_id,
                        wc.parent_id
        FROM project_schedule_items psi
        JOIN project_schedule_item_project_managers spm ON spm.schedule_item_id = psi.id
        JOIN project_schedule_items psi2 ON psi2.project_id = psi.project_id
        JOIN project_schedule_item_work_crews swc ON swc.schedule_item_id = psi2.id
        LEFT JOIN work_crews wc ON wc.id = swc.work_crew_id
        WHERE spm.project_manager_id = :pm
          AND spm.unassigned_at IS NULL AND swc.unassigned_at IS NULL
    """), {"pm": pm_id}).mappings().all()
    allowed = set()
    for r in rows:
        for k in ("work_crew_id", "company_id", "lead_crew_id", "parent_id"):
            if r[k] is not None:
                allowed.add(int(r[k]))
    return allowed


class PasscodeSetRequest(BaseModel):
    crew_id: Optional[int] = None   # lead: the child crew; boss: the PARENT (company)
    role: str = "lead"              # 'lead' | 'boss'
    label: str
    code: str                       # plain 6 digits; stored hashed, never logged


@router.get("/passcodes")
def list_passcodes(user=Depends(get_passcode_manager)):
    """All passcodes (no hashes) with crew names, active first. A pm_portal-
    scoped user only sees lead codes for crews on THEIR projects."""
    with engine.connect() as conn:
        allowed = _manageable_crew_ids(conn, user)
        rows = conn.execute(text("""
            SELECT cp.id, cp.crew_id, wc.name AS crew_name, cp.role, cp.label,
                   cp.active, cp.created_at, cp.last_used_at, cp.code_enc
            FROM crew_passcodes cp LEFT JOIN work_crews wc ON wc.id = cp.crew_id
            ORDER BY cp.active DESC, wc.name IS NULL, wc.name, cp.id DESC
        """)).mappings().all()
    if allowed is not None:
        rows = [r for r in rows if r["crew_id"] is not None and int(r["crew_id"]) in allowed]
    return {"passcodes": [{
        "id": r["id"], "crew_id": r["crew_id"], "crew_name": r["crew_name"],
        "role": r["role"], "label": r["label"], "active": bool(r["active"]),
        # the code itself, active codes only; None = set before 12/7 (hidden)
        "code": _dec_code(r["code_enc"]) if r["active"] else None,
        "created_at": str(r["created_at"]) if r["created_at"] else None,
        "last_used_at": str(r["last_used_at"]) if r["last_used_at"] else None,
    } for r in rows]}


@router.post("/passcodes")
def set_passcode(req: PasscodeSetRequest, user=Depends(get_passcode_manager)):
    """Set (rotate) a crew lead's passcode, or a company BOSS code (crew_id =
    the PARENT crew, role 'boss' — Crew Model v2 CR2; the old crew_id-NULL
    global master is retired and can no longer be created). Deactivates any
    previous active code for the same crew/role, verifies the new code isn't
    already in use anywhere (verify against all active rows), stores only the
    hash. Audited without the code itself."""
    role = (req.role or "lead").strip().lower()
    if role not in ("lead", "boss"):
        raise HTTPException(status_code=400, detail="role must be 'lead' or 'boss'")
    code = (req.code or "").strip()
    if not NEW_CODE_RE.fullmatch(code) or len(set(code)) == 1 or code in "01234567890" or code in "09876543210":
        raise HTTPException(status_code=400, detail="Use 6 digits, not all the same and not in a row like 123456.")
    label = (req.label or "").strip()
    if not label:
        raise HTTPException(status_code=400, detail="Label is required (e.g. the lead's name)")
    if req.crew_id is None:
        raise HTTPException(status_code=400,
                            detail="The global master code is retired — set a Boss code on the company instead")

    with engine.connect() as conn:
        allowed = _manageable_crew_ids(conn, user)
        if allowed is not None and int(req.crew_id) not in allowed:
            raise HTTPException(status_code=403,
                                detail="You can only manage codes for crews assigned to your projects")
        crew_row = conn.execute(text("SELECT name, parent_id FROM work_crews WHERE id = :id"),
                                {"id": req.crew_id}).mappings().first()
        if crew_row is None:
            raise HTTPException(status_code=404, detail="Crew not found")
        crew_name = crew_row["name"]
        if role == "boss" and crew_row["parent_id"] is not None:
            raise HTTPException(status_code=400,
                                detail="Boss codes go on the company (the parent crew row), not a crew lead")
        active_rows = conn.execute(text(
            "SELECT id, code_hash FROM crew_passcodes WHERE active = 1"
        )).mappings().all()

    # Codes can collide, so uniqueness is enforced here at set time.
    for r in active_rows:
        try:
            if pwd_context.verify(code, r["code_hash"]):
                raise HTTPException(status_code=400, detail="That code is already in use. Pick a different one.")
        except HTTPException:
            raise
        except Exception:
            continue

    with engine.begin() as conn:
        replaced = conn.execute(text("""
            UPDATE crew_passcodes SET active = 0
            WHERE active = 1 AND crew_id = :c AND role = :r
        """), {"c": req.crew_id, "r": role}).rowcount
        new_id = conn.execute(text("""
            INSERT INTO crew_passcodes (crew_id, role, label, code_hash, code_enc, active)
            VALUES (:c, :r, :l, :h, :e, 1)
        """), {"c": req.crew_id, "r": role, "l": label,
               "h": pwd_context.hash(code), "e": _enc_code(code)}).lastrowid

    record_audit(user, "crew_passcode.set", "crew_passcode", new_id, label,
                 {"crew_id": req.crew_id, "crew_name": crew_name, "role": role,
                  "rotated_previous": int(replaced or 0)})
    return {"ok": True, "id": new_id, "rotated_previous": int(replaced or 0)}


@router.post("/passcodes/{passcode_id}/deactivate")
def deactivate_passcode(passcode_id: int, user=Depends(get_passcode_manager)):
    with engine.begin() as conn:
        row = conn.execute(text("""
            SELECT id, crew_id, role, label FROM crew_passcodes WHERE id = :id
        """), {"id": passcode_id}).mappings().first()
        if not row:
            raise HTTPException(status_code=404, detail="Passcode not found")
        allowed = _manageable_crew_ids(conn, user)
        if allowed is not None and (row["crew_id"] is None or int(row["crew_id"]) not in allowed):
            raise HTTPException(status_code=403,
                                detail="You can only manage codes for crews assigned to your projects")
        conn.execute(text("UPDATE crew_passcodes SET active = 0 WHERE id = :id"),
                     {"id": passcode_id})
    record_audit(user, "crew_passcode.deactivate", "crew_passcode", passcode_id, row["label"],
                 {"crew_id": row["crew_id"], "role": row["role"]})
    return {"ok": True}


# ── sign in with email (12/15: one login page for staff, customers and crews) ──
# The office keeps each crew boss's and crew lead's email on the Crews page
# (work_crews.email). Typing that email on the login page emails a one-hour link;
# until the app can send email, the office is told and passes the link on (24 h).
# The link is single-purpose (crew_link) and is traded for a normal 30-day crew
# session, so a crew never holds a staff or customer token.
LINK_HOURS_EMAIL = 1
LINK_HOURS_STAFF = 24


def crews_for_email(conn, email):
    return conn.execute(text("""SELECT id, name, parent_id FROM work_crews
                                WHERE LOWER(TRIM(email)) = :e AND COALESCE(is_active, 1) = 1 ORDER BY parent_id IS NOT NULL, id"""),
                        {"e": (email or "").strip().lower()}).mappings().all()


def send_crew_link(email, ip=None):
    """Email (or hand the office) a crew sign-in link for each crew this email is on.
    Returns True when something was emailed."""
    from html import escape as _he
    from app import mailer
    from app.help.notify import notify, users_with_capability
    email = (email or "").strip().lower()
    with engine.connect() as conn:
        rows = crews_for_email(conn, email)
    if not rows:
        return False
    emailing = mailer.is_configured()
    hours = LINK_HOURS_EMAIL if emailing else LINK_HOURS_STAFF

    def link_for(r):
        tok = jwt.encode({"crew_link": True, "wc": r["id"], "em": email,
                          "exp": datetime.utcnow() + timedelta(hours=hours)}, JWT_SECRET, algorithm=JWT_ALG)
        return f"{mailer.app_base_url()}/#/field?s={tok}"

    def who(r):
        return f"{r['name']} ({'crew lead' if r['parent_id'] else 'crew company'})"

    sent = False
    if emailing:
        first = rows[0]
        html = mailer._shell("Sign in to the OnPoint Installers crew portal",
                             f"Here's your sign-in link. It works for {hours} hour{'s' if hours != 1 else ''}."
                             + "".join(f"<br><br><b>{_he(who(r))}</b>: <a href=\"{link_for(r)}\">open</a>" for r in rows[1:])
                             + "<br><br>Didn't ask for this? You can ignore this email.",
                             f"Open {first['name']}", link_for(first))
        sent = mailer.send_email(email, "Your OnPoint Installers crew sign-in link", html,
                                 "\n".join(f"{who(r)}: {link_for(r)}" for r in rows))
    if not sent:
        to = set(users_with_capability("users.manage")) | set(users_with_capability(PAGE_TEAMS))
        for r in rows:
            notify(to, "crew.link_request", f"{who(r)} asked to sign in to the crew portal",
                   body=(f"{email} asked for a crew sign-in link. The app can't send email yet, "
                         f"so send them this link (works for {hours} hours):\n{link_for(r)}"),
                   link="#/crew-payments?v=crews", subject=f"crew:{r['id']}", email=False)
    record_audit({"id": None, "email": f"crew:{email}"}, "crew.link_request", "work_crew",
                 rows[0]["id"], rows[0]["name"], {"matched": len(rows), "emailed": sent, "ip": ip})
    return sent


class CrewLinkIn(BaseModel):
    token: str


@router.post("/login-link")
def crew_login_link(body: CrewLinkIn):
    bad = "This sign-in link has expired. Ask for a new one on the sign-in page."
    try:
        p = jwt.decode(body.token or "", JWT_SECRET, algorithms=[JWT_ALG])
    except JWTError:
        raise HTTPException(status_code=401, detail=bad)
    if not p.get("crew_link") or not p.get("wc") or not p.get("em"):
        raise HTTPException(status_code=401, detail=bad)
    try:
        actor = _email_crew_actor(p)
    except HTTPException:
        raise HTTPException(status_code=401, detail="This email isn't on a crew any more. Ask the OPI office.")
    token = jwt.encode({"crew_session": True, "wc": actor["crew_id"], "em": p["em"], "crew_role": actor["role"],
                        "label": actor["label"], "exp": datetime.utcnow() + timedelta(days=CREW_TOKEN_DAYS)},
                       JWT_SECRET, algorithm=JWT_ALG)
    record_audit({"id": None, "email": f"crew:{p['em']}"}, "crew.login", "work_crew", actor["crew_id"],
                 actor["label"], {"via": "email link", "role": actor["role"]})
    return {"token": token, "crew": {"id": actor["crew_id"], "name": actor["crew_name"]},
            "role": actor["role"], "label": actor["label"]}
