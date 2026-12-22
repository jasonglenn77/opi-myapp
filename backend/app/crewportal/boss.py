"""
Crew BOSS views in the crew portal (12/16, owner decisions), the switch that turns
them on for crews, and the staff preview ("View as crew boss / crew lead").

  Crew session, BOSS only (the company row), and only while the switch is on — a
  staff preview session sees them either way:
    GET /api/crew-portal/boss/pay     the company's crew pay, per job: its pay lines
                                      (date, amount), paid (QuickBooks bills to the
                                      company), left to pay, next payment, past due;
                                      company totals and the upcoming pay Fridays
    GET /api/crew-portal/boss/leads   per crew lead, per job: the daily forms done vs
                                      missing by day (last 2 weeks), photos / videos
                                      on their forms, their last Daily Update
  Staff (page.cashflow, whoever can open the Crews page):
    GET  /api/crew-portal/staff/settings
    PUT  /api/crew-portal/staff/settings  {"crews_see_pay_and_leads": bool}   audited
    POST /api/crew-portal/staff/preview   {"crew_id"} -> a 2-hour read-only crew
                                          session for that company (boss) or lead

Rules
  * The switch ("Crews can see pay & lead checklists", app_settings
    crew_portal.pay_and_leads, migration 0168) is OFF by default. While it's off a
    real crew session gets 403 here and the dashboard offers nothing new: the crew
    portal looks exactly as before.
  * Leads never see pay or other leads (403 always).
  * Pay is the Crews page's own data (crewpay/hub.dataset: the review's pay lines
    matched to QuickBooks bills), filtered to this company and summed the way the
    Crews tab sums it (crew-pay.js moneyOf / crewRows), so the numbers match it.
    Only the company's own lines and bills: never estimates, contract values,
    margins, OPI's other costs, customer invoices or another crew's pay.
  * Lead checklists use the PM's own form status code (forms/daily.forms_by_cell,
    the Work days calendar's form badges) on the PM's crew lines (pm/workdays).
"""
import json
from collections import defaultdict
from datetime import date, datetime, timedelta

from fastapi import Depends, HTTPException
from jose import jwt
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app.audit import record_audit
from app.auth import JWT_ALG, JWT_SECRET, require_capability
from app.crewauth.routes import PREVIEW_HOURS, get_crew_session, is_preview
from app.db import engine
from app.permissions import PAGE_CREW_PAY

from .routes import router, my_projects

SETTING = "crew_portal.pay_and_leads"
WINDOW_DAYS = 14                 # "recent 2 weeks" on the crew leads view
PAID_LIKE = ("paid", "early", "more", "covered")


def _x(sql, *names):
    return text(sql).bindparams(*[bindparam(n, expanding=True) for n in names])


def _today():
    from app.pm.lifecycle import today_local
    return today_local()


# ── the switch ──────────────────────────────────────────────────────────────
def crews_can_see():
    """The master switch. Any doubt (no table yet, no row) = OFF."""
    try:
        with engine.connect() as conn:
            v = conn.execute(text("SELECT svalue FROM app_settings WHERE skey = :k"), {"k": SETTING}).scalar()
    except Exception:  # noqa: BLE001 — not migrated yet: off
        return False
    return str(v or "").strip() == "1"


def _setting_row():
    try:
        with engine.connect() as conn:
            return conn.execute(text("SELECT svalue, updated_by, updated_at FROM app_settings WHERE skey = :k"),
                                {"k": SETTING}).mappings().first()
    except Exception:  # noqa: BLE001
        return None


def _is_boss(conn, sess):
    if sess.get("kind") != "crew" or sess.get("crew_id") is None:
        return False
    return bool(conn.execute(text("SELECT parent_id IS NULL FROM work_crews WHERE id = :c"),
                             {"c": int(sess["crew_id"])}).scalar())


def boss_views(sess, boss):
    """What the dashboard offers beyond the usual (None = nothing new). A real
    session only while the switch is on; a staff preview always (for a boss)."""
    if not boss:
        return None
    on = crews_can_see()
    if not (on or is_preview(sess)):
        return None
    return {"pay": True, "leads": True, "enabled": on}


def preview_info(sess):
    """For a staff preview session: who opened it and whether crews can see the new views."""
    if not is_preview(sess):
        return None
    return {"by": sess.get("preview_by"), "role": sess.get("role"), "crew": sess.get("crew_name"),
            "enabled": crews_can_see()}


def _boss_only(sess):
    if sess.get("kind") != "crew":
        raise HTTPException(status_code=403, detail="Crew portal only")
    with engine.connect() as conn:
        boss = _is_boss(conn, sess)
    if not boss:
        raise HTTPException(status_code=403, detail="Only the crew boss sees this")
    if not (crews_can_see() or is_preview(sess)):
        raise HTTPException(status_code=403, detail="This isn't turned on yet")
    return int(sess["crew_id"])


# ── pay (Crews page data, this company only) ────────────────────────────────
def _line_word(l, rem, past, k_now, shut):
    if l in rem:
        part = l["got"] > 0.004
        if l in past:
            return ("Past due" + (", part paid" if part else ""), "bad")
        if l["k"] == k_now:
            return ("Due this pay Friday" + (", part paid" if part else ""), "warn")
        return ("Part paid" if part else "Upcoming", "info")
    if l["state"] == "marked" or l["got"] > 0.004:
        return ("Paid", "good")
    if shut:
        return ("Closed out", "q")
    return ("Paid", "good")


def company_pay(cid):
    """The crew company's pay from the Crews page dataset (hub.dataset), summed as
    the Crews tab sums it (crew-pay.js moneyOf + crewRows: open projects)."""
    from app.crewpay import hub as H
    from app.crewpay import review as RV
    from app.crewpay import service as S
    data, _meta = H.dataset()
    with engine.connect() as conn:
        co, _ = S._crews(conn)
    name = (co.get(int(cid)) or {}).get("name")
    hub = data.get("hub") or {}
    P, J = hub.get("projects") or {}, data.get("jobs") or {}
    k_now = int(data["k_now"])
    anchor = date.fromisoformat(data["anchor"])

    def fri(k):
        return (anchor + timedelta(days=14 * int(k))).isoformat() if k is not None else None

    lines, pairs, bills = defaultdict(list), defaultdict(list), defaultdict(list)
    all_pairs = defaultdict(list)
    for l in data.get("lines") or []:
        if l["crew"] == name:
            lines[l["e"]].append(l)
    for p in data.get("pairs") or []:
        all_pairs[p["e"]].append(p)
        if p["crew"] == name:
            pairs[p["e"]].append(p)
    for b in data.get("bills") or []:
        if b["crew"] == name:
            bills[b["e"]].append(b)

    def on_job(e):
        # crewNames(p) on the Crews page: the project's crews + crews with pay lines or paid
        names = {c["name"] for c in (P.get(e) or {}).get("crews") or []}
        names |= {p["crew"] for p in all_pairs.get(e, []) if p["has_sched"] or p["paid"]}
        return name in names

    def money(e):
        j = J.get(e) or {}
        shut = bool(j.get("closed_out") or j.get("books_closed"))
        ls = sorted(lines.get(e, []), key=lambda l: (l["date"] or "9999", l["seq"] or 0, l["id"]))
        live = [] if shut else [l for l in ls if l["state"] != "marked"]
        rem = [l for l in live if RV.owes(l)]
        past = [l for l in rem if l["k"] is not None and l["k"] < k_now]
        fut = [l for l in rem if l["k"] is not None and l["k"] >= k_now]
        nk = min((l["k"] for l in fut), default=None)

        def owe(xs):
            return sum(max(0.0, l["amount"] - l["got"]) for l in xs)

        out = {"sched": sum(l["amount"] for l in ls), "paid": sum(p["paid"] for p in pairs.get(e, [])),
               "left": owe(rem), "n": len(rem), "past": len(past), "past_amt": owe(past),
               "next_k": nk, "next_amt": owe([l for l in fut if l["k"] == nk]) if nk is not None else 0.0}
        rows = []
        for l in ls:
            word, tone = _line_word(l, rem, past, k_now, shut)
            rows.append({"date": l["date"], "pay_friday": fri(l["k"]), "seq": l["seq"],
                         "amount": round(l["amount"], 2), "housing": round(l["housing"] or 0, 2),
                         "paid": round(min(l["got"], l["amount"]) if l["got"] else 0.0, 2),
                         "left": round(max(0.0, l["amount"] - l["got"]), 2) if l in rem else 0.0,
                         "state": word, "tone": tone,
                         # 12/16 (#61): a daily-rate line (rate x estimated days)
                         "rate": l.get("rate"), "days": l.get("days")})
        return out, rows, shut, fut

    def name_of(e):
        return (P.get(e) or {}).get("name") or (J.get(e) or {}).get("name") or e

    def state_of(e):
        st = (P.get(e) or {}).get("state") or (J.get(e) or {}).get("state")
        return {"active": "running", "upcoming": "not started", "finished": "finished"}.get(st, "in setup")

    open_e = [e for e in hub.get("open_ids") or [] if on_job(e)]
    # 12/16: jobs finished in the last 90 days (the Crews page's "recent" scope), for
    # the boss's own history: listed below, not in the totals (the Crews tab default)
    recent = [e for e, j in J.items() if e not in P and j.get("state") == "finished"
              and (pairs.get(e) and any(p["has_sched"] or p["paid"] for p in pairs[e]))]

    def job_out(e):
        m, rows, shut, fut = money(e)
        return m, fut, {
            "id": e, "name": name_of(e), "state": state_of(e),
            "start": (P.get(e) or J.get(e) or {}).get("start"), "end": (P.get(e) or J.get(e) or {}).get("end"),
            "closed": shut, "scheduled": round(m["sched"], 2), "paid": round(m["paid"], 2), "left": round(m["left"], 2),
            "payments_left": m["n"], "past_due": m["past"], "past_due_amount": round(m["past_amt"], 2),
            "next_date": fri(m["next_k"]), "next_amount": round(m["next_amt"], 2),
            "lines": rows,
            "payments": [{"date": b["date"], "amount": b["amount"], "kind": "Lodging" if b["kind"] == "housing" else "Labor"}
                         for b in sorted(bills.get(e, []), key=lambda b: b["date"] or "")],
        }

    jobs, tot, nks, upcoming = [], defaultdict(float), [], defaultdict(lambda: {"amount": 0.0, "jobs": set()})
    for e in open_e:
        m, fut, jo = job_out(e)
        jobs.append(jo)
        for k in ("sched", "paid", "left", "n", "past", "past_amt"):
            tot[k] += m[k]
        if m["next_k"] is not None:
            nks.append((m["next_k"], m["next_amt"]))
        for l in fut:
            u = upcoming[l["k"]]
            u["amount"] += max(0.0, l["amount"] - l["got"])
            u["jobs"].add(jo["name"])
    nk = min((k for k, _ in nks), default=None)
    jobs.sort(key=lambda j: (-j["left"], j["name"]))
    return {
        "asof": data.get("asof"), "company": name,
        "totals": {"jobs": len(jobs), "running": sum(1 for j in jobs if j["state"] == "running"),
                   "scheduled": round(tot["sched"], 2), "paid": round(tot["paid"], 2), "left": round(tot["left"], 2),
                   "payments_left": int(tot["n"]), "past_due": int(tot["past"]), "past_due_amount": round(tot["past_amt"], 2),
                   "next_date": fri(nk), "next_amount": round(sum(a for k, a in nks if k == nk), 2) if nk is not None else 0.0},
        "upcoming": [{"date": fri(k), "amount": round(u["amount"], 2), "jobs": sorted(u["jobs"])}
                     for k, u in sorted(upcoming.items()) if u["amount"] > 0.004],
        "jobs": jobs,
        "recent": sorted((job_out(e)[2] for e in recent), key=lambda j: j["end"] or "", reverse=True),
    }


@router.get("/boss/pay")
def boss_pay(sess=Depends(get_crew_session)):
    cid = _boss_only(sess)
    return {**company_pay(cid), "preview": preview_info(sess)}


# ── crew leads: forms done vs missing (the PM's rules) ──────────────────────
def _answers_docs(ans):
    """Document ids attached to a submission's answers ([{document_id}] or [ids])."""
    try:
        a = json.loads(ans) if isinstance(ans, (str, bytes)) else (ans or {})
    except ValueError:
        return []
    out = []
    for v in (a.values() if isinstance(a, dict) else []):
        if isinstance(v, list):
            for x in v:
                if isinstance(x, dict) and x.get("document_id") is not None:
                    out.append(int(x["document_id"]))
                elif isinstance(x, int):
                    out.append(x)
    return out


def _ctx(v):
    try:
        return json.loads(v) if isinstance(v, (str, bytes)) else (v or {})
    except ValueError:
        return {}


def company_leads(sess, today=None):
    from app.forms.daily import forms_by_cell, line_of, working_lines
    from app.pm.workdays import calendars
    today = today or _today()
    cid = int(sess["crew_id"])
    start = today - timedelta(days=WINDOW_DAYS - 1)
    s_iso, t_iso = start.isoformat(), today.isoformat()
    mp = my_projects(sess=sess)
    cand = [j for j in mp["active"] + mp["upcoming"] + mp["past"]
            if j["start_date"] and j["start_date"] <= t_iso
            and (not j["end_date"] or j["end_date"] >= (start - timedelta(days=7)).isoformat())]
    names = {j["qbo_id"]: j["name"] for j in cand}
    with engine.connect() as conn:
        leads = [dict(r) for r in conn.execute(text("""
            SELECT id, name, phone, COALESCE(is_active, 1) AS active FROM work_crews
            WHERE parent_id = :c ORDER BY sort_order, name"""), {"c": cid}).mappings()]
        eids = list(names)
        cals = calendars(conn, eids, today) if eids else {}
        subs = defaultdict(list)
        if eids:
            for r in conn.execute(_x("""
                SELECT id, project_qbo_id AS e, form_code, crew_context, crew_row_id, answers,
                       COALESCE(report_date, DATE(submitted_at)) AS d
                FROM form_submissions WHERE project_qbo_id IN :e""", "e"), {"e": eids}).mappings():
                subs[str(r["e"])].append(dict(r))
        doc_ids = {i for ss in subs.values() for s in ss if str(s["d"]) >= s_iso for i in _answers_docs(s["answers"])}
        kinds = {}
        if doc_ids:
            for i, ct in conn.execute(_x("SELECT id, content_type FROM documents WHERE id IN :i", "i"),
                                      {"i": list(doc_ids)}).all():
                ct = (ct or "").lower()
                kinds[int(i)] = "video" if ct.startswith("video/") else "photo" if ct.startswith("image/") else None
        media_job = {}
        if eids:
            for e, ph, vi in conn.execute(_x("""
                SELECT entity_id, SUM(content_type LIKE 'image/%%'), SUM(content_type LIKE 'video/%%')
                FROM documents WHERE entity_type = 'project' AND entity_id IN :e AND drive_removed_at IS NULL
                  AND DATE(COALESCE(drive_modified, created_at)) >= :s
                GROUP BY entity_id""", "e"), {"e": eids, "s": start}).all():
                media_job[str(e)] = {"photos": int(ph or 0), "videos": int(vi or 0)}
        fbc = {}
        for e in eids:
            cal = cals.get(e) or {}
            if any(l["company_id"] == cid for l in cal.get("lines") or []):
                fbc[e] = forms_by_cell(conn, e, cal, today)

    # who each submission belongs to: a crew line (Daily Update: forms/daily.line_of on
    # the lines working that day) or, for other forms, the lead who filed it
    by = {}            # (lead key, eid) -> bucket
    lead_keys = {l["id"]: l for l in leads}

    def bucket(key, e):
        b = by.get((key, e))
        if b is None:
            b = by[(key, e)] = {"id": e, "name": names.get(e) or e, "rows": set(), "days": {}, "last_daily": None,
                                "daily_n": 0, "photos": 0, "videos": 0, "forms_n": 0,
                                "media": media_job.get(e, {"photos": 0, "videos": 0})}
        return b

    for e in fbc:
        cal = cals.get(e) or {}
        mine = [l for l in cal.get("lines") or [] if l["company_id"] == cid]
        row_key = {l["row"]: (l["lead_id"] or 0) for l in mine}
        for l in mine:
            k = l["lead_id"] or 0
            b = bucket(k, e)
            b["rows"].add(l["row"])
            if not l["lead_id"]:
                b["slot"] = l.get("slot")
            for day, v in (fbc[e].get(str(l["row"])) or {}).items():
                if day < s_iso:
                    continue
                cur = b["days"].setdefault(day, {"day": day, "due": [], "filed": [], "missing": []})
                for f in ("due", "filed", "missing"):
                    cur[f] += [x for x in v[f] if x not in cur[f]]
        for s in subs.get(e, []):
            d = s["d"] if isinstance(s["d"], date) else date.fromisoformat(str(s["d"])[:10])
            k = None
            if s["form_code"] == "daily_update":
                wl = [l for l in working_lines(cal, d.isoformat())]
                l = line_of(s, wl) if wl else None
                if l is None and s.get("crew_row_id") is not None:
                    l = next((x for x in mine if x["row"] == int(s["crew_row_id"])), None)
                if l is not None and l["row"] in row_key:
                    k = row_key[l["row"]]
            if k is None:
                c = _ctx(s["crew_context"])
                if c.get("kind") == "crew" and c.get("crew_id") is not None and int(c["crew_id"]) in lead_keys:
                    k = int(c["crew_id"])
            if k is None or (k, e) not in by:
                continue
            b = by[(k, e)]
            if s["form_code"] == "daily_update":
                b["last_daily"] = max(b["last_daily"] or "", d.isoformat())
            if d >= start:
                b["forms_n"] += 1
                b["daily_n"] += s["form_code"] == "daily_update"
                for i in _answers_docs(s["answers"]):
                    if kinds.get(i) == "photo":
                        b["photos"] += 1
                    elif kinds.get(i) == "video":
                        b["videos"] += 1

    def job_rows(key):
        out = []
        for (k, e), b in by.items():
            if k != key:
                continue
            days = sorted(b["days"].values(), key=lambda x: x["day"], reverse=True)
            due = [x for x in days if x["due"] and x["day"] < t_iso]    # today counts once the day is over
            out.append({"id": e, "name": b["name"], "days": days, "work_days": len(due),
                        "complete_days": sum(1 for x in due if not x["missing"]),
                        "missing_days": sum(1 for x in due if x["missing"]),
                        "today": next((x for x in days if x["day"] == t_iso), None),
                        "last_daily": b["last_daily"], "daily_n": b["daily_n"], "forms_n": b["forms_n"],
                        "photos": b["photos"], "videos": b["videos"], "job_media": b["media"],
                        **({"slot": b.get("slot")} if key == 0 else {})})
        out.sort(key=lambda j: (-(j["missing_days"]), j["name"]))
        return out

    def summary(jobs):
        return {"n_jobs": len(jobs), "work_days": sum(j["work_days"] for j in jobs),
                "complete_days": sum(j["complete_days"] for j in jobs),
                "missing_days": sum(j["missing_days"] for j in jobs),
                "last_daily": max((j["last_daily"] for j in jobs if j["last_daily"]), default=None),
                "photos": sum(j["photos"] for j in jobs), "videos": sum(j["videos"] for j in jobs)}

    out = []
    for l in leads:
        js = job_rows(l["id"])
        if not l["active"] and not js:
            continue
        out.append({"id": l["id"], "name": l["name"], "phone": l["phone"], "jobs": js, **summary(js)})
    nolead = job_rows(0)
    out.sort(key=lambda x: (-x["missing_days"], -x["n_jobs"], x["name"] or ""))
    return {"today": t_iso, "window": {"start": s_iso, "end": t_iso, "days": WINDOW_DAYS},
            "company": sess.get("crew_name"), "leads": out,
            "no_lead": ({"name": "Lines with no lead named", "jobs": nolead, **summary(nolead)} if nolead else None)}


@router.get("/boss/leads")
def boss_leads(sess=Depends(get_crew_session)):
    _boss_only(sess)
    return {**company_leads(sess), "preview": preview_info(sess)}


# ── staff: the switch + previews ────────────────────────────────────────────
STAFF = require_capability(PAGE_CREW_PAY)


def _setting_out():
    r = _setting_row()
    return {"crews_see_pay_and_leads": bool(r and str(r["svalue"] or "").strip() == "1"),
            "updated_by": (r["updated_by"] if r else None),
            "updated_at": (str(r["updated_at"]) if r and r["updated_at"] else None)}


@router.get("/staff/settings")
def staff_settings(user=Depends(STAFF)):
    return _setting_out()


class SettingsIn(BaseModel):
    crews_see_pay_and_leads: bool


@router.put("/staff/settings")
def staff_settings_set(body: SettingsIn, user=Depends(STAFF)):
    before = crews_can_see()
    v = "1" if body.crews_see_pay_and_leads else "0"
    with engine.begin() as conn:
        conn.execute(text("""
            INSERT INTO app_settings (skey, svalue, updated_by) VALUES (:k, :v, :by)
            ON DUPLICATE KEY UPDATE svalue = VALUES(svalue), updated_by = VALUES(updated_by)"""),
            {"k": SETTING, "v": v, "by": user.get("email")})
    if before != body.crews_see_pay_and_leads:
        record_audit(user, "crew_portal.setting", "app_setting", SETTING, "Crews can see pay & lead checklists",
                     {"from": before, "to": body.crews_see_pay_and_leads})
    return _setting_out()


class PreviewIn(BaseModel):
    crew_id: int


@router.post("/staff/preview")
def staff_preview(body: PreviewIn, user=Depends(STAFF)):
    """A 2-hour read-only crew session for one crew company (as its boss) or one crew
    lead, for the staff member's own browser tab. Audited."""
    with engine.connect() as conn:
        row = conn.execute(text("""SELECT wc.id, wc.name, wc.parent_id, pc.name AS company
                                   FROM work_crews wc LEFT JOIN work_crews pc ON pc.id = wc.parent_id
                                   WHERE wc.id = :i"""), {"i": body.crew_id}).mappings().first()
    if not row:
        raise HTTPException(status_code=404, detail="Crew not found")
    role = "lead" if row["parent_id"] else "boss"
    tok = jwt.encode({"crew_session": True, "preview": True, "wc": int(row["id"]), "by": (user.get("email") or "").lower(),
                      "crew_role": role, "label": row["name"],
                      "exp": datetime.utcnow() + timedelta(hours=PREVIEW_HOURS)}, JWT_SECRET, algorithm=JWT_ALG)
    record_audit(user, "crew_portal.preview", "work_crew", row["id"], row["name"],
                 {"role": role, "company": row["company"] or row["name"], "switch_on": crews_can_see()})
    return {"session": tok, "crew": {"id": row["id"], "name": row["name"]}, "role": role, "label": row["name"],
            "company": row["company"] or row["name"], "hours": PREVIEW_HOURS, "enabled": crews_can_see()}
