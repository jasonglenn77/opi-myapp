from fastapi import APIRouter, BackgroundTasks, HTTPException, Depends
from sqlalchemy import text

from app.db import engine
from app.qbo import service

# TEMP for now: use your existing admin dependency from main.py
# (Once routes work, we can refactor auth to avoid circular imports if needed.)
from app.auth import require_admin, require_any_capability, require_capability

router = APIRouter(prefix="/api/qbo", tags=["qbo"])


@router.get("/start")
def qbo_start(_admin=Depends(require_admin)):
    try:
        return {"auth_url": service.build_auth_url()}
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get("/callback")
def qbo_callback(code: str, realmId: str, state: str = ""):
    try:
        tokens = service.exchange_code_for_tokens(code)
        service.upsert_connection(realmId, tokens)
        return {"ok": True, "realm_id": realmId}
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"OAuth callback failed: {e}")


@router.post("/sync/customers")
def sync_customers(_user=Depends(require_capability("qbo.sync"))):
    try:
        return service.run_customers_sync(triggered_by="manual")
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post("/sync/transactions")
def sync_transactions(background: BackgroundTasks, _user=Depends(require_capability("qbo.sync"))):
    """Returns once QuickBooks data is in; the 30-45s of summary refreshes that
    follow run in the background (serialized, see service.run_post_sync_steps).
    The nightly cron calls the service directly and still runs them inline."""
    try:
        result = service.run_transactions_sync(triggered_by="manual", post_steps="defer")
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))
    background.add_task(service.run_post_sync_steps)
    return result


@router.post("/sync/accounts")
def sync_accounts(_user=Depends(require_capability("qbo.sync"))):
    try:
        return service.run_accounts_sync(triggered_by="manual")
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post("/reconcile-deletions")
def reconcile_deletions(_user=Depends(require_capability("qbo.sync"))):
    """Audit Bills & Invoices against QBO's current Id set and remove any that
    were deleted in QBO but still linger locally (stale open A/P / A/R that
    inflates the cash-flow forecast). Then refresh the financial summary."""
    try:
        result = service.reconcile_deleted_transactions()
        try:
            from app.projects.service import refresh_project_financial_summary
            refresh_project_financial_summary()
        except Exception:
            pass
        return {"ok": True, "reconciled": result}
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get("/status")
def qbo_status(_user=Depends(require_any_capability("page.quickbooks", "qbo.sync"))):
    service.qbo_init_tables()

    conn_row = service.get_connection()

    with engine.connect() as conn:
        last_customers = conn.execute(text("""
            SELECT id, sync_type, triggered_by, started_at, finished_at, success,
                   fetched_count, upserted_count, error_message
            FROM qbo_sync_runs
            WHERE sync_type = 'customers'
            ORDER BY id DESC
            LIMIT 1
        """)).mappings().first()

        last_transactions = conn.execute(text("""
            SELECT id, sync_type, triggered_by, started_at, finished_at, success,
                   fetched_count, upserted_count, error_message
            FROM qbo_sync_runs
            WHERE sync_type = 'transactions'
            ORDER BY id DESC
            LIMIT 1
        """)).mappings().first()

    return {
        "connected": bool(conn_row),
        "realm_id": conn_row["realm_id"] if conn_row else None,
        "token_expires_at": str(conn_row["expires_at"]) if conn_row else None,
        "last_customers_sync": dict(last_customers) if last_customers else None,
        "last_transactions_sync": dict(last_transactions) if last_transactions else None,
    }


@router.get("/customers/sample")
def customers_sample(limit: int = 20, _admin=Depends(require_admin)):
    service.qbo_init_tables()
    with engine.connect() as conn:
        rows = conn.execute(text("""
            SELECT qbo_id, display_name, email, job, active, is_project, parent_qbo_id,
                balance_with_jobs, meta_create_time, meta_last_updated_time
            FROM qbo_customers
            ORDER BY id DESC
            LIMIT :limit
        """), {"limit": int(limit)}).mappings().all()
    return [dict(r) for r in rows]
