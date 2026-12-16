"""2026 recap & 2027 plan (the exec presentation at #/recap). Admin only, read-only.

  GET /api/recap/2026[?fresh=1]     every slide's numbers, worked out live (service.py)
"""
from fastapi import APIRouter, Depends

from app.auth import require_admin
from . import service

router = APIRouter(prefix="/api/recap", tags=["recap"])


@router.get("/2026")
def recap_2026(fresh: int = 0, _user=Depends(require_admin)):
    data, meta = service.get(fresh=bool(fresh))
    return {**data, "cache": meta}
