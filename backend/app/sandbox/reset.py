"""Sandbox snapshot + reset (2026-12-02).

The sandbox's MySQL holds two databases: the live one the app uses (`myapp`) and
`myapp_pristine`, the copy it was loaded with. Reset copies tables back from the
pristine copy, server-side (INSERT ... SELECT), so nothing leaves the database.

Only the tables written since the last reset are copied back: MySQL keeps each
table's last write time (information_schema.tables.UPDATE_TIME) in memory, so if
MySQL restarted since then we can't tell and copy everything (a "full" reset,
about a minute or two). Tables are rebuilt from SHOW CREATE TABLE so foreign keys
and AUTO_INCREMENT counters come back exactly as loaded.

CLI (inside the backend container):
    python -m app.sandbox.reset snapshot     # after loading a prod copy: save it as the pristine copy
    python -m app.sandbox.reset reset [--full]
    python -m app.sandbox.reset status

`sandbox_state` (when the copy was taken, last reset) lives in the live database
and is never copied either way.
"""
import sys
import threading
import time
from datetime import datetime

from sqlalchemy import create_engine, text
from sqlalchemy.pool import NullPool

from app.db import DATABASE_URL, DB_NAME, connect_args

LIVE = DB_NAME
PRISTINE = f"{DB_NAME}_pristine"
# never copied in either direction. Staff messages stay: a reset is about the jobs.
KEEP = {"sandbox_state", "staff_message_threads", "staff_message_people", "staff_messages"}

# Our own unpooled engine: reset switches the session's default database and turns
# foreign-key checks off, which must never leak into the app's pooled connections.
_eng = create_engine(DATABASE_URL, poolclass=NullPool, connect_args=connect_args)
# Progress lives in sandbox_state (not memory): the app runs several workers and
# the page's status poll can land on any of them.


def _q(name):
    return "`" + name.replace("`", "``") + "`"


def ensure_state(conn):
    conn.execute(text(f"""CREATE TABLE IF NOT EXISTS {_q(LIVE)}.sandbox_state (
        id TINYINT PRIMARY KEY,
        snapshot_at DATETIME NULL, snapshot_note VARCHAR(255) NULL,
        last_reset_at DATETIME NULL, last_reset_by VARCHAR(255) NULL,
        last_reset_tables INT NULL, last_reset_seconds INT NULL, last_reset_mode VARCHAR(10) NULL,
        running_since DATETIME NULL, running_by VARCHAR(255) NULL, progress_done INT NULL, progress_total INT NULL,
        last_error VARCHAR(500) NULL)"""))
    conn.execute(text(f"INSERT IGNORE INTO {_q(LIVE)}.sandbox_state (id) VALUES (1)"))


def state():
    with _eng.begin() as conn:
        ensure_state(conn)
        row = conn.execute(text(f"SELECT * FROM {_q(LIVE)}.sandbox_state WHERE id = 1")).mappings().first()
        has_pristine = bool(conn.execute(text(
            "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name = :d"), {"d": PRISTINE}).scalar())
    out = {k: (v.isoformat() if isinstance(v, datetime) else v) for k, v in dict(row).items() if k != "id"}
    out["has_pristine"] = has_pristine
    with _eng.connect() as conn:
        out["running"] = conn.execute(text("SELECT IS_USED_LOCK('sandbox_reset')")).scalar() is not None
    return out


def _set(conn, **kw):
    conn.execute(text(f"UPDATE {_q(LIVE)}.sandbox_state SET " + ", ".join(f"{k} = :{k}" for k in kw) + " WHERE id = 1"), kw)
    conn.commit()


def _tables(conn, db):
    return set(conn.execute(text("""SELECT table_name FROM information_schema.tables
        WHERE table_schema = :d AND table_type = 'BASE TABLE'"""), {"d": db}).scalars().all()) - KEEP


def _copy(conn, src, dst, t):
    """Rebuild dst.t as an exact copy of src.t (structure, keys, counters, rows)."""
    ddl = conn.execute(text(f"SHOW CREATE TABLE {_q(src)}.{_q(t)}")).all()[0][1]
    conn.execute(text(f"USE {_q(dst)}"))
    conn.execute(text(f"DROP TABLE IF EXISTS {_q(t)}"))
    conn.execute(text(ddl))      # unqualified: lands in dst; FKs point at dst's tables
    conn.execute(text(f"INSERT INTO {_q(dst)}.{_q(t)} SELECT * FROM {_q(src)}.{_q(t)}"))
    conn.commit()


def _session(conn):
    conn.execute(text("SET SESSION foreign_key_checks = 0"))
    conn.execute(text("SET SESSION unique_checks = 0"))
    conn.execute(text("SET SESSION information_schema_stats_expiry = 0"))


def snapshot(note=None):
    """Save the live database as the pristine copy (run after loading prod data)."""
    t0 = time.time()
    with _eng.connect() as conn:
        _session(conn)
        conn.execute(text(f"DROP DATABASE IF EXISTS {_q(PRISTINE)}"))
        conn.execute(text(f"CREATE DATABASE {_q(PRISTINE)}"))
        conn.commit()
        tables = sorted(_tables(conn, LIVE))
        for i, t in enumerate(tables, 1):
            _copy(conn, LIVE, PRISTINE, t)
        conn.execute(text(f"USE {_q(LIVE)}"))
        ensure_state(conn)
        conn.execute(text(f"""UPDATE {_q(LIVE)}.sandbox_state SET snapshot_at = NOW(), snapshot_note = :n,
            last_reset_at = NOW(), last_reset_by = 'snapshot', last_reset_tables = :c, last_reset_mode = 'full',
            last_reset_seconds = :s WHERE id = 1"""), {"n": note, "c": len(tables), "s": int(time.time() - t0)})
        conn.commit()
    return {"tables": len(tables), "seconds": round(time.time() - t0, 1)}


def _plan(conn, full):
    st = conn.execute(text(f"SELECT snapshot_at, last_reset_at FROM {_q(LIVE)}.sandbox_state WHERE id = 1")).first()
    base = (st and (st[1] or st[0])) or None
    up = conn.execute(text("SELECT VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME = 'Uptime'")).scalar()
    now = conn.execute(text("SELECT NOW()")).scalar()
    started = now - __import__("datetime").timedelta(seconds=int(up or 0))
    live, pristine = _tables(conn, LIVE), _tables(conn, PRISTINE)
    if full or base is None or started > base:
        return "full", sorted(pristine), sorted(live - pristine)
    changed = set(conn.execute(text("""SELECT table_name FROM information_schema.tables
        WHERE table_schema = :d AND table_type = 'BASE TABLE' AND update_time >= :b"""), {"d": LIVE, "b": base}).scalars().all())
    return "changed", sorted((changed & pristine) | (pristine - live)), sorted(live - pristine)


def reset(by=None, full=False):
    """Put the live database back to the pristine copy. Returns a summary."""
    t0 = time.time()
    with _eng.connect() as conn:
        if not conn.execute(text("SELECT GET_LOCK('sandbox_reset', 0)")).scalar():
            raise RuntimeError("A reset is already running")
        try:
            _session(conn)
            ensure_state(conn)
            conn.commit()
            if not conn.execute(text("SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name = :d"),
                                {"d": PRISTINE}).scalar():
                raise RuntimeError("There is no saved copy to reset to yet (run: python -m app.sandbox.reset snapshot)")
            mode, copy, drop = _plan(conn, full)
            _set(conn, running_since=datetime.now(), running_by=by, progress_done=0,
                 progress_total=len(copy) + len(drop), last_error=None)
            n = 0
            for t in drop:                       # tables the app made since the copy was taken
                conn.execute(text(f"DROP TABLE IF EXISTS {_q(LIVE)}.{_q(t)}"))
                conn.commit()
                n += 1
            for t in copy:
                _copy(conn, PRISTINE, LIVE, t)
                n += 1
                if n % 5 == 0:
                    _set(conn, progress_done=n)
            conn.execute(text(f"USE {_q(LIVE)}"))
            _set(conn, last_reset_at=datetime.now(), last_reset_by=by, last_reset_tables=len(copy) + len(drop),
                 last_reset_seconds=int(time.time() - t0), last_reset_mode=mode,
                 running_since=None, progress_done=None, progress_total=None)
            return {"mode": mode, "tables": len(copy), "dropped": len(drop), "seconds": round(time.time() - t0, 1)}
        except Exception as e:
            try:
                conn.rollback()
                conn.execute(text(f"USE {_q(LIVE)}"))
                _set(conn, running_since=None, last_error=str(e)[:500])
            except Exception:
                pass
            raise
        finally:
            conn.execute(text("SELECT RELEASE_LOCK('sandbox_reset')"))


def reset_in_background(by=None, full=False):
    def run():
        try:
            reset(by=by, full=full)
        except Exception:
            pass
    threading.Thread(target=run, daemon=True).start()


if __name__ == "__main__":
    cmd = (sys.argv[1:] or ["status"])[0]
    if cmd == "snapshot":
        print(snapshot(note=" ".join(sys.argv[2:]) or None))
    elif cmd == "reset":
        print(reset(by="cli", full="--full" in sys.argv))
    else:
        print(state())
