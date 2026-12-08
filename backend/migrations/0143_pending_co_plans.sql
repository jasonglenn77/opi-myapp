-- 12/8 (owner #46, Ashley + Shanna): plan a PENDING change order before the customer
-- approves it: tentative dates, crew company and a crew pay schedule, kept on the
-- change order itself. Nothing here is read by the Cash Flow forecast, Pay Dates,
-- Contractor Payments, the schedules or crew availability: those read
-- project_payment_schedules / project_schedule_items, which a plan never touches
-- until the change order is approved (then it becomes a normal date range and a
-- normal crew pay schedule, see app/pending_plans/service.py).
-- Non-destructive: a new table + one nullable column.
CREATE TABLE IF NOT EXISTS pending_co_plans (
  id INT AUTO_INCREMENT PRIMARY KEY,
  entity_id VARCHAR(40) COLLATE utf8mb4_unicode_ci NOT NULL,   -- project qbo_customers.qbo_id
  estimate_qbo_id VARCHAR(64) COLLATE utf8mb4_unicode_ci NULL, -- the QBO estimate (pending)
  co_id INT NULL,                                              -- project_change_orders.id (app CO, maybe not in QBO yet)
  doc_number VARCHAR(64) NULL,
  start_date DATE NULL,
  end_date DATE NULL,
  crew_id INT NULL,                                            -- work_crews.id (company)
  contract_labor DECIMAL(12,2) NULL,
  invoice_lead_days INT NOT NULL DEFAULT 7,
  rows_json JSON NULL,                                         -- [{seq, pay_date, amount, send_invoice_date, note}]
  status VARCHAR(16) NOT NULL DEFAULT 'planned',               -- planned | promoted | dropped
  status_note VARCHAR(255) NULL,
  promoted_at DATETIME NULL,
  dropped_at DATETIME NULL,
  created_by_user_id BIGINT UNSIGNED NULL,
  updated_by_user_id BIGINT UNSIGNED NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_pcp_entity (entity_id, status),
  INDEX idx_pcp_est (estimate_qbo_id),
  INDEX idx_pcp_co (co_id)
);

-- A crew offer sent on a plan is CONDITIONAL: it depends on the customer approving
-- the change order. Job-level offer readers skip these until the plan is promoted
-- (then the column is cleared and it is an ordinary offer).
ALTER TABLE work_offers ADD COLUMN conditional_plan_id INT NULL;
