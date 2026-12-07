-- 12/5: the one-page guided Estimating tool (#/estimating). One row per guided
-- session: where the estimator is in the steps, what the RFQ said (pasted text,
-- what Claude read from it, the answers typed by hand), and the quote it built.
-- The pricing itself lives on the normal quote (estimates + quote_metric_sets +
-- quote_metric_lines) so the Pipeline and the old Estimate page see the same quote.
CREATE TABLE IF NOT EXISTS estimating_sessions (
  id                 INT UNSIGNED NOT NULL AUTO_INCREMENT,
  title              VARCHAR(255) NULL,
  step               TINYINT UNSIGNED NOT NULL DEFAULT 1,
  intake_mode        VARCHAR(16) NULL,          -- 'claude' | 'manual'
  estimate_id        INT UNSIGNED NULL,         -- the quote this session priced (estimates.id)
  opportunity_id     INT UNSIGNED NULL,         -- its Pipeline row (opportunities.id)
  data               JSON NULL,                 -- RFQ intake + answers (see backend/app/estimating/routes.py)
  created_by_user_id BIGINT UNSIGNED NULL,
  created_at         DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at         DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_es_estimate (estimate_id),
  KEY idx_es_updated (updated_at)
);
