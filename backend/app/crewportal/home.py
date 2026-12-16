"""
Crew portal dashboard + job view (12/6 redesign of #/field).

  GET  /api/crew-portal/dashboard          crew token: everything the home screen needs
  GET  /api/crew-portal/job/{eid}          crew token (or a PM user token, pmview): one job
  GET  /api/crew-portal/job/{eid}/day/{iso}?row=   one work day of one crew line: status,
                                           the PM's note, forms filed (View), forms missed
                                           (Fill it in now, back-dated via forms/submit)
  GET  /api/crew-portal/submission/{id}    one filed form, read-only (crew-scoped)
  POST /api/crew-portal/offers/{id}/respond  crew BOSS token: accept / decline a work offer

Scope (hard rules, enforced here, never in the browser):
  * a crew only ever sees jobs from crew_project_ids (the assignment chain);
  * crew LINES (work days, Daily Updates) are filtered to the crew's own: a boss
    (passcode on the company row) sees the company's lines, a lead only lines
    where they are the lead. Other companies on the same job are never named;
  * pay and offers are BOSS only and come from the boss's company alone
    (pay schedules whose crew resolves to that company; 'sheet_covered'
    schedules repeat another schedule's payments, so they're left out);
  * no contract value, customer invoices, OPI costs or margins anywhere.

"Today" is America/Chicago (app.pm.lifecycle.today_local).

Forms: the status engine rows (forms.routes.form_status_rows) give one-time and
as-needed forms; the Daily Update is one per CREW LINE per day (forms/daily.py),
so it is listed once per of the crew's own lines working today. Other recurring
forms are one per job (any crew can file it). A form the PM switched off for
today (skipped date / excluded weekday) shows as "off today", never as due.
"""
from collections import defaultdict
from datetime import date, timedelta
from typing import Optional

from fastapi import Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app.audit import record_audit
from app.crewauth.routes import get_crew_session, get_user_or_crew, require_crew_project
from app.db import engine
from app.permissions import PAGE_PM_PORTAL, has_capability

from .routes import router, my_projects, PAST_STATUSES


def _boss_views(sess, boss):
    from .boss import boss_views
    return boss_views(sess, boss)


def _preview_info(sess):
    from .boss import preview_info
    return preview_info(sess)

WORKING = ("planned", "worked", "extra", "unconfirmed", "assumed")
RECURRING = ("daily", "every_other_day", "weekly")
PAY_COLS = 6


def _today():
    from app.pm.lifecycle import today_local
    return today_local()


def _x(sql, *names):
    return text(sql).bindparams(*[bindparam(n, expanding=True) for n in names])


def _is_boss(conn, sess):
    if sess.get("kind") != "crew" or sess.get("crew_id") is None:
        return False
    return bool(conn.execute(text("SELECT parent_id IS NULL FROM work_crews WHERE id = :c"),
                             {"c": int(sess["crew_id"])}).scalar())


def _mine(lines, sess, boss):
    """The crew's own lines from a pm.workdays calendar (user/pmview: all)."""
    if sess.get("kind") != "crew":
        return list(lines)
    cid = int(sess["crew_id"])
    if boss:
        return [l for l in lines if l.get("company_id") == cid]
    return [l for l in lines if l.get("lead_id") == cid]


def _line_label(l, boss, user):
    # A lead only sees their own line; a boss sees their own company's lines,
    # so the lead name (or "Crew <slot>") tells them apart.
    if user:
        sub = l.get("lead") or (f"Crew {l['slot']}" if l.get("slot") else None)
        return f"{l.get('company') or 'Crew'}{' · ' + sub if sub else ''}"
    return l.get("lead") or (f"Crew {l['slot']}" if l.get("slot") else (l.get("company") or "Your crew"))


def _listed_status(conn, eid):
    """The job's status as the crew's job LISTS sort it (routes.my_projects: the
    latest-starting line's stored status). 12/7: a job can sit under "Finished
    jobs" there (its last dated line is completed) while the derived status
    (_latest_status) still says in progress because an undated line is open;
    the job view then showed its forms as late. Either one finished = finished."""
    return (conn.execute(text("""
        SELECT psi.status FROM projects p
        JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
        JOIN project_schedule_items psi ON psi.project_id = p.id
        WHERE qc.qbo_id = :e
        ORDER BY psi.start_date IS NULL, psi.start_date DESC, psi.sort_order DESC, psi.id DESC
        LIMIT 1"""), {"e": str(eid)}).scalar() or "").lower()


def _finished_forms(forms):
    """A finished job's forms: nothing is due or late any more. Each form says
    how many were filed (View opens them); not-required forms stay as they are."""
    out = []
    for f in forms:
        if f.get("state") == "not_required":
            out.append(f)
        elif f.get("per_line"):
            continue          # the per-line "today" rows mean nothing on a finished job
        else:
            out.append({**f, "state": "closed", "overdue_days": 0})
    if any(f.get("code") == "daily_update" for f in forms) and not any(
            f.get("code") == "daily_update" for f in out):
        d = next(f for f in forms if f.get("code") == "daily_update")
        out.append({**d, "per_line": False, "row": None, "line": None, "state": "closed", "overdue_days": 0})
    return out


def _local(at):
    """A stored (UTC) timestamp in OPI's time (America/Chicago), naive."""
    if not at:
        return None
    from datetime import timezone
    from app.pm.lifecycle import TZ
    return at.replace(tzinfo=timezone.utc).astimezone(TZ).replace(tzinfo=None)


def _who(ctx):
    """Who filed a form, for the crew's eyes (never another company's name)."""
    if not isinstance(ctx, dict):
        return None
    if ctx.get("kind") == "user":
        return (ctx.get("user") or "OPI office") + " (for the crew)"
    return ctx.get("label") or ctx.get("crew_name")


def _pms(conn, eids):
    out = defaultdict(list)
    if not eids:
        return out
    for r in conn.execute(_x("""
        SELECT qc.qbo_id AS e, m.id, TRIM(CONCAT(COALESCE(m.first_name,''),' ',COALESCE(m.last_name,''))) AS name,
               m.phone, m.email, MAX(spm.is_primary) AS prim
        FROM qbo_customers qc JOIN projects p ON p.qbo_customer_id = qc.id
        JOIN project_schedule_items psi ON psi.project_id = p.id
        JOIN project_schedule_item_project_managers spm ON spm.schedule_item_id = psi.id AND spm.unassigned_at IS NULL
        JOIN project_managers m ON m.id = spm.project_manager_id
        WHERE qc.qbo_id IN :e
        GROUP BY qc.qbo_id, m.id, m.first_name, m.last_name, m.phone, m.email
        ORDER BY prim DESC, m.last_name""", "e"), {"e": list(eids)}).mappings():
        out[str(r["e"])].append({"name": r["name"], "phone": r["phone"] or None, "email": r["email"] or None})
    return out


def _site(conn, eid, name):
    """Site city: the PM's kickoff 'address' answer, else the quote's city/state,
    else the "<quote#> - <customer> - <City, ST>" project name."""
    v = conn.execute(text("""SELECT value FROM project_kickoff_responses
                             WHERE entity_id = :e AND field_key = 'address' AND COALESCE(value,'') <> ''
                             ORDER BY updated_at DESC LIMIT 1"""), {"e": str(eid)}).scalar()
    if v:
        return str(v).strip()
    try:
        r = conn.execute(text("""SELECT e.project_city, e.project_state FROM opportunities o
                                 JOIN estimates e ON e.id = o.app_estimate_id
                                 WHERE o.project_qbo_id = :e ORDER BY o.id DESC LIMIT 1"""),
                         {"e": str(eid)}).mappings().first()
    except Exception:  # noqa: BLE001 — optional source
        r = None
    if r and (r["project_city"] or r["project_state"]):
        return ", ".join(x for x in (r["project_city"], r["project_state"]) if x)
    parts = [p.strip() for p in (name or "").split(" - ")]
    return parts[-1] if len(parts) >= 3 and "," in parts[-1] else None


def _today_subs(conn, eid, day):
    return [dict(r) for r in conn.execute(text("""
        SELECT id, form_code, crew_context, crew_row_id, status, red_flag
        FROM form_submissions
        WHERE project_qbo_id = :p AND COALESCE(report_date, DATE(submitted_at)) = :d"""),
        {"p": str(eid), "d": day}).mappings()]


ENGINE_STATE = {"done_today": "done", "done": "done", "due_today": "due", "due": "due",
                "overdue": "late", "upcoming": "later", "pending": "later",
                "as_needed": "as_needed", "not_required": "not_required"}


def _job_forms(conn, eid, cal, mine_today, today, boss, user):
    """Forms for one job today, crew-scoped. One row per form, except the Daily
    Update: one row per of the crew's lines working today."""
    from app.forms.routes import form_status_rows
    from app.forms.daily import daily_by_line, working_lines
    rows, _pstatus, _win = form_status_rows(conn, str(eid))
    subs = _today_subs(conn, eid, today)
    all_today = working_lines(cal, today.isoformat())
    daily = daily_by_line([s for s in subs if s["form_code"] == "daily_update"], all_today)
    out = []
    for r in rows:
        code, cad = r["form_code"], r["cadence"]
        off = (cad in RECURRING and (today.weekday() in (r.get("exclude_weekdays") or [])
                                     or today.isoformat() in (r.get("skipped_dates") or [])))
        base = {"code": code, "title": r["title"], "cadence": cad, "required": r["required"],
                "count": r["submissions_count"], "overdue_days": r["overdue_days"] or 0,
                "engine": r["status"], "off": bool(off)}
        if code == "daily_update" and r["required"] and mine_today:
            for l in mine_today:
                done = bool(daily.get(l["row"]))
                out.append({**base, "per_line": True, "row": l["row"], "line": _line_label(l, boss, user),
                            "state": "done" if done else ("off" if off else "due")})
            continue
        st = ENGINE_STATE.get(r["status"], "later")
        if cad in RECURRING and off and st in ("due", "late"):
            st = "off"
        if cad in RECURRING and code != "daily_update" and any(s["form_code"] == code for s in subs):
            st = "done"
        out.append({**base, "per_line": code == "daily_update", "state": st})
    return out


def _company_schedules(conn, cid, eid=None):
    """Pay schedules of a crew company (schedule crew = the company or one of its
    leads), without the 'sheet_covered' copies."""
    # 12/11 (crew pay lines): a schedule is the crew's when any of its lines is
    # (a line's crew = its own crew, else the estimate's)
    return conn.execute(text(f"""
        SELECT s.id, s.entity_id, s.estimate_doc_number, qc.display_name AS job
        FROM project_payment_schedules s
        LEFT JOIN qbo_customers qc ON qc.qbo_id = s.entity_id
        WHERE COALESCE(s.source, 'app') <> 'sheet_covered'
          AND EXISTS (SELECT 1 FROM project_payment_installments i
                      JOIN work_crews wc ON wc.id = COALESCE(i.crew_id, s.crew_id)
                      WHERE i.schedule_id = s.id AND (wc.id = :c OR wc.parent_id = :c))
          {' AND s.entity_id = :e' if eid else ''}
    """), {"c": int(cid), **({"e": str(eid)} if eid else {})}).mappings().all()


def _installments(conn, sched_ids, cid=None):
    """The schedules' lines; with cid, only the lines paying that crew company."""
    if not sched_ids:
        return []
    return conn.execute(_x(f"""
        SELECT i.id, i.schedule_id, i.seq, i.pay_date, i.amount, i.housing, i.status
        FROM project_payment_installments i JOIN project_payment_schedules s ON s.id = i.schedule_id
        LEFT JOIN work_crews wc ON wc.id = COALESCE(i.crew_id, s.crew_id)
        WHERE i.schedule_id IN :s {"AND (wc.id = :c OR wc.parent_id = :c)" if cid else ""}
        ORDER BY i.pay_date IS NULL, i.pay_date, i.seq, i.id""", "s"),
        {"s": list(sched_ids), **({"c": int(cid)} if cid else {})}).mappings().all()


def _f(v):
    return round(float(v or 0), 2)


# ── dashboard ───────────────────────────────────────────────────────────────
@router.get("/dashboard")
def crew_dashboard(sess=Depends(get_crew_session)):
    from app.pm.workdays import calendars
    today = _today()
    mp = my_projects(sess=sess)
    with engine.connect() as conn:
        boss = _is_boss(conn, sess)
        live = mp["active"] + mp["upcoming"]
        eids = [j["qbo_id"] for j in live]
        cals = calendars(conn, eids, today) if eids else {}
        pms = _pms(conn, eids)
        jobs = []
        for j in live:
            e = j["qbo_id"]
            cal = cals.get(e) or {}
            mine = _mine(cal.get("lines") or [], sess, boss)
            cells = cal.get("cells") or {}
            ranges = sorted(({"s": str(l["start"]), "e": str(l["end"]), "line": _line_label(l, boss, False)}
                             for l in mine), key=lambda r: r["s"])
            mine_today = [l for l in mine if (cells.get(l["row"], {}).get(today.isoformat()) or {}).get("state") in WORKING]
            on_site = any(l["start"] <= today <= l["end"] for l in mine)
            starts = [l["start"] for l in mine if l["start"] > today]
            worked = sum(1 for l in mine for iso, c in (cells.get(l["row"]) or {}).items()
                         if c["state"] in ("worked", "extra", "assumed") and iso[:7] == today.isoformat()[:7])
            week0 = today - timedelta(days=today.weekday())
            week = sum(1 for l in mine for iso, c in (cells.get(l["row"]) or {}).items()
                       if c["planned"] and week0.isoformat() <= iso <= (week0 + timedelta(days=6)).isoformat())
            job = {"id": e, "name": j["name"], "status": j["status"],
                   "bucket": "active" if j in mp["active"] else "upcoming",
                   "start": min((r["s"] for r in ranges), default=j["start_date"]),
                   "end": max((r["e"] for r in ranges), default=j["end_date"]),
                   "ranges": ranges, "on_site": on_site, "work_day": bool(mine_today),
                   "next_start": str(min(starts)) if starts else None,
                   "lines": len(mine), "pm": (pms.get(e) or [None])[0],
                   "site": _site(conn, e, j["name"]), "worked_month": worked, "planned_week": week,
                   "forms": []}
            if on_site or j["status"] == "in_progress":
                try:
                    job["forms"] = _job_forms(conn, e, cal, mine_today, today, boss, False)
                except Exception as exc:  # noqa: BLE001 — one job's forms never sink the page
                    job["forms_error"] = str(exc)[:200]
            jobs.append(job)

        pay = offers = None
        _daily_cache = {}
        if boss:
            cid = int(sess["crew_id"])
            sch = _company_schedules(conn, cid)
            names = {s["id"]: (s["entity_id"], s["job"]) for s in sch}
            by_date, ytd = defaultdict(lambda: {"amt": 0.0, "jobs": set()}), 0.0
            for i in _installments(conn, list(names), cid):
                d = i["pay_date"]
                if i["status"] == "paid":
                    if d and d.year == today.year:
                        ytd += float(i["amount"] or 0)
                elif d and d >= today:
                    b = by_date[d]
                    b["amt"] += float(i["amount"] or 0)
                    b["jobs"].add(names[i["schedule_id"]][1] or names[i["schedule_id"]][0])
            nxt = [{"date": str(d), "amount": _f(b["amt"]), "jobs": sorted(x for x in b["jobs"] if x)}
                   for d, b in sorted(by_date.items()) if b["amt"] > 0][:PAY_COLS]
            pay = {"upcoming": nxt, "paid_ytd": _f(ytd), "year": today.year}
            offers = [{"id": r["id"], "job_id": r["entity_id"], "job": r["job"],
                       "amount": _f(r["labor_amount"]), "scope": r["scope"], "status": r["status"],
                       "sent_at": str(r["sent_at"]) if r["sent_at"] else None,
                       # 12/7 (owner): the offer email itself, readable in the portal
                       "email_html": r["script_html"], "email_text": r["script_text"],
                       "schedule": None if (r["script_html"] or r["script_text"]) else _offer_schedule(conn, r),
                       # 12/8 (owner): a revised offer (after "Change offer") says so; a
                       # daily-rate offer shows the rate, not a total (#45)
                       "revised": bool(r["replaces_offer_id"]),
                       "daily": _offer_daily(conn, r, _daily_cache),
                       # 12/8 (#46): an offer on a change order the customer hasn't
                       # approved yet; "co_declined" = withdrawn because they didn't
                       "conditional": ({"doc": r["cond_doc"]} if r["conditional_plan_id"] else None)}
                      for r in conn.execute(text("""
                          SELECT o.id, o.entity_id, o.labor_amount, o.scope, o.sent_at, o.pay_basis, o.day_rate, o.est_days,
                                 CASE WHEN o.status = 'withdrawn' THEN 'co_declined' ELSE o.status END AS status,
                                 o.estimate_qbo_id, o.conditional_plan_id, p.doc_number AS cond_doc,
                                 o.script_html, o.script_text, o.replaces_offer_id, qc.display_name AS job
                          FROM work_offers o JOIN work_crews wc ON wc.id = o.crew_id
                          LEFT JOIN qbo_customers qc ON qc.qbo_id = o.entity_id
                          LEFT JOIN pending_co_plans p ON p.id = o.conditional_plan_id
                          WHERE (o.crew_id = :c OR wc.parent_id = :c)
                            AND (o.status IN ('sent', 'crew_accepted')
                                 OR (o.status = 'withdrawn' AND p.status = 'dropped' AND (o.response_note LIKE '%the customer didn''t approve%' OR o.response_note LIKE '%removed in QuickBooks%')
                                     AND p.dropped_at >= NOW() - INTERVAL 21 DAY))
                          ORDER BY o.sent_at DESC, o.id DESC"""), {"c": cid}).mappings()]

    undated = [j for j in jobs if not j["ranges"]]
    return {"today": today.isoformat(), "role": "boss" if boss else "lead",
            "crew": mp["crew"], "label": sess.get("label"),
            "jobs": jobs, "undated": len(undated),
            "past": [{"id": p["qbo_id"], "name": p["name"], "start": p["start_date"], "end": p["end_date"]}
                     for p in mp["past"]],
            "pay": pay, "offers": offers,
            # 12/16: the boss's pay + crew leads views (boss.py): None while the switch is
            # off (the portal looks as before); a staff preview session sees them anyway
            "views": _boss_views(sess, boss), "preview": _preview_info(sess)}



def _offer_daily(conn, r, cache):
    """{rate, days} when the offer's estimate is a daily-rate one (#45, 12/8), else None.
    No total: the crew is paid for the days actually worked.
    12/16 (#61): an offer sent at a daily rate (daily-rate pay lines) names its own."""
    if (r.get("pay_basis") or "") == "daily" and r.get("day_rate"):
        return {"rate": float(r["day_rate"]), "days": float(r["est_days"]) if r.get("est_days") is not None else None}
    e = r["entity_id"]
    if e not in cache:
        try:
            from app.billing.routes import _daily_rate_labor
            cache[e] = _daily_rate_labor(conn, e)
        except Exception:  # noqa: BLE001 — optional: the offer still shows
            cache[e] = {}
    d = cache[e].get(str(r["estimate_qbo_id"] or ""))
    return {"rate": d["rate"], "days": d["days"]} if d else None


def _offer_schedule(conn, r):
    """An offer recorded before its email was kept: the payment schedule it went
    out with (dates and amounts), so the boss still sees what was offered."""
    if not r["estimate_qbo_id"]:
        return None
    try:
        from app.offers.docs import schedule_data
        sd = schedule_data(conn, r["entity_id"], r["estimate_qbo_id"], plan_id=r.get("conditional_plan_id"))
    except Exception:  # noqa: BLE001 — the offer still shows without it
        return None
    from app.offers.docs import daily_est, line_daily_note
    dr = sd.get("daily")
    return {"start": str(sd["start"]), "end": str(sd["end"]), "doc": sd["doc"],
            "rows": [{"pay_date": str(x["pay_date"]) if x["pay_date"] else None, "amount": _f(x["amount"]),
                      "send_invoice": str(x["send_invoice_date"]) if x["send_invoice_date"] else None,
                      # 12/8 (owner): a daily-rate payment is an estimate with its basis
                      "basis": line_daily_note(x) or (daily_est(x["amount"], x.get("housing"), dr["rate"]) if dr else None),
                      "note": x["note"]} for x in sd["rows"]]}

# ── one job ────────────────────────────────────────────────────────────────
@router.get("/job/{eid}")
def crew_job(eid: str, sess=Depends(get_user_or_crew)):
    from app.pm.workdays import calendars, REASON_LABEL
    from app.projects.routes import _latest_status
    user = sess.get("kind") == "user"
    if user and not has_capability(sess["user"], PAGE_PM_PORTAL):
        raise HTTPException(status_code=403, detail="Insufficient permissions")
    today = _today()
    with engine.connect() as conn:
        row = conn.execute(text("SELECT qbo_id, display_name FROM qbo_customers WHERE qbo_id = :e"),
                           {"e": eid}).mappings().first()
        if not row:
            raise HTTPException(status_code=404, detail="Project not found")
        require_crew_project(conn, sess, eid)
        boss = _is_boss(conn, sess)
        status = (_latest_status(conn, eid) or "").lower()
        finished = status in PAST_STATUSES or _listed_status(conn, eid) in PAST_STATUSES
        cal = calendars(conn, [eid], today).get(eid) or {}
        try:
            from app.forms.daily import forms_by_cell
            fbc = forms_by_cell(conn, eid, cal, today)
        except Exception:  # noqa: BLE001 — the badges are extra; never sink the job
            fbc = {}
        mine = _mine(cal.get("lines") or [], sess, boss)
        cells = cal.get("cells") or {}
        mine_today = [l for l in mine if (cells.get(l["row"], {}).get(today.isoformat()) or {}).get("state") in WORKING]
        lines = []
        for l in mine:
            days = {}
            lf = fbc.get(str(l["row"])) or {}
            for iso, c in (cells.get(l["row"]) or {}).items():
                days[iso] = {"st": c["state"], **({"why": REASON_LABEL.get(c["reason"], c["reason"])}
                                                  if c["state"] == "not_worked" and c.get("reason") else {})}
                if c.get("note"):
                    days[iso]["note"] = 1          # the text comes with the day panel
                f = lf.get(iso)
                if f:
                    days[iso]["f"] = [len(f["filed"]), len(f["missing"])]
            t = l.get("totals") or {}
            lines.append({"row": l["row"], "label": _line_label(l, boss, user), "start": str(l["start"]),
                          "end": str(l["end"]), "days": days,
                          "totals": {"planned": t.get("planned", 0), "worked": t.get("worked", 0) + t.get("assumed", 0),
                                     "left": t.get("left", 0), "not_worked": t.get("not_worked", 0)}})
        try:
            forms = _job_forms(conn, eid, cal, mine_today, today, boss, user)
        except Exception as exc:  # noqa: BLE001
            forms, forms_err = [], str(exc)[:200]
        else:
            forms_err = None
        if finished:
            forms = _finished_forms(forms)
        pms = _pms(conn, [eid]).get(eid) or []
        win = conn.execute(text("""
            SELECT MIN(psi.start_date) s, MAX(psi.end_date) e FROM projects p
            JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
            JOIN project_schedule_items psi ON psi.project_id = p.id
            WHERE qc.qbo_id = :e AND COALESCE(psi.status, '') <> 'canceled'"""), {"e": eid}).mappings().first() or {}
        pay = None
        if boss:
            sch = _company_schedules(conn, int(sess["crew_id"]), eid)
            rows = [{"date": str(i["pay_date"]) if i["pay_date"] else None, "amount": _f(i["amount"]),
                     "housing": _f(i["housing"]) if i["housing"] else 0, "paid": i["status"] == "paid"}
                    for i in _installments(conn, [s["id"] for s in sch], int(sess["crew_id"]))]
            pay = {"rows": rows, "total": _f(sum(r["amount"] for r in rows)),
                   "paid": _f(sum(r["amount"] for r in rows if r["paid"]))}
        site = _site(conn, eid, row["display_name"])
    s = min((l["start"] for l in lines), default=str(win["s"]) if win.get("s") else None)
    e = max((l["end"] for l in lines), default=str(win["e"]) if win.get("e") else None)
    return {"today": today.isoformat(), "id": str(row["qbo_id"]), "name": row["display_name"],
            "site": site, "status": status, "read_only": finished,
            "start": s, "end": e, "pms": pms, "role": "user" if user else ("boss" if boss else "lead"),
            "on_site": any(l["start"] <= today.isoformat() <= l["end"] for l in lines),
            "work_day": bool(mine_today), "lines": lines, "forms": forms, "forms_error": forms_err,
            "pay": pay}


# ── one work day (12/7) ─────────────────────────────────────────────────────
def _job_start(conn, eid):
    return conn.execute(text("""
        SELECT MIN(psi.start_date) FROM projects p
        JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
        JOIN project_schedule_items psi ON psi.project_id = p.id
        WHERE qc.qbo_id = :e"""), {"e": str(eid)}).scalar()


@router.get("/job/{eid}/day/{day}")
def crew_job_day(eid: str, day: str, row: Optional[int] = None, sess=Depends(get_user_or_crew)):
    """One day of one of the crew's lines: the PM's status + note, the forms filed
    that day (the Daily Update of THIS line, every other form on the job), and the
    required forms still missing. can_fill: a past or today work day on a job that
    isn't finished, from the job's first day on (forms/submit takes report_date)."""
    from app.pm.workdays import calendars, REASON_LABEL
    from app.projects.routes import _latest_status
    from app.forms.daily import forms_by_cell, working_lines, line_of
    from app.forms.routes import _load_templates
    user = sess.get("kind") == "user"
    if user and not has_capability(sess["user"], PAGE_PM_PORTAL):
        raise HTTPException(status_code=403, detail="Insufficient permissions")
    try:
        d = date.fromisoformat(day[:10])
    except ValueError:
        raise HTTPException(status_code=400, detail="day as YYYY-MM-DD")
    today = _today()
    with engine.connect() as conn:
        require_crew_project(conn, sess, eid)
        boss = _is_boss(conn, sess)
        finished = ((_latest_status(conn, eid) or "").lower() in PAST_STATUSES
                    or _listed_status(conn, eid) in PAST_STATUSES)
        cal = calendars(conn, [eid], today).get(eid) or {}
        mine = _mine(cal.get("lines") or [], sess, boss)
        if not mine:
            raise HTTPException(status_code=404, detail="No crew line of yours on this job")
        l = next((x for x in mine if x["row"] == row), None) if row is not None else None
        if l is None:
            on = [x for x in mine if ((cal.get("cells") or {}).get(x["row"], {}).get(d.isoformat()) or {}).get("state")]
            l = (on or mine)[0]
        c = ((cal.get("cells") or {}).get(l["row"], {}).get(d.isoformat())) or {}
        subs = [dict(r) for r in conn.execute(text("""
            SELECT id, form_code, crew_context, crew_row_id, submitted_at, report_date, red_flag
            FROM form_submissions
            WHERE project_qbo_id = :p AND COALESCE(report_date, DATE(submitted_at)) = :d
            ORDER BY submitted_at, id"""), {"p": str(eid), "d": d}).mappings()]
        titles = {t["code"]: t["title"] for t in _load_templates(conn)}
        miss = (forms_by_cell(conn, eid, cal, today).get(str(l["row"])) or {}).get(d.isoformat()) or {}
        start = _job_start(conn, eid)
    lines_that_day = working_lines(cal, d.isoformat())
    filed = []
    for s in subs:
        if s["form_code"] == "daily_update":
            ln = line_of(s, lines_that_day)
            if not ln or ln["row"] != l["row"]:
                continue      # another crew line's Daily Update: not this crew's to see
        ctx = s["crew_context"]
        try:
            import json
            ctx = json.loads(ctx) if isinstance(ctx, (str, bytes)) else ctx
        except ValueError:
            ctx = None
        at = _local(s["submitted_at"])
        filed.append({"id": s["id"], "code": s["form_code"], "title": titles.get(s["form_code"], s["form_code"]),
                      "who": _who(ctx), "at": str(at) if at else None,
                      "late": bool(at and at.date() > d), "red_flag": bool(s["red_flag"])})
    by_title = {v: k for k, v in titles.items()}
    missing = [{"code": by_title.get(t, t), "title": t} for t in (miss.get("missing") or [])]
    can_fill = (not finished and d <= today and (start is None or d >= start) and bool(missing))
    return {"day": d.isoformat(), "today": today.isoformat(), "row": l["row"],
            "line": _line_label(l, boss, user) if len(mine) > 1 or user else None,
            "state": c.get("state"), "why": REASON_LABEL.get(c.get("reason"), c.get("reason")) if c.get("reason") else None,
            "note": c.get("note"), "filed": filed, "missing": missing,
            "can_fill": can_fill, "finished": finished}


@router.get("/submission/{sub_id}")
def crew_submission(sub_id: int, sess=Depends(get_user_or_crew)):
    """One filed form, read-only. A crew sees forms on its own jobs; a Daily
    Update only when it's one of the crew's own lines (or the crew filed it)."""
    import json
    from app.pm.workdays import calendars
    from app.forms.daily import working_lines, line_of
    from app.forms.routes import _load_templates
    user = sess.get("kind") == "user"
    if user and not has_capability(sess["user"], PAGE_PM_PORTAL):
        raise HTTPException(status_code=403, detail="Insufficient permissions")
    with engine.connect() as conn:
        r = conn.execute(text("""
            SELECT id, project_qbo_id, form_code, crew_context, crew_row_id, answers, submitted_at,
                   report_date, red_flag, red_flag_reason
            FROM form_submissions WHERE id = :i"""), {"i": sub_id}).mappings().first()
        if not r:
            raise HTTPException(status_code=404, detail="Form not found")
        eid = str(r["project_qbo_id"])
        require_crew_project(conn, sess, eid)
        ctx = r["crew_context"]
        try:
            ctx = json.loads(ctx) if isinstance(ctx, (str, bytes)) else ctx
        except ValueError:
            ctx = None
        if r["form_code"] == "daily_update" and not user:
            own = isinstance(ctx, dict) and ctx.get("kind") == "crew" and ctx.get("crew_id") == sess.get("crew_id")
            if not own:
                boss = _is_boss(conn, sess)
                d = r["report_date"] or (r["submitted_at"].date() if r["submitted_at"] else _today())
                cal = calendars(conn, [eid], _today()).get(eid) or {}
                mine = {x["row"] for x in _mine(cal.get("lines") or [], sess, boss)}
                ln = line_of(dict(r), working_lines(cal, d.isoformat()))
                if not ln or ln["row"] not in mine:
                    raise HTTPException(status_code=403, detail="That Daily Update is another crew's")
        title = next((t["title"] for t in _load_templates(conn) if t["code"] == r["form_code"]), r["form_code"])
    ans = r["answers"]
    try:
        ans = json.loads(ans) if isinstance(ans, (str, bytes)) else (ans or {})
    except ValueError:
        ans = {}
    at = _local(r["submitted_at"])
    rd = r["report_date"]
    return {"id": r["id"], "project_qbo_id": eid, "code": r["form_code"], "title": title,
            "answers": ans, "who": _who(ctx), "at": str(at) if at else None,
            "report_date": str(rd) if rd else None, "late": bool(at and rd and at.date() > rd),
            "red_flag": bool(r["red_flag"]), "red_flag_reason": r["red_flag_reason"]}


# ── offers (boss) ───────────────────────────────────────────────────────────
class OfferAnswer(BaseModel):
    status: str                 # accepted | declined
    note: Optional[str] = None


@router.post("/offers/{offer_id}/respond")
def crew_offer_respond(offer_id: int, body: OfferAnswer, sess=Depends(get_crew_session)):
    """A crew boss accepts or declines an offer sent to their company.
    12/6 (owner): an acceptance waits for the office ('crew_accepted'); the
    office approves it in Project Setup, and only then does the crew go on the
    job's schedule. The sender and the office get a bell either way."""
    if body.status not in ("accepted", "declined"):
        raise HTTPException(status_code=400, detail="status must be accepted or declined")
    with engine.begin() as conn:
        if not _is_boss(conn, sess):
            raise HTTPException(status_code=403, detail="Only the crew boss can answer offers")
        cid = int(sess["crew_id"])
        o = conn.execute(text("""
            SELECT o.id, o.entity_id, o.status, o.estimate_qbo_id, o.created_by_user_id, qc.display_name AS job
            FROM work_offers o JOIN work_crews wc ON wc.id = o.crew_id
            LEFT JOIN qbo_customers qc ON qc.qbo_id = o.entity_id
            WHERE o.id = :id AND (o.crew_id = :c OR wc.parent_id = :c)"""),
            {"id": offer_id, "c": cid}).mappings().first()
        if not o:
            raise HTTPException(status_code=404, detail="Offer not found")
        if o["status"] != "sent":
            raise HTTPException(status_code=400, detail="This offer was already answered or withdrawn")
        who = sess.get("label") or sess.get("crew_name") or "the crew boss"
        note = f"{'Accepted' if body.status == 'accepted' else 'Declined'} in the crew portal by {who}"
        if (body.note or "").strip():
            note += f": {body.note.strip()}"
        new_status = "crew_accepted" if body.status == "accepted" else "declined"
        conn.execute(text("""UPDATE work_offers SET status = :s, responded_at = NOW(),
                             responded_by_user_id = NULL, response_note = :n,
                             accepted_via = :v WHERE id = :id"""),
                     {"s": new_status, "n": note[:1000], "v": "portal" if body.status == "accepted" else None, "id": offer_id})
    record_audit({"id": None, "email": f"crew:{who}"}, f"crew_offer.{body.status}", "work_offer",
                 offer_id, o["job"], {"crew_id": cid, "entity_id": o["entity_id"]})
    out = {"ok": True, "status": new_status}
    try:
        from app.help.notify import notify, users_with_capability
        to = set(users_with_capability("page.assignment"))
        if o["created_by_user_id"]:
            to.add(int(o["created_by_user_id"]))
        crew = sess.get("crew_name") or "A crew"
        title = (f"{crew} accepted the offer on {o['job'] or o['entity_id']}: approve it" if body.status == "accepted"
                 else f"{crew} declined the offer on {o['job'] or o['entity_id']}")
        notify(to, "crew.offer", title,
               body=note + ("\nApprove it in Project Setup → Schedules to put the crew on the job." if body.status == "accepted" else ""),
               link=f"#/setup?job={o['entity_id']}&step=crew_schedule", subject=str(o["entity_id"]),
               dedupe_key=f"crew.offer:{offer_id}:{body.status}")
    except Exception:  # noqa: BLE001 — a missed bell never undoes the answer
        pass
    return out
