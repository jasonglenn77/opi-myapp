"""Schedule-driven cash forecast (Phase 3b).

Aggregates every project's per-estimate billing schedules — the SAME schedules
shown on each project's Billing & Schedule tab — into the company forecast, so
"forecast = sum of every project's tab."

Only the **scheduled** tier of each project is contributed here (cash not yet in
QuickBooks): the *committed* tier (open QBO invoices/bills) is already counted by
the QBO-driven committed layer in service.generate_forecast, so taking only the
scheduled tier avoids double-counting a bill/invoice that's already booked.

The rules are written out in docs/cashflow-rules.md (12/22, agreed with the owner);
keep that file and the Cash Flow page's info panel in step with this one.

Placement:
  - dated within the horizon            -> its week
  - date passed, still owed             -> Past due. Crew pay counts in the balance;
                                           planned invoices never sent and planned
                                           expenses are shown, not counted
  - dated past the horizon              -> `beyond`
  - no date, or estimate not planned    -> Not scheduled
"""
from datetime import date, timedelta

from sqlalchemy import bindparam, text

from app.db import engine

EPS = 0.5
WEEK_END_WEEKDAY = 4  # Friday

# Bump when _project_events' OUTPUT changes: the per-project cache keys on
# schedule-row timestamps, so a logic change alone wouldn't invalidate it. A
# mismatch wipes project_cash_cache + marks the singleton cache stale (no
# manual clear needed on deploy).
LOGIC_VERSION = "2026-12-29.rows-listed"   # 12/29: expense rows of a type with no saved item count on their dates. Before: 12/22: crew pay burns down per crew on this job's own bills; over the estimate, rows still ahead count in full; per-job check. Before: 12/17: every estimate amount counted (max(estimate, plans) - QuickBooks; the rest "Not scheduled"); QuickBooks syncs refresh jobs. Before: 12/15 (#58/#59): older crew pay schedules not tied to a current estimate don't count. Before: 2026-12-11 per-crew pay lines (line crew); crew-billed lodging burns down planned housing, not the Lodging expense; Pending/Rejected estimates not counted
_PAID_STATUSES = ("paid", "realized", "complete", "completed")


def _iso(d):
    """Normalize a date/datetime/str to a YYYY-MM-DD string (or None)."""
    if not d:
        return None
    if isinstance(d, str):
        return d[:10]
    return d.isoformat()[:10]


def _next_weekday(d: date, weekday: int) -> date:
    return d + timedelta(days=(weekday - d.weekday()) % 7)


def _candidate_project_ids(conn):
    """Projects that can contribute forward cash (projects/books.py, 2026-11-15):
    any assignment row not completed/canceled; or finished on/after Oct 1 2026
    and not closed out yet; or an older finished job someone included. Their
    open QBO invoices/bills are counted by the committed layers either way."""
    from app.projects import books as BK
    return BK.forecast_candidates(conn)


def _project_events(conn, entity_id, force_open=False):
    """The scheduled-tier forward cash events for one project, reusing the exact
    per-project compose pipeline (so the numbers match the Billing tab).
    force_open: compute as if the books were open (Closeout's "what including
    this older job would add" preview; run it in a rolled-back transaction)."""
    import app.billing.routes as B

    ctx = B._project_ctx(conn, entity_id)
    if not ctx:
        return None
    meta = B._project_meta(conn, entity_id) or {}

    # create-if-missing (same order as get_bundle) — generates schedules for
    # projects never opened in the Billing tab.
    B._ensure_estimate_billing(conn, entity_id, B._default_crew_for_project(conn, entity_id, meta))
    B._ensure_invoice_schedules(conn, entity_id, ctx)
    B._ensure_crew_schedules(conn, entity_id, ctx, meta)
    B._ensure_expense_items(conn, entity_id, ctx)
    B._ensure_expense_installments(conn, entity_id, ctx)

    op_status = B._canonical_status(conn, entity_id)
    from app.projects import books as BK
    books_closed = False if force_open else BK.books_closed(conn, entity_id, op_status)   # 2026-11-15 rule
    if books_closed:
        return None  # trust actuals; nothing scheduled remains
    has_dates = bool(ctx.get("start_date") and ctx.get("job_end"))

    cvi = B._all_crew_vendor_ids(conn, entity_id)
    est = B._compose_estimates(conn, entity_id)
    crew = B._compose_crew(conn, entity_id, meta, cvi, books_closed)
    exp = B._compose_expenses(conn, entity_id, books_closed,
                              B._pd(ctx.get("start_date")), B._pd(ctx.get("job_end")))

    events, backlog_in, backlog_out = [], 0.0, 0.0
    # 2026-12-04 (#38): pass-through estimates (a permit billed and paid straight
    # back out) aren't forecast until invoiced; then a bill for the invoiced
    # amount is planned after the customer pays (billing/passthrough.py)
    from app.billing import passthrough as PT
    pt = PT.ids(conn, entity_id)

    # Inflow: the still-to-BILL portion of each invoice milestone, on its DUE date,
    # using the SAME per-estimate burn-down the Billing tab shows — each estimate's
    # milestones are burned down against ITS OWN linked invoices — so cash-flow and
    # Billing always agree. `remaining` is the un-invoiced (to-bill) part at the
    # dollar level; the already-invoiced part is on the grid via the committed A/R
    # layer (open invoices) or realized in Actuals (paid). This is exact even when a
    # milestone straddles the boundary, and it never mis-attributes across estimates
    # the way a single project-wide pool would.
    # Date precedence (0058): the office's expected-paid date wins when set —
    # it's the realistic "cash lands" date — else due date, else invoice date.
    # NOTE: changing THIS code does not invalidate project_cash_cache /
    # cashflow_schedule_cache (they key on schedule-row timestamps) — a deploy
    # that changes this logic must also clear both cache tables.
    # 2026-12-17 (owner rule): nothing estimated is ever left out. For each of
    # invoices, contract labor and each expense category, what the forecast
    # carries is   max(estimate, what the plans add up to) - what QuickBooks shows.
    # The plans' unpaid rows sit on their own dates; whatever the estimate still
    # expects beyond them (no rows yet, rows short of the estimate, or rows with
    # no date) is "Not scheduled": on the page, off the weekly balance, until a
    # date is set or the job is closed out (books closed -> this whole function
    # returns None and only real QuickBooks invoices/bills stay).
    unsched = []

    def _uns(direction, src, amt, why, **kw):
        amt = round(float(amt or 0), 2)
        if amt > EPS:
            unsched.append({"dir": direction, "src": src, "amt": amt, "why": why, **kw})

    for e in est.get("accepted", []):
        if e.get("pass_through") or str(e.get("qbo_id")) in pt:
            continue
        sched_left = 0.0
        for m in e.get("milestones", []):
            remaining = round(float(m.get("remaining") or 0), 2)  # still to bill
            if remaining <= EPS:
                continue
            sched_left += remaining
            d = _iso(m.get("expected_paid_date") or m.get("due_date") or m.get("invoice_date"))
            if d and has_dates:  # only on the grid if the project is fully dated
                events.append({"date": d, "dir": "in", "amt": remaining, "src": "invoice",
                               "mid": m.get("id"), "label": m.get("label"),
                               "est": e.get("doc"),
                               "sent": _iso(m.get("invoice_date")), "due": _iso(m.get("due_date")),
                               "exp": _iso(m.get("expected_paid_date"))})
            else:
                _uns("in", "invoice", remaining, "Invoices planned, no date yet" if has_dates else "Invoices: job has no dates yet",
                     est=e.get("doc"), label=m.get("label"))
        # the estimate's value not yet invoiced and not on its invoice schedule
        invoiced = sum(float(a.get("amount") or 0) for a in (e.get("invoice_actuals") or []))
        _uns("in", "invoice", float(e.get("value") or 0) - invoiced - sched_left,
             "Contract not on the invoice schedule", est=e.get("doc"))

    # Outflow crew (12/22, owner): each crew company's own bills on THIS job pay its
    # own lines, earliest first: the same burn-down Project Setup shows
    # (crewlines.service.burn_down). A bill counts once it's entered (until it's
    # paid it is on the grid as an open bill). Another crew's overpayment, or a
    # payment to this crew for another job, never covers a line.
    from app.crewlines import service as CL
    est_labor = sum(float(a.get("labor") or 0) for a in est.get("accepted", [])
                    if not (a.get("pass_through") or str(a.get("qbo_id")) in pt))
    try:
        from app.expenses.routes import housing_by_estimate
        crew_housing = sum(float(v or 0) for v in housing_by_estimate(conn, entity_id).values())
    except Exception:  # noqa: BLE001
        crew_housing = 0.0
    crew_paid = float(crew.get("paid_qbo") or 0)
    cidx = CL.crew_index(conn)
    est_st = B._estimate_statuses(conn, str(entity_id))
    sch = CL.schedules(conn, entity_id)
    crew_lines = [x for v in CL.lines_of(conn, [v["id"] for q, v in sch.items() if CL.schedule_counts(est_st.get(str(q)))],
                                         cidx).values() for x in v]
    burn = CL.burn_down([(x, None) for x in crew_lines], CL.crew_bills(conn, entity_id, cidx), cidx,
                        est_total=est_labor + CL.counted_housing(conn, entity_id))
    # labor billed by a vendor no crew company is linked to: it can only be for a
    # line whose crew has no QuickBooks vendor on Team Management (or no crew yet)
    other = float(burn["other_total"] or 0)
    crew_owed = crew_marked = 0.0
    for x in sorted(crew_lines, key=lambda x: (x["pay_date"] or "9999", x["id"])):
        amt = float(x["amount"] or 0)
        owed = round(amt - float(x.get("paid") or 0), 2)
        if other > EPS and owed > EPS and not (x["crew_id"] and (cidx.get(x["crew_id"]) or {}).get("vendor")):
            t = min(owed, other)
            other, owed = round(other - t, 2), round(owed - t, 2)
        if str(x.get("status") or "").lower() in _PAID_STATUSES:
            crew_marked += max(0.0, owed)   # marked paid by hand
            continue
        if owed <= EPS:
            continue
        crew_owed += owed
        d = x["pay_date"]
        if d and has_dates:
            events.append({"date": d, "dir": "out", "amt": owed, "src": "crew", "iid": x["id"],
                           "crew": x["crew_name"], "send": x["send_invoice_date"], "full": round(amt, 2)})
        else:
            _uns("out", "crew", owed, "Crew pay lines with no pay date" if has_dates else "Crew pay: job has no dates yet",
                 crew=x["crew_name"])
    # contract labor (+ housing paid with the crew) the accepted estimates expect,
    # beyond what's paid and what the pay lines still plan
    crew_short = round(est_labor + crew_housing - crew_paid - crew_marked - crew_owed, 2)
    _uns("out", "crew", crew_short, "Contract labor not on crew pay lines")

    # Outflow expenses: still-to-spend weekly installments on their week_of date.
    # Scheduled weeks contribute their full amount; a partially-spent boundary week
    # contributes only its unspent remainder.
    exp_owed = {}
    for cat in exp["by_category"]:
        for w in cat.get("weekly", []):
            t = w.get("tier")
            if t == "scheduled":
                amt = float(w.get("amount") or 0)
            elif t == "partial":
                amt = round(float(w.get("amount") or 0) - float(w.get("paid") or 0), 2)
            else:
                continue
            if amt <= EPS:
                continue
            exp_owed[cat.get("category")] = exp_owed.get(cat.get("category"), 0.0) + amt
            # 0079: the planned PAY date wins over the spend week
            d = _iso(w.get("expected_paid_date") or w.get("week_of"))
            if d and has_dates:
                events.append({"date": d, "dir": "out", "amt": amt, "src": "expense",
                               "cat": cat.get("category"), "week_of": _iso(w.get("week_of")),
                               "exp": _iso(w.get("expected_paid_date"))})
            else:
                _uns("out", "expense", amt, "Expenses planned, no date yet" if has_dates else "Expenses: job has no dates yet",
                     cat=cat.get("category"))
    # each category's estimate beyond what's spent and what's still planned
    actual_by_cat = {c.get("category"): float(c.get("actual") or 0) for c in exp["by_category"]}
    try:
        exp_est = B._estimate_costs_by_category(conn, entity_id) or {}
    except Exception:  # noqa: BLE001
        exp_est = {}
    for cat_name, base in sorted(exp_est.items()):
        _uns("out", "expense", float(base or 0) - actual_by_cat.get(cat_name, 0.0) - exp_owed.get(cat_name, 0.0),
             "Estimated expenses not on the expense schedule", cat=cat_name)

    # Outflow pass-through bills: dated from the invoice, so on the grid even
    # when the job has no dates (a permit-only job never gets any)
    for b in (PT.bills_out(conn, entity_id, pt) if pt else []):
        events.append({"date": b["date"], "dir": "out", "amt": b["amt"], "src": "expense",
                       "cat": "Pass-through", "week_of": b["date"], "exp": b["date"],
                       "est": b["est"], "invoice": b["invoice"]})

    # 12/22: does every dollar add up? Per job: the estimate, what QuickBooks shows,
    # and what's still planned (dated or not). Over = more than the estimate.
    acc = [a for a in est.get("accepted", []) if not (a.get("pass_through") or str(a.get("qbo_id")) in pt)]
    pt_inv = sum(float(x.get("amount") or 0) for a in est.get("accepted", [])
                 if a.get("pass_through") or str(a.get("qbo_id")) in pt for x in (a.get("invoice_actuals") or []))
    left = {k: round(sum(e["amt"] for e in events if e["src"] == k and e.get("cat") != "Pass-through")
                     + sum(u["amt"] for u in unsched if u["src"] == k), 2) for k in ("invoice", "crew", "expense")}

    def _chk(estimate, qbo, remaining):
        return {"estimate": round(estimate, 2), "qbo": round(qbo, 2), "left": remaining,
                "over": round(qbo + remaining - estimate, 2)}
    check = {"invoice": _chk(sum(float(a.get("value") or 0) for a in acc), float(est.get("invoiced_qbo") or 0) - pt_inv, left["invoice"]),
             "crew": _chk(est_labor + crew_housing, crew_paid + crew_marked, left["crew"]),
             "expense": _chk(sum(float(v or 0) for v in exp_est.values()), sum(actual_by_cat.values()), left["expense"])}
    check["invoice"]["open"] = round(float(est.get("open_ar") or 0), 2)
    check["crew"]["billed"] = round(float(burn["total_billed"] or 0), 2)

    backlog_in = round(sum(u["amt"] for u in unsched if u["dir"] == "in"), 2)
    backlog_out = round(sum(u["amt"] for u in unsched if u["dir"] == "out"), 2)
    by_src = {s: round(sum(u["amt"] for u in unsched if u["src"] == s), 2) for s in ("invoice", "crew", "expense")}
    backlog_detail = None
    if unsched:
        backlog_detail = {
            "entity_id": entity_id, "name": ctx["name"], "status": op_status, "has_dates": has_dates,
            "start_date": _iso(ctx.get("start_date")), "end_date": _iso(ctx.get("job_end")),
            "paid": round(float(est.get("collected") or 0), 2), "ar": round(float(est.get("open_ar") or 0), 2),
            "to_bill": backlog_in, "crew_out": by_src["crew"], "exp_out": by_src["expense"],
            "out": backlog_out, "net": round(backlog_in - backlog_out, 2),
            "crew_unscheduled": by_src["crew"], "items": unsched,
        }

    if not events and backlog_in <= EPS and backlog_out <= EPS:
        return None
    return {
        "entity_id": entity_id, "name": ctx["name"], "status": op_status,
        "has_dates": has_dates,
        "events": events,
        "backlog_in": backlog_in, "backlog_out": backlog_out,
        "unsched_crew": by_src["crew"], "unsched_expense": by_src["expense"],
        "check": check,
        # over the estimate, "still ahead" depends on the day: rebuild tomorrow
        "day": date.today().isoformat() if any(check[k]["over"] > EPS and check[k]["left"] > EPS for k in ("crew", "expense")) else None,
        "backlog_detail": backlog_detail,
        "scheduled_in": round(sum(e["amt"] for e in events if e["dir"] == "in"), 2),
        "scheduled_out": round(sum(e["amt"] for e in events if e["dir"] == "out"), 2),
    }


# ---------------------------------------------------------------------------
# Per-project materialized cache (incremental). Each project's cash contribution
# is stored in project_cash_cache tagged with a source_version (max updated_at of
# its schedule tables). Only projects whose schedules changed are recomputed; the
# rest are read straight from the table — so editing one project no longer forces
# a full ~5-minute rebuild.
# ---------------------------------------------------------------------------
import json as _pj

_VERSIONS_SQL = text("""
  SELECT entity_id, MAX(v) AS v FROM (
    SELECT s.entity_id, MAX(pi.updated_at) v FROM project_payment_installments pi
      JOIN project_payment_schedules s ON s.id = pi.schedule_id GROUP BY s.entity_id
    UNION ALL
    SELECT s.entity_id, MAX(m.updated_at) FROM project_invoice_milestones m
      JOIN project_invoice_schedules s ON s.id = m.schedule_id GROUP BY s.entity_id
    UNION ALL
    SELECT ei.entity_id, MAX(ei.updated_at) FROM project_expense_installments ei GROUP BY ei.entity_id
    UNION ALL
    SELECT c.qbo_id, MAX(si.updated_at) FROM project_schedule_items si
      JOIN projects p ON p.id = si.project_id JOIN qbo_customers c ON c.id = p.qbo_customer_id
      WHERE c.is_project = 1 GROUP BY c.qbo_id
    UNION ALL
    SELECT b.entity_id, MAX(b.updated_at) FROM project_estimate_billing b GROUP BY b.entity_id
    UNION ALL
    -- 12/17: QuickBooks changes too (invoices, estimates, bills, card spend), so a
    -- synced crew bill or invoice burns the plans down the same day (before, the
    -- job's numbers only refreshed when someone edited its schedules)
    SELECT t.customer_qbo_id, MAX(t.updated_at) FROM qbo_transactions t
      WHERE t.entity_type IN ('Invoice', 'Estimate') AND t.customer_qbo_id IS NOT NULL
      GROUP BY t.customer_qbo_id
    UNION ALL
    SELECT l.line_customer_qbo_id, MAX(l.updated_at) FROM qbo_transaction_lines l
      WHERE l.line_customer_qbo_id IS NOT NULL
      GROUP BY l.line_customer_qbo_id
  ) x GROUP BY entity_id
""")

_ONE_VERSION_SQL = text("""
  SELECT MAX(v) FROM (
    SELECT MAX(pi.updated_at) v FROM project_payment_installments pi
      JOIN project_payment_schedules s ON s.id = pi.schedule_id WHERE s.entity_id = :e
    UNION ALL
    SELECT MAX(m.updated_at) FROM project_invoice_milestones m
      JOIN project_invoice_schedules s ON s.id = m.schedule_id WHERE s.entity_id = :e
    UNION ALL
    SELECT MAX(ei.updated_at) FROM project_expense_installments ei WHERE ei.entity_id = :e
    UNION ALL
    SELECT MAX(si.updated_at) FROM project_schedule_items si
      JOIN projects p ON p.id = si.project_id JOIN qbo_customers c ON c.id = p.qbo_customer_id
      WHERE c.qbo_id = :e
    UNION ALL
    SELECT MAX(b.updated_at) FROM project_estimate_billing b WHERE b.entity_id = :e
    UNION ALL
    SELECT MAX(t.updated_at) FROM qbo_transactions t
      WHERE t.entity_type IN ('Invoice', 'Estimate') AND t.customer_qbo_id = :e
    UNION ALL
    SELECT MAX(l.updated_at) FROM qbo_transaction_lines l WHERE l.line_customer_qbo_id = :e
  ) x
""")


def ensure_project_cache_table():
    with engine.begin() as conn:
        conn.execute(text("""
            CREATE TABLE IF NOT EXISTS project_cash_cache (
              entity_id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL PRIMARY KEY,
              payload JSON NOT NULL,
              source_version DATETIME NULL,
              computed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
              updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            ) ENGINE=InnoDB
        """))


def _check_logic_version():
    """Wipe the per-project cache when the event logic changed (LOGIC_VERSION)."""
    with engine.begin() as conn:
        conn.execute(text("""
            CREATE TABLE IF NOT EXISTS cashflow_cache_meta (
              k VARCHAR(64) NOT NULL PRIMARY KEY, v VARCHAR(255) NULL,
              updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            ) ENGINE=InnoDB"""))
        cur = conn.execute(text("SELECT v FROM cashflow_cache_meta WHERE k = 'logic_version'")).scalar()
        if cur != LOGIC_VERSION:
            conn.execute(text("DELETE FROM project_cash_cache"))
            conn.execute(text("""INSERT INTO cashflow_cache_meta (k, v) VALUES ('logic_version', :v)
                                 ON DUPLICATE KEY UPDATE v = VALUES(v)"""), {"v": LOGIC_VERSION})


def refresh_stale():
    """Recompute + upsert only the projects whose schedules changed since we last
    stored them. Each project runs in its own transaction, so progress persists
    and we never hold one long lock. Returns how many were refreshed."""
    ensure_project_cache_table()
    _check_logic_version()
    with engine.connect() as conn:
        cands = _candidate_project_ids(conn)
        cur = {str(r["entity_id"]): r["v"] for r in conn.execute(_VERSIONS_SQL).mappings().all()}
        stored, day_old = {}, set()
        for r in conn.execute(text("""SELECT entity_id, source_version, JSON_UNQUOTE(JSON_EXTRACT(payload, '$.day')) AS day
                                      FROM project_cash_cache""")).mappings():
            stored[r["entity_id"]] = r["source_version"]
            if r["day"] and r["day"] != "null" and r["day"] < date.today().isoformat():
                day_old.add(r["entity_id"])
    stale = [e for e in cands
             # != (not >=): deleting a project's newest row moves its version BACK, and that must recompute too
             if e in day_old or not (e in stored and stored[e] is not None and cur.get(e) is not None and stored[e] == cur[e])]
    for eid in stale:
        with engine.begin() as conn:  # ensure-pass may write; own txn per project
            ev = _project_events(conn, eid)
            pv = conn.execute(_ONE_VERSION_SQL, {"e": eid}).scalar()  # post-ensure version
            conn.execute(text("""
                INSERT INTO project_cash_cache (entity_id, payload, source_version, computed_at)
                VALUES (:e, :p, :v, NOW())
                ON DUPLICATE KEY UPDATE payload=VALUES(payload), source_version=VALUES(source_version), computed_at=NOW()
            """), {"e": eid, "p": _pj.dumps(ev or {"empty": True}, default=str), "v": pv})
    # forget projects that are no longer candidates (books closed / canceled)
    keep = set(cands)
    with engine.begin() as conn:
        gone = [e for e in conn.execute(text("SELECT entity_id FROM project_cash_cache")).scalars().all() if str(e) not in keep]
        for i in range(0, len(gone), 500):
            conn.execute(text("DELETE FROM project_cash_cache WHERE entity_id IN :g")
                         .bindparams(bindparam("g", expanding=True)), {"g": gone[i:i + 500]})
    return len(stale)


def compute_all_events() -> dict:
    """Refresh only the changed projects, then aggregate every project's stored
    cash contribution into the horizon-independent payload (events + backlog).
    Fast after the first warm-up — only edited projects are recomputed."""
    refresh_stale()
    with engine.connect() as conn:
        rows = conn.execute(text("SELECT entity_id, payload FROM project_cash_cache")).mappings().all()
    all_events, backlog_projects, projects = [], [], []
    for r in rows:
        try:
            p = _pj.loads(r["payload"]) if r["payload"] else {}
        except Exception:
            p = {}
        if not p or p.get("empty"):
            continue
        projects.append({k: p.get(k) for k in
                         ("entity_id", "name", "status", "has_dates",
                          "backlog_in", "backlog_out", "unsched_crew", "unsched_expense",
                          "scheduled_in", "scheduled_out", "check")})
        for e in p.get("events", []):
            all_events.append({**e, "entity_id": r["entity_id"]})
        if p.get("backlog_detail"):
            backlog_projects.append(p["backlog_detail"])
    projects.sort(key=lambda x: -((x.get("scheduled_in") or 0) + (x.get("scheduled_out") or 0)))
    backlog_projects.sort(key=lambda x: -(x["to_bill"] + x["ar"] + x["out"]))
    return {
        "computed_at": _iso_now(),
        "logic_version": LOGIC_VERSION,
        "events": all_events,
        "backlog": {
            "in": round(sum(p["to_bill"] for p in backlog_projects), 2),
            "out": round(sum(p["out"] for p in backlog_projects), 2),
            "paid": round(sum(p["paid"] for p in backlog_projects), 2),
            "ar": round(sum(p["ar"] for p in backlog_projects), 2),
            "net": round(sum(p["net"] for p in backlog_projects), 2),
            "projects": backlog_projects,
            "count": len(backlog_projects),
            # 2026-12-03 (#22 / #23): what the chip now also carries
            "crew_unscheduled": round(sum(p.get("crew_unscheduled") or 0 for p in backlog_projects), 2),
            "undated_items": sum(1 for p in backlog_projects if p.get("undated_items")),
        },
        "projects": projects,
        "project_count": len(projects),
    }


# What a past-due plan does to the balance (12/22, owner). Crew pay whose date passed
# is still owed: counted. An invoice never sent can't be collected, and a planned
# expense that didn't come by its date usually isn't coming: shown, not counted,
# until someone gives it a new date in Project Setup.
PASTDUE_COUNTS = {"crew": True, "invoice": False, "expense": False}


def bucket_events(payload: dict, start_date: date | None = None, weeks: int = 26,
                  pastdue_in_week1: bool = False) -> dict:
    """Bucket a cached event payload into weeks, per kind ("invoice" in, "crew" and
    "expense" out): {weekly, beyond, pastdue, unsched, rows (one per project), alt
    (crew: per crew company; expense: per type)}. Every dollar of a job is in one
    of: a week, `beyond` (past the horizon), `pastdue`, `unsched` (no date).
    pastdue_in_week1: the past-due kinds that count go into week 1 (for the callers
    without a Past due column: Today, Cash Plan, Recap); the others are left out."""
    today = date.today()
    if start_date is None:
        start_date = _next_weekday(today, WEEK_END_WEEKDAY)  # coming Friday
    week_ends = [start_date + timedelta(days=7 * i) for i in range(weeks)]
    win_start, win_end = week_ends[0] - timedelta(days=6), week_ends[-1]
    projects = payload.get("projects", [])
    name_by = {str(p["entity_id"]): p.get("name") for p in projects}
    check_by = {str(p["entity_id"]): p.get("check") or {} for p in projects}

    blank = lambda: {"weekly": [0.0] * weeks, "pastdue": 0.0, "beyond": 0.0, "unsched": 0.0}
    kinds = {k: {**blank(), "proj": {}, "alt": {}} for k in ("invoice", "crew", "expense")}
    NO_NAME = {"invoice": "Invoice", "crew": "No crew yet", "expense": "Other"}

    def _groups(kind, eid, sub):
        g = kinds[kind]
        yield g
        yield g["proj"].setdefault(str(eid), blank())
        yield g["alt"].setdefault(sub or NO_NAME[kind], blank())

    overdue = []
    for e in payload.get("events", []):
        kind = e.get("src") if e.get("src") in kinds else "expense"
        d = date.fromisoformat(e["date"][:10])
        sub = e.get("crew") if kind == "crew" else e.get("cat") if kind == "expense" else None
        if d < win_start:
            overdue.append({**e, "project": name_by.get(str(e.get("entity_id"))) or str(e.get("entity_id"))})
            if pastdue_in_week1:
                if not PASTDUE_COUNTS[kind]:
                    continue
                where, w = "weekly", 0
            else:
                where, w = "pastdue", None
        elif d > win_end:
            where, w = "beyond", None
        else:
            where, w = "weekly", (d - win_start).days // 7
        for g in _groups(kind, e.get("entity_id"), sub):
            if w is None:
                g[where] += e["amt"]
            else:
                g["weekly"][w] += e["amt"]

    for p in (payload.get("backlog") or {}).get("projects") or []:
        for u in p.get("items") or []:
            kind = u.get("src") if u.get("src") in kinds else "expense"
            sub = u.get("crew") if kind == "crew" else u.get("cat") if kind == "expense" else None
            for g in _groups(kind, p.get("entity_id"), sub):
                g["unsched"] += float(u.get("amt") or 0)

    def _rows(bucket, is_project, kind):
        rows = []
        for k, g in bucket.items():
            wk = [round(x, 2) for x in g["weekly"]]
            r = {"label": (name_by.get(k) or k) if is_project else k, "link_id": k if is_project else None,
                 "is_project": is_project, "weekly": wk, "total": round(sum(wk), 2),
                 "pastdue": round(g["pastdue"], 2), "beyond": round(g["beyond"], 2), "unsched": round(g["unsched"], 2)}
            if r["total"] + r["pastdue"] + r["beyond"] + r["unsched"] <= EPS:
                continue
            if is_project:
                over = float((check_by.get(k, {}).get(kind) or {}).get("over") or 0)
                r["over"] = over if over > max(25.0, 0.005 * float((check_by[k].get(kind) or {}).get("estimate") or 0)) else 0.0
            rows.append(r)
        rows.sort(key=(lambda r: (r["label"] or "").lower()) if is_project
                  else (lambda r: -(r["total"] + r["pastdue"] + r["beyond"] + r["unsched"])))
        return rows

    out = {}
    for k, g in kinds.items():
        out[k] = {"weekly": [round(x, 2) for x in g["weekly"]], "pastdue": round(g["pastdue"], 2),
                  "beyond": round(g["beyond"], 2), "unsched": round(g["unsched"], 2),
                  "rows": _rows(g["proj"], True, k), "alt": _rows(g["alt"], False, k)}
    return {"week_ends": [d.isoformat() for d in week_ends], "weeks": weeks, "kinds": out, "overdue": overdue,
            "backlog": payload.get("backlog", {"in": 0.0, "out": 0.0}), "projects": projects,
            "project_count": payload.get("project_count", 0), "computed_at": payload.get("computed_at")}


# ---------------------------------------------------------------------------
# DB-backed cache for the expensive event pass (singleton row). Re-bucketing for
# a horizon is cheap, so we cache the horizon-independent events and re-bucket
# live. Refresh recomputes; edits elsewhere mark it stale via touch_dirty().
# ---------------------------------------------------------------------------
import json as _json
from datetime import datetime as _dt


def _iso_now() -> str:
    return _dt.utcnow().replace(microsecond=0).isoformat()


# The schedule tables whose edits should invalidate the cache. All have an
# updated_at that bumps on any INSERT/UPDATE (project_schedule_items covers
# assignment date changes → dated/undated → backlog vs grid).
_SOURCE_TABLES = ("project_payment_installments", "project_expense_installments",
                  "project_invoice_milestones", "project_schedule_items",
                  "project_estimate_billing")    # 2026-12-04: the pass-through mark


def ensure_cache_table():
    with engine.begin() as conn:
        conn.execute(text("""
            CREATE TABLE IF NOT EXISTS cashflow_schedule_cache (
              id TINYINT NOT NULL PRIMARY KEY DEFAULT 1,
              payload LONGTEXT NULL,
              computed_at DATETIME NULL,
              source_max DATETIME NULL,
              computing TINYINT(1) NOT NULL DEFAULT 0,
              dirty TINYINT(1) NOT NULL DEFAULT 1,
              updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            ) ENGINE=InnoDB
        """))
        conn.execute(text(
            "INSERT IGNORE INTO cashflow_schedule_cache (id, dirty) VALUES (1, 1)"))


def _source_max(conn):
    """Latest updated_at across all schedule tables — the 'data version'. Any
    schedule edit bumps this, so cache.source_max < this ⇒ the cache is stale."""
    parts = " UNION ALL ".join(f"SELECT MAX(updated_at) m FROM {t}" for t in _SOURCE_TABLES)
    return conn.execute(text(f"SELECT MAX(m) FROM ({parts}) x")).scalar()


def _read_cache_row():
    ensure_cache_table()
    with engine.connect() as conn:
        row = conn.execute(text(
            "SELECT payload, computed_at, source_max, computing, dirty FROM cashflow_schedule_cache WHERE id=1"
        )).mappings().first()
        cur_max = _source_max(conn)
    return row, cur_max


def touch_dirty():
    """Explicitly mark the cached forecast stale. (The source_max check already
    catches schedule edits automatically; this is a belt-and-suspenders hook.)"""
    try:
        ensure_cache_table()
        with engine.begin() as conn:
            conn.execute(text("UPDATE cashflow_schedule_cache SET dirty=1 WHERE id=1"))
    except Exception:
        pass  # never let cache bookkeeping break a caller


def recompute_cache():
    """Run the expensive pass and store it (with the current data version).
    Guards against concurrent runs via the `computing` flag."""
    ensure_cache_table()
    with engine.begin() as conn:
        already = conn.execute(text(
            "SELECT computing FROM cashflow_schedule_cache WHERE id=1")).scalar()
        if already:
            return False
        conn.execute(text("UPDATE cashflow_schedule_cache SET computing=1 WHERE id=1"))
    try:
        payload = compute_all_events()
        with engine.begin() as conn:
            # capture source_max AFTER the ensure-pass so create-if-missing writes
            # don't make the fresh cache look immediately stale.
            src = _source_max(conn)
            conn.execute(text("""
                UPDATE cashflow_schedule_cache
                SET payload=:p, computed_at=:c, source_max=:s, computing=0, dirty=0 WHERE id=1
            """), {"p": _json.dumps(payload), "c": payload["computed_at"], "s": src})
        return True
    except Exception:
        with engine.begin() as conn:
            conn.execute(text("UPDATE cashflow_schedule_cache SET computing=0 WHERE id=1"))
        raise


def get_events(max_age_seconds: int = 1800):
    """Return (payload, meta). Serves the cached event payload; meta says whether
    it's fresh/stale/absent/computing so the route can kick a background recompute.
    Stale when: explicitly dirty, older than the TTL, OR a schedule table changed
    since the cache was built (source_max moved)."""
    row, cur_max = _read_cache_row()
    payload = None
    if row and row["payload"]:
        try:
            payload = _json.loads(row["payload"])
        except Exception:
            payload = None
    computed_at = row["computed_at"] if row else None
    source_max = row["source_max"] if row else None
    computing = bool(row["computing"]) if row else False
    dirty = bool(row["dirty"]) if row else True
    age = None
    if computed_at:
        age = (_dt.utcnow() - computed_at).total_seconds()
    edited_since = (cur_max is not None and (source_max is None or cur_max > source_max))
    old_logic = bool(payload) and payload.get("logic_version") != LOGIC_VERSION
    stale = dirty or edited_since or old_logic or age is None or age > max_age_seconds
    meta = {"computed_at": computed_at.isoformat() if computed_at else None,
            "age_seconds": int(age) if age is not None else None,
            "computing": computing, "stale": stale, "has_data": payload is not None,
            "edited_since": edited_since}
    return payload, meta


def preview_books_open(entity_id, weeks=13):
    """What a project's plans would add to the forecast if its books were open:
    {in|out: {past_due, weeks, later}, backlog_in, backlog_out}. Read-only (the
    ensure-passes run inside a transaction that is rolled back)."""
    today = date.today()
    start = _next_weekday(today, WEEK_END_WEEKDAY)          # week 1 ends the coming Friday
    first_start, last = start - timedelta(days=6), start + timedelta(days=7 * (weeks - 1))
    with engine.connect() as conn:
        t = conn.begin()
        try:
            ev = _project_events(conn, entity_id, force_open=True)
        finally:
            t.rollback()
    out = {"in": {"past_due": 0.0, "weeks": 0.0, "later": 0.0}, "out": {"past_due": 0.0, "weeks": 0.0, "later": 0.0},
           "backlog_in": 0.0, "backlog_out": 0.0, "weeks": weeks, "items": 0}
    if not ev:
        return out
    for e in ev["events"]:
        d = date.fromisoformat(e["date"][:10])
        k = "past_due" if d < first_start else "weeks" if d <= last else "later"
        out[e["dir"]][k] = round(out[e["dir"]][k] + e["amt"], 2)
        out["items"] += 1
    out["backlog_in"], out["backlog_out"] = ev["backlog_in"], ev["backlog_out"]
    return out
