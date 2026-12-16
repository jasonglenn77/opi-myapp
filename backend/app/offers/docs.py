"""Crew offer paperwork saved in the job's 7 Notes folder when an offer is
marked sent (2026-11-19 owner feedback):

  * "Payment Schedule - <job> - #<estimate>.xlsx", laid out like OPI's Drive
    Payment Schedule (Estimated Contract Payment Schedule: project, dates,
    contract / paid / remaining, then one row per payment with its send-invoice
    date and comment)
  * "Crew offer - <job> - #<estimate> - <crew>.eml", the email exactly as copied
    (HTML with the payment grid, plus a plain-text copy). Opens in Outlook and in
    the app's document viewer.
"""
import io
import re
from datetime import date, datetime
from email.message import EmailMessage

from sqlalchemy import text

from app.db import engine
from app.s3 import AWS_BUCKET, build_document_key, s3_client

FOLDER = "7_notes"


def _job_parts(name):
    """'6025 - Maersk - Hopedale, MA' -> ('6025', 'Maersk', 'Hopedale, MA')."""
    parts = [p.strip() for p in str(name or "").split(" - ")]
    num = parts[0] if parts and re.fullmatch(r"\d+", parts[0] or "") else ""
    rest = parts[1:] if num else parts
    return num, (rest[0] if rest else name or ""), (" - ".join(rest[1:]) if len(rest) > 1 else "")


def _d(v):
    if not v:
        return None
    if isinstance(v, (date, datetime)):
        return v if isinstance(v, date) else v.date()
    try:
        return date.fromisoformat(str(v)[:10])
    except ValueError:
        return None


def daily_basis(amount, housing, rate):
    """12/8 (owner, #45 follow-up): a daily-rate payment's basis, "3 days x $1,400"
    (+ housing). Days = the payment's labor / the rate, to the half day; "about N
    days" when it doesn't divide evenly. Same rule as billing.js dailyBasis."""
    r = float(rate or 0)
    if not r:
        return ""
    hz = float(housing or 0)
    d = (float(amount or 0) - hz) / r
    half = round(d * 2) / 2
    n = int(half) if float(half).is_integer() else half
    m = lambda v: f"${v:,.2f}".replace(".00", "")
    return (f"{'' if abs(d - half) < 0.01 else 'about '}{n} day{'' if half == 1 else 's'} \u00d7 {m(r)}"
            + (f" + {m(hz)} housing" if hz else ""))


def daily_est(amount, housing, rate):
    """'Est. $4,200 · 3 days × $1,400 (paid for days actually worked)'"""
    return f"Est. ${float(amount or 0):,.0f} \u00b7 {daily_basis(amount, housing, rate)} (paid for days actually worked)"


def line_daily(r):
    """12/16 (#61): a daily-rate pay line's basis, "10 days × $500 = $5,000", or ''."""
    if (r.get("pay_basis") or "") != "daily" or r.get("day_rate") is None or r.get("est_days") is None:
        return ""
    m = lambda v: f"${float(v):,.2f}".replace(".00", "")
    d = float(r["est_days"])
    n = int(d) if d.is_integer() else d
    return f"{n} est. day{'' if d == 1 else 's'} × {m(r['day_rate'])}/day = {m(float(r['day_rate']) * d)}"


def line_daily_note(r):
    """'Daily rate: 10 est. days × $500/day = $5,000 (an estimate, paid for days actually worked)'"""
    b = line_daily(r)
    return f"Daily rate: {b} (an estimate, paid for days actually worked)" if b else ""


def _daily_of(conn, entity_id, estimate_qbo_id):
    try:
        from app.billing.routes import _daily_rate_labor
        return _daily_rate_labor(conn, entity_id).get(str(estimate_qbo_id or ""))
    except Exception:  # noqa: BLE001
        return None


def _crew_filter(conn, crew_id):
    """12/11 (crew pay lines): a per-crew offer carries only that crew's lines.
    Returns a predicate on a line's crew id (company or lead), or None."""
    if not crew_id:
        return None
    from app.crewlines.service import crew_index
    idx = crew_index(conn)
    want = (idx.get(int(crew_id)) or {}).get("company_id") or int(crew_id)
    return lambda c: bool(c) and (idx.get(int(c)) or {}).get("company_id") == want


def schedule_data(conn, entity_id, estimate_qbo_id, plan_id=None, crew_id=None):
    proj = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :e"), {"e": entity_id}).scalar()
    mine = _crew_filter(conn, crew_id)
    if plan_id:
        # 12/8 (#46): a conditional offer on a pending change order: the plan's
        # tentative dates and payments (no crew pay schedule exists yet)
        from app.pending_plans import service as PCP
        p = PCP.plan(conn, plan_id)
        rows = PCP.schedule_rows(p) if p else []
        if mine:
            rows = [r for r in rows if mine(r.get("crew_id"))]
            for k, r in enumerate(rows, 1):
                r["seq"] = k
        return {"project": proj or entity_id, "doc": (p or {}).get("doc_number"),
                "labor": (round(sum(r["labor"] for r in rows), 2) if mine else
                          float((p or {}).get("contract_labor") or 0) or sum(r["amount"] for r in rows)),
                "housing": round(sum(r.get("housing") or 0 for r in rows), 2),
                "start": (p or {}).get("start_date") or "TBD", "end": (p or {}).get("end_date") or "TBD",
                "rows": rows, "paid": 0.0, "conditional": True,
                "daily": _daily_of(conn, entity_id, (p or {}).get("estimate_qbo_id"))}
    s = conn.execute(text("""SELECT id, estimate_doc_number, contract_labor, start_date, end_date, invoice_lead_days, lodging_included
                             FROM project_payment_schedules WHERE entity_id = :e AND estimate_qbo_id = :q"""),
                     {"e": entity_id, "q": estimate_qbo_id}).mappings().first()
    rows = []
    if s:
        rows = [dict(r) for r in conn.execute(text("""
            SELECT i.seq, i.pay_date, i.amount, i.housing, i.send_invoice_date, i.status, i.note,
                   COALESCE(i.crew_id, ps.crew_id) AS crew_id, i.pay_basis, i.day_rate, i.est_days
            FROM project_payment_installments i JOIN project_payment_schedules ps ON ps.id = i.schedule_id
            WHERE i.schedule_id = :s ORDER BY i.pay_date IS NULL, i.pay_date, i.seq, i.id"""), {"s": s["id"]}).mappings()]
        if mine:
            rows = [r for r in rows if mine(r["crew_id"])]
            for k, r in enumerate(rows, 1):
                r["seq"] = k
    lead = int((s or {}).get("invoice_lead_days") or 7)
    for r in rows:
        if not r["send_invoice_date"] and r["pay_date"]:
            r["send_invoice_date"] = _d(r["pay_date"]).fromordinal(_d(r["pay_date"]).toordinal() - lead)
    paid = sum(float(r["amount"] or 0) for r in rows if r["status"] == "paid")
    start, end = _estimate_dates(conn, entity_id, estimate_qbo_id)
    # 2026-12-04 (#32/#39): housing paid inside the payments, as typed on each payment
    from app.payments.routes import _itemize_housing
    _itemize_housing(rows)
    housing = round(sum(r["housing"] for r in rows), 2)
    return {"project": proj or entity_id, "doc": (s or {}).get("estimate_doc_number"),
            "labor": (round(sum(r["labor"] for r in rows), 2) if mine else float((s or {}).get("contract_labor") or 0)),
            "housing": housing, "start": start or "TBD",
            "end": end or "TBD", "rows": rows, "paid": paid, "daily": _daily_of(conn, entity_id, estimate_qbo_id)}


def _estimate_dates(conn, entity_id, estimate_qbo_id):
    """2026-12-03 (#21): the offer's start / end are the estimate's own package
    dates (a change order's, not the project's); an undated package -> TBD
    (None here). Same window as the crew pay schedule."""
    try:
        from app.billing.routes import _est_windows
        from app.invoices.routes import _project_ctx
        s, e = _est_windows(conn, entity_id, _project_ctx(conn, entity_id) or {}, strict=True)(estimate_qbo_id)
        return s, e
    except Exception:
        return None, None


def schedule_xlsx(sd):
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    wb = Workbook()
    ws = wb.active
    ws.title = "Payment Schedule"
    blue = PatternFill("solid", fgColor="A9C4EB")
    thin = Side(style="thin", color="BFBFBF")
    box = Border(left=thin, right=thin, top=thin, bottom=thin)
    bold = Font(bold=True)
    center = Alignment(horizontal="center", vertical="center")
    num, name, _loc = _job_parts(sd["project"])
    ws.merge_cells("A1:F1")
    ws["A1"] = "Estimated Contract Payment Schedule"
    ws["A1"].font, ws["A1"].fill, ws["A1"].alignment = bold, blue, center
    money = '"$"#,##0.00'
    left = [("Project Name", name), ("Project Number", int(num) if num else ""),
            ("Project Start Date", sd["start"]), ("Estimated End Date", sd["end"])]
    hz = float(sd.get("housing") or 0) > 0
    value = sd["labor"] + (sd.get("housing") or 0)
    right = ([("Labor", sd["labor"]), ("Housing", sd["housing"]), ("Contract Value", value)] if hz
             else [("Contract Value", value)]) + [("Paid to Date", sd["paid"]), ("Remaining Value", value - sd["paid"])]
    for i, (k, v) in enumerate(left, start=2):
        ws.cell(i, 1, k)
        c = ws.cell(i, 2, v)
        c.alignment = center
        if isinstance(v, date):
            c.number_format = "m/d/yyyy"
        elif isinstance(v, int):
            c.number_format = "#,##0"
    for i, (k, v) in enumerate(right, start=2):
        ws.cell(i, 5, k)
        ws.cell(i, 6, round(v, 2)).number_format = money
    if sd["doc"]:
        ws.cell(6, 1, "Estimate")
        ws.cell(6, 2, f"#{sd['doc']}").alignment = center
    hr = 7                        # header row (facts in rows 2-6)
    if hz:
        heads = ["Payment Number", "Payment Date", "Labor", "Housing", "Payment Amount", "Send Invoice Date", "Comments"]
        money_cols, date_cols = (3, 4, 5), (2, 6)
    else:
        heads = ["Payment Number", "Payment Date", "Payment Amount", "Send Invoice Date", "Comments", ""]
        money_cols, date_cols = (3,), (2, 4)
    for j, h in enumerate(heads, start=1):
        c = ws.cell(hr, j, h)
        c.font, c.fill, c.alignment, c.border = bold, blue, center, box
    dr = sd.get("daily")
    for i, r in enumerate(sd["rows"], start=hr + 1):
        amt = round(float(r["amount"] or 0), 2)
        # 12/8: a daily-rate payment is an estimate: say its basis beside the amount
        # 12/16 (#61): a daily-rate pay line says its own rate x days
        own = line_daily_note(r)
        note = " \u00b7 ".join(x for x in [own or (("Est. " + daily_basis(amt, r.get("housing"), dr["rate"])
                                             + " (paid for days actually worked)") if dr else ""), r["note"] or ""] if x)
        vals = ([i - hr, _d(r["pay_date"]), r.get("labor", amt), r.get("housing", 0.0), amt, _d(r["send_invoice_date"]), note] if hz
                else [i - hr, _d(r["pay_date"]), amt, _d(r["send_invoice_date"]), note, ""])
        for j, v in enumerate(vals, start=1):
            c = ws.cell(i, j, v)
            c.alignment, c.border = center, box
            if j in date_cols and v:
                c.number_format = "m/d/yyyy"
            if j in money_cols:
                c.number_format = money
    end = hr + 1 + len(sd["rows"])
    ws.cell(end, 2, "Total").font = bold
    sums = ([sum(float(r.get("labor", 0)) for r in sd["rows"]), sum(float(r.get("housing", 0)) for r in sd["rows"])] if hz else [])         + [sum(float(r["amount"] or 0) for r in sd["rows"])]
    for k, v in enumerate(sums):
        t = ws.cell(end, 3 + k, round(v, 2))
        t.number_format, t.font = money, bold
    for col, w in zip("ABCDEFG", (20, 18, 16, 16, 18, 20, 26) if hz else (20, 18, 18, 20, 26, 14)):
        ws.column_dimensions[col].width = w
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def offer_eml(subject, html_body, text_body, to=None, sender=None):
    m = EmailMessage()
    m["Subject"] = subject
    if to:
        m["To"] = to
    if sender:
        m["From"] = sender
    else:
        m["X-Unsent"] = "1"       # Outlook opens it as a draft ready to send
    m.set_content(text_body or "")
    if html_body:
        m.add_alternative(f"<!doctype html><html><body>{html_body}</body></html>", subtype="html")
    return bytes(m)


def _safe(s):
    return re.sub(r'[\\/:*?"<>|]+', "-", str(s or "")).strip()[:120]


def _put(conn, entity_id, filename, body, ctype, user_id):
    key = build_document_key("project", str(entity_id), FOLDER, filename)
    s3_client.put_object(Bucket=AWS_BUCKET, Key=key, Body=body, ContentType=ctype)
    return conn.execute(text("""
        INSERT INTO documents (entity_type, entity_id, folder, s3_bucket, s3_key, original_filename, content_type,
                               size_bytes, uploaded_by_user_id)
        VALUES ('project', :i, :f, :b, :k, :fn, :ct, :sz, :u)"""),
        {"i": str(entity_id), "f": FOLDER, "b": AWS_BUCKET, "k": key, "fn": filename, "ct": ctype,
         "sz": len(body), "u": user_id}).lastrowid


def save_offer_docs(entity_id, estimate_qbo_id, crew_name, script_html, script_text, user_id, to=None, subject=None,
                    plan_id=None, crew_id=None):
    """Save the payment schedule (.xlsx) and the offer email (.eml) in 7 Notes.
    Returns [{id, filename}] (empty when S3 isn't reachable: the offer stands)."""
    with engine.begin() as conn:
        sd = schedule_data(conn, entity_id, estimate_qbo_id, plan_id=plan_id, crew_id=crew_id)
        num, name, _loc = _job_parts(sd["project"])
        job = _safe(f"{num} {name}".strip())
        est = f"#{sd['doc']}" if sd["doc"] else ""
        stamp = date.today().isoformat()
        out = []
        x = schedule_xlsx(sd)
        fn = _safe(f"{'Tentative ' if sd.get('conditional') else ''}Payment Schedule - {job} {est} - {stamp}") + ".xlsx"
        out.append({"id": _put(conn, entity_id, fn, x,
                               "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", user_id),
                    "filename": fn})
        if script_html or script_text:
            subject = (subject or "").strip() or f"Job offer: {sd['project']}{' ' + est if est else ''}"
            e = offer_eml(subject, script_html, script_text, to=(to or "").strip() or None)
            kind = ("Conditional crew offer" if sd.get("conditional")       # 12/8 #46 pending change order
                    else "Revised crew offer" if subject.lower().startswith("revised") else "Crew offer")   # 12/8 Change offer
            fn = _safe(f"{kind} - {job} {est} - {crew_name or 'crew'} - {stamp}") + ".eml"
            out.append({"id": _put(conn, entity_id, fn, e, "message/rfc822", user_id), "filename": fn})
    return out


def save_offer_email(entity_id, estimate_qbo_id, crew_name, script_html, script_text, user_id, to=None, subject=None):
    """12/7: a copy of an offer email sent (again) from the office's email, in 7 Notes."""
    if not (script_html or script_text):
        return []
    with engine.begin() as conn:
        proj = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :e"), {"e": entity_id}).scalar()
        doc = None
        if estimate_qbo_id:
            doc = conn.execute(text("""SELECT estimate_doc_number FROM project_payment_schedules
                                       WHERE entity_id = :e AND estimate_qbo_id = :q"""),
                               {"e": entity_id, "q": estimate_qbo_id}).scalar()
        num, name, _loc = _job_parts(proj or entity_id)
        job = _safe(f"{num} {name}".strip())
        est = f"#{doc}" if doc else ""
        subject = (subject or "").strip() or f"Job offer: {proj or entity_id}{' ' + est if est else ''}"
        e = offer_eml(subject, script_html, script_text, to=(to or "").strip() or None)
        fn = _safe(f"Crew offer - {job} {est} - {crew_name or 'crew'} - {date.today().isoformat()}") + ".eml"
        return [{"id": _put(conn, entity_id, fn, e, "message/rfc822", user_id), "filename": fn}]
