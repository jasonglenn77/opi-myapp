"""Practice QuickBooks (sandbox only, 2026-12-02).

The app only ever reads QuickBooks, so in the sandbox (where QuickBooks is cut off)
staff make the QuickBooks side of a test here instead: a customer, a quote
estimate, the project, change-order estimates, invoices, payments and bills.

Each record is built in QuickBooks' own JSON shape (copied from real OPI records)
and saved through the same upsert the real sync uses, then the same after-sync
steps run (job totals, billing alignment, work packages, Pipeline links, Setup's
change watcher). So every page treats it exactly like a synced record.

Made-up ids start at 990000001 (customers) and 1990000001 (transactions), far
above QuickBooks' own, so they're easy to tell apart and never collide.
"""
import copy
import json
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import text

from app.db import engine
from app.qbo import service as Q

CUST_BASE = 990000000
TXN_BASE = 1990000000
TZ = ZoneInfo("America/Los_Angeles")      # QuickBooks' own timestamps
OPI_TZ = ZoneInfo("America/Chicago")      # "today" for the office


def _today():
    return datetime.now(OPI_TZ).date()
USD = {"name": "United States Dollar", "value": "USD"}
REVENUE = {"name": "42000 Service Revenue", "value": "5"}
STATUSES = ("Pending", "Accepted", "Closed", "Rejected")

# The groups OPI's estimates use, in order (item names as in QuickBooks).
GROUPS = [
    ("Installation (Labor)", "1010000001",
     ["Contract Labor", "Materials", "Mgmt Travel", "Buffer", "Lodging", "OH&P"]),
    ("Rentals", "1010000051", ["Lifts", "Dumpsters", "Propane", "OH&P"]),
]
ITEM_IDS = {"Contract Labor": "1010000011", "Materials": "15", "Mgmt Travel": "1010000101", "Buffer": "1010000241",
            "Lodging": "1010000091", "OH&P": "1010000061", "Lifts": "1010000081", "Dumpsters": "1010000071",
            "Propane": "1010000171"}
SIMPLE_ITEMS = [i for _g, _v, items in GROUPS for i in items if i != "OH&P"]


class FakeQboError(ValueError):
    pass


# ── helpers ──────────────────────────────────────────────────────────────────
def _stamp(create=None):
    now = datetime.now(TZ).isoformat(timespec="seconds")
    return {"CreateTime": create or now, "LastUpdatedTime": now}


def _realm(conn):
    return conn.execute(text("SELECT realm_id FROM qbo_transactions ORDER BY id DESC LIMIT 1")).scalar() or "sandbox"


def _next_id(conn, table, base):
    m = conn.execute(text(f"SELECT MAX(CAST(qbo_id AS UNSIGNED)) FROM {table} WHERE CAST(qbo_id AS UNSIGNED) > :b"),
                     {"b": base}).scalar()
    return str(int(m or base) + 1)


def _next_doc(conn, entity):
    m = conn.execute(text("""SELECT MAX(CAST(doc_number AS UNSIGNED)) FROM qbo_transactions
        WHERE entity_type = :e AND doc_number REGEXP '^[0-9]+$'"""), {"e": entity}).scalar()
    return str(int(m or 1000) + 1)


def _cust(conn, qbo_id):
    r = conn.execute(text("SELECT qbo_id, display_name, is_project, parent_qbo_id, raw_json FROM qbo_customers WHERE qbo_id = :q"),
                     {"q": str(qbo_id)}).mappings().first()
    if not r:
        raise FakeQboError("That customer or project isn't in QuickBooks")
    return r


def _txn(conn, qbo_id, entity=None):
    r = conn.execute(text("SELECT qbo_id, entity_type, raw_json, customer_qbo_id FROM qbo_transactions WHERE qbo_id = :q"
                          + (" AND entity_type = :e" if entity else "") + " ORDER BY id DESC LIMIT 1"),
                     {"q": str(qbo_id), "e": entity}).mappings().first()
    if not r:
        raise FakeQboError(f"{entity or 'Transaction'} not found")
    raw = r["raw_json"]
    return dict(r), (json.loads(raw) if isinstance(raw, str) else raw)


def _money(v):
    try:
        return round(float(str(v).replace(",", "").replace("$", "") or 0), 2)
    except ValueError:
        raise FakeQboError(f"Not an amount: {v}")


def _day(v, default=None):
    if not v:
        return (default or _today()).isoformat()
    try:
        return date.fromisoformat(str(v)[:10]).isoformat()
    except ValueError:
        raise FakeQboError(f"Not a date: {v}")


def _save_customer(c):
    Q.upsert_customers([c])


def _save_txn(entity, t):
    with engine.connect() as conn:
        realm = _realm(conn)
    _ups, _l, _s = Q.upsert_transactions_and_lines(realm, entity, [t])
    if not _ups:
        with engine.connect() as conn:
            err = conn.execute(text("SELECT error_message FROM qbo_sync_errors WHERE qbo_id = :q ORDER BY id DESC LIMIT 1"),
                               {"q": t["Id"]}).scalar()
        raise FakeQboError(f"QuickBooks record not saved: {err or 'unknown error'}")


def after_changes():
    """The steps a real sync runs afterwards, so pages pick the change up now."""
    done = {}
    steps = [
        ("job totals", "app.projects.service", "refresh_project_financial_summary", {}),
        ("billing", "app.billing.align", "run_after_sync", {}),
        ("work packages", "app.packages.service", "run_ensure", {}),
        ("pipeline links", "app.opportunities.qbo_sync", "run", {"do_apply": True, "link_only": True}),
        ("setup changes", "app.help.watch", "run", {"force": True}),
    ]
    import importlib
    for label, mod, fn, kw in steps:
        try:
            getattr(importlib.import_module(mod), fn)(**kw)
            done[label] = "ok"
        except Exception as e:      # best-effort, like the real after-sync steps
            done[label] = f"failed: {str(e)[:120]}"
    return done


# ── lookups for the page ─────────────────────────────────────────────────────
def lookups():
    with engine.connect() as conn:
        customers = conn.execute(text("""SELECT qbo_id, display_name FROM qbo_customers
            WHERE COALESCE(is_project, 0) = 0 AND COALESCE(job, 0) = 0 AND COALESCE(active, 1) = 1
            ORDER BY display_name LIMIT 3000""")).all()
        projects = conn.execute(text("""SELECT qbo_id, display_name, parent_qbo_id FROM qbo_customers
            WHERE is_project = 1 ORDER BY CAST(qbo_id AS UNSIGNED) >= :b DESC, meta_create_time DESC LIMIT 400"""),
                                {"b": CUST_BASE}).all()
        vendors = conn.execute(text("""SELECT vendor_qbo_id, JSON_UNQUOTE(JSON_EXTRACT(raw_json, '$.VendorRef.name')) AS n, COUNT(*) AS c
            FROM qbo_transactions WHERE entity_type IN ('Bill', 'Purchase') AND vendor_qbo_id IS NOT NULL
              AND txn_date > CURDATE() - INTERVAL 18 MONTH
            GROUP BY vendor_qbo_id, n ORDER BY c DESC LIMIT 400""")).all()
        bill_items = conn.execute(text("""SELECT JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')) AS n,
                   JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.value')) AS v, COUNT(*) AS c
            FROM qbo_transaction_lines l JOIN qbo_transactions t ON t.id = l.transaction_id
            WHERE t.entity_type = 'Bill' AND l.line_customer_qbo_id IS NOT NULL AND t.txn_date > CURDATE() - INTERVAL 1 YEAR
            GROUP BY n, v HAVING n IS NOT NULL ORDER BY c DESC LIMIT 25""")).all()
        quotes = conn.execute(text("""SELECT o.id, o.quote_number, o.title, o.status, o.city, o.state,
                   qc.qbo_id AS customer_qbo_id, COALESCE(qc.display_name, o.customer_name_raw) AS customer
            FROM opportunities o LEFT JOIN qbo_customers qc ON qc.id = o.qbo_customer_id
            WHERE o.quote_number IS NOT NULL AND o.project_qbo_id IS NULL AND COALESCE(o.active, 1) = 1
              AND NOT EXISTS (SELECT 1 FROM qbo_transactions t WHERE t.entity_type = 'Estimate' AND t.doc_number = o.quote_number)
            ORDER BY o.id DESC LIMIT 100""")).mappings().all()
        # quote estimates on a customer with no copy on a project yet (newest first)
        quote_ests = conn.execute(text("""SELECT t.qbo_id, t.doc_number, t.total_amt, qc.display_name,
                   JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')) AS st
            FROM qbo_transactions t JOIN qbo_customers qc ON qc.qbo_id = t.customer_qbo_id
            WHERE t.entity_type = 'Estimate' AND COALESCE(qc.is_project, 0) = 0 AND t.txn_date > CURDATE() - INTERVAL 120 DAY
              AND NOT EXISTS (SELECT 1 FROM qbo_transactions t2 JOIN qbo_customers p ON p.qbo_id = t2.customer_qbo_id
                              WHERE t2.entity_type = 'Estimate' AND t2.doc_number = t.doc_number AND p.is_project = 1)
            ORDER BY t.id DESC LIMIT 80""")).mappings().all()
    return {
        "quote_estimates": [{"qbo_id": r["qbo_id"], "doc": r["doc_number"], "total": float(r["total_amt"] or 0),
                             "customer": r["display_name"], "status": r["st"]} for r in quote_ests],
        "customers": [{"qbo_id": r[0], "name": r[1]} for r in customers],
        "projects": [{"qbo_id": r[0], "name": r[1], "fake": int(r[0]) > CUST_BASE} for r in projects],
        "vendors": [{"qbo_id": r[0], "name": r[1]} for r in vendors if r[1]],
        "bill_items": [{"name": r[0], "qbo_id": r[1]} for r in bill_items],
        "estimate_items": SIMPLE_ITEMS,
        "statuses": STATUSES,
        "quotes_without_estimate": [dict(r) for r in quotes],
        "next_estimate_number": _peek_doc("Estimate"),
    }


def _peek_doc(entity):
    with engine.connect() as conn:
        return _next_doc(conn, entity)


def project_docs(project_qbo_id):
    """Estimates and invoices on a project (or customer), for the page's pickers."""
    with engine.connect() as conn:
        rows = conn.execute(text("""SELECT qbo_id, entity_type, doc_number, txn_date, total_amt, balance_amt,
                   JSON_UNQUOTE(JSON_EXTRACT(raw_json, '$.TxnStatus')) AS st,
                   JSON_UNQUOTE(JSON_EXTRACT(raw_json, '$.VendorRef.name')) AS vendor
            FROM qbo_transactions t WHERE entity_type IN ('Estimate', 'Invoice') AND customer_qbo_id = :p
               OR entity_type = 'Bill' AND EXISTS (SELECT 1 FROM qbo_transaction_lines l
                                                   WHERE l.transaction_id = t.id AND l.line_customer_qbo_id = :p)
            ORDER BY FIELD(entity_type, 'Estimate', 'Invoice', 'Bill'), txn_date, id"""), {"p": str(project_qbo_id)}).mappings().all()
    return [{"qbo_id": r["qbo_id"], "type": r["entity_type"], "doc": r["doc_number"], "date": str(r["txn_date"] or ""),
             "total": float(r["total_amt"] or 0), "balance": float(r["balance_amt"] or 0), "status": r["st"],
             "vendor": r["vendor"], "fake": int(r["qbo_id"]) > TXN_BASE} for r in rows]


def made_here():
    """Everything Practice QuickBooks has made since the sandbox was loaded."""
    with engine.connect() as conn:
        cs = conn.execute(text("""SELECT qbo_id, display_name, is_project, meta_create_time FROM qbo_customers
            WHERE CAST(qbo_id AS UNSIGNED) > :b ORDER BY id DESC"""), {"b": CUST_BASE}).mappings().all()
        ts = conn.execute(text("""SELECT t.qbo_id, t.entity_type, t.doc_number, t.txn_date, t.total_amt, t.balance_amt,
                   JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.TxnStatus')) AS st, qc.display_name AS customer,
                   JSON_UNQUOTE(JSON_EXTRACT(t.raw_json, '$.VendorRef.name')) AS vendor
            FROM qbo_transactions t LEFT JOIN qbo_customers qc ON qc.qbo_id = t.customer_qbo_id
            WHERE CAST(t.qbo_id AS UNSIGNED) > :b ORDER BY t.id DESC"""), {"b": TXN_BASE}).mappings().all()
    return {
        "customers": [{"qbo_id": r["qbo_id"], "name": r["display_name"], "project": bool(r["is_project"])} for r in cs],
        "transactions": [{"qbo_id": r["qbo_id"], "type": r["entity_type"], "doc": r["doc_number"],
                          "date": str(r["txn_date"] or ""), "total": float(r["total_amt"] or 0),
                          "balance": float(r["balance_amt"] or 0) if r["balance_amt"] is not None else None,
                          "status": r["st"], "customer": r["customer"], "vendor": r["vendor"]} for r in ts],
    }


# ── customers and projects ───────────────────────────────────────────────────
def create_customer(name):
    name = (name or "").strip()
    if not name:
        raise FakeQboError("Give the customer a name")
    with engine.connect() as conn:
        if conn.execute(text("SELECT 1 FROM qbo_customers WHERE display_name = :n"), {"n": name}).first():
            raise FakeQboError(f"A customer named {name} already exists")
        cid = _next_id(conn, "qbo_customers", CUST_BASE)
    c = {"Id": cid, "Job": False, "Active": True, "IsProject": False, "DisplayName": name, "CompanyName": name,
         "PrintOnCheckName": name, "FullyQualifiedName": name, "Balance": 0.0, "BalanceWithJobs": 0.0,
         "BillWithParent": False, "Taxable": False, "CurrencyRef": USD, "MetaData": _stamp(), "SyncToken": "0",
         "domain": "QBO", "sparse": False, "PreferredDeliveryMethod": "None"}
    _save_customer(c)
    return {"qbo_id": cid, "name": name}


def create_project(estimate_qbo_id, name=None):
    """Make the QuickBooks project for a quote: a project under the quote's customer,
    with a copy of the quote's estimate on it (same number, Accepted), the way the
    office does it in QuickBooks. The Pipeline and Setup link the quote to the
    project through that copy."""
    with engine.connect() as conn:
        row, est = _txn(conn, estimate_qbo_id, "Estimate")
        parent = _cust(conn, row["customer_qbo_id"])
        if parent["is_project"]:
            raise FakeQboError("That estimate is already on a project")
        doc = est.get("DocNumber") or ""
        if not name:
            memo = ((est.get("CustomerMemo") or {}).get("value") or "")
            where = memo.split(" in ")[-1].split("\n")[0].split("|")[0].strip() if " in " in memo else ""
            name = " - ".join(b for b in (doc, parent["display_name"], where) if b)
        if conn.execute(text("SELECT 1 FROM qbo_customers WHERE display_name = :n"), {"n": name}).first():
            raise FakeQboError(f"A project named {name} already exists")
        pid = _next_id(conn, "qbo_customers", CUST_BASE)
        eid = _next_id(conn, "qbo_transactions", TXN_BASE)
    p = {"Id": pid, "Job": True, "Level": 1, "Active": True, "IsProject": True, "ParentRef": {"value": parent["qbo_id"]},
         "DisplayName": name, "PrintOnCheckName": name, "FullyQualifiedName": f"{parent['display_name']}:{name}",
         "Balance": 0.0, "BalanceWithJobs": 0.0, "BillWithParent": True, "Taxable": False, "CurrencyRef": USD,
         "MetaData": _stamp(), "SyncToken": "0", "domain": "QBO", "sparse": False, "PreferredDeliveryMethod": "None"}
    _save_customer(p)
    copy_est = copy.deepcopy(est)
    copy_est.update({"Id": eid, "CustomerRef": {"name": name, "value": pid}, "TxnStatus": "Accepted",
                     "AcceptedDate": est.get("AcceptedDate") or _today().isoformat(),
                     "MetaData": _stamp(), "SyncToken": "0", "LinkedTxn": []})
    _save_txn("Estimate", copy_est)
    if est.get("TxnStatus") != "Accepted":
        set_estimate_status(estimate_qbo_id, "Accepted", run_after=False)
    return {"qbo_id": pid, "name": name, "estimate_qbo_id": eid, "doc": doc}


# ── estimates ────────────────────────────────────────────────────────────────
def _sub_line(n, item, price, cost, desc=None):
    line = {"Id": str(n), "LineNum": n, "Amount": price, "CostAmount": cost, "HomeCostAmount": cost,
            "DetailType": "SalesItemLineDetail", "CustomExtensions": [],
            "SalesItemLineDetail": {"Qty": 1, "UnitPrice": price, "UnitCostPrice": cost,
                                    "ItemRef": {"name": item, "value": ITEM_IDS.get(item, "1")},
                                    "TaxCodeRef": {"value": "NON"}, "ItemAccountRef": REVENUE}}
    if desc:
        line["Description"] = desc
    return line


def _simple_lines(items, scope):
    """items: {item name: {"price": x, "cost": y}} → OPI's grouped estimate lines."""
    lines, n, total, cost_total = [{"Id": "1", "LineNum": 1, "DetailType": "DescriptionOnly", "Description": scope,
                                    "DescriptionLineDetail": {}, "CustomExtensions": []}], 2, 0.0, 0.0
    for gname, gid, gitems in GROUPS:
        gn = n
        n += 1
        subs = []
        for it in gitems:
            v = items.get(it) or {}
            price, cost = _money(v.get("price") or 0), _money(v.get("cost") or 0)
            subs.append(_sub_line(n, it, price, cost, it if it in ("Contract Labor", "Buffer") else None))
            n += 1
        gp, gc = round(sum(s["Amount"] for s in subs), 2), round(sum(s["CostAmount"] for s in subs), 2)
        if not gp and gname != "Installation (Labor)":
            n = gn
            continue
        lines.append({"Id": str(gn), "LineNum": gn, "Amount": gp, "CostAmount": gc, "HomeCostAmount": gc,
                      "DetailType": "GroupLineDetail", "Description": scope if gname == "Installation (Labor)" else None,
                      "GroupLineDetail": {"Quantity": 1, "GroupItemRef": {"name": gname, "value": gid}, "Line": subs},
                      "CustomExtensions": []})
        total += gp
        cost_total += gc
    total, cost_total = round(total, 2), round(cost_total, 2)
    lines.append({"Amount": total, "DetailType": "SubTotalLineDetail", "SubTotalLineDetail": {}})
    return lines, total, cost_total


def _scaled_lines(src, factor):
    lines = copy.deepcopy(src.get("Line") or [])

    def scale(ls):
        for l in ls:
            for k in ("Amount", "CostAmount", "HomeCostAmount"):
                if isinstance(l.get(k), (int, float)):
                    l[k] = round(l[k] * factor, 2)
            d = l.get("SalesItemLineDetail")
            if d:
                for k in ("UnitPrice", "UnitCostPrice"):
                    if isinstance(d.get(k), (int, float)):
                        d[k] = round(d[k] * factor, 2)
            l.pop("LinkedTxn", None)
            if l.get("GroupLineDetail"):
                scale(l["GroupLineDetail"].get("Line") or [])
    scale(lines)
    total = round(sum(l.get("Amount") or 0 for l in lines if l.get("DetailType") != "SubTotalLineDetail"), 2)
    for l in lines:
        if l.get("DetailType") == "SubTotalLineDetail":
            l["Amount"] = total
    cost = round(sum(l.get("CostAmount") or 0 for l in lines if l.get("DetailType") != "SubTotalLineDetail"), 2)
    return lines, total, cost


def create_estimate(customer_qbo_id, doc_number=None, status="Pending", txn_date=None, scope=None,
                    items=None, copy_from=None, total=None):
    """A quote (on a customer) or a change order (on a project). Lines come from
    `items` ({name: {price, cost}}) or a copy of another estimate (`copy_from` =
    its number), scaled to `total` when given."""
    status = status if status in STATUSES else "Pending"
    with engine.connect() as conn:
        cust = _cust(conn, customer_qbo_id)
        doc = (str(doc_number).strip() if doc_number else "") or _next_doc(conn, "Estimate")
        if conn.execute(text("SELECT 1 FROM qbo_transactions WHERE entity_type = 'Estimate' AND doc_number = :d AND customer_qbo_id = :c"),
                        {"d": doc, "c": cust["qbo_id"]}).first():
            raise FakeQboError(f"Estimate #{doc} is already on {cust['display_name']}")
        src = None
        if copy_from:
            r = conn.execute(text("""SELECT raw_json FROM qbo_transactions WHERE entity_type = 'Estimate' AND doc_number = :d
                ORDER BY id DESC LIMIT 1"""), {"d": str(copy_from).strip()}).scalar()
            if not r:
                raise FakeQboError(f"There's no estimate #{copy_from} to copy")
            src = json.loads(r) if isinstance(r, str) else r
        tid = _next_id(conn, "qbo_transactions", TXN_BASE)
    scope = (scope or "").strip() or ("Change order" if cust["is_project"] else "Rack Installation")
    if src:
        base_total = float(src.get("TotalAmt") or 0) or 1.0
        factor = (_money(total) / base_total) if total else 1.0
        lines, amt, cost = _scaled_lines(src, factor)
        if scope:
            for l in lines:
                if l.get("DetailType") in ("DescriptionOnly", "GroupLineDetail") and l.get("Description"):
                    l["Description"] = scope
                    break
    else:
        lines, amt, cost = _simple_lines(items or {}, scope)
    if amt <= 0:
        raise FakeQboError("The estimate adds up to $0: enter at least one price")
    est = {"Id": tid, "domain": "QBO", "sparse": False, "SyncToken": "0", "MetaData": _stamp(),
           "TxnDate": _day(txn_date), "DocNumber": doc, "TxnStatus": status, "CurrencyRef": USD,
           "CustomerRef": {"name": cust["display_name"], "value": cust["qbo_id"]},
           "CustomerMemo": {"value": scope.split("\n")[0][:200]}, "TotalAmt": amt, "TotalCostAmount": cost,
           "HomeTotalCostAmount": cost, "Line": lines, "LinkedTxn": [], "CustomField": [],
           "EmailStatus": "NotSet", "PrintStatus": "NotSet", "ApplyTaxAfterDiscount": False, "FreeFormAddress": False}
    if status == "Accepted":
        est["AcceptedDate"] = _today().isoformat()
    _save_txn("Estimate", est)
    return {"qbo_id": tid, "doc": doc, "total": amt, "cost": cost, "customer": cust["display_name"]}


def set_estimate_status(estimate_qbo_id, status, run_after=True):
    if status not in STATUSES:
        raise FakeQboError(f"Status must be one of {', '.join(STATUSES)}")
    with engine.connect() as conn:
        _row, est = _txn(conn, estimate_qbo_id, "Estimate")
    est["TxnStatus"] = status
    if status == "Accepted":
        est["AcceptedDate"] = est.get("AcceptedDate") or _today().isoformat()
    est["MetaData"] = _stamp((est.get("MetaData") or {}).get("CreateTime"))
    est["SyncToken"] = str(int(est.get("SyncToken") or 0) + 1)
    _save_txn("Estimate", est)
    return {"qbo_id": str(estimate_qbo_id), "status": status}


# ── invoices and payments ────────────────────────────────────────────────────
def create_invoice(estimate_qbo_id, percent=100, txn_date=None, terms_days=30, doc_number=None):
    """Invoice `percent` of an estimate (progress billing), linked to it like a
    QuickBooks 'create invoice from estimate'."""
    pct = float(percent or 0)
    if not 0 < pct <= 100:
        raise FakeQboError("Bill between 1% and 100% of the estimate")
    with engine.connect() as conn:
        row, est = _txn(conn, estimate_qbo_id, "Estimate")
        cust = _cust(conn, row["customer_qbo_id"])
        iid = _next_id(conn, "qbo_transactions", TXN_BASE)
        doc = (str(doc_number).strip() if doc_number else "") or _next_doc(conn, "Invoice")
    q = pct / 100.0
    lines = copy.deepcopy(est.get("Line") or [])

    def bill(ls):
        for l in ls:
            for k in ("CostAmount", "HomeCostAmount"):
                l.pop(k, None)
            d = l.get("SalesItemLineDetail")
            if d:
                d.pop("UnitCostPrice", None)
                d["Qty"] = round((d.get("Qty") or 1) * q, 4)
                l["Amount"] = round((d.get("UnitPrice") or 0) * d["Qty"], 2)
                l["LinkedTxn"] = [{"TxnId": str(estimate_qbo_id), "TxnType": "Estimate", "TxnLineId": l.get("Id")}]
            if l.get("GroupLineDetail"):
                bill(l["GroupLineDetail"].get("Line") or [])
                l["Amount"] = round(sum(s.get("Amount") or 0 for s in l["GroupLineDetail"].get("Line") or []), 2)
    bill(lines)
    amt = round(sum(l.get("Amount") or 0 for l in lines if l.get("DetailType") != "SubTotalLineDetail"), 2)
    for l in lines:
        if l.get("DetailType") == "SubTotalLineDetail":
            l["Amount"] = amt
    day = _day(txn_date)
    inv = {"Id": iid, "domain": "QBO", "sparse": False, "SyncToken": "0", "MetaData": _stamp(),
           "TxnDate": day, "DueDate": (date.fromisoformat(day) + timedelta(days=int(terms_days or 30))).isoformat(),
           "DocNumber": doc, "CurrencyRef": USD, "CustomerRef": {"name": cust["display_name"], "value": cust["qbo_id"]},
           "SalesTermRef": {"name": f"Net {int(terms_days or 30)}", "value": "3"},
           "TotalAmt": amt, "Balance": amt, "Line": lines, "CustomField": [],
           "LinkedTxn": [{"TxnId": str(estimate_qbo_id), "TxnType": "Estimate"}],
           "EmailStatus": "EmailSent", "PrintStatus": "NotSet", "ApplyTaxAfterDiscount": False}
    _save_txn("Invoice", inv)
    # the estimate lists its invoices; fully billed → Closed, as QuickBooks does
    est.setdefault("LinkedTxn", []).append({"TxnId": iid, "TxnType": "Invoice"})
    with engine.connect() as conn:
        billed = 0.0
        for l in est["LinkedTxn"]:
            if l.get("TxnType") == "Invoice":
                billed += float(conn.execute(text("SELECT total_amt FROM qbo_transactions WHERE entity_type = 'Invoice' AND qbo_id = :q ORDER BY id DESC LIMIT 1"),
                                             {"q": str(l["TxnId"])}).scalar() or 0)
    if billed >= float(est.get("TotalAmt") or 0) - 0.01:
        est["TxnStatus"] = "Closed"
    est["MetaData"] = _stamp((est.get("MetaData") or {}).get("CreateTime"))
    _save_txn("Estimate", est)
    return {"qbo_id": iid, "doc": doc, "total": amt, "due": inv["DueDate"]}


def record_payment(invoice_qbo_id, txn_date=None, amount=None):
    with engine.connect() as conn:
        row, inv = _txn(conn, invoice_qbo_id, "Invoice")
        pid = _next_id(conn, "qbo_transactions", TXN_BASE)
    bal = float(inv.get("Balance") or 0)
    if bal <= 0:
        raise FakeQboError("That invoice is already paid")
    amt = min(_money(amount), bal) if amount else bal
    pay = {"Id": pid, "domain": "QBO", "sparse": False, "SyncToken": "0", "MetaData": _stamp(), "TxnDate": _day(txn_date),
           "TotalAmt": amt, "UnappliedAmt": 0, "CurrencyRef": USD, "CustomerRef": inv.get("CustomerRef"),
           "Line": [{"Amount": amt, "LinkedTxn": [{"TxnId": str(invoice_qbo_id), "TxnType": "Invoice"}]}]}
    _save_txn("Payment", pay)
    inv["Balance"] = round(bal - amt, 2)
    inv.setdefault("LinkedTxn", []).append({"TxnId": pid, "TxnType": "Payment"})
    inv["MetaData"] = _stamp((inv.get("MetaData") or {}).get("CreateTime"))
    inv["SyncToken"] = str(int(inv.get("SyncToken") or 0) + 1)
    _save_txn("Invoice", inv)
    return {"qbo_id": pid, "amount": amt, "invoice_balance": inv["Balance"]}


# ── bills ────────────────────────────────────────────────────────────────────
def create_bill(project_qbo_id, vendor_qbo_id, item, amount, txn_date=None, due_days=30, paid=False,
                paid_date=None, doc_number=None, memo=None):
    """A vendor bill booked to a project. The item decides the expense category
    (Materials, Lodging, Lifts...); Contract Labor is a crew payment."""
    amt = _money(amount)
    if amt <= 0:
        raise FakeQboError("Enter the bill amount")
    with engine.connect() as conn:
        proj = _cust(conn, project_qbo_id)
        vname = conn.execute(text("""SELECT JSON_UNQUOTE(JSON_EXTRACT(raw_json, '$.VendorRef.name')) FROM qbo_transactions
            WHERE vendor_qbo_id = :v ORDER BY id DESC LIMIT 1"""), {"v": str(vendor_qbo_id)}).scalar()
        if not vname:
            raise FakeQboError("Pick a vendor from the list")
        iref = conn.execute(text("""SELECT JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.value'))
            FROM qbo_transaction_lines l WHERE JSON_UNQUOTE(JSON_EXTRACT(l.raw_json, '$.ItemBasedExpenseLineDetail.ItemRef.name')) = :n
            ORDER BY l.id DESC LIMIT 1"""), {"n": item}).scalar() or ITEM_IDS.get(item)
        if not iref:
            raise FakeQboError("Pick an item from the list")
        bid = _next_id(conn, "qbo_transactions", TXN_BASE)
    day = _day(txn_date)
    bill = {"Id": bid, "domain": "QBO", "sparse": False, "SyncToken": "0", "MetaData": _stamp(), "TxnDate": day,
            "DueDate": (date.fromisoformat(day) + timedelta(days=int(due_days or 0))).isoformat(),
            "DocNumber": (doc_number or "").strip() or None, "PrivateNote": memo or None,
            "TotalAmt": amt, "Balance": amt, "CurrencyRef": USD, "VendorRef": {"name": vname, "value": str(vendor_qbo_id)},
            "APAccountRef": {"name": "Accounts Payable", "value": "7"}, "LinkedTxn": [],
            "Line": [{"Id": "1", "LineNum": 1, "Amount": amt, "Description": memo or item, "LinkedTxn": [],
                      "DetailType": "ItemBasedExpenseLineDetail", "CustomExtensions": [],
                      "ItemBasedExpenseLineDetail": {"ItemRef": {"name": item, "value": iref}, "Qty": 1, "UnitPrice": amt,
                                                     "CustomerRef": {"name": proj["display_name"], "value": proj["qbo_id"]},
                                                     "BillableStatus": "NotBillable", "TaxCodeRef": {"value": "NON"}}}]}
    bill = {k: v for k, v in bill.items() if v is not None}
    _save_txn("Bill", bill)
    out = {"qbo_id": bid, "total": amt, "vendor": vname}
    if paid:
        out["payment"] = pay_bill(bid, paid_date or day)
    return out


def pay_bill(bill_qbo_id, txn_date=None):
    with engine.connect() as conn:
        _row, bill = _txn(conn, bill_qbo_id, "Bill")
        pid = _next_id(conn, "qbo_transactions", TXN_BASE)
    bal = float(bill.get("Balance") or 0)
    if bal <= 0:
        raise FakeQboError("That bill is already paid")
    bp = {"Id": pid, "domain": "QBO", "sparse": False, "SyncToken": "0", "MetaData": _stamp(), "TxnDate": _day(txn_date),
          "TotalAmt": bal, "PayType": "Check", "CurrencyRef": USD, "VendorRef": bill.get("VendorRef"),
          "Line": [{"Amount": bal, "LinkedTxn": [{"TxnId": str(bill_qbo_id), "TxnType": "Bill"}]}]}
    _save_txn("BillPayment", bp)
    bill["Balance"] = 0
    bill.setdefault("LinkedTxn", []).append({"TxnId": pid, "TxnType": "BillPaymentCheck"})
    bill["MetaData"] = _stamp((bill.get("MetaData") or {}).get("CreateTime"))
    bill["SyncToken"] = str(int(bill.get("SyncToken") or 0) + 1)
    _save_txn("Bill", bill)
    return {"qbo_id": pid, "amount": bal}


# ── undo one ─────────────────────────────────────────────────────────────────
def delete_made_here(qbo_id):
    """Delete one record Practice QuickBooks made (as if deleted in QuickBooks)."""
    if int(qbo_id) <= TXN_BASE:
        raise FakeQboError("Only records made on this page can be deleted here")
    with engine.connect() as conn:
        row, _raw = _txn(conn, qbo_id)
        realm = _realm(conn)
    n = Q._delete_local_transactions(realm, row["entity_type"], [str(qbo_id)])
    return {"deleted": n, "type": row["entity_type"]}
