"""
Crews hub (2026-12-14, owner): one page for everything about crews on projects.

  GET /api/crew-payments/hub          the review dataset (review.py) + "hub":
                                      per project crew status, the offer log,
                                      and the rules behind every count

Read-only. Every crew / offer / schedule edit is made in Project Setup (the page
opens Setup's own job page in an overlay). The page itself writes only crew boss /
crew lead contacts (routes.py, 12/14 owner).

Which projects ("open projects")
  running or not started        the job-cost state (jobcost.service), the same
                                as the crew pay review's "Open jobs"
  + still on Setup's To do      new jobs not dated yet (Project Setup's own
                                To do rule, parked jobs left out; not finished)
  + crew pay still owed         (12/15, owner: 5235) a finished job whose books
                                are open (the Cash Flow rule) with crew payments
                                still to pay: it's on Pay runs, so it's here too

Pay runs (12/15) are built here from the same pay lines as Pay Fridays: every
payment still to pay on a job whose books are open, past its date or due in the
next 6 weeks. Approve / hold records are laid over them live (with_approvals).
  - closed out                  projects/books.closed_out_ids, as everywhere

Per project (the same rules as Project Setup's step cards: setup/routes._steps,
read with re-reviews set aside, so a reopened step shows as reopened, not undone)
  needs a crew        the "Crew company assigned" step isn't "not needed"
                      (not needed = every accepted estimate is pass-through or
                      has no contract labor)
  crew assigned       that step is done: every accepted estimate has its crew
  offer sent          every estimate x crew company with a crew pay line not paid
                      yet has an offer for that estimate sent, waiting for approval
                      or accepted (Setup's crew pay step "not sent" count; a
                      whole-job offer from before 11/19 covers its crew); a job
                      with no crew pay lines yet isn't counted
  offer accepted      every one of those has an accepted offer
  schedule reviewed   "Crew payment schedule reviewed" is marked in Setup and
                      no change has reopened it
Offers are counted per estimate x crew company (12/14: "2 of 3 estimates"). An
offer recorded in Setup as "sent outside the app" is a real offer and counts like
any other; it's tagged "Outside the app" (see `outside` in the offer log).
Paid in full (12/14 owner): QuickBooks has paid each crew at least its scheduled
crew pay (within $250 or 1%) and every accepted estimate with contract
labor has crew pay lines, or else the labor paid covers the accepted estimates'
contract labor. Shown so the office can confirm those schedules in Setup instead
of chasing offers; nothing is marked reviewed here.
Money (per crew and job) is the review's pay lines matched to QuickBooks bills;
the page adds them up (frontend/src/pages/crew-pay.js, moneyOf).

Speed (12/15, owner: "takes a long time to load"): the build is saved as a page
snapshot (page_snapshots, key "crewhub") with a fingerprint of everything it
reads (data_sig). A visit with nothing changed is served from it at once; after
a change the saved copy is served and rebuilt in the background ("refreshing":
the page asks again). ?fresh=1 (after an edit on the page) builds it now.
"""
import hashlib
import json
import os
import time
from collections import defaultdict
from datetime import date, datetime, timedelta

from sqlalchemy import bindparam, text

from app.db import engine
from app.jobcost import service as JC
from . import review as RV

SNAP_KEY = "crewhub"
# the code that makes the payload: a saved copy made by other code (before a deploy) is rebuilt, never served
VERSION = hashlib.md5(b"".join(open(os.path.join(os.path.dirname(__file__), f), "rb").read()
                                for f in ("hub.py", "review.py", "service.py"))).hexdigest()[:12]
MAX_AGE = 600             # seconds: a safety net for changes the fingerprint doesn't see
_mem = {"sig": None, "data": None, "at": 0.0}

STATUS_WORD = {"sent": "Waiting for the crew", "crew_accepted": "Crew said yes, needs office approval",
               "accepted": "Accepted", "declined": "Declined", "not_approved": "Not approved",
               "withdrawn": "Withdrawn", "replaced": "Replaced by a revised offer"}
VIA = {"phone": "by phone", "email": "by email", "text": "by text", "in_person": "in person",
       "other": "outside the app", "portal": "in the crew portal"}
OPEN_OFFER = ("sent", "crew_accepted")
PAID_LIKE = ("paid", "early", "more", "marked", "covered")


def _x(sql, *names):
    q = text(sql)
    return q.bindparams(*[bindparam(n, expanding=True) for n in names]) if names else q


def _s(v):
    return str(v)[:19] if v else None


def _setup_rows(conn, eids, today):
    """Project Setup's rows for these projects: {eid: (row, raw steps)}. raw steps
    are the step states with re-reviews set aside (the row's own steps show them)."""
    from app.setup import routes as SR
    from app.setup import parked as PK
    eids = [str(e) for e in eids]
    if not eids:
        return {}
    oids = [r[0] for r in conn.execute(_x("""
        SELECT id FROM opportunities WHERE status = 'won' AND pipeline_status LIKE '100%%' AND active = 1
          AND project_qbo_id IN :e""", "e"), {"e": eids}).all()]
    opps, d = SR._gather(conn, opp_ids=oids, extra_eids=eids)
    rows = [SR._row(o, d, today) for o in opps]
    PK.apply(conn, rows)
    d_raw = {**d, "reviews": {}}
    out = {}
    for o, r in zip(opps, rows):
        e = o.get("project_qbo_id")
        if not e or str(e) in out:
            continue
        raw, *_ = SR._steps(o, d_raw, today)
        out[str(e)] = (r, {s["key"]: s for s in raw}, d.get("est_crews", {}).get(str(e), []))
    return out


# Everything the build reads besides the job-cost and crew pay data (S.data_sig):
# Setup's steps, offers, crews, decisions, closeouts, the saved snapshots it reads.
_SIG_SQL = """SELECT CONCAT_WS('|',
  (SELECT CONCAT(COUNT(*), '/', COALESCE(MAX(updated_at), '')) FROM work_offers),
  (SELECT COALESCE(MAX(id), 0) FROM audit_log WHERE target_type = 'work_offer'),
  (SELECT CONCAT(COUNT(*), '/', COALESCE(MAX(at), '')) FROM project_setup_steps),
  (SELECT CONCAT(COUNT(*), '/', COALESCE(MAX(created_at), ''), '/', COUNT(resolved_at)) FROM project_setup_reviews),
  (SELECT CONCAT(COUNT(*), '/', COALESCE(MAX(id), 0), '/', COUNT(ended_at)) FROM project_setup_parked),
  (SELECT CONCAT(COUNT(*), '/', COALESCE(MAX(updated_at), '')) FROM project_estimate_billing),
  (SELECT CONCAT(COUNT(*), '/', COALESCE(MAX(id), 0), '/', COUNT(unassigned_at)) FROM project_schedule_item_work_crews),
  (SELECT CONCAT(COUNT(*), '/', COALESCE(MAX(decided_at), '')) FROM review_decisions),
  (SELECT CONCAT(COUNT(*), '/', COALESCE(MAX(updated_at), '')) FROM work_crews),
  (SELECT CONCAT(COUNT(*), '/', COALESCE(MAX(at), '')) FROM project_closeout_steps),
  (SELECT CONCAT(COUNT(*), '/', COALESCE(MAX(at), '')) FROM project_books_open),
  (SELECT CONCAT(COUNT(*), '/', COALESCE(MAX(modified), '')) FROM gsync_payment_files),
  (SELECT COALESCE(MAX(computed_at), '') FROM page_snapshots WHERE skey = 'crewpay'),
  (SELECT COALESCE(MAX(computed_at), '') FROM page_snapshots WHERE skey = 'jobcost'))"""


def data_sig():
    from . import service as S
    with engine.connect() as conn:
        extra = conn.execute(text(_SIG_SQL)).scalar()
    return f"{VERSION}|{datetime.now(RV.TZ).date()}|{S.data_sig()}|{extra}"


def _build_json():
    from app import snapshots
    return json.loads(snapshots.dumps(build()))     # plain JSON, the same whether built now or read back


def dataset(fresh=False):
    """(payload, meta): the saved build when nothing changed since, else see the module doc."""
    from app import snapshots
    sig = data_sig()
    if not fresh and _mem["data"] is not None and _mem["sig"] == sig and time.time() - _mem["at"] < MAX_AGE:
        return _mem["data"], {"age": round(time.time() - _mem["at"]), "refreshing": False}
    snap = None if fresh else snapshots.get(SNAP_KEY)
    if snap and str(snap[1] or "").startswith(VERSION + "|"):
        data, ssig, age = snap
        stale = ssig != sig or age > MAX_AGE
        if stale:
            snapshots.refresh_async(SNAP_KEY, _build_json, data_sig)
        else:
            _mem.update(sig=sig, data=data, at=time.time() - age)
        return data, {"age": age, "refreshing": stale or snapshots.refreshing(SNAP_KEY)}
    data = snapshots.rebuild(SNAP_KEY, _build_json, data_sig)
    if data is None:                     # another worker is building it right now
        data = _build_json()
    _mem.update(sig=sig, data=data, at=time.time())
    return data, {"age": 0, "refreshing": False}


def with_approvals(runs):
    """Lay the approve / hold records over the pay runs, read live (an approval
    shows at once, no rebuild). One stands only for the date and amount it was
    given on (as on Contractor Payments)."""
    if not runs:
        return runs
    from . import service as S
    with engine.connect() as conn:
        appr = S._approvals(conn)
    out = []
    for r in runs:
        a = appr.get(r["id"])
        live = bool(a) and str(a["pay_date"]) == r["date"] and abs(float(a["amount"] or 0) - r["amount"]) < 0.005
        out.append({**r, "approval": ({"decision": a["decision"], "note": a["note"], "by": a["decided_by"],
                                       "at": str(a["decided_at"])} if live else None),
                    "approval_lapsed": bool(a) and not live})
    return out


def build():
    t0 = time.time()
    today = datetime.now(RV.TZ).date()
    R = RV.build()
    alljobs = {j["id"]: j for j in JC.dataset()["jobs"]}
    from app.projects.books import closed_out_ids
    from app.projects import lifecycle as LC
    from app.crewlines.service import crew_index
    with engine.connect() as conn:
        shut = closed_out_ids(conn)
        life = LC.statuses(conn)
        jc_open = {e for e, j in alljobs.items() if j["state"] in ("active", "upcoming")}
        live = {e for e, v in life.items() if v["status"] in ("setup", "ready", "in_progress") or v.get("needs_review")}
        owed = {e for e, j in R["jobs"].items() if j.get("owed")}     # 12/15: crew pay still to pay, books open
        cand = sorted((jc_open | live | owed) - shut)
        srows = _setup_rows(conn, cand, today)
        # a job the job-cost data calls finished (or canceled) stays out even when a
        # change put it back on Setup's To do: it shows under "finished in the last 90 days"
        done = {e for e, j in alljobs.items() if j["state"] in ("finished", "canceled")}
        open_e = [e for e in cand if e in jc_open or e in owed or (e not in done and e in srows and srows[e][0].get("in_todo"))]
        idx = crew_index(conn)
        # every crew offer on these projects (the log), with who did what
        offers = [dict(r) for r in conn.execute(_x("""
            SELECT o.id, o.entity_id, o.crew_id, o.estimate_qbo_id, o.labor_amount, o.housing_amount, o.pay_basis,
                   o.day_rate, o.est_days, o.status, o.sent_at, o.responded_at, o.response_note, o.accepted_via,
                   o.approved_at, o.replaced_at, o.replaces_offer_id, o.conditional_plan_id, o.emailed_to,
                   o.proof_document_id, pd.original_filename AS proof_name, o.created_at, o.updated_at,
                   cu.email AS sent_by, ru.email AS answered_by, au.email AS approved_by, xu.email AS replaced_by,
                   t.doc_number AS est_doc,
                   (o.lines_json IS NOT NULL AND o.script_html IS NULL) AS crew_step_outside,
                   (o.script_text LIKE 'Sent outside the app%%') AS outside_txt
            FROM work_offers o
            LEFT JOIN users cu ON cu.id = o.created_by_user_id
            LEFT JOIN users ru ON ru.id = o.responded_by_user_id
            LEFT JOIN users au ON au.id = o.approved_by_user_id
            LEFT JOIN users xu ON xu.id = o.replaced_by_user_id
            LEFT JOIN documents pd ON pd.id = o.proof_document_id
            LEFT JOIN qbo_transactions t ON t.id = (SELECT MAX(t2.id) FROM qbo_transactions t2 WHERE t2.entity_type = 'Estimate'
                                                    AND t2.customer_qbo_id = o.entity_id AND t2.qbo_id = o.estimate_qbo_id)
            WHERE o.entity_id IN :e ORDER BY o.sent_at, o.id""", "e"), {"e": open_e or ["-"]}).mappings()]
        # the audit trail says who withdrew / didn't approve / set aside, and when
        ev = defaultdict(list)
        if offers:
            for r in conn.execute(_x("""
                SELECT target_id, action, actor_email, created_at, detail FROM audit_log
                WHERE target_type = 'work_offer' AND target_id IN :ids ORDER BY id""", "ids"),
                    {"ids": [str(o["id"]) for o in offers]}).mappings():
                ev[str(r["target_id"])].append(dict(r))
        sched_crews = defaultdict(set)      # crews named on a counted crew pay line
        for l in R["lines"]:
            if l["crew"] != "No crew set":
                sched_crews[l["e"]].add(l["crew"])
        # crews on the project's date ranges (Setup's crew step, per range)
        range_crews = defaultdict(set)
        for e, n in conn.execute(_x("""
            SELECT qc.qbo_id, COALESCE(pc.name, c.name) FROM qbo_customers qc JOIN projects p ON p.qbo_customer_id = qc.id
            JOIN project_schedule_items psi ON psi.project_id = p.id AND COALESCE(psi.status, '') <> 'canceled'
            JOIN project_schedule_item_work_crews wc ON wc.schedule_item_id = psi.id AND wc.unassigned_at IS NULL
            JOIN work_crews c ON c.id = COALESCE(wc.company_id, wc.work_crew_id)
            LEFT JOIN work_crews pc ON pc.id = c.parent_id
            WHERE qc.qbo_id IN :e""", "e"), {"e": open_e or ["-"]}).all():
            range_crews[str(e)].add(n)

    def actor(a):
        return (a or "").split("@")[0] or None

    # ---- the offer log ----
    log = []
    for o in offers:
        c = idx.get(int(o["crew_id"])) if o["crew_id"] else None
        evs = ev.get(str(o["id"]), [])
        last = lambda *acts: next((x for x in reversed(evs) if x["action"] in acts), None)
        st = o["status"]
        ended = None
        if st == "withdrawn":
            if o["replaced_at"]:
                st, x = "replaced", last("crew_offer.changed")
                ended = {"at": _s(o["replaced_at"]), "by": actor(o["replaced_by"] or (x or {}).get("actor_email"))}
            else:
                na = last("crew_offer.not_approved")
                wd = last("crew_offer.withdrawn")
                x = na if na and (not wd or na["created_at"] >= wd["created_at"]) else wd
                if x is na and na:
                    st = "not_approved"
                ended = {"at": _s((x or {}).get("created_at") or o["updated_at"]), "by": actor((x or {}).get("actor_email")),
                         "from_audit": bool(x)}
        elif st == "declined":
            ended = {"at": _s(o["responded_at"]), "by": actor(o["answered_by"])}
        sent_ev = last("crew_offer.sent", "crew_offer.recorded_outside", "crew_offer.backfilled")
        sent_at = o["sent_at"] or o["created_at"]
        waiting = (today - sent_at.date()).days if st in OPEN_OFFER and sent_at else None
        log.append({
            "id": o["id"], "e": str(o["entity_id"]), "crew": c["company"] if c else None, "crew_id": c["company_id"] if c else None,
            "est": o["est_doc"] or (o["estimate_qbo_id"] and f"id {o['estimate_qbo_id']}") or None,
            "whole_job": o["estimate_qbo_id"] is None,
            "labor": float(o["labor_amount"] or 0), "housing": float(o["housing_amount"] or 0),
            "basis": o["pay_basis"] or "lump", "day_rate": float(o["day_rate"]) if o["day_rate"] is not None else None,
            "days": float(o["est_days"]) if o["est_days"] is not None else None,
            "status": st, "word": STATUS_WORD.get(st, st),
            "sent_at": _s(sent_at), "sent_by": actor(o["sent_by"] or (sent_ev or {}).get("actor_email")),
            # recorded as sent outside the app: the older Setup form (its own audit action),
            # or Setup's crew step (a per-crew offer saved with no offer text from the app)
            "outside": bool((sent_ev and sent_ev["action"] != "crew_offer.sent") or o["crew_step_outside"] or o["outside_txt"]),
            "emailed_to": o["emailed_to"],
            "answered_at": _s(o["responded_at"]) if o["status"] != "sent" else None,
            "answered_by": actor(o["answered_by"]), "via": VIA.get(o["accepted_via"] or "", o["accepted_via"]),
            "approved_at": _s(o["approved_at"]), "approved_by": actor(o["approved_by"]),
            "ended": ended, "note": o["response_note"], "proof": o["proof_name"], "proof_id": o["proof_document_id"],
            "revises": o["replaces_offer_id"], "conditional": o["conditional_plan_id"] is not None,
            "waiting_days": waiting,
        })

    cid_by_name = {v["company"]: v["company_id"] for v in idx.values() if v.get("company")}

    # ---- per project ----
    pairs_by_e = defaultdict(list)
    for p in R["pairs"]:
        pairs_by_e[p["e"]].append(p)
    log_by_e = defaultdict(list)
    for o in log:
        log_by_e[o["e"]].append(o)
    # Offers are per crew per estimate (12/11). Like the "not sent" count on Setup's
    # crew pay step: each estimate x crew company with a payment not paid yet needs
    # an offer for that estimate (an older whole-job offer to the crew covers it).
    est_of = {s["id"]: s["est"] for s in R["scheds"]}
    owed = defaultdict(set)
    has_lines = set()
    for l in R["lines"]:
        has_lines.add(l["e"])
        if l["crew"] != "No crew set" and l["state"] not in PAID_LIKE:
            owed[l["e"]].add((str(est_of.get(l["sid"]) or ""), l["crew"]))

    def offer_for(offs, est, crew):
        """The offer standing for one estimate and crew: the open one, else the latest."""
        mine = [o for o in offs if o["crew"] == crew and (o["whole_job"] or str(o["est"] or "") == est)]
        return next((o for o in reversed(mine) if o["status"] in OPEN_OFFER), None) or (mine[-1] if mine else None)

    SENTISH = ("sent", "crew_accepted", "accepted")

    def standing(offs, est, crew):
        """Where one estimate x crew stands: {"status", "outside": recorded as sent outside the app}."""
        o = offer_for(offs, est, crew)
        return {"status": o["status"] if o else None, "outside": bool(o and o["outside"])}

    def tol(v):
        # paid in full: short by no more than $250 or 1% (the review's 5% is for one payment;
        # on a $1.4M job 5% would hide $70K still owed)
        return max(250.0, 0.01 * abs(v or 0))

    projects = {}
    for e in open_e:
        row, raw, ec = srows.get(e, (None, {}, []))
        j = alljobs.get(e) or {}
        rj = R["jobs"].get(e) or {}
        cstep, sstep = raw.get("crew") or {}, raw.get("crew_schedule") or {}
        rv = {s["key"]: s.get("review") for s in (row or {}).get("steps", []) if s.get("review")}
        needs = cstep.get("state") not in ("not_needed", None)
        assigned = needs and cstep.get("state") == "done"
        mark = sstep.get("mark") or {}
        reviewed = needs and (sstep.get("state") == "done" or (sstep.get("state") == "not_needed" and bool(mark))) \
            and "crew_schedule" not in rv
        # crews that need an offer: on an estimate (Setup's crew card) or on a pay line
        est_crews = {r["crew"] for r in ec if r.get("crew") and r.get("crew_id")}
        need_offer = sorted(est_crews | sched_crews.get(e, set()))
        offs = log_by_e.get(e, [])
        pr_by_crew = {p["crew"]: p for p in pairs_by_e.get(e, [])}
        crews = []
        for cname in sorted(set(need_offer) | range_crews.get(e, set()) | {o["crew"] for o in offs if o["crew"]}
                            | {p["crew"] for p in pairs_by_e.get(e, []) if p["has_sched"] and p["crew"] != "No crew set"}):
            mine = [o for o in offs if o["crew"] == cname]
            live = [o for o in mine if o["status"] in OPEN_OFFER + ("accepted",)]
            st = ("crew_accepted" if any(o["status"] == "crew_accepted" for o in mine)
                  else "sent" if any(o["status"] == "sent" for o in mine)
                  else "accepted" if any(o["status"] == "accepted" for o in mine)
                  else (mine[-1]["status"] if mine else "none"))
            pick = next((o for o in reversed(mine) if o["status"] == st), None)
            sent_at = pick["sent_at"] if pick else None
            answered_at = (pick or {}).get("approved_at") or (pick or {}).get("answered_at") if pick else None
            pr = pr_by_crew.get(cname) or {}
            sched, paid = float(pr.get("schedule") or 0), float(pr.get("paid") or 0)   # paid = QuickBooks paid (12/16: not bills only entered)
            crews.append({
                "name": cname, "crew_id": cid_by_name.get(cname), "on_estimate": cname in est_crews, "on_dates": cname in range_crews.get(e, set()),
                "on_pay": cname in sched_crews.get(e, set()), "needs_offer": cname in need_offer,
                "offer": st, "offer_id": pick["id"] if pick else None, "sent_at": sent_at,
                "answered_at": answered_at,
                "waiting_days": pick["waiting_days"] if pick else None, "offers": len(mine), "live": len(live),
                "outside": bool(pick and pick["outside"]),
                "sched": round(sched, 2), "paid": round(paid, 2), "billed": round(float(pr.get("billed") or 0), 2),
                "paid_full": sched > 0.005 and paid >= sched - tol(sched),
            })
        stand = {pr: standing(offs, *pr) for pr in owed.get(e, set())}
        for c in crews:
            c["not_offered"] = sorted(est for (est, cr), s in stand.items() if cr == c["name"] and s["status"] not in SENTISH)
            c["not_accepted"] = sorted(est for (est, cr), s in stand.items() if cr == c["name"] and s["status"] != "accepted")
            c["owed"] = sorted(est for (est, cr) in stand if cr == c["name"])
            c["via_outside"] = sorted(est for (est, cr), s in stand.items() if cr == c["name"] and s["outside"])
        # no crew pay lines yet: nothing can be offered, so not done; every line paid: nothing left to offer
        sent_all = assigned and e in has_lines and all(s["status"] in SENTISH for s in stand.values())
        acc_all = assigned and e in has_lines and all(s["status"] == "accepted" for s in stand.values())
        # 12/14 (owner): paid in full = QuickBooks paid each crew its scheduled crew pay, and the
        # schedules cover every accepted estimate with contract labor (else the labor paid covers it)
        pp = [p for p in pairs_by_e.get(e, []) if p["schedule"] > 0.005 or p["booked"] > 0.005]
        sp = [p for p in pp if p["schedule"] > 0.005]
        lab_rows = [r for r in ec if not r.get("pass_through") and float(r.get("labor") or 0) > 0.005]
        lab_total = sum(float(r["labor"]) for r in lab_rows)
        uncovered = [r for r in lab_rows if float(r.get("crew_pay") or 0) <= 0.005]
        paid_total = sum(p["paid"] for p in pp)
        labor_paid = sum(p["paid"] - (p.get("housing_bills") or 0) for p in pp)
        sched_total = sum(p["schedule"] for p in sp)
        sp_paid = all(p["paid"] >= p["schedule"] - tol(p["schedule"]) for p in sp)
        by_labor = lab_total > 0.005 and labor_paid >= lab_total - tol(lab_total)
        paid_full = bool(needs and paid_total > 0.005 and sp_paid and ((sp and not uncovered) or by_labor))
        paid_why = None
        if paid_full:
            paid_why = (f"QuickBooks paid ${paid_total:,.0f} of ${sched_total:,.0f} scheduled crew pay" if sp and not uncovered
                        else f"QuickBooks paid ${labor_paid:,.0f} of labor against ${lab_total:,.0f} contract labor on the accepted estimates")
        ests = []
        for r in ec:
            c = idx.get(int(r["crew_id"])) if r.get("crew_id") else None
            ests.append({"doc": r.get("doc_number"), "qbo_id": str(r["qbo_id"]), "crew": c["company"] if c else None,
                         "crew_id": c["company_id"] if c else None, "labor": round(float(r.get("labor") or 0), 2),
                         "pt": bool(r.get("pass_through"))})
        state = j.get("state") or ("upcoming" if (row or {}).get("start") else "setup")
        projects[e] = {
            "id": e, "name": j.get("name") or (row or {}).get("project_name") or e,
            "pm": j.get("pm") or ", ".join((row or {}).get("pms") or []) or None,
            "start": j.get("start") or (row or {}).get("start"), "end": j.get("end") or (row or {}).get("end"),
            "state": state, "life": ((row or {}).get("life") or {}).get("label"), "in_todo": bool((row or {}).get("in_todo")),
            "needs_crew": needs, "assigned": assigned, "assign_detail": cstep.get("detail") or "",
            "crew_reopened": (rv.get("crew") or {}).get("reason") if cstep.get("state") == "done" else None,
            "sched_state": sstep.get("state"), "sched_detail": sstep.get("detail") or "",
            "reviewed": reviewed, "reviewed_by": actor(mark.get("by")) if reviewed else None,
            "reviewed_at": mark.get("at") if reviewed else None,
            "sched_reopened": (rv.get("crew_schedule") or {}).get("reason") if (sstep.get("state") == "done" or mark) else None,
            "offer_sent": sent_all, "offer_accepted": acc_all,
            "offers_waiting": sum(1 for o in offs if o["status"] == "sent"),
            "offers_to_approve": sum(1 for o in offs if o["status"] == "crew_accepted"),
            # per estimate x crew still to be paid (12/14): "2 of 3 estimates"
            "offer_n": len(stand), "offer_sent_n": sum(1 for s in stand.values() if s["status"] in SENTISH),
            "offer_acc_n": sum(1 for s in stand.values() if s["status"] == "accepted"),
            "has_lines": e in has_lines, "estimates": ests,
            "paid_full": paid_full, "paid_why": paid_why,
            "crews": crews,     # money per crew and job: the review's pay lines (computed on the page)
            "health": rj.get("status"),
            "owed": rj.get("owed") or 0.0,    # crew pay still to pay (books open)
        }

    # ---- Pay runs (12/15): from the same pay lines as Pay Fridays ----
    from . import service as S
    horizon = str(today + timedelta(weeks=S.RUN_WEEKS_AHEAD))
    sched_of = {s["id"]: s for s in R["scheds"]}
    job_paid, job_hz = defaultdict(float), defaultdict(float)
    for p in R["pairs"]:
        job_paid[p["e"]] += p["paid"]
        job_hz[p["e"]] += p["housing"]
    bill_by_id = {b["id"]: b for b in R["bills"]}
    runs = []
    for l in R["lines"]:
        rj = R["jobs"].get(l["e"]) or {}
        left = l["amount"] - l["got"]
        if rj.get("books_closed") or l["state"] not in RV.OWED or not l["date"] or l["date"] > horizon or not RV.owes(l):
            continue
        s = sched_of.get(l["sid"]) or {}
        hz = round(l["housing"] or 0, 2)
        runs.append({"id": l["id"], "date": l["date"], "k": l["k"], "send_invoice": l["inv"], "entity_id": l["e"],
                     "job": rj.get("name") or l["e"], "pm": rj.get("pm"), "crew": l["crew"], "amount": l["amount"],
                     "housing": hz, "labor": round(l["amount"] - hz, 2), "got": round(l["got"], 2), "left": round(left, 2),
                     "state": l["state"], "estimate": s.get("est"), "note": l["note"], "file": s.get("file"), "doc_id": s.get("doc_id"),
                     "paid_on_job": round(job_paid[l["e"]], 2), "budget": round((rj.get("labor_est") or 0) + job_hz[l["e"]], 2),
                     # 12/16 (Ashley): bills entered in QuickBooks for this payment, not paid yet
                     "billed": l.get("billed") or 0.0,
                     "open_bills": [{"doc": b["doc"], "date": b["date"], "due": b.get("due"), "open": b["open"]}
                                    for b in (bill_by_id.get(i) for i in l.get("open_bills") or []) if b]})
    runs.sort(key=lambda r: (r["date"], r["crew"], r["job"]))

    out = {**R, "runs": runs, "hub": {
        "projects": projects, "offers": log, "open_ids": open_e,
        "rules": {
            "open": "Open projects: running or not started, new jobs still on Project Setup's To do list, and finished jobs with crew pay still to pay (closed-out jobs, and jobs whose books are closed, are left out).",
            "needs_crew": "A project needs a crew unless every accepted estimate is pass-through or has no contract labor.",
            "offers": "Offer sent / accepted: every crew still to be paid on an accepted estimate has an offer for that estimate (Setup's \"not sent\" count); a job with no crew pay lines yet isn't counted; one whose crew pay is all paid needs no offer.",
            "reviewed": "Schedule reviewed: \"Crew payment schedule reviewed\" is marked in Project Setup and no change has reopened it.",
            "outside": "An offer recorded in Project Setup as sent outside the app (email, text, phone, the Drive sheet) is a real offer: it counts like any other and is tagged \"Outside the app\".",
            "paid_full": "Paid in full: QuickBooks has paid (a bill entered but not paid yet doesn't count) each crew at least its scheduled crew pay (within $250 or 1%) and every accepted estimate with contract labor has crew pay lines, or else the labor paid covers the accepted estimates' contract labor. These need confirming in Setup, not chasing; nothing is marked reviewed for you.",
        },
        "ms": round((time.time() - t0) * 1000),
    }}
    return out
