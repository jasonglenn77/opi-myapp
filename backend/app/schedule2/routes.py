"""Schedule2 (2026-12-04): the scheduling desk. Crews down the side, weeks
across, every dated job as a bar, and the won jobs with no dates in a side pane
to place.

  GET  /api/schedule2?start=&end=   crew companies (with how many crews each has),
                                    dated lines in the window, Setup's job rows, PMs
  POST /api/schedule2/place         {key, company_id, crews, start, end, pm_id}
                                    dates + crew (+ PM) for a won job with no dates

Placing goes through the same save paths Project Setup uses, so Setup, Schedules,
billing and crew pay all see it: the job's first undated package line gets the
dates and N crews of the company, each accepted estimate in that package gets
the company as its crew, and the PM (when picked) goes on those estimates.
"""
import json
from datetime import date, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app.audit import record_audit
from app.auth import require_capability
from app.db import engine
from app.permissions import can_edit_assignment, filter_visible

router = APIRouter(prefix="/api/schedule2", tags=["schedule2"])
CAP = "page.schedule"


def _x(sql, *names):
    q = text(sql)
    return q.bindparams(*[bindparam(n, expanding=True) for n in names]) if names else q


def _iso(v):
    return str(v)[:10] if v else None


def _json(v):
    if v is None:
        return []
    if isinstance(v, (bytes, bytearray)):
        v = v.decode("utf-8")
    if isinstance(v, str):
        try:
            return json.loads(v)
        except ValueError:
            return []
    return list(v)


def _lines(conn, start, end):
    """Dated, non-canceled lines touching the window. Crews, PMs and estimate
    numbers come from three grouped queries, not one subquery per line."""
    rows = [dict(r) for r in conn.execute(text("""
        SELECT psi.id, psi.start_date, psi.end_date, psi.status, psi.package_id,
               qc.id AS qbo_customer_id, qc.qbo_id AS pq, qc.display_name AS name
        FROM project_schedule_items psi
        JOIN projects p ON p.id = psi.project_id
        JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
        WHERE psi.start_date IS NOT NULL AND psi.end_date IS NOT NULL
          AND COALESCE(psi.status, '') <> 'canceled'
          AND psi.start_date <= :e AND psi.end_date >= :s
        ORDER BY psi.start_date, psi.id"""), {"s": start, "e": end}).mappings().all()]
    if not rows:
        return rows
    ids = [r["id"] for r in rows]
    slots, pms, ests = {}, {}, {}
    for r in conn.execute(_x("""
        SELECT swc.schedule_item_id AS sid, swc.slot_code AS slot,
               COALESCE(swc.company_id, wc.parent_id, wc.id) AS coid,
               COALESCE(ld.name, CASE WHEN wc.parent_id IS NOT NULL THEN wc.name END) AS lead_name
        FROM project_schedule_item_work_crews swc
        JOIN work_crews wc ON wc.id = swc.work_crew_id
        LEFT JOIN work_crews ld ON ld.id = swc.lead_crew_id
        WHERE swc.schedule_item_id IN :ids AND swc.unassigned_at IS NULL
        ORDER BY swc.is_primary DESC, swc.slot_code, swc.id""", "ids"), {"ids": ids}).mappings():
        slots.setdefault(r["sid"], []).append([r["slot"], r["lead_name"], int(r["coid"]) if r["coid"] else None])
    for r in conn.execute(_x("""
        SELECT spm.schedule_item_id AS sid, TRIM(CONCAT(COALESCE(pm.first_name, ''), ' ', COALESCE(pm.last_name, ''))) AS nm
        FROM project_schedule_item_project_managers spm
        JOIN project_managers pm ON pm.id = spm.project_manager_id
        WHERE spm.schedule_item_id IN :ids AND spm.unassigned_at IS NULL AND pm.is_active = 1
        ORDER BY spm.is_primary DESC, pm.id""", "ids"), {"ids": ids}).mappings():
        pms.setdefault(r["sid"], []).append(r["nm"])
    pk = sorted({r["package_id"] for r in rows if r["package_id"]})
    if pk:
        for r in conn.execute(_x("""
            SELECT ep.phase_id AS pid, GROUP_CONCAT(DISTINCT t.doc_number ORDER BY t.doc_number SEPARATOR ', ') AS docs
            FROM project_estimate_phase ep
            JOIN qbo_transactions t ON t.entity_type = 'Estimate' AND t.qbo_id = ep.estimate_qbo_id
            WHERE ep.phase_id IN :pk
              AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')), '') <> 'Rejected'
            GROUP BY ep.phase_id""", "pk"), {"pk": pk}).mappings():
            ests[r["pid"]] = r["docs"]
    for r in rows:
        r["slots"] = slots.get(r["id"], [])
        r["pms"] = pms.get(r["id"], [])
        r["ests"] = ests.get(r["package_id"]) or ""
    return rows


def _job(r):
    """A Setup queue row, cut down to what the schedule shows."""
    return {"key": r["key"], "pq": str(r["project_qbo_id"]) if r["project_qbo_id"] else None,
            "name": r["project_name"] or r["title"], "customer": r["customer"], "value": r["value"],
            "labor": r["labor_days"], "won": r["won"], "start": r["start"], "end": r["end"],
            "status": r["status"] or "not_started", "life": (r.get("life") or {}).get("status"),
            "pms": r["pms"], "crews": r["crews"], "done": r["done"], "total": r["total"],
            "open": [s["label"] for s in r["steps"] if s["state"] in ("todo", "waiting", "review")],
            "pass_through": bool(r.get("all_pass_through")),
            # 12/7: where "Suggest a slot" gets its crew count (the labor days above
            # are the Pipeline quote's; crews_est is the app estimate's crew count)
            "quote": r.get("quote_number"), "opp": r.get("opportunity_id"), "crews_est": None}


def _jobs(user):
    from app.setup import routes as SR
    try:
        q = SR.queue(scope="all", user=user)
    except HTTPException:
        return []        # no Setup access: the schedule still shows, with no tray
    jobs = [_job(r) for r in q["jobs"]]
    opps = sorted({int(j["opp"]) for j in jobs if j["opp"] and str(j["opp"]).isdigit()})
    if opps:
        with engine.connect() as conn:
            crews = {r["id"]: int(r["crew_count"]) for r in conn.execute(text(f"""
                SELECT o.id, e.crew_count FROM opportunities o JOIN estimates e ON e.id = o.app_estimate_id
                WHERE o.id IN ({",".join(str(i) for i in opps)}) AND e.crew_count > 0""")).mappings()}
        for j in jobs:
            if j["opp"] and str(j["opp"]).isdigit():
                j["crews_est"] = crews.get(int(j["opp"]))
    return jobs


@router.get("")
def schedule2(start: Optional[str] = None, end: Optional[str] = None, user=Depends(require_capability(CAP))):
    today = date.today()
    s = date.fromisoformat(start) if start else (today.replace(day=1) - timedelta(days=95)).replace(day=1)
    e = date.fromisoformat(end) if end else s + timedelta(days=380)
    with engine.connect() as conn:
        cos = [dict(r) for r in conn.execute(text("""
            SELECT id, name, COALESCE(crew_capacity, 0) AS cap FROM work_crews
            WHERE is_active = 1 AND parent_id IS NULL ORDER BY sort_order, name""")).mappings().all()]
        lines = _lines(conn, s.isoformat(), e.isoformat())
        pms = [dict(r) for r in conn.execute(text("""
            SELECT id, TRIM(CONCAT(COALESCE(first_name, ''), ' ', COALESCE(last_name, ''))) AS name
            FROM project_managers WHERE is_active = 1 ORDER BY first_name, last_name""")).mappings().all()]
    lines = filter_visible(lines, user, key="qbo_customer_id")
    jobs = _jobs(user) if "page.assignment" in (user.get("capabilities") or set()) else []
    return {
        "asof": today.isoformat(), "start": s.isoformat(), "end": e.isoformat(),
        "cos": [{"id": c["id"], "name": c["name"], "cap": int(c["cap"] or 0)} for c in cos],
        "asg": [{"id": l["id"], "pq": str(l["pq"]), "name": l["name"], "s": _iso(l["start_date"]), "e": _iso(l["end_date"]),
                 "st": l["status"] or "not_started", "slots": l["slots"], "pms": l["pms"], "ests": l["ests"]} for l in lines],
        "jobs": jobs, "pm_list": pms,
        "can_place": "page.assignment" in (user.get("capabilities") or set()),
    }


class PlaceIn(BaseModel):
    key: str
    company_id: int
    crews: int = 1
    start: str
    end: str
    pm_id: Optional[int] = None


@router.post("/place")
def place(req: PlaceIn, user=Depends(require_capability("page.assignment"))):
    """Dates and crew for a won job with no dates, through Setup's own save
    paths. Only an undated package is touched: a job with dates is moved in
    Project Setup, where each range and its crew is edited."""
    from app.packages import service as S
    from app.packages.routes import _write_crew
    from app.projects.routes import ScheduleItemSaveRequest
    from app.projects.service import get_assignment_bundle, save_schedule_item
    from app.billing import passthrough as PT

    eid = req.key
    if not eid or eid.startswith("opp:"):
        raise HTTPException(400, "Create the job's QuickBooks project first (Project Setup), then place it")
    try:
        sd, ed = date.fromisoformat(req.start), date.fromisoformat(req.end)
    except ValueError:
        raise HTTPException(400, "Start and end must be dates")
    if ed < sd:
        raise HTTPException(400, "The end date is before the start date")
    n = max(1, min(int(req.crews or 1), 12))
    with engine.begin() as conn:
        pr = conn.execute(text("SELECT id, display_name FROM qbo_customers WHERE qbo_id = :e"), {"e": eid}).mappings().first()
        if not pr:
            raise HTTPException(404, "Project not found")
        if not can_edit_assignment(user, pr["id"]):
            raise HTTPException(403, "You can't edit this project's schedule")
        co = conn.execute(text("SELECT id, name FROM work_crews WHERE id = :c AND parent_id IS NULL AND is_active = 1"),
                          {"c": req.company_id}).mappings().first()
        if not co:
            raise HTTPException(400, "Pick a crew company")
        b = S.bundle(conn, eid)
        pt = PT.ids(conn, eid)
        ests = {e["qbo_id"]: e for e in b["estimates"]}
        work = [p for p in b["packages"]
                if any(ests[q]["accepted"] and q not in pt for q in p["estimates"] if q in ests)]
        pkg = next((p for p in work if not p["has_dates"]), None)
        if not pkg:
            raise HTTPException(409, "This job already has dates. Change them in Project Setup.")
        if not pkg["line_ids"]:
            S.add_line(conn, eid, pkg["id"])
    ab = get_assignment_bundle(int(pr["id"]))
    line = next((it for it in ab.get("schedule_items", []) if it.get("package_id") == pkg["id"]
                 and not it.get("start_date") and (it.get("status") or "") != "canceled"), None)
    if not line:
        raise HTTPException(409, "No open line on this job to date. Open it in Project Setup.")
    cur_pm = [int(a["project_manager_id"]) for a in line.get("active_project_managers") or []]
    pm_ids = [req.pm_id] if req.pm_id else cur_pm
    entries = [{"company_id": co["id"], "lead_crew_id": None, "slot_code": None, "is_primary": i == 0} for i in range(n)]
    try:
        save_schedule_item(req=ScheduleItemSaveRequest(
            schedule_item_id=line["id"], qbo_customer_id=int(pr["id"]), status=line.get("status") or "not_started",
            start_date=sd.isoformat(), end_date=ed.isoformat(),
            wire_guidance=int(line.get("wire_guidance") or 0), travel_days=int(line.get("travel_days") or 0),
            overage_days=int(line.get("overage_days") or 0), equipment_type=line.get("equipment_type"),
            project_manager_ids=pm_ids, primary_project_manager_id=(pm_ids[0] if pm_ids else None),
            crew_assignments=entries, notes=line.get("notes"), non_working=line.get("non_working")),
            actor_user_id=int(user["id"]))
    except ValueError as e:
        raise HTTPException(400, str(e))
    targets = [ests[q] for q in pkg["estimates"] if q in ests and ests[q]["accepted"] and q not in pt]
    with engine.begin() as conn:
        for e in targets:
            _write_crew(conn, eid, e, co["id"])
        if req.pm_id:
            S.set_pm(conn, eid, [e["qbo_id"] for e in targets], req.pm_id)
    S.sync_lines(eid, int(user["id"]), package_ids={pkg["id"]})
    record_audit(user, "schedule2.place", "project", eid, pr["display_name"],
                 {"line": line["id"], "start": sd.isoformat(), "end": ed.isoformat(), "company": co["name"],
                  "crews": n, "pm_id": req.pm_id, "estimates": [e["doc_number"] for e in targets]})
    return {"ok": True, "line_id": line["id"], "estimates": [e["doc_number"] for e in targets]}
