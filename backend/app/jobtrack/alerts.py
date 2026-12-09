"""
Job cost alerts (2026-12-08, owner): the bell (and email, where it's set up)
for each job's PM(s) and for execs, plus a daily summary for execs.

  sent to     the job's PM(s) (help/watch._project_people), and every exec who
              switched on "jobcost.exec" (notification_prefs, opt-in: there is
              no exec role; Financials > Margins & job cost has the switch).
              Execs get every job's alerts and a daily summary; they can switch
              either off on the bell's settings.
  per job     one alert per job when its set of cost flags changes: a category
              at 90% of its estimate before the job ends (heads-up), past 100%
              (over), or crew pay scheduled above the estimate's crew labor.
              "Not recorded yet?" is shown on the pages, never pushed.
  margins     when a job ends (preliminary margin), and when its late-bills
              window closes with Closeout still to sign the margin off.
  first run   everything already flagged goes to the bell without email, so
              switching this on doesn't send a pile of emails.

Runs from help/watch.run() (the bell poll) at most every RUN_GAP seconds.
"""
import time
import zlib
from datetime import date, datetime

from sqlalchemy import text

from app.db import engine
from app.help.notify import notify
from . import service as S

EXEC_KIND = "jobcost.exec"      # opt-in switch (notification_prefs in_app = 1)
ALERT_KIND = "jobcost.alert"
DAILY_KIND = "jobcost.daily"
RUN_GAP = 1800
DAILY_AFTER_HOUR = 11           # server clock (UTC): about 6-7 AM Eastern
NEW_DAYS = 14                   # margin alerts only for jobs that crossed the line recently
_last = {"at": 0.0}


def exec_users():
    with engine.connect() as conn:
        return [r[0] for r in conn.execute(text("""
            SELECT p.user_id FROM notification_prefs p JOIN users u ON u.id = p.user_id AND u.is_active = 1
            WHERE p.kind = :k AND p.in_app = 1"""), {"k": EXEC_KIND}).all()]


def _link(pid):
    return f"#/financials?tab=margins&job={pid}"


def run(force=False):
    now = time.time()
    if not force and now - _last["at"] < RUN_GAP:
        return 0
    _last["at"] = now
    from app.help.watch import _project_people
    rows = S.all_rows()
    today = date.today()
    execs = exec_users()
    with engine.connect() as conn:
        backlog = not conn.execute(text("SELECT 1 FROM notifications WHERE kind = :k LIMIT 1"), {"k": ALERT_KIND}).first()
        want = [r["id"] for r in rows if r["flags"] or r["phase"] == "preliminary"]
        people = _project_people(conn, qbo_ids=want)[0] if want else {}
    sent = 0
    for r in rows:
        pms = people.get(r["id"], (None, []))[1]
        to = sorted(set(pms) | set(execs))
        if not to:
            continue
        if r["phase"] in ("underway", "upcoming"):
            fl = [f for f in r["flags"] if f["kind"] in ("over", "headsup", "crewpay")]
            if fl:
                key = "|".join(sorted(f"{f['kind']}:{f['category']}" for f in fl))
                lines = [f"{S.FLAG_TEXT[f['kind']]}: {f['text']}"
                         + ("" if f["kind"] == "crewpay" else f" ({S._money(f['so_far'])} of {S._money(f['estimate'])} estimated)")
                         for f in fl]
                worst = "Over" if any(f["kind"] in ("over", "crewpay") for f in fl) else "Heads-up"
                sent += notify(to, ALERT_KIND, f"Job cost {worst.lower()}: {r['name']}",
                               body="\n".join(lines) + (f"\nJob {r['elapsed'] * 100:.0f}% through its days." if r["phase"] == "underway" else ""),
                               link=_link(r["id"]), subject=r["id"],
                               dedupe_key=f"jobcost:{r['id']}:{zlib.crc32(key.encode())}", email=not backlog)
        elif r["phase"] == "preliminary":
            ended = date.fromisoformat(r["end"])
            if 0 <= (today - ended).days <= NEW_DAYS and r["actual_margin"] is not None and r["est_margin"] is not None:
                sent += notify(to, ALERT_KIND, f"Job ended: {r['name']}",
                               body=f"Preliminary margin {r['actual_margin']:.1f}% vs {r['est_margin']:.1f}% estimated "
                                    f"({r['gap']:+.1f} pts). Bills can still come in until {r['bills_until']}.",
                               link=_link(r["id"]), subject=r["id"], dedupe_key=f"jobcost:prelim:{r['id']}", email=not backlog)
            closes = date.fromisoformat(r["bills_until"])
            if r["gap"] is not None and 0 < (today - closes).days <= NEW_DAYS:
                sent += notify(to, ALERT_KIND, f"Margin to sign off: {r['name']}",
                               body=f"Late-bills window over. Final margin {r['actual_margin']:.1f}% ({r['gap']:+.1f} pts against the estimate) "
                                    "needs a Closeout sign-off" + (", with a reason (5+ points off)." if r["needs_reason"] else "."),
                               link=f"#/closeout?job={r['id']}", subject=r["id"], dedupe_key=f"jobcost:signoff:{r['id']}", email=not backlog)
    if execs and datetime.utcnow().hour >= DAILY_AFTER_HOUR:
        sent += _daily(rows, execs, today)
    return sent


def _daily(rows, execs, today):
    und = [r for r in rows if r["phase"] == "underway"]
    cnt = lambda k: sum(1 for r in und if any(f["kind"] == k for f in r["flags"]))
    fin = [r for r in rows if r["phase"] == "preliminary" and r["gap"] is not None]
    sign = [r for r in fin if today > date.fromisoformat(r["bills_until"])]
    ended = [r for r in fin if (today - date.fromisoformat(r["end"])).days <= 7]
    worst = sorted((r for r in und if any(f["kind"] == "over" for f in r["flags"])),
                   key=lambda r: -sum(max(0.0, c[1] - c[0]) for c in r["cats"].values() if c[0] > 0))[:5]
    lines = [f"Underway: {len(und)} jobs. {cnt('over')} with a category over its estimate, {cnt('headsup')} at 90%+, "
             f"{cnt('crewpay')} with crew pay scheduled over the estimate."]
    if ended:
        names = ", ".join("%s %+.1f pts" % (r["name"], r["gap"]) for r in ended[:4])
        lines.append(f"Ended this week: {len(ended)} ({names}).")
    if sign:
        lines.append(f"Final margins waiting for a Closeout sign-off: {len(sign)}.")
    for r in worst:
        lines.append(f"• {r['name']}: " + ", ".join(f["text"] for f in r["flags"] if f["kind"] == "over"))
    return notify(execs, DAILY_KIND, f"Job cost summary, {today.strftime('%a %m/%d')}", body="\n".join(lines),
                  link="#/financials?tab=margins&view=underway", dedupe_key=f"jobcost.daily:{today}")
