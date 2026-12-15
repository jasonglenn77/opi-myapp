"""Crew Daily Update deadline and reminders (Leo's notes, owner decision 2026-12-03).

The crew's Daily Update form is due by 7 PM Central on work days, Sunday through
Thursday. Reminders are in-app (the bell) until OPI has a mailbox for the app:

  6:30 PM   the job's PM: "Daily Update due by 7 PM" for each job still missing it
  9 PM      the job's PM: "Missed 7 PM" for each job that still has nothing
  7 AM      the next morning: the PM, plus office users who switched on alerts for
            every project, get yesterday's misses in one line per job

A work day is the PM's crew plan for the day (pm/workdays calendars, the same
"today" chips as the PM board). Only jobs whose crews are on the app are chased:
the PM confirmed Management setup, or the crew has sent a Daily Update before
(on 12/3 no crew had, so chasing every job would be 13 false alarms a night).
A job the PM marked complete isn't chased.
Photos without the form count as missing the form (the line says photos are in).

run() is called from the bell's change watcher (help/watch.run), so it needs no
scheduler: each reminder is created the first time someone's app polls inside its
window, once per job and day (dedupe keys). Crews see "due by 7 PM" on their
form list (crew-forms.js).
"""
import time
from datetime import datetime, timedelta

from sqlalchemy import text

from app.db import engine

DEADLINE_WEEKDAYS = {6, 0, 1, 2, 3}       # Sun–Thu (Python: Monday = 0)
DUE_SOON = (18, 30)                       # 6:30 PM
DEADLINE = (19, 0)                        # 7 PM (lifecycle.DAILY_DEADLINE_HOUR)
MISSED = (21, 0)                          # 9 PM
MORNING = (7, 0)                          # 7 AM the next day
MORNING_UNTIL = (12, 0)                   # don't send yesterday's summary after noon
KIND = "pm.daily"
MIN_GAP = 300
_last = {"at": 0.0}


def _hm(now):
    return (now.hour, now.minute)


def _active(conn, day):
    """Jobs with a schedule line (plus overage) covering `day`."""
    return [str(r[0]) for r in conn.execute(text("""
        SELECT DISTINCT qc.qbo_id FROM qbo_customers qc
        JOIN projects p ON p.qbo_customer_id = qc.id
        JOIN project_schedule_items psi ON psi.project_id = p.id AND COALESCE(psi.status, '') NOT IN ('canceled', 'completed')
        WHERE psi.start_date <= :d
          AND DATE_ADD(COALESCE(psi.end_date, psi.start_date), INTERVAL COALESCE(psi.overage_days, 0) DAY) >= :d"""),
        {"d": day}).all()]


def missing(day, at):
    """[{eid, name, pm_ids, photos}] for jobs worked on `day` with no Daily Update
    form, as of local time `at`."""
    from app.pm import lifecycle as L
    from app.pm.workdays import calendars
    from app.help.watch import _project_people
    with engine.connect() as conn:
        eids = _active(conn, day)
        if not eids:
            return []
        meta = L._meta(conn, eids)
        fx = L._facts(conn, eids, meta)
        cals = calendars(conn, eids, day)
        people, _ = _project_people(conn, qbo_ids=set(eids))
    out = []
    for e in eids:
        m = meta.get(e)
        if not m or e not in fx:
            continue
        f = fx[e]
        f["cal"] = cals.get(e)
        pm = f.get("pm") or {}
        if pm.get("completed_on"):
            continue
        if not pm.get("setup_done_at") and not f["subs"].get("daily_update"):
            continue   # crews aren't on the app for this job yet: the PM hasn't confirmed Management setup
        td = L._today(m, f, day, at)
        if not td.get("work_day") or td.get("daily") == "in":
            continue
        name, pm_ids = people.get(e, (m["name"], []))
        out.append({"eid": e, "name": name or m["name"], "pm_ids": pm_ids, "photos": td.get("daily") == "photos"})
    return out


def _line(j):
    return j["name"] + (" (photos are in, the form isn't)" if j["photos"] else "")


def run(force=False):
    """Create whichever reminder is due now. Returns how many were stored."""
    from app.pm.lifecycle import now_local
    from app.help.notify import notify
    sent = 0
    try:   # 12/14: "New job for you" when a PM is put on a job (pm/startup.py), every watcher run
        from app.pm.startup import assignment_alerts
        sent += assignment_alerts()
    except Exception:
        pass
    t = time.time()
    if not force and t - _last["at"] < MIN_GAP:
        return sent
    _last["at"] = t
    now = now_local()
    today, hm = now.date(), _hm(now)
    with engine.connect() as lockc:
        if not lockc.execute(text("SELECT GET_LOCK('opi_pm_daily', 0)")).scalar():
            return sent
        try:
            if today.weekday() in DEADLINE_WEEKDAYS and DUE_SOON <= hm < DEADLINE:
                for j in missing(today, now):
                    sent += notify(j["pm_ids"], KIND, f"Daily Update due by 7 PM: {j['name']}",
                                   body=_line(j) + "\nThe crew hasn't sent today's Daily Update yet.",
                                   link=f"#/pm/project/{j['eid']}", subject=f"daily:{j['eid']}",
                                   dedupe_key=f"{KIND}:due:{j['eid']}:{today}", email=False)
            if today.weekday() in DEADLINE_WEEKDAYS and hm >= MISSED:
                for j in missing(today, now):
                    sent += notify(j["pm_ids"], KIND, f"Missed 7 PM: {j['name']}",
                                   body=_line(j) + "\nNo Daily Update from the crew by 7 PM. Call the crew lead.",
                                   link=f"#/pm/project/{j['eid']}", subject=f"daily:{j['eid']}",
                                   dedupe_key=f"{KIND}:missed:{j['eid']}:{today}", email=False)
            y = today - timedelta(days=1)
            if y.weekday() in DEADLINE_WEEKDAYS and MORNING <= hm < MORNING_UNTIL:
                from app.help.watch import office_users
                jobs = missing(y, datetime.combine(y, datetime.max.time()).replace(tzinfo=now.tzinfo))
                office = office_users()
                for j in jobs:
                    sent += notify(set(j["pm_ids"]) | set(office), KIND, f"No Daily Update yesterday: {j['name']}",
                                   body=_line(j) + f"\nNothing from the crew for {y.month}/{y.day}. "
                                                   "They can still send it for that date from their form list.",
                                   link=f"#/pm/project/{j['eid']}", subject=f"daily:{j['eid']}",
                                   dedupe_key=f"{KIND}:morning:{j['eid']}:{y}", email=False)
        finally:
            lockc.execute(text("SELECT RELEASE_LOCK('opi_pm_daily')"))
    return sent
