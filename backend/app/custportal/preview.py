"""Customer portal "View as customer" (12/14, owner): OPI staff open the portal exactly
as a customer sees it, to check it looks right and to help a customer find their way.

  Staff (page.customers)
    GET  /api/customer-portal/preview/options?q=    who can be previewed: customer companies
                                                     (with app projects or only QuickBooks
                                                     history, login or not), each login, and
                                                     projects (opens the preview on that project)
    POST /api/customer-portal/preview                (routes.py) {customer_qbo_id} or {access_id}
                                                     -> a 2-hour read-only preview session

The preview session calls the customer endpoints (same data builders, same filters
as the real portal). It is read-only: approving or declining a change order, marking
updates read and the email switch refuse it, and the dashboard stores no automatic
updates for it. Opening one is audited (custportal.preview).
"""
from fastapi import Depends
from sqlalchemy import text

from app.auth import require_capability
from app.db import engine
from app.custportal.routes import router, STAFF, X


def _roots(conn):
    """{qbo_id: (root qbo_id, row)} from one read of qbo_customers."""
    rows = conn.execute(text("SELECT id, qbo_id, parent_qbo_id, display_name, is_project FROM qbo_customers")).mappings().all()
    by = {str(r["qbo_id"]): r for r in rows}
    root = {}
    for q in by:
        cur, hops = q, 0
        while by[cur]["parent_qbo_id"] and str(by[cur]["parent_qbo_id"]) in by and hops < 6:
            cur, hops = str(by[cur]["parent_qbo_id"]), hops + 1
        root[q] = cur
    return by, root


@router.get("/preview/options")
def preview_options(q: str = "", user=Depends(require_capability(STAFF))):
    q = (q or "").strip()
    ql = q.lower()
    with engine.connect() as conn:
        logins = [dict(r) for r in conn.execute(text("""
            SELECT a.id, a.customer_qbo_id, a.name, a.email, a.active, a.last_used_at,
                   (a.expires_at IS NOT NULL AND a.expires_at < UTC_TIMESTAMP()) expired
            FROM customer_portal_access a ORDER BY a.active DESC, a.last_used_at IS NULL, a.last_used_at DESC, a.id DESC""")).mappings()]
        if len(q) < 2:
            # no search yet: the customers who have a login (the ones staff help most)
            by = {str(r[0]): r[1] for r in conn.execute(X("SELECT qbo_id, display_name FROM qbo_customers WHERE qbo_id IN :i", "i"),
                                                        {"i": list({str(a["customer_qbo_id"]) for a in logins}) or ["-"]}).all()}
            cust = {}
            for a in logins:
                cq = str(a["customer_qbo_id"])
                c = cust.setdefault(cq, {"qbo_id": cq, "name": by.get(cq) or cq, "logins": 0, "projects": None, "invoices": None})
                c["logins"] += 1 if a["active"] and not a["expired"] else 0
            return {"customers": list(cust.values())[:15], "logins": [_login(a, by) for a in logins[:15]], "projects": []}
        by, root = _roots(conn)
        hit_c = [k for k, r in by.items() if ql in (r["display_name"] or "").lower()]
        roots = []
        for k in hit_c:
            r = root[k]
            if r not in roots:
                roots.append(r)
        roots = roots[:40]
        tree = {}
        for k, r in root.items():
            if r in roots:
                tree.setdefault(r, []).append(k)
        allids = [k for r in roots for k in tree.get(r, [])] or ["-"]
        app = {str(r[0]) for r in conn.execute(X("""SELECT qc.qbo_id FROM qbo_customers qc JOIN projects p ON p.qbo_customer_id = qc.id
                                                    WHERE qc.qbo_id IN :i AND COALESCE(p.status, '') <> 'canceled'""", "i"), {"i": allids}).all()}
        inv = {str(r[0]): int(r[1]) for r in conn.execute(X("""SELECT customer_qbo_id, COUNT(DISTINCT qbo_id) FROM qbo_transactions
                                                              WHERE entity_type = 'Invoice' AND customer_qbo_id IN :i
                                                              GROUP BY customer_qbo_id""", "i"), {"i": allids}).all()}
    nlog = {}
    for a in logins:
        if a["active"] and not a["expired"]:
            r = root.get(str(a["customer_qbo_id"]), str(a["customer_qbo_id"]))
            nlog[r] = nlog.get(r, 0) + 1
    customers = []
    for r in roots:
        ids = tree.get(r, [])
        n_app = sum(1 for k in ids if k in app)
        n_inv = sum(inv.get(k, 0) for k in ids)
        if not n_app and not n_inv and not nlog.get(r):
            continue                      # nothing to show in the portal
        customers.append({"qbo_id": r, "name": by[r]["display_name"], "projects": n_app, "invoices": n_inv,
                          "logins": nlog.get(r, 0)})
    customers.sort(key=lambda c: (not c["name"].lower().startswith(ql), -(c["logins"] > 0), -c["projects"], c["name"]))
    projects = [{"qbo_id": k, "name": by[k]["display_name"], "customer_qbo_id": root[k], "customer": by[root[k]]["display_name"]}
                for k in hit_c if k in app and root[k] != k][:12]
    names = {k: by[k]["display_name"] for k in by}
    lg = [_login(a, names) for a in logins
          if ql in (a["email"] or "").lower() or ql in (a["name"] or "").lower()
          or ql in (names.get(str(a["customer_qbo_id"])) or "").lower()][:15]
    return {"customers": customers[:20], "logins": lg, "projects": projects}


def _login(a, names):
    return {"id": a["id"], "customer_qbo_id": str(a["customer_qbo_id"]), "customer": names.get(str(a["customer_qbo_id"])),
            "name": a["name"], "email": a["email"], "active": bool(a["active"]) and not a["expired"],
            "last_used": str(a["last_used_at"])[:10] if a["last_used_at"] else None}
