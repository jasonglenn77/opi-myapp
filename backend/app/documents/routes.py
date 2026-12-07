"""
Document system (Phase 2). The 9-folder structure (mirrors OPI's Google Drive)
attached to any entity: estimate / job / project. S3-backed via the `documents`
table. Folders are gated by stage — estimates show 1-5, jobs/projects show all 9.
Read/write gated by page.customers.
"""
from typing import Optional
from pydantic import BaseModel

from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Query
from sqlalchemy import text

from app.db import engine
from app.auth import get_current_user
from app.permissions import has_capability, PAGE_CUSTOMERS, PAGE_PM_PORTAL
from app.s3 import s3_client, AWS_BUCKET, build_document_key, signed_file_url

router = APIRouter(prefix="/api/documents", tags=["documents"])

# Canonical folder tree (mirrors the Google Drive structure). `stage` =
# 'estimate' folders show on every entity; 'project' folders only on jobs/projects.
FOLDER_TREE = [
    {"key": "1_request_for_quote", "label": "1 Request for Quote", "stage": "estimate"},
    {"key": "2_drawings_calcs",    "label": "2 Drawings and Calcs", "stage": "estimate"},
    {"key": "3_bill_of_materials", "label": "3 Bill of Materials", "stage": "estimate"},
    {"key": "4_quotes",            "label": "4 Quotes", "stage": "estimate"},
    {"key": "5_purchase_orders",   "label": "5 Purchase Orders", "stage": "estimate"},
    {"key": "6_project_management", "label": "6 Project Management", "stage": "project", "children": [
        {"key": "6_project_management/1_kickoff", "label": "1 Kickoff"},
        {"key": "6_project_management/2_construction", "label": "2 Construction Progression Updates", "children": [
            {"key": "6_project_management/2_construction/1_before_pictures", "label": "1 Before Pictures"},
            {"key": "6_project_management/2_construction/2_active_pictures", "label": "2 Active Pictures"},
            {"key": "6_project_management/2_construction/3_bols", "label": "3 BOL's"},
            {"key": "6_project_management/2_construction/4_drawing_updates", "label": "4 Drawing Updates"},
            {"key": "6_project_management/2_construction/5_anchor_installation", "label": "5 Anchor Installation"},
            {"key": "6_project_management/2_construction/6_project_completion", "label": "6 Project Completion"},
        ]},
    ]},
    {"key": "7_notes",     "label": "7 Notes", "stage": "project"},
    {"key": "8_receipts",  "label": "8 Receipts", "stage": "project", "children": [
        {"key": "8_receipts/materials", "label": "Materials"},
        {"key": "8_receipts/travel",    "label": "Travel"},
    ]},
    {"key": "9_marketing", "label": "9 Marketing", "stage": "project"},
    # Crew Portal (2026-09-22): the ONLY folder crews can see. The PM curates
    # it; the crew portal lists it read-only via /api/crew-portal/documents.
    {"key": "10_crew_documents", "label": "10 Crew Documents", "stage": "project"},
]

VALID_TYPES = ("estimate", "job", "project", "opportunity")

# The 5 estimate-stage folders (owned by the opportunity in the ownership+join
# model). Everything else (6–9 + children) is project-stage, owned by the project.
ESTIMATE_FOLDER_KEYS = {
    "1_request_for_quote", "2_drawings_calcs", "3_bill_of_materials",
    "4_quotes", "5_purchase_orders",
}


def _linked_project_qbo_id(conn, opp_id):
    """The QBO project an opportunity is linked to (or None)."""
    return conn.execute(
        text("SELECT project_qbo_id FROM opportunities WHERE id = :i"),
        {"i": opp_id}).scalar()


def _linked_opportunity_id(conn, project_qbo_id):
    """The opportunity linked to a QBO project (most recent, or None)."""
    return conn.execute(
        text("SELECT id FROM opportunities WHERE project_qbo_id = :p ORDER BY id DESC LIMIT 1"),
        {"p": project_qbo_id}).scalar()


def store_document_bytes(entity_type, entity_id, folder, filename, body,
                         content_type="application/octet-stream", user_id=None):
    """Store raw bytes as a document (S3 put + `documents` row). Reused by the
    estimate-PDF endpoint to file a generated quote into the '4 Quotes' folder.
    Returns the new document id."""
    key = build_document_key(entity_type, str(entity_id), folder, filename)
    s3_client.put_object(Bucket=AWS_BUCKET, Key=key, Body=body, ContentType=content_type)
    with engine.begin() as conn:
        return conn.execute(text("""
            INSERT INTO documents (entity_type, entity_id, folder, s3_bucket, s3_key,
                original_filename, content_type, size_bytes, uploaded_by_user_id)
            VALUES (:t,:i,:f,:b,:k,:fn,:ct,:sz,:u)
        """), {"t": entity_type, "i": str(entity_id), "f": folder, "b": AWS_BUCKET, "k": key,
               "fn": filename, "ct": content_type, "sz": len(body), "u": user_id}).lastrowid


def _gated_tree(entity_type: str, linked: bool = False, used_keys=None):
    """Which folders an entity shows. Estimates: the 5 estimate-stage folders.
    Opportunities: 5 folders normally, but ALL 9 once linked to a project (it's a
    project now). Jobs/projects: all 9. `used_keys` (folders that already hold
    files, e.g. Drive-synced project content on a quote with no project yet)
    adds those project-stage folders so nothing filed is hidden."""
    if entity_type == "estimate" or (entity_type == "opportunity" and not linked):
        used_tops = {k.split("/")[0] for k in (used_keys or ())}
        return [n for n in FOLDER_TREE if n.get("stage") == "estimate" or n["key"] in used_tops]
    return FOLDER_TREE


def _all_keys(nodes):
    keys = []
    for n in nodes:
        keys.append(n["key"])
        if n.get("children"):
            keys.extend(_all_keys(n["children"]))
    return keys


def _require(user):
    # page.customers = office document workspace; page.pm_portal = the PM
    # portal's Documents tab (same S3 folder tree, same endpoints).
    if not (has_capability(user, PAGE_CUSTOMERS) or has_capability(user, PAGE_PM_PORTAL)):
        raise HTTPException(status_code=403, detail="Insufficient permissions")


def _entity_meta(conn, etype, eid):
    if etype in ("project", "job"):
        # resolve to root customer for the header
        cur = conn.execute(text("SELECT display_name, parent_qbo_id FROM qbo_customers WHERE qbo_id=:id"),
                           {"id": eid}).mappings().first()
        if not cur:
            return None
        name = cur["display_name"]
        root_name, pq, guard = name, cur["parent_qbo_id"], 0
        while pq and guard < 10:
            p = conn.execute(text("SELECT display_name, parent_qbo_id FROM qbo_customers WHERE qbo_id=:id"),
                             {"id": pq}).mappings().first()
            if not p:
                break
            root_name, pq, guard = p["display_name"], p["parent_qbo_id"], guard + 1
        return {"name": name, "customer_name": root_name}
    if etype == "estimate":
        r = conn.execute(text("""
            SELECT t.doc_number, c.display_name AS cust,
                   JSON_UNQUOTE(JSON_EXTRACT(t.raw_json,'$.CustomerMemo.value')) AS memo
            FROM qbo_transactions t LEFT JOIN qbo_customers c ON c.qbo_id = t.customer_qbo_id
            WHERE t.qbo_id=:id AND t.entity_type='Estimate'
        """), {"id": eid}).mappings().first()
        if not r:
            return None
        nm = (f"#{r['doc_number']} {r['memo'] or ''}").strip() if r["doc_number"] else (r["memo"] or "Estimate")
        return {"name": nm, "customer_name": r["cust"]}
    if etype == "opportunity":
        r = conn.execute(text("""
            SELECT o.title, o.quote_number,
                   COALESCE(qc.display_name, o.customer_name_raw) AS cust
            FROM opportunities o LEFT JOIN qbo_customers qc ON qc.id = o.qbo_customer_id
            WHERE o.id = :id
        """), {"id": eid}).mappings().first()
        if not r:
            return None
        nm = r["title"] or (f"Quote #{r['quote_number']}" if r["quote_number"] else "Opportunity")
        return {"name": nm, "customer_name": r["cust"]}
    return None


@router.get("/{entity_type}/{entity_id}")
def get_entity_documents(entity_type: str, entity_id: str, user=Depends(get_current_user)):
    """Folder tree (gated by stage) + the files filed in each folder + entity header."""
    _require(user)
    if entity_type not in VALID_TYPES:
        raise HTTPException(status_code=400, detail="Bad entity_type")
    with engine.connect() as conn:
        meta = _entity_meta(conn, entity_type, entity_id)
        if not meta:
            raise HTTPException(status_code=404, detail="Entity not found")

        # Ownership + join: an opportunity owns its estimate folders (1–5); a
        # project owns the project folders (6–9). When linked, each view MERGES
        # the counterpart's docs so the linked project shows the estimate docs
        # and the linked opportunity shows the project docs — without ever moving
        # them, so unlinking is non-destructive and the opp keeps its count.
        sources = [(entity_type, entity_id)]
        linked = False
        if entity_type == "opportunity":
            proj = _linked_project_qbo_id(conn, entity_id)
            if proj:
                linked = True
                sources.append(("project", str(proj)))
        elif entity_type in ("project", "job"):
            opp = _linked_opportunity_id(conn, entity_id)
            if opp is not None:
                sources.append(("opportunity", str(opp)))

        clauses = " OR ".join(f"(d.entity_type=:t{k} AND d.entity_id=:i{k})" for k in range(len(sources)))
        params = {}
        for k, (t, i) in enumerate(sources):
            params[f"t{k}"] = t
            params[f"i{k}"] = i
        rows = conn.execute(text(f"""
            SELECT d.id, d.folder, d.original_filename, d.content_type, d.size_bytes, d.created_at,
                   d.source_drive_id, d.drive_path, d.drive_link, d.s3_key, d.drive_removed_at, d.drive_removed_reason,
                   d.customer_share,
                   TRIM(CONCAT(COALESCE(u.first_name,''),' ',COALESCE(u.last_name,''))) AS uploaded_by
            FROM documents d LEFT JOIN users u ON u.id = d.uploaded_by_user_id
            WHERE {clauses}
            ORDER BY d.created_at DESC
        """), params).mappings().all()
    from app.custportal.sharing import shared as _cshared, never as _cnever, why as _cwhy
    on_job = entity_type in ("project", "job") or linked    # only a job's files can reach the customer portal
    files_by_folder = {}
    for r in rows:
        files_by_folder.setdefault(r["folder"], []).append({
            # 12/6: what the customer portal shows (app/custportal/sharing.py)
            "customer": {"shown": _cshared(r["folder"], r["original_filename"], r["customer_share"]),
                         "locked": _cnever(r["folder"], r["original_filename"]), "set": r["customer_share"],
                         "why": _cwhy(r["folder"], r["original_filename"], r["customer_share"])} if on_job else None,
            "id": r["id"], "filename": r["original_filename"], "content_type": r["content_type"],
            "size_bytes": int(r["size_bytes"] or 0), "created_at": str(r["created_at"]) if r["created_at"] else None,
            "uploaded_by": (r["uploaded_by"] or "").strip() or None,
            # Google Drive sync provenance (app/gsync/docs_sync.py)
            "from_drive": bool(r["source_drive_id"]), "drive_path": r["drive_path"],
            "drive_link": r["drive_link"], "link_only": bool(r["source_drive_id"]) and not r["s3_key"],
            "drive_removed_at": str(r["drive_removed_at"]) if r["drive_removed_at"] else None,
            "drive_removed_reason": r["drive_removed_reason"],
        })
    return {"entity": {"type": entity_type, "id": entity_id, **meta},
            "tree": _gated_tree(entity_type, linked=linked, used_keys=files_by_folder.keys()),
            "files": files_by_folder}


@router.post("/{entity_type}/{entity_id}")
async def upload_document(entity_type: str, entity_id: str, folder: str = Query(...),
                          file: UploadFile = File(...), user=Depends(get_current_user)):
    _require(user)
    if entity_type not in VALID_TYPES:
        raise HTTPException(status_code=400, detail="Bad entity_type")

    body = await file.read()
    if len(body) > 100 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="File exceeds 100 MB limit")

    with engine.begin() as conn:
        # Resolve the link so linked opportunities accept project folders, and
        # route each upload to its owner: estimate folders (1–5) → the
        # opportunity, project folders (6–9) → the project. Backfilling a project
        # with no linked opportunity keeps estimate docs on the project.
        is_estimate_folder = folder in ESTIMATE_FOLDER_KEYS
        own_type, own_id, linked = entity_type, entity_id, False
        if entity_type == "opportunity":
            proj = _linked_project_qbo_id(conn, entity_id)
            if proj:
                linked = True
                if not is_estimate_folder:
                    own_type, own_id = "project", str(proj)
        elif entity_type in ("project", "job"):
            if is_estimate_folder:
                opp = _linked_opportunity_id(conn, entity_id)
                if opp is not None:
                    own_type, own_id = "opportunity", str(opp)

        used = [r[0] for r in conn.execute(text(
            "SELECT DISTINCT folder FROM documents WHERE entity_type = :t AND entity_id = :i"),
            {"t": entity_type, "i": entity_id})] if entity_type in ("opportunity", "estimate") and not linked else None
        if folder not in _all_keys(_gated_tree(entity_type, linked=linked, used_keys=used)):
            raise HTTPException(status_code=400, detail="Unknown folder for this entity")

        key = build_document_key(own_type, own_id, folder, file.filename or "file")
        s3_client.put_object(Bucket=AWS_BUCKET, Key=key, Body=body,
                             ContentType=file.content_type or "application/octet-stream")
        new_id = conn.execute(text("""
            INSERT INTO documents (entity_type, entity_id, folder, s3_bucket, s3_key,
                original_filename, content_type, size_bytes, uploaded_by_user_id)
            VALUES (:t,:i,:f,:b,:k,:fn,:ct,:sz,:u)
        """), {"t": own_type, "i": own_id, "f": folder, "b": AWS_BUCKET, "k": key,
               "fn": file.filename, "ct": file.content_type, "sz": len(body), "u": user.get("id")}).lastrowid
    return {"ok": True, "id": new_id}


@router.get("/file/{doc_id}/url")
def document_url(doc_id: int, download: bool = False, user=Depends(get_current_user)):
    _require(user)
    with engine.connect() as conn:
        r = conn.execute(text("SELECT s3_key, original_filename, drive_link FROM documents WHERE id=:id"),
                         {"id": doc_id}).mappings().first()
    if not r:
        raise HTTPException(status_code=404, detail="Document not found")
    if not r["s3_key"] and r["drive_link"]:      # link-only Drive row (export too big, shortcut, form)
        return {"url": r["drive_link"], "filename": r["original_filename"], "drive_link_only": True}
    return {"url": signed_file_url(r["s3_key"], disposition=_attach(r["original_filename"]) if download else None),
            "filename": r["original_filename"]}


# ── In-app viewer (preview.py) ──────────────────────────────────────────────
PREVIEW_HTML_MAX = 20 * 1024 * 1024
CONTENT_MAX = 60 * 1024 * 1024


def _doc_row(doc_id):
    with engine.connect() as conn:
        r = conn.execute(text("""SELECT id, s3_key, original_filename, content_type, size_bytes, drive_link, source_drive_id
                                 FROM documents WHERE id = :id"""), {"id": doc_id}).mappings().first()
    if not r:
        raise HTTPException(status_code=404, detail="Document not found")
    return r


def _attach(name):
    from urllib.parse import quote
    return f"attachment; filename*=UTF-8''{quote(name or 'file')}"


@router.get("/file/{doc_id}/preview")
def document_preview(doc_id: int, user=Depends(get_current_user)):
    """How the viewer should show a file: {kind: pdf|image|video|html|drive|none, ...}."""
    _require(user)
    from . import preview as PV
    r = _doc_row(doc_id)
    name = r["original_filename"] or "file"
    base = {"id": r["id"], "filename": name, "drive_link": r["drive_link"], "size_bytes": int(r["size_bytes"] or 0)}
    if not r["s3_key"]:                     # link-only Drive row: Google's own viewer
        if r["source_drive_id"]:
            return {**base, "kind": "drive", "embed_url": f"https://drive.google.com/file/d/{r['source_drive_id']}/preview",
                    "open_url": r["drive_link"]}
        return {**base, "kind": "none"}
    kind = PV.kind_of(name, r["content_type"])
    base["download_url"] = signed_file_url(r["s3_key"], disposition=_attach(name))
    if kind in ("pdf", "image"):
        if (r["size_bytes"] or 0) > CONTENT_MAX:
            return {**base, "kind": kind, "url": signed_file_url(r["s3_key"], disposition="inline",
                                                                 content_type=PV.MIME.get(PV.ext_of(name)))}
        return {**base, "kind": kind, "content_path": f"/documents/file/{r['id']}/content"}
    if kind == "video":
        return {**base, "kind": "video", "url": signed_file_url(r["s3_key"], disposition="inline",
                                                                content_type=PV.MIME.get(PV.ext_of(name)))}
    if kind == "html" and (r["size_bytes"] or 0) <= PREVIEW_HTML_MAX:
        try:
            data = s3_client.get_object(Bucket=AWS_BUCKET, Key=r["s3_key"])["Body"].read()
            return {**base, "kind": "html", "html": PV.render_html(name, data)}
        except Exception as e:
            return {**base, "kind": "none", "reason": f"This file couldn't be previewed ({type(e).__name__})."}
    reason = ("Outlook .msg emails can't be previewed yet." if PV.ext_of(name) == "msg"
              else "This file type can't be previewed in the app.")
    return {**base, "kind": "none", "reason": reason}


@router.get("/file/{doc_id}/content")
def document_content(doc_id: int, user=Depends(get_current_user)):
    """The file's bytes, inline (same-origin, so the viewer can print it). HEIC
    photos come back as JPEG."""
    _require(user)
    from fastapi.responses import Response
    from . import preview as PV
    r = _doc_row(doc_id)
    if not r["s3_key"]:
        raise HTTPException(status_code=404, detail="No stored copy of this file")
    if (r["size_bytes"] or 0) > CONTENT_MAX:
        raise HTTPException(status_code=413, detail="File too large to preview")
    name = r["original_filename"] or "file"
    data = s3_client.get_object(Bucket=AWS_BUCKET, Key=r["s3_key"])["Body"].read()
    e = PV.ext_of(name)
    ctype = PV.MIME.get(e) or r["content_type"] or "application/octet-stream"
    if e in PV.HEIC_EXT:
        data, ctype = PV.heic_to_jpeg(data), "image/jpeg"
    return Response(content=data, media_type=ctype,
                    headers={"Content-Disposition": "inline", "Cache-Control": "private, max-age=600"})


_drive_cache = {}


@router.get("/drive/{file_id}/preview")
def drive_preview(file_id: str, sheet: Optional[str] = None, user=Depends(get_current_user)):
    """A Google Drive sheet the app reads data from (the B250, a crew Payment
    Schedule), shown as HTML. Only files the app has recorded as a data source."""
    from app.permissions import PAGE_CASHFLOW
    if not (has_capability(user, PAGE_CUSTOMERS) or has_capability(user, PAGE_CASHFLOW)):
        raise HTTPException(status_code=403, detail="Insufficient permissions")
    import time
    from app import gdrive
    from . import preview as PV
    with engine.connect() as conn:
        known = conn.execute(text("""
            SELECT file_name FROM gsync_b250_snapshot WHERE file_id = :f
            UNION ALL SELECT name FROM gsync_payment_files WHERE file_id = :f LIMIT 1"""), {"f": file_id}).scalar()
    if known is None:
        raise HTTPException(status_code=404, detail="Not a data source the app reads")
    key = (file_id, sheet)
    hit = _drive_cache.get(key)
    if hit and time.time() - hit[0] < 600:
        return hit[1]
    meta = gdrive.get(file_id)
    if (meta.get("mimeType") or "").startswith("application/vnd.google-apps"):
        data = gdrive.export(file_id, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
    else:
        data = gdrive.download(file_id)
    name = meta.get("name") or known or "Sheet"
    out = {"kind": "html", "filename": name + ("" if name.lower().endswith(".xlsx") else ""),
           "html": PV.xlsx_html(data, name, sheet), "open_url": f"https://drive.google.com/open?id={file_id}",
           "sheet": sheet, "modified": meta.get("modifiedTime")}
    _drive_cache[key] = (time.time(), out)
    return out


@router.delete("/file/{doc_id}")
def delete_document(doc_id: int, user=Depends(get_current_user)):
    _require(user)
    with engine.begin() as conn:
        r = conn.execute(text("SELECT s3_bucket, s3_key, source_drive_id, drive_path FROM documents WHERE id=:id"),
                         {"id": doc_id}).mappings().first()
        if not r:
            raise HTTPException(status_code=404, detail="Document not found")
        try:
            from app.s3 import S3_SHARED_READONLY
            if r["s3_key"] and not S3_SHARED_READONLY:
                s3_client.delete_object(Bucket=r["s3_bucket"], Key=r["s3_key"])
        except Exception:
            pass  # row removal proceeds even if S3 delete fails
        if r["source_drive_id"]:
            # Copied from Google Drive: remember the delete so the nightly Drive
            # sync doesn't copy the file back.
            conn.execute(text("""
                INSERT INTO drive_file_state (drive_id, status, path) VALUES (:d, 'deleted_in_app', :p)
                ON DUPLICATE KEY UPDATE status = 'deleted_in_app', error = NULL"""),
                {"d": r["source_drive_id"], "p": (r["drive_path"] or "")[:1024]})
        conn.execute(text("DELETE FROM documents WHERE id=:id"), {"id": doc_id})
    return {"ok": True}


class ShareIn(BaseModel):
    share: Optional[bool] = None      # True = show, False = hide, None = back to the default rule


@router.patch("/file/{doc_id}/share")
def set_customer_share(doc_id: int, body: ShareIn, user=Depends(get_current_user)):
    """12/6 (owner): the office decides, per file, what the customer portal shows."""
    _require(user)
    from app.custportal.sharing import never, shared, why
    with engine.begin() as conn:
        d = conn.execute(text("SELECT folder, original_filename FROM documents WHERE id = :i"), {"i": doc_id}).mappings().first()
        if not d:
            raise HTTPException(status_code=404, detail="Document not found")
        if body.share and never(d["folder"], d["original_filename"]):
            raise HTTPException(status_code=400, detail="Receipts and spreadsheets are never shown to customers. Save it as a PDF to share it.")
        v = None if body.share is None else int(bool(body.share))
        conn.execute(text("UPDATE documents SET customer_share = :v, share_set_by = :b, share_set_at = NOW() WHERE id = :i"),
                     {"v": v, "b": user.get("email"), "i": doc_id})
    return {"ok": True, "customer": {"shown": shared(d["folder"], d["original_filename"], v),
                                     "locked": never(d["folder"], d["original_filename"]), "set": v,
                                     "why": why(d["folder"], d["original_filename"], v)}}
