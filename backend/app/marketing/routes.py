"""Marketing (#/marketing), 2026-12-09.

Any signed-in OPI user can send marketing material: job photos and videos,
ideas, website requests, and plans such as Luke's 2027 social schedule.
Files go through the same S3 + `documents` path as everything else
(entity_type 'marketing', entity_id = marketing_items.id).

  GET   /api/marketing                 list (newest first) with files
  POST  /api/marketing                 create an item
  POST  /api/marketing/{id}/files      attach a file (photo, video, PDF, doc)
  PATCH /api/marketing/{id}            status / details
  GET   /api/marketing/file/{doc_id}   signed link to view a file
"""
from typing import Optional

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel
from sqlalchemy import bindparam, text

from app.audit import record_audit
from app.auth import require_capability
from app.db import engine
from app.documents.routes import store_document_bytes
from app.s3 import signed_file_url

router = APIRouter(prefix="/api/marketing", tags=["marketing"])

KINDS = ("media", "idea", "website", "social_plan")
STATUSES = ("new", "in_progress", "used", "not_used")
USE_FOR = ("website", "social", "both", "unsure")
MAX_BYTES = 150 * 1024 * 1024


def _who(user):
    return user.get("name") or user.get("email") or f"user {user.get('id')}"


class ItemIn(BaseModel):
    kind: str = "media"
    title: str
    details: Optional[str] = None
    use_for: Optional[str] = None
    job_ref: Optional[str] = None
    link_url: Optional[str] = None


class ItemPatch(BaseModel):
    status: Optional[str] = None
    details: Optional[str] = None
    title: Optional[str] = None


@router.get("")
def list_items(user=Depends(require_capability("page.marketing"))):
    with engine.connect() as conn:
        items = [dict(r) for r in conn.execute(text("""
            SELECT m.*, COALESCE(u.email, m.submitted_by_name) AS submitted_email
            FROM marketing_items m LEFT JOIN users u ON u.id = m.submitted_by_user_id
            ORDER BY m.created_at DESC, m.id DESC LIMIT 500""")).mappings()]
        files = {}
        if items:
            for f in conn.execute(text("""
                SELECT id, entity_id, original_filename, content_type, size_bytes, created_at
                FROM documents WHERE entity_type = 'marketing' AND entity_id IN :ids
                ORDER BY id""").bindparams(bindparam("ids", expanding=True)), {"ids": [str(i["id"]) for i in items]}).mappings():
                files.setdefault(f["entity_id"], []).append(dict(f))
    for i in items:
        i["files"] = files.get(str(i["id"]), [])
    return {"items": items}


@router.post("")
def create_item(body: ItemIn, user=Depends(require_capability("page.marketing"))):
    kind = body.kind if body.kind in KINDS else "media"
    title = (body.title or "").strip()[:200]
    if not title:
        raise HTTPException(status_code=400, detail="Give it a short title")
    use_for = body.use_for if body.use_for in USE_FOR else None
    with engine.begin() as conn:
        iid = conn.execute(text("""
            INSERT INTO marketing_items (kind, title, details, use_for, job_ref, link_url,
                submitted_by_user_id, submitted_by_name)
            VALUES (:k, :t, :d, :u, :j, :l, :uid, :n)"""),
            {"k": kind, "t": title, "d": (body.details or "").strip() or None, "u": use_for,
             "j": (body.job_ref or "").strip()[:120] or None,
             "l": (body.link_url or "").strip()[:500] or None,
             "uid": user.get("id"), "n": _who(user)}).lastrowid
    record_audit(user, "marketing.create", "marketing_item", iid, title, {"kind": kind})
    return {"ok": True, "id": iid}


@router.post("/{item_id}/files")
async def add_file(item_id: int, file: UploadFile = File(...), user=Depends(require_capability("page.marketing"))):
    with engine.connect() as conn:
        if not conn.execute(text("SELECT 1 FROM marketing_items WHERE id = :i"), {"i": item_id}).scalar():
            raise HTTPException(status_code=404, detail="Item not found")
    body = await file.read()
    if len(body) > MAX_BYTES:
        raise HTTPException(status_code=400, detail="File is over 150 MB; share a link instead")
    doc_id = store_document_bytes("marketing", item_id, "uploads", file.filename or "upload", body,
                                  content_type=file.content_type or "application/octet-stream",
                                  user_id=user.get("id"))
    record_audit(user, "marketing.file", "document", doc_id, file.filename,
                 {"item_id": item_id, "size_bytes": len(body)})
    return {"ok": True, "document_id": doc_id}


@router.patch("/{item_id}")
def update_item(item_id: int, body: ItemPatch, user=Depends(require_capability("page.marketing"))):
    sets, params = [], {"i": item_id}
    if body.status is not None:
        if body.status not in STATUSES:
            raise HTTPException(status_code=400, detail="Unknown status")
        sets.append("status = :s"); params["s"] = body.status
    if body.details is not None:
        sets.append("details = :d"); params["d"] = body.details.strip() or None
    if body.title is not None and body.title.strip():
        sets.append("title = :t"); params["t"] = body.title.strip()[:200]
    if not sets:
        return {"ok": True}
    with engine.begin() as conn:
        n = conn.execute(text(f"UPDATE marketing_items SET {', '.join(sets)} WHERE id = :i"), params).rowcount
    if not n:
        raise HTTPException(status_code=404, detail="Item not found")
    record_audit(user, "marketing.update", "marketing_item", item_id, None, body.model_dump(exclude_none=True))
    return {"ok": True}


@router.get("/file/{doc_id}")
def file_url(doc_id: int, user=Depends(require_capability("page.marketing"))):
    with engine.connect() as conn:
        r = conn.execute(text("""SELECT s3_key, original_filename FROM documents
                                 WHERE id = :i AND entity_type = 'marketing'"""), {"i": doc_id}).mappings().first()
    if not r or not r["s3_key"]:
        raise HTTPException(status_code=404, detail="File not found")
    return {"url": signed_file_url(r["s3_key"]), "filename": r["original_filename"]}
