"""What a PM wants first on a new job (12/28, Kelly Losee): the scope in a line and
the site's address, next to the customer and the dates the page already shows.

  GET /api/pm/project/{qbo_id}/brief   {scope, types, address, sites, contact, estimates, rules}

Nothing here is typed or stored. OPI's accepted estimates in QuickBooks carry it:
a "PO #…" line (customer, street, city, often the site contact and phone) and lines
that open with the work ("Rack Installation for Amazon in Dallas, TX") followed by
the bill of materials. What an estimate doesn't say stays blank.
"""
import re

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import text

from app.auth import require_capability
from app.db import engine
from app.permissions import PAGE_PM_PORTAL, visible_project_qbo_ids

router = APIRouter(prefix="/api/pm", tags=["pm"])

PO = re.compile(r"^\s*P\.?\s?O\.?\s*#", re.I)
CITY = re.compile(r"^(.*?)(,?)\s+([A-Za-z]{2})\.?(\s+\d{4,5}(-\d{4})?)?$")
PHONE = re.compile(r"^\+?[\d().\-\s]{10,}(\s*(x|ext\.?)\s*\d+)?$", re.I)
EMAIL = re.compile(r"^\S+@\S+\.\S+$")
WORK = re.compile(r"\b(install\w*|dismantl\w*|teardown|tear down|repairs?|relocat\w*|replace\w*|removal|remove|reprofil\w*|re-?locat\w*|"
                  r"assembly|scope for|guidance|permit running)\b", re.I)
STATES = set("AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD "
             "TN TX UT VT VA WA WV WI WY DC PR".split())
NOT_WORK = re.compile(r"\brentals?\b|dumpster|continued|mobilization|^\W*\d|^scope|deduct|additional", re.I)
ASSUMED = re.compile(r"^\s*(\*\*|-?\s*(rack|material|wire decks?|uprights?|anchors?).*\b(assumed|to arrive|arrive|are)\b)|assum|instead of", re.I)
# not the work: money lines and boilerplate every estimate repeats
SKIP_ITEMS = ("contract labor", "buffer", "dumpster", "rental equipment", "payment terms", "stipulations")
TYPES = [("Selective", r"selective"), ("Double deep", r"double[- ]?deep"), ("Push back", r"push[- ]?back"),
         ("Drive-in", r"drive[- ]?(in|thru|through)\b"), ("Pallet flow", r"pallet flow"), ("Carton flow", r"carton flow"),
         ("Cantilever", r"cantilever"), ("Very narrow aisle", r"\bVNA\b|very narrow aisle"), ("Pick module", r"pick module"),
         ("Mezzanine", r"mezzanine"), ("Shelving", r"shelving"), ("Wire guidance", r"wire guidance"), ("Labels", r"\blabels?\b")]


def _is_city(line):
    m = CITY.match(line)
    # a comma or a zip is needed: "140 Vintage Dr NE" is a street, not Nebraska
    return bool(m and m.group(3).upper() in STATES and (m.group(2) or m.group(4)) and re.search(r"[A-Za-z]{3}", m.group(1)))


def _key(address):
    return re.sub(r"[^a-z0-9]", "", address.lower())


def parse_po(desc):
    """The PO line: {company, sites: [address], contact, phone}. Two sites when the
    line names them (a teardown and an install address)."""
    lines = [x.strip() for x in desc.splitlines() if x.strip()][1:]
    if not lines:
        return None
    out, cur, label, extra = {"company": lines[0], "sites": [], "contact": None, "phone": None}, [], None, []
    for ln in lines[1:]:
        if ln.endswith(":") and len(ln) < 30:
            label = ln[:-1]
        elif PHONE.match(ln):
            out["phone"] = out["phone"] or ln
        elif EMAIL.match(ln):
            continue
        elif _is_city(ln):
            out["sites"].append({"label": label, "address": ", ".join(cur + [ln])})
            cur, label = [], None
        elif out["sites"] and label is None:
            extra.append(ln)
        else:
            cur.append(ln)
    out["contact"] = next((x for x in extra if not re.search(r"\d", x) and len(x) <= 40), None)
    return out


def headline(line):
    """'Rack Installation for Amazon in Dallas, TX' -> 'Rack Installation'."""
    s = re.split(r"\s+(?:for|at|in)\s+(?=[A-Z(])", line.strip(), maxsplit=1)[0]
    s = re.sub(r"\s+(for|at|in|scope of work.*)$", "", s.strip(" .:-"), flags=re.I)
    return s or line.strip(" .:-")


def project_brief(conn, eid):
    ests = conn.execute(text("""
        WITH latest AS (
          SELECT t.id, t.qbo_id, t.doc_number, t.txn_date, JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')) AS st,
                 ROW_NUMBER() OVER (PARTITION BY COALESCE(t.doc_number, t.qbo_id) ORDER BY t.id DESC) AS rn
          FROM qbo_transactions t WHERE t.entity_type = 'Estimate' AND t.customer_qbo_id = :e)
        SELECT id, qbo_id, doc_number, st FROM latest
        WHERE rn = 1 AND st IN ('Accepted', 'Converted', 'Closed', 'Pending') ORDER BY txn_date, id"""), {"e": eid}).mappings().all()
    out = {"scope": [], "types": [], "sites": [], "company": None, "contact": None, "phone": None, "estimates": [], "rules": None}
    said = ""
    for e in ests:
        ok = e["st"] != "Pending"
        parts = []
        for r in conn.execute(text("""SELECT item_name, description FROM qbo_sales_transaction_lines
                                      WHERE transaction_id = :t AND TRIM(COALESCE(description, '')) <> ''
                                      ORDER BY line_num IS NULL, line_num, id"""), {"t": e["id"]}).mappings():
            d, item = r["description"].strip(), (r["item_name"] or "").strip().lower()
            if PO.match(d):
                p = parse_po(d) if ok else None
                for s in (p or {}).get("sites", []):
                    if not any(_key(s["address"]) == _key(x["address"]) for x in out["sites"]):
                        out["sites"].append(s)
                if p:
                    for k in ("company", "contact", "phone"):
                        out[k] = out[k] or p[k]
                continue
            if item.startswith("stipulations"):
                out["rules"] = out["rules"] or (d if ok else None)
                continue
            if item.startswith(SKIP_ITEMS) or d.lower() in ("contract labor", "buffer"):
                continue
            head = d.splitlines()[0].strip()
            parts.append({"text": d})
            if ok:
                # "**Rack and/or shelving assumed to be clear…" is on most estimates: not this job's scope
                said += "\n" + "\n".join(ln for ln in d.splitlines() if not ASSUMED.search(ln))
                if WORK.search(head) and len(head) <= 160 and not NOT_WORK.search(head):
                    h = headline(head)
                    if h.lower() not in [x.lower() for x in out["scope"]] and len(h) <= 80:
                        out["scope"].append(h)
        if parts:
            out["estimates"].append({"qbo_id": str(e["qbo_id"]), "doc": e["doc_number"], "pending": not ok, "parts": parts})
    if not out["scope"] and re.search(r"time (and|&) materials?|\bT&M\b", said, re.I):
        out["scope"].append("Time and materials")
    named = " ".join(out["scope"]).lower()
    out["types"] = [n for n, rx in TYPES if re.search(rx, said, re.I) and not re.search(rx, named, re.I)]
    return out


@router.get("/project/{eid}/brief")
def brief(eid: str, user=Depends(require_capability(PAGE_PM_PORTAL))):
    allowed = visible_project_qbo_ids(user)
    if allowed is not None and str(eid) not in allowed:
        raise HTTPException(404, "Project not found")
    with engine.connect() as conn:
        return project_brief(conn, str(eid))
