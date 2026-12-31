-- 2026-12-30 (Julie, owner): send an approved pay run to execs. The list is kept as it
-- was sent (rows), so approving, holding or paying something later doesn't change it.
CREATE TABLE IF NOT EXISTS crew_pay_run_sends (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  pay_date      DATE NOT NULL,
  `rows`        JSON NOT NULL,
  approved      DECIMAL(12,2) NOT NULL,
  held          DECIMAL(12,2) NOT NULL DEFAULT 0,
  note          VARCHAR(1000) NULL,
  recipients    JSON NOT NULL,               -- [{id, name}]
  thread_id     BIGINT UNSIGNED NOT NULL,    -- the message it went out in
  sent_by       BIGINT UNSIGNED NOT NULL,
  sent_by_name  VARCHAR(255) NOT NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_cprs_date (pay_date),
  KEY ix_cprs_thread (thread_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
