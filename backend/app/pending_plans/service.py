"""Plans for PENDING change orders (12/8, owner #46, Ashley + Shanna).

A change order the customer hasn't approved yet (a QuickBooks estimate still
Pending, or an app change order sent but not approved) can be PLANNED: tentative
dates, a crew company and a crew pay schedule, kept on the change order itself
(pending_co_plans). A crew offer can go out on the plan; it is CONDITIONAL
(work_offers.conditional_plan_id) and says the work depends on the customer
approving the change order.

Isolation (by construction): a plan lives only in pending_co_plans. The Cash Flow
forecast, Pay Dates, Contractor Payments, Schedules / Schedule2 and crew
availability read project_payment_schedules / project_schedule_items, which a
plan never writes while it is pending, and the job-level offer readers skip
conditional offers. A plan never counts toward a Setup step, readiness or
re-review while pending.

sync(eid) (idempotent; called when Setup / Billing / the plans list load and by
the change watch):
  * approved in QuickBooks (Accepted / Converted / Closed) -> PROMOTE: the
    tentative dates become the change order's own date range (its own package,
    through Setup's save path), the crew becomes its crew, the rows become its
    crew pay schedule, the conditional offer becomes an ordinary offer (accepted
    + approved -> the crew is assigned), and Setup re-reviews with
    "Planned while pending: confirm the dates and schedules".
  * rejected (QuickBooks or the Change Orders tab), the estimate deleted, or the
    app change order deleted -> DROP: the plan is set aside, the conditional
    offer is withdrawn (the crew portal says the customer didn't approve the
    change order) and the office gets a bell.
"""
import json
from datetime import date, datetime, timedelta

from sqlalchemy import text

from app.db import engine

APPROVED_QBO = ("Accepted", "Converted", "Closed")
OPEN_OFFER = ("sent", "crew_accepted", "accepted")


def _iso(v):
    if v is None:
        return None
    return v.isoformat()[:10] if hasattr(v, "isoformat") else str(v)[:10]


def _d(v):
    if not v:
        return None
    if isinstance(v, date):
        return v
    try:
        return date.fromisoformat(str(v)[:10])
    except ValueError:
        return None


def co_label(p):
    """'change order #8231' (QBO number), else the app CO's own label."""
    if p.get("doc_number"):
        return f"change order #{p['doc_number']}"
    return "the change order"


def offer_key(p):
    """work_offers.estimate_qbo_id for a plan's conditional offer: the QBO estimate,
    or 'co:<id>' for an app change order not in QuickBooks yet (never NULL: a NULL
    estimate means a whole-project offer to the other offer code)."""
    return str(p["estimate_qbo_id"]) if p.get("estimate_qbo_id") else f"co:{p['co_id']}"


# ── reads ─────────────────────────────────────────────────────────────────────

def _rows(p):
    r = p.get("rows_json")
    if isinstance(r, (bytes, bytearray)):
        r = r.decode()
    if isinstance(r, str):
        try:
            r = json.loads(r)
        except ValueError:
            r = []
    return r or []


def plans(conn, eid, statuses=("planned",)):
    st = list(statuses)
    rows = conn.execute(text(f"""
        SELECT p.*, wc.name AS crew_name, wc.boss_name
        FROM pending_co_plans p LEFT JOIN work_crews wc ON wc.id = p.crew_id
        WHERE p.entity_id = :e AND p.status IN ({", ".join(f"'{s}'" for s in st)})
        ORDER BY p.id"""), {"e": str(eid)}).mappings().all()
    out = []
    for r in rows:
        d = dict(r)
        d["rows"] = _rows(d)
        out.append(d)
    return out


def plan(conn, plan_id):
    r = conn.execute(text("""SELECT p.*, wc.name AS crew_name FROM pending_co_plans p
                             LEFT JOIN work_crews wc ON wc.id = p.crew_id WHERE p.id = :i"""),
                     {"i": plan_id}).mappings().first()
    if not r:
        return None
    d = dict(r)
    d["rows"] = _rows(d)
    return d


def _items(conn, eid):
    from app.change_orders.routes import _build
    items, _ = _build(conn, str(eid))
    return items


def _match(p, by_est, by_co):
    it = by_est.get(str(p["estimate_qbo_id"])) if p.get("estimate_qbo_id") else None
    if not it and p.get("co_id"):
        it = by_co.get(p["co_id"])
    return it


def schedule_rows(p):
    """The plan's payments in the shape the offer / Payment Schedule use."""
    lead = int(p.get("invoice_lead_days") or 7)
    out = []
    for k, r in enumerate(sorted(p["rows"], key=lambda x: (x.get("pay_date") or "9999", x.get("seq") or 0)), 1):
        pd = _d(r.get("pay_date"))
        sid = _d(r.get("send_invoice_date")) or (pd - timedelta(days=lead) if pd else None)
        amt = round(float(r.get("amount") or 0), 2)
        hz = round(float(r.get("housing") or 0), 2)
        # 12/11: a row can name its own crew (several crews on one change order)
        out.append({"seq": k, "pay_date": pd, "amount": amt, "housing": hz, "labor": round(amt - hz, 2),
                    "send_invoice_date": sid, "status": "pending", "note": r.get("note") or "",
                    "crew_id": r.get("crew_id") or p.get("crew_id"), "schedule_item_id": r.get("schedule_item_id"),
                    # 12/16 (#61): a daily-rate row keeps its rate and days
                    "pay_basis": "daily" if r.get("pay_basis") == "daily" else None,
                    "day_rate": r.get("day_rate") if r.get("pay_basis") == "daily" else None,
                    "est_days": r.get("est_days") if r.get("pay_basis") == "daily" else None})
    return out


def _offers_by_plan(conn, plan_ids):
    if not plan_ids:
        return {}
    out = {}
    for r in conn.execute(text(f"""
        SELECT o.id, o.conditional_plan_id, o.status, o.sent_at, o.responded_at, o.response_note, o.labor_amount,
               o.approved_at, wc.name AS crew_name
        FROM work_offers o LEFT JOIN work_crews wc ON wc.id = o.crew_id
        WHERE o.conditional_plan_id IN ({", ".join(str(int(i)) for i in plan_ids)})
        ORDER BY o.id"""), {}).mappings():
        cur = out.get(r["conditional_plan_id"])
        # the open one wins; else the latest
        if cur is None or r["status"] != "withdrawn" or cur["status"] == "withdrawn":
            out[r["conditional_plan_id"]] = {**dict(r), "sent_at": _iso(r["sent_at"]),
                                             "responded_at": _iso(r["responded_at"]),
                                             "approved_at": _iso(r["approved_at"]),
                                             "labor_amount": float(r["labor_amount"] or 0)}
    return out


def _plan_out(p, offer):
    rows = [{"seq": r["seq"], "pay_date": _iso(r["pay_date"]), "amount": r["amount"],
             "send_invoice_date": _iso(r["send_invoice_date"]), "note": r["note"]} for r in schedule_rows(p)]
    return {"id": p["id"], "status": p["status"], "start_date": _iso(p["start_date"]), "end_date": _iso(p["end_date"]),
            "crew_id": p["crew_id"], "crew_name": p.get("crew_name"), "contract_labor": float(p["contract_labor"] or 0),
            "invoice_lead_days": int(p["invoice_lead_days"] or 7), "rows": rows,
            "total": round(sum(r["amount"] for r in rows), 2), "status_note": p.get("status_note"),
            "promoted_at": _iso(p.get("promoted_at")), "dropped_at": _iso(p.get("dropped_at")),
            "offer": offer}


def overview(conn, eid):
    """The job's pending change orders, each with its plan and conditional offer,
    plus recently promoted / dropped plans (for a one-line history)."""
    items = _items(conn, eid)
    live = plans(conn, eid)
    by_est = {str(p["estimate_qbo_id"]): p for p in live if p.get("estimate_qbo_id")}
    by_co = {p["co_id"]: p for p in live if p.get("co_id")}
    offers = _offers_by_plan(conn, [p["id"] for p in live])
    try:
        from app.billing.routes import _offer_scopes
        scopes = _offer_scopes(conn, str(eid))
    except Exception:  # noqa: BLE001 — the scope is a convenience
        scopes = {}
    try:   # a daily-rate change order's offer shows the rate, as on any other offer (#45)
        from app.billing.routes import _daily_rate_labor
        daily = _daily_rate_labor(conn, str(eid))
    except Exception:  # noqa: BLE001
        daily = {}
    out = []
    for i in items:
        if i["status"] not in ("draft", "sent"):
            continue
        p = (by_est.get(str(i["qbo_estimate_id"])) if i["qbo_estimate_id"] else None) or \
            (by_co.get(i["co_id"]) if i["co_id"] else None)
        out.append({
            "key": f"est:{i['qbo_estimate_id']}" if i["qbo_estimate_id"] else f"co:{i['co_id']}",
            "estimate_qbo_id": i["qbo_estimate_id"], "co_id": i["co_id"], "source": i["source"],
            "doc_number": i["doc_number"], "co_number": i["co_number"], "kind": i["kind"],
            "title": i["title"], "status": i["status"], "qbo_status": i["qbo_status"],
            "amount": i["amount"], "contract_labor": i["contract_labor"], "txn_date": i["txn_date"],
            "scope": (scopes.get(str(i["qbo_estimate_id"])) if i["qbo_estimate_id"] else None) or i.get("scope"),
            "offer_daily": daily.get(str(i["qbo_estimate_id"])) if i["qbo_estimate_id"] else None,
            "plan": _plan_out(p, offers.get(p["id"])) if p else None,
        })
    hist = []
    for p in plans(conn, eid, ("promoted", "dropped")):
        when = p.get("promoted_at") or p.get("dropped_at")
        if when and when >= datetime.now() - timedelta(days=45):
            hist.append({"id": p["id"], "doc_number": p["doc_number"], "status": p["status"],
                         "at": _iso(when), "note": p.get("status_note")})
    return {"items": out, "history": hist}


# ── writes ────────────────────────────────────────────────────────────────────

def build_rows(labor, start, end, lead=7):
    """A tentative crew pay schedule from the plan's dates: the same bi-weekly rule
    as a real crew schedule, with no PO date yet (first payday on/after the start)."""
    from app.billing.routes import _crew_plan
    return [{"seq": r["seq"], "pay_date": _iso(r["pay_date"]), "amount": r["amount"],
             "send_invoice_date": _iso(r["send_invoice_date"]), "note": r["note"]}
            for r in _crew_plan(float(labor or 0), start, end, None, lead)]


def save(conn, eid, *, estimate_qbo_id=None, co_id=None, fields=None, user_id=None):
    """Create or update the plan of one pending change order. Returns the plan id."""
    fields = fields or {}
    items = _items(conn, eid)
    it = None
    if estimate_qbo_id:
        it = next((i for i in items if str(i["qbo_estimate_id"] or "") == str(estimate_qbo_id)), None)
    elif co_id:
        it = next((i for i in items if i["co_id"] == int(co_id)), None)
    if not it:
        raise ValueError("That change order isn't on this job")
    if it["status"] not in ("draft", "sent"):
        raise ValueError("Only a change order that isn't approved yet is planned here")
    cur = next((p for p in plans(conn, eid)
                if (it["qbo_estimate_id"] and str(p.get("estimate_qbo_id") or "") == str(it["qbo_estimate_id"]))
                or (it["co_id"] and p.get("co_id") == it["co_id"])), None)
    if cur:
        pid = cur["id"]
    else:
        pid = conn.execute(text("""
            INSERT INTO pending_co_plans (entity_id, estimate_qbo_id, co_id, doc_number, contract_labor, created_by_user_id)
            VALUES (:e, :q, :c, :dn, :cl, :u)"""),
            {"e": str(eid), "q": it["qbo_estimate_id"], "c": it["co_id"], "dn": it["doc_number"],
             "cl": it["contract_labor"] or None, "u": user_id}).lastrowid
        cur = plan(conn, pid)
    sets, params = [], {"i": pid, "u": user_id}
    if "start_date" in fields or "end_date" in fields:
        s = _d(fields.get("start_date", cur["start_date"]))
        e = _d(fields.get("end_date", cur["end_date"]))
        if s and e and e < s:
            raise ValueError("The end date is before the start date")
        sets += ["start_date = :s", "end_date = :en"]
        params.update(s=s, en=e)
    if "crew_id" in fields:
        c = fields.get("crew_id")
        if c:
            c = conn.execute(text("SELECT COALESCE(parent_id, id) FROM work_crews WHERE id = :c"), {"c": int(c)}).scalar()
            if not c:
                raise ValueError("Unknown crew")
        sets.append("crew_id = :c")
        params["c"] = c or None
    if "contract_labor" in fields:
        sets.append("contract_labor = :cl")
        params["cl"] = round(float(fields["contract_labor"] or 0), 2)
    if "rows" in fields:
        clean = []
        for k, r in enumerate(fields["rows"] or [], 1):
            pd = _d(r.get("pay_date"))
            amt = round(float(r.get("amount") or 0), 2)
            if not pd and not amt:
                continue
            row = {"seq": k, "pay_date": _iso(pd), "amount": amt,
                   "send_invoice_date": _iso(_d(r.get("send_invoice_date"))), "note": (r.get("note") or "")[:255]}
            # 12/11 (crew pay lines): each row's crew company, date range and housing part
            if r.get("crew_id"):
                row["crew_id"] = int(r["crew_id"])
            if r.get("schedule_item_id"):
                row["schedule_item_id"] = int(r["schedule_item_id"])
            if r.get("housing"):
                row["housing"] = round(float(r["housing"]), 2)
            if r.get("pay_basis") == "daily" and r.get("day_rate") is not None and r.get("est_days") is not None:
                row.update(pay_basis="daily", day_rate=round(float(r["day_rate"]), 2), est_days=float(r["est_days"]))
            clean.append(row)
        sets.append("rows_json = :rj")
        params["rj"] = json.dumps(clean)
    if fields.get("build"):
        p2 = {**cur, **{k: params[v] for k, v in (("start_date", "s"), ("end_date", "en"), ("contract_labor", "cl")) if v in params}}
        s, e = _d(p2["start_date"]), _d(p2["end_date"])
        if not (s and e):
            raise ValueError("Set the tentative start and end dates first")
        labor = float(p2["contract_labor"] or it["contract_labor"] or 0)
        if labor <= 0:
            raise ValueError("Type the contract labor first: this change order has none")
        sets.append("rows_json = :rj")
        params["rj"] = json.dumps(build_rows(labor, s, e, int(cur.get("invoice_lead_days") or 7)))
    if sets:
        conn.execute(text(f"UPDATE pending_co_plans SET {', '.join(sets)}, updated_by_user_id = :u WHERE id = :i"), params)
    return pid


def _withdraw_offers(conn, plan_id, why):
    """Withdraw the plan's open conditional offers with the reason; returns them."""
    rows = conn.execute(text(f"""SELECT o.id, o.crew_id, o.status, o.response_note, o.created_by_user_id
                                 FROM work_offers o WHERE o.conditional_plan_id = :p
                                 AND o.status IN ({", ".join(f"'{s}'" for s in OPEN_OFFER)})"""),
                        {"p": plan_id}).mappings().all()
    for r in rows:
        note = " · ".join(x for x in [r["response_note"], why] if x)
        conn.execute(text("UPDATE work_offers SET status = 'withdrawn', response_note = :n WHERE id = :i"),
                     {"n": note[:1000], "i": r["id"]})
    return [dict(r) for r in rows]


def drop(conn, p, reason, why_text):
    """Set the plan aside and withdraw its conditional offer. reason: rejected |
    deleted | removed (the office)."""
    label = co_label(p)
    crew_note = {"rejected": f"Withdrawn: the customer didn't approve {label}.",
                 "deleted": f"Withdrawn: {label} was removed in QuickBooks, so the work isn't going ahead.",
                 "removed": f"Withdrawn: the office took back the offer on {label}."}[reason]
    n = conn.execute(text("""UPDATE pending_co_plans SET status = 'dropped', dropped_at = NOW(), status_note = :n
                             WHERE id = :i AND status = 'planned'"""), {"n": why_text[:255], "i": p["id"]}).rowcount
    if not n:
        return []
    return _withdraw_offers(conn, p["id"], crew_note)


def promote(eid, p, it, actor_user_id=None):
    """The change order was approved: its plan becomes the normal setup. Safe to
    run again after a failure part-way (each step checks what is already there)."""
    from app.packages import service as S
    from app.packages.routes import _write_crew
    from app.projects.routes import ScheduleItemSaveRequest
    from app.projects.service import get_assignment_bundle, save_schedule_item
    from app.setup import reviews as RV
    q = str(it["qbo_estimate_id"])
    est = {"qbo_id": q, "doc_number": it["doc_number"]}
    s, e = _d(p["start_date"]), _d(p["end_date"])
    # who it is done as: the person loading the page, else whoever planned it
    actor = int(actor_user_id or p.get("updated_by_user_id") or p.get("created_by_user_id") or 0) or None
    pkg = None
    with engine.begin() as conn:
        S.ensure_all(conn, [eid])
        cid = conn.execute(text("SELECT id FROM qbo_customers WHERE qbo_id = :e"), {"e": eid}).scalar()
        if s and e:
            cur = conn.execute(text("SELECT phase_id FROM project_estimate_phase WHERE entity_id = :e AND estimate_qbo_id = :q"),
                               {"e": eid, "q": q}).scalar()
            shared = cur and conn.execute(text("""SELECT COUNT(*) FROM project_estimate_phase
                                                  WHERE phase_id = :k AND estimate_qbo_id <> :q"""), {"k": cur, "q": q}).scalar()
            # its own date range: its own package (an earlier, part-done run already made it)
            pkg = S.move_estimate(conn, eid, q, "new") if (not cur or shared) else int(cur)
            has_line = conn.execute(text("SELECT 1 FROM project_schedule_items WHERE package_id = :k LIMIT 1"), {"k": pkg}).scalar()
            if not has_line:
                S.add_line(conn, eid, pkg)
        crew_co = int(p["crew_id"]) if p.get("crew_id") else None
        pm = conn.execute(text("SELECT pm_id FROM project_estimate_phase WHERE entity_id = :e AND estimate_qbo_id = :q"),
                          {"e": eid, "q": q}).scalar()
    if pkg and cid:
        ab = get_assignment_bundle(int(cid))
        line = next((it2 for it2 in ab.get("schedule_items", []) if it2.get("package_id") == pkg
                     and (it2.get("status") or "") != "canceled"), None)
        if line and not line.get("start_date"):
            cur_pm = [int(a["project_manager_id"]) for a in line.get("active_project_managers") or []]
            pm_ids = cur_pm or ([int(pm)] if pm else [])
            # 12/11: every crew the plan pays goes on the change order's dates
            row_cos = []
            for r in p.get("rows") or []:
                c = r.get("crew_id") or crew_co
                if c and int(c) not in row_cos:
                    row_cos.append(int(c))
            if crew_co and int(crew_co) not in row_cos:
                row_cos.insert(0, int(crew_co))
            entries = [{"company_id": c, "lead_crew_id": None, "slot_code": None, "is_primary": k == 0}
                       for k, c in enumerate(row_cos)]
            save_schedule_item(req=ScheduleItemSaveRequest(
                schedule_item_id=line["id"], qbo_customer_id=int(cid), status=line.get("status") or "not_started",
                start_date=s.isoformat(), end_date=e.isoformat(),
                wire_guidance=int(line.get("wire_guidance") or 0), travel_days=int(line.get("travel_days") or 0),
                overage_days=0, equipment_type=line.get("equipment_type"),
                project_manager_ids=pm_ids, primary_project_manager_id=(pm_ids[0] if pm_ids else None),
                crew_assignments=entries, notes=line.get("notes"), non_working=line.get("non_working")),
                actor_user_id=actor)
    offer_ids = []
    with engine.begin() as conn:
        if crew_co:
            _write_crew(conn, eid, est, crew_co)
        rows = schedule_rows(p)
        if rows:
            labor = conn.execute(text("""
                SELECT ROUND(SUM(COALESCE(sl.cost_amount, sl.amount)), 2) FROM qbo_sales_transaction_lines sl
                JOIN qbo_transactions t ON t.id = sl.transaction_id
                WHERE t.entity_type = 'Estimate' AND t.qbo_id = :q AND sl.item_name LIKE 'Contract Labor%'
                  AND t.id = (SELECT MAX(id) FROM qbo_transactions WHERE entity_type = 'Estimate' AND qbo_id = :q)"""),
                {"q": q}).scalar()
            sch = conn.execute(text("SELECT id FROM project_payment_schedules WHERE entity_id = :e AND estimate_qbo_id = :q"),
                               {"e": eid, "q": q}).scalar()
            paid = sch and conn.execute(text("SELECT COUNT(*) FROM project_payment_installments WHERE schedule_id = :s AND status = 'paid'"),
                                        {"s": sch}).scalar()
            if not paid:     # never over a schedule that already has a payment made
                if sch:
                    conn.execute(text("DELETE FROM project_payment_installments WHERE schedule_id = :s"), {"s": sch})
                    conn.execute(text("""UPDATE project_payment_schedules SET crew_id = COALESCE(:c, crew_id), contract_labor = :cl,
                                         start_date = :s, end_date = :en, invoice_lead_days = :l, dates_confirmed = 0 WHERE id = :i"""),
                                 {"c": crew_co, "cl": labor if labor is not None else p["contract_labor"], "s": s, "en": e,
                                  "l": int(p["invoice_lead_days"] or 7), "i": sch})
                else:
                    sch = conn.execute(text("""
                        INSERT INTO project_payment_schedules
                          (entity_id, estimate_qbo_id, estimate_doc_number, crew_id, contract_labor,
                           start_date, end_date, invoice_lead_days, dates_confirmed)
                        VALUES (:e,:q,:dn,:c,:cl,:s,:en,:l,0)"""),
                        {"e": eid, "q": q, "dn": it["doc_number"], "c": crew_co,
                         "cl": labor if labor is not None else p["contract_labor"], "s": s, "en": e,
                         "l": int(p["invoice_lead_days"] or 7)}).lastrowid
                # 12/11: rows naming a crew keep it (crew pay lines); the rest follow the estimate's crew
                multi = len({int(r["crew_id"]) for r in rows if r.get("crew_id")}) > 1
                for r in rows:
                    own = r.get("crew_id") if (multi or (r.get("crew_id") and crew_co and int(r["crew_id"]) != int(crew_co))) else None
                    hz = round(float(r.get("housing") or 0), 2)
                    conn.execute(text("""INSERT INTO project_payment_installments
                                           (schedule_id, crew_id, schedule_item_id, seq, pay_date, amount, housing, housing_edited,
                                            send_invoice_date, status, note, edited, amount_edited, pay_basis, day_rate, est_days)
                                         VALUES (:sid,:c,:si,:seq,:pd,:amt,:h,:he,:inv,'pending',:nt,:ed,:ed,:pb,:dr,:dd)"""),
                                 {"sid": sch, "c": own, "si": r.get("schedule_item_id"), "seq": r["seq"], "pd": r["pay_date"],
                                  "amt": r["amount"], "h": hz or None, "he": 1 if hz else 0,
                                  "inv": r["send_invoice_date"], "nt": r["note"] or None,
                                  "ed": 1 if multi or hz or r.get("pay_basis") else 0,
                                  "pb": r.get("pay_basis"), "dr": r.get("day_rate"), "dd": r.get("est_days")})
                if any(float(r.get("housing") or 0) for r in rows):
                    from app.crewlines.service import sync_housing
                    sync_housing(conn, sch)
        # the conditional offer becomes an ordinary offer for the estimate
        for o in conn.execute(text("SELECT id, status, response_note FROM work_offers WHERE conditional_plan_id = :p"),
                              {"p": p["id"]}).mappings().all():
            extra = f"{co_label(p).capitalize()} approved {date.today().strftime('%m/%d/%Y')}: no longer conditional"
            note = " · ".join(x for x in [o["response_note"], extra] if x) if o["status"] != "withdrawn" else o["response_note"]
            conn.execute(text("""UPDATE work_offers SET conditional_plan_id = NULL, estimate_qbo_id = :q, response_note = :n
                                 WHERE id = :i"""), {"q": q, "n": (note or None) and note[:1000], "i": o["id"]})
            if o["status"] == "accepted":
                offer_ids.append(o["id"])
        RV.add(conn, eid, "change_order",
               f"Planned while pending: confirm the dates and schedules ({co_label(p)} approved)", by="the app")
        conn.execute(text("""UPDATE pending_co_plans SET status = 'promoted', promoted_at = NOW(), estimate_qbo_id = :q,
                             status_note = :n WHERE id = :i"""),
                     {"q": q, "n": f"Approved in QuickBooks: moved to the job's dates and crew pay", "i": p["id"]})
    if pkg:
        S.sync_lines(eid, actor, package_ids={pkg})
    assigned = []
    if offer_ids:
        from app.offers.routes import _auto_assign_accepted_offer
        for oid in offer_ids:
            try:
                assigned.append(_auto_assign_accepted_offer(oid, actor))
            except Exception:  # noqa: BLE001 — the crew is on the line through the plan's crew anyway
                pass
    return {"package_id": pkg, "assigned": assigned}


def _bell(eid, title, body, key):
    try:
        from app.help.notify import notify, users_with_capability
        notify(users_with_capability("page.assignment"), "setup.pending_co", title, body=body,
               link=f"#/setup?job={eid}&step=crew_schedule", subject=str(eid), dedupe_key=key, email=False)
    except Exception:  # noqa: BLE001 — a missed bell never undoes the change
        pass


def sync(eid, actor_user_id=None):
    """Promote / drop this job's plans to match the change orders' status now.
    Returns [(plan_id, 'promoted'|'dropped'|'adopted'|'waiting', note)]."""
    eid = str(eid)
    done = []
    with engine.connect() as lk:
        got = lk.execute(text("SELECT GET_LOCK(:k, 5)"), {"k": f"pcp:{eid}"}).scalar()
        if not got:
            return done
        try:
            with engine.begin() as conn:
                live = plans(conn, eid)
                if not live:
                    return done
                items = _items(conn, eid)
                name = conn.execute(text("SELECT display_name FROM qbo_customers WHERE qbo_id = :e"), {"e": eid}).scalar() or eid
            by_est = {str(i["qbo_estimate_id"]): i for i in items if i["qbo_estimate_id"]}
            by_co = {i["co_id"]: i for i in items if i["co_id"]}
            for p in live:
                it = _match(p, by_est, by_co)
                if it and it["qbo_estimate_id"] and str(p.get("estimate_qbo_id") or "") != str(it["qbo_estimate_id"]):
                    # the app change order is in QuickBooks now: the plan + its offer follow it
                    with engine.begin() as conn:
                        conn.execute(text("UPDATE pending_co_plans SET estimate_qbo_id = :q, doc_number = :dn WHERE id = :i"),
                                     {"q": it["qbo_estimate_id"], "dn": it["doc_number"], "i": p["id"]})
                        conn.execute(text("UPDATE work_offers SET estimate_qbo_id = :q WHERE conditional_plan_id = :i"),
                                     {"q": it["qbo_estimate_id"], "i": p["id"]})
                    p = {**p, "estimate_qbo_id": it["qbo_estimate_id"], "doc_number": it["doc_number"]}
                    done.append((p["id"], "adopted", it["doc_number"]))
                if not it or it["status"] == "rejected" or it["qbo_status"] == "Rejected":
                    reason = "rejected" if it else "deleted"
                    why = (f"{co_label(p).capitalize()} was rejected" if it else f"{co_label(p).capitalize()} is no longer on the job")
                    with engine.begin() as conn:
                        withdrawn = drop(conn, p, reason, why)
                    crew_txt = f" The conditional crew offer{'s were' if len(withdrawn) > 1 else ' was'} withdrawn." if withdrawn else ""
                    _bell(eid, f"Pending change order not approved: {name}",
                          f"{why}, so its plan (tentative dates and crew pay) was set aside.{crew_txt}",
                          f"pcp.dropped:{p['id']}")
                    done.append((p["id"], "dropped", why))
                    continue
                if it["qbo_status"] in APPROVED_QBO:
                    res = promote(eid, p, it, actor_user_id)
                    _bell(eid, f"Change order approved: {name}",
                          f"{co_label(p).capitalize()} was approved. Its plan is now the job's: "
                          f"{'dates ' + _iso(p['start_date']) + ' to ' + _iso(p['end_date']) + ', ' if p.get('start_date') else ''}"
                          f"crew pay schedule{' and crew' if p.get('crew_id') else ''}. Confirm the dates and schedules on Project Setup.",
                          f"pcp.promoted:{p['id']}")
                    done.append((p["id"], "promoted", res))
                elif it["status"] == "approved":
                    done.append((p["id"], "waiting", "approved in the app; moves over when QuickBooks shows it accepted"))
        finally:
            lk.execute(text("SELECT RELEASE_LOCK(:k)"), {"k": f"pcp:{eid}"})
    return done


def sync_all(actor_user_id=None):
    """Every job with a live plan (the change watch calls this)."""
    with engine.connect() as conn:
        eids = [r[0] for r in conn.execute(text("SELECT DISTINCT entity_id FROM pending_co_plans WHERE status = 'planned'")).all()]
    n = 0
    for e in eids:
        try:
            n += len([x for x in sync(e, actor_user_id) if x[1] in ("promoted", "dropped")])
        except Exception:  # noqa: BLE001 — one job never stops the rest
            pass
    return n
