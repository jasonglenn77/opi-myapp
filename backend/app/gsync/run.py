"""
Refresh from Google Drive: download the B151 + Job Schedule, store the parsed
copies, mirror the B151 into the Pipeline, link quotes to QBO projects, update
the Assignments (schedule lines, crews, PMs) from the Job Schedule, copy new
Drive documents in, and read the crew Payment Schedule files for reference
(never applied). The B250 is not read (see OFF).

  python -m app.gsync.run              # refresh + mirror (what the nightly cron runs)
  python -m app.gsync.run --dry-run    # download + parse + show what the mirror would change
"""
import json
import sys
import threading
from datetime import date, timedelta

from sqlalchemy import text

from app.db import engine
from app.audit import record_audit
from . import sheets, b151, schedule_import

_lock = threading.Lock()


def _start(source, who):
    with engine.begin() as conn:
        conn.execute(text("INSERT INTO gsync_runs (source, triggered_by) VALUES (:s, :w)"), {"s": source, "w": who})
        return conn.execute(text("SELECT LAST_INSERT_ID()")).scalar()


def _finish(run_id, ok, summary=None, error=None, modified=None):
    with engine.begin() as conn:
        conn.execute(text("""
            UPDATE gsync_runs SET finished_at = NOW(), ok = :ok, summary = :s, error = :e, drive_modified = :m
            WHERE id = :id"""), {"id": run_id, "ok": 1 if ok else 0, "s": json.dumps(summary, default=str) if summary else None,
                                 "e": (error or "")[:4000] or None, "m": modified})


# Owner decisions 2026-11-11/12: from Google Drive the app (1) copies the
# documents in (docs_sync), (2) mirrors the B151 into the Pipeline, (3) keeps
# Ashley's Job Schedule -> Assignments, and (4) reads the crew Payment Schedule
# files for reference only (never applied). Julie's B250 is not read at all.
OFF = "Turned off 2026-11-11: the app no longer reads this Drive file."


def refresh_b151(who="manual", dry_run=False, actor=None):
    run_id = None if dry_run else _start("b151", who)
    try:
        with engine.connect() as conn:
            prev = conn.execute(text("SELECT COUNT(*) FROM gsync_b151_rows")).scalar() or 0
        meta, rows, via = sheets.fetch_b151_rows(min_expected=int(prev * 0.98))
        # Guard: never mirror from a download that lost rows (the sheet only grows).
        if prev and len(rows) < prev * 0.98:
            raise RuntimeError(f"B151 download looks incomplete ({len(rows)} rows vs {prev} last time, via {via}) — "
                               "nothing changed; try again or enable the Google Sheets API")
        try:
            qm_links = b151.workbooks_by_quote()
        except Exception:      # best-effort: the sheet's own Link cells still apply
            qm_links = {}
        with engine.begin() as conn:
            p = b151.plan(conn, rows, qm_links)
            if dry_run:
                return {"rows": len(rows), **b151.summarize(p), "sample": p["updates"][:15], "new": p["creates"][:15],
                        "retire": p["retire"][:50]}
            sheets.store_b151(conn, rows)
            b151.apply(conn, p)
        summary = {"rows": len(rows), "via": via, **b151.summarize(p)}
        if rows and rows[0].get("_fill_stats"):
            summary["workbook_fill"] = rows[0]["_fill_stats"]
        try:
            from app.opportunities.qbo_sync import run as qbo_link
            summary["qbo_links"] = qbo_link(do_apply=True, link_only=True)[0]["linked_project"]
        except Exception as e:  # linking is best-effort
            summary["qbo_links_error"] = str(e)
        if p["updates"] or p["creates"] or p.get("retire"):
            record_audit(actor or {"email": f"gsync:{who}"}, "opportunity.b151_mirror", "opportunity", None,
                         "Pipeline updated from the B151", {
                             "summary": summary,
                             "status_changes": [{"id": u["id"], "quote": u["quote"],
                                                 "from": u["old"].get("pipeline_status"), "to": u["new"]["pipeline_status"]}
                                                for u in p["updates"] if "pipeline_status" in u["new"]][:500],
                             "created_quotes": [c["quote_number"] for c in p["creates"]][:500],
                             # left the sheet: archived (Pipeline → Show inactive → Reactivate undoes it)
                             "retired": p.get("retire", [])[:200]})
        if p.get("clashes"):
            try:
                from app.help.notify import notify
                with engine.connect() as conn:
                    admins = [r[0] for r in conn.execute(text("SELECT id FROM users WHERE role = 'admin' AND is_active = 1"))]
                for k in p["clashes"]:
                    notify(admins, "quote.clash", f"Quote number {k['quote']} is used twice",
                           body=f"In the app it's {k['app']} ({k['app_customer']}). On the B151 it's {k['b151']} ({k['b151_customer']}). "
                                "The app's quote wasn't changed, and the B151 one isn't on the Pipeline until one of them gets a new number.",
                           link="#/pipeline?q=" + str(k["quote"]), dedupe_key=f"quote.clash:{k['quote']}")
            except Exception:  # the sync itself is done
                pass
        _finish(run_id, True, summary, modified=meta.get("modifiedTime"))
        return summary
    except Exception as e:
        if run_id:
            _finish(run_id, False, error=str(e))
        raise


def sync_crew_capacity(counts, who="sync"):
    """While OPI runs the Job Schedule in Google, each crew boss's crew count
    (Team Management) mirrors the number of lines the sheet keeps for it; the
    Schedules page draws exactly that many lines (JR1...JRn). Changes audited."""
    if not counts:
        return {}
    changed = {}
    with engine.begin() as conn:
        for r in conn.execute(text(
                "SELECT id, code, crew_capacity FROM work_crews WHERE parent_id IS NULL AND code IS NOT NULL")).mappings():
            n = counts.get(r["code"])
            if n and n != r["crew_capacity"]:
                conn.execute(text("UPDATE work_crews SET crew_capacity = :n WHERE id = :id"), {"n": n, "id": r["id"]})
                changed[r["code"]] = [r["crew_capacity"], n]
    if changed:
        record_audit({"email": f"gsync:{who}"}, "crew.capacity_from_job_schedule", "work_crew", None,
                     "Crew counts updated from the Job Schedule", {"changes": changed})
    return {"counts": counts, "changed": changed}


def refresh_schedule(who="manual"):
    run_id = _start("job_schedule", who)
    try:
        meta, data = sheets.fetch_job_schedule()
        recs = sheets.parse_job_schedule(data, since=date.today() - timedelta(days=365))   # a year: long jobs keep their real start
        with engine.begin() as conn:
            sheets.store_job_schedule(conn, recs)
        summary = {"cells": len(recs), "from": str(min(r["day"] for r in recs)) if recs else None,
                   "to": str(max(r["day"] for r in recs)) if recs else None}
        summary["crew_lines"] = sync_crew_capacity(sheets.crew_line_counts(), who)
        _finish(run_id, True, summary, modified=meta.get("modifiedTime"))
        return summary
    except Exception as e:
        _finish(run_id, False, error=str(e))
        raise


def refresh_assignments(who="manual"):
    """Job Schedule → Assignments (schedule_import, apply mode), right after
    the sheet copy is refreshed. Logged as gsync_runs source 'schedule_import'."""
    run_id = _start("schedule_import", who)
    try:
        summary, p = schedule_import.run(do_apply=True)
        if summary.get("error"):
            raise RuntimeError(summary["error"])
        summary["sample"] = [{"job": c["job"], "line": c["schedule_item_id"], "visit": c["visit"],
                              "fields": sorted(c["changes"])} for c in p["changes"][:40]]
        _finish(run_id, not summary.get("errors"), summary,
                error="; ".join(f"{e['job']}: {e['error']}" for e in summary.get("errors", []))[:4000] or None)
        if p["changes"] and not summary.get("reference_only"):
            record_audit({"email": f"gsync:{who}"}, "schedule.job_schedule_import", "project_schedule_item", None,
                         "Assignments updated from the Job Schedule",
                         {k: v for k, v in summary.items() if k != "sample"})
        try:    # 2026-11-22: crew paid vs the app's crew vs the Job Schedule, one bell notice per job
            from app import crewcheck
            summary["crew_paid_differs"] = crewcheck.notify_differences()
        except Exception as ce:
            summary["crew_paid_differs_error"] = str(ce)[:300]
        return summary
    except Exception as e:
        _finish(run_id, False, error=str(e))
        raise


def refresh_payments(who="manual"):
    """Drive crew "Payment Schedule" files -> read and parsed for reference
    (gsync_payment_files; Data Review "payments" lists where they differ from
    the app). Since 2026-11-12 never applied: the app's crew payment schedules
    are edited in the app. gsync_runs source 'payment_import'."""
    from . import payment_import
    run_id = _start("payment_import", who)
    try:
        summary = payment_import.run(do_apply=False, store=True, log=lambda *a: None)
        _finish(run_id, not summary.get("errors"), summary,
                error="; ".join(f"{e['project']}: {e['error']}" for e in summary.get("errors", []))[:4000] or None)
        return summary
    except Exception as e:
        _finish(run_id, False, error=str(e))
        raise


def refresh_b250(who="manual"):
    """B250 cash-flow workbook from Drive -> gsync_b250_* (gsync_runs source 'b250').
    Not shared with the service account yet = a successful run that says so."""
    return {"off": OFF}
    from . import b250_cash
    run_id = _start("b250", who)
    try:
        summary = b250_cash.refresh_from_drive(who)
    except b250_cash.NotAccessible as e:
        summary = {"not_shared": str(e)}
    except Exception as e:
        _finish(run_id, False, error=str(e))
        raise
    _finish(run_id, True, summary)
    return summary


def refresh_all(who="manual", actor=None):
    """Both sheets (then the Assignments from the Job Schedule, then the Drive
    documents sync, then the crew Payment Schedules); one at a time across the process."""
    if not _lock.acquire(blocking=False):
        return {"busy": True}
    try:
        out = {}
        for name, fn in (("b151", lambda: refresh_b151(who, actor=actor)), ("job_schedule", lambda: refresh_schedule(who)),
                         ("schedule_import", lambda: refresh_assignments(who))):
            if name == "schedule_import" and "error" in out.get("job_schedule", {}):
                continue   # never import from a stale / failed download
            try:
                out[name] = fn()
            except Exception as e:
                out[name] = {"error": str(e)}
        # Drive Customers folder -> app documents, AFTER the sheets (so new
        # quotes/project links from the B151 are matched). Skipped until the
        # one-time backfill has completed; cron = weekly full walk + nightly
        # incremental with a time budget, the button = a short incremental.
        try:
            from . import docs_sync
            out["drive_docs"] = docs_sync.nightly(who="cron" if who == "cron" else who)
        except Exception as e:
            out["drive_docs"] = {"error": str(e)}
        # crew Payment Schedule files: read for reference (Data Review), never applied
        try:
            out["payment_import"] = refresh_payments(who)
        except Exception as e:
            out["payment_import"] = {"error": str(e)}
        # (the B250 is no longer read: OFF above)
        return out
    finally:
        _lock.release()


def last_runs():
    with engine.connect() as conn:
        rows = conn.execute(text("""
            SELECT r.source, r.started_at, r.finished_at, r.ok, r.drive_modified, r.summary, r.error, r.triggered_by
            FROM gsync_runs r
            JOIN (SELECT source, MAX(id) id FROM gsync_runs GROUP BY source) m ON m.id = r.id
        """)).mappings().all()
    out = {}
    for r in rows:
        d = dict(r)
        if isinstance(d["summary"], str):
            d["summary"] = json.loads(d["summary"])
        if isinstance(d["summary"], dict):
            d["summary"].pop("folders", None)      # drive_reconcile per-folder list (large; Data Review items carry it)
        out[d["source"]] = {k: (str(v) if k in ("started_at", "finished_at") and v else v) for k, v in d.items()}
    return out


if __name__ == "__main__":
    if "--dry-run" in sys.argv:
        print(json.dumps(refresh_b151("cli", dry_run=True), indent=1, default=str)[:6000])
    else:
        print(json.dumps(refresh_all("cron" if "--cron" in sys.argv else "cli"), indent=1, default=str))
