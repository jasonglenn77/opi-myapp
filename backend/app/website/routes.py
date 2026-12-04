"""Website quote requests -> Pipeline (2026-12-04).

The website's contact form (Cloudflare Pages Function functions/api/contact.js in
the opi-website repo) forwards each validated quote request here:

  POST /api/public/website-lead
  Authorization: Bearer <WEBSITE_LEAD_TOKEN>
  multipart/form-data: lead = JSON string, file = optional attachment

Each request becomes a Pipeline row (source 'website', so the nightly B151 read
never archives it) with the request in its notes, the attachment in the quote's
"1 Request for Quote" folder, and a bell alert (plus an email once the app can
send email) to the people in WEBSITE_LEAD_NOTIFY (comma-separated emails,
default mason@onpointinstallers.com: he answers website quotes).
"""
import hmac
import json
import os
from datetime import date

from fastapi import APIRouter, File, Form, Header, HTTPException, UploadFile
from sqlalchemy import text, bindparam

from app.db import engine
from app.audit import record_audit

router = APIRouter(prefix="/api/public", tags=["website"])

MAX_FILE = 10 * 1024 * 1024
DEFAULT_NOTIFY = "mason@onpointinstallers.com"


def _clip(v, n=255):
    return str(v or "").strip()[:n]


def _notes(lead):
    rows = [("Name", lead.get("name")), ("Company", lead.get("company")), ("Email", lead.get("email")),
            ("Phone", lead.get("phone")), ("Address", lead.get("address")), ("ZIP", lead.get("zip")),
            ("Services", ", ".join(lead.get("services") or [])), ("Budget", ", ".join(lead.get("budget") or [])),
            ("Message", lead.get("message"))]
    body = "\n".join(f"{k}: {_clip(v, 1500)}" for k, v in rows if _clip(v))
    return ("Website quote request" + (f" ({_clip(lead.get('submitted_at'), 25)})" if lead.get("submitted_at") else "")
            + "\n" + body)[:2000]


def _match_customer(conn, company):
    """The QuickBooks customer with exactly this name (not a project), if any."""
    if not company:
        return None
    return conn.execute(text("""SELECT id FROM qbo_customers WHERE LOWER(display_name) = LOWER(:n)
                                AND COALESCE(is_project, 0) = 0 ORDER BY id LIMIT 1"""), {"n": company}).scalar()


@router.post("/website-lead")
async def website_lead(lead: str = Form(...), file: UploadFile | None = File(None),
                       authorization: str | None = Header(None)):
    token = os.getenv("WEBSITE_LEAD_TOKEN", "").strip()
    if not token:
        raise HTTPException(status_code=503, detail="Website leads are not switched on")
    given = (authorization or "").removeprefix("Bearer ").strip()
    if not hmac.compare_digest(given.encode(), token.encode()):
        raise HTTPException(status_code=401, detail="Bad token")
    try:
        L = json.loads(lead)
        assert isinstance(L, dict)
    except Exception:
        raise HTTPException(status_code=400, detail="lead must be a JSON object")
    name, company = _clip(L.get("name")), _clip(L.get("company"))
    if not (name or company or _clip(L.get("email"))):
        raise HTTPException(status_code=400, detail="A name, company or email is required")
    body = None
    if file is not None and file.filename:
        body = await file.read()
        if len(body) > MAX_FILE:
            raise HTTPException(status_code=400, detail="File exceeds 10 MB")
    services = ", ".join(L.get("services") or [])
    title = _clip(f"Website request: {company or name}" + (f" ({services})" if services else ""), 255)
    with engine.begin() as conn:
        cid = _match_customer(conn, company)
        from app.opportunities.routes import DEFAULT_PIPELINE_STATUS
        opp_id = conn.execute(text("""
            INSERT INTO opportunities (qbo_customer_id, customer_name_raw, title, source, rfq_received_date,
                                       status, pipeline_status, received_at, notes, active)
            VALUES (:cid, :raw, :title, 'website', :d, 'received', :ps, NOW(), :notes, 1)"""),
            {"cid": cid, "raw": company or name, "title": title, "d": date.today(), "ps": DEFAULT_PIPELINE_STATUS,
             "notes": _notes(L)}).lastrowid
        emails = [e.strip().lower() for e in os.getenv("WEBSITE_LEAD_NOTIFY", DEFAULT_NOTIFY).split(",") if e.strip()]
        uids = [r[0] for r in conn.execute(text("SELECT id FROM users WHERE LOWER(email) IN :e AND is_active = 1")
                                           .bindparams(bindparam("e", expanding=True)), {"e": emails or [""]}).all()]
    doc_id = None
    if body:
        try:
            from app.documents.routes import store_document_bytes
            doc_id = store_document_bytes("opportunity", opp_id, "1_request_for_quote", _clip(file.filename, 200), body,
                                          file.content_type or "application/octet-stream")
        except Exception as e:     # the lead is saved either way; say so in its notes
            with engine.begin() as conn:
                conn.execute(text("UPDATE opportunities SET notes = LEFT(CONCAT(notes, :x), 2000) WHERE id = :i"),
                             {"x": f"\n(The attached file {file.filename} could not be saved: {e})", "i": opp_id})
    from app.help.notify import notify
    who = company or name or L.get("email")
    notify(uids, "website.lead", f"New website quote request: {who}",
           "\n".join(x for x in [services and f"Services: {services}", L.get("email") and f"Email: {L.get('email')}",
                                  L.get("phone") and f"Phone: {L.get('phone')}", _clip(L.get("message"), 400)] if x),
           link=f"#/pipeline?q={_clip(company or name, 60)}", dedupe_key=f"website-lead:{opp_id}")
    record_audit({"email": "website"}, "pipeline.website_lead", "opportunity", str(opp_id), title,
                 {"customer_matched": bool(cid), "file": bool(doc_id), "notified": len(uids)})
    return {"ok": True, "id": opp_id}
