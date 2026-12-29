"""Project map (12/29, owner): every project as a point on a full-screen map (#/map).

GET /api/pm/map returns one row per project: the All projects list's stage, PMs,
crews, dates and contract value (portfolio.py, so the numbers agree with the
Projects dashboard) plus the site: the address on the PO line of its estimates
(the same one the job page shows, brief.py) and a point worked out in geo.py from
its ZIP code or city. No address is ever sent to a mapping service.

"by" says how exact the point is: zip (middle of the ZIP area), city (middle of the
city) or name (no address: the city in the project's name). Jobs with none of them
have no lat/lon. One cached payload serves everyone; ?fresh=1 rebuilds it.
"""
import re
import threading
import time
from collections import defaultdict
from datetime import timedelta

from fastapi import APIRouter, Depends
from sqlalchemy import text

from app.auth import require_capability
from app.db import engine
from app.permissions import PAGE_PM_PORTAL
from app.pm import geo, portfolio
from app.pm.brief import parse_po
from app.pm.dashboard import _cached

router = APIRouter(prefix="/api/pm", tags=["pm-map"])

_cache = {"at": 0.0, "data": None}
_lock = threading.Lock()
ACCEPTED = ("Accepted", "Converted", "Closed")
FAR = 60      # miles between the address and the city in the project's name worth a check


def _sites(c):
    """{project: [address, ...]}: the accepted estimates' addresses; when a job has
    none, the ones on its other estimates (a canceled job, or one just being won)."""
    acc, other = defaultdict(list), defaultdict(list)
    for e, st, d in c.execute(text("""
        WITH latest AS (
          SELECT t.id, t.customer_qbo_id e, t.txn_status st, t.txn_date,
                 ROW_NUMBER() OVER (PARTITION BY t.customer_qbo_id, COALESCE(t.doc_number, t.qbo_id) ORDER BY t.id DESC) rn
          FROM qbo_transactions t JOIN qbo_customers q ON q.qbo_id = t.customer_qbo_id AND q.is_project = 1
          WHERE t.entity_type = 'Estimate')
        SELECT l.e, l.st, s.description FROM latest l JOIN qbo_sales_transaction_lines s ON s.transaction_id = l.id
        WHERE l.rn = 1 AND s.description REGEXP '^[[:space:]]*[Pp][.]?[[:space:]]?[Oo][.]?[[:space:]]*#'
        ORDER BY l.txn_date, l.id, s.line_num IS NULL, s.line_num, s.id""")).all():
        to = (acc if st in ACCEPTED else other)[str(e)]
        for s in (parse_po(d.strip()) or {}).get("sites", []):
            if s["address"] not in to:
                to.append(s["address"])
    return {e: acc.get(e) or other.get(e) or [] for e in {*acc, *other}}


def place(name, addresses):
    """Where the job goes on the map, and anything about it worth checking."""
    out = {"addr": addresses[0] if addresses else None}
    named = geo.from_name(name)
    spots = [(a, p) for a in addresses for p in [geo.locate(a, near=named)] if p]
    if spots:
        if named:       # two addresses: the one by the city in the job's name comes first
            spots.sort(key=lambda s: geo.miles((s[1]["lat"], s[1]["lon"]), (named["lat"], named["lon"])) > FAR)
        a, p = spots[0]
        out.update(addr=a, lat=p["lat"], lon=p["lon"], by=p["by"], st=p["state"])
        more = []
        for a2, p2 in spots[1:]:        # a second site, not the same one written another way
            if all(geo.miles((p2["lat"], p2["lon"]), (q["lat"], q["lon"])) > 5 for q in [p, *(m[1] for m in more)]):
                more.append((a2, p2))
        if more:
            out["more"] = [a2 for a2, _ in more]
        if named:
            d = min(geo.miles((q["lat"], q["lon"]), (named["lat"], named["lon"])) for q in [p, *(m[1] for m in more)])
            if d > FAR:
                out["warn"] = f"The address on the estimate is about {round(d, -1):.0f} miles from {named['city']}, {named['state']}, the city in the job's name."
    elif named:
        out.update(lat=named["lat"], lon=named["lon"], by="name", st=named["state"])
    return out


def build():
    all_ = _cached(portfolio._cache, portfolio._lock, portfolio.build, 0)
    with engine.connect() as c:
        sites = _sites(c)
        rng = defaultdict(list)
        for e, s, x, ov in c.execute(text("""
            SELECT qc.qbo_id, psi.start_date, psi.end_date, psi.overage_days
            FROM project_schedule_items psi JOIN projects p ON p.id = psi.project_id
            JOIN qbo_customers qc ON qc.id = p.qbo_customer_id
            WHERE psi.start_date IS NOT NULL AND psi.end_date IS NOT NULL AND COALESCE(psi.status, '') <> 'canceled'
            ORDER BY psi.start_date, psi.id""")).all():
            r = [str(s), str(x + timedelta(days=int(ov or 0)))]
            if r not in rng[str(e)]:
                rng[str(e)].append(r)
    out = []
    for j in all_["jobs"]:
        if re.match(r"\s*1000 -", j["name"]):      # unassigned costs, not a job (as on the dashboard)
            continue
        r = {"id": j["id"], "name": j["name"], "cust": j["cust"], "status": j["status"], "label": j["label"], "why": j["why"],
             "s": j["s"], "e": j["e"], "r": rng.get(j["id"]), "pms": j["pms"], "crews": j["crews"], "val": j["val"],
             **place(j["name"], sites.get(j["id"], []))}
        out.append({k: v for k, v in r.items() if v not in (None, "", [])})
    return {"today": all_["today"], "jobs": out, "built_at": time.time()}


@router.get("/map")
def project_map(fresh: int = 0, user=Depends(require_capability(PAGE_PM_PORTAL))):
    if fresh:
        _cached(portfolio._cache, portfolio._lock, portfolio.build, 1)
    return _cached(_cache, _lock, build, fresh)
