-- 2026-12-22 (owner): overhead changed in the Cash Flow grid is saved. One row =
-- this line pays this amount in this one week (the line's regular amount and
-- cadence stay as they are). Shown highlighted, with its history, and reversible.
CREATE TABLE IF NOT EXISTS cashflow_overhead_weeks (
  id INT NOT NULL AUTO_INCREMENT,
  overhead_id INT NOT NULL,
  week_end DATE NOT NULL,
  amount DECIMAL(14,2) NOT NULL,
  by_email VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL,
  at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_overhead_week (overhead_id, week_end)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE cashflow_overhead_history ADD COLUMN week_end DATE NULL;
