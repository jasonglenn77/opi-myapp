"""One login page for everyone (12/15, owner decision).

  POST /api/auth/start {email}
    -> {"kind": "staff", "microsoft": bool}      an active app user: the page asks for the
                                                 password (or Microsoft) as before
    -> {"kind": "link", "emailed": bool}         everyone else, the SAME answer whether or not the
                                                 email is known: a customer contact with portal
                                                 access and/or a crew boss/lead gets a sign-in link
                                                 (emailed; until the app sends email, the office is
                                                 told and passes it on)

Each kind keeps its own token, checked server-side on every call: staff tokens carry
an email ("sub"), customer sessions "cust_session" + the access row, crew sessions
"crew_session" + the crew. No token works on another kind's endpoints, so a customer or
a crew can never reach OPI's internal pages or another customer's/crew's jobs.
"""
from datetime import datetime

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy import text

from app import mailer
from app.audit import record_audit
from app.db import engine

router = APIRouter(prefix="/api/auth", tags=["auth"])


class StartIn(BaseModel):
    email: str


@router.post("/start")
def start(body: StartIn, request: Request):
    from app.custportal import routes as cp
    from app.crewauth import routes as ca
    from app.help.notify import notify, users_with_capability
    email = (body.email or "").strip().lower()[:200]
    if "@" not in email or "." not in email.split("@")[-1]:
        raise HTTPException(400, "Enter your email address.")
    ip = (request.headers.get("x-forwarded-for") or (request.client.host if request.client else "") or "").split(",")[0].strip()
    with engine.connect() as conn:
        staff = conn.execute(text("SELECT id FROM users WHERE LOWER(email) = :e AND is_active = 1"), {"e": email}).first()
        if staff:
            from app.msauth.routes import enabled as ms_enabled
            return {"kind": "staff", "microsoft": bool(ms_enabled())}
        cust = conn.execute(text("""SELECT 1 FROM customer_portal_access WHERE LOWER(email) = :e AND active = 1
                                    AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP()) LIMIT 1"""), {"e": email}).first()
        crew = ca.crews_for_email(conn, email)
    answer = {"kind": "link", "emailed": mailer.is_configured()}
    if cp._limited(f"start-ip:{ip}", 10, 900) or cp._limited(f"start-em:{email}", 3, 3600):
        return answer          # same answer: a flood learns nothing and sends nothing
    if cust:
        cp.request_link(cp.LinkRequestIn(email=email), request)
    if crew:
        ca.send_crew_link(email, ip)
    if not cust and not crew:
        to = set(users_with_capability("users.manage"))
        notify(to, "auth.unknown_sign_in", f"Someone tried to sign in as {email}",
               body=(f"{email} isn't a staff user, a customer contact with portal access, or a crew email. "
                     "If they should get in: customers get access in Customer Portal, crews get their email on "
                     "the Crews page (Contacts), staff are added on Users."),
               link="#/customer-portal", dedupe_key=f"auth-unknown:{email}:{datetime.utcnow():%Y-%m-%d}", email=False)
        record_audit({"id": None, "email": email}, "auth.unknown_sign_in", "user", None, email, {"ip": ip})
    return answer
