"""
The next quote number, safe beside the B151 (2026-12-30).

Mason and Jackie give quotes the next number by hand (a new quoting workbook, then a
B151 row); the app gives its own quotes the next number too. The app only knows the
B151 as of last night, so "highest number + 1" could be one taken this morning. Before
giving a number out, this looks at the live B151 and at the newest quoting workbooks
(a workbook is named before its B151 row exists). If Drive can't be read, last night's
copy of the B151 still counts.

The sandbox starts at 90001: a quote sent from there can't share a number with a real one.
"""
import logging
import re
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta

from sqlalchemy import text

from app.sandbox import SANDBOX

log = logging.getLogger("estimates.numbers")
START = 90001 if SANDBOX else 8000
TOP = 99999 if SANDBOX else 89999      # above this isn't a quote number (dates typed in the column)
WAIT = 20                              # seconds for Drive, in all (the B151 takes 11-12 on prod)


def _ok(v):
    """A plain whole quote number in range, or None ('4456.1' and dates aren't)."""
    s = str(v).strip()
    s = s[:-2] if s.endswith(".0") else s
    return int(s) if s.isdigit() and 8000 <= int(s) <= 89999 else None


def _sheet():
    from app import gdrive
    from app.gsync.sheets import B151_ID
    return [r[0] for r in gdrive.sheet_values(B151_ID, "'2. Rolling Revenue'!G3000:G9000") if r]


def _workbooks():
    from app import gdrive
    since = (datetime.now() - timedelta(days=21)).strftime("%Y-%m-%dT00:00:00")
    files = gdrive.list_files("mimeType = 'application/vnd.google-apps.spreadsheet' and name contains 'Quoting Metrics' "
                              f"and trashed = false and createdTime > '{since}'")
    return [m.group(1) for f in files for m in [re.match(r"\s*(\d{4,5})\s*-", f.get("name") or "")] if m]


def taken_outside() -> int:
    """The highest quote number the office has used in Drive right now (0 when unreadable)."""
    if SANDBOX:
        return 0
    ex, best, end = ThreadPoolExecutor(2), 0, time.monotonic() + WAIT
    try:
        for f in [ex.submit(_sheet), ex.submit(_workbooks)]:
            try:
                best = max([best] + [n for n in map(_ok, f.result(timeout=max(0.1, end - time.monotonic()))) if n])
            except Exception as e:  # noqa: BLE001 - a number still has to come out
                log.warning("quote numbers: Drive not read (%s)", type(e).__name__)
    finally:
        ex.shutdown(wait=False)
    return best


def next_quote_number(conn) -> str:
    here = conn.execute(text("""
        SELECT MAX(n) FROM (
            SELECT CAST(quote_number AS UNSIGNED) n FROM opportunities WHERE quote_number REGEXP '^[0-9]{4,5}$'
            UNION ALL SELECT CAST(quote_number AS UNSIGNED) FROM estimates WHERE quote_number REGEXP '^[0-9]{4,5}$'
            UNION ALL SELECT CAST(quote_number AS UNSIGNED) FROM gsync_b151_rows WHERE quote_number REGEXP '^[0-9]{4,5}$'
        ) t WHERE n BETWEEN :lo AND :hi"""), {"lo": START, "hi": TOP}).scalar() or 0
    return str(max(int(here), taken_outside(), START - 1) + 1)
