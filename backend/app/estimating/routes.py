"""
Estimating (new) — the one-page guided tool at #/estimating (12/5, v1).

Walks an estimator from "RFQ email received" to "estimate delivered". It does NOT
price anything itself: the quote it builds is a normal estimate (estimates +
quote_metric_sets + quote_metric_lines) created through the Pipeline's own
create-opportunity + start-quote path, edited through the existing /api/estimates
and /api/quoting endpoints, priced in the browser by the validated engine
(frontend/src/utils/qm-rollup.js) and delivered through the existing /pdf + pipeline
sync + lock calls. This package only adds:

  GET    /api/estimating/status              is Claude set up (ANTHROPIC_API_KEY)?
  GET    /api/estimating/sessions            recent guided sessions
  POST   /api/estimating/sessions            new session (optionally on an existing quote)
  GET    /api/estimating/sessions/{id}
  PATCH  /api/estimating/sessions/{id}       step / title / data (shallow merge)
  DELETE /api/estimating/sessions/{id}       delete an unsent estimate (its quote goes inactive)
  POST   /api/estimating/sessions/{id}/start create the Pipeline row + quote (or attach one)
  POST   /api/estimating/read-rfq            Claude reads pasted text + attachments
  GET    /api/estimating/practice            travel hours + extra time OPI's workbooks used
  GET    /api/estimating/similar             similar past jobs from the Pipeline history

Session `data` (JSON) holds the intake: {"rfq": {...}, "f": {...answers...},
"asked": {...}, "acknowledged": {...}, "scope_applied": bool}.
"""
import json
import math
import os
import re
from functools import lru_cache
from typing import List, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from pydantic import BaseModel
from sqlalchemy import text

from app.audit import record_audit
from app.auth import require_capability
from app.db import engine
from app.estimating import rfq_reader
from app.opportunities.routes import OpportunityIn, create_opportunity, start_quote

router = APIRouter(prefix="/api/estimating", tags=["estimating"])
CAP = "page.estimate"


def _session_row(r) -> dict:
    data = r["data"]
    if isinstance(data, (bytes, str)):
        try:
            data = json.loads(data)
        except ValueError:
            data = {}
    return {
        "id": r["id"], "title": r["title"], "step": r["step"], "intake_mode": r["intake_mode"],
        "estimate_id": r["estimate_id"], "opportunity_id": r["opportunity_id"],
        "data": data or {},
        "quote_number": r.get("quote_number"), "customer_name": r.get("customer_name"),
        "contract_value": float(r["contract_value"]) if r.get("contract_value") is not None else None,
        "opp_status": r.get("opp_status"), "locked": bool(r.get("locked")) if r.get("locked") is not None else False,
        "created_by": r.get("created_by"),
        "created_at": str(r["created_at"]) if r["created_at"] else None,
        "updated_at": str(r["updated_at"]) if r["updated_at"] else None,
    }


_SESSION_SELECT = """
    SELECT s.id, s.title, s.step, s.intake_mode, s.estimate_id, s.opportunity_id, s.data,
           s.created_at, s.updated_at,
           e.quote_number, e.locked, COALESCE(o.contract_value, e.contract_value) AS contract_value,
           o.status AS opp_status, qc.display_name AS customer_name,
           TRIM(CONCAT(COALESCE(u.first_name,''),' ',COALESCE(u.last_name,''))) AS created_by
    FROM estimating_sessions s
    LEFT JOIN estimates e ON e.id = s.estimate_id
    LEFT JOIN opportunities o ON o.id = s.opportunity_id
    LEFT JOIN qbo_customers qc ON qc.id = COALESCE(e.qbo_customer_id, o.qbo_customer_id)
    LEFT JOIN users u ON u.id = s.created_by_user_id
"""


def _get_session(conn, sid: int) -> dict:
    r = conn.execute(text(_SESSION_SELECT + " WHERE s.id = :id"), {"id": sid}).mappings().first()
    if not r:
        raise HTTPException(status_code=404, detail="Estimating session not found")
    return _session_row(r)


@router.get("/status")
def status(_user=Depends(require_capability(CAP))):
    return {"claude_ready": rfq_reader.claude_configured(), "model": rfq_reader.MODEL}


@router.get("/sessions")
def list_sessions(limit: int = 30, estimate_id: Optional[int] = None, _user=Depends(require_capability(CAP))):
    # estimate_id: the session for one quote (the old Estimate page's "Back to
    # Estimating (new)" link, 2026-12-07)
    limit = max(1, min(int(limit or 30), 200))
    where, params = "", {"n": limit}
    if estimate_id:
        where, params["e"] = " WHERE s.estimate_id = :e", int(estimate_id)
    with engine.connect() as conn:
        rows = conn.execute(text(_SESSION_SELECT + where + " ORDER BY s.updated_at DESC, s.id DESC LIMIT :n"),
                            params).mappings().all()
    return {"sessions": [_session_row(r) for r in rows]}


class SessionIn(BaseModel):
    title: Optional[str] = None
    estimate_id: Optional[int] = None      # open an existing quote in the guided tool
    data: Optional[dict] = None


@router.post("/sessions")
def create_session(body: SessionIn, user=Depends(require_capability(CAP))):
    data = body.data or {}
    opp_id = None
    title = body.title
    step = 1
    with engine.begin() as conn:
        if body.estimate_id:
            est = conn.execute(text("""
                SELECT e.id, e.opportunity_id, e.quote_description, e.project_city, e.project_state,
                       e.contact_id, e.date_of_request, e.start_date, qc.qbo_id AS customer_qbo_id,
                       qc.display_name AS customer_name
                FROM estimates e LEFT JOIN qbo_customers qc ON qc.id = e.qbo_customer_id
                WHERE e.id = :id"""), {"id": body.estimate_id}).mappings().first()
            if not est:
                raise HTTPException(status_code=404, detail="Estimate not found")
            existing = conn.execute(text(
                "SELECT id FROM estimating_sessions WHERE estimate_id=:e ORDER BY id DESC LIMIT 1"),
                {"e": est["id"]}).scalar()
            if existing:
                return {"session": _get_session(conn, existing)}
            opp_id = est["opportunity_id"]
            title = title or est["quote_description"]
            step = 3
            f = data.setdefault("f", {})
            f.update({k: v for k, v in {
                "project_title": est["quote_description"], "city": est["project_city"],
                "state": est["project_state"], "contact_id": est["contact_id"],
                "customer_qbo_id": est["customer_qbo_id"], "customer_name": est["customer_name"],
                "rfq_received_date": str(est["date_of_request"]) if est["date_of_request"] else None,
                "requested_start_date": str(est["start_date"]) if est["start_date"] else None,
            }.items() if v})
            data.setdefault("rfq", {"mode": "existing"})
        res = conn.execute(text("""
            INSERT INTO estimating_sessions (title, step, intake_mode, estimate_id, opportunity_id, data, created_by_user_id)
            VALUES (:t, :step, :mode, :e, :o, :d, :u)
        """), {"t": (title or None), "step": step, "mode": (data.get("rfq") or {}).get("mode"),
               "e": body.estimate_id, "o": opp_id, "d": json.dumps(data), "u": user.get("id")})
        return {"session": _get_session(conn, res.lastrowid)}


@router.get("/sessions/{sid}")
def get_session(sid: int, _user=Depends(require_capability(CAP))):
    with engine.connect() as conn:
        return {"session": _get_session(conn, sid)}


class SessionPatch(BaseModel):
    title: Optional[str] = None
    step: Optional[int] = None
    intake_mode: Optional[str] = None
    data: Optional[dict] = None            # top-level keys replace; "f" is merged key by key


@router.patch("/sessions/{sid}")
def patch_session(sid: int, body: SessionPatch, _user=Depends(require_capability(CAP))):
    fields = body.model_dump(exclude_unset=True)
    with engine.begin() as conn:
        cur = _get_session(conn, sid)
        sets, params = [], {"id": sid}
        if "title" in fields:
            sets.append("title = :title")
            params["title"] = (fields["title"] or "")[:255] or None
        if fields.get("step"):
            sets.append("step = :step")
            params["step"] = max(1, min(int(fields["step"]), 6))
        if "intake_mode" in fields and fields["intake_mode"] in (None, "claude", "manual", "existing"):
            sets.append("intake_mode = :mode")
            params["mode"] = fields["intake_mode"]
        if fields.get("data"):
            data = dict(cur["data"] or {})
            for k, v in fields["data"].items():
                if k in ("f", "asked", "acknowledged") and isinstance(v, dict):
                    merged = dict(data.get(k) or {})
                    merged.update(v)
                    data[k] = merged
                else:
                    data[k] = v
            sets.append("data = :data")
            params["data"] = json.dumps(data)
        if sets:
            conn.execute(text(f"UPDATE estimating_sessions SET {', '.join(sets)} WHERE id = :id"), params)
        return {"session": _get_session(conn, sid)}


@router.delete("/sessions/{sid}")
def delete_session(sid: int, user=Depends(require_capability(CAP))):
    """Delete an estimate in progress (2026-12-30, Luke #42). If this tool opened a quote
    for it, the quote comes off the Pipeline too: made inactive, not erased, so "Show
    inactive > Reactivate" brings it back. A sent quote can't be deleted."""
    with engine.begin() as conn:
        s = _get_session(conn, sid)
        if s["locked"] or s["opp_status"] in ("sent", "won", "lost", "declined"):
            raise HTTPException(status_code=409, detail="This quote was sent, so it stays. Mark it inactive on the Pipeline instead.")
        off = conn.execute(text("""UPDATE opportunities SET active = 0 WHERE id = :o AND source = 'Estimating tool'
            AND status = 'quoting' AND active = 1"""), {"o": s["opportunity_id"] or 0}).rowcount
        n = conn.execute(text("DELETE FROM estimating_sessions WHERE id=:id"), {"id": sid}).rowcount
    if not n:
        raise HTTPException(status_code=404, detail="Estimating session not found")
    record_audit(user, "estimating.delete", "estimating_session", sid, s["title"] or "Untitled RFQ",
                 {"quote_number": s["quote_number"], "off_pipeline": bool(off)})
    return {"ok": True, "off_pipeline": bool(off)}


class StartIn(BaseModel):
    customer_qbo_id: Optional[str] = None
    contact_id: Optional[int] = None
    title: Optional[str] = None
    rfq_received_date: Optional[str] = None
    target_start_date: Optional[str] = None
    target_end_date: Optional[str] = None
    city: Optional[str] = None
    state: Optional[str] = None
    notes: Optional[str] = None
    opportunity_id: Optional[int] = None   # an RFQ already logged on the Pipeline


@router.post("/sessions/{sid}/start")
def start_session_quote(sid: int, body: StartIn, user=Depends(require_capability(CAP))):
    """Create (or attach) the Pipeline row and its quote, through the Pipeline's
    own functions so the quote is indistinguishable from one started there."""
    with engine.connect() as conn:
        sess = _get_session(conn, sid)
    if sess["estimate_id"]:
        return {"estimate_id": sess["estimate_id"], "opportunity_id": sess["opportunity_id"],
                "quote_number": sess["quote_number"], "created": False}
    opp_id = body.opportunity_id
    if opp_id:
        with engine.connect() as conn:
            o = conn.execute(text("SELECT id, app_estimate_id FROM opportunities WHERE id=:id"),
                             {"id": opp_id}).mappings().first()
        if not o:
            raise HTTPException(status_code=404, detail="Pipeline row not found")
        est_id = o["app_estimate_id"]
        if not est_id:
            est_id = start_quote(opp_id, user=user)["estimate_id"]
    else:
        if not body.customer_qbo_id:
            raise HTTPException(status_code=400, detail="Pick the customer first.")
        opp = create_opportunity(OpportunityIn(
            customer_qbo_id=body.customer_qbo_id, contact_id=body.contact_id,
            title=(body.title or None), source="Estimating tool",
            rfq_received_date=body.rfq_received_date or None,
            target_start_date=body.target_start_date or None,
            target_end_date=body.target_end_date or None,
            notes=(body.notes or None),
        ), user=user)["opportunity"]
        opp_id = opp["id"]
        with engine.begin() as conn:
            # The intake form has no city/state; start_quote copies them onto the quote.
            conn.execute(text("UPDATE opportunities SET city=:c, state=:s WHERE id=:id"),
                         {"c": (body.city or None), "s": (body.state or None), "id": opp_id})
        est_id = start_quote(opp_id, user=user)["estimate_id"]
    with engine.begin() as conn:
        conn.execute(text("UPDATE estimating_sessions SET estimate_id=:e, opportunity_id=:o WHERE id=:id"),
                     {"e": est_id, "o": opp_id, "id": sid})
        qn = conn.execute(text("SELECT quote_number FROM estimates WHERE id=:e"), {"e": est_id}).scalar()
    return {"estimate_id": est_id, "opportunity_id": opp_id, "quote_number": qn, "created": True}


# ── Claude reads the RFQ ──────────────────────────────────────────────────────
def _catalog(conn) -> list[dict]:
    return [dict(r) for r in conn.execute(text(
        "SELECT id, category, item_name, unit FROM productivity_rates ORDER BY category, sort_order, id"
    )).mappings().all()]


@router.post("/read-rfq")
async def read_rfq(text_in: str = Form("", alias="text"), files: List[UploadFile] = File(default=[]),
                   _user=Depends(require_capability(CAP))):
    if not rfq_reader.claude_configured():
        # Checked before reading the uploads so nothing is processed for nothing.
        return {"ok": False, "reason": "not_configured",
                "message": "Reading RFQs with Claude isn't set up on this server yet. Type the values instead."}
    blobs = []
    for f in files or []:
        data = await f.read()
        if data:
            blobs.append((f.filename or "attachment", data))
    with engine.connect() as conn:
        catalog = _catalog(conn)
    from starlette.concurrency import run_in_threadpool
    return await run_in_threadpool(rfq_reader.read_rfq, text_in, blobs, catalog)


# ── What OPI's own workbooks did on jobs like this ───────────────────────────
@lru_cache(maxsize=1)
def _practice_rows() -> tuple:
    """practice.json: one row per past quoting workbook (no customer names)."""
    with open(os.path.join(os.path.dirname(__file__), "practice.json"), encoding="utf-8") as f:
        return tuple(dict(zip(("quote", "city", "state", "hours", "extra", "kind", "cold", "days"), r))
                     for r in json.load(f)["rows"])


def _mid(v: list) -> float:
    v = sorted(v)
    return v[len(v) // 2] if len(v) % 2 else (v[len(v) // 2 - 1] + v[len(v) // 2]) / 2


def _g(v: float) -> str:
    return f"{v:.2f}".rstrip("0").rstrip(".")


def practice_for(city: str, state: str, work: list, cold: bool, days: float = 0, skip: Optional[str] = None) -> dict:
    """Travel hours and extra time OPI used before, in words an estimator can act on.
    `skip` leaves one quote out (used when testing the tool against that quote)."""
    rows = [r for r in _practice_rows() if r["quote"] != str(skip or "")]
    out = {"travel": "", "travel_hours": None, "adder": "", "adder_pct": None}
    st, ct = (state or "").strip().upper(), re.sub(r"[^a-z]", "", (city or "").lower())
    here = [r["hours"] for r in rows if r["state"].upper() == st and ct and re.sub(r"[^a-z]", "", r["city"].lower()) == ct]
    near = [r["hours"] for r in rows if st and r["state"].upper() == st]
    rule = "Over 1 hour uses the out-of-town labor rate and adds lodging and travel days."
    if here:
        lo, hi = min(here), max(here)
        out["travel_hours"] = _mid(here)
        out["travel"] = (f"OPI's {'last quote' if len(here) == 1 else f'{len(here)} past quotes'} for {city.strip()} used "
                         f"{_g(lo) if lo == hi else f'{_g(lo)} to {_g(hi)}'} hour{'' if lo == hi == 1 else 's'}. {rule}")
    elif len(near) >= 2:
        out["travel_hours"] = _mid(near)
        out["travel"] = (f"No past quote for {city.strip() or 'this city'}. OPI's {len(near)} {st} quotes used "
                         f"{_g(min(near))} to {_g(max(near))} hours. {rule}")
    w = set(work or [])
    kind = ("relocation" if w & {"relocation", "reconfiguration"} or {"removal", "new_install"} <= w
            else "teardown" if "removal" in w else "install")
    label = {"relocation": "teardown-and-install and relocation", "teardown": "teardown", "install": "install"}[kind]
    same = [r for r in rows if r["kind"] == kind]
    # Bigger jobs carry more extra time than one-day jobs, so compare with jobs of a similar size.
    for lo, hi, size in ((0, 1, "of a day or less"), (1, 3, "of 1 to 3 days"), (3, 15, "of 3 to 15 days"), (15, 1e9, "over 15 days")):
        near = [r for r in same if lo < r["days"] <= hi]
        if lo < (days or 0) <= hi and len(near) >= 8:
            same, label = near, f"{label} quotes {size}".replace("quotes quotes", "quotes")
            break
    else:
        label += " quotes"
    pool = [r["extra"] for r in same]
    if len(pool) >= 5:
        n, mid = len(pool), _mid(pool)
        low, high = sum(1 for x in pool if x <= 5), sum(1 for x in pool if x >= 20)
        out["adder_pct"] = mid
        out["adder"] = (f"On {n} past {label}, the middle was {_g(mid)}%: {low} used 5% or less, {n - low - high} between, "
                        f"and {high} used 20% or more. Go higher for a live building, a tight site or unknowns.")
        if cold:
            c = [r["extra"] for r in rows if r["cold"]]
            if len(c) >= 5:
                out["adder"] += f" The {len(c)} freezer jobs ran from {_g(min(c))}% to {_g(max(c))}%, on top of the freezer's own factor."
    return out


@router.get("/practice")
def practice(city: str = "", state: str = "", work: str = "", cold: str = "", days: float = 0,
             _user=Depends(require_capability(CAP))):
    return practice_for(city, state, [w for w in work.split(",") if w], cold == "1", days)


# ── Similar past jobs (Pipeline history) ─────────────────────────────────────
_STOP = {"the", "and", "for", "with", "install", "installation", "rack", "racking", "of", "in", "at",
         "to", "a", "an", "new", "quote", "job", "project", "inc", "llc", "co", "tx"}


def _tokens(s: str) -> set:
    return {w for w in re.findall(r"[a-z0-9]+", (s or "").lower()) if len(w) > 2 and w not in _STOP}


def _closeness(a, b) -> float:
    """1.0 when equal, 0 at 2.5x apart (log scale)."""
    if not a or not b or a <= 0 or b <= 0:
        return 0.0
    return max(0.0, 1.0 - abs(math.log(a / b)) / math.log(2.5))


@router.get("/similar")
def similar_jobs(customer_qbo_id: Optional[str] = None, state: Optional[str] = None,
                 city: Optional[str] = None, labor_days: Optional[float] = None,
                 value: Optional[float] = None, title: Optional[str] = None,
                 work: Optional[str] = None, exclude_opp: Optional[int] = None,
                 limit: int = 8, _user=Depends(require_capability(CAP))):
    """Past Pipeline jobs most like this one: same customer, same state/city, close
    labor days and value, overlapping job-title words. Read-only; no model."""
    limit = max(1, min(int(limit or 8), 20))
    with engine.connect() as conn:
        cust_id = None
        if customer_qbo_id:
            cust_id = conn.execute(text("SELECT id FROM qbo_customers WHERE qbo_id=:q"),
                                   {"q": str(customer_qbo_id)}).scalar()
        rows = conn.execute(text("""
            SELECT o.id, o.qbo_customer_id, COALESCE(qc.display_name, o.customer_name_raw) AS customer_name,
                   o.title, o.city, o.state, o.status, o.contract_value, o.labor_days, o.travel_days,
                   o.ohp_pct, o.quote_number, o.rfq_received_date, o.app_estimate_id
            FROM opportunities o LEFT JOIN qbo_customers qc ON qc.id = o.qbo_customer_id
            WHERE o.contract_value > 0 AND (:x IS NULL OR o.id <> :x)
              AND (o.qbo_customer_id = :cid OR o.state = :st OR o.labor_days BETWEEN :lo AND :hi)
            ORDER BY COALESCE(o.rfq_received_date, DATE(o.created_at)) DESC
            LIMIT 1500
        """), {"x": exclude_opp, "cid": cust_id or -1, "st": (state or "").strip() or "__",
               "lo": (labor_days or 0) / 2.5 if labor_days else -1,
               "hi": (labor_days or 0) * 2.5 if labor_days else -1}).mappings().all()
        cust_stats = None
        if cust_id:
            s = conn.execute(text("""
                SELECT SUM(status='won') w, SUM(status IN ('lost','declined')) l, COUNT(*) n
                FROM opportunities WHERE qbo_customer_id = :cid
            """), {"cid": cust_id}).mappings().first()
            decided = int(s["w"] or 0) + int(s["l"] or 0)
            cust_stats = {"quotes": int(s["n"] or 0), "won": int(s["w"] or 0),
                          "win_rate": round(float(s["w"] or 0) / decided, 3) if decided else None}
    want = _tokens(f"{title or ''} {work or ''}")
    scored = []
    for r in rows:
        why, score = [], 0.0
        if cust_id and r["qbo_customer_id"] == cust_id:
            score += 3
            why.append("Same customer")
        if state and (r["state"] or "").upper() == state.upper():
            score += 1
            if city and (r["city"] or "").lower() == city.lower():
                score += 1
                why.append("Same city")
            else:
                why.append("Same state")
        ld = float(r["labor_days"]) if r["labor_days"] is not None else None
        cv = float(r["contract_value"]) if r["contract_value"] is not None else None
        c_ld = _closeness(labor_days, ld)
        if c_ld > 0:
            score += 2.5 * c_ld
            if c_ld > 0.6:
                why.append("Similar labor days")
        c_v = _closeness(value, cv)
        if c_v > 0:
            score += 1.5 * c_v
            if c_v > 0.6:
                why.append("Similar price")
        if want:
            have = _tokens(r["title"])
            j = len(want & have) / max(1, len(want | have))
            if j > 0:
                score += 3 * j
                why.append("Similar work")
        if r["status"] == "won":
            score += 0.3
        if score <= 0.5:
            continue
        scored.append((score, r, why))
    scored.sort(key=lambda t: -t[0])
    top = scored[:limit]
    jobs = [{
        "id": r["id"], "customer_name": r["customer_name"], "title": r["title"],
        "city": r["city"], "state": r["state"], "status": r["status"],
        "contract_value": float(r["contract_value"]) if r["contract_value"] is not None else None,
        "labor_days": float(r["labor_days"]) if r["labor_days"] is not None else None,
        "ohp_pct": float(r["ohp_pct"]) if r["ohp_pct"] is not None else None,
        "quote_number": r["quote_number"], "app_estimate_id": r["app_estimate_id"],
        "rfq_received_date": str(r["rfq_received_date"]) if r["rfq_received_date"] else None,
        "why": why, "score": round(s, 2),
    } for s, r, why in top]
    # Price per labor day across the matches (won jobs first, else all matches).
    def per_day(js):
        v = sorted(j["contract_value"] / j["labor_days"] for j in js
                   if j["labor_days"] and j["labor_days"] > 0 and j["contract_value"])
        return round(v[len(v) // 2], 2) if v else None
    won = [j for j in jobs if j["status"] == "won"]
    return {"jobs": jobs, "customer": cust_stats,
            "median_price_per_labor_day": per_day(won) or per_day(jobs),
            "median_basis": "won" if per_day(won) else ("all" if jobs else None)}
