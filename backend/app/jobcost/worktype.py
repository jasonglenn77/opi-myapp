"""Type of work per job (2026-12-30, owner): one definition for Financials >
Margins & job cost ("By type of work") and the recap deck ("Which jobs pay best").

Read from the job's accepted estimates: each labor line of the quote is given a
type, and the job takes the type with the most dollars. A job with rack (or other)
labor AND a wire guidance line is its own type, "Rack + wire guidance", counted at
its whole contract: QuickBooks costs are tagged to the job, not to a part of it, so
the two can't be split. (Before this, any job that mentioned wire guidance counted
as wire guidance.) A labor line that doesn't say what the work is uses the pipeline
quote's title. Mobilization, downtime and rental lines never decide the type.
"""
import re
from collections import defaultdict

from sqlalchemy import text

OTHER, WIRE, MIXED = "Other / not stated", "Wire guidance", "Rack + wire guidance"
OFFICE_ENTRY = {"AS"}     # quotes the office logged (POs, change orders): the title isn't the scope
_SKIP = re.compile(r"mobiliz|downtime|rental", re.I)
# first match wins
_RX = [(l, re.compile(r, re.I)) for l, r in [
    (WIRE, r"wire guid|wire install"),
    ("Dismantle / relocate", r"dismantl|tear ?down|relocat|remov(e|al)\b|\bdemo\b|disassembl"),
    ("Conveyor", r"conveyor"),
    ("Mezzanine / pick module", r"mezzanine|pick mod|platform|catwalk|crossover"),
    ("Labels", r"\blabel"),
    ("Repairs / replacements", r"repair|replac|damage"),
    ("Shelving / flow", r"shelv|carton flow|pallet flow|push ?back"),
    ("Protection & safety", r"netting|guard|guide ?rail|protect|backstop|bollard|\bgates?\b|\bcage|fenc|barrier|column wrap"),
    ("Rack installation", r"rack|selective|structural|drive.?in|cantilever|upright|beam|frame|deck"),
    ("Loading, signs & other labor", r"unload|loading|truck|\bsign|dock|\bdoor"),
]]


def of_text(t):
    return next((l for l, rx in _RX if rx.search(t or "")), None)


def classify(lines, titles):
    """(type, {type: quoted labor $}) from [(bundle name, description, amount)] and quote titles."""
    by, ttl = defaultdict(float), " | ".join(titles or [])
    not_wire = re.sub(r"wire guid\w*", "", ttl, flags=re.I)
    for name, desc, amt in lines or []:
        n = (name or "").lower()
        if amt <= 0 or "(labor)" not in n or _SKIP.search(n):
            continue
        if n.startswith("wire"):
            k = WIRE
        elif n.startswith("label"):
            k = "Labels"
        elif n.startswith("dismantle"):
            k = "Dismantle / relocate"
        else:
            k = of_text((desc or "").split("\n")[0]) or of_text(not_wire) or of_text(desc) or OTHER
        by[k] += amt
    if not by:
        return of_text(ttl) or of_text(" | ".join(d or "" for _, d, _ in lines or [])) or OTHER, {}
    kind = MIXED if by.get(WIRE) and len(by) > 1 else max(by, key=by.get)
    return kind, {k: round(v, 2) for k, v in by.items()}


def by_project(conn):
    """{project qbo_id: (type, {type: quoted labor $})} for every project with an accepted estimate."""
    titles, lines = defaultdict(list), defaultdict(list)
    for e, t, q in conn.execute(text(
            "SELECT project_qbo_id, title, quoted_by FROM opportunities WHERE project_qbo_id IS NOT NULL AND title IS NOT NULL")).all():
        if (q or "").strip().upper() not in OFFICE_ENTRY:
            titles[str(e)].append(re.sub(r"^.*?-.*?\b[A-Z]{2}\s*-", "", t))      # "Customer-City ST-Rack Install" -> "Rack Install"
    for e, g, d, a in conn.execute(text("""
        WITH latest AS (
          SELECT t.id, t.customer_qbo_id, ROW_NUMBER() OVER (
                   PARTITION BY t.customer_qbo_id, COALESCE(t.doc_number, CONCAT('__nd__', t.qbo_id)) ORDER BY t.id DESC) AS rn
          FROM qbo_transactions t JOIN qbo_customers qc ON qc.qbo_id = t.customer_qbo_id AND qc.is_project = 1
          WHERE t.entity_type = 'Estimate'
            AND JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')) IN ('Accepted', 'Converted', 'Closed'))
        SELECT x.customer_qbo_id, l.group_item_name, LEFT(l.description, 300), l.amount
        FROM latest x JOIN qbo_sales_transaction_lines l ON l.transaction_id = x.id AND l.line_level = 'parent'
        WHERE x.rn = 1 AND l.group_item_name IS NOT NULL""")).all():
        lines[str(e)].append((g, d or "", float(a or 0)))
    return {e: classify(lines.get(e), titles.get(e)) for e in set(lines) | set(titles)}
