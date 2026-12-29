"""Project map (12/29, owner): every project as a point on a full-screen map (#/map).

GET /api/pm/map returns one row per project: the All projects list's stage, PMs,
crews, dates and contract value (portfolio.py, so the numbers agree with the
Projects dashboard) plus the site: the address on the PO line of its estimates
(the same one the job page shows, brief.py) and a point worked out from it on our own
server: the house number on its street (streets.py), else the ZIP code or city (geo.py).
No address is ever sent to a mapping service.

"by" says how exact the point is: address (the house number, estimated along its
block), street (the right street, not the number), zip (middle of the ZIP area), city
(middle of the city) or name (no address: the city in the project's name). Jobs with
none of them have no lat/lon. An address seen for the first time shows by its ZIP code
until the lookup finishes in the background, usually within a minute or two.
One cached payload serves everyone; ?fresh=1 rebuilds it.
"""
import logging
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
from app.pm import geo, portfolio, streets
from app.pm.brief import parse_po
from app.pm.dashboard import _cached

log = logging.getLogger("pm.map")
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


def _at(address, named, exact):
    """geo.locate's point, moved to the street address when that was found nearby."""
    p, x = geo.locate(address, near=named), exact.get(address)
    if p and x:
        p = {**p, "lat": x["lat"], "lon": x["lon"], "by": x["level"]}
    return p


def place(name, addresses, exact=None):
    """Where the job goes on the map, and anything about it worth checking."""
    out = {"addr": addresses[0] if addresses else None}
    named = geo.from_name(name)
    spots = [(a, p) for a in addresses for p in [_at(a, named, exact or {})] if p]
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
            same = {geo.split_address(q)[:2] for q, _ in spots} & {(named["city"], named["state"])}     # two towns share the name
            if d > FAR and not same:
                out["warn"] = f"The address on the estimate is about {round(d, -1):.0f} miles from {named['city']}, {named['state']}, the city in the job's name."
    elif named:
        out.update(lat=named["lat"], lon=named["lon"], by="name", st=named["state"])
    return out


def _exact(sites):
    """Street-level points for every site address; starts the lookup for new ones."""
    every = sorted({a for s in sites.values() for a in s})
    try:
        with engine.connect() as c:
            exact, missing = streets.points(c, every)
        if missing:
            with engine.begin() as c:
                missing = streets.from_seed(c, missing)
            with engine.connect() as c:
                exact, _ = streets.points(c, every)
        if missing:
            streets.fill_missing(then=lambda: _cache.update(at=0.0))
        return exact
    except Exception as e:  # noqa: BLE001 - the map still works from the ZIP codes
        log.warning("site points: %s", type(e).__name__)
        return {}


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
    exact, out = _exact(sites), []
    for j in all_["jobs"]:
        if re.match(r"\s*1000 -", j["name"]):      # unassigned costs, not a job (as on the dashboard)
            continue
        r = {"id": j["id"], "name": j["name"], "cust": j["cust"], "status": j["status"], "label": j["label"], "why": j["why"],
             "s": j["s"], "e": j["e"], "r": rng.get(j["id"]), "pms": j["pms"], "crews": j["crews"], "val": j["val"],
             **place(j["name"], sites.get(j["id"], []), exact)}
        out.append({k: v for k, v in r.items() if v not in (None, "", [])})
    return {"today": all_["today"], "jobs": out, "built_at": time.time()}


@router.get("/map")
def project_map(fresh: int = 0, user=Depends(require_capability(PAGE_PM_PORTAL))):
    if fresh:
        _cached(portfolio._cache, portfolio._lock, portfolio.build, 1)
    return _cached(_cache, _lock, build, fresh)
