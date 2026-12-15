-- 12/14 (owner): customer portal updates. A customer sees only what OPI chose to
-- tell them: an issue a PM shared with a customer-facing message, a date change
-- the office passed on, a note from the office, plus automatic updates about
-- things the portal already shows them (a change order waiting on them, an
-- invoice coming due or past due, new photos). app/custportal/alerts.py.
CREATE TABLE IF NOT EXISTS customer_portal_notices (
  id BIGINT NOT NULL AUTO_INCREMENT,
  customer_qbo_id VARCHAR(40) COLLATE utf8mb4_unicode_ci NULL,   -- set for a customer-wide note
  project_qbo_id VARCHAR(32) COLLATE utf8mb4_unicode_ci NULL,    -- qbo_customers.qbo_id of the project
  kind VARCHAR(24) COLLATE utf8mb4_unicode_ci NOT NULL,          -- issue|issue_resolved|schedule|message|change_order|invoice_due|invoice_overdue|photos
  title VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  body TEXT COLLATE utf8mb4_unicode_ci NULL,
  link VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL,             -- a portal hash, e.g. #/client/project/123?co=1
  source_type VARCHAR(24) COLLATE utf8mb4_unicode_ci NULL,       -- flag|schedule_change|change_order|invoice|photos|office
  source_id VARCHAR(64) COLLATE utf8mb4_unicode_ci NULL,
  dedupe_key VARCHAR(160) COLLATE utf8mb4_unicode_ci NULL,
  event_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,          -- when it happened (sort order)
  created_by VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL,       -- staff email, or 'auto'
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  hidden_at DATETIME NULL,
  hidden_by VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL,
  PRIMARY KEY (id),
  UNIQUE KEY ux_cpn_dedupe (dedupe_key),
  KEY ix_cpn_project (project_qbo_id, event_at),
  KEY ix_cpn_customer (customer_qbo_id, event_at),
  KEY ix_cpn_source (source_type, source_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Read / emailed state per portal login (customer_portal_access.id).
CREATE TABLE IF NOT EXISTS customer_portal_notice_state (
  access_id INT NOT NULL,
  notice_id BIGINT NOT NULL,
  read_at DATETIME NULL,
  emailed_at DATETIME NULL,
  PRIMARY KEY (access_id, notice_id),
  KEY ix_cpns_notice (notice_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The customer's own "Email me updates" switch: off until they turn it on.
ALTER TABLE customer_portal_access
  ADD COLUMN email_alerts TINYINT(1) NOT NULL DEFAULT 0;
