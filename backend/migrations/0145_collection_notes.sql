-- 2026-12-08: Bookings & Revenue report (Financials tab) — Past dues section.
-- One free-text collections note per customer (the parent QuickBooks customer the
-- past-due invoices roll up to), e.g. "resubmitted 10/24 w/ PO #". Replaces the
-- hand-typed notes in the old month-start email. Edits also go to audit_log.
CREATE TABLE IF NOT EXISTS collection_notes (
  customer_qbo_id VARCHAR(64) NOT NULL PRIMARY KEY,
  note TEXT NULL,
  updated_by_email VARCHAR(255) NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
