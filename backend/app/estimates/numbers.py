"""
The next quote number for quotes made in the app (2027-01-01, owner).

App quotes count up from 9000. Mason and Jackie keep numbering the B151 and the quoting
workbooks by hand in the 8400s, so the two can't hand out the same number and the app
doesn't have to read the live B151 (11-20 seconds) before giving one out. Last night's
copy of the B151 still counts once its numbers pass 9000.

The office uses about 170 numbers a month, so it reaches 9000 around April 2027: by then
either everyone quotes in the app or START moves up. Before 10000, fix the job matching
that only reads four-digit numbers.

The sandbox starts at 90001: a quote sent from there can't share a number with a real one.
"""
from sqlalchemy import text

from app.sandbox import SANDBOX

START = 90001 if SANDBOX else 9000
TOP = 99999 if SANDBOX else 19999      # above this is a typo or a date typed in the column


def next_quote_number(conn) -> str:
    here = conn.execute(text("""
        SELECT MAX(n) FROM (
            SELECT CAST(quote_number AS UNSIGNED) n FROM opportunities WHERE quote_number REGEXP '^[0-9]{4,5}$'
            UNION ALL SELECT CAST(quote_number AS UNSIGNED) FROM estimates WHERE quote_number REGEXP '^[0-9]{4,5}$'
            UNION ALL SELECT CAST(quote_number AS UNSIGNED) FROM gsync_b151_rows WHERE quote_number REGEXP '^[0-9]{4,5}$'
        ) t WHERE n BETWEEN :lo AND :hi"""), {"lo": START, "hi": TOP}).scalar()
    return str(int(here) + 1 if here else START)
