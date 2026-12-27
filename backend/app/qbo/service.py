import os
import base64
import urllib.parse
import secrets
import json
from datetime import datetime, timedelta
import time
import httpx
from sqlalchemy import text, bindparam

from app.db import engine

from decimal import Decimal
from typing import Any, Optional

QBO_CLIENT_ID = os.getenv("QBO_CLIENT_ID")
QBO_CLIENT_SECRET = os.getenv("QBO_CLIENT_SECRET")
QBO_REDIRECT_URI = os.getenv("QBO_REDIRECT_URI")

QBO_AUTH_URL = os.getenv("QBO_AUTH_URL", "https://appcenter.intuit.com/connect/oauth2")
QBO_TOKEN_URL = os.getenv("QBO_TOKEN_URL", "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer")

QBO_API_BASE = os.getenv("QBO_API_BASE", "https://quickbooks.api.intuit.com")

SCOPES = ["com.intuit.quickbooks.accounting"]

TRANSACTION_ENTITIES = [
    "Invoice",
    "SalesReceipt",
    "CreditMemo",
    "RefundReceipt",
    "Estimate",
    "Bill",
    "Purchase",
    "VendorCredit",
    "JournalEntry",
    "TimeActivity",
    # Actual cash movement (for the cash-flow "actuals" view):
    #   Payment     = cash RECEIVED against invoices (TotalAmt, TxnDate, CustomerRef)
    #   BillPayment = cash PAID against bills        (TotalAmt, TxnDate, VendorRef)
    "Payment",
    "BillPayment",
]

# Bank-side cash movement, mirrored so the cash-flow forecast and Data Review
# can source bank/card figures from QBO instead of OPI's typed B250 cells:
#   Deposit           = money into a bank account (DepositToAccountRef, TotalAmt)
#   Transfer          = account-to-account move (FromAccountRef/ToAccountRef, Amount)
#   CreditCardPayment = card bill paid from a bank account (BankAccountRef ->
#                       CreditCardAccountRef, Amount)
# Synced on their own watermark ("cash_movements") and best-effort per entity,
# so a query problem here can never fail or stall the main transactions sync.
CASH_MOVEMENT_ENTITIES = [
    "Deposit",
    "Transfer",
    "CreditCardPayment",
]

SALES_TRANSACTION_ENTITIES = {
    "Estimate",
    "Invoice",
    "SalesReceipt",
    "CreditMemo",
    "RefundReceipt",
}

def _basic_auth_header() -> str:
    raw = f"{QBO_CLIENT_ID}:{QBO_CLIENT_SECRET}".encode("utf-8")
    return "Basic " + base64.b64encode(raw).decode("utf-8")

def _parse_bool(v: Any) -> Optional[int]:
    if v is None:
        return None
    return 1 if bool(v) else 0

def _parse_decimal(v: Any) -> Optional[Decimal]:
    if v is None:
        return None
    try:
        return Decimal(str(v))
    except Exception:
        return None

def _parse_qbo_dt(s: Any) -> Optional[datetime]:
    # QBO returns ISO with timezone, e.g. "2026-02-05T22:39:07-08:00"
    if not s or not isinstance(s, str):
        return None
    try:
        # Python 3.11+ handles offset with fromisoformat
        return datetime.fromisoformat(s)
    except Exception:
        return None


def _qbo_query(realm_id: str, access_token: str, query: str) -> dict:
    from app.sandbox import block
    block("QuickBooks")
    """
    Execute a QBO SELECT query with robust retry.

    Strategy: on 429 (rate limit) or 5xx (transient server error), back off
    exponentially and retry up to 5 times. We would rather sleep than drop
    a page of records and silently desync the database.

    On persistent failure we raise — this causes the sync run to be logged
    as failed, which means `_get_last_successful_sync_time` does NOT advance
    the watermark, so the next run retries the same window.
    """
    url = f"{QBO_API_BASE}/v3/company/{realm_id}/query"
    headers = {"Authorization": f"Bearer {access_token}", "Accept": "application/json"}

    max_attempts = 5
    last_err: Optional[Exception] = None

    with httpx.Client(timeout=60) as client:
        for attempt in range(1, max_attempts + 1):
            try:
                r = client.get(url, headers=headers, params={"query": query})
            except httpx.HTTPError as e:
                last_err = e
                # Network-level error: back off and retry
                if attempt < max_attempts:
                    time.sleep(min(60, 2 ** attempt))
                    continue
                raise

            # Rate limited — QBO asks for up to a 60s cool-down
            if r.status_code == 429 and attempt < max_attempts:
                retry_after = r.headers.get("Retry-After")
                try:
                    wait_s = float(retry_after) if retry_after else min(60, 2 ** attempt + 5)
                except ValueError:
                    wait_s = min(60, 2 ** attempt + 5)
                time.sleep(wait_s)
                continue

            # Transient server error — back off and retry
            if 500 <= r.status_code < 600 and attempt < max_attempts:
                time.sleep(min(60, 2 ** attempt))
                continue

            r.raise_for_status()
            return r.json()

    # Should be unreachable, but fail loudly rather than return empty
    if last_err:
        raise last_err
    raise RuntimeError(f"QBO query failed after {max_attempts} attempts: {query}")


def _get_last_successful_sync_time(sync_type: str) -> Optional[datetime]:
    qbo_init_tables()
    with engine.connect() as conn:
        row = conn.execute(text("""
            SELECT finished_at
            FROM qbo_sync_runs
            WHERE sync_type = :sync_type
              AND success = 1
              AND finished_at IS NOT NULL
            ORDER BY finished_at DESC
            LIMIT 1
        """), {"sync_type": sync_type}).mappings().first()
    return row["finished_at"] if row else None

def _fmt_qbo_dt(dt: datetime) -> str:
    # CRITICAL: QBO interprets naive datetimes in the *company's local timezone*.
    # Our watermark (`finished_at`) is stored as UTC (via UTC_TIMESTAMP()), so we
    # MUST send an explicit offset or QBO will compare UTC-to-local and skip
    # records within the timezone gap on every incremental sync.
    # Appending "-00:00" tells QBO "this is UTC, convert as needed".
    return dt.strftime("%Y-%m-%dT%H:%M:%S") + "-00:00"


def qbo_init_tables() -> None:
    with engine.begin() as conn:
        conn.execute(text("""
            CREATE TABLE IF NOT EXISTS qbo_connection (
              id INT AUTO_INCREMENT PRIMARY KEY,
              realm_id VARCHAR(32) NOT NULL UNIQUE,
              access_token TEXT NOT NULL,
              refresh_token TEXT NOT NULL,
              expires_at DATETIME NOT NULL,
              updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            )
        """))

        conn.execute(text("""
            CREATE TABLE IF NOT EXISTS qbo_customers (
              id INT AUTO_INCREMENT PRIMARY KEY,
              qbo_id VARCHAR(32) NOT NULL UNIQUE,
              display_name VARCHAR(255) NULL,
              email VARCHAR(255) NULL,
              job TINYINT(1) NULL,
              active TINYINT(1) NULL,
              is_project TINYINT(1) NULL,
              parent_qbo_id VARCHAR(32) NULL,
              balance_with_jobs DECIMAL(18,2) NULL,
              meta_create_time DATETIME NULL,
              meta_last_updated_time DATETIME NULL,
              raw_json JSON NOT NULL,
              updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            )
        """))

        conn.execute(text("""
            CREATE TABLE IF NOT EXISTS qbo_accounts (
              id INT AUTO_INCREMENT PRIMARY KEY,
              qbo_id VARCHAR(32) NOT NULL UNIQUE,
              name VARCHAR(255) NULL,
              fully_qualified_name VARCHAR(512) NULL,
              account_type VARCHAR(100) NULL,
              account_sub_type VARCHAR(100) NULL,
              classification VARCHAR(40) NULL,   -- Asset / Liability / Equity / Revenue / Expense
              current_balance DECIMAL(18,2) NULL,
              active TINYINT(1) NULL,
              meta_last_updated_time DATETIME NULL,
              raw_json JSON NOT NULL,
              updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
              INDEX idx_acct_name (name),
              INDEX idx_acct_class (classification),
              INDEX idx_acct_type (account_type)
            ) ENGINE=InnoDB
        """))

        conn.execute(text("""
            CREATE TABLE IF NOT EXISTS qbo_sync_runs (
              id INT AUTO_INCREMENT PRIMARY KEY,
              sync_type VARCHAR(50) NOT NULL,
              triggered_by VARCHAR(50) NOT NULL,
              started_at DATETIME NOT NULL,
              finished_at DATETIME NULL,
              success TINYINT(1) NOT NULL DEFAULT 0,
              fetched_count INT NOT NULL DEFAULT 0,
              upserted_count INT NOT NULL DEFAULT 0,
              error_message TEXT NULL,
              created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
              INDEX idx_sync_type_started (sync_type, started_at)
            )
        """))

        conn.execute(text("""
            CREATE TABLE IF NOT EXISTS qbo_transactions (
              id BIGINT AUTO_INCREMENT PRIMARY KEY,

              realm_id VARCHAR(32) NOT NULL,
              entity_type VARCHAR(40) NOT NULL,   -- Invoice, Bill, Purchase, etc
              qbo_id VARCHAR(32) NOT NULL,

              -- Header-level linkage (may be NULL for some types/cost docs)
              customer_qbo_id VARCHAR(32) NULL,
              vendor_qbo_id VARCHAR(32) NULL,

              txn_date DATE NULL,
              due_date DATE NULL,
              doc_number VARCHAR(50) NULL,
              currency_code VARCHAR(10) NULL,
              total_amt DECIMAL(18,2) NULL,
              balance_amt DECIMAL(18,2) NULL,
              sales_term_name VARCHAR(255) NULL,

              sync_token VARCHAR(32) NULL,
              meta_create_time DATETIME NULL,
              meta_last_updated_time DATETIME NULL,

              raw_json JSON NOT NULL,
              updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

              UNIQUE KEY uq_txn (realm_id, entity_type, qbo_id),
              INDEX idx_txn_customer (realm_id, customer_qbo_id),
              INDEX idx_txn_updated (realm_id, meta_last_updated_time),
              INDEX idx_txn_type_date (realm_id, entity_type, txn_date)
            ) ENGINE=InnoDB
        """))

        conn.execute(text("""
            CREATE TABLE IF NOT EXISTS qbo_transaction_lines (
              id BIGINT AUTO_INCREMENT PRIMARY KEY,

              realm_id VARCHAR(32) NOT NULL,
              transaction_id BIGINT NOT NULL,

              line_key VARCHAR(64) NOT NULL,        -- QBO Line.Id or fallback idx

              detail_type VARCHAR(80) NULL,
              description VARCHAR(4000) NULL,
              amount DECIMAL(18,2) NULL,
              cost_amount DECIMAL(18,2) NULL,  -- NEW: for expense lines

              -- IMPORTANT: project linkage on cost docs is often line-level
              line_customer_qbo_id VARCHAR(32) NULL,

              account_qbo_id VARCHAR(32) NULL,
              item_qbo_id VARCHAR(32) NULL,
              class_qbo_id VARCHAR(32) NULL,
              department_qbo_id VARCHAR(32) NULL,
              vendor_qbo_id VARCHAR(32) NULL,

              qty DECIMAL(18,4) NULL,
              unit_price DECIMAL(18,4) NULL,
              billable_status VARCHAR(30) NULL,

              raw_json JSON NOT NULL,
              updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

              UNIQUE KEY uq_line (realm_id, transaction_id, line_key),
              INDEX idx_line_customer (realm_id, line_customer_qbo_id),
              INDEX idx_line_item (realm_id, item_qbo_id),
              CONSTRAINT fk_line_txn FOREIGN KEY (transaction_id) REFERENCES qbo_transactions(id)
                ON DELETE CASCADE
            ) ENGINE=InnoDB
        """))

        conn.execute(text("""
            CREATE TABLE IF NOT EXISTS qbo_sales_transaction_lines (
              id BIGINT AUTO_INCREMENT PRIMARY KEY,

              realm_id VARCHAR(32) NOT NULL,
              transaction_id BIGINT NOT NULL,

              transaction_entity_type VARCHAR(40) NOT NULL,   -- Estimate, Invoice, etc
              transaction_qbo_id VARCHAR(32) NOT NULL,
              project_customer_qbo_id VARCHAR(32) NULL,

              line_num INT NULL,
              line_key VARCHAR(64) NOT NULL,                  -- QBO Line.Id or fallback idx path
              parent_line_key VARCHAR(64) NULL,               -- for child lines under GroupLineDetail
              line_level VARCHAR(20) NOT NULL,                -- parent / child

              detail_type VARCHAR(80) NULL,
              description VARCHAR(4000) NULL,

              group_item_qbo_id VARCHAR(32) NULL,
              group_item_name VARCHAR(255) NULL,

              item_qbo_id VARCHAR(32) NULL,
              item_name VARCHAR(255) NULL,
              account_qbo_id VARCHAR(32) NULL,

              qty DECIMAL(18,4) NULL,
              unit_price DECIMAL(18,4) NULL,
              amount DECIMAL(18,2) NULL,
              cost_amount DECIMAL(18,2) NULL,
              service_date DATE NULL,

              linked_txn_qbo_id VARCHAR(32) NULL,
              linked_txn_type VARCHAR(40) NULL,
              linked_txn_line_key VARCHAR(64) NULL,

              raw_json JSON NOT NULL,
              updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

              UNIQUE KEY uq_sales_line (realm_id, transaction_id, line_key),
              KEY idx_sales_project (realm_id, project_customer_qbo_id),
              KEY idx_sales_item (realm_id, item_qbo_id),
              KEY idx_sales_txn (realm_id, transaction_entity_type, transaction_qbo_id),
              KEY idx_sales_linked (realm_id, linked_txn_qbo_id, linked_txn_line_key),
              KEY idx_sales_parent (realm_id, transaction_id, parent_line_key),

              CONSTRAINT fk_sales_line_txn FOREIGN KEY (transaction_id)
                REFERENCES qbo_transactions(id)
                ON DELETE CASCADE
            ) ENGINE=InnoDB
        """))

        # Pre-computed per-project financial aggregates — populated by the
        # QBO sync and by /projects/refresh-financials. Enables fast reads
        # on the Financials page without running the heavy CTE at query time.
        conn.execute(text("""
            CREATE TABLE IF NOT EXISTS project_financial_summary (
              qbo_customer_id      INT NOT NULL PRIMARY KEY,
              project_qbo_id       VARCHAR(32) NULL,

              estimate_cost_amt    DECIMAL(18,2) NOT NULL DEFAULT 0,
              estimate_line_amt    DECIMAL(18,2) NOT NULL DEFAULT 0,
              invoice_line_amt     DECIMAL(18,2) NOT NULL DEFAULT 0,
              expense_line_amt     DECIMAL(18,2) NOT NULL DEFAULT 0,
              invoice_balance_amt  DECIMAL(18,2) NOT NULL DEFAULT 0,
              open_invoice_count   INT NOT NULL DEFAULT 0,
              open_invoice_total_amt DECIMAL(18,2) NOT NULL DEFAULT 0,
              balance_amt          DECIMAL(18,2) NOT NULL DEFAULT 0,

              actual_profit        DECIMAL(18,2) NOT NULL DEFAULT 0,
              actual_profit_pct    DECIMAL(12,8) NULL,
              projected_profit     DECIMAL(18,2) NOT NULL DEFAULT 0,
              projected_profit_pct DECIMAL(12,8) NULL,
              cost_diff_amt        DECIMAL(18,2) NOT NULL DEFAULT 0,
              cost_diff_pct        DECIMAL(12,8) NULL,

              updated_at           TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

              INDEX idx_pfs_qbo (project_qbo_id)
            ) ENGINE=InnoDB
        """))


def build_auth_url() -> str:
    from app.sandbox import block
    block("Connecting QuickBooks")
    if not all([QBO_CLIENT_ID, QBO_CLIENT_SECRET, QBO_REDIRECT_URI]):
        raise RuntimeError("Missing QBO env vars: QBO_CLIENT_ID, QBO_CLIENT_SECRET, QBO_REDIRECT_URI")

    state = secrets.token_urlsafe(24)
    params = {
        "client_id": QBO_CLIENT_ID,
        "response_type": "code",
        "scope": " ".join(SCOPES),
        "redirect_uri": QBO_REDIRECT_URI,
        "state": state,
    }
    return QBO_AUTH_URL + "?" + urllib.parse.urlencode(params)


def exchange_code_for_tokens(code: str) -> dict:
    from app.sandbox import block
    block("Connecting QuickBooks")
    headers = {
        "Authorization": _basic_auth_header(),
        "Accept": "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
    }
    data = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": QBO_REDIRECT_URI,
    }
    with httpx.Client(timeout=30) as client:
        r = client.post(QBO_TOKEN_URL, headers=headers, data=data)
        r.raise_for_status()
        return r.json()


def refresh_access_token(refresh_token: str) -> dict:
    from app.sandbox import block
    block("QuickBooks")
    headers = {
        "Authorization": _basic_auth_header(),
        "Accept": "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
    }
    data = {
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
    }
    with httpx.Client(timeout=30) as client:
        r = client.post(QBO_TOKEN_URL, headers=headers, data=data)
        r.raise_for_status()
        return r.json()


def upsert_connection(realm_id: str, tokens: dict) -> None:
    qbo_init_tables()

    access_token = tokens["access_token"]
    refresh_token = tokens["refresh_token"]
    expires_in = int(tokens.get("expires_in", 3600))
    expires_at = datetime.utcnow() + timedelta(seconds=expires_in - 60)

    with engine.begin() as conn:
        conn.execute(text("""
            INSERT INTO qbo_connection (realm_id, access_token, refresh_token, expires_at)
            VALUES (:realm_id, :access_token, :refresh_token, :expires_at)
            ON DUPLICATE KEY UPDATE
              access_token = VALUES(access_token),
              refresh_token = VALUES(refresh_token),
              expires_at = VALUES(expires_at)
        """), {
            "realm_id": realm_id,
            "access_token": access_token,
            "refresh_token": refresh_token,
            "expires_at": expires_at,
        })


def get_connection() -> dict | None:
    qbo_init_tables()
    with engine.connect() as conn:
        row = conn.execute(text("""
            SELECT realm_id, access_token, refresh_token, expires_at
            FROM qbo_connection
            ORDER BY id DESC
            LIMIT 1
        """)).mappings().first()
    return dict(row) if row else None


def get_valid_access_token() -> tuple[str, str]:
    from app.sandbox import block
    block("QuickBooks sync")
    c = get_connection()
    if not c:
        raise RuntimeError("No QBO connection saved yet. Go through /api/qbo/start first.")

    realm_id = c["realm_id"]
    access_token = c["access_token"]
    refresh_token = c["refresh_token"]
    expires_at = c["expires_at"]

    # If not expired, use it
    if datetime.utcnow() < expires_at:
        return realm_id, access_token

    # Refresh and store newest tokens
    new_tokens = refresh_access_token(refresh_token)
    upsert_connection(realm_id, new_tokens)
    return realm_id, new_tokens["access_token"]

def log_sync_start(sync_type: str, triggered_by: str) -> int:
    qbo_init_tables()
    with engine.begin() as conn:
        res = conn.execute(text("""
            INSERT INTO qbo_sync_runs (sync_type, triggered_by, started_at, success)
            VALUES (:sync_type, :triggered_by, UTC_TIMESTAMP(), 0)
        """), {"sync_type": sync_type, "triggered_by": triggered_by})
        return int(res.lastrowid)


def log_sync_finish(run_id: int, success: bool, fetched: int = 0, upserted: int = 0, error_message: str | None = None) -> None:
    with engine.begin() as conn:
        conn.execute(text("""
            UPDATE qbo_sync_runs
            SET finished_at = UTC_TIMESTAMP(),
                success = :success,
                fetched_count = :fetched,
                upserted_count = :upserted,
                error_message = :error_message
            WHERE id = :id
        """), {
            "id": run_id,
            "success": 1 if success else 0,
            "fetched": int(fetched or 0),
            "upserted": int(upserted or 0),
            "error_message": error_message,
        })

# FOR CUSTOMERS INTO qbo_customers TABLE
def fetch_customers(realm_id: str, access_token: str, page_size: int = 500) -> list[dict]:
    url = f"{QBO_API_BASE}/v3/company/{realm_id}/query"
    headers = {"Authorization": f"Bearer {access_token}", "Accept": "application/json"}

    all_rows: list[dict] = []
    start = 1  # STARTPOSITION is 1-based
    with httpx.Client(timeout=60) as client:
        while True:
            query = f"SELECT * FROM Customer STARTPOSITION {start} MAXRESULTS {int(page_size)}"
            r = client.get(url, headers=headers, params={"query": query})
            r.raise_for_status()
            data = r.json()
            rows = data.get("QueryResponse", {}).get("Customer", []) or []
            all_rows.extend(rows)

            if len(rows) < page_size:
                break
            start += page_size

    return all_rows

def upsert_customers(customers: list[dict]) -> int:
    qbo_init_tables()
    count = 0

    with engine.begin() as conn:
        for c in customers:
            qbo_id = str(c.get("Id") or "")
            if not qbo_id:
                continue

            display_name = c.get("DisplayName")
            pe = c.get("PrimaryEmailAddr") or {}
            email = pe.get("Address") if isinstance(pe, dict) else None

            job = _parse_bool(c.get("Job"))
            active = _parse_bool(c.get("Active"))
            is_project = _parse_bool(c.get("IsProject"))

            parent_qbo_id = None
            pref = c.get("ParentRef") or {}
            if isinstance(pref, dict) and pref.get("value"):
                parent_qbo_id = str(pref.get("value"))

            balance_with_jobs = _parse_decimal(c.get("BalanceWithJobs"))

            md = c.get("MetaData") or {}
            meta_create_time = _parse_qbo_dt(md.get("CreateTime")) if isinstance(md, dict) else None
            meta_last_updated_time = _parse_qbo_dt(md.get("LastUpdatedTime")) if isinstance(md, dict) else None

            conn.execute(text("""
                INSERT INTO qbo_customers (
                  qbo_id, display_name, email, raw_json,
                  job, active, is_project, parent_qbo_id,
                  balance_with_jobs, meta_create_time, meta_last_updated_time
                )
                VALUES (
                  :qbo_id, :display_name, :email, CAST(:raw AS JSON),
                  :job, :active, :is_project, :parent_qbo_id,
                  :balance_with_jobs, :meta_create_time, :meta_last_updated_time
                )
                ON DUPLICATE KEY UPDATE
                  display_name = VALUES(display_name),
                  email = VALUES(email),
                  raw_json = VALUES(raw_json),
                  job = VALUES(job),
                  active = VALUES(active),
                  is_project = VALUES(is_project),
                  parent_qbo_id = VALUES(parent_qbo_id),
                  balance_with_jobs = VALUES(balance_with_jobs),
                  meta_create_time = VALUES(meta_create_time),
                  meta_last_updated_time = VALUES(meta_last_updated_time)
            """), {
                "qbo_id": qbo_id,
                "display_name": display_name,
                "email": email,
                "raw": json.dumps(c),

                "job": job,
                "active": active,
                "is_project": is_project,
                "parent_qbo_id": parent_qbo_id,
                "balance_with_jobs": balance_with_jobs,
                "meta_create_time": meta_create_time,
                "meta_last_updated_time": meta_last_updated_time,
            })

            count += 1

    return count

def run_customers_sync(triggered_by: str = "manual") -> dict:
    run_id = log_sync_start("customers", triggered_by)
    try:
        realm_id, access_token = get_valid_access_token()
        customers = fetch_customers(realm_id, access_token)
        upserted = upsert_customers(customers)
        _link_new_projects()
        log_sync_finish(run_id, True, fetched=len(customers), upserted=upserted)
        # Refresh the project financial summary so the Financials page
        # reflects any newly-flagged is_project=1 customers.
        try:
            from app.projects.service import refresh_project_financial_summary
            refresh_project_financial_summary()
        except Exception:
            # Never let the summary refresh fail a successful sync.
            pass
        return {
            "realm_id": realm_id,
            "customers_fetched": len(customers),
            "customers_upserted": upserted,
            "run_id": run_id,
        }
    except Exception as e:
        log_sync_finish(run_id, False, error_message=str(e))
        raise


# ---------------------------------------------------------------------------
# Chart of Accounts sync (Account entity): powers cash-flow opening balance
# (bank-account CurrentBalance) and auto-classification of expense categories
# (Classification: Asset/Liability/Equity/Revenue/Expense).
# ---------------------------------------------------------------------------
def upsert_accounts(accounts: list) -> int:
    qbo_init_tables()
    if not accounts:
        return 0
    upserted = 0
    with engine.begin() as conn:
        for a in accounts:
            if not isinstance(a, dict):
                continue
            qbo_id = str(a.get("Id") or "").strip()
            if not qbo_id:
                continue
            md = a.get("MetaData") or {}
            conn.execute(text("""
                INSERT INTO qbo_accounts (
                  qbo_id, name, fully_qualified_name, account_type, account_sub_type,
                  classification, current_balance, active, meta_last_updated_time, raw_json
                ) VALUES (
                  :qbo_id, :name, :fqn, :atype, :asub,
                  :cls, :bal, :active, :mlut, CAST(:raw AS JSON)
                )
                ON DUPLICATE KEY UPDATE
                  name = VALUES(name),
                  fully_qualified_name = VALUES(fully_qualified_name),
                  account_type = VALUES(account_type),
                  account_sub_type = VALUES(account_sub_type),
                  classification = VALUES(classification),
                  current_balance = VALUES(current_balance),
                  active = VALUES(active),
                  meta_last_updated_time = VALUES(meta_last_updated_time),
                  raw_json = VALUES(raw_json)
            """), {
                "qbo_id": qbo_id,
                "name": a.get("Name"),
                "fqn": a.get("FullyQualifiedName"),
                "atype": a.get("AccountType"),
                "asub": a.get("AccountSubType"),
                "cls": a.get("Classification"),
                "bal": _parse_decimal(a.get("CurrentBalance")),
                "active": 1 if a.get("Active") else 0,
                "mlut": _parse_qbo_dt(md.get("LastUpdatedTime")) if isinstance(md, dict) else None,
                "raw": json.dumps(a),
            })
            upserted += 1
    return upserted


def run_accounts_sync(triggered_by: str = "manual") -> dict:
    """Full pull of the chart of accounts (small list, so we fetch all each time)."""
    run_id = log_sync_start("accounts", triggered_by)
    try:
        realm_id, access_token = get_valid_access_token()
        accounts = fetch_entities_incremental(realm_id, access_token, entity="Account", since=None)
        upserted = upsert_accounts(accounts)
        log_sync_finish(run_id, True, fetched=len(accounts), upserted=upserted)
        return {
            "realm_id": realm_id,
            "accounts_fetched": len(accounts),
            "accounts_upserted": upserted,
            "run_id": run_id,
        }
    except Exception as e:
        log_sync_finish(run_id, False, error_message=str(e))
        raise


def fetch_entities_incremental(
    realm_id: str,
    access_token: str,
    entity: str,
    page_size: int = 500,
    since: Optional[datetime] = None
) -> list[dict]:
    all_rows: list[dict] = []
    start = 1

    where = ""
    if since:
        where = f" WHERE MetaData.LastUpdatedTime > '{_fmt_qbo_dt(since)}'"

    # CRITICAL: QBO does NOT guarantee a stable order across paginated calls
    # unless ORDER BY is specified. Without this, records can be skipped or
    # duplicated when the dataset changes during pagination.
    order_by = " ORDERBY MetaData.LastUpdatedTime"

    while True:
        q = f"SELECT * FROM {entity}{where}{order_by} STARTPOSITION {start} MAXRESULTS {int(page_size)}"
        data = _qbo_query(realm_id, access_token, q)
        rows = data.get("QueryResponse", {}).get(entity, []) or []
        all_rows.extend(rows)

        if len(rows) < page_size:
            break
        start += page_size

    return all_rows


# ---------------------------------------------------------------------------
# Deletion handling. The incremental SELECT above only ever returns rows that
# STILL EXIST in QBO, so a transaction that is hard-deleted in QBO is never
# seen again and lingers locally as a stale open bill/invoice — inflating the
# committed A/P & A/R the cash-flow forecast reads. Two mechanisms fix this:
#   1) CDC (Change Data Capture) — reports rows deleted since a watermark
#      (flagged status='Deleted'), run every incremental sync.
#   2) reconcile_deleted_transactions() — a full audit against QBO's current
#      Id set, for cleaning staleness that predates CDC or falls outside its
#      ~30-day window.
# ---------------------------------------------------------------------------
def _qbo_cdc(realm_id: str, access_token: str, entities: list[str],
             changed_since: datetime) -> dict:
    """Change-Data-Capture feed: entities changed since `changed_since`, INCLUDING
    ones deleted in QBO (item carries status='Deleted'), which a normal SELECT
    can never surface. Same back-off policy as _qbo_query."""
    url = f"{QBO_API_BASE}/v3/company/{realm_id}/cdc"
    headers = {"Authorization": f"Bearer {access_token}", "Accept": "application/json"}
    params = {"entities": ",".join(entities), "changedSince": _fmt_qbo_dt(changed_since)}
    with httpx.Client(timeout=60) as client:
        for attempt in range(1, 6):
            r = client.get(url, headers=headers, params=params)
            if (r.status_code == 429 or 500 <= r.status_code < 600) and attempt < 5:
                time.sleep(min(60, 2 ** attempt))
                continue
            r.raise_for_status()
            return r.json()
    raise RuntimeError("QBO CDC failed after retries")


def _cdc_deleted_ids(cdc_json: dict) -> dict:
    """Parse a CDC response into {entity_type: [deleted qbo_id, ...]}."""
    out: dict[str, list[str]] = {}
    for block in cdc_json.get("CDCResponse", []) or []:
        for qr in block.get("QueryResponse", []) or []:
            for key, items in qr.items():
                if not isinstance(items, list):
                    continue
                for it in items:
                    if isinstance(it, dict) and str(it.get("status", "")).lower() == "deleted" and it.get("Id"):
                        out.setdefault(key, []).append(str(it["Id"]))
    return out


def _delete_local_transactions(realm_id: str, entity: str, qbo_ids: list) -> int:
    """Remove locally-stored transactions (their lines cascade via ON DELETE
    CASCADE) whose QBO Ids are gone. Returns the number removed."""
    ids = [str(i) for i in qbo_ids if i]
    if not ids:
        return 0
    stmt = text("""
        DELETE FROM qbo_transactions
        WHERE realm_id = :r AND entity_type = :e AND qbo_id IN :ids
    """).bindparams(bindparam("ids", expanding=True))
    with engine.begin() as conn:
        res = conn.execute(stmt, {"r": realm_id, "e": entity, "ids": ids})
        return res.rowcount or 0


def sync_deletions_via_cdc(realm_id: str, access_token: str, since: datetime) -> int:
    """Best-effort: pull CDC since the watermark and delete anything QBO reports
    as deleted. Caps the window to CDC's ~30-day maximum. Returns rows removed."""
    changed_since = max(since, datetime.utcnow() - timedelta(days=25))
    cdc = _qbo_cdc(realm_id, access_token, TRANSACTION_ENTITIES, changed_since)
    removed = 0
    for entity, ids in _cdc_deleted_ids(cdc).items():
        if entity in TRANSACTION_ENTITIES:
            removed += _delete_local_transactions(realm_id, entity, ids)
    return removed


def reconcile_deleted_transactions(entities=("Bill", "Invoice", "Estimate")) -> dict:
    """Full audit for the forecast-critical entities: fetch every Id currently in
    QBO and delete any locally-stored transaction whose Id is gone (deleted in QBO
    but missed — e.g. before CDC handling existed, or outside its window). Fixes
    existing staleness like a paid-via-expense bill that QBO A/P no longer carries.
    Estimates added 2026-11-16 (a project estimate deleted in QBO kept showing as
    accepted on Billing, e.g. Adidas #7115) and run nightly by qbo-cron-sync.sh.
    Safety: an entity is skipped (nothing deleted) when QBO returns no Ids or more
    than 5% of the local rows would go, since that means a bad response, not deletions.
    """
    realm_id, access_token = get_valid_access_token()
    result = {}
    for entity in entities:
        existing = set()
        start = 1
        while True:
            q = f"SELECT Id FROM {entity} ORDERBY Id STARTPOSITION {start} MAXRESULTS 1000"
            data = _qbo_query(realm_id, access_token, q)
            rows = data.get("QueryResponse", {}).get(entity, []) or []
            for r in rows:
                if r.get("Id"):
                    existing.add(str(r["Id"]))
            if len(rows) < 1000:
                break
            start += 1000
        with engine.connect() as conn:
            local = [str(x) for x in conn.execute(text(
                "SELECT qbo_id FROM qbo_transactions WHERE realm_id = :r AND entity_type = :e"),
                {"r": realm_id, "e": entity}).scalars().all()]
        gone = [q for q in local if q not in existing]
        if gone and (not existing or len(gone) > max(25, 0.05 * len(local))):
            result[entity] = {"qbo_count": len(existing), "local_count": len(local), "removed": 0,
                              "skipped": f"{len(gone)} would go: looks like a bad response, nothing deleted"}
            continue
        touched = []
        if gone:      # projects whose cached cash forecast held the removed rows
            from sqlalchemy import bindparam as _bp
            with engine.connect() as _c:
                touched = sorted({str(r[0]) for r in _c.execute(text(
                    "SELECT DISTINCT customer_qbo_id FROM qbo_transactions WHERE entity_type = :t AND qbo_id IN :ids"
                ).bindparams(_bp("ids", expanding=True)), {"t": entity, "ids": [str(g) for g in gone]}).all() if r[0]})
        removed = _delete_local_transactions(realm_id, entity, gone) if gone else 0
        if removed and touched:     # 2026-11-19: the forecast cache doesn't notice deletions by itself
            from app.projects.books import refresh_forecast_for
            for e in touched:
                refresh_forecast_for(e)
        result[entity] = {"qbo_count": len(existing), "local_count": len(local), "removed": removed,
                          "removed_ids": gone[:50], "projects_refreshed": touched[:50]}
    return result


def upsert_sales_transaction_lines(
    conn,
    realm_id: str,
    entity: str,
    transaction_id: int,
    transaction_qbo_id: str,
    project_customer_qbo_id: Optional[str],
    lines: list[dict],
) -> int:
    if entity not in SALES_TRANSACTION_ENTITIES:
        return 0

    upserted = 0

    for idx, line in enumerate(lines):
        if not isinstance(line, dict):
            continue

        line_key = str(line.get("Id") or f"idx:{idx}")
        line_num = line.get("LineNum")
        detail_type = line.get("DetailType")
        description = line.get("Description")
        amount = _parse_decimal(line.get("Amount"))
        cost_amount = _parse_decimal(line.get("CostAmount"))

        linked_txn_qbo_id, linked_txn_type, linked_txn_line_key = _first_linked_txn(line)

        group_item_qbo_id = None
        group_item_name = None
        item_qbo_id = None
        item_name = None
        account_qbo_id = None
        qty = None
        unit_price = None
        service_date = None

        # top-level detail object, when present
        detail_obj = None
        if isinstance(detail_type, str) and detail_type:
            detail_obj = line.get(detail_type) or {}

        if detail_type == "SalesItemLineDetail" and isinstance(detail_obj, dict):
            item_qbo_id = _ref_value(detail_obj.get("ItemRef"))
            item_name = _ref_name(detail_obj.get("ItemRef"))
            account_qbo_id = _ref_value(detail_obj.get("ItemAccountRef"))
            qty = _parse_decimal(detail_obj.get("Qty"))
            unit_price = _parse_decimal(detail_obj.get("UnitPrice"))
            service_date = detail_obj.get("ServiceDate")

        elif detail_type == "GroupLineDetail" and isinstance(detail_obj, dict):
            group_item_qbo_id = _ref_value(detail_obj.get("GroupItemRef"))
            group_item_name = _ref_name(detail_obj.get("GroupItemRef"))
            qty = _parse_decimal(detail_obj.get("Quantity"))

        conn.execute(text("""
            INSERT INTO qbo_sales_transaction_lines (
              realm_id, transaction_id,
              transaction_entity_type, transaction_qbo_id, project_customer_qbo_id,
              line_num, line_key, parent_line_key, line_level,
              detail_type, description,
              group_item_qbo_id, group_item_name,
              item_qbo_id, item_name, account_qbo_id,
              qty, unit_price, amount, cost_amount, service_date,
              linked_txn_qbo_id, linked_txn_type, linked_txn_line_key,
              raw_json
            )
            VALUES (
              :realm_id, :transaction_id,
              :transaction_entity_type, :transaction_qbo_id, :project_customer_qbo_id,
              :line_num, :line_key, :parent_line_key, :line_level,
              :detail_type, :description,
              :group_item_qbo_id, :group_item_name,
              :item_qbo_id, :item_name, :account_qbo_id,
              :qty, :unit_price, :amount, :cost_amount, :service_date,
              :linked_txn_qbo_id, :linked_txn_type, :linked_txn_line_key,
              CAST(:raw AS JSON)
            )
            ON DUPLICATE KEY UPDATE
              transaction_entity_type = VALUES(transaction_entity_type),
              transaction_qbo_id = VALUES(transaction_qbo_id),
              project_customer_qbo_id = VALUES(project_customer_qbo_id),
              line_num = VALUES(line_num),
              parent_line_key = VALUES(parent_line_key),
              line_level = VALUES(line_level),
              detail_type = VALUES(detail_type),
              description = VALUES(description),
              group_item_qbo_id = VALUES(group_item_qbo_id),
              group_item_name = VALUES(group_item_name),
              item_qbo_id = VALUES(item_qbo_id),
              item_name = VALUES(item_name),
              account_qbo_id = VALUES(account_qbo_id),
              qty = VALUES(qty),
              unit_price = VALUES(unit_price),
              amount = VALUES(amount),
              cost_amount = VALUES(cost_amount),
              service_date = VALUES(service_date),
              linked_txn_qbo_id = VALUES(linked_txn_qbo_id),
              linked_txn_type = VALUES(linked_txn_type),
              linked_txn_line_key = VALUES(linked_txn_line_key),
              raw_json = VALUES(raw_json)
        """), {
            "realm_id": realm_id,
            "transaction_id": transaction_id,
            "transaction_entity_type": entity,
            "transaction_qbo_id": transaction_qbo_id,
            "project_customer_qbo_id": project_customer_qbo_id,
            "line_num": line_num,
            "line_key": line_key,
            "parent_line_key": None,
            "line_level": "parent",
            "detail_type": detail_type,
            "description": description,
            "group_item_qbo_id": group_item_qbo_id,
            "group_item_name": group_item_name,
            "item_qbo_id": item_qbo_id,
            "item_name": item_name,
            "account_qbo_id": account_qbo_id,
            "qty": qty,
            "unit_price": unit_price,
            "amount": amount,
            "cost_amount": cost_amount,
            "service_date": service_date,
            "linked_txn_qbo_id": linked_txn_qbo_id,
            "linked_txn_type": linked_txn_type,
            "linked_txn_line_key": linked_txn_line_key,
            "raw": json.dumps(line),
        })
        upserted += 1

        # Flatten child lines under GroupLineDetail.Line[]
        if detail_type == "GroupLineDetail" and isinstance(detail_obj, dict):
            child_lines = detail_obj.get("Line") or []
            for child_idx, child in enumerate(child_lines):
                if not isinstance(child, dict):
                    continue

                child_key = str(child.get("Id") or f"{line_key}:child:{child_idx}")
                child_line_num = child.get("LineNum")
                child_detail_type = child.get("DetailType")
                child_description = child.get("Description")
                child_amount = _parse_decimal(child.get("Amount"))
                child_cost_amount = _parse_decimal(child.get("CostAmount"))

                c_linked_txn_qbo_id, c_linked_txn_type, c_linked_txn_line_key = _first_linked_txn(child)

                child_item_qbo_id = None
                child_item_name = None
                child_account_qbo_id = None
                child_qty = None
                child_unit_price = None
                child_service_date = None

                child_detail_obj = None
                if isinstance(child_detail_type, str) and child_detail_type:
                    child_detail_obj = child.get(child_detail_type) or {}

                if child_detail_type == "SalesItemLineDetail" and isinstance(child_detail_obj, dict):
                    child_item_qbo_id = _ref_value(child_detail_obj.get("ItemRef"))
                    child_item_name = _ref_name(child_detail_obj.get("ItemRef"))
                    child_account_qbo_id = _ref_value(child_detail_obj.get("ItemAccountRef"))
                    child_qty = _parse_decimal(child_detail_obj.get("Qty"))
                    child_unit_price = _parse_decimal(child_detail_obj.get("UnitPrice"))
                    child_service_date = child_detail_obj.get("ServiceDate")

                conn.execute(text("""
                    INSERT INTO qbo_sales_transaction_lines (
                      realm_id, transaction_id,
                      transaction_entity_type, transaction_qbo_id, project_customer_qbo_id,
                      line_num, line_key, parent_line_key, line_level,
                      detail_type, description,
                      group_item_qbo_id, group_item_name,
                      item_qbo_id, item_name, account_qbo_id,
                      qty, unit_price, amount, cost_amount, service_date,
                      linked_txn_qbo_id, linked_txn_type, linked_txn_line_key,
                      raw_json
                    )
                    VALUES (
                      :realm_id, :transaction_id,
                      :transaction_entity_type, :transaction_qbo_id, :project_customer_qbo_id,
                      :line_num, :line_key, :parent_line_key, :line_level,
                      :detail_type, :description,
                      :group_item_qbo_id, :group_item_name,
                      :item_qbo_id, :item_name, :account_qbo_id,
                      :qty, :unit_price, :amount, :cost_amount, :service_date,
                      :linked_txn_qbo_id, :linked_txn_type, :linked_txn_line_key,
                      CAST(:raw AS JSON)
                    )
                    ON DUPLICATE KEY UPDATE
                      transaction_entity_type = VALUES(transaction_entity_type),
                      transaction_qbo_id = VALUES(transaction_qbo_id),
                      project_customer_qbo_id = VALUES(project_customer_qbo_id),
                      line_num = VALUES(line_num),
                      parent_line_key = VALUES(parent_line_key),
                      line_level = VALUES(line_level),
                      detail_type = VALUES(detail_type),
                      description = VALUES(description),
                      group_item_qbo_id = VALUES(group_item_qbo_id),
                      group_item_name = VALUES(group_item_name),
                      item_qbo_id = VALUES(item_qbo_id),
                      item_name = VALUES(item_name),
                      account_qbo_id = VALUES(account_qbo_id),
                      qty = VALUES(qty),
                      unit_price = VALUES(unit_price),
                      amount = VALUES(amount),
                      cost_amount = VALUES(cost_amount),
                      service_date = VALUES(service_date),
                      linked_txn_qbo_id = VALUES(linked_txn_qbo_id),
                      linked_txn_type = VALUES(linked_txn_type),
                      linked_txn_line_key = VALUES(linked_txn_line_key),
                      raw_json = VALUES(raw_json)
                """), {
                    "realm_id": realm_id,
                    "transaction_id": transaction_id,
                    "transaction_entity_type": entity,
                    "transaction_qbo_id": transaction_qbo_id,
                    "project_customer_qbo_id": project_customer_qbo_id,
                    "line_num": child_line_num,
                    "line_key": child_key,
                    "parent_line_key": line_key,
                    "line_level": "child",
                    "detail_type": child_detail_type,
                    "description": child_description,
                    "group_item_qbo_id": group_item_qbo_id,
                    "group_item_name": group_item_name,
                    "item_qbo_id": child_item_qbo_id,
                    "item_name": child_item_name,
                    "account_qbo_id": child_account_qbo_id,
                    "qty": child_qty,
                    "unit_price": child_unit_price,
                    "amount": child_amount,
                    "cost_amount": child_cost_amount,
                    "service_date": child_service_date,
                    "linked_txn_qbo_id": c_linked_txn_qbo_id,
                    "linked_txn_type": c_linked_txn_type,
                    "linked_txn_line_key": c_linked_txn_line_key,
                    "raw": json.dumps(child),
                })
                upserted += 1

    return upserted

def _ref_value(obj: Any) -> Optional[str]:
    if isinstance(obj, dict) and obj.get("value"):
        return str(obj.get("value"))
    return None


def _ref_name(obj: Any) -> Optional[str]:
    if isinstance(obj, dict) and obj.get("name"):
        return str(obj.get("name"))
    return None


def _first_linked_txn(line: dict) -> tuple[Optional[str], Optional[str], Optional[str]]:
    linked = line.get("LinkedTxn") or []
    if isinstance(linked, list) and linked:
        first = linked[0]
        if isinstance(first, dict):
            return (
                str(first.get("TxnId")) if first.get("TxnId") else None,
                str(first.get("TxnType")) if first.get("TxnType") else None,
                str(first.get("TxnLineId")) if first.get("TxnLineId") else None,
            )
    return None, None, None

def upsert_transactions_and_lines(realm_id: str, entity: str, txns: list[dict]) -> tuple[int, int, int]:
    qbo_init_tables()
    upserted_txns = 0
    upserted_lines = 0
    upserted_sales_lines = 0
    failed_txns: list[dict] = []

    # IMPORTANT: commit per-transaction (not per-batch). If one malformed
    # record throws, we isolate it rather than rolling back every other
    # transaction in the page. Each `engine.begin()` = one atomic commit
    # covering the header, sales lines, and expense lines for one record.
    for t in txns:
        qbo_id = str(t.get("Id") or "")
        if not qbo_id:
            continue

        try:
            with engine.begin() as conn:
                _upsert_one_transaction_and_lines_inner(
                    conn, realm_id, entity, t,
                    counters := {"txn": 0, "line": 0, "sales_line": 0},
                )
            upserted_txns += counters["txn"]
            upserted_lines += counters["line"]
            upserted_sales_lines += counters["sales_line"]
        except Exception as e:
            # Log and continue — one bad record must never block the rest.
            # Surface through the run log so ops can triage.
            failed_txns.append({
                "entity": entity,
                "qbo_id": qbo_id,
                "error": str(e)[:500],
            })
            continue

    if failed_txns:
        # Record failures in a side table for visibility. Creating lazily
        # so existing deployments don't need a migration step.
        try:
            with engine.begin() as conn:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS qbo_sync_errors (
                      id BIGINT AUTO_INCREMENT PRIMARY KEY,
                      occurred_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                      entity_type VARCHAR(40) NOT NULL,
                      qbo_id VARCHAR(32) NOT NULL,
                      error_message VARCHAR(1000) NOT NULL,
                      INDEX idx_err_entity (entity_type, qbo_id)
                    ) ENGINE=InnoDB
                """))
                for f in failed_txns:
                    conn.execute(text("""
                        INSERT INTO qbo_sync_errors (entity_type, qbo_id, error_message)
                        VALUES (:entity_type, :qbo_id, :error_message)
                    """), {
                        "entity_type": f["entity"],
                        "qbo_id": f["qbo_id"],
                        "error_message": f["error"],
                    })
        except Exception:
            # If even the error logger fails, do not mask the original issue.
            pass

    return upserted_txns, upserted_lines, upserted_sales_lines


def _upsert_one_transaction_and_lines_inner(
    conn,
    realm_id: str,
    entity: str,
    t: dict,
    counters: dict,
) -> None:
    """Header + lines upsert for a single QBO transaction, all inside one txn."""
    qbo_id = str(t.get("Id") or "")
    if not qbo_id:
        return

    # Header CustomerRef (may be absent for some types)
    customer_qbo_id = None
    cref = t.get("CustomerRef") or {}
    if isinstance(cref, dict) and cref.get("value"):
        customer_qbo_id = str(cref["value"])

    # Header VendorRef
    vendor_qbo_id = None
    vref = t.get("VendorRef") or {}
    if isinstance(vref, dict) and vref.get("value"):
        vendor_qbo_id = str(vref["value"])

    txn_date = t.get("TxnDate")
    doc_number = t.get("DocNumber")

    # DueDate + SalesTermRef.name
    due_date = t.get("DueDate")
    sales_term_name = None
    st = t.get("SalesTermRef") or {}
    if isinstance(st, dict):
        sales_term_name = st.get("name")

    currency_code = None
    cur = t.get("CurrencyRef") or {}
    if isinstance(cur, dict):
        currency_code = cur.get("value")

    # Transfer / CreditCardPayment carry "Amount" instead of "TotalAmt".
    total_amt = _parse_decimal(t.get("TotalAmt") if t.get("TotalAmt") is not None else t.get("Amount"))
    balance_amt = _parse_decimal(t.get("Balance"))
    sync_token = t.get("SyncToken")

    md = t.get("MetaData") or {}
    meta_create_time = _parse_qbo_dt(md.get("CreateTime")) if isinstance(md, dict) else None
    meta_last_updated_time = _parse_qbo_dt(md.get("LastUpdatedTime")) if isinstance(md, dict) else None

    res = conn.execute(text("""
        INSERT INTO qbo_transactions (
          realm_id, entity_type, qbo_id,
          customer_qbo_id, vendor_qbo_id,
          txn_date, due_date, doc_number, currency_code, total_amt, balance_amt,
          sales_term_name,
          sync_token, meta_create_time, meta_last_updated_time,
          raw_json
        )
        VALUES (
          :realm_id, :entity_type, :qbo_id,
          :customer_qbo_id, :vendor_qbo_id,
          :txn_date, :due_date, :doc_number, :currency_code, :total_amt, :balance_amt,
          :sales_term_name,
          :sync_token, :meta_create_time, :meta_last_updated_time,
          CAST(:raw AS JSON)
        )
        ON DUPLICATE KEY UPDATE
          id = LAST_INSERT_ID(id),
          customer_qbo_id = VALUES(customer_qbo_id),
          vendor_qbo_id = VALUES(vendor_qbo_id),
          txn_date = VALUES(txn_date),
          due_date = VALUES(due_date),
          doc_number = VALUES(doc_number),
          currency_code = VALUES(currency_code),
          total_amt = VALUES(total_amt),
          balance_amt = VALUES(balance_amt),
          sales_term_name = VALUES(sales_term_name),
          sync_token = VALUES(sync_token),
          meta_create_time = VALUES(meta_create_time),
          meta_last_updated_time = VALUES(meta_last_updated_time),
          raw_json = VALUES(raw_json)
    """), {
        "realm_id": realm_id,
        "entity_type": entity,
        "qbo_id": qbo_id,
        "customer_qbo_id": customer_qbo_id,
        "vendor_qbo_id": vendor_qbo_id,
        "txn_date": txn_date,
        "due_date": due_date,
        "doc_number": doc_number,
        "currency_code": currency_code,
        "total_amt": total_amt,
        "balance_amt": balance_amt,
        "sales_term_name": sales_term_name,
        "sync_token": sync_token,
        "meta_create_time": meta_create_time,
        "meta_last_updated_time": meta_last_updated_time,
        "raw": json.dumps(t),
    })
    counters["txn"] += 1

    transaction_id = int(res.lastrowid)
    if not transaction_id:
        return

    lines = t.get("Line", []) or []

    if entity in SALES_TRANSACTION_ENTITIES:
        conn.execute(text("""
            DELETE FROM qbo_sales_transaction_lines
            WHERE transaction_id = :transaction_id
        """), {"transaction_id": transaction_id})

    counters["sales_line"] += upsert_sales_transaction_lines(
        conn=conn,
        realm_id=realm_id,
        entity=entity,
        transaction_id=transaction_id,
        transaction_qbo_id=qbo_id,
        project_customer_qbo_id=customer_qbo_id,
        lines=lines,
    )

    # Only non-sales entities go into qbo_transaction_lines
    if entity not in SALES_TRANSACTION_ENTITIES:
        for idx, line in enumerate(lines):
            if not isinstance(line, dict):
                continue

            line_key = str(line.get("Id") or f"idx:{idx}")
            detail_type = line.get("DetailType")
            description = line.get("Description")
            amount = _parse_decimal(line.get("Amount"))
            cost_amount = _parse_decimal(line.get("CostAmount"))

            line_customer_qbo_id = None
            account_qbo_id = None
            item_qbo_id = None
            class_qbo_id = None
            department_qbo_id = None
            vendor_qbo_id_line = None
            qty = None
            unit_price = None
            billable_status = None

            detail_obj = None
            if isinstance(detail_type, str) and detail_type:
                detail_obj = line.get(detail_type) or {}

            if isinstance(detail_obj, dict):
                cref2 = detail_obj.get("CustomerRef") or {}
                if isinstance(cref2, dict) and cref2.get("value"):
                    line_customer_qbo_id = str(cref2["value"])

                aref = detail_obj.get("AccountRef") or {}
                if isinstance(aref, dict) and aref.get("value"):
                    account_qbo_id = str(aref["value"])

                iref = detail_obj.get("ItemRef") or {}
                if isinstance(iref, dict) and iref.get("value"):
                    item_qbo_id = str(iref["value"])

                clref = detail_obj.get("ClassRef") or {}
                if isinstance(clref, dict) and clref.get("value"):
                    class_qbo_id = str(clref["value"])

                dref = detail_obj.get("DepartmentRef") or {}
                if isinstance(dref, dict) and dref.get("value"):
                    department_qbo_id = str(dref["value"])

                vref2 = detail_obj.get("VendorRef") or {}
                if isinstance(vref2, dict) and vref2.get("value"):
                    vendor_qbo_id_line = str(vref2["value"])

                qty = _parse_decimal(detail_obj.get("Qty"))
                unit_price = _parse_decimal(detail_obj.get("UnitPrice"))
                billable_status = detail_obj.get("BillableStatus")

            conn.execute(text("""
                INSERT INTO qbo_transaction_lines (
                  realm_id, transaction_id, line_key,
                  detail_type, description, amount, cost_amount,
                  line_customer_qbo_id, account_qbo_id, item_qbo_id,
                  class_qbo_id, department_qbo_id, vendor_qbo_id,
                  qty, unit_price, billable_status,
                  raw_json
                )
                VALUES (
                  :realm_id, :transaction_id, :line_key,
                  :detail_type, :description, :amount, :cost_amount,
                  :line_customer_qbo_id, :account_qbo_id, :item_qbo_id,
                  :class_qbo_id, :department_qbo_id, :vendor_qbo_id,
                  :qty, :unit_price, :billable_status,
                  CAST(:raw AS JSON)
                )
                ON DUPLICATE KEY UPDATE
                  detail_type = VALUES(detail_type),
                  description = VALUES(description),
                  amount = VALUES(amount),
                  cost_amount = VALUES(cost_amount),
                  line_customer_qbo_id = VALUES(line_customer_qbo_id),
                  account_qbo_id = VALUES(account_qbo_id),
                  item_qbo_id = VALUES(item_qbo_id),
                  class_qbo_id = VALUES(class_qbo_id),
                  department_qbo_id = VALUES(department_qbo_id),
                  vendor_qbo_id = VALUES(vendor_qbo_id),
                  qty = VALUES(qty),
                  unit_price = VALUES(unit_price),
                  billable_status = VALUES(billable_status),
                  raw_json = VALUES(raw_json)
            """), {
                "realm_id": realm_id,
                "transaction_id": transaction_id,
                "line_key": line_key,
                "detail_type": detail_type,
                "description": description,
                "amount": amount,
                "cost_amount": cost_amount,
                "line_customer_qbo_id": line_customer_qbo_id,
                "account_qbo_id": account_qbo_id,
                "item_qbo_id": item_qbo_id,
                "class_qbo_id": class_qbo_id,
                "department_qbo_id": department_qbo_id,
                "vendor_qbo_id": vendor_qbo_id_line,
                "qty": qty,
                "unit_price": unit_price,
                "billable_status": billable_status,
                "raw": json.dumps(line),
            })
            counters["line"] += 1

def refetch_payment_touched(realm_id: str, access_token: str) -> int:
    """Re-pull open invoices/bills that a LATER payment was applied to.

    Applying a Payment (or BillPayment) changes the invoice's/bill's balance,
    but the incremental SELECT only re-fetches rows whose LastUpdatedTime moved
    past the watermark, and a missed window (e.g. a backfill that once advanced
    the watermark) leaves them stuck "open" for good. On 2026-06-11 eleven
    invoices (#3894 among them, ~$212K) were paid in QBO yet stayed Sent A/R
    here for five months. So every sync looks for open rows with a payment
    newer than our copy and fetches them again by Id. Cheap: usually none."""
    pairs = (("Payment", "Invoice"), ("BillPayment", "Bill"))
    total = 0
    with engine.connect() as conn:
        for pay_ent, tgt_ent in pairs:
            ids = [r[0] for r in conn.execute(text("""
                SELECT DISTINCT t.qbo_id
                FROM qbo_transactions p
                JOIN JSON_TABLE(p.raw_json, '$.Line[*].LinkedTxn[*]' COLUMNS (
                         tid VARCHAR(40) PATH '$.TxnId', typ VARCHAR(40) PATH '$.TxnType')) j ON TRUE
                JOIN qbo_transactions t
                  ON t.realm_id = p.realm_id AND t.entity_type = :tgt AND t.qbo_id = j.tid COLLATE utf8mb4_unicode_ci
                WHERE p.realm_id = :r AND p.entity_type = :pay AND j.typ COLLATE utf8mb4_unicode_ci = :tgt
                  AND COALESCE(t.balance_amt, 0) > 0.005
                  AND (t.meta_last_updated_time IS NULL
                       OR p.meta_last_updated_time > t.meta_last_updated_time)
                LIMIT 600
            """), {"r": realm_id, "pay": pay_ent, "tgt": tgt_ent}).fetchall()]
            for i in range(0, len(ids), 30):
                chunk = ids[i:i + 30]
                id_list = ",".join("'" + str(x).replace("'", "") + "'" for x in chunk)
                data = _qbo_query(realm_id, access_token,
                                  f"SELECT * FROM {tgt_ent} WHERE Id IN ({id_list}) MAXRESULTS 100")
                rows = data.get("QueryResponse", {}).get(tgt_ent, []) or []
                if rows:
                    upsert_transactions_and_lines(realm_id, tgt_ent, rows)
                    total += len(rows)
    return total

# Post-sync refreshes (overhead run-rate, financial summary, invoice-schedule
# alignment, chart of accounts) take 30-45s on prod. They're serialized with a
# MySQL named lock so two syncs (button + cron, or two workers) never run them
# at the same time.
_POST_SYNC_LOCK = "qbo_post_sync_steps"


def run_post_sync_steps() -> dict:
    """Everything that follows a successful transactions sync. Best-effort: no
    step can fail the sync. Waits (up to 15 min) for any run already in
    progress, so the steps never overlap."""
    out = {"ran": False}
    with engine.connect() as lk:
        got = lk.execute(text("SELECT GET_LOCK(:n, 900)"), {"n": _POST_SYNC_LOCK}).scalar()
        if not got:
            out["skipped"] = "another refresh is still running"
            return out
        try:
            # Keep the auto-generated recurring-overhead schedule live off the fresh
            # trailing average (manual overrides + deleted items untouched).
            try:
                from app.cashflow import overhead as OV
                OV.refresh_auto_from_runrate()
            except Exception:
                pass
            # Rebuild the pre-computed Financials page aggregates since transactions changed.
            try:
                from app.projects.service import refresh_project_financial_summary
                refresh_project_financial_summary()
            except Exception:
                pass
            # Align per-estimate invoice schedules to the fresh QBO invoices (sent /
            # paid dates + status, restructure when billing deviated from the plan).
            # run_after_sync never raises.
            try:
                from app.billing.align import run_after_sync
                run_after_sync()
            except Exception:
                pass
            # Refresh the chart of accounts too, so cash-flow opening balances stay current.
            try:
                run_accounts_sync(triggered_by="auto-with-transactions")
            except Exception:
                pass
            out["ran"] = True
        finally:
            try:
                lk.execute(text("SELECT RELEASE_LOCK(:n)"), {"n": _POST_SYNC_LOCK})
            except Exception:
                pass
    return out


def _link_new_projects():
    """A project just entered in QuickBooks joins its quote now, not overnight."""
    try:
        from app.opportunities.qbo_sync import link_new
        link_new()
    except Exception:
        pass


def run_transactions_sync(triggered_by: str = "manual", post_steps: str = "inline") -> dict:
    """post_steps: "inline" runs the post-sync refreshes before returning (cron,
    scripts); "defer" leaves them to the caller (the manual button runs them in
    the background so the button frees as soon as QuickBooks data is in)."""
    run_id = log_sync_start("transactions", triggered_by)
    try:
        realm_id, access_token = get_valid_access_token()
        since = _get_last_successful_sync_time("transactions")

        # Safety overlap to re-pull edge updates. Even with the timezone fix,
        # we keep a generous overlap because (a) QBO can back-date LastUpdatedTime
        # on some events (e.g. linked payments altering an Invoice), and
        # (b) ON DUPLICATE KEY UPDATE makes re-pulling identical rows cheap.
        # 24 hours is the sweet spot: it absorbs any single missed sync cycle,
        # covers any residual clock drift, and stays well under QBO rate limits.
        if since:
            since = since - timedelta(hours=24)

        fetched_total = 0
        upserted_txns_total = 0
        upserted_lines_total = 0
        upserted_sales_lines_total = 0

        for entity in TRANSACTION_ENTITIES:
            rows = fetch_entities_incremental(realm_id, access_token, entity=entity, since=since)
            fetched_total += len(rows)

            up_txn, up_line, up_sales_line = upsert_transactions_and_lines(realm_id, entity, rows)
            upserted_txns_total += up_txn
            upserted_lines_total += up_line
            upserted_sales_lines_total += up_sales_line

        # Invoices/bills a later payment closed but the watermark skipped.
        refetched = 0
        try:
            refetched = refetch_payment_touched(realm_id, access_token)
        except Exception:
            pass

        # Bank deposits / transfers / card payments (own watermark, best-effort).
        cash_movements = None
        try:
            cash_movements = run_cash_movements_sync(triggered_by=triggered_by)
        except Exception as e:
            cash_movements = {"error": str(e)[:300]}

        # Reconcile deletions the incremental SELECT can't see: CDC reports rows
        # deleted in QBO since the watermark. Best-effort — never fail the sync
        # over it. (First full sync has no watermark; nothing to reconcile.)
        deleted_total = 0
        if since:
            try:
                deleted_total = sync_deletions_via_cdc(realm_id, access_token, since)
            except Exception:
                pass

        _link_new_projects()
        log_sync_finish(run_id, True, fetched=fetched_total, upserted=upserted_txns_total)
        if post_steps == "inline":
            run_post_sync_steps()
        return {
            "post_steps": "background" if post_steps != "inline" else "done",
            "realm_id": realm_id,
            "entities": TRANSACTION_ENTITIES,
            "since": since.isoformat() if since else None,
            "fetched_total": fetched_total,
            "transactions_upserted": upserted_txns_total,
            "lines_upserted": upserted_lines_total,
            "sales_lines_upserted": upserted_sales_lines_total,
            "transactions_deleted": deleted_total,
            "payment_touched_refetched": refetched,
            "cash_movements": cash_movements,
            "run_id": run_id,
        }
    except Exception as e:
        log_sync_finish(run_id, False, error_message=str(e))
        raise

def run_cash_movements_sync(triggered_by: str = "manual") -> dict:
    """Mirror QBO Deposits, Transfers and CreditCardPayments into qbo_transactions.

    Own watermark (sync_type "cash_movements"): the first run has none, so it
    pulls the full history; later runs are incremental with the same 24 h
    overlap as the main sync. Each entity is isolated — one failing query is
    recorded and the others still sync. The run counts as successful (and the
    watermark advances) only when every entity succeeded, so a failed entity is
    retried over the same window next time. Deletions come from CDC like the
    main sync."""
    run_id = log_sync_start("cash_movements", triggered_by)
    try:
        realm_id, access_token = get_valid_access_token()
        since = _get_last_successful_sync_time("cash_movements")
        if since:
            since = since - timedelta(hours=24)
        per_entity: dict = {}
        fetched_total = upserted_total = 0
        failed = []
        for entity in CASH_MOVEMENT_ENTITIES:
            try:
                rows = fetch_entities_incremental(realm_id, access_token, entity=entity, since=since)
                up_txn, _, _ = upsert_transactions_and_lines(realm_id, entity, rows)
                per_entity[entity] = {"fetched": len(rows), "upserted": up_txn}
                fetched_total += len(rows)
                upserted_total += up_txn
            except Exception as e:
                failed.append(entity)
                per_entity[entity] = {"error": str(e)[:300]}
        deleted = 0
        if since:
            try:
                changed_since = max(since, datetime.utcnow() - timedelta(days=25))
                cdc = _qbo_cdc(realm_id, access_token, CASH_MOVEMENT_ENTITIES, changed_since)
                for entity, ids in _cdc_deleted_ids(cdc).items():
                    if entity in CASH_MOVEMENT_ENTITIES:
                        deleted += _delete_local_transactions(realm_id, entity, ids)
            except Exception:
                pass
        ok = not failed
        log_sync_finish(run_id, ok, fetched=fetched_total, upserted=upserted_total,
                        error_message=None if ok else "failed: " + ", ".join(failed))
        return {"ok": ok, "since": since.isoformat() if since else None,
                "entities": per_entity, "deleted": deleted, "run_id": run_id}
    except Exception as e:
        log_sync_finish(run_id, False, error_message=str(e))
        raise


def run_entities_backfill(entities: list[str], triggered_by: str = "backfill") -> dict:
    """
    One-time FULL backfill of specific transaction entities (since=None).

    Needed when adding a new entity type (e.g. Payment / BillPayment): the normal
    incremental sync shares a single 'transactions' watermark, so it would only
    fetch recently-updated rows and skip the historical backlog. This pulls the
    full history for the named entities. Safe to re-run (ON DUPLICATE KEY UPDATE).
    """
    qbo_init_tables()
    allowed = set(TRANSACTION_ENTITIES) | set(CASH_MOVEMENT_ENTITIES)
    ents = [e for e in entities if e in allowed]
    if not ents:
        raise ValueError(f"No valid entities. Allowed: {', '.join(sorted(allowed))}")

    # Own sync_type: a backfill must NOT advance the incremental 'transactions'
    # watermark (on 2026-06-13 it did, and the next sync skipped ~13 hours of
    # invoice updates).
    run_id = log_sync_start("transactions_backfill", triggered_by)
    try:
        realm_id, access_token = get_valid_access_token()
        per_entity = {}
        fetched_total = 0
        upserted_total = 0
        for entity in ents:
            rows = fetch_entities_incremental(realm_id, access_token, entity=entity, since=None)
            up_txn, up_line, up_sales = upsert_transactions_and_lines(realm_id, entity, rows)
            per_entity[entity] = {"fetched": len(rows), "upserted": up_txn}
            fetched_total += len(rows)
            upserted_total += up_txn
        log_sync_finish(run_id, True, fetched=fetched_total, upserted=upserted_total)
        return {"ok": True, "entities": per_entity,
                "fetched_total": fetched_total, "upserted_total": upserted_total,
                "run_id": run_id}
    except Exception as e:
        log_sync_finish(run_id, False, error_message=str(e))
        raise


def backfill_sales_lines_from_existing():
    qbo_init_tables()

    total = 0

    with engine.begin() as conn:
        rows = conn.execute(text("""
            SELECT id, realm_id, entity_type, qbo_id, customer_qbo_id, raw_json
            FROM qbo_transactions
            WHERE entity_type IN ('Estimate', 'Invoice', 'SalesReceipt', 'CreditMemo', 'RefundReceipt')
        """)).mappings().all()

        for r in rows:
            transaction_id = r["id"]
            realm_id = r["realm_id"]
            entity = r["entity_type"]
            qbo_id = r["qbo_id"]
            customer_qbo_id = r["customer_qbo_id"]
            raw = r["raw_json"]

            if not raw:
                continue

            if isinstance(raw, dict):
                t = raw
            elif isinstance(raw, (str, bytes, bytearray)):
                t = json.loads(raw)
            else:
                continue
            
            lines = t.get("Line", []) or []

            # wipe existing (important)
            conn.execute(text("""
                DELETE FROM qbo_sales_transaction_lines
                WHERE transaction_id = :transaction_id
            """), {"transaction_id": transaction_id})

            inserted = upsert_sales_transaction_lines(
                conn=conn,
                realm_id=realm_id,
                entity=entity,
                transaction_id=transaction_id,
                transaction_qbo_id=qbo_id,
                project_customer_qbo_id=customer_qbo_id,
                lines=lines,
            )

            total += inserted

    return {"sales_lines_backfilled": total}