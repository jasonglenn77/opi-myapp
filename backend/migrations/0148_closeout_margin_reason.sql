-- 2026-12-08 (owner): job cost & margin tracking. Closeout signs off a job's
-- FINAL margin (contract - cost) / contract. When it lands 5+ points off the
-- estimated margin, Closeout asks for the main reason, kept here: it feeds the
-- PM and estimator roll-ups on Financials > Margins & job cost.
--
-- One row per job (the latest sign-off; every save is also in the audit log).
-- reason: quote_low | ran_long | scope_no_co | delay | other
CREATE TABLE IF NOT EXISTS project_closeout_margin_reasons (
  entity_id         VARCHAR(40) COLLATE utf8mb4_unicode_ci NOT NULL PRIMARY KEY,   -- project qbo_customers.qbo_id
  reason            VARCHAR(24) NOT NULL,
  note              VARCHAR(1000) NULL,
  est_margin_pct    DECIMAL(7,1) NULL,
  final_margin_pct  DECIMAL(7,1) NULL,
  gap_pts           DECIMAL(7,1) NULL,
  by_user_id        BIGINT UNSIGNED NULL,
  by_email          VARCHAR(255) NULL,
  at                DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
