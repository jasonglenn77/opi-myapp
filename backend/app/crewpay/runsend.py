"""
Send an approved pay run to the execs (2026-12-30, Julie).

  GET  /api/crew-payments/run-send/people        who it can go to (they can see crew pay)
  POST /api/crew-payments/run-send               {date, to, note, seen}: message + kept copy
  GET  /api/crew-payments/run-send/file?date&fmt the list as it stands now (xlsx | pdf)
  GET  /api/crew-payments/run-send/{id}/file?fmt the list as it was sent

A pay run can go out once every payment that day is approved or on hold. It goes as an
in-app message with the totals; the rows are kept as sent, and the Excel and PDF are made
from those rows, so a later approval, hold or payment never changes what they received.
Only people who can open crew pay can receive one. The files open for them and for the
people in the conversation. No email yet: the app has no mailbox.
"""
import json
from datetime import date
from html import escape
from io import BytesIO
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy import text

from app.audit import record_audit
from app.auth import get_current_user
from app.db import engine
from app.messages.routes import NAME, STAFF, _new_thread, _post, my_name
from app.permissions import PAGE_CREW_PAY, has_capability, load_capabilities

router = APIRouter(prefix="/api/crew-payments/run-send", tags=["crew-payments"])
KEEP = ("id", "entity_id", "job", "pm", "crew", "estimate", "amount", "labor", "housing", "got", "left", "note")
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def _require(user):
    if not has_capability(user, PAGE_CREW_PAY):
        raise HTTPException(403, "Insufficient permissions")


def money(v):
    return f"${v:,.2f}"


def day(d):
    d = date.fromisoformat(str(d)[:10])
    return f"{d:%A, %b} {d.day}, {d.year}"


def live_rows(on):
    """That payday's payments right now: the same rows and approvals as the Pay runs tab."""
    from . import hub as H
    data, _ = H.dataset()
    out = []
    for r in H.with_approvals([r for r in data.get("runs") or [] if r["date"] == on]):
        a = r["approval"]
        out.append({**{k: r.get(k) for k in KEEP}, "decision": a["decision"] if a else None,
                    "why": a["note"] if a else None, "by": a["by"] if a else None})
    return out


def to_pay(r):
    """What's left to pay on it (part of it may be paid already)."""
    return round(float(r["left"] if r.get("left") is not None else r["amount"]), 2)


def split(rows):
    return [r for r in rows if r["decision"] == "approved"], [r for r in rows if r["decision"] == "hold"]


def total(rows):
    return round(sum(to_pay(r) for r in rows), 2)


def by_crew(rows):
    t = {}
    for r in rows:
        t[r["crew"]] = round(t.get(r["crew"], 0) + to_pay(r), 2)
    return sorted(t.items())


# ------------------------------------------------------------------ files
HEAD = ("Crew", "Job", "Estimate", "Labor", "Housing", "Already paid", "To pay")


def xlsx(on, rows, stamp, note=None):
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill
    from app.reports.financials import _clean
    ok, held = split(rows)
    undecided = [r for r in rows if not r["decision"]]
    wb = Workbook()
    ws = wb.active
    ws.title = "Pay run"
    ws.append([f"Crew pay run: {day(on)}"])
    ws["A1"].font = Font(bold=True, size=14)
    ws.append([_clean(stamp)])
    if note:
        ws.append([_clean(f"Note: {note}")])
    bold, fill = Font(bold=True), PatternFill("solid", fgColor="1F3A5F")
    for title, group in (("Approved", ok), ("On hold: do not pay", held), ("Not decided yet", undecided)):
        if not group:
            continue
        ws.append([])
        ws.append([title])
        ws.cell(ws.max_row, 1).font = Font(bold=True, size=12)
        ws.append([*HEAD, "Reason" if group is held else "Note"])
        for c in ws[ws.max_row]:
            c.font, c.fill = Font(bold=True, color="FFFFFF"), fill
        first = ws.max_row + 1
        for r in group:
            ws.append([_clean(r["crew"]), _clean(r["job"]), _clean(r["estimate"] or ""), r["labor"], r["housing"] or 0, r["got"] or 0,
                       to_pay(r), _clean((r["why"] if group is held else r["note"]) or "")])
        last = ws.max_row
        # plain numbers, not formulas: phone and email previews show a formula blank
        ws.append(["Total", None, None, *[round(sum(float(r[k] or 0) for r in group), 2) for k in ("labor", "housing", "got")], total(group)])
        for c in ws[ws.max_row]:
            c.font = bold
        for row in ws.iter_rows(min_row=first, max_row=last + 1, min_col=4, max_col=7):
            for c in row:
                c.number_format = "$#,##0.00"
    for col, w in zip("ABCDEFGH", (28, 46, 11, 13, 13, 13, 13, 40)):
        ws.column_dimensions[col].width = w
    ws.page_setup.orientation, ws.page_setup.fitToWidth, ws.page_setup.fitToHeight = "landscape", 1, 0
    ws.sheet_properties.pageSetUpPr.fitToPage = True
    out = BytesIO()
    wb.save(out)
    return out.getvalue()


def pdf(on, rows, stamp, note=None):
    from xhtml2pdf import pisa
    ok, held = split(rows)
    undecided = [r for r in rows if not r["decision"]]
    h = [f"""<html><head><style>@page {{ size: letter landscape; margin: 1.4cm; }}
      body {{ font-family: Helvetica; font-size: 9pt; color: #0f172a; }} h1 {{ font-size: 15pt; margin: 0 0 2pt 0; }}
      h2 {{ font-size: 11pt; margin: 12pt 0 3pt 0; }} .m {{ color: #64748b; }}
      th {{ background-color: #1f3a5f; color: #ffffff; text-align: left; padding: 3pt; }}
      td {{ padding: 3pt; border-bottom: 0.5pt solid #cbd5e1; vertical-align: top; }} .n {{ text-align: right; }}</style></head><body>
      <h1>Crew pay run: {escape(day(on))}</h1><div class="m">{escape(stamp)}</div>"""]
    if note:
        h.append(f"<div>Note: {escape(note)}</div>")
    for title, group in (("Approved", ok), ("On hold: do not pay", held), ("Not decided yet", undecided)):
        if not group:
            continue
        h.append(f"<h2>{title}: {len(group)} payment{'' if len(group) == 1 else 's'}, {money(total(group))}</h2>"
                 '<table repeat="1"><tr><th width="19%">Crew</th><th width="34%">Job</th><th width="8%">Estimate</th><th width="10%" class="n">Labor</th>'
                 '<th width="9%" class="n">Housing</th><th width="10%" class="n">Already paid</th><th width="10%" class="n">To pay</th></tr>')
        for r in group:
            why = (r["why"] if group is held else r["note"]) or ""
            h.append(f'<tr><td>{escape(r["crew"] or "")}</td><td>{escape(r["job"] or "")}{f"<br/><i>{escape(why)}</i>" if why else ""}</td><td>{escape(str(r["estimate"] or ""))}</td>'
                     f'<td class="n">{money(r["labor"] or 0)}</td><td class="n">{money(r["housing"] or 0)}</td><td class="n">{money(r["got"] or 0)}</td><td class="n"><b>{money(to_pay(r))}</b></td></tr>')
        h.append("</table>")
    out = BytesIO()
    if pisa.CreatePDF(src="".join(h) + "</body></html>", dest=out, encoding="utf-8").err:
        raise HTTPException(500, "Couldn't make the PDF")
    return out.getvalue()


def _file(on, rows, stamp, fmt, note=None):
    if fmt not in ("xlsx", "pdf"):
        raise HTTPException(400, "fmt must be xlsx or pdf")
    body = (xlsx if fmt == "xlsx" else pdf)(on, rows, stamp, note)
    return Response(body, media_type=XLSX if fmt == "xlsx" else "application/pdf",
                    headers={"Content-Disposition": f'attachment; filename="Pay run {on}.{fmt}"'})


# ------------------------------------------------------------------ what was sent
def _signature(rows):
    return {(int(r["id"]), round(float(r["amount"]), 2), r["decision"]) for r in rows}


def sends(runs):
    """Newest send per payday on the Pay runs tab, and whether the list moved since.
    A payment that's gone from the page was paid or moved: that isn't a change to it."""
    dates = sorted({r["date"] for r in runs})
    if not dates:
        return {}
    with engine.connect() as conn:
        got = conn.execute(text("""SELECT id, pay_date, `rows`, approved, recipients, thread_id, sent_by_name, created_at
                                   FROM crew_pay_run_sends WHERE pay_date BETWEEN :a AND :b ORDER BY id"""),
                           {"a": dates[0], "b": dates[-1]}).mappings().all()
    out = {}
    for s in got:
        d = str(s["pay_date"])
        now = _signature([{**r, "decision": (r.get("approval") or {}).get("decision")} for r in runs if r["date"] == d])
        out[d] = {"id": s["id"], "to": [p["name"] for p in json.loads(s["recipients"])], "by": s["sent_by_name"],
                  "at": s["created_at"].isoformat() + "Z", "approved": float(s["approved"]),
                  "changed": bool(now - _signature(json.loads(s["rows"])))}
    return out


def on_thread(conn, tid):
    """The pay runs sent in a conversation, for the message view."""
    return [{"id": r[0], "date": str(r[1])} for r in conn.execute(
        text("SELECT id, pay_date FROM crew_pay_run_sends WHERE thread_id = :t ORDER BY id"), {"t": tid})]


# ------------------------------------------------------------------ routes
def _people(conn, me):
    rows = conn.execute(text(f"""SELECT u.id, u.role AS rk, {NAME} AS name, COALESCE(r.label, u.role) AS role
                                 FROM users u LEFT JOIN roles r ON r.name = u.role
                                 WHERE {STAFF} AND u.id <> :me ORDER BY name"""), {"me": me}).mappings().all()
    return [{"id": r["id"], "name": r["name"], "role": r["role"]} for r in rows
            if PAGE_CREW_PAY in load_capabilities(r["id"], (r["rk"] or "").lower())]


@router.get("/people")
def people(user=Depends(get_current_user)):
    _require(user)
    with engine.connect() as conn:
        who = _people(conn, user["id"])
        last = conn.execute(text("SELECT recipients FROM crew_pay_run_sends WHERE sent_by = :u ORDER BY id DESC LIMIT 1"),
                            {"u": user["id"]}).scalar()
    ids = {p["id"] for p in who}
    return {"people": who, "last": [p["id"] for p in json.loads(last or "[]") if p["id"] in ids]}


@router.get("/file")
def file_now(date: str, fmt: str = "xlsx", user=Depends(get_current_user)):
    _require(user)
    rows = live_rows(date)
    if not rows:
        raise HTTPException(404, "No crew payments left to pay on that date")
    from datetime import datetime
    from .review import TZ
    n = datetime.now(TZ)
    return _file(date, rows, f"Downloaded {n:%b} {n.day}, {n.year}", fmt)


class SendIn(BaseModel):
    date: str
    to: List[int]
    note: Optional[str] = None
    seen: float                      # the approved total on their screen


@router.post("")
def send(req: SendIn, user=Depends(get_current_user)):
    _require(user)
    rows = live_rows(req.date)
    ok, held = split(rows)
    if not ok:
        raise HTTPException(400, "Nothing is approved on that payday.")
    if len(ok) + len(held) != len(rows):
        raise HTTPException(400, "Approve or hold every payment on that payday first.")
    if abs(total(ok) - req.seen) > 0.005:
        raise HTTPException(409, f"The approved total is now {money(total(ok))}. Close this, check the list and send again.")
    note = (req.note or "").strip()[:1000] or None
    with engine.begin() as conn:
        names = {p["id"]: p["name"] for p in _people(conn, user["id"])}
        to = sorted(set(req.to))
        if not to:
            raise HTTPException(400, "Choose who it's for.")
        if set(to) - set(names):
            raise HTTPException(400, "Someone on the list can't open crew pay any more. Take them off and send again.")
        crews = by_crew(ok)
        lines = [f"{c}: {money(v)}" for c, v in crews[:60]] + ([f"and {len(crews) - 60} more crews"] if len(crews) > 60 else [])
        body = (f"Crew pay run for {day(req.date)}\n{len(ok)} payment{'' if len(ok) == 1 else 's'} approved, {money(total(ok))}\n\n" + "\n".join(lines)
                + (f"\n\nOn hold, not to be paid: {len(held)}, {money(total(held))}" if held else "")
                + (f"\n\n{note}" if note else ""))
        me = user["id"]
        tid = _new_thread(conn, me, f"Pay run {day(req.date)}: {money(total(ok))}", to)
        _post(conn, tid, me, body)
        sid = conn.execute(text("""INSERT INTO crew_pay_run_sends (pay_date, `rows`, approved, held, note, recipients, thread_id, sent_by, sent_by_name)
                                   VALUES (:d, :r, :a, :h, :n, :p, :t, :u, :nm)"""),
                           {"d": req.date, "r": json.dumps(rows, default=str), "a": total(ok), "h": total(held), "n": note,
                            "p": json.dumps([{"id": i, "name": names[i]} for i in to]), "t": tid, "u": me, "nm": my_name(conn, me)}).lastrowid
    record_audit(user, "crew_payment.run_sent", "crew_pay_run_send", sid, req.date,
                 {"to": [names[i] for i in to], "approved": total(ok), "payments": len(ok), "held": len(held), "thread": tid})
    return {"id": sid, "thread_id": tid, "sent_to": [names[i] for i in to]}


@router.get("/{sid}/file")
def file_sent(sid: int, fmt: str = "xlsx", user=Depends(get_current_user)):
    with engine.connect() as conn:
        s = conn.execute(text("SELECT * FROM crew_pay_run_sends WHERE id = :i"), {"i": sid}).mappings().first()
        inside = s and conn.execute(text("SELECT 1 FROM staff_message_people WHERE thread_id = :t AND user_id = :u"),
                                    {"t": s["thread_id"], "u": user["id"]}).first()
    if not inside:
        _require(user)
    if not s:
        raise HTTPException(404, "Not found")
    from .review import TZ
    from datetime import timezone
    at = s["created_at"].replace(tzinfo=timezone.utc).astimezone(TZ)
    return _file(str(s["pay_date"]), json.loads(s["rows"]), f"As sent by {s['sent_by_name']} on {at:%b} {at.day}, {at.year}", fmt, s["note"])
